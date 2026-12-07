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
import { safeTarget } from "./prompit_paths.ts";
import { requestImagePath, IMAGE_SHA_RE, RULE_PROJECT_MAX, FROZEN_KEEP_MS, imageKind, isWebm } from "./prompit_images.ts";
import { audioHeadKind } from "./prompit_audio.ts";

/** The names a `file` may have: a text document, or a page. */
export const FILE_EXTS = ["txt", "md", "csv", "json", "html", "htm"] as const;
/** What a frozen file is kept and sent as (a `.htm` page goes as `.html`, the locked page PROMPIT wrote). */
export const SENT_EXTS = ["txt", "md", "csv", "json", "html"] as const;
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

/** The kind a file's name says, or null. */
export function fileExtOf(rel: string): typeof FILE_EXTS[number] | null {
  const m = /\.([A-Za-z]{2,4})$/.exec(rel);
  const ext = m ? m[1].toLowerCase() : "";
  return (FILE_EXTS as readonly string[]).includes(ext) ? ext as typeof FILE_EXTS[number] : null;
}

/** Ruling R2 (VOLKS, 7 December 2026): whether a file's name says it is a page (.html or .htm, packed or not). A page always
 *  waits for the operator's approval: Chrome and Edge ignore the policy's `webrtc 'block'`, so a script in a locked page
 *  can still reach a server once it is opened. */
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
  /** A text file as it is, or a page in the locked frame. */
  kind: "text" | "page";
  /** The path the request names. */
  rel: string;
  /** The name it is sent under. */
  name: string;
  ext: SentExt;
  /** Exactly what is frozen and sent. */
  bytes: Uint8Array;
  /** The SHA-256 of `bytes`: the hash an approval names. */
  sha256: string;
  /** The text as read (for a page, the Prop's page): what the approve window shows. */
  text: string;
  /** Whether any text that is sent holds an outside address (NOTIFY_LINK_RE): then it never goes by a rule. For a packed
   *  page, its scripts' and style sheets' text is read too. */
  link: boolean;
  /** Part B: the files packed into a page (absent when none), and the files in its folder its tags do not name. */
  packed?: PackedFile[];
  leftOut?: string[];
}

/** The test for an outside address in a text that is sent: prompit_outbox.ts NOTIFY_LINK_RE (a test holds the two equal;
 *  it is not imported, so the layering stays one way). */
const LINK_RE = /https?:\/\/|www\./i;

/** Make what goes from a file's bytes, read through the reader: its kind by its name, then real text, then a page's lock. */
export function prepareFile(rel: string, bytes: Uint8Array): PreparedOut | { error: string } {
  const ext = fileExtOf(rel);
  if (!ext) return { error: "its name does not end in .txt, .md, .csv, .json, .html or .htm" };
  if (bytes.length === 0) return { error: "it is empty" };
  if (bytes.length > FILE_READ_MAX_BYTES) return { error: `it is ${mbOf(bytes.length)}; a file may be ${mbOf(FILE_READ_MAX_BYTES)} at most` };
  const t = textOf(bytes);
  if ("error" in t) return t;
  const name = sentName(rel, ext === "htm" ? "page.html" : `file.${ext}`);
  if (ext !== "html" && ext !== "htm") {
    return { kind: "text", rel, name, ext, bytes, sha256: sha256HexBytes(bytes), text: t.text, link: LINK_RE.test(t.text) };
  }
  const loads = relativeLoads(t.text);
  if (loads.length) return { error: `this page loads ${loads[0]} from its folder, which would not go with it: put it inside the page` };
  const out = new TextEncoder().encode(lockPage(name, t.text));
  if (out.length > PAGE_SENT_MAX_BYTES) return { error: `the page as sent is ${mbOf(out.length)}; a page may be ${mbOf(PAGE_SENT_MAX_BYTES)} at most` };
  return { kind: "page", rel, name: ext === "htm" ? name.replace(/\.htm$/i, ".html") : name, ext: "html", bytes: out, sha256: sha256HexBytes(out), text: t.text, link: LINK_RE.test(t.text) };
}

/** The file a request names, read with `read` (the reader) and never in this process: inside the project (safeTarget), a
 *  plain file and no link, not empty and within the cap (asked of the file, then of the bytes that came back), then
 *  prepareFile. The caller has judged the project's read rules, and `read` answers in these words when it cannot. */
export async function readOutFileWith(root: string, rel: string, read: (abs: string) => Promise<{ bytes: Uint8Array } | { error: string }>, pack?: PackIO): Promise<PreparedOut | { error: string }> {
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
  return { kind: "page", rel, name, ext: "html", bytes: out, sha256: sha256HexBytes(out), text, link: LINK_RE.test(p.linkText), packed: p.packed, leftOut: p.leftOut };
}

/** What the Prop is told of the files its packed page leaves out (at most PACK_LEFT_OUT_NAMES, then a count), or "". */
export function leftOutWords(leftOut: string[] | undefined): string {
  if (!leftOut?.length) return "";
  const shown = leftOut.slice(0, PACK_LEFT_OUT_NAMES).join(", ");
  const more = leftOut.length > PACK_LEFT_OUT_NAMES ? ` and ${leftOut.length - PACK_LEFT_OUT_NAMES} more` : "";
  return ` Not in the packed page: ${shown}${more}. A sent page reaches only what its tags name.`;
}

/* ---- frozen for the courier ----------------------------------------------------------------------------------------- */

/** Freeze what goes: <courier>/outbox-files/<sha256>.<ext>, written once (the name IS the content). */
export function freezeFile(courierDir: string, f: { bytes: Uint8Array; sha256: string; ext: SentExt }): { ok: true } | { ok: false; error: string } {
  if (!IMAGE_SHA_RE.test(f.sha256) || sha256HexBytes(f.bytes) !== f.sha256) return { ok: false, error: "the file has no hash to be kept under" };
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

/** Whether the courier installed in `courierDir` knows a file: its images.ts has the check. One installed before reads an
 *  approved request, knows nothing of its file, and would send the WORDS without it; so PROMPIT asks first. The file is
 *  the courier's CODE, never its settings or its secrets. */
export function courierKnowsFiles(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes("export async function approvedFile(");
  } catch { return false; }
}

/** The words for a courier too old to know a request's file. */
export const FILE_OLD_COURIER = "the courier's code is older than this PROMPIT's and would send this request's words without its file: the operator presses update code first (DEPLOY, Courier)";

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
  const f = (o as Record<string, unknown>).file;
  if (f === undefined || f === null || f === "") return null;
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
