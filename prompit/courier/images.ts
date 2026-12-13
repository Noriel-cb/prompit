// courier/images.ts
// Images through the connectors (v12.53; the operator, 12 October 2026: "I want images to be two-way, no other files for
// now", for Telegram, Discord and email). What every connector asks before an image is taken in or sent out: what the
// file IS (its first bytes, never its name and never what the sender said it was), how large it may be, what it is called
// on disk, and how many are taken. No connector knows a second answer to any of these.
//
// IN: only with a message from someone who may already give that Prop instructions (a Discord channel's Who may write, the
// Telegram bot's list, the operator's own mail); a stranger's support question keeps its attachments named and dropped,
// as before. A file is named <message id>-<n>.<ext> by the courier, never by its sender. The bytes are read up to the cap
// and no further, whatever size the sender declared.
//
// OUT: a Prop's approved request may name one image. PROMPIT froze the bytes the operator looked at in this courier's own
// folder (outbox-images/<sha256>.<ext>) when they approved it; the courier sends exactly that file, after checking the
// hash and the type again. It never reads an image out of a project: a model could have changed one since.
//
// OUT BY THE OPERATOR'S RULE (v12.54): where the connector's images are on (`images`), a PENDING request's image goes
// the way its text already goes (the operator, 8 December 2026: every file goes where its reply goes; no second switch). The picture is still never read from the project. PROMPIT
// froze the bytes and left a TICKET in this courier's folder (outbox-images/by-rule/) that names the request by the hash
// of its own bytes; the courier sends the frozen file only with such a ticket (ruleImage). A model can write a request;
// it cannot write here.
//
// ONE VIDEO OUT (v12.85): a request may name one WebM video instead of an image. It goes with the operator's approval, or
// (8 December 2026) the way its text goes where the connector's videos are on, with PROMPIT's ticket (ruledVideo); either
// way only the bytes PROMPIT froze (outbox-videos/<sha256>.webm), checked again before each send against what that
// connector takes. Nothing takes a video in. The section at the end says it all.
//
// Pure where it can be; the network and the disk come in as arguments, so the tests run offline.

import { officeKind, officeText, OFFICE_IN_MAX_BYTES, type OfficeKind } from "./office.ts";

/** The largest image taken or sent: what a model's `view` takes (PROMPIT's LOOP_VIEW_MAX_BYTES; pinned by a test). */
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
/** Images taken from one message at most; the rest are named and dropped. */
export const IMAGES_PER_MESSAGE = 4;
/** Images a connector takes in a day at most (PROMPIT's CONNECTOR_IMAGES_PER_DAY; pinned by a test). */
export const IMAGES_PER_DAY = 40;
/** How long one download may take. */
export const IMAGE_FETCH_TIMEOUT_MS = 20_000;

export const IMAGE_EXTS = ["png", "jpg", "gif", "webp"] as const;
export type ImageExt = typeof IMAGE_EXTS[number];
export const IMAGE_MIME: Record<ImageExt, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** What a file is, by its first bytes: PNG, JPEG, GIF or WebP, or null. SVG is not here on purpose: it is a document that
 *  can carry script, and a model reads it as text. */
export function imageKind(b: Uint8Array): ImageExt | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
  return null;
}

// >>> IMAGE META (PROMPIT's prompit_imageinfo.ts and the courier's images.ts hold this block byte-identical; a test holds them)
/** A picture's own facts, and its hidden parts: what it is, its size, its frames, and each part that tells more than the
 *  picture shows (camera, place, time, words, a second picture), named, with whether any of them holds a place (GPS). */
export interface ImageMetaFacts { kind: "png" | "jpg" | "gif" | "webp"; width: number; height: number; frames: number; hidden: string[]; gps: boolean }

/** The PNG chunks a picture keeps: the critical ones, and the ancillary ones that only say how to draw it (colour, gamma,
 *  transparency, pixel size, an animation's frames). Every other ancillary chunk (text, eXIf, time, any unknown one) goes. */
const META_PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "pHYs", "hIST", "sPLT", "acTL", "fcTL", "fdAT", "cICP", "mDCv", "cLLi"]);
/** The WebP chunks a picture keeps; every other one (EXIF, XMP, any unknown one) goes. */
const META_WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]);
/** The GIF application blocks a picture keeps: the loop count only. */
const META_GIF_APPS = new Set(["NETSCAPE2.0", "ANIMEXTS1.0"]);

const metaAscii = (b: Uint8Array, at: number, n: number): string => {
  let s = "";
  for (let i = at; i < at + n && i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};

/** What an Exif block (from its "II" or "MM") says in its first directory: whether it holds the GPS pointer (tag 0x8825,
 *  a place), and how the picture is turned (tag 0x0112, 1 to 8; 0 when it does not say). */
function metaExifDir(t: Uint8Array): { gps: boolean; turn: number; turnOnly: boolean } {
  const r = { gps: false, turn: 0, turnOnly: false };
  // Some writers put "Exif\0\0" before the block where the kind's own rule puts none.
  if (metaAscii(t, 0, 6) === "Exif\0\0") t = t.subarray(6);
  if (t.length < 8) return r;
  const le = t[0] === 0x49 && t[1] === 0x49;
  if (!le && !(t[0] === 0x4d && t[1] === 0x4d)) return r;
  const u16 = (o: number) => le ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1];
  const u32 = (o: number) => le ? (t[o] | (t[o + 1] << 8) | (t[o + 2] << 16) | (t[o + 3] << 24)) >>> 0 : ((t[o] << 24) | (t[o + 1] << 16) | (t[o + 2] << 8) | t[o + 3]) >>> 0;
  if (u16(2) !== 42) return r;
  const ifd = u32(4);
  if (ifd + 2 > t.length) return r;
  const n = u16(ifd);
  for (let i = 0; i < n && ifd + 2 + i * 12 + 12 <= t.length; i++) {
    const e = ifd + 2 + i * 12, tag = u16(e);
    if (tag === 0x8825) r.gps = true;
    if (tag === 0x0112 && u16(e + 2) === 3 && u32(e + 4) === 1) { const v = u16(e + 8); if (v >= 1 && v <= 8) r.turn = v; }
  }
  // The block this walk writes in a JPEG's place: the turn alone, and no directory after it.
  r.turnOnly = n === 1 && r.turn > 1 && ifd + 18 <= t.length && u32(ifd + 14) === 0 && t.length <= 64;
  return r;
}
const metaExifGps = (t: Uint8Array): boolean => metaExifDir(t).gps;
/** The one Exif segment a JPEG keeps when its Exif turned it: that turn alone, so the picture still stands the right way. */
const metaTurnSegment = (turn: number): Uint8Array => new Uint8Array([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0,
  0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0]);
/** Whether XMP words name a place. */
const metaXmpGps = (b: Uint8Array): boolean => /GPS(Latitude|Longitude|Altitude)/.test(metaAscii(b, 0, Math.min(b.length, 1 << 20)));

/** Walk a picture's parts. With `strip`, also the picture again without its hidden parts: every part copied as it was,
 *  the hidden ones left out, nothing decoded or drawn again (so not one pixel changes). An error when the parts do not walk
 *  as their kind's must: such a picture is neither described nor sent. */
