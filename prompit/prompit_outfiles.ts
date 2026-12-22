// prompit_outfiles.ts
// A Prop's reply may carry ONE text file or ONE page from its project (`file`), under each connector's Files switch, off
// until the operator ticks it. PROMPIT's half; the courier's is courier/images.ts (frozenFile, approvedFile, ruledFile).
//
// The model never hands bytes to the courier. It names a path in a request; PROMPIT reads the file through the reader
// child (prompit_reader.ts, started with the deny list) after the project's read rules, checks it, and freezes the very
// bytes that go in the courier's own folder (outbox-files/<sha256>.<ext>). The courier sends that copy or nothing, and
// never opens a project. A page never goes as itself: it goes inside the locked frame below, and the project's file is
// never changed.
//
// It goes the way its reply goes. Where the operator's rule sends the reply without approval, PROMPIT freezes the bytes
// and writes a ticket for that one request (writeFileTicket, the image ticket's pattern); unless any text that is sent
// holds an outside address (NOTIFY_LINK_RE), when it waits for a person, as a message with a link does.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN. No network, no model, no reads of the
// project: every byte of the project comes in through a reader the caller hands in.

import { joinPath, sha256HexBytes, isDir } from "./prompit_core.ts";
import { safeTarget, WIN_RESERVED_RE } from "./prompit_paths.ts";
import { requestImagePath, IMAGE_SHA_RE, RULE_PROJECT_MAX, FROZEN_KEEP_MS, imageKind, isWebm, VIDEO_OUT_MAX_BYTES, type OutMedia } from "./prompit_images.ts";
import { audioHeadKind } from "./prompit_audio.ts";
import { docxParts, pptxParts, xlsxParts, isOfficeKind, officeWord, anOfficeFile, officeSourceRe, type OfficeKind } from "./prompit_office.ts";
import { markdownToPdf, pdfActiveContentRefusal } from "./prompit_pdfwriter.ts";

/** The names a `file` may have: a text document, a page, (Part D) a speech file, or (the media plan's Wave 2) a PDF. */
export const FILE_EXTS = ["txt", "md", "csv", "json", "html", "htm", "wav", "pdf"] as const;
/** What a frozen file is kept and sent as (a `.htm` page goes as `.html`, the locked page PROMPIT wrote; a Word or a
 *  PowerPoint file is the one PROMPIT wrote from a Markdown file, prompit_office.ts). */
export const SENT_EXTS = ["txt", "md", "csv", "json", "html", "zip", "wav", "docx", "pptx", "pdf", "xlsx"] as const;
export type SentExt = typeof SENT_EXTS[number];
/** The largest file read for a request: the reader's own text cap (prompit_core.ts MAX_TEXT_READ_BYTES; pinned by a test). */
export const FILE_READ_MAX_BYTES = 5_000_000;
/** The largest page that is sent, the locked frame and all: the smallest connector's cap, one rule everywhere. */
export const PAGE_SENT_MAX_BYTES = 18 * 1024 * 1024;
/** Files one connector sends in a day at most, files, pages and folders together (courier/images.ts FILES_PER_DAY; pinned). */
export const FILES_PER_DAY = 10;
/** Where the bytes that go are frozen, in the courier's own folder (courier/images.ts OUTBOX_FILES_DIR; pinned). */
export const OUTBOX_FILES_DIR = "outbox-files";
/** Where the tickets for files that go by the operator's rule are kept, under OUTBOX_FILES_DIR (courier's; pinned). */
export const FILE_TICKETS_DIR = "by-rule";

/** The path a request gives for its file: requestImagePath's rules (inside the project, forward slashes, at most 300
 *  characters), and a name that ends in one of FILE_EXTS. "" when it names none; null when it is not one PROMPIT reads. */
export function requestFilePath(v: unknown): string | null {
  const rel = requestImagePath(v);
  if (rel === null || rel === "") return rel;
  return fileExtOf(rel) ? rel : null;
}
/** The media plan's Wave 3 (3A): the path of a .tsv a request sends `as` an Excel file (a .tsv goes no other way):
 *  requestImagePath's rules; null when it is not one. */
export function requestTsvPath(v: unknown): string | null {
  const rel = requestImagePath(v);
  return rel && /\.tsv$/i.test(rel) ? rel : null;
}

/** Part C: the path a request gives for its folder: requestImagePath's rules, never the project itself, never outbox,
 *  inbox, support or issues or anything under them, never a segment that starts with ".". "" when it names none; null
 *  when it is not one PROMPIT reads. */
export function requestFolderPath(v: unknown): string | null {
  const rel = requestImagePath(v);
  if (rel === null || rel === "") return rel;
  const segs = rel.replace(/\/+$/, "").split("/");
  if (!segs[0] || segs[0] === "." || segs.some((x) => x.startsWith("."))) return null;
  if (PACK_NEVER_DIRS.includes(segs[0].toLowerCase())) return null;
  return segs.join("/");
}

/** The kind a file's name says, or null. */
export function fileExtOf(rel: string): typeof FILE_EXTS[number] | null {
  const m = /\.([A-Za-z]{2,4})$/.exec(rel);
  const ext = m ? m[1].toLowerCase() : "";
  return (FILE_EXTS as readonly string[]).includes(ext) ? ext as typeof FILE_EXTS[number] : null;
}

/** Whether a file's name says it is a page (.html or .htm, packed or not). Ruling R2 (7 December 2026) kept every page
 *  waiting for the operator; since 8 December 2026 (the operator, "I said all files") a page goes the way its reply goes, though
 *  Chrome and Edge ignore the policy's `webrtc 'block'`, so a script in a locked page can still reach a server once it is
 *  opened. */
export function isPageRel(rel: string): boolean {
  const e = fileExtOf(rel);
  return e === "html" || e === "htm";
}

/** The name a file is sent under: the request's own base name held to [A-Za-z0-9._-], never a leading dot, at most 100
 *  characters with its extension kept (courier/images.ts sentName; the two are held equal by a test). */
export function sentName(rel: string, fallback = "file"): string {
  const base = (rel.split("/").pop() ?? "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[.]+/, "");
  if (!base) return fallback;
  if (base.length <= 100) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 6 ? base.slice(dot) : "";
  return base.slice(0, 100 - ext.length) + ext;
}

const mbOf = (n: number) => (n / (1024 * 1024)).toFixed(1) + " MB";

/** The text the bytes are: valid UTF-8 (a fatal decode) with no NUL byte; else why not. */
export function textOf(bytes: Uint8Array): { text: string } | { error: string } {
  if (bytes.includes(0)) return { error: "it holds a NUL byte, so it is not a text file" };
  try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
  catch { return { error: "it is not valid UTF-8 text" }; }
}

/* ---- the locked page -------------------------------------------------------------------------------------------------
 *
 * A page goes out as a small outer page of PROMPIT's with the Prop's page inside a sandboxed frame:
 *   - the outer page holds no script, PROMPIT's or the model's;
 *   - its policy has no 'self': on a page opened from disk 'self' lets every file address through;
 *   - the frame's sandbox is allow-scripts and nothing else: no same origin, no top navigation, no popups, no modals, no
 *     forms, no pointer lock;
 *   - the frame's srcdoc is the one place a mistake breaks the lock: & becomes &amp; first, then " becomes &quot;.
 * The browser refuses real storage to such a frame, and a page that reads it without a try would stop, so a stand-in keeps
 * localStorage and sessionStorage in memory while the page is open. */

/** The outer page's policy line, exactly. */
export const PAGE_POLICY = "default-src 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; webrtc 'block'";

/** The storage stand-in PROMPIT puts before the page's text, inside the frame. */
export const STORAGE_STAND_IN = "<script>(function(){function mem(){var d=Object.create(null);var s={" +
  "getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null}," +
  "setItem:function(k,v){d[String(k)]=String(v)}," +
  "removeItem:function(k){delete d[String(k)]}," +
  "clear:function(){Object.keys(d).forEach(function(k){delete d[k]})}," +
  "key:function(i){var a=Object.keys(d);return i>=0&&i<a.length?a[i]:null}};" +
  "Object.defineProperty(s,\"length\",{get:function(){return Object.keys(d).length}});return s}" +
  "[\"localStorage\",\"sessionStorage\"].forEach(function(n){try{Object.defineProperty(window,n,{value:mem(),configurable:true})}catch(e){}})})();</script>";

/** The page's text as the frame gets it: the stand-in first, after the page's doctype when it starts with one (a script
 *  before the doctype would put the page in quirks mode). */
export function framedText(page: string): string {
  const m = /^(﻿?\s*<!doctype[^>]*>)/i.exec(page);
  return m ? m[1] + STORAGE_STAND_IN + page.slice(m[1].length) : STORAGE_STAND_IN + page;
}

/** A frame's srcdoc value: & first, then ". Nothing else is needed, and nothing less. */
export function srcdocEscape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}

