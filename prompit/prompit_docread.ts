// prompit_docread.ts
// The document reader's child (the media plan's Wave 3, 3A, `doc-read:`): the words of one .docx, .pptx, .xlsx or .epub
// that PROMPIT staged in a job's folder, as text. Nothing else.
//
// It is never imported by the server; prompit_inspect.ts starts it as its own process, as it starts the data and archive
// children: `deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --allow-read=<the job's folder>
// prompit_docread.ts <the copy> <ask.json>`. No write, net, run, env, ffi or sys access, and it imports nothing.
//
// Every file is read as hostile input:
//   - It is a zip read from its own directory, refused if it is zip64, split over disks, encrypted, packed other than stored
//     or deflate, holds more than DOC_PARTS_MAX parts or two parts with one name, or lies outside itself; it is refused
//     when it holds macros (a vbaProject part, or a macro-enabled content type).
//   - Packed bytes are fed to the unpacker a slice at a time and refused at the first slice past the size the part states,
//     within the caps on one part and on all parts together (partBytes, the courier's own; pinned identical by a test).
//   - A part that is not UTF-8, or declares entities of its own (a DOCTYPE with a subset, an ENTITY), is refused; only the
//     five XML entities, numeric ones and a few named HTML ones in an e-book are expanded. No relationship that points
//     outside (TargetMode="External") is ever followed, and a part's name is only ever a key into the file's own directory.
//   - Only text is taken: a Word body's and a slide's text runs (the courier's textOf), a workbook's cell values (never its
//     formulas, which are not run either: the value the file saved is shown), an e-book's chapters in its reading order
//     (scripts and styles left out).
//
// It says what it found as one JSON line on stdout: {"ok":true,"op":"read","kind":...,"total":N,"from":F,"to":T,
// "parts":P,"text":"..."} or {"ok":false,"error":"..."}.

/** The largest file read, one part unpacked, all parts unpacked together, and parts in its directory. */
export const DOC_MAX_BYTES = 32 * 1024 * 1024;
export const OFFICE_PART_MAX_BYTES = 16 * 1024 * 1024;
export const DOC_READ_MAX_BYTES = 64 * 1024 * 1024;
export const DOC_PARTS_MAX = 5000;
/** The largest slice of packed bytes handed to the unpacker at once (the courier's). */
export const OFFICE_SLICE_BYTES = 4096;
/** Slides, sheets and chapters read at most; a sheet's columns and shared strings at most. */
export const DOC_SLIDES_MAX = 500;
export const DOC_SHEETS_MAX = 100;
export const DOC_CHAPTERS_MAX = 1000;
export const DOC_COLUMNS_MAX = 200;
export const DOC_STRINGS_MAX = 1_000_000;
/** The most text taken from a file, in characters; and the most one answer hands back. */
export const DOC_TEXT_MAX_CHARS = 4_000_000;
export const DOC_ANSWER_MAX_CHARS = 24_000;

/** The kinds read. */
export type DocKind = "docx" | "pptx" | "xlsx" | "epub";

// >>> COPIED from courier/office.ts (a test holds each block byte-identical to the courier's)
class Refused extends Error {}
const no = (why: string): never => { throw new Refused(why); };

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

type Entry = { method: number; flags: number; crc: number; comp: number; size: number; off: number };
// <<< COPIED

// >>> COPIED from courier/office.ts
/** One part's bytes. Never more than `cap` or the file's budget unpacked, whatever its entry says; the size and checksum
 *  it states must both be true. `onSlice` sees the length of each slice handed to the unpacker (a test counts them). */