export function imageMetaWalk(b: Uint8Array, strip: boolean): { facts: ImageMetaFacts; bytes: Uint8Array | null } | { error: string } {
  const out: Uint8Array[] = [];
  const keep = (from: number, to: number) => { if (strip) out.push(b.subarray(from, to)); };
  const hidden: string[] = [];
  const hide = (name: string) => { if (!hidden.includes(name)) hidden.push(name); };
  let gps = false, width = 0, height = 0, frames = 0;
  const join = (): Uint8Array => {
    let n = 0;
    for (const p of out) n += p.length;
    const r = new Uint8Array(n);
    let at = 0;
    for (const p of out) { r.set(p, at); at += p.length; }
    return r;
  };
  const bad = (why: string) => ({ error: `its parts do not walk as a picture's must (${why})` });
  const done = (kind: ImageMetaFacts["kind"], bytes: Uint8Array | null) =>
    width > 0 && height > 0 ? { facts: { kind, width, height, frames: Math.max(frames, 1), hidden, gps }, bytes } : bad("no size");
  const n = b.length;

  // PNG: the signature, then chunks (length, type, data, CRC) to IEND.
  if (n >= 8 && b[0] === 0x89 && metaAscii(b, 1, 3) === "PNG" && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    keep(0, 8);
    let at = 8, first = true;
    for (;;) {
      if (at + 12 > n) return bad("a chunk runs past the end");
      const len = ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
      const type = metaAscii(b, at + 4, 4);
      if (!/^[A-Za-z]{4}$/.test(type) || len > n - at - 12) return bad("a chunk is not whole");
      const data = b.subarray(at + 8, at + 8 + len), end = at + 12 + len;
      if (first !== (type === "IHDR")) return bad("IHDR is not first");
      if (type === "IHDR") {
        if (len !== 13) return bad("IHDR is not 13 bytes");
        width = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
        height = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
      }
      if (type === "acTL" && len >= 4) frames = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      if (META_PNG_KEEP.has(type)) keep(at, end);
      else {
        if (type === "eXIf") { hide("Exif (camera, time)"); if (metaExifGps(data)) gps = true; }
        else if (type === "tEXt" || type === "zTXt" || type === "iTXt") {
          hide("text");
          if (type === "iTXt" && metaXmpGps(data)) gps = true;
        } else if (type === "tIME") hide("time");
        else hide(`a ${type} part`);
      }
      first = false;
      at = end;
      if (type === "IEND") break;
    }
    if (at < n) hide("bytes after its end");
    return done("png", strip ? join() : null);
  }

  // JPEG: SOI, then segments; after a scan its coded data runs to the next marker that is not a restart or a stuffed 0xFF.
  if (n >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    keep(0, 2);
    let at = 2, turned = false;
    for (;;) {
      if (at + 2 > n) return bad("it ends before its end marker");
      if (b[at] !== 0xff) return bad("a segment does not start with 0xFF");
      const m = b[at + 1];
      // Fill bytes (0xFF 0xFF ...) before a marker.
      if (m === 0xff) { at++; continue; }
      if (m === 0xd9) { keep(at, at + 2); at += 2; break; }
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { keep(at, at + 2); at += 2; continue; }
      if (at + 4 > n) return bad("a segment runs past the end");
      const len = (b[at + 2] << 8) | b[at + 3];
      if (len < 2 || at + 2 + len > n) return bad("a segment is not whole");
      const data = b.subarray(at + 4, at + 2 + len), end = at + 2 + len;
      const isSof = (m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
      if (isSof) {
        if (len < 8) return bad("a frame header is too short");
        height = (data[1] << 8) | data[2];
        width = (data[3] << 8) | data[4];
        frames = 1;
      }
      const app = m >= 0xe0 && m <= 0xef;
      const id = app ? metaAscii(data, 0, 14) : "";
      const kept = !app && m !== 0xfe ? true
        : m === 0xe0 ? id.startsWith("JFIF\0") || id.startsWith("JFXX\0")
        : m === 0xe2 ? id.startsWith("ICC_PROFILE\0")
        : m === 0xee ? id.startsWith("Adobe")
        : false;
      if (kept) keep(at, end);
      else if (m === 0xfe) hide("a comment");
      else if (m === 0xe1 && id.startsWith("Exif\0") && metaExifDir(data.subarray(6)).turnOnly) {
        // The turn alone (what this walk leaves): kept as it is, and nothing hidden in it.
        if (!turned) { keep(at, end); turned = true; }
      } else if (m === 0xe1 && id.startsWith("Exif\0")) {
        hide("Exif (camera, time)");
        const dir = metaExifDir(data.subarray(6));
        if (dir.gps) gps = true;
        // Its turn stays (a phone's photo is stored on its side and turned by this tag), and nothing else of it.
        if (dir.turn > 1 && strip && !turned) { out.push(metaTurnSegment(dir.turn)); turned = true; }
      }
      else if (m === 0xe1) { hide("XMP"); if (metaXmpGps(data)) gps = true; }
      else if (m === 0xe2 && id.startsWith("MPF\0")) hide("a second picture (MPF)");
      else if (m === 0xed) hide("IPTC (words, names, places)");
      else hide(`an APP${m - 0xe0} part`);
      at = end;
      if (m === 0xda) {
        // The coded data: to the next marker (0xFF then not 0x00, not a restart, not a fill byte).
        const start = at;
        while (at + 1 < n && !(b[at] === 0xff && b[at + 1] !== 0x00 && !(b[at + 1] >= 0xd0 && b[at + 1] <= 0xd7) && b[at + 1] !== 0xff)) at++;
        if (at + 1 >= n) return bad("its coded data has no end");
        keep(start, at);
      }
    }
    if (at < n) hide("bytes after its end (a second picture or a video)");
    return done("jpg", strip ? join() : null);
  }

  // WebP: RIFF, its size, WEBP, then chunks (FourCC, size, data, a pad byte to even).
  if (n >= 12 && metaAscii(b, 0, 4) === "RIFF" && metaAscii(b, 8, 4) === "WEBP") {
    const riff = (b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0;
    if (riff < 4 || riff + 8 > n) return bad("its RIFF size is not its length");
    const stop = riff + 8;
    keep(0, 12);
    let at = 12, x = -1;
    while (at < stop) {
      if (at + 8 > stop) return bad("a chunk runs past the end");
      const cc = metaAscii(b, at, 4);
      const len = (b[at + 4] | (b[at + 5] << 8) | (b[at + 6] << 16) | (b[at + 7] << 24)) >>> 0;
      const end = at + 8 + len + (len & 1);
      if (len > stop - at - 8 || end > stop + (len & 1)) return bad("a chunk is not whole");
      const data = b.subarray(at + 8, at + 8 + len);
      if (cc === "VP8X" && len >= 10) {
        width = 1 + (data[4] | (data[5] << 8) | (data[6] << 16));
        height = 1 + (data[7] | (data[8] << 8) | (data[9] << 16));
      } else if (cc === "VP8 " && len >= 10 && width === 0) {
        width = (data[6] | (data[7] << 8)) & 0x3fff;
        height = (data[8] | (data[9] << 8)) & 0x3fff;
      } else if (cc === "VP8L" && len >= 5 && width === 0) {
        if (data[0] !== 0x2f) return bad("a lossless picture's signature is wrong");
        const v = (data[1] | (data[2] << 8) | (data[3] << 16) | (data[4] << 24)) >>> 0;
        width = (v & 0x3fff) + 1;
        height = ((v >>> 14) & 0x3fff) + 1;
      }
      if (cc === "ANMF") frames++;
      if (META_WEBP_KEEP.has(cc)) {
        if (cc === "VP8X") x = out.length;
        keep(at, Math.min(end, n));
      } else if (cc === "EXIF") { hide("Exif (camera, time)"); if (metaExifGps(data)) gps = true; }
      else if (cc === "XMP ") { hide("XMP"); if (metaXmpGps(data)) gps = true; }
      else hide(`a ${cc.trim() || "nameless"} part`);
      at = end;
    }
    if (stop < n) hide("bytes after its end");
    if (!strip) return done("webp", null);
    // The extended header's flags no longer say Exif or XMP; the RIFF size is the new length.
    if (x >= 0) {
      const v = new Uint8Array(out[x]);
      v[8] &= ~0x0c;
      out[x] = v;
    }
    const r = join();
    const size = r.length - 8;
    r[4] = size & 0xff; r[5] = (size >>> 8) & 0xff; r[6] = (size >>> 16) & 0xff; r[7] = (size >>> 24) & 0xff;
    return done("webp", r);
  }

  // GIF: the header and screen (and its colour table), then blocks to the trailer; every data run in sub-blocks.
  if (n >= 13 && metaAscii(b, 0, 3) === "GIF" && (metaAscii(b, 3, 3) === "87a" || metaAscii(b, 3, 3) === "89a")) {
    width = b[6] | (b[7] << 8);
    height = b[8] | (b[9] << 8);
    let at = 13 + (b[10] & 0x80 ? 3 * (1 << ((b[10] & 7) + 1)) : 0);
    if (at > n) return bad("its colour table runs past the end");
    keep(0, at);
    /** Past a run of sub-blocks starting at `p`: the index after its 0 block, or -1. */
    const subs = (p: number): number => {
      while (p < n) {
        const k = b[p];
        if (k === 0) return p + 1;
        p += 1 + k;
      }
      return -1;
    };
    for (;;) {
      if (at >= n) return bad("it ends before its trailer");
      const t = b[at];
      if (t === 0x3b) { keep(at, at + 1); at++; break; }
      if (t === 0x2c) {
        if (at + 10 > n) return bad("a frame's header runs past the end");
        const flags = b[at + 9];
        let p = at + 10 + (flags & 0x80 ? 3 * (1 << ((flags & 7) + 1)) : 0);
        if (p + 1 > n) return bad("a frame runs past the end");
        p = subs(p + 1);
        if (p < 0) return bad("a frame's data has no end");
        keep(at, p);
        frames++;
        at = p;
        continue;
      }
      if (t === 0x21) {
        if (at + 2 > n) return bad("an extension runs past the end");
        const label = b[at + 1];
        const p = subs(at + 2);
        if (p < 0) return bad("an extension has no end");
        const app = label === 0xff && b[at + 2] === 11 ? metaAscii(b, at + 3, 11) : "";
        if (label === 0xf9 || label === 0x01 || (label === 0xff && META_GIF_APPS.has(app))) keep(at, p);
        else if (label === 0xfe) hide("a comment");
        else if (label === 0xff && app === "XMP DataXMP") { hide("XMP"); if (metaXmpGps(b.subarray(at + 14, p))) gps = true; }
        else hide(label === 0xff ? `an application part (${app.replace(/[^\x20-\x7e]/g, "?")})` : "an unknown extension");
        at = p;
        continue;
      }
      return bad("a block of an unknown kind");
    }
    if (at < n) hide("bytes after its end");
    return done("gif", strip ? join() : null);
  }
  return { error: "it is not a PNG, JPEG, GIF or WebP picture" };
}
// <<< IMAGE META

/** An image's name on disk: the message's own file name without ".json", then -1 to -4, then what it is. */
export function imageName(stem: string, n: number, ext: ImageExt): string {
  return `${stem}-${n}.${ext}`;
}

/** Megabytes to one decimal, for a note a person reads. */
export function mb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

/** Read a response's body up to `cap` bytes. null when it is longer: the rest is never read, whatever the size the
 *  sender declared (a declared size is a claim; the count of bytes read is not). */
export async function readCapped(res: Response, cap: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > cap) { try { await res.body?.cancel(); } catch { /* already closed */ } return null; }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > cap) { try { await reader.cancel(); } catch { /* already closed */ } return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export type ImageFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Download one image: at most IMAGE_MAX_BYTES, in IMAGE_FETCH_TIMEOUT_MS, never following a redirect (the address was
 *  checked; where it points next was not). The reason on failure names no address: Discord's carries a signature and
 *  Telegram's carries the bot's token. */
export function fetchImage(url: string, doFetch: ImageFetch = fetch): Promise<{ bytes: Uint8Array } | { error: string }> {
  return fetchCapped(url, IMAGE_MAX_BYTES, doFetch);
}

/** Download one file the way fetchImage does, at most `cap` bytes (Files in: FILE_IN_MAX_BYTES). */
export async function fetchCapped(url: string, cap: number, doFetch: ImageFetch = fetch): Promise<{ bytes: Uint8Array } | { error: string }> {
  let res: Response;
  try {
    res = await doFetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) });
  } catch (e) {
    return { error: e instanceof Error && e.name === "TimeoutError" ? "it took too long to download" : "it could not be downloaded" };
  }
  if (res.status !== 200) { try { await res.body?.cancel(); } catch { /* already closed */ } return { error: `it could not be downloaded (the server answered ${res.status})` }; }
  let bytes: Uint8Array | null;
  try { bytes = await readCapped(res, cap); }
  catch { return { error: "it could not be downloaded" }; }
  if (!bytes) return { error: `it is larger than ${mb(cap)}` };
  return { bytes };
}

/** What becomes of one candidate's bytes: the type it is, or why it is not taken. */
export function imageVerdict(bytes: Uint8Array): { ext: ImageExt } | { error: string } {
  if (bytes.length === 0) return { error: "it is empty" };
  if (bytes.length > IMAGE_MAX_BYTES) return { error: `it is larger than ${mb(IMAGE_MAX_BYTES)}` };
  const ext = imageKind(bytes);
  return ext ? { ext } : { error: "it is not a PNG, JPEG, GIF or WebP image" };
}

