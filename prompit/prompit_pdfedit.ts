// prompit_pdfedit.ts
// The PDF editor's child (the media plan's Wave 2, `edit-pdf:`): reads the PDFs and pictures one edit was staged with (in
// one job folder beside PROMPIT) and writes ONE new PDF. Nothing else.
//
// It is never imported by the server; prompit_pdf.ts starts it as its own process, the way the GIF writer is started
// (prompit_gif.ts runGifWriter), with only what one edit needs:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//            --allow-read=<the job's folder> --allow-write=<the one PDF file>
//            prompit_pdfedit.ts <the job's folder> <the PDF file>
//
// No net, run, env, ffi or sys access, and it imports nothing. The job's folder holds ops.json (what PROMPIT asks, its own
// words), in-0.pdf to in-5.pdf (the PDFs, staged by the reader), ov-0.png to ov-3.png (pictures laid on pages) and
// red-<page>.png (a redacted page as PROMPIT's PDF page drew it, black boxes painted in). Every PDF and picture is read as
// hostile input:
//   - A PDF is read leniently but within caps (objects, pages, nesting, object streams inflated a slice at a time).
//     An encrypted one is refused.
//   - The new PDF is built from scratch: its own catalog and page tree, and only what each page draws (its contents and
//     resources, copied object by object). Annotations are drawn into the page (their appearance) and not kept as
//     annotations; links, bookmarks, form fields, attachments, scripts and actions are not kept at all.
//   - Every key and name the PDF SCAN refuses (prompit_pdfwriter.ts) is left out of every copied object, and any object that
//     IS one (an action, a file specification) becomes null. The writer checks the result whole again before it is placed.
//   - A redacted page is NOT copied: it becomes a picture of itself with the boxes painted black, so the text and drawing
//     under them are gone from the file, not covered.
//
// It says what it did as one JSON line on stdout: {"ok":true,"pages":N,"counts":[...],"bytes":B,"flattened":A}, or
// {"ok":false,"error":"...","input":K} (K: which staged PDF it was about, when it was about one).

/** What one edit takes at most. */
export const EDIT_MAX_INPUTS = 6;
export const EDIT_MAX_OVERLAYS = 4;
export const EDIT_MAX_REDACT_PAGES = 10;
export const EDIT_MAX_RECTS = 20;
export const EDIT_MAX_OUT_PAGES = 1000;
export const EDIT_MAX_IN_PAGES = 10_000;
export const EDIT_MAX_IN_OBJECTS = 200_000;
/** The PDF SCAN's object cap: the new PDF holds no more. */
export const EDIT_MAX_OUT_OBJECTS = 50_000;
/** One object stream inflated at most, and all of one PDF's together. */
export const EDIT_STREAM_MAX = 16 * 1024 * 1024;
export const EDIT_STREAMS_TOTAL_MAX = 64 * 1024 * 1024;
/** The largest PDF read (prompit_config.ts PDF_MAX_FILE_BYTES; pinned by a test). */
export const EDIT_FILE_MAX = 25 * 1024 * 1024;
/** The largest picture file read, and its largest side. */
export const EDIT_PNG_MAX_FILE = 32 * 1024 * 1024;
export const EDIT_IMAGE_MAX_SIDE = 4096;
/** A stamp's most characters. */
export const EDIT_STAMP_MAX = 120;
/** Where a stamp or a picture goes on a page. */
export const EDIT_ANCHORS = ["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"];

/** The keys and names no PDF PROMPIT places may hold (prompit_pdfwriter.ts PDF_ACTIVE_KEYS; a test holds them equal). */
const ACTIVE = new Set(["JavaScript", "JS", "OpenAction", "AA", "Launch", "SubmitForm", "ImportData", "GoToR", "GoToE",
  "EmbeddedFiles", "EmbeddedFile", "Filespec", "RichMedia", "Movie", "Sound", "XFA", "URI", "Encrypt"]);
/** Keys left out of every copied dictionary: the page tree's parent link, and what points outside the file. */
const DROP = new Set(["Parent", "Ref", "OPI", "PieceInfo"]);
/** Keys left out of a copied stream's dictionary as well: data kept in another file, and its length (written anew). */
const STREAM_DROP = new Set(["F", "FFilter", "FDecodeParms", "DL", "Length"]);
/** The keys a page keeps besides its boxes, rotation, resources and contents. */
const PAGE_KEEP = ["BleedBox", "TrimBox", "ArtBox", "Group", "UserUnit"];

/* ---- Objects ---- */

type PName = { t: "name"; v: string };
type PStr = { t: "str"; raw: Uint8Array };
type PRef = { t: "ref"; n: number };
type PArr = { t: "arr"; v: PObj[] };
type PDict = { t: "dict"; v: Map<string, PObj> };
type PStream = { t: "stream"; v: Map<string, PObj>; data: Uint8Array };
export type PObj = null | boolean | number | PName | PStr | PRef | PArr | PDict | PStream;

class Bad extends Error {}

const isWs = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
const isDelim = (c: number) => isWs(c) || c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d ||
  c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

function skip(b: Uint8Array, i: number): number {
  while (i < b.length) {
    const c = b[i];
    if (isWs(c)) i++;
    else if (c === 0x25) { while (i < b.length && b[i] !== 10 && b[i] !== 13) i++; }
    else break;
  }
  return i;
}

function startsWith(b: Uint8Array, at: number, word: string): boolean {
  if (at < 0 || at + word.length > b.length) return false;
  for (let k = 0; k < word.length; k++) if (b[at + k] !== word.charCodeAt(k)) return false;
  return true;
}

function indexOfWord(b: Uint8Array, word: string, from: number): number {
  const first = word.charCodeAt(0);
  for (let i = b.indexOf(first, from); i >= 0 && i + word.length <= b.length; i = b.indexOf(first, i + 1)) {
    if (startsWith(b, i, word)) return i;
  }
  return -1;
}

