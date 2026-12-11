// prompit_imageinfo.ts
// The picture inspector's child (the media plan's Wave 3, 3B, `image-info:`): what one .png, .jpg, .gif or .webp that
// PROMPIT staged in a job's folder is, and what it hides. Nothing else: no pixel is decoded.
//
// It is never imported by the server; prompit_inspect.ts starts it as its own process, as it starts the other children:
// `deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --allow-read=<the job's folder>
// prompit_imageinfo.ts <the copy> <ask.json>`. No write, net, run, env, ffi or sys access, and it imports nothing.
//
// The file is read as hostile input: its parts are walked by their own lengths, each held inside the file, and a picture
// whose parts do not walk as its kind's must is refused. The walk is the courier's own (the IMAGE META block below, held
// byte-identical by a test): what it names as hidden here is what the courier takes off a picture before it sends one.
//
// It says what it found as one JSON line on stdout: {"ok":true,"op":"info","kind":...,"width":W,"height":H,"frames":F,
// "hidden":[...],"gps":B,"bytes":N} or {"ok":false,"error":"..."}.

/** The largest picture looked into. */
export const IMAGE_INFO_MAX_BYTES = 32 * 1024 * 1024;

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

export function imageInfoMain(file: string, askFile: string): Record<string, unknown> {
  let ask: { kind?: unknown };
  try { ask = JSON.parse(Deno.readTextFileSync(askFile)); } catch { return { ok: false, error: "the ask could not be read" }; }
  if (ask?.kind !== "png" && ask?.kind !== "jpg" && ask?.kind !== "gif" && ask?.kind !== "webp") return { ok: false, error: "not a kind of picture this reads" };
  let bytes: Uint8Array;
  try {
    if (Deno.statSync(file).size > IMAGE_INFO_MAX_BYTES) return { ok: false, error: `it is larger than ${IMAGE_INFO_MAX_BYTES / 1048576} MB` };
    bytes = Deno.readFileSync(file);
  } catch (e) { return { ok: false, error: `the copy could not be read (${(e as Error).name})` }; }
  const r = imageMetaWalk(bytes, false);
  if ("error" in r) return { ok: false, error: r.error };
  // The name said one kind and the bytes are another: said, not hidden.
  return { ok: true, op: "info", named: ask.kind, ...r.facts, bytes: bytes.length };
}

if (import.meta.main) {
  const [file, askFile] = Deno.args;
  let out: Record<string, unknown>;
  try { out = imageInfoMain(file ?? "", askFile ?? ""); } catch (e) { out = { ok: false, error: `the picture could not be read (${(e as Error).name})` }; }
  console.log(JSON.stringify(out));
}