/** Write `name` in `dir` only if it is not there yet, through a temp file and a rename. */
export function writeNewBytes(dir: string, name: string, bytes: Uint8Array): "written" | "exists" | { error: string } {
  try {
    Deno.mkdirSync(dir, { recursive: true });
    try { Deno.lstatSync(`${dir}/${name}`); return "exists"; } catch { /* free */ }
    const tmp = `${dir}/.${name}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    Deno.writeFileSync(tmp, bytes);
    try { Deno.renameSync(tmp, `${dir}/${name}`); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return "written";
  } catch (e) { return { error: (e instanceof Error ? e.name : "error").slice(0, 60) }; }
}

/** One image a message came with, before it is fetched: where its bytes are, and what its sender called it (shown to no
 *  model: only its place in the message, 1 to n, is). `declared` is the size the sender's side stated, when it did. */
export interface ImageCandidate { get: () => Promise<{ bytes: Uint8Array } | { error: string }>; declared?: number }

/**
 * Take a message's images: the first IMAGES_PER_MESSAGE candidates, each fetched, checked and written as
 * <stem>-<n>.<ext> in `dir`, until the day's count is used up. Returns the names written and one line for each that
 * was not taken, by its place in the message. Never throws: an image that cannot be taken is a note, and the message
 * it came with is delivered all the same. `cap` (an issue desk's allowance a ticket) stops it after `cap.max` images, with
 * its own words; without it a message takes what it always took.
 */
export async function takeImages(dir: string, stem: string, candidates: ImageCandidate[], takenToday: number, cap?: { max: number; why: string }): Promise<{ images: string[]; notes: string[]; taken: number }> {
  const images: string[] = [], notes: string[] = [];
  let taken = 0;
  for (let i = 0; i < candidates.length; i++) {
    const n = i + 1;
    if (n > IMAGES_PER_MESSAGE) { notes.push(`${candidates.length - IMAGES_PER_MESSAGE} more not taken: at most ${IMAGES_PER_MESSAGE} images a message`); break; }
    if (cap && images.length >= cap.max) { notes.push(`image ${n} and any after it not taken: ${cap.why}`); break; }
    if (takenToday + taken >= IMAGES_PER_DAY) { notes.push(`image ${n} and any after it not taken: today's limit of ${IMAGES_PER_DAY} images is reached`); break; }
    const c = candidates[i];
    if (typeof c.declared === "number" && c.declared > IMAGE_MAX_BYTES) { notes.push(`image ${n} not taken: it is larger than ${mb(IMAGE_MAX_BYTES)}`); continue; }
    let got: { bytes: Uint8Array } | { error: string };
    try { got = await c.get(); } catch { got = { error: "it could not be downloaded" }; }
    if ("error" in got) { notes.push(`image ${n} not taken: ${got.error}`); continue; }
    const v = imageVerdict(got.bytes);
    if ("error" in v) { notes.push(`image ${n} not taken: ${v.error}`); continue; }
    const name = imageName(stem, n, v.ext);
    const w = writeNewBytes(dir, name, got.bytes);
    if (w === "written" || w === "exists") { images.push(name); if (w === "written") taken++; }
    else notes.push(`image ${n} not taken: it could not be written here`);
  }
  return { images, notes, taken };
}

/* ---- Files in: text files that come with a message -------------------------------------------------------------------
 *
 * With a connector's Files switch on (the operator, 7 December 2026), everything a picture does on the way in, a text file does
 * too: only with a message from someone who may already give that Prop instructions, named by the courier
 * (<message id>-f<n>.<ext>, never by its sender), read up to the cap and no further, written once and never over a file.
 * A file is taken when its sender's name ends in .txt, .md, .csv or .json and its bytes are real text: valid UTF-8, no NUL
 * byte, not empty. The sender's name decides only which of the four the saved file is called; it is never a path, and no
 * model is shown it. Anything else stays named and dropped, as before. The limits are the pictures', counted apart. */

/** The largest text file taken in (PROMPIT's CONNECTOR_FILE_IN_MAX_BYTES; pinned by a test). */
export const FILE_IN_MAX_BYTES = 4 * 1024 * 1024;
/** Text files taken from one message at most; the rest are said (PROMPIT's CONNECTOR_FILES_IN_PER_MESSAGE; pinned). */
export const FILES_IN_PER_MESSAGE = 4;
/** Text files a connector takes in a day at most, apart from pictures (PROMPIT's CONNECTOR_FILES_IN_PER_DAY; pinned). */
export const FILES_IN_PER_DAY = 40;
/** What a file taken in may be called (PROMPIT's FILE_IN_EXTS; pinned). */
export const FILE_IN_EXTS = ["txt", "md", "csv", "json"] as const;
export type FileInExt = typeof FILE_IN_EXTS[number];

/** The one of the four a sender's file name ends in, lower case, or null. Only its last extension is read: a name with a
 *  path in it is never a path here. */
export function fileInExt(name: unknown): FileInExt | null {
  if (typeof name !== "string" || name.length > 1000) return null;
  const e = /\.([A-Za-z]{2,4})$/.exec(name)?.[1]?.toLowerCase() ?? "";
  return (FILE_IN_EXTS as readonly string[]).includes(e) ? e as FileInExt : null;
}

/** Word and PowerPoint files in: which of the four a sender's file is taken as, and, for a .docx or .pptx (office.ts), that
 *  its words are what is taken: they are written as a .txt. null for anything else, which stays named and dropped. */
export function fileInKind(name: unknown): { ext: FileInExt; office?: OfficeKind } | null {
  const ext = fileInExt(name);
  if (ext) return { ext };
  const office = officeKind(name);
  return office ? { ext: "txt", office } : null;
}

/** A file's name on disk: the message's own file name without ".json", then -f1 to -f4, then which of the four it is. */
export function fileInName(stem: string, n: number, ext: FileInExt): string {
  return `${stem}-f${n}.${ext}`;
}

/** Whether bytes are text a Prop may be handed: not empty, within the size, no NUL byte, valid UTF-8 (a fatal decode). */
export function fileInVerdict(bytes: Uint8Array): { ok: true } | { error: string } {
  if (bytes.length === 0) return { error: "it is empty" };
  if (bytes.length > FILE_IN_MAX_BYTES) return { error: `it is larger than ${mb(FILE_IN_MAX_BYTES)}` };
  if (bytes.includes(0)) return { error: "it holds a NUL byte, so it is not text" };
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return { error: "it is not UTF-8 text" }; }
  return { ok: true };
}

/** One text file a message came with, before it is fetched: which of the four its name says, where its bytes are, and the
 *  size its sender's side stated, when it did. `office`: a Word or PowerPoint file, whose words are taken (as a .txt). */
export interface FileCandidate { ext: FileInExt; office?: OfficeKind; get: () => Promise<{ bytes: Uint8Array } | { error: string }>; declared?: number }

/** The most a candidate is downloaded: a text file's cap, or a Word or PowerPoint file's own. */
export function fileInCap(c: { office?: OfficeKind }): number {
  return c.office ? OFFICE_IN_MAX_BYTES : FILE_IN_MAX_BYTES;
}

/** Take a message's text files as takeImages takes its pictures: the first FILES_IN_PER_MESSAGE, each fetched, checked and
 *  written as <stem>-f<n>.<ext> in `dir`, until the day's count is used up. One note for each not taken, by its place among
 *  the message's text files. Never throws: the message is delivered all the same. */
export async function takeFiles(dir: string, stem: string, candidates: FileCandidate[], takenToday: number): Promise<{ files: string[]; notes: string[]; taken: number }> {
  const files: string[] = [], notes: string[] = [];
  let taken = 0;
  for (let i = 0; i < candidates.length; i++) {
    const n = i + 1;
    if (n > FILES_IN_PER_MESSAGE) { notes.push(`${candidates.length - FILES_IN_PER_MESSAGE} more not taken: at most ${FILES_IN_PER_MESSAGE} files a message`); break; }
    if (takenToday + taken >= FILES_IN_PER_DAY) { notes.push(`file ${n} and any after it not taken: today's limit of ${FILES_IN_PER_DAY} files is reached`); break; }
    const c = candidates[i];
    const cap = fileInCap(c);
    if (typeof c.declared === "number" && c.declared > cap) { notes.push(`file ${n} not taken: it is larger than ${mb(cap)}`); continue; }
    let got: { bytes: Uint8Array } | { error: string };
    try { got = await c.get(); } catch { got = { error: "it could not be downloaded" }; }
    if ("error" in got) { notes.push(`file ${n} not taken: ${got.error}`); continue; }
    // Word and PowerPoint: the words, never the file. The note says where they came from, and the original's size and
    // the start of its SHA-256, which PROMPIT's file-in audit line repeats.
    let bytes = got.bytes, from = "";
    if (c.office) {
      const r = await officeText(got.bytes, c.office);
      if ("error" in r) { notes.push(`file ${n} not taken: ${r.error}`); continue; }
      from = `file ${n} is the text of a ${c.office === "docx" ? "Word" : "PowerPoint"} file (${Math.max(1, Math.round(got.bytes.length / 1024))} KB, sha256 ${(await sha256Hex(got.bytes)).slice(0, 16)}): pictures, layout, comments and notes are not in it`;
      bytes = new TextEncoder().encode(r.text);
    }
    const v = fileInVerdict(bytes);
    if ("error" in v) { notes.push(`file ${n} not taken: ${v.error}`); continue; }
    const name = fileInName(stem, n, c.ext);
    const w = writeNewBytes(dir, name, bytes);
    if (w === "written" || w === "exists") { files.push(name); if (from) notes.push(from); if (w === "written") taken++; }
    else notes.push(`file ${n} not taken: it could not be written here`);
  }
  return { files, notes, taken };
}

/* ---- Discord ------------------------------------------------------------------------------------------------------- */

/** The one host a Discord attachment is downloaded from (the courier's run line carries it only while Discord images are
 *  on: PROMPIT's DISCORD_IMAGE_NET_HOST; pinned by a test). */
export const DISCORD_IMAGE_HOST = "cdn.discordapp.com";

/** A Discord attachment's address as the courier will fetch it, or null: https, exactly Discord's CDN host, its
 *  attachments path, no port, no user. The address comes from Discord's own answer, in the message's `attachments`;
 *  a link in the text or in an embed is never fetched. */
export function discordImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 1000) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.hostname !== DISCORD_IMAGE_HOST || u.port !== "" || u.username !== "" || u.password !== "") return null;
  if (!u.pathname.startsWith("/attachments/")) return null;
  return u.href;
}

/** The types Discord may say an attachment is that are worth downloading on an issue desk (its `content_type`, a claim:
 *  what the file is, is still decided by its first bytes). */
export const DISCORD_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** A Discord message's attachments as candidates: each with a usable address; the others are left to the names list
 *  the message already carries. `skipNonImages` (an issue desk, where anyone may post): one Discord says is something
 *  other than the four image types keeps its place but is never downloaded. */
export function discordCandidates(attachments: unknown, doFetch: ImageFetch = fetch, skipNonImages = false, leaveFiles = false): ImageCandidate[] {
  const out: ImageCandidate[] = [];
  for (const x of Array.isArray(attachments) ? attachments : []) {
    const a = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const url = discordImageUrl(a.url);
    if (!url) continue;
    // Files in: with Files on, a text file is one of the message's files (discordFileCandidates), not a picture that fails.
    if (leaveFiles && fileInKind(a.filename)) continue;
    const size = Number(a.size);
    const said = typeof a.content_type === "string" ? a.content_type.split(";")[0].trim().toLowerCase() : "";
    if (skipNonImages && said && !DISCORD_IMAGE_TYPES.includes(said)) {
      out.push({ get: () => Promise.resolve({ error: "Discord says it is not a PNG, JPEG, GIF or WebP image" }) });
      continue;
    }
    out.push({ get: () => fetchImage(url, doFetch), ...(Number.isFinite(size) && size >= 0 ? { declared: size } : {}) });
  }
  return out;
}

/** Files in: a Discord message's text files as candidates, from its own `attachments` only, each through discordImageUrl's
 *  checks (https, exactly the CDN host, the attachments path; never a link in the text or an embed). */
export function discordFileCandidates(attachments: unknown, doFetch: ImageFetch = fetch): FileCandidate[] {
  const out: FileCandidate[] = [];
  for (const x of Array.isArray(attachments) ? attachments : []) {
    const a = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const kind = fileInKind(a.filename);
    const url = discordImageUrl(a.url);
    if (!kind || !url) continue;
    const size = Number(a.size);
    out.push({ ...kind, get: () => fetchCapped(url, fileInCap(kind), doFetch), ...(Number.isFinite(size) && size >= 0 ? { declared: size } : {}) });
  }
  return out;
}