async function partBytes(b: Uint8Array, en: Entry, dataEnd: number, budget: { left: number }, onSlice?: (len: number) => void): Promise<Uint8Array> {
  if (en.size > OFFICE_PART_MAX_BYTES || en.size > budget.left) no("a part is larger than the cap");
  if (en.off + 30 > dataEnd || u32(b, en.off) !== 0x04034b50) no("a part lies outside the file, or its header is damaged");
  if (u16(b, en.off + 6) & 1) no("it is encrypted");
  const start = en.off + 30 + u16(b, en.off + 26) + u16(b, en.off + 28);
  if (start + en.comp > dataEnd) no("a part lies outside the file");
  const raw = b.subarray(start, start + en.comp);
  let data: Uint8Array;
  if (en.method === 0) {
    if (en.comp !== en.size) no("a part states two sizes");
    data = raw;
  } else {
    let at = 0;
    const src = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(c) {
        if (at >= raw.length) { c.close(); return; }
        const s = raw.subarray(at, Math.min(at + OFFICE_SLICE_BYTES, raw.length)) as Uint8Array<ArrayBuffer>;
        at += s.length;
        onSlice?.(s.length);
        c.enqueue(s);
      },
    }, { highWaterMark: 0 });
    const rd = src.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    const chunks: Uint8Array[] = [];
    let got = 0;
    try {
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        got += value.length;
        // Its stated size was held to the caps above, so past it is past them too.
        if (got > en.size) no("a part is larger than it states");
        chunks.push(value);
      }
    } catch (err) {
      await rd.cancel().catch(() => {});
      if (err instanceof Refused) throw err;
      no("a part could not be unpacked");
    }
    if (got !== en.size) no("a part is smaller than it states");
    data = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { data.set(c, o); o += c.length; }
  }
  if (crc32(data) !== en.crc) no("a part does not match its checksum");
  budget.left -= data.length;
  return data;
}

// <<< COPIED

// >>> COPIED from courier/office.ts
/* ---- XML: a small reader that knows tags, attributes, namespaces, text, comments and CDATA, and nothing else ---------- */

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/** The five XML entities and numeric ones; any other `&name;` stays as it is written. A number XML 1.0 forbids is dropped. */
function unescapeXml(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{1,8});/g, (m, k: string) => {
    if (k[0] !== "#") return XML_ENTITIES[k] ?? m;
    const c = k[1] === "x" ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    const ok = c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff);
    return ok ? String.fromCodePoint(c) : "";
  });
}

/** A part's text, if it is UTF-8 and declares nothing of its own. */
function xmlOf(bytes: Uint8Array): string {
  let s: string;
  try { s = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return no("a part is not UTF-8"); }
  if (/<!DOCTYPE|<!ENTITY/i.test(s)) no("a part declares entities of its own");
  return s;
}

type Tag = { ns: string; local: string; attrs: { ns: string; local: string; value: string }[]; close: boolean; self: boolean };
const TAG_RE = /<(\/?)([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR_RE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Walk a part: `onTag` for each element with its namespace resolved (the declarations in force where it stands), `onText`
 *  for character data and CDATA. Anything that is not well enough formed to read is refused. */
function walkXml(xml: string, onTag: (t: Tag) => void, onText: (s: string) => void): void {
  const scopes: Map<string, string>[] = [new Map([["xml", "http://www.w3.org/XML/1998/namespace"]])];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) { onText(unescapeXml(xml.slice(i))); break; }
    if (lt > i) onText(unescapeXml(xml.slice(i, lt)));
    if (xml.startsWith("<!--", lt)) { const j = xml.indexOf("-->", lt + 4); if (j < 0) no("a part is damaged"); i = j + 3; continue; }
    if (xml.startsWith("<![CDATA[", lt)) { const j = xml.indexOf("]]>", lt + 9); if (j < 0) no("a part is damaged"); onText(xml.slice(lt + 9, j)); i = j + 3; continue; }
    if (xml.startsWith("<?", lt)) { const j = xml.indexOf("?>", lt + 2); if (j < 0) no("a part is damaged"); i = j + 2; continue; }
    if (xml.startsWith("<!", lt)) no("a part is damaged");
    TAG_RE.lastIndex = lt;
    const m = TAG_RE.exec(xml);
    if (!m) no("a part is damaged");
    i = TAG_RE.lastIndex;
    const close = m![1] === "/", self = m![4] === "/";
    const raw: [string, string][] = [];
    for (const a of m![3].matchAll(ATTR_RE)) raw.push([a[1], unescapeXml(a[2] ?? a[3] ?? "")]);
    const parent = scopes[scopes.length - 1];
    let scope = parent;
    if (!close) {
      for (const [k, v] of raw) {
        if (k === "xmlns" || k.startsWith("xmlns:")) { if (scope === parent) scope = new Map(parent); scope.set(k === "xmlns" ? "" : k.slice(6), v); }
      }
    }
    const use = close ? parent : scope;
    const split = (q: string, dflt: boolean) => { const c = q.indexOf(":"); return c < 0 ? { ns: dflt ? use.get("") ?? "" : "", local: q } : { ns: use.get(q.slice(0, c)) ?? "?", local: q.slice(c + 1) }; };
    const name = split(m![2], true);
    const attrs = close ? [] : raw.filter(([k]) => k !== "xmlns" && !k.startsWith("xmlns:")).map(([k, v]) => ({ ...split(k, false), value: v }));
    onTag({ ns: name.ns, local: name.local, attrs, close, self });
    if (close) { if (scopes.length > 1) scopes.pop(); }
    else if (!self) {
      if (scopes.length >= 256) no("a part is nested too deeply");
      scopes.push(scope);
    }
  }
}