/** The outer page that goes, for the page `page` named `name` (held to [A-Za-z0-9._-] here as well). */
export function lockPage(name: string, page: string): string {
  const title = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return "<!doctype html>\n" +
    "<meta charset=\"utf-8\">\n" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
    `<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}">\n` +
    `<title>${title}</title>\n` +
    "<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style>\n" +
    `<iframe sandbox="allow-scripts" srcdoc="${srcdocEscape(framedText(page))}"></iframe>\n`;
}

/* ---- what a page loads ----------------------------------------------------------------------------------------------
 *
 * A small reader of tags, for the loads a page makes from its folder. It looks only inside real tags: never inside a
 * script's body, a comment, or text. It is not the security boundary (the lock is): a load it misses simply fails inside
 * the locked page. */

export interface TagAttr { name: string; value: string; start: number; end: number }
export interface Tag { name: string; start: number; end: number; attrs: TagAttr[]; body?: { start: number; end: number } }

const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noscript", "noembed", "noframes", "iframe"]);

/** A minimal decode of an attribute's text: the entities a quote or an ampersand can be written as. */
export function attrText(v: string): string {
  return v.replace(/&(quot|#34|#x22|apos|#39|#x27|amp|#38|#x26|lt|gt);/gi, (_m, e: string) => {
    const k = e.toLowerCase();
    return k === "quot" || k === "#34" || k === "#x22" ? '"' : k === "apos" || k === "#39" || k === "#x27" ? "'" : k === "lt" ? "<" : k === "gt" ? ">" : "&";
  });
}

/** The tags of a page, in order, each with its attributes (their values as written, and where), and for a raw-text tag
 *  (script, style, ...) where its body is. Comments, doctypes and processing instructions are skipped. */
export function pageTags(html: string): Tag[] {
  const tags: Tag[] = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) { const e = html.indexOf("-->", lt + 4); i = e < 0 ? n : e + 3; continue; }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") { const e = html.indexOf(">", lt + 2); i = e < 0 ? n : e + 1; continue; }
    const closing = html[lt + 1] === "/";
    const m = /^[A-Za-z][A-Za-z0-9:-]*/.exec(html.slice(closing ? lt + 2 : lt + 1, (closing ? lt + 2 : lt + 1) + 64));
    if (!m) { i = lt + 1; continue; }
    const name = m[0].toLowerCase();
    let j = (closing ? lt + 2 : lt + 1) + m[0].length;
    const attrs: TagAttr[] = [];
    let selfClose = false;
    while (j < n) {
      while (j < n && /[\s/]/.test(html[j])) { if (html[j] === "/") selfClose = true; j++; }
      if (j >= n || html[j] === ">") break;
      selfClose = false;
      const ns = j;
      while (j < n && !/[\s/>=]/.test(html[j])) j++;
      const an = html.slice(ns, j).toLowerCase();
      while (j < n && /\s/.test(html[j])) j++;
      if (html[j] !== "=") { if (an) attrs.push({ name: an, value: "", start: j, end: j }); continue; }
      j++;
      while (j < n && /\s/.test(html[j])) j++;
      let vs: number, ve: number;
      if (html[j] === '"' || html[j] === "'") {
        const q = html[j];
        vs = j + 1;
        const e = html.indexOf(q, vs);
        ve = e < 0 ? n : e;
        j = e < 0 ? n : e + 1;
      } else {
        vs = j;
        while (j < n && !/[\s>]/.test(html[j])) j++;
        ve = j;
      }
      if (an) attrs.push({ name: an, value: html.slice(vs, ve), start: vs, end: ve });
    }
    const end = j < n ? j + 1 : n;
    if (closing) { i = end; continue; }
    const tag: Tag = { name, start: lt, end, attrs };
    if (RAW_TEXT.has(name) && !selfClose) {
      const close = new RegExp(`</${name}[\\s/>]`, "i").exec(html.slice(end));
      const bodyEnd = close ? end + close.index : n;
      tag.body = { start: end, end: bodyEnd };
      tags.push(tag);
      i = bodyEnd;
      continue;
    }
    tags.push(tag);
    i = end;
  }
  return tags;
}

/** Whether an address loads a file from the page's folder (or the disk): anything but a scheme, `//`, a `#` or nothing. */
export function isRelativeLoad(raw: string): boolean {
  const v = raw.trim();
  return !!v && !/^[a-z][a-z0-9+.-]*:/i.test(v) && !v.startsWith("//") && !v.startsWith("#");
}

/** The url(...) and @import "..." addresses in a stylesheet's text, each with where its address is. */
export function cssLoads(css: string): { url: string; start: number; end: number; importing: boolean }[] {
  const out: { url: string; start: number; end: number; importing: boolean }[] = [];
  // An @import first, in either of its forms (a string, or url(...)), so its address is never taken for a plain url().
  const re = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)|"([^"]*)"|'([^']*)')|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)/gi;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    const v = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? m[7] ?? m[8] ?? "";
    const at = m.index + m[0].indexOf(v, m[0].startsWith("@") ? 7 : 4);
    out.push({ url: v, start: at, end: at + v.length, importing: m[0].startsWith("@") });
  }
  return out;
}

/** The addresses of a srcset, as the HTML standard splits one: an address runs to whitespace (a comma inside it, as in a
 *  data: address, is part of it; trailing commas end it), then its descriptors run to the next comma. */
export function srcsetUrls(v: string): string[] {
  const out: string[] = [];
  let i = 0;
  const n = v.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(v[i])) i++;
    if (i >= n) break;
    const s = i;
    while (i < n && !/\s/.test(v[i])) i++;
    let url = v.slice(s, i);
    if (/,+$/.test(url)) { url = url.replace(/,+$/, ""); if (url) out.push(url); continue; }
    out.push(url);
    let depth = 0;
    while (i < n && (v[i] !== "," || depth > 0)) { if (v[i] === "(") depth++; else if (v[i] === ")" && depth > 0) depth--; i++; }
  }
  return out;
}

/** Every load of a file from the page's folder: a src, srcset, poster or data attribute, a <link href>, and a url() or
 *  @import in a <style> block or a style attribute. A plain <a href> is not a load. */
export function relativeLoads(html: string): string[] {
  const out: string[] = [];
  for (const t of pageTags(html)) {
    for (const a of t.attrs) {
      const v = attrText(a.value);
      if (a.name === "src" || a.name === "poster" || (a.name === "data" && t.name === "object") || (a.name === "href" && t.name === "link")) {
        if (isRelativeLoad(v)) out.push(v.trim());
      } else if (a.name === "srcset") {
        for (const u of srcsetUrls(v)) if (isRelativeLoad(u)) out.push(u);
      } else if (a.name === "style") {
        for (const c of cssLoads(v)) if (isRelativeLoad(c.url)) out.push(c.url.trim());
      }
    }
    if (t.name === "style" && t.body) for (const c of cssLoads(html.slice(t.body.start, t.body.end))) if (isRelativeLoad(c.url)) out.push(c.url.trim());
  }
  return [...new Set(out)];
}

/* ---- the file that goes ---------------------------------------------------------------------------------------------- */

/** What goes, prepared: the bytes the courier sends, their hash, and what the operator is shown. */
export interface PreparedOut {
  /** A text file as it is, a page in the locked frame, (Part C) a folder as a zip, (Part D) a speech file, or a Word or a
   *  PowerPoint file or (the media plan's Wave 2) a PDF PROMPIT wrote from a Markdown file (`ext` says which). */
  kind: "text" | "page" | "folder" | "sound" | "office" | "pdf";
  /** The path the request names. */
  rel: string;
  /** The name it is sent under. */
  name: string;
  ext: SentExt;
  /** Exactly what is frozen and sent. */
  bytes: Uint8Array;
  /** The SHA-256 of `bytes`: the hash an approval names. */
  sha256: string;
  /** The text as read (for a page, the Prop's page; for a Word or a PowerPoint file, its Markdown): what the approve
   *  window shows. */
  text: string;
  /** Whether any text that is sent holds an outside address (NOTIFY_LINK_RE): then it never goes by a rule. For a packed
   *  page, its scripts' and style sheets' text is read too. */
  link: boolean;
  /** Part B: the files packed into a page (absent when none), and the files in its folder its tags do not name. */
  packed?: PackedFile[];
  leftOut?: string[];
  /** Part C: a folder's files, each with its path in the folder, size and hash, and the hash of that list (the manifest),
   *  which an approval names; `sha256` stays the zip's own, which names the frozen file. */
  entries?: FolderEntry[];
  manifest?: string;
  /** Part D: a speech file's size, from the reader's digest; its `bytes` are empty until it is read in full to go, and
   *  `unread` says why they are still empty when they were asked for. A project's PDF (the media plan's Wave 2) the same. */
  size?: number;
  unread?: string;
}

/* ---- Part D: one speech file ------------------------------------------------------------------------------------------
 *
 * A `file` that ends in .wav is a speech file, read the way a video is (prompit_images.ts OutMedia): the list and the
 * run's check digest it through the reader; the approval reads it in full as a video's is; by the operator's rule, its
 * bytes come through the reader in pieces (Planning's ruling R1, assemblePieces). Never read as text, never locked. */