/* ---- Telegram ------------------------------------------------------------------------------------------------------ */

/** A path Telegram's getFile answered, as it may appear in a download address: its own plain form, nothing that climbs. */
export const TELEGRAM_FILE_PATH_RE = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$/;

/** The file a Telegram message carries as an image, or null: the largest size of a photo that is within the cap, or a
 *  document its sender marked as an image. What it really is is decided by its bytes, after the download. */
export function telegramImageRef(m: Record<string, unknown>): { file_id: string; declared?: number } | null {
  const ok = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
  if (Array.isArray(m.photo)) {
    const sizes = m.photo.filter((p): p is Record<string, unknown> => !!p && typeof p === "object" && !Array.isArray(p) && ok((p as Record<string, unknown>).file_id));
    // Telegram lists a photo's sizes smallest first; the largest that fits is the one taken.
    for (let i = sizes.length - 1; i >= 0; i--) {
      const s = Number(sizes[i].file_size);
      if (!Number.isFinite(s) || s <= IMAGE_MAX_BYTES) return { file_id: sizes[i].file_id as string, ...(Number.isFinite(s) ? { declared: s } : {}) };
    }
    return sizes.length ? { file_id: sizes[0].file_id as string, declared: Number(sizes[0].file_size) || undefined } : null;
  }
  const d = m.document && typeof m.document === "object" && !Array.isArray(m.document) ? m.document as Record<string, unknown> : null;
  if (d && ok(d.file_id) && typeof d.mime_type === "string" && /^image\/(png|jpeg|gif|webp)$/i.test(d.mime_type)) {
    const s = Number(d.file_size);
    return { file_id: d.file_id, ...(Number.isFinite(s) ? { declared: s } : {}) };
  }
  return null;
}

/** Files in: the text file a Telegram message carries as a document, or null: its sender's name ends in one of the four,
 *  or in .docx or .pptx (its words are taken). What it really is is decided by its bytes, after the download. */
export function telegramFileRef(m: Record<string, unknown>): { file_id: string; ext: FileInExt; office?: OfficeKind; declared?: number } | null {
  const d = m.document && typeof m.document === "object" && !Array.isArray(m.document) ? m.document as Record<string, unknown> : null;
  if (!d || typeof d.file_id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(d.file_id)) return null;
  const kind = fileInKind(d.file_name);
  if (!kind) return null;
  const s = Number(d.file_size);
  return { file_id: d.file_id, ...kind, ...(Number.isFinite(s) && d.file_size !== undefined && d.file_size !== null ? { declared: s } : {}) };
}

/* ---- sending -------------------------------------------------------------------------------------------------------- */

/** Where PROMPIT freezes an approved request's image, in the courier's own folder (PROMPIT's OUTBOX_IMAGES_DIR; pinned). */
export const OUTBOX_IMAGES_DIR = "outbox-images";
export const IMAGE_SHA_RE = /^[0-9a-f]{64}$/;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** The image an approved request names, from this courier's own folder: the file PROMPIT froze at the approval, and
 *  only if it is still exactly that (its hash) and still an image of the type its name says. The request carries a hash
 *  and a type, never a path: nothing a model wrote decides which file is read. */
export async function frozenImage(dir: string, sha: unknown, ext: unknown): Promise<{ bytes: Uint8Array; ext: ImageExt; name: string } | { error: string }> {
  if (typeof sha !== "string" || !IMAGE_SHA_RE.test(sha) || typeof ext !== "string" || !(IMAGE_EXTS as readonly string[]).includes(ext)) return { error: "the request's image is not named the way PROMPIT names one" };
  // `dir` is the courier's own folder, with or without its last slash (the passes are handed it both ways).
  const path = `${dir.replace(/[\\/]+$/, "")}/${OUTBOX_IMAGES_DIR}/${sha}.${ext}`;
  let bytes: Uint8Array;
  try {
    const st = Deno.lstatSync(path);
    if (!st.isFile || st.isSymlink) return { error: "the image PROMPIT kept for this request is not a plain file" };
    if (st.size > IMAGE_MAX_BYTES) return { error: `the image is larger than ${mb(IMAGE_MAX_BYTES)}` };
    bytes = Deno.readFileSync(path);
  } catch { return { error: "the image PROMPIT kept for this request is not there (approve it again)" }; }
  if (await sha256Hex(bytes) !== sha) return { error: "the image is not the one that was approved" };
  if (imageKind(bytes) !== ext) return { error: "the image is not the type its name says" };
  // The media plan's Wave 3 (3B): what the picture hides (camera, place, time, words, a second picture, bytes after its
  // end) is taken off before it goes, part by part, so not one pixel changes; a picture whose parts do not walk as its
  // kind's must is not sent. The kept file stays as it was approved (its hash is the approval's).
  const clean = imageMetaWalk(bytes, true);
  if ("error" in clean || !clean.bytes || clean.facts.kind !== ext) return { error: `the image's hidden parts could not be taken off, so it is not sent (${"error" in clean ? clean.error : "its kind changed"})` };
  return { bytes: clean.bytes, ext: ext as ImageExt, name: `image.${ext}` };
}

/** Next version ("Prop: Record a page as a GIF"): whether a request names a page for PROMPIT to record as a GIF (`gif`).
 *  Its picture is the GIF PROMPIT recorded and froze, never the page: the courier sends it exactly as an image (the frozen
 *  file an approval or a ticket names). A courier that did not know this field sent such a request's words alone by the
 *  operator's rule; PROMPIT asks for this function by name before it lets one into outbox/ (prompit_gif.ts). */
export function namesGif(o: Record<string, unknown>): boolean {
  return o.gif !== undefined && o.gif !== null && o.gif !== "";
}

/** Whether a request, pending or approved, names an image: the path a model wrote (`image`), or what PROMPIT put beside
 *  it at the approval (`image_sha256`, `image_ext`). A request that names one goes out without the operator only by
 *  their own rule and with PROMPIT's ticket (ruledImage, v12.54); otherwise never. Next version: a GIF of a page is a
 *  picture too (namesGif). */
export function namesImage(o: Record<string, unknown>): boolean {
  return (o.image !== undefined && o.image !== null && o.image !== "") || "image_sha256" in o || "image_ext" in o || namesGif(o);
}

export type FrozenImage = { bytes: Uint8Array; ext: ImageExt; name: string };

/** The image an approved request carries, loaded from this courier's own folder, or why the request cannot go; null when
 *  it names none. `on` is the operator's switch for this connector, read again every pass. The courier never deletes a
 *  frozen image: two requests approved with the very same bytes share one file, so PROMPIT, which knows every request
 *  still waiting, clears the ones no request names (prompit_images.ts sweepFrozenImages). */
export async function approvedImage(dir: string, o: Record<string, unknown>, on: boolean, label: string): Promise<null | { img: FrozenImage } | { error: string }> {
  if (!namesImage(o)) return null;
  if (!on) return { error: `images are switched off for ${label} (DEPLOY, ${label})` };
  if (o.image_sha256 === undefined) return { error: "its image was not approved in PROMPIT's OUTBOX" };
  const f = await frozenImage(dir, o.image_sha256, o.image_ext);
  return "error" in f ? f : { img: f };
}

/** One part of a form: text, or a file. v12.85: the file is an image or a video, typed by what it is (fileMime). */
export function imageForm(fields: Record<string, string>, fileField: string, img: FrozenFile): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append(fileField, new Blob([img.bytes as BlobPart], { type: fileMime(img) }), img.name);
  return fd;
}

/** Base64 in lines of 76, as a mail attachment is written. */
export function base64Lines(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const b64 = btoa(bin);
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\r\n");
}

/** Base64 text to bytes, or null when it is not base64 or would be larger than `cap` (decided from its length, before
 *  anything is decoded). Line breaks and spaces are allowed, as mail writes them. */
export function base64Bytes(text: string, cap: number): Uint8Array | null {
  const clean = text.replace(/[\r\n\t ]+/g, "");
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  if (clean.length / 4 * 3 > cap + 2) return null;
  let bin: string;
  try { bin = atob(clean); } catch { return null; }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.length > cap ? null : out;
}

/* ---- v12.54: an image that goes by the operator's rule ---------------------------------------------------------------
 *
 * PROMPIT's half is prompit_images.ts (writeRuleTicket), which says why. The ticket for one request is
 *
 *     <this courier's folder>/outbox-images/by-rule/<ticket name>.json
 *     { v, project, name, request_sha256, image_sha256, image_ext, image_bytes, at }
 *
 * and its name is a hash of the project's name AS THIS COURIER HOLDS IT, the request's file name and the SHA-256 of the
 * request's bytes. So the courier looks for exactly one file, worked out from what it is about to send, and nothing a
 * model wrote in the request chooses a picture: the image's hash and type come from the ticket alone. */

/** Where PROMPIT keeps the tickets, under OUTBOX_IMAGES_DIR (PROMPIT's RULE_TICKETS_DIR; pinned by a test). */
export const RULE_TICKETS_DIR = "by-rule";
/** A project's name as a ticket holds it (PROMPIT's RULE_PROJECT_MAX; pinned). */
export const RULE_PROJECT_MAX = 60;

/** The file name of the ticket for one request (PROMPIT's ruleTicketName; the two are held equal by a test). */
export async function ruleTicketName(project: string, name: string, requestSha: string): Promise<string> {
  return await sha256Hex(new TextEncoder().encode(`${project.slice(0, RULE_PROJECT_MAX)}\n${name}\n${requestSha}`)) + ".json";
}

/** The image PROMPIT ticketed for the pending request `name` of `project`, whose bytes are `request`: the frozen file,
 *  checked as an approved one is (frozenImage). Null when there is no ticket for exactly this request; an error when
 *  there is one and the picture it names cannot be sent. */
export async function ruleImage(dir: string, project: string, name: string, request: Uint8Array): Promise<null | { img: FrozenImage; sha256: string } | { error: string }> {
  const requestSha = await sha256Hex(request);
  const path = `${dir.replace(/[\\/]+$/, "")}/${OUTBOX_IMAGES_DIR}/${RULE_TICKETS_DIR}/${await ruleTicketName(project, name, requestSha)}`;
  let t: Record<string, unknown>;
  try {
    const st = Deno.lstatSync(path);
    if (!st.isFile || st.isSymlink || st.size > 4000) return null;
    const x = JSON.parse(Deno.readTextFileSync(path));
    if (!x || typeof x !== "object" || Array.isArray(x)) return null;
    t = x;
  } catch { return null; }
  // The ticket says again what its name was made from: one for another project, another file or other bytes is not this one's.
  if (t.v !== 1 || t.project !== project.slice(0, RULE_PROJECT_MAX) || t.name !== name || t.request_sha256 !== requestSha) return null;
  const f = await frozenImage(dir, t.image_sha256, t.image_ext);
  return "error" in f ? f : { img: f, sha256: String(t.image_sha256) };
}

/** Whether the auto path may take a PENDING request that names an image, and with which picture (v12.54). Only when this
 *  connector's images are on (`on`, this courier's own copy; since 8 December 2026 an image goes where its reply goes,
 *  with no second switch), the request names its image by a path and carries none of the fields PROMPIT adds at an
 *  approval, and PROMPIT left a ticket for exactly these bytes whose picture is still what it froze. Null means what it
 *  always meant for an image: leave it in the outbox for a person. */