/** A name's bytes after its slash, #xx escapes decoded (as the PDF SCAN reads them). */
function nameOf(b: Uint8Array, from: number, to: number): string {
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

function wordAt(b: Uint8Array, i: number): [string, number] {
  let j = i;
  while (j < b.length && !isDelim(b[j])) j++;
  return [String.fromCharCode(...b.subarray(i, Math.min(j, i + 40))), j];
}

/** One value at `i`: what it is and where it ends. Throws Bad on what is not a value. */
function parseValue(b: Uint8Array, i: number, depth: number): [PObj, number] {
  if (depth > 64) throw new Bad("it is nested too deep");
  i = skip(b, i);
  if (i >= b.length) throw new Bad("it ends in the middle of an object");
  const c = b[i];
  if (c === 0x2f) {
    let j = i + 1;
    while (j < b.length && !isDelim(b[j])) j++;
    return [{ t: "name", v: nameOf(b, i + 1, j) }, j];
  }
  if (c === 0x28) {
    let level = 0, j = i;
    while (j < b.length) {
      const x = b[j];
      if (x === 0x5c) { j += 2; continue; }
      if (x === 0x28) level++;
      else if (x === 0x29) { level--; if (level === 0) return [{ t: "str", raw: b.slice(i, j + 1) }, j + 1]; }
      j++;
    }
    throw new Bad("a string has no end");
  }
  if (c === 0x3c && b[i + 1] === 0x3c) {
    const m = new Map<string, PObj>();
    let j = i + 2;
    for (;;) {
      j = skip(b, j);
      if (j >= b.length) throw new Bad("a dictionary has no end");
      if (b[j] === 0x3e && b[j + 1] === 0x3e) return [{ t: "dict", v: m }, j + 2];
      if (b[j] !== 0x2f) throw new Bad("a dictionary's key is not a name");
      let k = j + 1;
      while (k < b.length && !isDelim(b[k])) k++;
      const key = nameOf(b, j + 1, k);
      const [v, e] = parseValue(b, k, depth + 1);
      m.set(key, v);
      j = e;
    }
  }
  if (c === 0x3c) {
    const j = b.indexOf(0x3e, i + 1);
    if (j < 0) throw new Bad("a string has no end");
    for (let k = i + 1; k < j; k++) {
      const x = b[k] | 0x20;
      if (!isWs(b[k]) && !(b[k] >= 0x30 && b[k] <= 0x39) && !(x >= 0x61 && x <= 0x66)) throw new Bad("a hex string holds other characters");
    }
    return [{ t: "str", raw: b.slice(i, j + 1) }, j + 1];
  }
  if (c === 0x5b) {
    const v: PObj[] = [];
    let j = i + 1;
    for (;;) {
      j = skip(b, j);
      if (j >= b.length) throw new Bad("an array has no end");
      if (b[j] === 0x5d) return [{ t: "arr", v }, j + 1];
      const [x, e] = parseValue(b, j, depth + 1);
      v.push(x);
      j = e;
    }
  }
  const [w, j] = wordAt(b, i);
  if (j === i) throw new Bad(`"${String.fromCharCode(c)}" where a value goes`);
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) {
    if (/^\d+$/.test(w)) {
      const k = skip(b, j);
      const [w2, k2] = wordAt(b, k);
      if (k2 > k && /^\d+$/.test(w2)) {
        const k3 = skip(b, k2);
        const [w3, k4] = wordAt(b, k3);
        if (w3 === "R") return [{ t: "ref", n: Number(w) }, k4];
      }
    }
    const n = Number(w);
    return [Number.isFinite(n) ? Math.max(-2147483647, Math.min(2147483647, n)) : 0, j];
  }
  if (w === "true") return [true, j];
  if (w === "false") return [false, j];
  if (w === "null") return [null, j];
  throw new Bad(`"${w.slice(0, 20)}" where a value goes`);
}

const isDictLike = (o: PObj): o is PDict | PStream => !!o && typeof o === "object" && (o.t === "dict" || o.t === "stream");
const nameVal = (o: PObj | undefined): string | null => o && typeof o === "object" && o.t === "name" ? o.v : null;

/* ---- A PDF read ---- */

interface Entry { o: PObj; pos: number }
interface PageIn { dict: Map<string, PObj>; res: PObj; media: number[]; crop: number[] | null; rotate: number }
interface Doc { objs: Map<number, Entry>; catalog: Map<string, PObj>; pages: PageIn[] }

function resolve(doc: Doc, v: PObj | undefined): PObj {
  let k = 0;
  while (v && typeof v === "object" && v.t === "ref") {
    if (++k > 32) return null;
    const e = doc.objs.get(v.n);
    v = e ? e.o : null;
  }
  return v ?? null;
}
function dictOf(doc: Doc, v: PObj | undefined): Map<string, PObj> | null {
  const r = resolve(doc, v);
  return r && typeof r === "object" && r.t === "dict" ? r.v : null;
}
function numsOf(doc: Doc, v: PObj | undefined, count: number): number[] | null {
  const r = resolve(doc, v);
  if (!r || typeof r !== "object" || r.t !== "arr" || r.v.length !== count) return null;
  const out: number[] = [];
  for (const x of r.v) { const n = resolve(doc, x); if (typeof n !== "number") return null; out.push(n); }
  return out;
}
function boxOf(doc: Doc, v: PObj | undefined): number[] | null {
  const n = numsOf(doc, v, 4);
  if (!n) return null;
  const box = [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
  return box[2] - box[0] > 0 && box[3] - box[1] > 0 ? box : null;
}

function latin1(b: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < b.length; i += 8192) parts.push(String.fromCharCode(...b.subarray(i, i + 8192)));
  return parts.join("");
}