/** Speech-wav-strict brief (7 December 2026): a crafted voice message could run code in the Telegram apps, and a run's
 *  script can write any bytes into a .wav. So a speech file goes only when the WHOLE file is the plain layout PROMPIT's
 *  own wavHeader(pcm16Fmt(...)) writes, decided from its first 44 bytes and its size: RIFF (size N - 8), WAVE, a 16-byte
 *  fmt block (PCM, 1 or 2 channels, 8,000 to 48,000 Hz, 16 bits, its byte rate and block align as they must be), then
 *  ONE data block (N - 44 bytes, more than 0, whole frames) to the end, and nothing else. Then the only bytes a model
 *  controls are samples. The courier holds the same rule (courier/images.ts plainWavOk; a test runs one table of cases
 *  through both). */
export const PLAIN_WAV_RATE_MIN = 8_000, PLAIN_WAV_RATE_MAX = 48_000;
export const PLAIN_WAV_WORDS = "it is not a plain speech file (16-bit WAV with nothing else in it): make it again with speech:";
export function plainWav(head: Uint8Array, size: number): boolean {
  if (!Number.isSafeInteger(size) || size < 46 || head.length < 44 || head.length > size) return false;
  const dv = new DataView(head.buffer, head.byteOffset, 44);
  const is = (at: number, s: string) => s.split("").every((c, i) => head[at + i] === c.charCodeAt(0));
  const channels = dv.getUint16(22, true), rate = dv.getUint32(24, true), align = channels * 2, data = size - 44;
  return is(0, "RIFF") && dv.getUint32(4, true) === size - 8 && is(8, "WAVE") && is(12, "fmt ") && dv.getUint32(16, true) === 16
    && dv.getUint16(20, true) === 1 && (channels === 1 || channels === 2) && rate >= PLAIN_WAV_RATE_MIN && rate <= PLAIN_WAV_RATE_MAX
    && dv.getUint32(28, true) === rate * align && dv.getUint16(32, true) === align && dv.getUint16(34, true) === 16
    && is(36, "data") && dv.getUint32(40, true) === data && data > 0 && data % align === 0;
}
export const WAV_MEDIA: OutMedia = {
  nameRe: /\.wav$/i, nameWords: "its name does not end in .wav", headOk: (b, size) => plainWav(b, size),
  headWords: PLAIN_WAV_WORDS, max: VIDEO_OUT_MAX_BYTES, capWords: "a sound file",
};
/** Whether a request's `file` is a speech file. */
export const isSoundRel = (rel: string): boolean => /\.wav$/i.test(rel);
/** A speech file as checked (its size and hash, from a digest; no bytes) or as it goes (`bytes`, read in full). */
export function preparedSound(rel: string, size: number, sha256: string, bytes?: Uint8Array | { error: string }): PreparedOut {
  const whole = bytes instanceof Uint8Array ? bytes : undefined;
  return { kind: "sound", rel, name: sentName(rel), ext: "wav", bytes: whole ?? new Uint8Array(0), size, sha256, text: "", link: false, ...(bytes && !(bytes instanceof Uint8Array) ? { unread: bytes.error } : {}) };
}
/** Whether what goes is here in full: a speech file's bytes, and a project PDF's, are read only when it goes. */
export const outWhole = (got: PreparedOut): boolean => (got.kind !== "sound" && got.kind !== "pdf") || (got.bytes.length === got.size && got.size > 0);
/** How large what goes is: a speech file's size, else its bytes. */
export const outSize = (got: PreparedOut): number => got.size ?? got.bytes.length;
/** Whether what goes is held to its connector's cap (a folder's zip, a speech file, a project PDF); a text file and a page
 *  are smaller. */
export const capped = (got: PreparedOut): boolean => got.kind === "folder" || got.kind === "sound" || got.kind === "pdf";

/* ---- The media plan's Wave 2: one PDF of the project ------------------------------------------------------------------
 *
 * A `file` that ends in .pdf goes as it is, the way a speech file does: never read as text, never parsed in this process.
 * The reader digests it AND runs its own copy of the PDF check (pdfActiveContentRefusal, the PDF SCAN block) on the very
 * bytes it hashed; one that holds script, actions, links, attached files or a form that sends, or is encrypted, is
 * refused. Its bytes then come through the reader in pieces (assemblePieces), kept only if they hash to what was checked.
 * The courier checks the frozen bytes once more before it sends them (courier/images.ts docBytesOk). It goes the way its
 * reply goes (the operator, 11 December 2026: "Same as other files"). */
/** Whether a request's `file` is a PDF. */
export const isPdfRel = (rel: string): boolean => /\.pdf$/i.test(rel);
/** The first bytes a PDF begins with (the check's own first test, asked of the digest's head here too). */
export const isPdfHead = (head: Uint8Array): boolean => /^%PDF-[12]\.\d$/.test(String.fromCharCode(...head.subarray(0, 8)));
export const PDF_HEAD_WORDS = "it is not a PDF (by its content, whatever its name)";
/** A project PDF as checked (its size and hash from the reader's digest; no bytes) or as it goes (`bytes`, read in full). */
export function preparedPdf(rel: string, size: number, sha256: string, bytes?: Uint8Array | { error: string }): PreparedOut {
  const whole = bytes instanceof Uint8Array ? bytes : undefined;
  return { kind: "pdf", rel, name: sentName(rel, "file.pdf"), ext: "pdf", bytes: whole ?? new Uint8Array(0), size, sha256, text: "", link: false, ...(bytes && !(bytes instanceof Uint8Array) ? { unread: bytes.error } : {}) };
}
/** A project PDF for the outbox: inside the project (safeTarget), a plain file and no link, not empty and within the cap,
 *  then `digest` (the reader, asked with its PDF check) on it: the size it saw, a PDF's first bytes, and nothing the check
 *  refuses; then the file must still be the one first seen. Never cached: each look checks the bytes again. */
export async function listOutPdfWith(
  root: string,
  rel: string,
  digest: (abs: string) => Promise<{ size: number; sha256: string; head: Uint8Array; pdf?: string | null } | { error: string }>,
): Promise<{ rel: string; size: number; sha256: string } | { error: string }> {
  if (!isPdfRel(rel)) return { error: "its name does not end in .pdf" };
  const abs = safeTarget(root, rel);
  if (!abs) return { error: "it is not a file inside this project" };
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(abs); } catch { return { error: "it is not there" }; }
  if (st.isSymlink || !st.isFile) return { error: "it is not a plain file" };
  if (st.size === 0) return { error: "it is empty" };
  if (st.size > VIDEO_OUT_MAX_BYTES) return { error: `it is ${mbOf(st.size)}; a PDF may be ${mbOf(VIDEO_OUT_MAX_BYTES)} at most` };
  const got = await digest(abs);
  if ("error" in got) return got;
  if (got.size !== st.size) return { error: "it changed while it was read" };
  if (!isPdfHead(got.head)) return { error: PDF_HEAD_WORDS };
  if (got.pdf === undefined) return { error: "it could not be checked" };
  if (got.pdf !== null) return { error: got.pdf };
  let after: Deno.FileInfo;
  try { after = Deno.lstatSync(abs); } catch { return { error: "it changed while it was read" }; }
  const same = after.isFile && !after.isSymlink && after.size === st.size && after.mtime?.getTime() === st.mtime?.getTime() && (st.ino === null || after.ino === st.ino);
  if (!same) return { error: "it changed while it was read" };
  return { rel, size: got.size, sha256: got.sha256 };
}

/** Ruling R1: a file larger than one reader reply, put together from the reader's pieces (`step` bytes at most each) in
 *  order, after its digest named its size and hash. Each piece must say the file is still that size; the bytes are kept
 *  only if they hash to the digest's SHA-256. Anything else is said, and nothing is kept. */
export async function assemblePieces(size: number, sha256: string, step: number, piece: (at: number, n: number) => Promise<{ bytes: Uint8Array; size: number } | { error: string }>): Promise<{ bytes: Uint8Array } | { error: string }> {
  if (!Number.isSafeInteger(size) || size < 1 || size > VIDEO_OUT_MAX_BYTES || !Number.isSafeInteger(step) || step < 1) return { error: "it could not be read in pieces" };
  const out = new Uint8Array(size);
  for (let at = 0; at < size;) {
    const got = await piece(at, Math.min(step, size - at));
    if ("error" in got) return got;
    if (got.size !== size || got.bytes.length < 1 || got.bytes.length > step || at + got.bytes.length > size) return { error: "it changed while it was read" };
    out.set(got.bytes, at);
    at += got.bytes.length;
  }
  if (sha256HexBytes(out) !== sha256) return { error: "it changed while it was read" };
  return { bytes: out };
}

/** The test for an outside address in a text that is sent: prompit_outbox.ts NOTIFY_LINK_RE (a test holds the two equal;
 *  it is not imported, so the layering stays one way). */
const LINK_RE = /https?:\/\/|www\./i;