const NS = {
  w: ["http://schemas.openxmlformats.org/wordprocessingml/2006/main", "http://purl.oclc.org/ooxml/wordprocessingml/main"],
  a: ["http://schemas.openxmlformats.org/drawingml/2006/main", "http://purl.oclc.org/ooxml/drawingml/main"],
  p: ["http://schemas.openxmlformats.org/presentationml/2006/main", "http://purl.oclc.org/ooxml/presentationml/main"],
  r: ["http://schemas.openxmlformats.org/officeDocument/2006/relationships", "http://purl.oclc.org/ooxml/officeDocument/relationships"],
  rels: ["http://schemas.openxmlformats.org/package/2006/relationships"],
  mc: ["http://schemas.openxmlformats.org/markup-compatibility/2006"],
} as const;
const isNs = (t: { ns: string }, k: keyof typeof NS) => (NS[k] as readonly string[]).includes(t.ns);
const attrOf = (t: Tag, local: string, ns?: keyof typeof NS) => t.attrs.find((a) => a.local === local && (ns ? isNs(a, ns) : a.ns === ""))?.value;

/** A relationships part's inside targets, each as a part name resolved against `base` (the folder of the part it belongs
 *  to). An outside target (TargetMode="External") is never followed, so it names nothing here. */
function relsOf(xml: string, base: string): { type: string; id: string; target: string }[] {
  const out: { type: string; id: string; target: string }[] = [];
  walkXml(xml, (t) => {
    if (t.close || t.local !== "Relationship" || !isNs(t, "rels")) return;
    if ((attrOf(t, "TargetMode") ?? "").toLowerCase() === "external") return;
    let target = attrOf(t, "Target") ?? "";
    try { target = decodeURIComponent(target); } catch { /* as written */ }
    const flat: string[] = [];
    for (const seg of (target.startsWith("/") ? target.slice(1) : base + target).split("/")) {
      if (seg === "..") flat.pop(); else if (seg && seg !== ".") flat.push(seg);
    }
    out.push({ type: (attrOf(t, "Type") ?? "").split("/").pop() ?? "", id: attrOf(t, "Id") ?? "", target: flat.join("/") });
  }, () => {});
  return out;
}
const folderOf = (part: string) => part.slice(0, part.lastIndexOf("/") + 1);
const relsNameOf = (part: string) => folderOf(part) + "_rels/" + part.slice(part.lastIndexOf("/") + 1) + ".rels";

/** The words of one Word body or one slide: only what stands in text runs, a line per paragraph, a tab for a tab in a run,
 *  a line break for a break. Deleted text, field codes and what stands in a markup-compatibility fallback (a copy of what
 *  the choice before it already holds) are not read. A Word paragraph styled Heading 1 to 6 starts with that many `#`. */
function textOf(xml: string, kind: "w" | "a"): string {
  const lines: string[] = [];
  let cur = "", head = "", inT = 0, skip = 0, tabs = 0;
  walkXml(xml, (t) => {
    if (isNs(t, "mc") && t.local === "Fallback") { if (!t.self) skip += t.close ? -1 : 1; return; }
    if (kind === "w" && isNs(t, "w") && (t.local === "del" || t.local === "moveFrom")) { if (!t.self) skip += t.close ? -1 : 1; return; }
    if (!isNs(t, kind)) return;
    switch (t.local) {
      case "t": if (!t.self) inT += t.close ? -1 : 1; break;
      case "p":
        if (t.close || t.self) { if (!skip) lines.push(head + cur); cur = ""; head = ""; }
        else { if (cur && !skip) lines.push(head + cur); cur = ""; head = ""; }   // a paragraph inside one (a text box)
        break;
      case "tabs": if (kind === "w" && !t.self) tabs += t.close ? -1 : 1; break;
      case "tab": if (kind === "w" && !t.close && !tabs && !skip) cur += "\t"; break;
      case "br": case "cr": if (!t.close && !skip) cur += "\n"; break;
      case "pStyle":
        if (kind === "w" && !t.close) { const h = /^heading\s?([1-6])$/i.exec(attrOf(t, "val", "w") ?? ""); if (h) head = "#".repeat(Number(h[1])) + " "; }
        break;
    }
  }, (s) => { if (inT > 0 && !skip) cur += s; });
  if (cur) lines.push(head + cur);
  return lines.join("\n");
}
// <<< COPIED