/** zlib data inflated to at most `cap` bytes, fed a slice at a time; null when damaged or past the cap. */
async function inflateCapped(data: Uint8Array, cap: number): Promise<Uint8Array | null> {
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

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** One PDF's objects (the last of each number in the file wins, as an update's do), its catalog and its pages. */
export async function readPdf(b: Uint8Array): Promise<Doc | { error: string }> {
  if (indexOfWord(b.subarray(0, 1024), "%PDF-", 0) < 0) return { error: "it is not a PDF (no %PDF- at its start)" };
  const s = latin1(b);
  const objs = new Map<number, Entry>();
  const lenRefs: { n: number; ref: number; start: number }[] = [];
  const re = /(\d{1,10})[\x00\t\n\f\r ]+(\d{1,5})[\x00\t\n\f\r ]+obj(?=[\x00\t\n\f\r ()<>[\]{}/%]|$)/g;
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = re.exec(s)) !== null) {
    if (m.index > 0 && !isDelim(b[m.index - 1])) continue;
    const num = Number(m[1]);
    const at = m.index + m[0].length;
    try {
      const [v, j] = parseValue(b, at, 0);
      let end = j;
      let o: PObj = v;
      const k = skip(b, j);
      if (v && typeof v === "object" && v.t === "dict" && startsWith(b, k, "stream")) {
        let st = k + 6;
        if (b[st] === 13 && b[st + 1] === 10) st += 2; else if (b[st] === 10 || b[st] === 13) st += 1;
        const L = v.v.get("Length");
        let dataEnd = -1;
        if (typeof L === "number" && Number.isInteger(L) && L >= 0 && st + L <= b.length) {
          let q = st + L;
          while (q < b.length && isWs(b[q])) q++;
          if (startsWith(b, q, "endstream")) { dataEnd = st + L; end = q + 9; }
        }
        if (dataEnd < 0) {
          const e = indexOfWord(b, "endstream", st);
          if (e < 0) throw new Bad("a stream has no end");
          dataEnd = e;
          if (b[dataEnd - 1] === 10) { dataEnd--; if (dataEnd > st && b[dataEnd - 1] === 13) dataEnd--; } else if (b[dataEnd - 1] === 13) dataEnd--;
          if (dataEnd < st) dataEnd = st;
          end = e + 9;
          if (L && typeof L === "object" && L.t === "ref") lenRefs.push({ n: num, ref: L.n, start: st });
        }
        o = { t: "stream", v: v.v, data: b.subarray(st, dataEnd) };
      }
      if (++count > EDIT_MAX_IN_OBJECTS) return { error: `it holds more than ${EDIT_MAX_IN_OBJECTS} objects` };
      objs.set(num, { o, pos: m.index });
      re.lastIndex = Math.max(re.lastIndex, end);
    } catch (e) {
      if (!(e instanceof Bad)) throw e;
    }
  }
  const doc: Doc = { objs, catalog: new Map(), pages: [] };
  // A stream whose length is another object: its data as that length gives it, where "endstream" follows there.
  for (const f of lenRefs) {
    const e = objs.get(f.n);
    const L = resolve(doc, { t: "ref", n: f.ref });
    if (!e || !e.o || typeof e.o !== "object" || e.o.t !== "stream" || typeof L !== "number" || !Number.isInteger(L) || L < 0 || f.start + L > b.length) continue;
    let q = f.start + L;
    while (q < b.length && isWs(b[q])) q++;
    if (startsWith(b, q, "endstream")) e.o = { t: "stream", v: e.o.v, data: b.subarray(f.start, f.start + L) };
  }
  // Object streams: their objects, unless the file gives a number again after them.
  const stms = [...objs.entries()].filter(([, e]) => e.o && typeof e.o === "object" && e.o.t === "stream" && nameVal(e.o.v.get("Type")) === "ObjStm").sort((a, c) => a[1].pos - c[1].pos);
  let total = 0;
  for (const [, e] of stms) {
    const st = e.o as PStream;
    const filter = resolve(doc, st.v.get("Filter"));
    const fname = filter && typeof filter === "object" && filter.t === "arr" && filter.v.length === 1 ? nameVal(filter.v[0]) : nameVal(filter ?? undefined);
    const parms = dictOf(doc, st.v.get("DecodeParms"));
    const predictor = parms ? resolve(doc, parms.get("Predictor")) : null;
    if (filter !== null && fname !== "FlateDecode") continue;
    if (typeof predictor === "number" && predictor > 1) continue;
    const raw = filter === null ? st.data : await inflateCapped(st.data, EDIT_STREAM_MAX);
    if (!raw) continue;
    total += raw.length;
    if (total > EDIT_STREAMS_TOTAL_MAX) return { error: "its object streams are too large together" };
    const n = resolve(doc, st.v.get("N")), first = resolve(doc, st.v.get("First"));
    if (typeof n !== "number" || typeof first !== "number" || !Number.isInteger(n) || !Number.isInteger(first) || n < 0 || n > 100_000 || first < 0 || first > raw.length) continue;
    try {
      let j = 0;
      const pairs: [number, number][] = [];
      for (let k = 0; k < n; k++) {
        const [a, j1] = parseValue(raw, j, 0);
        const [off, j2] = parseValue(raw, j1, 0);
        if (typeof a !== "number" || typeof off !== "number") break;
        pairs.push([a, off]);
        j = j2;
      }
      for (const [num, off] of pairs) {
        const had = objs.get(num);
        if (had && had.pos > e.pos) continue;
        try {
          const [v] = parseValue(raw, first + off, 0);
          if (++count > EDIT_MAX_IN_OBJECTS) return { error: `it holds more than ${EDIT_MAX_IN_OBJECTS} objects` };
          objs.set(num, { o: v, pos: e.pos });
        } catch (x) { if (!(x instanceof Bad)) throw x; }
      }
    } catch (x) { if (!(x instanceof Bad)) throw x; }
  }
  // The trailer: the last one (a classic trailer or a cross-reference stream's dictionary) that names a catalog.
  let trailer: Map<string, PObj> | null = null;
  let trailerPos = -1;
  const tre = /trailer[\x00\t\n\f\r ]*<</g;
  while ((m = tre.exec(s)) !== null) {
    try {
      const [v] = parseValue(b, m.index + m[0].length - 2, 0);
      if (v && typeof v === "object" && v.t === "dict" && v.v.has("Root") && m.index > trailerPos) { trailer = v.v; trailerPos = m.index; }
    } catch (x) { if (!(x instanceof Bad)) throw x; }
  }
  for (const e of objs.values()) {
    if (e.o && typeof e.o === "object" && e.o.t === "stream" && nameVal(e.o.v.get("Type")) === "XRef" && e.o.v.has("Root") && e.pos > trailerPos) { trailer = e.o.v; trailerPos = e.pos; }
  }
  if (trailer && trailer.has("Encrypt") && trailer.get("Encrypt") !== null) return { error: "it is encrypted (password-protected), so it cannot be edited" };
  let catalog = trailer ? dictOf(doc, trailer.get("Root")) : null;
  if (!catalog || nameVal(catalog.get("Type")) !== "Catalog" && !catalog.has("Pages")) {
    catalog = null;
    let best = -1;
    for (const e of objs.values()) {
      if (e.o && typeof e.o === "object" && e.o.t === "dict" && nameVal(e.o.v.get("Type")) === "Catalog" && e.pos > best) { catalog = e.o.v; best = e.pos; }
    }
  }
  if (!catalog) return { error: "it has no document catalog" };
  doc.catalog = catalog;
  const top = dictOf(doc, catalog.get("Pages"));
  if (!top) return { error: "it has no page tree" };
  const seen = new Set<Map<string, PObj>>();
  const walk = (node: Map<string, PObj>, inh: { res: PObj; media: PObj; crop: PObj; rot: PObj }, depth: number) => {
    if (depth > 64) throw new Bad("its page tree is nested too deep");
    if (seen.has(node)) return;
    seen.add(node);
    const here = {
      res: node.has("Resources") ? node.get("Resources")! : inh.res,
      media: node.get("MediaBox") ?? inh.media, crop: node.get("CropBox") ?? inh.crop, rot: node.get("Rotate") ?? inh.rot,
    };
    const kids = resolve(doc, node.get("Kids"));
    const type = nameVal(node.get("Type"));
    if (type === "Pages" || (type !== "Page" && kids && typeof kids === "object" && kids.t === "arr")) {
      if (!kids || typeof kids !== "object" || kids.t !== "arr") return;
      for (const k of kids.v) {
        const d = dictOf(doc, k);
        if (d) walk(d, here, depth + 1);
        if (doc.pages.length > EDIT_MAX_IN_PAGES) throw new Bad(`it has more than ${EDIT_MAX_IN_PAGES} pages`);
      }
      return;
    }
    const media = boxOf(doc, here.media) ?? [0, 0, 612, 792];
    const c = boxOf(doc, here.crop);
    const crop = c ? [Math.max(c[0], media[0]), Math.max(c[1], media[1]), Math.min(c[2], media[2]), Math.min(c[3], media[3])] : null;
    const r = resolve(doc, here.rot);
    const rotate = typeof r === "number" && Number.isInteger(r) && r % 90 === 0 ? ((r % 360) + 360) % 360 : 0;
    doc.pages.push({ dict: node, res: here.res, media, crop: crop && crop[2] > crop[0] && crop[3] > crop[1] ? crop : null, rotate });
  };
  try { walk(top, { res: null, media: null, crop: null, rot: null }, 0); } catch (x) {
    if (x instanceof Bad) return { error: x.message };
    throw x;
  }
  if (!doc.pages.length) return { error: "it has no pages" };
  return doc;
}