/** Fixed W3C XML namespace URIs (SVG, XLink, XHTML, MathML, XML, XMLNS) in markup declarations or DOM `*NS(...)` calls.
 *  These are constant namespace identifiers that no browser or XML parser fetches and that carry zero attacker-controlled
 *  characters (a standalone `.svg` or inline `<svg>` is invalid without `xmlns="http://www.w3.org/2000/svg"`). Only the
 *  exact quoted URI value is replaced (keeping the attribute name/prefix intact so a crafted prefix like `xmlns:www.evil=`
 *  still trips LINK_RE); any query, fragment, extra path, or other attribute (`href`, `src`, `fetch`, DTD) still waits. */
const XMLNS_URI = "http:\\/\\/www\\.w3\\.org\\/(?:2000\\/svg|1999\\/xlink|1999\\/xhtml|1998\\/Math\\/MathML|XML\\/1998\\/namespace|2000\\/xmlns\\/)";
const XMLNS_DECL_RE = new RegExp(
  `(\\b(?:xmlns(?::[A-Za-z_][A-Za-z0-9_.-]*)?\\s*=\\s*|(?:createElementNS|createAttributeNS|setAttributeNS|getElementsByTagNameNS)\\s*\\(\\s*))(?:"${XMLNS_URI}"|'${XMLNS_URI}')`,
  "g",
);

/** Whether a file's text holds an outside address (`LINK_RE`), ignoring exact fixed W3C XML namespace declarations. */
export function hasOutsideLink(text: string): boolean {
  return LINK_RE.test(text.replace(XMLNS_DECL_RE, '$1""'));
}

/** Make what goes from a file's bytes, read through the reader: its kind by its name, then real text, then a page's lock. */
export function prepareFile(rel: string, bytes: Uint8Array): PreparedOut | { error: string } {
  const ext = fileExtOf(rel);
  if (!ext) return { error: "its name does not end in .txt, .md, .csv, .json, .html or .htm" };
  // The media plan's Wave 2: a PDF goes as it is, checked by the reader (listOutPdfWith), never as text.
  if (ext === "pdf") return { error: "a PDF cannot be read here" };
  if (bytes.length === 0) return { error: "it is empty" };
  if (bytes.length > FILE_READ_MAX_BYTES) return { error: `it is ${mbOf(bytes.length)}; a file may be ${mbOf(FILE_READ_MAX_BYTES)} at most` };
  const t = textOf(bytes);
  if ("error" in t) return t;
  const name = sentName(rel, ext === "htm" ? "page.html" : `file.${ext}`);
  if (ext !== "html" && ext !== "htm") {
    return { kind: "text", rel, name, ext, bytes, sha256: sha256HexBytes(bytes), text: t.text, link: hasOutsideLink(t.text) };
  }
  const loads = relativeLoads(t.text);
  if (loads.length) return { error: `this page loads ${loads[0]} from its folder, which would not go with it: put it inside the page` };
  const out = new TextEncoder().encode(lockPage(name, t.text));
  if (out.length > PAGE_SENT_MAX_BYTES) return { error: `the page as sent is ${mbOf(out.length)}; a page may be ${mbOf(PAGE_SENT_MAX_BYTES)} at most` };
  return { kind: "page", rel, name: ext === "htm" ? name.replace(/\.htm$/i, ".html") : name, ext: "html", bytes: out, sha256: sha256HexBytes(out), text: t.text, link: hasOutsideLink(t.text) };
}

/* ---- a Word or a PowerPoint file, written from Markdown ------------------------------------------------------------
 *
 * A request's `"file": "<a .md or .txt>", "as": "docx"` (or "pptx") names the Markdown file, read through the reader with the
 * text checks and the cap a text file has; what goes is the file prompit_office.ts writes from it, zipped by the folder
 * build's zip writer. It goes as a text file goes (by the reply's rule, a link in the source makes it wait); it is not a
 * page. One reference names both (prompit_outbox.ts docOf): the Markdown file's path, ">", the kind. */

/** The names a Markdown file sent as a Word or a PowerPoint file may have (an Excel file's source: officeSourceRe). */
export const OFFICE_SOURCE_RE = /\.(md|txt)$/i;
/** The one reference a request's Markdown file and its kind make (no path ends in ">docx" or ">pptx": a `file` ends in one
 *  of FILE_EXTS). */
export const officeRef = (rel: string, as: OfficeKind): string => `${rel}>${as}`;
/** The Markdown file and the kind a reference names, or null when it names none. */
export function officeOf(ref: string): { rel: string; as: OfficeKind } | null {
  const m = /^(.+)>(docx|pptx|pdf|xlsx)$/.exec(ref);
  return m && isOfficeKind(m[2]) && officeSourceRe(m[2]).test(m[1]) ? { rel: m[1], as: m[2] } : null;
}
/** The path of the project's own file or folder a reference names: a folder's without its "/", a Markdown file's without
 *  its kind. What the read rules are asked of. */
export const docSource = (ref: string): string => officeOf(ref)?.rel ?? ref.replace(/\/$/, "");
/** The most a written Word or PowerPoint file may be: a page's cap, the smallest connector's. */
export const OFFICE_SENT_MAX_BYTES = PAGE_SENT_MAX_BYTES;

/** Write the Word or PowerPoint file `as` from a Markdown file's bytes (read through the reader): real text, then the
 *  parts, zipped; or (the media plan's Wave 2) the PDF prompit_pdfwriter.ts writes from it, held to the check every PDF
 *  PROMPIT places meets. Sent under the Markdown file's name with the new ending. */
export async function prepareOffice(rel: string, as: OfficeKind, bytes: Uint8Array): Promise<PreparedOut | { error: string }> {
  const srcRe = officeSourceRe(as);
  if (!srcRe.test(rel)) return { error: `only a ${as === "xlsx" ? ".csv or a .tsv" : ".md or a .txt"} file is sent as ${anOfficeFile(as)}` };
  if (bytes.length === 0) return { error: "it is empty" };
  if (bytes.length > FILE_READ_MAX_BYTES) return { error: `it is ${mbOf(bytes.length)}; a file may be ${mbOf(FILE_READ_MAX_BYTES)} at most` };
  const t = textOf(bytes);
  if ("error" in t) return t;
  const named = rel.replace(srcRe, `.${as}`);
  const title = (rel.split("/").pop() ?? "").replace(srcRe, "");
  let out: Uint8Array;
  if (as === "pdf") {
    const pdf = await markdownToPdf(t.text, title);
    if ("error" in pdf) return pdf;
    const bad = await pdfActiveContentRefusal(pdf.bytes);
    if (bad) return { error: `the PDF PROMPIT wrote failed its own check (${bad})` };
    out = pdf.bytes;
  } else if (as === "xlsx") {
    // The media plan's Wave 3 (3A): one sheet from a CSV or a TSV; no cell is a formula.
    const parts = xlsxParts(t.text, /\.tsv$/i.test(rel), title);
    if ("error" in parts) return parts;
    out = await zipFiles("", parts);
  } else {
    const parts = as === "docx" ? docxParts(t.text) : pptxParts(t.text, title);
    if ("error" in parts) return parts;
    out = await zipFiles("", parts);
  }
  if (out.length > OFFICE_SENT_MAX_BYTES) return { error: `the ${officeWord(as)} file is ${mbOf(out.length)}; it may be ${mbOf(OFFICE_SENT_MAX_BYTES)} at most` };
  return { kind: "office", rel, name: sentName(named, `file.${as}`), ext: as, bytes: out, sha256: sha256HexBytes(out), text: t.text, link: hasOutsideLink(t.text) };
}

/** The file a request names, read with `read` (the reader) and never in this process: inside the project (safeTarget), a
 *  plain file and no link, not empty and within the cap (asked of the file, then of the bytes that came back), then
 *  prepareFile. The caller has judged the project's read rules, and `read` answers in these words when it cannot. */
export async function readOutFileWith(root: string, rel: string, read: (abs: string) => Promise<{ bytes: Uint8Array } | { error: string }>, pack?: PackIO): Promise<PreparedOut | { error: string }> {
  // Part C: a reference ending in "/" is a folder (docOf in prompit_outbox.ts), read file by file and zipped.
  if (rel.endsWith("/")) return pack ? await readOutFolderWith(rel.slice(0, -1), pack) : { error: "folders cannot be read here" };
  // Part D: a speech file is digested, never read as text (its own path, WAV_MEDIA). A PDF too (listOutPdfWith).
  if (isSoundRel(rel)) return { error: "a sound file cannot be read here" };
  if (isPdfRel(rel)) return { error: "a PDF cannot be read here" };
  // A Markdown file sent as a Word or a PowerPoint file: read as a text file is, then written.
  const office = officeOf(rel);
  if (office) {
    const src = await readPlainWith(root, office.rel, read);
    return "error" in src ? src : await prepareOffice(office.rel, office.as, src.bytes);
  }
  if (!fileExtOf(rel)) return { error: "its name does not end in .txt, .md, .csv, .json, .html or .htm" };
  const got = await readPlainWith(root, rel, read);
  if ("error" in got) return got;
  const ext = fileExtOf(rel);
  // Part B: a page whose tags load files beside it is packed into one page (when the caller can read them), then locked.
  if (pack && (ext === "html" || ext === "htm")) {
    const t = textOf(got.bytes);
    if (!("error" in t) && relativeLoads(t.text).length) return await preparePacked(rel, t.text, pack);
  }
  return prepareFile(rel, got.bytes);
}