export async function ruledImage(dir: string, on: boolean, project: string, name: string, request: Uint8Array, o: Record<string, unknown>): Promise<{ img: FrozenImage; sha256: string } | null> {
  if (!on) return null;
  // Its image by a path, or (next version) the page of its GIF; one of the two, never both.
  const byPath = typeof o.image === "string" && !!o.image, byPage = typeof o.gif === "string" && !!o.gif;
  if (byPath === byPage) return null;
  if ("image_sha256" in o || "image_ext" in o || "image_bytes" in o) return null;
  const got = await ruleImage(dir, project, name, request);
  return got && !("error" in got) ? got : null;
}

/* ---- v12.85: one video out -------------------------------------------------------------------------------------------
 *
 * PROMPIT makes short videos now (WebM, into a project), and the operator asked for them to go out through the same three
 * connectors, safety first. Out only: nothing here takes a video IN, from anyone. PROMPIT's half is prompit_images.ts
 * (readOutVideo, freezeVideo), which says why; the walls are the image's, with two more:
 *
 *   - A video goes with the operator's approval (PROMPIT adds `video_sha256`, `video_bytes` then), or, since 8 December
 *     2026 (the operator: every file goes where its reply goes), by the rule its text goes by where this connector's videos are
 *     on, and only with PROMPIT's ticket for exactly that request (outbox-videos/by-rule/, ruledVideo). Without one, a
 *     pending request that names a video is left in the outbox for a person.
 *   - The bytes are the ones PROMPIT froze, in this courier's own folder (outbox-videos/<sha256>.webm).
 *     The courier reads that file again before every send and checks it all over: a plain file, within what THIS connector
 *     takes, its SHA-256 the one its name says, and a WebM by its first bytes. It never opens a project for a video.
 *
 * Each connector has its own size: Telegram's bots may send 50 MB, Discord takes 20 MB a file (its free limit since August
 * 2026), and an email carries 18 MB of video at most, so the whole message, in base64, stays under the 25 MB most mail
 * providers take. Over it, the request is not sent, and the reason is in its receipt and on the phone, as an image's is.
 * And at most VIDEOS_PER_DAY a day go through each connector; past it a request is filed as failed with that reason. */

/** The largest video PROMPIT reads for a request: the most any connector takes (PROMPIT's VIDEO_OUT_MAX_BYTES; pinned). */
export const VIDEO_MAX_BYTES = 50 * 1024 * 1024;
/** What each connector sends at most (PROMPIT's VIDEO_CAP_BYTES; pinned by a test). Email's 18 MB becomes four thirds of
 *  that in base64, and its line ends a little more: about 24.6 MB for the whole message, under the 25 MB providers take. */
export const TELEGRAM_VIDEO_MAX_BYTES = 50 * 1024 * 1024;
export const DISCORD_VIDEO_MAX_BYTES = 20 * 1024 * 1024;
export const EMAIL_VIDEO_MAX_BYTES = 18 * 1024 * 1024;
/** Videos one connector sends in a day at most (PROMPIT's VIDEOS_PER_DAY; pinned by a test). */
export const VIDEOS_PER_DAY = 10;
/** Where PROMPIT freezes an approved request's video, in the courier's own folder (PROMPIT's OUTBOX_VIDEOS_DIR; pinned). */
export const OUTBOX_VIDEOS_DIR = "outbox-videos";
export const VIDEO_MIME = "video/webm";
/** How far into a file its WebM header is looked for (PROMPIT's WEBM_HEAD_BYTES; pinned). */
export const WEBM_HEAD_BYTES = 64;

/** Whether a file is a WebM by its first bytes (PROMPIT's isWebm; the two are held equal by a test): the EBML magic
 *  1A 45 DF A3, and the DocType "webm" or "matroska" inside the first WEBM_HEAD_BYTES. Matroska counts because a WebM is
 *  one, and some writers give a .webm file that DocType. Never by its name, and never by what a request says it is. */
export function isWebm(b: Uint8Array): boolean {
  if (b.length < 4 || b[0] !== 0x1a || b[1] !== 0x45 || b[2] !== 0xdf || b[3] !== 0xa3) return false;
  const head = String.fromCharCode(...b.subarray(4, Math.min(b.length, WEBM_HEAD_BYTES)));
  return head.includes("webm") || head.includes("matroska");
}

/** The media plan's Wave 1: an .mp4 goes out too, the way a .webm does. PROMPIT's courierKnowsMp4 looks for this line
 *  before it approves one or leaves a ticket for one. */
export const MP4_MIME = "video/mp4";
// >>> MP4 HEAD (PROMPIT's prompit_mp4.ts; a test holds the copies byte-identical)
/** Brands a file's ftyp must name (as its major brand or a compatible one) to be taken as an MP4. */
const MP4_HEAD_BRANDS = ["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9", "mp41", "mp42", "avc1", "av01", "M4V "];
/** True when `b` begins like an MP4: an ftyp box first, of a sane size inside the bytes, naming a known brand. */
function mp4Head(b: Uint8Array): boolean {
  if (!(b instanceof Uint8Array) || b.length < 16) return false;
  const cc = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  if (cc(4) !== "ftyp") return false;
  const size = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  if (size < 16 || size > 4096 || size > b.length || (size - 16) % 4 !== 0) return false;
  const brands = [cc(8)];
  for (let at = 16; at + 4 <= size; at += 4) brands.push(cc(at));
  return brands.some((x) => MP4_HEAD_BRANDS.includes(x));
}
// <<< MP4 HEAD
/** Whether a file is an MP4 by its first bytes (PROMPIT's isMp4): an ftyp box first, naming a known brand. */
export const isMp4 = mp4Head;

/** A video as it is sent: the frozen bytes, under the courier's own name for them. */
export type FrozenVideo = { bytes: Uint8Array; ext: "webm" | "mp4"; name: string };
/** What an upload carries: one image, or one video (v12.85), or one file (Files). */
export type FrozenFile = FrozenImage | FrozenVideo | FrozenDoc;

/** The type a file is sent as: decided by what the courier checked it to be, never by a request. */
export function fileMime(f: FrozenFile): string {
  return f.ext === "webm" ? VIDEO_MIME : f.ext === "mp4" ? MP4_MIME : isDocExt(f.ext) ? DOC_MIME[f.ext] : IMAGE_MIME[f.ext];
}

/** Whether a request, pending or approved, names a video: the path a model wrote (`video`), or what PROMPIT put beside it
 *  at the approval (`video_sha256`, `video_bytes`). A pending one goes without the operator only by ruledVideo. */
export function namesVideo(o: Record<string, unknown>): boolean {
  return (o.video !== undefined && o.video !== null && o.video !== "") || "video_sha256" in o || "video_bytes" in o;
}

/** The video an approved request names, from this courier's own folder: the file PROMPIT froze at the approval, and only
 *  if it is still exactly that (its hash), still a WebM (or, `ext` "mp4", an MP4: the media plan's Wave 1), and within
 *  `cap`, what the connector it goes through takes (`label`). The size is read before the bytes are: a file over the cap
 *  is never read at all. */
export async function frozenVideo(dir: string, sha: unknown, cap: number, label: string, ext: "webm" | "mp4" = "webm"): Promise<FrozenVideo | { error: string }> {
  if (typeof sha !== "string" || !IMAGE_SHA_RE.test(sha)) return { error: "the request's video is not named the way PROMPIT names one" };
  const path = `${dir.replace(/[\\/]+$/, "")}/${OUTBOX_VIDEOS_DIR}/${sha}.${ext}`;
  let bytes: Uint8Array;
  try {
    const st = Deno.lstatSync(path);
    if (!st.isFile || st.isSymlink) return { error: "the video PROMPIT kept for this request is not a plain file" };
    if (st.size === 0) return { error: "the video PROMPIT kept for this request is empty" };
    if (st.size > cap) return { error: `the video is ${mb(st.size)}; ${label} takes ${mb(cap)} at most` };
    bytes = Deno.readFileSync(path);
  } catch { return { error: "the video PROMPIT kept for this request is not there (approve it again)" }; }
  // Read again just now: the size checked above is the size of what is sent, whatever happened in between.
  if (bytes.length > cap) return { error: `the video is ${mb(bytes.length)}; ${label} takes ${mb(cap)} at most` };
  if (await sha256Hex(bytes) !== sha) return { error: "the video is not the one that was approved" };
  if (ext === "mp4") return isMp4(bytes) ? { bytes, ext, name: "video.mp4" } : { error: "the video is not an MP4 file (by its first bytes)" };
  if (!isWebm(bytes)) return { error: "the video is not a WebM file (by its first bytes)" };
  return { bytes, ext: "webm", name: "video.webm" };
}

/** The video an approved request carries, loaded from this courier's own folder, or why the request cannot go; null when
 *  it names none. `on` is the operator's switch for this connector, read again every pass; `cap` what the connector takes;
 *  `sentToday` the videos it sent today. One request carries an image or a video, never both. Like a frozen image, a
 *  frozen video is never deleted here: PROMPIT, which knows every request still waiting, clears the ones none names. */
export async function approvedVideo(dir: string, o: Record<string, unknown>, on: boolean, label: string, cap: number, sentToday: number): Promise<null | { video: FrozenVideo } | { error: string }> {
  if (!namesVideo(o)) return null;
  if (namesImage(o)) return { error: "a request carries one image or one video, never both" };
  if (!on) return { error: `videos are switched off for ${label} (DEPLOY, ${label})` };
  if (o.video_sha256 === undefined) return { error: "its video was not approved in PROMPIT's OUTBOX" };
  if (sentToday >= VIDEOS_PER_DAY) return { error: `today's limit of ${VIDEOS_PER_DAY} videos through ${label} is reached, so it was not sent` };
  // The media plan's Wave 1: which file PROMPIT froze is said by the request's own path (PROMPIT approved it only when its
  // bytes were what that name says); the frozen bytes must be that kind again here.
  const f = await frozenVideo(dir, o.video_sha256, cap, label, typeof o.video === "string" && /\.mp4$/i.test(o.video) ? "mp4" : "webm");
  return "error" in f ? f : { video: f };
}

/** Where PROMPIT keeps the tickets for videos that go by the operator's rule, under OUTBOX_VIDEOS_DIR (PROMPIT's; pinned). */
export const VIDEO_TICKETS_DIR = "by-rule";

/** The file name of the ticket for one request's video (PROMPIT's videoTicketName; the two are held equal by a test). */
export async function videoTicketName(project: string, name: string, requestSha: string): Promise<string> {
  return await sha256Hex(new TextEncoder().encode(`video\n${project.slice(0, RULE_PROJECT_MAX)}\n${name}\n${requestSha}`)) + ".json";
}