/* ---- Pictures ---- */

let crcTable: Uint32Array | null = null;
function crc32(b: Uint8Array, from: number, to: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export interface Pixels { w: number; h: number; rgb: Uint8Array; alpha: Uint8Array | null }

/** A PNG (grey, RGB, palette, grey with alpha, RGBA; 1 to 16 bits as PNG allows; not interlaced) to RGB and, where any
 *  pixel is not opaque, an alpha plane. Every chunk's CRC checked; the unpacked bytes exactly what its size needs. */
export async function decodePng(b: Uint8Array, maxSide = EDIT_IMAGE_MAX_SIDE): Promise<Pixels | { error: string }> {
  if (b.length < 8 + 25 + 12 || PNG_SIG.some((x, i) => b[i] !== x)) return { error: "it is not a PNG file" };
  let at = 8;
  let ihdr: Uint8Array | null = null, plte: Uint8Array | null = null, trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0, ended = false;
  while (at + 12 <= b.length) {
    const len = u32(b, at);
    if (len > b.length - at - 12) return { error: "a PNG chunk runs past the end of the file" };
    const type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return { error: "a PNG chunk has no proper type" };
    if (crc32(b, at + 4, at + 8 + len) !== u32(b, at + 8 + len)) return { error: `the PNG chunk ${type} fails its CRC` };
    const data = b.subarray(at + 8, at + 8 + len);
    if (!ihdr && type !== "IHDR") return { error: "the PNG does not start with its header" };
    if (type === "IHDR") { if (ihdr || len !== 13) return { error: "the PNG header is not one of 13 bytes" }; ihdr = data; }
    else if (type === "PLTE") { if (plte || len % 3 || len > 768 || !len) return { error: "the PNG's palette is not one PNG allows" }; plte = data; }
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") { idat.push(data); idatLen += len; }
    else if (type === "IEND") { ended = true; break; }
    else if (type.charCodeAt(0) < 0x61) return { error: `the PNG holds a ${type} chunk, which this editor does not read` };
    at += 12 + len;
  }
  if (!ihdr || !ended || !idatLen) return { error: "the PNG is incomplete" };
  const w = u32(ihdr, 0), h = u32(ihdr, 4), depth = ihdr[8], ct = ihdr[9];
  if (w < 1 || h < 1 || w > maxSide || h > maxSide) return { error: `the picture is ${w} by ${h}; ${maxSide} by ${maxSide} at most` };
  const ok = (ct === 0 && [1, 2, 4, 8, 16].includes(depth)) || (ct === 3 && [1, 2, 4, 8].includes(depth)) || ((ct === 2 || ct === 4 || ct === 6) && (depth === 8 || depth === 16));
  if (!ok) return { error: "the PNG's colour type and bit depth are not a pair PNG allows" };
  if (ihdr[10] !== 0 || ihdr[11] !== 0) return { error: "the PNG uses an unknown compression or filter method" };
  if (ihdr[12] !== 0) return { error: "the PNG is interlaced: save it without interlacing" };
  if (ct === 3 && !plte) return { error: "the PNG has no palette" };
  const channels = ct === 0 || ct === 3 ? 1 : ct === 2 ? 3 : ct === 4 ? 2 : 4;
  const bits = channels * depth;
  const rowBytes = Math.ceil((w * bits) / 8);
  const bpp = Math.max(1, Math.ceil(bits / 8));
  const packed = new Uint8Array(idatLen);
  let k = 0;
  for (const p of idat) { packed.set(p, k); k += p.length; }
  const want = h * (rowBytes + 1);
  const raw = await inflateCapped(packed, want);
  if (!raw || raw.length !== want) return { error: "the PNG's picture data is damaged or not its size" };
  // Unfilter in place, row by row, into `px`.
  const px = new Uint8Array(h * rowBytes);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (rowBytes + 1)];
    const src = y * (rowBytes + 1) + 1, dst = y * rowBytes, prev = dst - rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0, up = y > 0 ? px[prev + x] : 0, c = x >= bpp && y > 0 ? px[prev + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += up; else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
      else if (f !== 0) return { error: "the PNG uses a filter PNG does not have" };
      px[dst + x] = v & 255;
    }
  }
  const rgb = new Uint8Array(w * h * 3);
  const alpha = new Uint8Array(w * h);
  let anyAlpha = false;
  const max = (1 << depth) - 1;
  const sample = (row: number, x: number, ch: number): number => {
    if (depth === 8) return px[row + x * channels + ch];
    if (depth === 16) { const q = row + (x * channels + ch) * 2; return (px[q] << 8) | px[q + 1]; }
    const bit = x * depth;
    return (px[row + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
  };
  const to8 = (v: number) => depth === 16 ? v >> 8 : depth === 8 ? v : Math.round((v * 255) / max);
  const tr16 = (i: number) => trns && trns.length >= i * 2 + 2 ? (trns[i * 2] << 8) | trns[i * 2 + 1] : -1;
  for (let y = 0; y < h; y++) {
    const row = y * rowBytes;
    for (let x = 0; x < w; x++) {
      const o = y * w + x;
      let r: number, g: number, bl: number, al = 255;
      if (ct === 3) {
        const i = sample(row, x, 0);
        if (i * 3 + 2 >= plte!.length) return { error: "the PNG names a colour its palette does not have" };
        r = plte![i * 3]; g = plte![i * 3 + 1]; bl = plte![i * 3 + 2];
        if (trns && i < trns.length) al = trns[i];
      } else if (ct === 0 || ct === 4) {
        const v = sample(row, x, 0);
        r = g = bl = to8(v);
        if (ct === 4) al = to8(sample(row, x, 1));
        else if (trns && v === tr16(0)) al = 0;
      } else {
        const rv = sample(row, x, 0), gv = sample(row, x, 1), bv = sample(row, x, 2);
        r = to8(rv); g = to8(gv); bl = to8(bv);
        if (ct === 6) al = to8(sample(row, x, 3));
        else if (trns && rv === tr16(0) && gv === tr16(1) && bv === tr16(2)) al = 0;
      }
      rgb[o * 3] = r; rgb[o * 3 + 1] = g; rgb[o * 3 + 2] = bl;
      alpha[o] = al;
      if (al !== 255) anyAlpha = true;
    }
  }
  return { w, h, rgb, alpha: anyAlpha ? alpha : null };
}

/* ---- What PROMPIT asks ---- */

type Pages = number[] | null;
export interface EditOps {
  /** How many PDFs: in-0.pdf (the src) and the merges after it, in order. */
  inputs: number;
  /** The pages kept, in order, numbered through all the inputs together; null: all of them. */
  pages: Pages;
  rotate: { deg: number; pages: Pages }[];
  stamp: { text: string; anchor: string; pages: Pages }[];
  /** `img`: ov-<img>.png. */
  overlay: { img: number; anchor: string; width: number; pages: Pages }[];
  /** A redacted page's picture is red-<page>.png; its boxes are already painted in it. */
  redact: { page: number; rects: number[][] }[];
  /** Each input's page count as PROMPIT's PDF page read it (only when a page is redacted), or null. */
  counts: number[] | null;
  /** The largest PDF written. */
  max: number;
}

const wholeIn = (x: unknown, lo: number, hi: number): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= lo && x <= hi;
const pagesOk = (p: unknown): p is Pages => p === null || (Array.isArray(p) && p.length >= 1 && p.length <= EDIT_MAX_OUT_PAGES && p.every((x) => wholeIn(x, 1, EDIT_MAX_OUT_PAGES * EDIT_MAX_INPUTS * 10)));

/** ops.json judged by its shape. PURE. */
export function checkOps(x: unknown): EditOps | { error: string } {
  const bad = (why: string) => ({ error: `ops.json ${why}` });
  if (!x || typeof x !== "object" || Array.isArray(x)) return bad("is not an object");
  const o = x as Record<string, unknown>;
  if (!wholeIn(o.inputs, 1, EDIT_MAX_INPUTS)) return bad("names no inputs");
  if (!pagesOk(o.pages)) return bad("names pages in a form it does not take");
  if (!Array.isArray(o.rotate) || !o.rotate.every((r) => r && typeof r === "object" && [90, 180, 270].includes(r.deg) && pagesOk(r.pages))) return bad("names a rotation in a form it does not take");
  if (!Array.isArray(o.stamp) || !o.stamp.every((r) => r && typeof r === "object" && typeof r.text === "string" && r.text.length >= 1 && r.text.length <= EDIT_STAMP_MAX && EDIT_ANCHORS.includes(r.anchor) && pagesOk(r.pages))) return bad("names a stamp in a form it does not take");
  if (!Array.isArray(o.overlay) || !o.overlay.every((r) => r && typeof r === "object" && wholeIn(r.img, 0, EDIT_MAX_OVERLAYS - 1) && EDIT_ANCHORS.includes(r.anchor) && wholeIn(r.width, 1, 100) && pagesOk(r.pages))) return bad("names a picture in a form it does not take");
  if (!Array.isArray(o.redact) || o.redact.length > EDIT_MAX_REDACT_PAGES || !o.redact.every((r) => r && typeof r === "object" && wholeIn(r.page, 1, EDIT_MAX_OUT_PAGES) &&
    Array.isArray(r.rects) && r.rects.length >= 1 && r.rects.length <= EDIT_MAX_RECTS && r.rects.every((q: unknown) => Array.isArray(q) && q.length === 4 && q.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100)))) return bad("names a redaction in a form it does not take");
  if (new Set((o.redact as { page: number }[]).map((r) => r.page)).size !== o.redact.length) return bad("names a redacted page twice");
  if (o.counts !== null && !(Array.isArray(o.counts) && o.counts.length === o.inputs && o.counts.every((n) => wholeIn(n, 1, EDIT_MAX_IN_PAGES)))) return bad("gives page counts in a form it does not take");
  if (!wholeIn(o.max, 1024, EDIT_FILE_MAX)) return bad("gives no size cap");
  return o as unknown as EditOps;
}