/** One file of the project for `read` (the reader): inside the project (safeTarget), a plain file and no link, not empty
 *  and within the reader's cap, asked of the file before the bytes are read and of the bytes that came back. */
export async function readPlainWith(root: string, rel: string, read: (abs: string) => Promise<{ bytes: Uint8Array } | { error: string }>): Promise<{ bytes: Uint8Array } | { error: string }> {
  const abs = safeTarget(root, rel);
  if (!abs) return { error: "it is not a file inside this project" };
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(abs); } catch { return { error: "it is not there" }; }
  if (st.isSymlink || !st.isFile) return { error: "it is not a plain file" };
  if (st.size === 0) return { error: "it is empty" };
  if (st.size > FILE_READ_MAX_BYTES) return { error: `it is ${mbOf(st.size)}; a file may be ${mbOf(FILE_READ_MAX_BYTES)} at most` };
  const got = await read(abs);
  if ("error" in got) return got;
  if (got.bytes.length === 0) return { error: "it is empty" };
  if (got.bytes.length > FILE_READ_MAX_BYTES) return { error: `it is ${mbOf(got.bytes.length)}; a file may be ${mbOf(FILE_READ_MAX_BYTES)} at most` };
  return got;
}

/* ---- Part B: a page packed into one page -----------------------------------------------------------------------------
 *
 * A page whose tags load files beside it goes as ONE page: each such file becomes a data: address in the tag that named
 * it, the tag and its other attributes left as they are, and the whole is then locked as any page is. The packer is not
 * the boundary (the lock is): it rewrites only real tags' attributes and style text, never a script's body, a comment or
 * text, and a load it does not see simply fails inside the locked page. Every file it packs is read through the caller's
 * reader under the project's read rules; one refusal refuses the whole request. */

/** The most files one page packs, and the folders a packed file may never come from (nor any segment starting with "."). */
export const PACK_MAX_FILES = 200;
export const PACK_NEVER_DIRS = ["outbox", "inbox", "support", "issues"];
/** The most entries one folder listing hands the packer (for the left-out names only). */
export const PACK_LIST_MAX = 500;
/** How many left-out names the Prop is told, then a count. */
export const PACK_LEFT_OUT_NAMES = 20;

/** What a caller hands the packer: a read of one project file (relative path) under the read rules, through the reader;
 *  and a listing of one project folder, for the files the page leaves out (absent: none are named). */
export interface PackIO {
  read: (rel: string) => Promise<{ bytes: Uint8Array } | { error: string }>;
  list?: (rel: string) => Promise<{ n: string; d: boolean }[] | { error: string }>;
}

/** One file packed into a page: where it was, what it is, its size, and (a script or a style sheet) its text. */
/** `url` (review B-2): a picture's own data: URL, as packed into the page, for the approve window to show it. */
export interface PackedFile { rel: string; kind: "script" | "style" | "picture" | "sound" | "video"; bytes: number; text?: string; url?: string }

const PACK_MIME: Record<string, string> = {
  js: "text/javascript", css: "text/css", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", webm: "video/webm",
};
const PICTURE_EXTS = ["png", "jpg", "jpeg", "gif", "webp"];

/** The project path an address in the page (or in a style sheet in `base`) names, or why it cannot be packed. */
export function packPath(base: string, raw: string): { rel: string } | { error: string } {
  let v = raw.trim().replace(/[?#].*$/s, "");
  try { v = decodeURIComponent(v); } catch { return { error: `${raw.trim()} is not an address a file can have` }; }
  // deno-lint-ignore no-control-regex
  if (!v || v.startsWith("/") || v.includes("\\") || /[\x00-\x1f]/.test(v)) return { error: `${raw.trim()} leaves the project` };
  const segs = base ? base.split("/") : [];
  for (const s of v.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") { if (!segs.length) return { error: `${raw.trim()} leaves the project` }; segs.pop(); continue; }
    segs.push(s);
  }
  if (!segs.length) return { error: `${raw.trim()} names no file` };
  if (segs.some((s) => s.startsWith("."))) return { error: `${raw.trim()} is in a folder or file whose name starts with "."` };
  if (PACK_NEVER_DIRS.includes(segs[0].toLowerCase())) return { error: `${raw.trim()} is in ${segs[0]}/, which a page never takes a file from` };
  return { rel: segs.join("/") };
}

const dirOf = (rel: string) => rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
const extOfName = (rel: string) => /\.([A-Za-z0-9]{1,5})$/.exec(rel)?.[1].toLowerCase() ?? "";
const b64 = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/** Whether `bytes` are what a file named with `ext` must be, by its first bytes (never its name). */
function mediaFault(rel: string, ext: string, bytes: Uint8Array, want: "picture" | "sound-or-video"): string | null {
  if (PICTURE_EXTS.includes(ext)) {
    const k = imageKind(bytes);
    return k && (k === ext || (k === "jpg" && ext === "jpeg")) ? null : `${rel} is not the picture its name says`;
  }
  if (want === "picture") return `${rel} is a .${ext || "?"} file, which this tag cannot hold packed (a picture: .png, .jpg, .jpeg, .gif or .webp)`;
  if (ext === "wav") return audioHeadKind(bytes) === "wav" ? null : `${rel} is not the sound its name says`;
  if (ext === "mp3") return audioHeadKind(bytes) === "mp3" ? null : `${rel} is not the sound its name says`;
  if (ext === "ogg") return bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53 ? null : `${rel} is not the sound its name says`;
  if (ext === "webm") return isWebm(bytes) ? null : `${rel} is not the video its name says`;
  return `${rel} is a .${ext || "?"} file, which a packed page cannot hold`;
}

/** Pack `html`, the page at `pageRel`: every file its tags load from the project becomes a data: address. The packed page,
 *  what was packed, the files in its folder it leaves out, and the text the outside-address rule reads; or why not. */
export async function packPage(pageRel: string, html: string, io: PackIO): Promise<{ html: string; packed: PackedFile[]; leftOut: string[]; linkText: string } | { error: string }> {
  const base = dirOf(pageRel);
  const urls = new Map<string, string>();
  const packed: PackedFile[] = [];
  let total = 0;
  const texts: string[] = [];
  // Reads one file once, judges it, and answers its data: address.
  const take = async (rel: string, kind: "script" | "style-text" | "picture" | "media"): Promise<{ url: string; text?: string } | { error: string }> => {
    const ext = extOfName(rel);
    if (kind === "script" && ext !== "js") return { error: `${rel} is named as a script but is not a .js file` };
    if (kind === "style-text" && ext !== "css") return { error: `${rel} is named as a style sheet but is not a .css file` };
    const seen = urls.get(rel);
    if (seen) return { url: seen };
    if (packed.length >= PACK_MAX_FILES) return { error: `it would pack more than ${PACK_MAX_FILES} files` };
    const got = await io.read(rel);
    if ("error" in got) return { error: `${rel}: ${got.error}` };
    total += Math.ceil(got.bytes.length / 3) * 4;
    if (total > PAGE_SENT_MAX_BYTES) return { error: `the files it packs come to more than ${mbOf(PAGE_SENT_MAX_BYTES)}, the most a page may be` };
    if (kind === "script" || kind === "style-text") {
      const t = textOf(got.bytes);
      if ("error" in t) return { error: `${rel}: ${t.error}` };
      return { url: "", text: t.text };
    }
    const fault = mediaFault(rel, ext, got.bytes, kind === "picture" ? "picture" : "sound-or-video");
    if (fault) return { error: fault };
    const url = `data:${PACK_MIME[ext]};base64,${b64(got.bytes)}`;
    urls.set(rel, url);
    const k = PICTURE_EXTS.includes(ext) ? "picture" : ext === "webm" ? "video" : "sound";
    packed.push({ rel, kind: k, bytes: got.bytes.length, ...(k === "picture" ? { url } : {}) });
    return { url };
  };
  const finishText = (rel: string, kind: "script" | "style", text: string): string => {
    const bytes = new TextEncoder().encode(text);
    const url = `data:${PACK_MIME[kind === "script" ? "js" : "css"]};base64,${b64(bytes)}`;
    urls.set(rel, url);
    packed.push({ rel, kind, bytes: bytes.length, text });
    texts.push(text);
    return url;
  };
  // A style text's url(...) addresses packed (relative to `cssBase`), its @import refused; the text rewritten, or why not.
  const packCss = async (css: string, cssBase: string, where: string): Promise<{ css: string } | { error: string }> => {
    const edits: { start: number; end: number; text: string }[] = [];
    for (const c of cssLoads(css)) {
      if (!isRelativeLoad(c.url)) continue;
      if (c.importing) return { error: `${where} imports ${c.url.trim()} (@import), which cannot be packed: put its rules in the page or in one style sheet` };
      const at = packPath(cssBase, c.url);
      if ("error" in at) return at;
      const got = await take(at.rel, "media");
      if ("error" in got) return got;
      edits.push({ start: c.start, end: c.end, text: got.url });
    }
    let out = css;
    for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    return { css: out };
  };
  const edits: { start: number; end: number; text: string }[] = [];
  const refuse = (tag: string, what: string, why: string) => ({ error: `this page's <${tag}> loads ${what.trim()}, which ${why}` });
  for (const t of pageTags(html)) {
    for (const a of t.attrs) {
      const v = attrText(a.value);
      const rels = a.name === "srcset" ? srcsetUrls(v).filter(isRelativeLoad) : a.name === "style" ? [] : isRelativeLoad(v) ? [v] : [];
      if (a.name === "style") {
        const loads = cssLoads(v).filter((c) => isRelativeLoad(c.url));
        if (!loads.length) continue;
        if (a.value.includes("&")) return refuse(t.name, loads[0].url, "cannot be packed from a style attribute written with character references: write the address plainly");
        const got = await packCss(a.value, base, `the style of <${t.name}>`);
        if ("error" in got) return got;
        edits.push({ start: a.start, end: a.end, text: got.css });
        continue;
      }
      if (!rels.length) continue;
      const name = a.name;
      const loadsHere = name === "src" || name === "srcset" || name === "poster" || (name === "data" && t.name === "object") || (name === "href" && t.name === "link");
      if (!loadsHere) continue;
      if (name === "srcset") return refuse(t.name, rels[0], "is named in a srcset, which cannot be packed: name one picture with src");
      if (["iframe", "frame", "object", "embed"].includes(t.name)) return refuse(t.name, rels[0], "cannot be packed: a page goes out as one page");
      if (name === "poster") return refuse(t.name, rels[0], "is a poster, which cannot be packed: draw it on the page instead");
      const at = packPath(base, rels[0]);
      if ("error" in at) return { error: `this page's <${t.name}>: ${at.error}` };
      let url: string;
      if (t.name === "script") {
        const type = attrText(t.attrs.find((x) => x.name === "type")?.value ?? "").trim().toLowerCase();
        if (type === "module") return refuse("script", rels[0], "is a module script, which cannot be packed: make it a classic script");
        const got = await take(at.rel, "script");
        if ("error" in got) return got;
        url = got.url || finishText(at.rel, "script", got.text ?? "");
      } else if (t.name === "link") {
        const relTokens = attrText(t.attrs.find((x) => x.name === "rel")?.value ?? "").toLowerCase().split(/\s+/);
        if (relTokens.includes("stylesheet")) {
          let got = await take(at.rel, "style-text");
          if ("error" in got) return got;
          if (!got.url) {
            const css = await packCss(got.text ?? "", dirOf(at.rel), at.rel);
            if ("error" in css) return css;
            got = { url: finishText(at.rel, "style", css.css) };
          }
          url = got.url;
        } else if (relTokens.includes("icon")) {
          const got = await take(at.rel, "picture");
          if ("error" in got) return got;
          url = got.url;
        } else return refuse("link", rels[0], "cannot be packed (only a style sheet or an icon is)");
      } else if (t.name === "img" || t.name === "input") {
        const got = await take(at.rel, "picture");
        if ("error" in got) return got;
        url = got.url;
      } else if (t.name === "audio" || t.name === "video" || t.name === "source") {
        const got = await take(at.rel, "media");
        if ("error" in got) return got;
        url = got.url;
      } else return refuse(t.name, rels[0], "cannot be packed");
      edits.push({ start: a.start, end: a.end, text: url });
    }
    if (t.name === "style" && t.body) {
      const got = await packCss(html.slice(t.body.start, t.body.end), base, "a <style> block");
      if ("error" in got) return got;
      if (got.css !== html.slice(t.body.start, t.body.end)) edits.push({ start: t.body.start, end: t.body.end, text: got.css });
    }
  }
  let out = html;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  // What the page's folder holds that its tags do not name: what a script would load by name at run time.
  const leftOut: string[] = [];
  if (io.list) {
    const inPack = new Set(packed.map((f) => f.rel));
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 8 || leftOut.length > 2000) return;
      const rows = await io.list!(dir);
      if ("error" in rows) return;
      for (const r of rows) {
        if (r.n.startsWith(".")) continue;
        const rel = dir ? `${dir}/${r.n}` : r.n;
        if (!dir && PACK_NEVER_DIRS.includes(r.n.toLowerCase())) continue;
        if (r.d) { await walk(rel, depth + 1); continue; }
        if (rel !== pageRel && !inPack.has(rel)) leftOut.push(base ? rel.slice(base.length + 1) : rel);
      }
    };
    await walk(base, 0);
  }
  return { html: out, packed, leftOut, linkText: [html, ...texts].join("\n") };
}