/** Whether the auto path may take a PENDING request that names a video, and with which bytes (8 December 2026: a video goes
 *  where its reply goes). Only when this connector's Videos switch is on (`on`, this courier's own copy), the request names
 *  its video by a path, carries no image and none of the fields PROMPIT adds at an approval, today's count has room, and
 *  PROMPIT left a ticket for exactly these request bytes whose video is still what it froze, within what this connector
 *  takes (`cap`). Null means: leave it in the outbox for a person. PROMPIT asks for this function by name before it writes
 *  any ticket a courier from before it would not honour (courierFollowsReplies). */
export async function ruledVideo(dir: string, on: boolean, project: string, name: string, request: Uint8Array, o: Record<string, unknown>, cap: number, label: string, sentToday: number): Promise<{ video: FrozenVideo; sha256: string } | null> {
  if (!on || sentToday >= VIDEOS_PER_DAY) return null;
  if (typeof o.video !== "string" || !o.video || "video_sha256" in o || "video_bytes" in o || namesImage(o) || namesFile(o)) return null;
  const requestSha = await sha256Hex(request);
  const path = `${dir.replace(/[\\/]+$/, "")}/${OUTBOX_VIDEOS_DIR}/${VIDEO_TICKETS_DIR}/${await videoTicketName(project, name, requestSha)}`;
  let t: Record<string, unknown>;
  try {
    const st = Deno.lstatSync(path);
    if (!st.isFile || st.isSymlink || st.size > 4000) return null;
    const x = JSON.parse(Deno.readTextFileSync(path));
    if (!x || typeof x !== "object" || Array.isArray(x)) return null;
    t = x;
  } catch { return null; }
  if (t.v !== 1 || t.project !== project.slice(0, RULE_PROJECT_MAX) || t.name !== name || t.request_sha256 !== requestSha) return null;
  // The media plan's Wave 1: the kind the request's own path names, its frozen bytes that kind again here.
  const f = await frozenVideo(dir, t.video_sha256, cap, label, /\.mp4$/i.test(o.video) ? "mp4" : "webm");
  return "error" in f ? null : { video: f, sha256: String(t.video_sha256) };
}

/* ---- Files: one file out ---------------------------------------------------------------------------------------------
 *
 * A Prop's reply may carry ONE text file or ONE page (the operator, 7 December 2026), under this connector's Files switch, off until
 * the operator ticks it. PROMPIT's half is prompit_outfiles.ts, which says why; the walls are the video's, with one
 * difference: a file goes the way its reply goes. Where the reply waits for approval, the operator approves it in OUTBOX
 * and PROMPIT freezes the bytes then (`file_sha256`, `file_ext`, `file_bytes` beside the request). Where the operator's
 * rule sends the reply without approval, PROMPIT freezes the bytes and leaves a ticket for exactly that request
 * (outbox-files/by-rule/); without the ticket the request waits for a person. Either way the courier sends the frozen
 * bytes (outbox-files/<sha256>.<ext>) after checking them again, or nothing; it never opens a project for a file. A page
 * was locked by PROMPIT before it was frozen: what is here is PROMPIT's outer page, never the Prop's file as it is.
 * A request may name a folder instead (`folder`): PROMPIT zips its documents, pictures and sound, and the zip is frozen and
 * sent the same way, as <the folder's name>.zip. A `file` may also be a speech file (.wav), frozen and sent the same way
 * after the courier checks its WAV header. */

/** What a frozen file may be (PROMPIT's SENT_EXTS; pinned by a test). */
export const DOC_EXTS = ["txt", "md", "csv", "json", "html", "zip", "wav", "docx", "pptx", "pdf", "xlsx"] as const;
export type DocExt = typeof DOC_EXTS[number];
export const DOC_MIME: Record<DocExt, string> = { txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", csv: "text/csv; charset=utf-8", json: "application/json; charset=utf-8", html: "text/html; charset=utf-8", zip: "application/zip", wav: "audio/wav",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
/** The media plan's Wave 2: a PDF goes (PROMPIT asks for this line by name before it keeps one: courierKnowsPdf). */
export const PDF_MIME = "application/pdf";
/** The media plan's Wave 3 (3A): PROMPIT asks for this line by name (courierKnowsXlsx) before it keeps an Excel file. */
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export function isDocExt(x: unknown): x is DocExt { return typeof x === "string" && (DOC_EXTS as readonly string[]).includes(x); }
/** Files one connector sends in a day at most, by approval and by rule together (PROMPIT's FILES_PER_DAY; pinned). */
export const FILES_PER_DAY = 10;
/** Where PROMPIT freezes the bytes of a file that goes, in this courier's own folder (PROMPIT's OUTBOX_FILES_DIR; pinned). */
export const OUTBOX_FILES_DIR = "outbox-files";
/** Where PROMPIT keeps the tickets for files that go by the operator's rule (PROMPIT's FILE_TICKETS_DIR; pinned). */
export const FILE_TICKETS_DIR = "by-rule";
/** What each connector sends of a file at most: what it sends of a video (a page or a file is never more). */
export const FILE_CAP_BYTES = { telegram: TELEGRAM_VIDEO_MAX_BYTES, discord: DISCORD_VIDEO_MAX_BYTES, email: EMAIL_VIDEO_MAX_BYTES } as const;

/** A file as it is sent: the frozen bytes, under the name the request gave it, held to [A-Za-z0-9._-]. */
export type FrozenDoc = { bytes: Uint8Array; ext: DocExt; name: string };

/** Whether a request, pending or approved, names a file: the path a model wrote (`file`), or what PROMPIT put beside it
 *  at the approval (`file_sha256`, `file_ext`, `file_bytes`). */
export function namesFile(o: Record<string, unknown>): boolean {
  return (o.file !== undefined && o.file !== null && o.file !== "") || (o.folder !== undefined && o.folder !== null && o.folder !== "") || (o.as !== undefined && o.as !== null && o.as !== "") || "file_sha256" in o || "file_ext" in o || "file_bytes" in o;
}

const namesPath = (v: unknown): boolean => typeof v === "string" && v !== "";

/** What a request's file is named from: its `file`, or its `folder` with ".zip" after it (PROMPIT names the zip so), or a
 *  Markdown `file` with the ending its `as` says (".docx", ".pptx" or ".pdf": PROMPIT wrote that file from it), or a .csv or
 *  .tsv `file` with ".xlsx" (the media plan's Wave 3, 3A); null when it names neither or both, when `as` is none of those or
 *  is not beside its kind of `file`, and for a `file` that is itself a Word, PowerPoint or Excel file (only PROMPIT's own,
 *  named by `as`, goes). A `file` that is a PDF goes as itself. */
export function docRefOf(o: Record<string, unknown>): string | null {
  const file = typeof o.file === "string" && o.file ? o.file : null;
  const folder = typeof o.folder === "string" && o.folder ? o.folder.replace(/[\\/]+$/, "") : null;
  if (file && folder) return null;
  if (o.as !== undefined && o.as !== null && o.as !== "") {
    if (o.as === "xlsx") return file && /\.(csv|tsv)$/i.test(file) ? file.replace(/\.(csv|tsv)$/i, ".xlsx") : null;
    return (o.as === "docx" || o.as === "pptx" || o.as === "pdf") && file && /\.(md|txt)$/i.test(file) ? file.replace(/\.(md|txt)$/i, `.${o.as}`) : null;
  }
  // The media plan's Wave 2: a PDF of the project goes as itself (PROMPIT's reader checked it; docBytesOk checks it again).
  if (file) return /\.(docx|pptx|xlsx)$/i.test(file) ? null : file;
  return folder ? `${folder}.zip` : null;
}

/** The name a file is sent under (PROMPIT's sentName; held equal by a test): the request's own base name held to
 *  [A-Za-z0-9._-], never a leading dot, at most 100 characters; a name that does not end in what the file is gets
 *  file.<ext>. Decided here from the request, never trusted from a field PROMPIT did not check. */
export function sentName(rel: unknown, ext: DocExt): string {
  const base = (String(rel ?? "").split("/").pop() ?? "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[.]+/, "");
  let name = base;
  if (name.length > 100) {
    const dot = name.lastIndexOf(".");
    const e = dot > 0 && name.length - dot <= 6 ? name.slice(dot) : "";
    name = name.slice(0, 100 - e.length) + e;
  }
  const own = /\.([A-Za-z]{2,4})$/.exec(name)?.[1]?.toLowerCase() ?? "";
  return name && (own === ext || (ext === "html" && own === "htm")) ? name.replace(/\.htm$/i, ".html") : `file.${ext}`;
}

/** Speech-wav-strict (7 December 2026): whether the WHOLE file is the plain WAV PROMPIT's own speech files are, as
 *  PROMPIT's plainWav decides it (a test runs one table of cases through both): RIFF (size N - 8), WAVE, a 16-byte PCM
 *  fmt block (1 or 2 channels, 8,000 to 48,000 Hz, 16 bits, its byte rate and block align as they must be), then ONE
 *  data block of N - 44 bytes (more than 0, whole frames) to the end, and nothing else. PROMPIT asks for this function by
 *  name before it lets a request with a file into outbox/ (courierKnowsFiles). */
export function plainWavOk(bytes: Uint8Array): boolean {
  const size = bytes.length;
  if (size < 46) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, 44);
  const is = (at: number, s: string) => s.split("").every((c, i) => bytes[at + i] === c.charCodeAt(0));
  const channels = dv.getUint16(22, true), rate = dv.getUint32(24, true), align = channels * 2, data = size - 44;
  return is(0, "RIFF") && dv.getUint32(4, true) === size - 8 && is(8, "WAVE") && is(12, "fmt ") && dv.getUint32(16, true) === 16
    && dv.getUint16(20, true) === 1 && (channels === 1 || channels === 2) && rate >= 8_000 && rate <= 48_000
    && dv.getUint32(28, true) === rate * align && dv.getUint16(32, true) === align && dv.getUint16(34, true) === 16
    && is(36, "data") && dv.getUint32(40, true) === data && data > 0 && data % align === 0;
}

/** A speech file's check, by its Part D name: now the whole-file rule (plainWavOk). */
export function wavHeadOk(bytes: Uint8Array): boolean {
  return plainWavOk(bytes);
}

/** A Word file's parts, and a PowerPoint file's before its slides (PROMPIT's prompit_office.ts OFFICE_DOCX_PARTS and
 *  OFFICE_PPTX_PARTS; pinned by a test), and the most slides PROMPIT writes (PPTX_MAX_SLIDES). */
export const OFFICE_DOCX_PARTS = ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/_rels/document.xml.rels", "word/styles.xml", "word/numbering.xml"] as const;
export const OFFICE_PPTX_PARTS = ["[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels",
  "ppt/slideMasters/slideMaster1.xml", "ppt/slideMasters/_rels/slideMaster1.xml.rels", "ppt/slideLayouts/slideLayout1.xml",
  "ppt/slideLayouts/_rels/slideLayout1.xml.rels", "ppt/theme/theme1.xml"] as const;
export const OFFICE_MAX_SLIDES = 200;
/** An Excel file's parts (PROMPIT's OFFICE_XLSX_PARTS; pinned by a test): one sheet, every text cell inline. */
export const OFFICE_XLSX_PARTS = ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml"] as const;

/** Whether a Word (`docx`), PowerPoint (`pptx`) or Excel (`xlsx`) file is one PROMPIT wrote: a zip by its first four bytes, one end record
 *  with no comment right after its directory, and the names in that directory EXACTLY the fixed list (a deck: its slides
 *  and their relationships numbered from 1 with no gap), each once. Read from the directory only; nothing is unpacked.
 *  PROMPIT asks for this function by name before it lets a request with a file into outbox/ (courierKnowsFiles). */
export function officePartsOk(bytes: Uint8Array, ext: "docx" | "pptx" | "xlsx"): boolean {
  const n = bytes.length;
  if (n < 22 + 46 + 30 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, n);
  const e = n - 22;
  if (dv.getUint32(e, true) !== 0x06054b50 || dv.getUint16(e + 4, true) !== 0 || dv.getUint16(e + 6, true) !== 0 || dv.getUint16(e + 20, true) !== 0) return false;
  const count = dv.getUint16(e + 10, true), size = dv.getUint32(e + 12, true), at0 = dv.getUint32(e + 16, true);
  if (dv.getUint16(e + 8, true) !== count || at0 + size !== e) return false;
  const names: string[] = [];
  const dec = new TextDecoder("utf-8", { fatal: true });
  let at = at0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > e || dv.getUint32(at, true) !== 0x02014b50) return false;
    const nl = dv.getUint16(at + 28, true), xl = dv.getUint16(at + 30, true), cl = dv.getUint16(at + 32, true);
    if (at + 46 + nl + xl + cl > e) return false;
    try { names.push(dec.decode(bytes.subarray(at + 46, at + 46 + nl))); } catch { return false; }
    at += 46 + nl + xl + cl;
  }
  if (at !== e || new Set(names).size !== names.length) return false;
  const want: string[] = ext === "docx" ? [...OFFICE_DOCX_PARTS] : ext === "xlsx" ? [...OFFICE_XLSX_PARTS] : [...OFFICE_PPTX_PARTS];
  if (ext === "pptx") {
    const slides = (names.length - want.length) / 2;
    if (!Number.isInteger(slides) || slides < 1 || slides > OFFICE_MAX_SLIDES) return false;
    for (let i = 1; i <= slides; i++) want.push(`ppt/slides/slide${i}.xml`, `ppt/slides/_rels/slide${i}.xml.rels`);
  }
  const have = new Set(names);
  return names.length === want.length && want.every((w) => have.has(w));
}