/** The file's directory, by part name in lower case. Every entry is checked here, whether it is read or not. */
export function docDirectory(b: Uint8Array): { parts: Map<string, Entry>; dataEnd: number } {
  if (b.length > DOC_MAX_BYTES) no(`it is larger than ${DOC_MAX_BYTES / 1048576} MB`);
  if (b.length < 30 || u32(b, 0) !== 0x04034b50) no("it is not a zip, so it is not a document this reads");
  let e = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) if (u32(b, i) === 0x06054b50) { e = i; break; }
  if (e < 0) no("it is cut short or damaged (it has no end record)");
  if (e >= 20 && u32(b, e - 20) === 0x07064b50) no("it is a zip64 file, which is not read");
  const n = u16(b, e + 10), cdSize = u32(b, e + 12), cdOff = u32(b, e + 16);
  if (u16(b, e + 4) !== 0 || u16(b, e + 6) !== 0 || u16(b, e + 8) !== n) no("it is split over several disks");
  if (n === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) no("it is a zip64 file, which is not read");
  if (n > DOC_PARTS_MAX) no(`it holds ${n} parts, more than ${DOC_PARTS_MAX}`);
  if (cdOff + cdSize > e) no("its directory lies outside the file");
  const parts = new Map<string, Entry>();
  const end = cdOff + cdSize, names = new TextDecoder("utf-8");
  let p = cdOff;
  for (let i = 0; i < n; i++) {
    if (p + 46 > end || u32(b, p) !== 0x02014b50) no("its directory is damaged");
    const nl = u16(b, p + 28), xl = u16(b, p + 30), cl = u16(b, p + 32);
    if (p + 46 + nl + xl + cl > end) no("its directory is damaged");
    const en: Entry = { flags: u16(b, p + 8), method: u16(b, p + 10), crc: u32(b, p + 16), comp: u32(b, p + 20), size: u32(b, p + 24), off: u32(b, p + 42) };
    if (en.comp === 0xffffffff || en.size === 0xffffffff || en.off === 0xffffffff) no("it is a zip64 file, which is not read");
    if (en.flags & 1) no("it is encrypted");
    if (en.method !== 0 && en.method !== 8) no("it is packed in a way that is not read (only stored and deflate are)");
    const key = names.decode(b.subarray(p + 46, p + 46 + nl)).toLowerCase();
    if (parts.has(key)) no("it holds two parts with one name");
    if (/(^|\/)vbaproject\.bin$|(^|\/)vbadata\.xml$/.test(key)) no("it holds macros, which are never read");
    parts.set(key, en);
    p += 46 + nl + xl + cl;
  }
  return { parts, dataEnd: cdOff };
}

/** A few named HTML entities an e-book's pages use, as numbers (before the XML reader, which knows only XML's five). */
const HTML_ENTITIES: Record<string, number> = { nbsp: 160, mdash: 8212, ndash: 8211, hellip: 8230, lsquo: 8216, rsquo: 8217, ldquo: 8220, rdquo: 8221, copy: 169, reg: 174, trade: 8482, middot: 183, bull: 8226, laquo: 171, raquo: 187, eacute: 233, egrave: 232, agrave: 224, uuml: 252, ouml: 246, auml: 228, szlig: 223, times: 215, deg: 176 };

/** An e-book page's text, when it is UTF-8 and declares nothing of its own: a plain `<!DOCTYPE html …>` (with no subset) is
 *  taken out first, since XHTML pages carry one; a subset or an ENTITY is refused. */