/** A page whose tags load files beside it, packed (packPage), then locked as any page is. */
async function preparePacked(rel: string, text: string, io: PackIO): Promise<PreparedOut | { error: string }> {
  const ext = fileExtOf(rel);
  const p = await packPage(rel, text, io);
  if ("error" in p) return p;
  const name = sentName(rel, ext === "htm" ? "page.html" : "file.html").replace(/\.htm$/i, ".html");
  const out = new TextEncoder().encode(lockPage(name, p.html));
  if (out.length > PAGE_SENT_MAX_BYTES) return { error: `the page as sent is ${mbOf(out.length)}; a page may be ${mbOf(PAGE_SENT_MAX_BYTES)} at most` };
  return { kind: "page", rel, name, ext: "html", bytes: out, sha256: sha256HexBytes(out), text, link: hasOutsideLink(p.linkText), packed: p.packed, leftOut: p.leftOut };
}

/** What the Prop is told of the files its packed page leaves out (at most PACK_LEFT_OUT_NAMES, then a count), or "". */
export function leftOutWords(leftOut: string[] | undefined): string {
  if (!leftOut?.length) return "";
  const shown = leftOut.slice(0, PACK_LEFT_OUT_NAMES).join(", ");
  const more = leftOut.length > PACK_LEFT_OUT_NAMES ? ` and ${leftOut.length - PACK_LEFT_OUT_NAMES} more` : "";
  return ` Not in the packed page: ${shown}${more}. A sent page reaches only what its tags name.`;
}

/* ---- Part C: a folder as a zip ------------------------------------------------------------------------------------
 *
 * Documents, pictures and sound only: nothing in it runs. Walked through the reader's listing (no link is followed: one
 * listed as a file is refused by the read, which takes plain files only), every file judged by its name AND its bytes, one
 * bad file refusing the whole request. The zip is PROMPIT's own: the runtime's deflate-raw and a CRC-32, no library. */

export const FOLDER_MAX_FILES = 200;
export const FOLDER_MAX_DEPTH = 8;
/** The most a folder's files may add up to before zipping: the largest connector's cap (each connector's own is asked of
 *  the zip). */
export const FOLDER_READ_MAX_BYTES = 50 * 1024 * 1024;
/** One file of a folder: its path inside the folder, size, SHA-256, kind, and (a text file) its text for the window. */
/** `url` (review C-1): a picture's own data: URL, from the bytes read, for the approve window to show it. */
export interface FolderEntry { path: string; bytes: number; sha256: string; kind: "text" | "picture" | "sound" | "video"; text?: string; url?: string }

/** Why a name in a folder cannot go into a zip that any computer unpacks, or null. The zip is opened somewhere else, on
 *  any system, so the Windows rules hold on every system here: a backslash or a colon would be a folder or a drive
 *  there (a name such as "..\x" unpacks outside the folder in some unpackers), and a trailing dot, a trailing space or
 *  a device name (CON, NUL) cannot be made. */
export function zipNameFault(name: string): string | null {
  // deno-lint-ignore no-control-regex
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name)) return 'a name with \\ / : * ? " < > | or a control character does not go in a zip';
  if (/[. ]$/.test(name)) return "a name that ends in a dot or a space does not go in a zip";
  if (WIN_RESERVED_RE.test(name)) return "a Windows device name (CON, NUL, COM1 …) does not go in a zip";
  return null;
}

/** What one file of a folder is, by its name and its bytes, or why it cannot go. */
function folderFileFault(path: string, bytes: Uint8Array): { kind: FolderEntry["kind"]; text?: string } | { error: string } {
  const ext = extOfName(path);
  if (["txt", "md", "csv", "json"].includes(ext)) {
    const t = textOf(bytes);
    return "error" in t ? { error: `${path}: ${t.error}` } : { kind: "text", text: t.text };
  }
  if (["html", "htm", "js", "mjs", "css"].includes(ext)) return { error: `${path}: a page goes out as a file, not in a folder` };
  if (PICTURE_EXTS.includes(ext)) return mediaFault(path, ext, bytes, "picture") ? { error: `${path} is not the picture its name says` } : { kind: "picture" };
  if (["mp3", "ogg", "wav", "webm"].includes(ext)) { const f = mediaFault(path, ext, bytes, "sound-or-video"); return f ? { error: f } : { kind: ext === "webm" ? "video" : "sound" }; }
  return { error: `${path} is a .${ext || "?"} file; a folder goes with documents (.txt, .md, .csv, .json), pictures and sound only` };
}