// >>> PDF SCAN (PROMPIT's prompit_pdfwriter.ts; a test holds the copies byte-identical)
/** The keys no PDF PROMPIT places may hold, anywhere: they run script, open other files or programs, send or fetch, carry
 *  other files inside, or make a link. `Encrypt` is here too: an encrypted file cannot be looked into. */
const PDF_ACTIVE_KEYS = new Set(["JavaScript", "JS", "OpenAction", "AA", "Launch", "SubmitForm", "ImportData", "GoToR", "GoToE",
  "EmbeddedFiles", "EmbeddedFile", "Filespec", "RichMedia", "Movie", "Sound", "XFA", "URI", "Encrypt"]);
/** The most objects a PDF placed may hold. */
const PDF_SCAN_MAX_OBJECTS = 50_000;
/** The most one object stream may inflate to, and all of a file's together. */
const PDF_SCAN_STREAM_MAX = 16 * 1024 * 1024;
const PDF_SCAN_TOTAL_MAX = 64 * 1024 * 1024;

/** zlib data inflated to at most `cap` bytes, or null when it is damaged or would pass the cap. Fed a slice at a time, so
 *  a bomb is stopped at the cap without being inflated whole. */
async function pdfInflateCapped(data: Uint8Array, cap: number): Promise<Uint8Array | null> {
  let at = 0;
  const packed = new ReadableStream<BufferSource>({
    pull(c) {
      if (at >= data.length) { c.close(); return; }
      const slice = data.slice(at, at + 4096);
      at += slice.length;
      c.enqueue(slice);
    },
  }, { highWaterMark: 0 });
  const r = packed.pipeThrough(new DecompressionStream("deflate")).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      n += value.length;
      if (n > cap) { try { await r.cancel(); } catch { /* done */ } return null; }
      parts.push(value);
    }
  } catch { return null; }
  const out = new Uint8Array(n);
  let k = 0;
  for (const p of parts) { out.set(p, k); k += p.length; }
  return out;
}

/** Whether `c` (a char code) is PDF white space or a delimiter. */
function pdfDelim(c: number): boolean {
  return c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20 ||
    c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
}

/** A name's bytes after its slash, #xx escapes decoded. */
function pdfNameOf(b: Uint8Array, from: number, to: number): string {
  let s = "";
  for (let i = from; i < to; i++) {
    const c = b[i];
    if (c === 0x23 && i + 2 < to) {
      const h = String.fromCharCode(b[i + 1] ?? 0, b[i + 2] ?? 0);
      if (/^[0-9A-Fa-f]{2}$/.test(h)) { s += String.fromCharCode(parseInt(h, 16)); i += 2; continue; }
    }
    s += String.fromCharCode(c);
  }
  return s;
}

/** One pass over `b`: the active keys it names outside strings, comments and stream data, the objects it opens, and the
 *  object streams it holds (their packed bytes and whether they are packed in a way this check reads). Fails closed on
 *  structural anomalies (unbalanced delimiters, strings/dicts outside objects, non-hex bytes in hex strings, or a stream
 *  /Length that hops over an earlier `endstream ... endobj` boundary). */
function pdfScanPass(b: Uint8Array, topLevel = true): { names: Set<string>; objects: number; objStms: { data: Uint8Array; flate: boolean }[]; error?: string } {
  const names = new Set<string>();
  const objStms: { data: Uint8Array; flate: boolean }[] = [];
  let objects = 0;
  let i = 0;
  const n = b.length;
  /** The names of the dictionary that closed last at depth 0, and of the one being read. */
  let depth = 0;
  let inObj = false;
  let expectTrailerDict = false;
  let dictNames: string[] = [];
  let lastDict: string[] = [];
  let lastDictEnd = -1;
  let lengthAt = -1;
  const isHexOrWs = (x: number): boolean =>
    (x >= 0x30 && x <= 0x39) || (x >= 0x41 && x <= 0x46) || (x >= 0x61 && x <= 0x66) ||
    x === 0x00 || x === 0x09 || x === 0x0a || x === 0x0c || x === 0x0d || x === 0x20;
  while (i < n) {
    const c = b[i];
    if (c === 0x25) { while (i < n && b[i] !== 0x0a && b[i] !== 0x0d) i++; continue; }                  // % comment
    if (c === 0x28) {                                                                                     // ( string )
      if (topLevel && !inObj && depth === 0) return { names, objects, objStms, error: "it holds an unexpected string outside an object" };
      let level = 1; i++;
      while (i < n && level > 0) {
        const x = b[i];
        if (x === 0x5c) { i += 2; continue; }
        if (x === 0x28) level++; else if (x === 0x29) level--;
        i++;
      }
      if (level !== 0) return { names, objects, objStms, error: "it holds an unterminated string" };
      continue;
    }
    if (c === 0x3c && b[i + 1] === 0x3c) {
      if (topLevel && !inObj && depth === 0 && !expectTrailerDict) return { names, objects, objStms, error: "it holds an unexpected dictionary outside an object" };
      depth++;
      if (depth === 1) { dictNames = []; lengthAt = -1; }
      i += 2; continue;
    }
    if (c === 0x3e && b[i + 1] === 0x3e) {
      if (depth === 0) return { names, objects, objStms, error: "it holds an unbalanced dictionary delimiter" };
      depth--;
      if (depth === 0) { lastDict = dictNames; lastDictEnd = i + 2; expectTrailerDict = false; }
      i += 2; continue;
    }
    if (c === 0x3c) {                                                                                     // <hex string>
      if (topLevel && !inObj && depth === 0) return { names, objects, objStms, error: "it holds an unexpected hex string outside an object" };
      i++;
      while (i < n && b[i] !== 0x3e) {
        if (!isHexOrWs(b[i])) return { names, objects, objStms, error: "it holds a malformed hex string" };
        i++;
      }
      if (i >= n) return { names, objects, objStms, error: "it holds an unterminated hex string" };
      i++; continue;
    }
    if (c === 0x2f) {                                                                                     // /Name
      let j = i + 1;
      while (j < n && !pdfDelim(b[j])) j++;
      const name = pdfNameOf(b, i + 1, j);
      if (PDF_ACTIVE_KEYS.has(name)) names.add(name);
      if (depth >= 1) {
        dictNames.push(name);
        if (depth === 1 && name === "Length") lengthAt = j;
      }
      i = j; continue;
    }
    if (c >= 0x61 && c <= 0x7a && (i === 0 || pdfDelim(b[i - 1]))) {                                      // a keyword
      let j = i;
      while (j < n && !pdfDelim(b[j])) j++;
      const word = String.fromCharCode(...b.subarray(i, Math.min(j, i + 16)));
      if (topLevel && word === "obj") {
        if (inObj || depth !== 0) return { names, objects, objStms, error: "it holds an unexpected object marker" };
        if (++objects > PDF_SCAN_MAX_OBJECTS) return { names, objects, objStms, error: `it holds more than ${PDF_SCAN_MAX_OBJECTS} objects` };
        inObj = true; expectTrailerDict = false;
      } else if (topLevel && word === "endobj") {
        if (!inObj || depth !== 0) return { names, objects, objStms, error: "it holds an unbalanced object or dictionary" };
        inObj = false; dictNames = []; lastDict = []; lastDictEnd = -1; lengthAt = -1;
      } else if (topLevel && word === "trailer") {
        if (inObj || depth !== 0) return { names, objects, objStms, error: "it holds an unexpected trailer marker" };
        expectTrailerDict = true;
      } else if (word === "stream") {
        if (!topLevel) return { names, objects, objStms, error: "an object stream holds a nested stream" };
        if (!inObj || depth !== 0) return { names, objects, objStms, error: "a stream sits outside an object" };
        // Its data starts after one end of line; its length is the dictionary's direct /Length when that holds, else up to
        // the first "endstream". A /Length may never jump past an earlier `endstream ... endobj` boundary.
        let at = j;
        if (b[at] === 0x0d && b[at + 1] === 0x0a) at += 2; else if (b[at] === 0x0a || b[at] === 0x0d) at += 1;
        let len = -1;
        if (lengthAt > 0 && lastDictEnd > 0 && lengthAt < lastDictEnd) {
          const m = /^\s*(\d{1,10})(?!\d)(?!\s+\d+\s+R)/.exec(String.fromCharCode(...b.subarray(lengthAt, Math.min(lengthAt + 32, lastDictEnd))));
          if (m) len = Number(m[1]);
        }
        let end = -1;
        let nextI = -1;
        if (len >= 0 && at + len <= n) {
          const tail = String.fromCharCode(...b.subarray(at + len, Math.min(n, at + len + 16)));
          const tm = /^(\s*endstream)(?=$|[\s\x00\x25()<>[\]{}/])/.exec(tail);
          if (tm) {
            // Guard against stream-/Length hopping across an earlier `endstream ... endobj`.
            let scan = at;
            while (scan < at + len) {
              const early = pdfIndexOf(b, "endstream", scan);
              if (early < 0 || early >= at + len) break;
              const after = String.fromCharCode(...b.subarray(early + 9, Math.min(n, early + 32)));
              if (/^\s*endobj(?=$|[\s\x00\x25()<>[\]{}/])/.test(after)) {
                return { names, objects, objStms, error: "a stream length spans past an object boundary" };
              }
              scan = early + 9;
            }
            end = at + len;
            nextI = at + len + tm[1].length;
          }
        }
        if (end < 0) {
          const k = pdfIndexOf(b, "endstream", at);
          if (k < 0) return { names, objects, objStms, error: "a stream has no end" };
          end = k;
          nextI = k + 9;
        }
        const isObjStm = lastDict.some((x, q) => x === "Type" && lastDict[q + 1] === "ObjStm");
        if (isObjStm) {
          const filters = lastDict.filter((x) => x === "FlateDecode" || x === "Fl" || x === "LZWDecode" || x === "ASCIIHexDecode" || x === "ASCII85Decode" || x === "RunLengthDecode" || x === "Crypt" || x === "DecodeParms");
          objStms.push({ data: b.subarray(at, end), flate: filters.length === 1 && (filters[0] === "FlateDecode" || filters[0] === "Fl") });
        }
        lastDict = []; lastDictEnd = -1; lengthAt = -1;
        i = nextI;
        continue;
      }
      i = j; continue;
    }
    i++;
  }
  if (depth !== 0 || (topLevel && inObj)) return { names, objects, objStms, error: "it holds an unterminated object or dictionary" };
  return { names, objects, objStms };
}

