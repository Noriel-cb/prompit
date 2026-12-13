// courier/office.ts
// Word and PowerPoint files in: the words of a .docx or .pptx that came with a message from someone who may already give
// that Prop instructions, as text. The Prop never gets the file: images.ts takeFiles writes these words as a text file
// beside the message, the way any text file in is written.
//
// Bytes in, text or a reason out. No I/O of its own, no library, and nothing in the file is ever run, followed or written:
// - the file is a zip read from its own directory, refused if it is zip64, split over disks, encrypted, packed other than
//   stored or deflate, holds more than OFFICE_PARTS_MAX parts or two parts with one name, or lies outside itself;
// - only `_rels/.rels`, the main part it names (never an outside address) and, for a deck, the main part's own
//   relationships and the slides in its own list are opened;
// - packed bytes are fed to the unpacker in slices of OFFICE_SLICE_BYTES, pulled one at a time, so a part that states a
//   small size and unpacks to gigabytes is refused at the first slice past what it states, not after it is all unpacked
//   (fed in one piece, a 7 MB file reached 4 GB of memory before it was refused);
// - a part that is not UTF-8, or declares entities of its own, is refused; only the five XML entities and numeric ones
//   are expanded;
// - only the text inside text runs (w:t, a:t) is taken: field codes, deleted text, comments, headers, footnotes and
//   speaker notes are not read. A part's name is only ever a key into the file's own directory, never a path.

/** The largest Word or PowerPoint file read (PROMPIT's CONNECTOR_OFFICE_IN_MAX_BYTES; pinned by a test). Telegram's bots
 *  download at most 20 MB, and an email is never read past the courier's raw-message limit, so either is smaller. */
export const OFFICE_IN_MAX_BYTES = 20 * 1024 * 1024;
/** One part unpacked, at most. */
export const OFFICE_PART_MAX_BYTES = 16 * 1024 * 1024;
/** All parts read from one file, unpacked, at most. */
export const OFFICE_READ_MAX_BYTES = 32 * 1024 * 1024;
/** Parts in one file's directory, at most. */
export const OFFICE_PARTS_MAX = 2000;
/** Slides in one deck's own list, at most. */
export const OFFICE_SLIDES_MAX = 500;
/** The largest slice of packed bytes handed to the unpacker at once. */
export const OFFICE_SLICE_BYTES = 4096;
/** The most text taken from one file (images.ts FILE_IN_MAX_BYTES; pinned by a test). */
export const OFFICE_TEXT_MAX_BYTES = 4 * 1024 * 1024;

export type OfficeKind = "docx" | "pptx";

/** The kind a sender's file name ends in, any letter case, or null. Only its last extension is read. */
export function officeKind(name: unknown): OfficeKind | null {
  if (typeof name !== "string" || name.length > 1000) return null;
  const e = /\.(docx|pptx)$/i.exec(name)?.[1]?.toLowerCase();
  return e === "docx" || e === "pptx" ? e : null;
}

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

/** The file's directory, by part name in lower case (OPC part names ignore case, so two that differ only by case are two
 *  parts with one name). Every entry is checked here, whether it is read or not. */
function directoryOf(b: Uint8Array): { parts: Map<string, Entry>; dataEnd: number } {
  if (b.length > OFFICE_IN_MAX_BYTES) no(`it is larger than ${(OFFICE_IN_MAX_BYTES / 1048576).toFixed(1)} MB`);
  if (b.length < 30 || u32(b, 0) !== 0x04034b50) no("it is not a Word or PowerPoint file (not a zip)");
  let e = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) if (u32(b, i) === 0x06054b50) { e = i; break; }
  if (e < 0) no("it is cut short or damaged (it has no end record)");
  if (e >= 20 && u32(b, e - 20) === 0x07064b50) no("it is a zip64 file, which is not read");
  const n = u16(b, e + 10), cdSize = u32(b, e + 12), cdOff = u32(b, e + 16);
  if (u16(b, e + 4) !== 0 || u16(b, e + 6) !== 0 || u16(b, e + 8) !== n) no("it is split over several disks");
  if (n === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) no("it is a zip64 file, which is not read");
  if (n > OFFICE_PARTS_MAX) no(`it holds ${n} parts, more than ${OFFICE_PARTS_MAX}`);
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
    parts.set(key, en);
    p += 46 + nl + xl + cl;
  }
  return { parts, dataEnd: cdOff };
}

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

/** The words of a .docx or .pptx, or why not. Never throws. `onSlice` is for the tests. */
export async function officeText(bytes: Uint8Array, kind: OfficeKind, onSlice?: (len: number) => void): Promise<{ text: string } | { error: string }> {
  try {
    const { parts, dataEnd } = directoryOf(bytes);
    const budget = { left: OFFICE_READ_MAX_BYTES };
    const read = async (name: string) => {
      const en = parts.get(name.toLowerCase());
      if (!en) return no("a part it names is not in it");
      return xmlOf(await partBytes(bytes, en, dataEnd, budget, onSlice));
    };
    const main = relsOf(await read("_rels/.rels"), "").find((r) => r.type === "officeDocument")?.target;
    if (!main) return no("it names no main part");
    let text: string;
    if (kind === "docx") text = textOf(await read(main), "w");
    else {
      const ids: string[] = [];
      walkXml(await read(main), (t) => {
        if (!t.close && t.local === "sldId" && isNs(t, "p")) ids.push(attrOf(t, "id", "r") ?? "");
      }, () => {});
      if (ids.length > OFFICE_SLIDES_MAX) no(`it has ${ids.length} slides, more than ${OFFICE_SLIDES_MAX}`);
      const rels = relsOf(await read(relsNameOf(main)), folderOf(main));
      const slides: string[] = [];
      for (let i = 0; i < ids.length; i++) {
        const r = rels.find((x) => x.id === ids[i] && x.type === "slide");
        if (r) slides.push(`Slide ${i + 1}\n` + textOf(await read(r.target), "a"));
      }
      text = slides.join("\n\n");
    }
    // deno-lint-ignore no-control-regex
    text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
    if (!text.replace(/^Slide \d+$/gm, "").trim()) no("it holds no text");
    if (new TextEncoder().encode(text).length > OFFICE_TEXT_MAX_BYTES) no(`its text is larger than ${(OFFICE_TEXT_MAX_BYTES / 1048576).toFixed(1)} MB`);
    return { text };
  } catch (e) {
    return { error: e instanceof Refused ? e.message : "it could not be read" };
  }
}