/* ---- The new PDF ---- */

const N = (v: string): PName => ({ t: "name", v });
const R = (n: number): PRef => ({ t: "ref", n });
const A = (v: PObj[]): PArr => ({ t: "arr", v });
const D = (pairs: [string, PObj][]): PDict => ({ t: "dict", v: new Map(pairs) });
const fmt = (x: number): string => {
  if (!Number.isFinite(x)) return "0";
  if (Number.isInteger(x)) return String(x);
  const s = x.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
};
const bytesOf = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 255);

class Builder {
  objs: PObj[] = [null];
  memo = new Map<string, number>();
  queue: { d: number; n: number; o: PObj }[] = [];
  constructor(readonly docs: Doc[]) {}
  alloc(o: PObj = null): number {
    if (this.objs.length > EDIT_MAX_OUT_OBJECTS) throw new Bad(`the new PDF would hold more than ${EDIT_MAX_OUT_OBJECTS} objects`);
    this.objs.push(o);
    return this.objs.length - 1;
  }
  /** `v` of input `d`, copied: its references queued (each object once), every active key and name left out. */
  copy(d: number, v: PObj | undefined, depth = 0): PObj {
    if (v === null || v === undefined || typeof v !== "object") return v ?? null;
    if (depth > 70) return null;
    switch (v.t) {
      case "ref": {
        const key = `${d}:${v.n}`;
        const got = this.memo.get(key);
        if (got !== undefined) return R(got);
        const e = this.docs[d].objs.get(v.n);
        if (!e) return null;
        // Another page (or the page tree) is never pulled in through a reference: only what this page draws is copied.
        if (isDictLike(e.o) && ["Page", "Pages"].includes(nameVal(e.o.v.get("Type")) ?? "")) return null;
        const n = this.alloc();
        this.memo.set(key, n);
        this.queue.push({ d, n, o: e.o });
        return R(n);
      }
      case "name": return ACTIVE.has(v.v) ? null : v;
      case "str": return v;
      case "arr": return A(v.v.map((x) => this.copy(d, x, depth + 1)));
      case "dict":
      case "stream": {
        for (const k of ["Type", "S", "Subtype"]) { const x = nameVal(v.v.get(k)); if (x && ACTIVE.has(x)) return null; }
        const m = new Map<string, PObj>();
        for (const [k, x] of v.v) {
          if (ACTIVE.has(k) || DROP.has(k) || (v.t === "stream" && STREAM_DROP.has(k))) continue;
          const c = this.copy(d, x, depth + 1);
          if (c !== null) m.set(k, c);
        }
        return v.t === "stream" ? { t: "stream", v: m, data: v.data } : { t: "dict", v: m };
      }
    }
    return null;
  }
  drain(): void {
    while (this.queue.length) {
      const q = this.queue.pop()!;
      this.objs[q.n] = this.copy(q.d, q.o);
    }
  }
}

function writeValue(o: PObj, out: (string | Uint8Array)[]): void {
  if (o === null) { out.push("null"); return; }
  if (typeof o === "boolean") { out.push(o ? "true" : "false"); return; }
  if (typeof o === "number") { out.push(fmt(o)); return; }
  switch (o.t) {
    case "name": {
      let s = "/";
      for (const ch of o.v) {
        const c = ch.charCodeAt(0) & 255;
        s += c < 0x21 || c > 0x7e || c === 0x23 || isDelim(c) ? "#" + c.toString(16).padStart(2, "0") : String.fromCharCode(c);
      }
      out.push(s);
      return;
    }
    case "str": out.push(o.raw); return;
    case "ref": out.push(`${o.n} 0 R`); return;
    case "arr": {
      out.push("[");
      o.v.forEach((x, i) => { if (i) out.push(" "); writeValue(x, out); });
      out.push("]");
      return;
    }
    case "dict":
    case "stream": {
      out.push("<<");
      let first = true;
      for (const [k, x] of o.v) { if (!first) out.push(" "); first = false; writeValue(N(k), out); out.push(" "); writeValue(x, out); }
      out.push(">>");
      return;
    }
  }
}