/** The folder `folder`: walked with io.list, each file read with io.read and judged, then zipped. */
export async function readOutFolderWith(folder: string, io: PackIO): Promise<PreparedOut | { error: string }> {
  if (!io.list) return { error: "folders cannot be listed here" };
  const files: { path: string; bytes: Uint8Array; kind: FolderEntry["kind"]; text?: string }[] = [];
  let total = 0;
  const walk = async (dir: string, depth: number): Promise<string | null> => {
    const rows = await io.list!(dir ? `${folder}/${dir}` : folder);
    if ("error" in rows) return `${dir || folder}: ${rows.error}`;
    for (const r of rows) {
      const path = dir ? `${dir}/${r.n}` : r.n;
      if (r.n.startsWith(".")) return `${path}: a name that starts with "." does not go`;
      const bad = zipNameFault(r.n);
      if (bad) return `${path}: ${bad}`;
      if (r.d) {
        if (depth + 1 >= FOLDER_MAX_DEPTH) return `${path} is more than ${FOLDER_MAX_DEPTH} levels deep`;
        const why = await walk(path, depth + 1);
        if (why) return why;
        continue;
      }
      if (files.length >= FOLDER_MAX_FILES) return `it holds more than ${FOLDER_MAX_FILES} files`;
      const got = await io.read(`${folder}/${path}`);
      if ("error" in got) return `${path}: ${got.error}`;
      total += got.bytes.length;
      if (total > FOLDER_READ_MAX_BYTES) return `its files come to more than ${mbOf(FOLDER_READ_MAX_BYTES)}`;
      const k = folderFileFault(path, got.bytes);
      if ("error" in k) return k.error;
      files.push({ path, bytes: got.bytes, ...k });
    }
    return null;
  };
  const why = await walk("", 0);
  if (why) return { error: why };
  if (!files.length) return { error: "it holds no file" };
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  // The courier names it the same way (courier/images.ts docRefOf, then sentName): the folder's base name and ".zip".
  const name = sentName(`${folder}.zip`, "folder.zip");
  const base = name.slice(0, -4) || "folder";
  const entries: FolderEntry[] = files.map((f) => ({ path: f.path, bytes: f.bytes.length, sha256: sha256HexBytes(f.bytes), kind: f.kind, ...(f.text !== undefined ? { text: f.text } : {}),
    ...(f.kind === "picture" ? { url: `data:${PACK_MIME[(f.path.split(".").pop() ?? "").toLowerCase()]};base64,${b64(f.bytes)}` } : {}) }));
  const zip = await zipFiles(base, files);
  const texts = files.filter((f) => f.text !== undefined).map((f) => f.text!);
  return {
    kind: "folder", rel: folder, name, ext: "zip", bytes: zip, sha256: sha256HexBytes(zip), text: "",
    link: texts.some((t) => hasOutsideLink(t)), entries, manifest: folderManifest(entries),
  };
}