function xhtmlOf(bytes: Uint8Array): string {
  let s: string;
  try { s = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return no("a page is not UTF-8"); }
  if (/<!ENTITY/i.test(s)) no("a page declares entities of its own");
  s = s.replace(/<!DOCTYPE[^>[]*>/i, "");
  if (/<!DOCTYPE/i.test(s)) no("a page declares entities of its own");
  return s.replace(/&([a-z]{2,8});/g, (m, k: string) => Object.hasOwn(HTML_ENTITIES, k) ? `&#${HTML_ENTITIES[k]};` : m);
}

const XHTML = "http://www.w3.org/1999/xhtml";
const BLOCKS = new Set(["p", "div", "li", "tr", "blockquote", "section", "article", "pre", "dt", "dd", "figcaption", "caption", "h1", "h2", "h3", "h4", "h5", "h6", "br", "hr", "table", "ul", "ol"]);
/** An e-book page's words: a line per block, a heading led by its `#`s, a cell by a tab; head, script and style left out. */
function pageText(xml: string): string {
  let out = "", skip = 0, line = "";
  const flush = () => { const t = line.replace(/[ \r\n]+/g, " ").replace(/ *\t */g, "\t").trim(); if (t) out += t + "\n"; line = ""; };
  walkXml(xml, (t) => {
    if (t.ns !== XHTML && t.ns !== "") return;
    const n = t.local.toLowerCase();
    if (n === "head" || n === "script" || n === "style" || n === "template") { if (!t.self) skip += t.close ? -1 : 1; return; }
    if (skip) return;
    if (BLOCKS.has(n)) { flush(); if (!t.close && /^h[1-6]$/.test(n)) line = "#".repeat(Number(n[1])) + " "; return; }
    if ((n === "td" || n === "th") && !t.close && line) line += "\t";
  }, (s) => { if (!skip) line += s; });
  flush();
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** A part named in the package, as a name resolved against `base` (the folder of the part that names it). */
function resolvePart(base: string, href: string): string {
  let target = href.split("#")[0];
  try { target = decodeURIComponent(target); } catch { /* as written */ }
  const flat: string[] = [];
  for (const seg of (target.startsWith("/") ? target.slice(1) : base + target).split("/")) {
    if (seg === "..") flat.pop(); else if (seg && seg !== ".") flat.push(seg);
  }
  return flat.join("/");
}

/** A column's letters (A, B, …, AA) as its number from 0, or -1. */
function columnOf(ref: string): number {
  const m = /^([A-Z]{1,3})\d*$/.exec(ref.toUpperCase());
  if (!m) return -1;
  let n = 0;
  for (const c of m[1]) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
}

/** A workbook's sheets, each a line naming it, then a line per row, its cells by a tab, in their columns. A cell's saved
 *  value is shown (a shared string, an inline string, a number, TRUE/FALSE, an error), never its formula. */
async function workbookText(read: (name: string) => Promise<string>, has: (name: string) => boolean): Promise<{ text: string; parts: number }> {
  const main = relsOf(await read("_rels/.rels"), "").find((r) => r.type === "officeDocument")?.target;
  if (!main) return no("it names no main part");
  const wb = await read(main);
  const relName = relsNameOf(main);
  const rels = has(relName) ? relsOf(await read(relName), folderOf(main)) : [];
  if (/macroEnabled/i.test(has("[content_types].xml") ? await read("[Content_Types].xml") : "")) no("it holds macros, which are never read");
  const sheets: { name: string; id: string }[] = [];
  walkXml(wb, (t) => { if (!t.close && t.local === "sheet") sheets.push({ name: attrOf(t, "name") ?? "", id: t.attrs.find((a) => a.local === "id" && a.ns !== "")?.value ?? "" }); }, () => {});
  if (sheets.length > DOC_SHEETS_MAX) no(`it has ${sheets.length} sheets, more than ${DOC_SHEETS_MAX}`);
  const strings: string[] = [];
  const sst = rels.find((r) => r.type === "sharedStrings")?.target;
  if (sst && has(sst)) {
    let cur: string | null = null, inT = 0, ph = 0;
    walkXml(await read(sst), (t) => {
      if (t.local === "rPh") { if (!t.self) ph += t.close ? -1 : 1; return; }
      if (t.local === "si") { if (t.close || t.self) { if (strings.length >= DOC_STRINGS_MAX) no(`it holds more than ${DOC_STRINGS_MAX} strings`); strings.push(cur ?? ""); cur = null; } else cur = ""; return; }
      if (t.local === "t" && !t.self) inT += t.close ? -1 : 1;
    }, (s) => { if (inT > 0 && !ph && cur !== null) cur += s; });
  }
  let text = "", total = 0;
  for (const sh of sheets) {
    const target = rels.find((r) => r.id === sh.id)?.target;
    if (!target || !has(target)) continue;
    text += `Sheet: ${sh.name}\n`;
    const rows = new Map<number, string[]>();
    let row = 0, col = -1, type = "", val: string | null = null, inV = 0, inIs = 0, inT = 0, isText = "", sheetChars = 0;
    walkXml(await read(target), (t) => {
      switch (t.local) {
        case "row": if (!t.close) row = Number(attrOf(t, "r") ?? row + 1) || row + 1; break;
        case "c":
          if (!t.close) { col = columnOf(attrOf(t, "r") ?? ""); type = attrOf(t, "t") ?? ""; val = null; isText = ""; }
          if (t.close || t.self) {
            if (total + sheetChars > DOC_TEXT_MAX_CHARS) break;
            const rawShown = type === "s" ? strings[Number(val)] ?? "" : type === "inlineStr" ? isText : type === "b" ? (val === "1" ? "TRUE" : "FALSE") : val ?? "";
            const shown = rawShown.length > 32_768 ? rawShown.slice(0, 32_768) : rawShown;
            if (shown !== "") {
              const cells = rows.get(row) ?? [];
              const at = col >= 0 ? col : cells.length;
              if (at < DOC_COLUMNS_MAX) {
                while (cells.length < at) cells.push("");
                const clean = shown.replace(/[\t\r\n]+/g, " ");
                cells[at] = clean;
                sheetChars += clean.length + 1;
              }
              rows.set(row, cells);
            }
          }
          break;
        case "v": if (!t.self) inV += t.close ? -1 : 1; if (!t.close && !t.self) val = ""; break;
        case "is": if (!t.self) inIs += t.close ? -1 : 1; break;
        case "t": if (inIs && !t.self) inT += t.close ? -1 : 1; break;
      }
    }, (s) => { if (inV > 0 && val !== null) val += s; else if (inIs > 0 && inT > 0) isText += s; });
    for (const r of [...rows.keys()].sort((a, b) => a - b)) {
      const line = rows.get(r)!.join("\t") + "\n";
      total += line.length;
      if (total > DOC_TEXT_MAX_CHARS) break;
      text += line;
    }
    text += "\n";
  }
  return { text, parts: sheets.length };
}

/** An e-book's chapters in its reading order (its OPF spine), each led by a line naming it. */
async function bookText(read: (name: string) => Promise<string>, readPage: (name: string) => Promise<string>, has: (name: string) => boolean): Promise<{ text: string; parts: number }> {
  let opf: string | null = null;
  walkXml(await read("META-INF/container.xml"), (t) => { if (!t.close && t.local === "rootfile" && opf === null) opf = attrOf(t, "full-path") ?? null; }, () => {});
  if (!opf) return no("it names no package file");
  const opfName = resolvePart("", opf);
  const items = new Map<string, { href: string; type: string }>();
  const spine: string[] = [];
  walkXml(await read(opfName), (t) => {
    if (t.close) return;
    if (t.local === "item") items.set(attrOf(t, "id") ?? "", { href: attrOf(t, "href") ?? "", type: attrOf(t, "media-type") ?? "" });
    if (t.local === "itemref" && (attrOf(t, "linear") ?? "yes") !== "no") spine.push(attrOf(t, "idref") ?? "");
  }, () => {});
  if (spine.length > DOC_CHAPTERS_MAX) no(`it has ${spine.length} chapters, more than ${DOC_CHAPTERS_MAX}`);
  let text = "", n = 0;
  for (const id of spine) {
    const it = items.get(id);
    if (!it || !/xhtml|html/i.test(it.type)) continue;
    const name = resolvePart(folderOf(opfName), it.href);
    if (!has(name)) continue;
    const words = pageText(await readPage(name));
    if (!words) continue;
    n++;
    text += `Chapter ${n} (${name.slice(name.lastIndexOf("/") + 1).slice(0, 80)})\n${words}\n\n`;
    if (text.length > DOC_TEXT_MAX_CHARS) break;
  }
  return { text, parts: n };
}

/** The words of one file of `kind`, or why not. Never throws. */
export async function docText(bytes: Uint8Array, kind: DocKind): Promise<{ text: string; parts: number } | { error: string }> {
  try {
    const { parts, dataEnd } = docDirectory(bytes);
    const budget = { left: DOC_READ_MAX_BYTES };
    const raw = async (name: string) => {
      const en = parts.get(name.toLowerCase());
      if (!en) return no("a part it names is not in it");
      return await partBytes(bytes, en, dataEnd, budget);
    };
    const read = async (name: string) => xmlOf(await raw(name));
    const has = (name: string) => parts.has(name.toLowerCase());
    let got: { text: string; parts: number };
    if (kind === "xlsx") got = await workbookText(read, has);
    else if (kind === "epub") got = await bookText(read, async (name) => xhtmlOf(await raw(name)), has);
    else {
      const ct = has("[content_types].xml") ? await read("[Content_Types].xml") : "";
      if (/macroEnabled/i.test(ct)) no("it holds macros, which are never read");
      const main = relsOf(await read("_rels/.rels"), "").find((r) => r.type === "officeDocument")?.target;
      if (!main) return no("it names no main part");
      if (kind === "docx") got = { text: textOf(await read(main), "w"), parts: 1 };
      else {
        const ids: string[] = [];
        walkXml(await read(main), (t) => {
          if (!t.close && t.local === "sldId" && isNs(t, "p")) ids.push(attrOf(t, "id", "r") ?? "");
        }, () => {});
        if (ids.length > DOC_SLIDES_MAX) no(`it has ${ids.length} slides, more than ${DOC_SLIDES_MAX}`);
        const rels = relsOf(await read(relsNameOf(main)), folderOf(main));
        const slides: string[] = [];
        for (let i = 0; i < ids.length; i++) {
          const r = rels.find((x) => x.id === ids[i] && x.type === "slide");
          if (r) slides.push(`Slide ${i + 1}\n` + textOf(await read(r.target), "a"));
        }
        got = { text: slides.join("\n\n"), parts: ids.length };
      }
    }
    // deno-lint-ignore no-control-regex
    const text = got.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").slice(0, DOC_TEXT_MAX_CHARS);
    if (!text.replace(/^(Slide \d+|Sheet: .*|Chapter \d+ \(.*\))$/gm, "").trim()) no("it holds no text");
    return { text, parts: got.parts };
  } catch (e) {
    return { error: e instanceof Refused ? e.message : "it could not be read" };
  }
}

/** The child's work: the copy and the ask (its kind and where the answer starts), one answer. */
export async function docMain(file: string, askFile: string): Promise<Record<string, unknown>> {
  let ask: { kind?: unknown; from?: unknown };
  try { ask = JSON.parse(Deno.readTextFileSync(askFile)); } catch { return { ok: false, error: "the ask could not be read" }; }
  const kind = ask?.kind;
  if (kind !== "docx" && kind !== "pptx" && kind !== "xlsx" && kind !== "epub") return { ok: false, error: "not a kind of document this reads" };
  const from = ask.from ?? 0;
  if (typeof from !== "number" || !Number.isSafeInteger(from) || from < 0 || from > DOC_TEXT_MAX_CHARS) return { ok: false, error: "from: is not a place in the text" };
  let bytes: Uint8Array;
  try {
    if (Deno.statSync(file).size > DOC_MAX_BYTES) return { ok: false, error: `it is larger than ${DOC_MAX_BYTES / 1048576} MB` };
    bytes = Deno.readFileSync(file);
  } catch (e) { return { ok: false, error: `the copy could not be read (${(e as Error).name})` }; }
  const r = await docText(bytes, kind);
  if ("error" in r) return { ok: false, error: r.error };
  if (from >= r.text.length && from > 0) return { ok: false, error: `the text is ${r.text.length} characters, so from: ${from} is past its end` };
  let to = Math.min(r.text.length, from + DOC_ANSWER_MAX_CHARS);
  // Never end inside a pair of surrogates.
  if (to < r.text.length && /[\uD800-\uDBFF]/.test(r.text[to - 1] ?? "")) to--;
  return { ok: true, op: "read", kind, total: r.text.length, from, to, parts: r.parts, text: r.text.slice(from, to) };
}

if (import.meta.main) {
  const [file, askFile] = Deno.args;
  let out: Record<string, unknown>;
  try { out = await docMain(file ?? "", askFile ?? ""); } catch (e) { out = { ok: false, error: `the document could not be read (${(e as Error).name})` }; }
  console.log(JSON.stringify(out));
}