/** The objects as a PDF 1.7 file: a classic cross-reference table, the catalog as object 1. Null when over `max`. */
function writeFile(objs: PObj[], max: number): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let size = 0;
  const offsets: number[] = [0];
  const push = (x: string | Uint8Array) => { const u = typeof x === "string" ? bytesOf(x) : x; parts.push(u); size += u.length; };
  push("%PDF-1.7\n%");
  push(new Uint8Array([0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  for (let n = 1; n < objs.length; n++) {
    offsets.push(size);
    const o = objs[n];
    const chunks: (string | Uint8Array)[] = [`${n} 0 obj\n`];
    if (o && typeof o === "object" && o.t === "stream") {
      const m = new Map(o.v);
      m.set("Length", o.data.length);
      writeValue({ t: "dict", v: m }, chunks);
      chunks.push("\nstream\n", o.data, "\nendstream");
    } else writeValue(o, chunks);
    chunks.push("\nendobj\n");
    for (const c of chunks) push(c);
    if (size > max) return null;
  }
  const xref = size;
  let x = `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let n = 1; n < objs.length; n++) x += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
  push(x);
  push(`trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  if (size > max) return null;
  const out = new Uint8Array(size);
  let k = 0;
  for (const p of parts) { out.set(p, k); k += p.length; }
  return out;
}

/** Where display space (as the page is seen, from its visible box's lower left) lands in the page's own space. */
function displayOf(box: number[], rot: number): { w: number; h: number; m: number[] } {
  const [x0, y0, x1, y1] = box, w = x1 - x0, h = y1 - y0;
  if (rot === 90) return { w: h, h: w, m: [0, 1, -1, 0, x1, y0] };
  if (rot === 180) return { w, h, m: [-1, 0, 0, -1, x1, y1] };
  if (rot === 270) return { w: h, h: w, m: [0, -1, 1, 0, x0, y1] };
  return { w, h, m: [1, 0, 0, 1, x0, y0] };
}

const covers = (p: Pages, page: number) => p === null || p.includes(page);

/** A stamp's drawing, in display space: Courier-Bold, red, its size from the page's, shrunk to fit its width. PURE. */
export function stampOps(text: string, anchor: string, W: number, H: number, font: string): string {
  const t = Array.from(text, (ch) => { const c = ch.codePointAt(0)!; return c >= 0x20 && c <= 0x7e ? ch : "?"; }).join("");
  const margin = 0.03 * Math.min(W, H);
  let size = Math.max(10, Math.min(36, Math.min(W, H) * 0.04));
  if (t.length * 0.6 * size > W - 2 * margin) size = Math.max(2, (W - 2 * margin) / (t.length * 0.6));
  const tw = t.length * 0.6 * size;
  const x = anchor.endsWith("left") ? margin : anchor.endsWith("right") ? W - margin - tw : (W - tw) / 2;
  const y = anchor.startsWith("top") ? H - margin - size * 0.7 : anchor.startsWith("bottom") ? margin + size * 0.2 : (H - size * 0.6) / 2;
  const esc = t.replace(/[\\()]/g, (c) => "\\" + c);
  return `q BT /${font} ${fmt(size)} Tf 0.8 0.1 0.1 rg ${fmt(x)} ${fmt(y)} Td (${esc}) Tj ET Q\n`;
}

/** A picture's drawing, in display space: `width` percent of the page's width, inside the margin. PURE. */
export function overlayOps(iw: number, ih: number, anchor: string, width: number, W: number, H: number, name: string): string {
  const margin = 0.03 * Math.min(W, H);
  let w = (W * width) / 100, h = (w * ih) / iw;
  if (w > W - 2 * margin) { w = W - 2 * margin; h = (w * ih) / iw; }
  if (h > H - 2 * margin) { h = H - 2 * margin; w = (h * iw) / ih; }
  const x = anchor.endsWith("left") ? margin : anchor.endsWith("right") ? W - margin - w : (W - w) / 2;
  const y = anchor.startsWith("top") ? H - margin - h : anchor.startsWith("bottom") ? margin : (H - h) / 2;
  return `q ${fmt(w)} 0 0 ${fmt(h)} ${fmt(x)} ${fmt(y)} cm /${name} Do Q\n`;
}

async function imageObject(b: Builder, px: Pixels, flatten: boolean): Promise<number> {
  let rgb = px.rgb;
  if (flatten && px.alpha) {
    rgb = new Uint8Array(px.rgb.length);
    for (let i = 0; i < px.alpha.length; i++) {
      const a = px.alpha[i];
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.round((px.rgb[i * 3 + c] * a + 255 * (255 - a)) / 255);
    }
  }
  const head = (cs: string): [string, PObj][] => [["Type", N("XObject")], ["Subtype", N("Image")], ["Width", px.w], ["Height", px.h], ["ColorSpace", N(cs)], ["BitsPerComponent", 8], ["Filter", N("FlateDecode")]];
  const pairs = head("DeviceRGB");
  if (!flatten && px.alpha) pairs.push(["SMask", R(b.alloc({ t: "stream", v: new Map(head("DeviceGray")), data: await deflate(px.alpha) }))]);
  return b.alloc({ t: "stream", v: new Map(pairs), data: await deflate(rgb) });
}

/** The edit, done: the inputs' bytes, the pictures by their numbers, the redacted pages' pictures by page. */
export async function editPdfBytes(inputs: Uint8Array[], ops: EditOps, overlays: Map<number, Uint8Array>, redacted: Map<number, Uint8Array>):
  Promise<{ ok: true; bytes: Uint8Array; pages: number; counts: number[]; flattened: number } | { ok: false; error: string; input?: number }> {
  const docs: Doc[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const d = await readPdf(inputs[i]);
    if ("error" in d) return { ok: false, error: d.error, input: i };
    docs.push(d);
  }
  const counts = docs.map((d) => d.pages.length);
  if (ops.counts && ops.counts.some((n, i) => n !== counts[i])) {
    const i = ops.counts.findIndex((n, k) => n !== counts[k]);
    return { ok: false, error: `PROMPIT's PDF page reads ${ops.counts[i]} pages in it and this editor ${counts[i]}, so which page is which is not certain`, input: i };
  }
  let seq: { d: number; p: PageIn }[] = [];
  docs.forEach((doc, d) => doc.pages.forEach((p) => seq.push({ d, p })));
  const all = seq.length;
  if (ops.pages) {
    const past = ops.pages.find((p) => p > all);
    if (past !== undefined) return { ok: false, error: `pages: the PDF${docs.length > 1 ? "s have" : " has"} ${all} page${all === 1 ? "" : "s"}${docs.length > 1 ? " in all" : ""}, so page ${past} is not in ${docs.length > 1 ? "them" : "it"}` };
    seq = ops.pages.map((p) => seq[p - 1]);
  }
  if (seq.length > EDIT_MAX_OUT_PAGES) return { ok: false, error: `the new PDF would have ${seq.length} pages; ${EDIT_MAX_OUT_PAGES} at most: name fewer with pages:` };
  const past = (what: string, list: Pages) => {
    const p = list?.find((x) => x > seq.length);
    return p === undefined ? null : `${what}: page ${p} is past the end (the new PDF has ${seq.length} page${seq.length === 1 ? "" : "s"})`;
  };
  for (const r of ops.rotate) { const e = past("rotate", r.pages); if (e) return { ok: false, error: e }; }
  for (const s of ops.stamp) { const e = past("stamp", s.pages); if (e) return { ok: false, error: e }; }
  for (const o of ops.overlay) { const e = past("overlay", o.pages); if (e) return { ok: false, error: e }; }
  for (const r of ops.redact) { const e = past("redact", [r.page]); if (e) return { ok: false, error: e }; }

  try {
    const b = new Builder(docs);
    const catalogN = b.alloc(), pagesN = b.alloc();
    let fontN = 0;
    const font = () => fontN || (fontN = b.alloc(D([["Type", N("Font")], ["Subtype", N("Type1")], ["BaseFont", N("Courier-Bold")], ["Encoding", N("WinAnsiEncoding")]])));
    const pics = new Map<number, { n: number; w: number; h: number }>();
    for (const o of ops.overlay) {
      if (pics.has(o.img)) continue;
      const bytes = overlays.get(o.img);
      if (!bytes) return { ok: false, error: `the picture ov-${o.img}.png is not there` };
      const px = await decodePng(bytes);
      if ("error" in px) return { ok: false, error: `overlay picture ${o.img + 1}: ${px.error}` };
      pics.set(o.img, { n: await imageObject(b, px, false), w: px.w, h: px.h });
    }
    const kids: PObj[] = [];
    const forms: number[] = [];
    let flattened = 0;
    for (let j = 0; j < seq.length; j++) {
      const page = j + 1;
      const { d, p } = seq[j];
      const doc = docs[d];
      const added = ops.rotate.reduce((s, r) => covers(r.pages, page) ? s + r.deg : s, 0);
      const rot = (p.rotate + added) % 360;
      const box = p.crop ?? p.media;
      const red = ops.redact.find((r) => r.page === page);
      const view = displayOf(red ? [0, 0, ...displaySize(box, rot)] : box, red ? 0 : rot);
      const stamps = ops.stamp.filter((s) => covers(s.pages, page));
      const lays = ops.overlay.filter((o) => covers(o.pages, page));
      // The page's own resources, copied as a dictionary of its own, so what PROMPIT adds is this page's alone.
      const srcRes = red ? null : dictOf(doc, p.res);
      const res = ((srcRes ? b.copy(d, { t: "dict", v: srcRes }) : null) as PDict | null) ?? D([]);
      const sub = (key: string): PDict => {
        const src = srcRes ? dictOf(doc, srcRes.get(key)) : null;
        const c = ((src ? b.copy(d, { t: "dict", v: src }) : null) as PDict | null) ?? D([]);
        res.v.set(key, c);
        return c;
      };
      // PROMPIT's names on the page: a prefix none of the page's own fonts or pictures start with.
      const taken = ["Font", "XObject"].flatMap((key) => { const s = srcRes ? dictOf(doc, srcRes.get(key)) : null; return s ? [...s.keys()] : []; });
      let prefix = "PRMT";
      while (taken.some((k) => k.startsWith(prefix))) prefix += "x";
      const fonts = stamps.length > 0 ? sub("Font") : null;
      let xobjs = lays.length > 0 || red ? sub("XObject") : null;
      let tail = "";
      let headOps = "";
      const dict = new Map<string, PObj>([["Type", N("Page")], ["Parent", R(pagesN)]]);
      if (red) {
        const bytes = redacted.get(page);
        if (!bytes) return { ok: false, error: `the redacted page ${page} was not drawn` };
        const px = await decodePng(bytes);
        if ("error" in px) return { ok: false, error: `the redacted page ${page}: ${px.error}` };
        xobjs!.v.set(`${prefix}R`, R(await imageObject(b, px, true)));
        dict.set("MediaBox", A([0, 0, view.w, view.h]));
        headOps = `q ${fmt(view.w)} 0 0 ${fmt(view.h)} 0 0 cm /${prefix}R Do Q\n`;
      } else {
        dict.set("MediaBox", A(p.media.slice()));
        if (p.crop) dict.set("CropBox", A(p.crop.slice()));
        if (rot) dict.set("Rotate", rot);
        for (const k of PAGE_KEEP) { const c = b.copy(d, p.dict.get(k)); if (c !== null) dict.set(k, c); }
        // Annotations: drawn into the page by their appearance, never kept as annotations (no links, no form fields).
        const annots = resolve(doc, p.dict.get("Annots"));
        if (annots && typeof annots === "object" && annots.t === "arr") {
          let k = 0;
          for (const a of annots.v.slice(0, 500)) {
            const ad = dictOf(doc, a);
            if (!ad) continue;
            const subtype = nameVal(ad.get("Subtype"));
            if (subtype === "Link" || subtype === "Popup") continue;
            const flags = resolve(doc, ad.get("F"));
            if (typeof flags === "number" && (flags & 2 || flags & 32)) continue;
            const ap = dictOf(doc, ad.get("AP"));
            if (!ap) continue;
            let nv = ap.get("N");
            let r = resolve(doc, nv);
            if (r && typeof r === "object" && r.t === "dict") {
              const as = nameVal(ad.get("AS"));
              if (!as) continue;
              nv = r.v.get(as);
              r = resolve(doc, nv);
            }
            if (!nv || typeof nv !== "object" || nv.t !== "ref" || !r || typeof r !== "object" || r.t !== "stream") continue;
            const rect = boxOf(doc, ad.get("Rect"));
            const bbox = boxOf(doc, r.v.get("BBox"));
            if (!rect || !bbox) continue;
            const mx = numsOf(doc, r.v.get("Matrix"), 6) ?? [1, 0, 0, 1, 0, 0];
            const pts = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[0], bbox[3]], [bbox[2], bbox[3]]].map(([x, y]) => [mx[0] * x + mx[2] * y + mx[4], mx[1] * x + mx[3] * y + mx[5]]);
            const tx0 = Math.min(...pts.map((q) => q[0])), tx1 = Math.max(...pts.map((q) => q[0])), ty0 = Math.min(...pts.map((q) => q[1])), ty1 = Math.max(...pts.map((q) => q[1]));
            if (tx1 - tx0 < 1e-6 || ty1 - ty0 < 1e-6) continue;
            const ref = b.copy(d, nv);
            if (!ref || typeof ref !== "object" || ref.t !== "ref") continue;
            xobjs ??= sub("XObject");
            const sx = (rect[2] - rect[0]) / (tx1 - tx0), sy = (rect[3] - rect[1]) / (ty1 - ty0);
            xobjs.v.set(`${prefix}A${k}`, ref);
            forms.push(ref.n);
            tail += `q ${fmt(sx)} 0 0 ${fmt(sy)} ${fmt(rect[0] - tx0 * sx)} ${fmt(rect[1] - ty0 * sy)} cm /${prefix}A${k} Do Q\n`;
            k++;
            flattened++;
          }
        }
      }
      if (stamps.length || lays.length) {
        tail += `q ${view.m.map(fmt).join(" ")} cm\n`;
        if (fonts && stamps.length) fonts.v.set(`${prefix}F`, R(font()));
        for (const s of stamps) tail += stampOps(s.text, s.anchor, view.w, view.h, `${prefix}F`);
        for (const o of lays) {
          const pic = pics.get(o.img)!;
          xobjs!.v.set(`${prefix}I${o.img}`, R(pic.n));
          tail += overlayOps(pic.w, pic.h, o.anchor, o.width, view.w, view.h, `${prefix}I${o.img}`);
        }
        tail += "Q\n";
      }
      dict.set("Resources", res);
      // Contents: the page's own, wrapped so nothing it leaves set reaches what is drawn after it.
      const contents: PObj[] = [];
      if (red) contents.push(R(b.alloc({ t: "stream", v: new Map(), data: bytesOf(headOps + tail) })));
      else {
        const c = p.dict.get("Contents");
        const rc = resolve(doc, c);
        const list = rc && typeof rc === "object" && rc.t === "arr" ? rc.v : c ? [c] : [];
        const own: PObj[] = [];
        for (const x of list) {
          if (!x || typeof x !== "object" || x.t !== "ref") continue;
          const rx = resolve(doc, x);
          if (!rx || typeof rx !== "object" || rx.t !== "stream") continue;
          const cx = b.copy(d, x);
          if (cx !== null) own.push(cx);
        }
        if (tail) {
          contents.push(R(b.alloc({ t: "stream", v: new Map(), data: bytesOf("q\n") })), ...own);
          contents.push(R(b.alloc({ t: "stream", v: new Map(), data: bytesOf("\nQ\n" + tail) })));
        } else contents.push(...own);
      }
      if (contents.length) dict.set("Contents", contents.length === 1 ? contents[0] : A(contents));
      kids.push(R(b.alloc({ t: "dict", v: dict })));
    }
    // Layers: each input's, with those it hides hidden still.
    const ocgs: PObj[] = [], off: PObj[] = [];
    docs.forEach((doc, d) => {
      const ocp = dictOf(doc, doc.catalog.get("OCProperties"));
      if (!ocp) return;
      const list = resolve(doc, ocp.get("OCGs"));
      if (!list || typeof list !== "object" || list.t !== "arr") return;
      const dflt = dictOf(doc, ocp.get("D"));
      const refsOf = (v: PObj | undefined) => { const r = resolve(doc, v ?? null); return r && typeof r === "object" && r.t === "arr" ? r.v.filter((x): x is PRef => !!x && typeof x === "object" && x.t === "ref").map((x) => x.n) : []; };
      const offBase = dflt && nameVal(dflt.get("BaseState")) === "OFF";
      const on = new Set(refsOf(dflt?.get("ON"))), offs = new Set(refsOf(dflt?.get("OFF")));
      for (const g of list.v) {
        if (!g || typeof g !== "object" || g.t !== "ref") continue;
        const c = b.copy(d, g);
        if (c === null) continue;
        ocgs.push(c);
        if (offBase ? !on.has(g.n) : offs.has(g.n)) off.push(c);
      }
    });
    b.drain();
    for (const n of forms) {
      const o = b.objs[n];
      if (o && typeof o === "object" && o.t === "stream") { o.v.set("Type", N("XObject")); if (!o.v.has("Subtype")) o.v.set("Subtype", N("Form")); }
    }
    b.objs[pagesN] = D([["Type", N("Pages")], ["Kids", A(kids)], ["Count", kids.length]]);
    const cat: [string, PObj][] = [["Type", N("Catalog")], ["Pages", R(pagesN)]];
    if (ocgs.length) cat.push(["OCProperties", D([["OCGs", A(ocgs)], ["D", D([["OFF", A(off)]])]])]);
    b.objs[catalogN] = D(cat);
    const bytes = writeFile(b.objs, ops.max);
    if (!bytes) return { ok: false, error: `the new PDF would be over ${(ops.max / 1048576).toFixed(1)} MB` };
    return { ok: true, bytes, pages: kids.length, counts, flattened };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, error: e.message };
    throw e;
  }
}