/** The hash an approval of a folder names: each file's path, size and SHA-256, one line each, sorted by path. */
export function folderManifest(entries: { path: string; bytes: number; sha256: string }[]): string {
  const lines = [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map((e) => `${e.path}\t${e.bytes}\t${e.sha256}\n`).join("");
  return sha256HexBytes(new TextEncoder().encode(lines));
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
/** The CRC-32 a zip names each file by. */
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
async function deflateRaw(b: Uint8Array): Promise<Uint8Array> {
  const out = await new Response(new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer();
  return new Uint8Array(out);
}
/** A zip of `files` under one top folder `top` (none when it is ""): sorted, UTF-8 names (flag bit 11), deflate unless it is not smaller, a
 *  fixed date (1 January 1980), no extra fields, no zip64. */
export async function zipFiles(top: string, files: { path: string; bytes: Uint8Array }[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let at = 0;
  const DATE = 0x0021, TIME = 0;
  for (const f of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const name = enc.encode(top ? `${top}/${f.path}` : f.path);
    const crc = crc32(f.bytes);
    const packed = await deflateRaw(f.bytes);
    const stored = packed.length >= f.bytes.length;
    const body = stored ? f.bytes : packed;
    const method = stored ? 0 : 8;
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, method, true);
    lh.setUint16(10, TIME, true); lh.setUint16(12, DATE, true); lh.setUint32(14, crc, true); lh.setUint32(18, body.length, true);
    lh.setUint32(22, f.bytes.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, method, true);
    ch.setUint16(12, TIME, true); ch.setUint16(14, DATE, true); ch.setUint32(16, crc, true); ch.setUint32(20, body.length, true); ch.setUint32(24, f.bytes.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, at, true);
    parts.push(new Uint8Array(lh.buffer), name, body);
    central.push(new Uint8Array(ch.buffer), name);
    at += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, at, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of all) { out.set(c, o); o += c.length; }
  return out;
}

/* ---- frozen for the courier ----------------------------------------------------------------------------------------- */

/** Freeze what goes: <courier>/outbox-files/<sha256>.<ext>, written once (the name IS the content). */
export function freezeFile(courierDir: string, f: { bytes: Uint8Array; sha256: string; ext: SentExt }): { ok: true } | { ok: false; error: string } {
  if (!IMAGE_SHA_RE.test(f.sha256) || sha256HexBytes(f.bytes) !== f.sha256) return { ok: false, error: "the file has no hash to be kept under" };
  // Speech-wav-strict: the very bytes kept for the courier are held to the plain layout again, whichever door read them.
  if (f.ext === "wav" && !plainWav(f.bytes, f.bytes.length)) return { ok: false, error: PLAIN_WAV_WORDS };
  // The media plan's Wave 2: a courier from before PDFs would refuse the request at its send; said here, before anything
  // is kept or approved.
  if (f.ext === "pdf" && !courierKnowsPdf(courierDir)) return { ok: false, error: PDF_OLD_COURIER };
  // The media plan's Wave 3 (3A): and one from before Excel files.
  if (f.ext === "xlsx" && !courierKnowsXlsx(courierDir)) return { ok: false, error: XLSX_OLD_COURIER };
  const dir = joinPath(courierDir, OUTBOX_FILES_DIR);
  const dst = joinPath(dir, `${f.sha256}.${f.ext}`);
  try {
    Deno.mkdirSync(dir, { recursive: true });
    try {
      const st = Deno.lstatSync(dst);
      if (st.isFile && !st.isSymlink && st.size === f.bytes.length) return { ok: true };
      Deno.removeSync(dst);   // not the file its name says: replaced
    } catch { /* not there yet */ }
    const tmp = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try { Deno.writeFileSync(tmp, f.bytes); Deno.renameSync(tmp, dst); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return { ok: true };
  } catch (e) { return { ok: false, error: `the file could not be kept for the courier (${(e as Error).name})` }; }
}

/** Whether the courier installed in `courierDir` knows a file, a folder, a speech file and a Word or PowerPoint file: its
 *  images.ts has the check (officePartsOk, the fixed part list; a courier from before it knows no "as" and would refuse
 *  the file, or with speech-wav-strict's plainWavOk missing too, send a .wav on its first 12 bytes; one from before
 *  folders would send a folder's words without its zip). One installed
 *  before reads an approved request, knows nothing of its file, and would send the WORDS without it; so PROMPIT asks
 *  first. The file is the courier's CODE, never its settings or its secrets. */
export function courierKnowsFiles(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes("export function officePartsOk(");
  } catch { return false; }
}

/** Whether the courier installed in `courierDir` sends a PDF (the media plan's Wave 2): its images.ts has PDF_MIME (and with
 *  it its own copy of the PDF check, which it runs on the frozen bytes before it sends them). The file is the courier's
 *  CODE, never its settings or its secrets. */
export function courierKnowsPdf(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes('export const PDF_MIME = "application/pdf";');
  } catch { return false; }
}
export const PDF_OLD_COURIER = "the courier's code is older than this PROMPIT's and cannot send a PDF: press update code under DEPLOY, Courier, then approve";

/** Whether the courier installed in `courierDir` sends an Excel file (the media plan's Wave 3, 3A): its images.ts has
 *  XLSX_MIME (and with it the Excel part list its officePartsOk checks). The file is the courier's CODE, never its settings
 *  or its secrets. */
export function courierKnowsXlsx(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes('export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";');
  } catch { return false; }
}
export const XLSX_OLD_COURIER = "the courier's code is older than this PROMPIT's and cannot send an Excel file: press update code under DEPLOY, Courier, then approve";

/** The words for a courier too old to know a request's file. */
export const FILE_OLD_COURIER = "the courier's code is older than this PROMPIT's and would send this request's words without its file or folder: the operator presses update code first (DEPLOY, Courier)";

/** Review (A-F2): why the text of a request may not be put into outbox/ now, or null. It names a file, and the courier
 *  installed in `courierDir` knows nothing of one, so its rule could send the words alone. With no courier installed nothing
 *  is sent, and it may wait. "Names a file" is asked as the courier reads a request (a leading byte-order mark dropped,
 *  then JSON.parse), whatever PROMPIT's own parse makes of the rest: an old courier sends the words of a request that parse
 *  refuses all the same. As prompit_gif.ts gifWriteRefusal asks it for a GIF. */
export function fileWriteRefusal(content: string | undefined, courierDir: string): string | null {
  if (!content) return null;
  let o: unknown;
  try { o = JSON.parse(content.replace(/^\uFEFF/, "")); } catch { return null; }
  if (!o || typeof o !== "object") return null;
  // Part C: or a folder, which a courier that knows files but not folders would leave out just the same.
  const named = (v: unknown) => v !== undefined && v !== null && v !== "";
  if (!named((o as Record<string, unknown>).file) && !named((o as Record<string, unknown>).folder)) return null;
  if (!courierDir || !isDir(courierDir) || courierKnowsFiles(courierDir)) return null;
  return FILE_OLD_COURIER;
}

/** Everything an approval does to keep a file for the courier: the courier is there, its code knows a file, and the
 *  approved bytes are frozen. Why not, in words for the operator, otherwise; then nothing is approved. */
export function keepFileForCourier(courierDir: string, f: { bytes: Uint8Array; sha256: string; ext: SentExt }, sweep?: () => void): { ok: true } | { ok: false; error: string } {
  if (!courierDir || !isDir(courierDir)) return { ok: false, error: "the courier is not installed, so there is nowhere to keep the file for it (DEPLOY, Courier)" };
  if (!courierKnowsFiles(courierDir)) return { ok: false, error: "the courier's code is older than this PROMPIT's and would send this without its file. Press update code first (DEPLOY, Courier), then approve" };
  try { sweep?.(); } catch { /* a sweep that fails keeps files, never loses one */ }
  return freezeFile(courierDir, f);
}

/* ---- by the operator's rule ------------------------------------------------------------------------------------------
 *
 *     <courier>/outbox-files/by-rule/<ticket name>.json
 *     { v, project, name, request_sha256, file_sha256, file_ext, file_bytes, at }
 *
 * The ticket's name is a hash of the project's name, the request's file name and the SHA-256 of the request's own bytes,
 * as an image ticket's is (prompit_images.ts ruleTicketName); the courier works it out from what IT holds, so a ticket fits
 * one request in one project, and a request edited after it has none. */

/** The file name of the ticket for one request (courier/images.ts fileTicketName; held equal by a test). */
export function fileTicketName(project: string, name: string, requestSha: string): string {
  return sha256HexBytes(new TextEncoder().encode(`file\n${project.slice(0, RULE_PROJECT_MAX)}\n${name}\n${requestSha}`)) + ".json";
}

/** Let the request `name` of `project`, whose bytes are `request`, go out with `f` by the operator's rule: freeze the
 *  file's bytes where the courier sends them from, then write the ticket. The file first, so a ticket never names bytes
 *  that are not there. */
export function writeFileTicket(courierDir: string, t: { project: string; name: string; request: Uint8Array; f: { bytes: Uint8Array; sha256: string; ext: SentExt } }, now = Date.now()): { ok: true } | { ok: false; error: string } {
  const kept = freezeFile(courierDir, t.f);
  if (!kept.ok) return kept;
  const requestSha = sha256HexBytes(t.request);
  const dir = joinPath(joinPath(courierDir, OUTBOX_FILES_DIR), FILE_TICKETS_DIR);
  const dst = joinPath(dir, fileTicketName(t.project, t.name, requestSha));
  const body = JSON.stringify({
    v: 1, project: t.project.slice(0, RULE_PROJECT_MAX), name: t.name, request_sha256: requestSha,
    file_sha256: t.f.sha256, file_ext: t.f.ext, file_bytes: t.f.bytes.length, at: new Date(now).toISOString(),
  }, null, 2) + "\n";
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const tmp = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try { Deno.writeTextFileSync(tmp, body); Deno.renameSync(tmp, dst); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return { ok: true };
  } catch (e) { return { ok: false, error: `the file's ticket could not be kept for the courier (${(e as Error).name})` }; }
}

/** Whether PROMPIT's ticket for exactly this request is in the courier's folder (what OUTBOX asks before it says a request
 *  with a file goes out by itself). */
export function hasFileTicket(courierDir: string, project: string, name: string, request: Uint8Array): boolean {
  try {
    const st = Deno.lstatSync(joinPath(joinPath(joinPath(courierDir, OUTBOX_FILES_DIR), FILE_TICKETS_DIR), fileTicketName(project, name, sha256HexBytes(request))));
    return st.isFile && !st.isSymlink;
  } catch { return false; }
}

/** The hashes of the files the approved requests (and the ones being sent) in these outbox folders name. */
export function frozenFilesStillNamed(outboxes: string[]): Set<string> {
  const named = new Set<string>();
  for (const outbox of outboxes) {
    const dir = joinPath(outbox, "approved");
    let entries: Deno.DirEntry[] = [];
    try { entries = [...Deno.readDirSync(dir)]; } catch { continue; }
    for (const e of entries) {
      if (!e.isFile || !/\.json(\.sending|\.claiming)?$/.test(e.name)) continue;
      try {
        const p = joinPath(dir, e.name);
        if (Deno.statSync(p).size > 200_000) continue;
        const o = JSON.parse(Deno.readTextFileSync(p));
        if (o && typeof o === "object" && typeof o.file_sha256 === "string" && IMAGE_SHA_RE.test(o.file_sha256)) named.add(o.file_sha256);
      } catch { /* not a request */ }
    }
  }
  return named;
}

/** Clear the frozen files nothing waits for any more, and the tickets that are done, as sweepCourierImages does for
 *  pictures: a ticket is live while `waiting(project, name)` finds its request, or while it is young; a frozen file is
 *  kept while an approved request or a live ticket names it, or while it is young. Returns how many files went. */
export function sweepCourierFiles(courierDir: string, outboxes: string[], waiting: (project: string, name: string) => boolean, now = Date.now()): number {
  const named = frozenFilesStillNamed(outboxes);
  const base = joinPath(courierDir, OUTBOX_FILES_DIR);
  const tdir = joinPath(base, FILE_TICKETS_DIR);
  let tickets: Deno.DirEntry[] = [];
  try { tickets = [...Deno.readDirSync(tdir)]; } catch { /* none */ }
  for (const e of tickets) {
    if (!e.isFile) continue;
    const p = joinPath(tdir, e.name);
    try {
      const st = Deno.statSync(p);
      const young = now - (st.mtime?.getTime() ?? now) < FROZEN_KEEP_MS;
      let live = false;
      if (/^[0-9a-f]{64}\.json$/.test(e.name) && st.size <= 4000) {
        let o: Record<string, unknown> | null = null;
        try { const x = JSON.parse(Deno.readTextFileSync(p)); if (x && typeof x === "object" && !Array.isArray(x)) o = x; } catch { /* not a ticket */ }
        if (o && typeof o.file_sha256 === "string" && IMAGE_SHA_RE.test(o.file_sha256)) {
          live = young || waiting(String(o.project ?? ""), String(o.name ?? ""));
          if (live) named.add(o.file_sha256);
        }
      }
      if (!live && !young) Deno.removeSync(p);
    } catch { /* next time */ }
  }
  let n = 0;
  let entries: Deno.DirEntry[] = [];
  try { entries = [...Deno.readDirSync(base)]; } catch { return 0; }
  for (const e of entries) {
    if (!e.isFile) continue;
    const m = /^([0-9a-f]{64})\.([a-z]{2,4})$/.exec(e.name);
    const p = joinPath(base, e.name);
    try {
      const age = now - (Deno.statSync(p).mtime?.getTime() ?? now);
      if (age < FROZEN_KEEP_MS || (m && named.has(m[1]))) continue;
      Deno.removeSync(p);
      n++;
    } catch { /* next time */ }
  }
  return n;
}

/** The request file names a ticket may stand for, as the outbox and every courier accept one (prompit_outbox.ts
 *  OUTBOX_NAME_RE; the same as prompit_images.ts TICKET_REQUEST_NAME_RE). */
const TICKET_REQUEST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/;

/** sweepCourierFiles over PROMPIT's own registry, name to folder, as sweepCourierImages sweeps the pictures: a ticket's
 *  request is looked for in the outbox of the project it names, pending or being sent. */
export function sweepFilesFor(courierDir: string, projects: Record<string, string>, now = Date.now()): number {
  const outboxes = Object.values(projects).map((p) => joinPath(p, "outbox"));
  const waiting = (project: string, name: string): boolean => {
    if (!TICKET_REQUEST_NAME_RE.test(name)) return false;
    const hit = Object.entries(projects).find(([n]) => n.slice(0, RULE_PROJECT_MAX) === project);
    if (!hit) return false;
    const outbox = joinPath(hit[1], "outbox");
    for (const p of [joinPath(outbox, name), joinPath(joinPath(outbox, "approved"), `${name}.sending`)]) {
      try { if (Deno.lstatSync(p).isFile) return true; } catch { /* not there */ }
    }
    return false;
  };
  return sweepCourierFiles(courierDir, outboxes, waiting, now);
}