function pdfIndexOf(b: Uint8Array, word: string, from: number): number {
  const w = Array.from(word, (ch) => ch.charCodeAt(0));
  outer: for (let i = from; i + w.length <= b.length; i++) {
    for (let k = 0; k < w.length; k++) if (b[i + k] !== w[k]) continue outer;
    return i;
  }
  return -1;
}

/** Why the PDF `b` is not placed, or null when it may be: a PDF's header and end, not encrypted, within the object
 *  count, and no active key in any dictionary, its compressed object streams included. */
async function pdfActiveContentRefusal(b: Uint8Array): Promise<string | null> {
  const head = String.fromCharCode(...b.subarray(0, 8));
  if (!/^%PDF-[12]\.\d$/.test(head)) return "it does not begin as a PDF (%PDF-1.x or %PDF-2.x)";
  if (pdfIndexOf(b.subarray(Math.max(0, b.length - 1024)), "%%EOF", 0) < 0) return "it does not end as a PDF (%%EOF in its last 1,024 bytes)";
  const first = pdfScanPass(b, true);
  if (first.error) return first.error;
  const found = new Set(first.names);
  let total = 0;
  for (const s of first.objStms) {
    if (!s.flate) return "it holds an object stream packed in a way PROMPIT does not read";
    const raw = await pdfInflateCapped(s.data, PDF_SCAN_STREAM_MAX);
    if (!raw) return "it holds an object stream that is damaged or too large";
    total += raw.length;
    if (total > PDF_SCAN_TOTAL_MAX) return "its object streams are too large together";
    const inner = pdfScanPass(raw, false);
    if (inner.error) return inner.error;
    for (const x of inner.names) found.add(x);
  }
  if (found.has("Encrypt")) return "it is encrypted, so what it holds cannot be checked";
  if (found.size) return `it holds what a PDF may not when PROMPIT places it: ${[...found].sort().map((x) => "/" + x).join(", ")}`;
  return null;
}
// <<< PDF SCAN

/** Whether the bytes are what a frozen file of this kind must be: valid UTF-8 with no NUL byte; a zip begins with a zip's
 *  first entry and ends with its end record (PROMPIT's zips carry no comment); a speech file is a plain WAV (plainWavOk);
 *  a PDF passes the check PROMPIT's own copy of it ran (the block above, held byte-identical by a test). */
async function docBytesOk(bytes: Uint8Array, ext: DocExt): Promise<boolean> {
  if (ext === "pdf") return await pdfActiveContentRefusal(bytes) === null;
  if (ext === "wav") return plainWavOk(bytes);
  if (ext === "docx" || ext === "pptx" || ext === "xlsx") return officePartsOk(bytes, ext);
  if (ext === "zip") {
    const n = bytes.length;
    return n >= 22 + 30 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
      && bytes[n - 22] === 0x50 && bytes[n - 21] === 0x4b && bytes[n - 20] === 0x05 && bytes[n - 19] === 0x06;
  }
  if (bytes.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); return true; } catch { return false; }
}

/** The file PROMPIT froze for a request, from this courier's own folder: a plain file, within what `label` takes (`cap`),
 *  its SHA-256 the one its name says, and of the kind its name says. The size is read before the bytes are. */
export async function frozenFile(dir: string, sha: unknown, ext: unknown, rel: unknown, cap: number, label: string): Promise<FrozenDoc | { error: string }> {
  if (typeof sha !== "string" || !IMAGE_SHA_RE.test(sha) || !isDocExt(ext)) return { error: "the request's file is not named the way PROMPIT names one" };
  // A zip is a folder's, and only a folder's (a `file` never ends in .zip: PROMPIT refuses one).
  if ((ext === "zip") !== /\.zip$/i.test(String(rel ?? ""))) return { error: "the request's file is not named the way PROMPIT names one" };
  // A page's bytes (the lock PROMPIT wrote) go only under a page's name, and a page's name only with a page's bytes.
  if ((ext === "html") !== /\.html?$/i.test(String(rel ?? ""))) return { error: "the request's file is not named the way PROMPIT names one" };
  // A Word, PowerPoint or Excel file is one PROMPIT wrote from a Markdown file (an Excel file: from a .csv or .tsv), named
  // by `as` (docRefOf), and only that; a PDF is
  // that or the project's own .pdf (docRefOf). Either way its bytes go only under a .pdf name, and a .pdf name only with them.
  const made = ext === "docx" || ext === "pptx" || ext === "pdf" || ext === "xlsx";
  if (made !== /\.(docx|pptx|pdf|xlsx)$/i.test(String(rel ?? "")) || (made && !String(rel).toLowerCase().endsWith(`.${ext}`))) return { error: "the request's file is not named the way PROMPIT names one" };
  const path = `${dir.replace(/[\\/]+$/, "")}/${OUTBOX_FILES_DIR}/${sha}.${ext}`;
  let bytes: Uint8Array;
  try {
    const st = Deno.lstatSync(path);
    if (!st.isFile || st.isSymlink) return { error: "the file PROMPIT kept for this request is not a plain file" };
    if (st.size === 0) return { error: "the file PROMPIT kept for this request is empty" };
    if (st.size > cap) return { error: `the file is ${mb(st.size)}; ${label} takes ${mb(cap)} at most` };
    bytes = Deno.readFileSync(path);
  } catch { return { error: "the file PROMPIT kept for this request is not there (approve it again)" }; }
  if (bytes.length > cap) return { error: `the file is ${mb(bytes.length)}; ${label} takes ${mb(cap)} at most` };
  if (await sha256Hex(bytes) !== sha) return { error: "the file is not the one that was approved" };
  if (!await docBytesOk(bytes, ext)) return { error: "the file is not the kind its name says" };
  return { bytes, ext, name: sentName(rel, ext) };
}

/** The file an APPROVED request carries, or why the request cannot go; null when it names none. `on` is this courier's own
 *  copy of the Files switch, read again every pass; `cap` what the connector takes; `sentToday` the files it sent today. */
export async function approvedFile(dir: string, o: Record<string, unknown>, on: boolean, label: string, cap: number, sentToday: number): Promise<null | { file: FrozenDoc } | { error: string }> {
  if (!namesFile(o)) return null;
  const both = docRefOf(o) === null && namesPath(o.file) && namesPath(o.folder);
  if (namesImage(o) || namesVideo(o) || both) return { error: "a request carries one of image, video, file or folder, never two" };
  // `as` that names no Word or PowerPoint file PROMPIT wrote, or a `file` that is one: never its Markdown, never words alone.
  if (docRefOf(o) === null && ((o.as !== undefined && o.as !== null && o.as !== "") || (typeof o.file === "string" && /\.(docx|pptx|xlsx)$/i.test(o.file)))) return { error: "the request's file is not named the way PROMPIT names one" };
  if (!on) return { error: `files are switched off for ${label} (DEPLOY, ${label})` };
  if (o.file_sha256 === undefined) return { error: "its file was not approved in PROMPIT's OUTBOX" };
  if (sentToday >= FILES_PER_DAY) return { error: `today's limit of ${FILES_PER_DAY} files through ${label} is reached, so it was not sent` };
  const f = await frozenFile(dir, o.file_sha256, o.file_ext, docRefOf(o), cap, label);
  return "error" in f ? f : { file: f };
}

/** The file name of the ticket for one request (PROMPIT's fileTicketName; the two are held equal by a test). */
export async function fileTicketName(project: string, name: string, requestSha: string): Promise<string> {
  return await sha256Hex(new TextEncoder().encode(`file\n${project.slice(0, RULE_PROJECT_MAX)}\n${name}\n${requestSha}`)) + ".json";
}

/** Whether the auto path may take a PENDING request that names a file, and with which bytes. Only when this connector's
 *  Files switch is on (`on`, this courier's own copy), the request names its file by a path and carries none of the fields
 *  PROMPIT adds at an approval, today's count has room, and PROMPIT left a ticket for exactly these request bytes whose
 *  file is still what it froze. Null means: leave it in the outbox for a person. */
export async function ruledFile(dir: string, on: boolean, project: string, name: string, request: Uint8Array, o: Record<string, unknown>, cap: number, label: string, sentToday: number): Promise<{ file: FrozenDoc; sha256: string } | null> {
  if (!on || sentToday >= FILES_PER_DAY) return null;
  if (!docRefOf(o) || "file_sha256" in o || "file_ext" in o || "file_bytes" in o || namesImage(o) || namesVideo(o)) return null;
  // A page goes by the rule too (the operator, 8 December 2026, replacing ruling R2 of 7 December): its lock still holds, but
  // Chrome and Edge ignore its `webrtc 'block'`, so a script in it can reach a server once someone opens it.
  const requestSha = await sha256Hex(request);
  const path = `${dir.replace(/[\\/]+$/, "")}/${OUTBOX_FILES_DIR}/${FILE_TICKETS_DIR}/${await fileTicketName(project, name, requestSha)}`;
  let t: Record<string, unknown>;
  try {
    const st = Deno.lstatSync(path);
    if (!st.isFile || st.isSymlink || st.size > 4000) return null;
    const x = JSON.parse(Deno.readTextFileSync(path));
    if (!x || typeof x !== "object" || Array.isArray(x)) return null;
    t = x;
  } catch { return null; }
  if (t.v !== 1 || t.project !== project.slice(0, RULE_PROJECT_MAX) || t.name !== name || t.request_sha256 !== requestSha) return null;
  const f = await frozenFile(dir, t.file_sha256, t.file_ext, docRefOf(o), cap, label);
  return "error" in f ? null : { file: f, sha256: String(t.file_sha256) };
}