function displaySize(box: number[], rot: number): [number, number] {
  const w = box[2] - box[0], h = box[3] - box[1];
  return rot % 180 ? [h, w] : [w, h];
}

/** The child's work: the job's folder and the PDF's path. Returns what it says on stdout. */
export async function editFrom(dir: string, out: string): Promise<Record<string, unknown>> {
  const base = dir.replace(/[\\/]+$/, "");
  const read = (name: string, cap: number): Uint8Array | string => {
    const path = `${base}/${name}`;
    try {
      const st = Deno.lstatSync(path);
      if (!st.isFile || st.isSymlink) return `${name} is not a plain file`;
      if (st.size > cap) return `${name} is larger than it may be`;
      return Deno.readFileSync(path);
    } catch { return `${name} is not there`; }
  };
  const opsBytes = read("ops.json", 1024 * 1024);
  if (typeof opsBytes === "string") return { ok: false, error: opsBytes };
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(opsBytes)); } catch { return { ok: false, error: "ops.json is not JSON" }; }
  const ops = checkOps(parsed);
  if ("error" in ops) return { ok: false, error: ops.error };
  const inputs: Uint8Array[] = [];
  for (let i = 0; i < ops.inputs; i++) {
    const b = read(`in-${i}.pdf`, EDIT_FILE_MAX);
    if (typeof b === "string") return { ok: false, error: b, input: i };
    inputs.push(b);
  }
  const overlays = new Map<number, Uint8Array>();
  for (const o of ops.overlay) {
    if (overlays.has(o.img)) continue;
    const b = read(`ov-${o.img}.png`, EDIT_PNG_MAX_FILE);
    if (typeof b === "string") return { ok: false, error: b };
    overlays.set(o.img, b);
  }
  const redacted = new Map<number, Uint8Array>();
  for (const r of ops.redact) {
    const b = read(`red-${r.page}.png`, EDIT_PNG_MAX_FILE);
    if (typeof b === "string") return { ok: false, error: b };
    redacted.set(r.page, b);
  }
  const r = await editPdfBytes(inputs, ops, overlays, redacted);
  if (!r.ok) return { ok: false, error: r.error, ...(r.input !== undefined ? { input: r.input } : {}) };
  try { Deno.writeFileSync(out, r.bytes, { createNew: true }); } catch (e) { return { ok: false, error: `the PDF could not be written (${(e as Error).name})` }; }
  return { ok: true, pages: r.pages, counts: r.counts, bytes: r.bytes.length, flattened: r.flattened };
}

if (import.meta.main) {
  const [dir, out] = Deno.args;
  let said: Record<string, unknown>;
  try { said = dir && out ? await editFrom(dir, out) : { ok: false, error: "usage: prompit_pdfedit.ts <job folder> <pdf file>" }; }
  catch (e) { said = { ok: false, error: `the editor failed: ${String((e as Error)?.message ?? e).slice(0, 200)}` }; }
  console.log(JSON.stringify(said));
  Deno.exit(said.ok === true ? 0 : 1);
}
