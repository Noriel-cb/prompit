// prompit_pdfwriter.ts
// PDFs PROMPIT writes itself (markdownToPdf, below the check), and the check every PDF meets before it is placed in a
// project. PURE: no file, no network, no import; nothing here may import from prompit_server.ts (the layering only points
// DOWN).
//
// The check (pdfActiveContentRefusal) is the media plan's mandatory structural verifier: a PDF is placed only when its
// header and end are a PDF's, it is not encrypted (an encrypted file's object streams cannot be looked into), it holds
// fewer than PDF_SCAN_MAX_OBJECTS objects, and no dictionary anywhere names an active key (PDF_ACTIVE_KEYS: scripts,
// actions that run, launch, submit or fetch, embedded files, rich media, forms that fetch, links). Names are read as a
// PDF reader reads them (#xx escapes decoded), outside strings, comments and stream data, and inside every compressed
// object stream, which is inflated under a cap (a decompression bomb is stopped at the cap, never held whole). The same
// block of code is in prompit_writer.ts, which runs it again inside the sandbox before the rename: a test holds the two
// copies byte-identical.

// >>> PDF SCAN (shared with prompit_writer.ts; a test holds the two copies byte-identical)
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

export { pdfActiveContentRefusal, pdfInflateCapped, PDF_ACTIVE_KEYS, PDF_SCAN_MAX_OBJECTS };

/* ---- PDFs PROMPIT writes from Markdown (the media plan's Wave 2, `"as": "pdf"`) ------------------------------------------
 *
 * Safe by construction, as prompit_office.ts's Word and PowerPoint files are: the file holds a catalog, its pages, an info
 * dictionary with a title and a producer, the four standard fonts by name (nothing embedded) and Flate-packed page
 * contents of text, lines and grey boxes, and nothing else: no action, no link, no form, no script, no attachment, no
 * picture. Every word of the source is drawn as text in a PDF string, its brackets and backslashes escaped and every
 * byte outside printable ASCII written as an octal escape, so a source cannot end a string or open an object. A web
 * address stays plain words. The standard fonts draw Windows-1252 (Western European) letters; any other character is
 * drawn as "?" and counted. The same source gives the same bytes. */

/** Helvetica's and Helvetica-Bold's advance widths (1/1000 em) for WinAnsi codes 32 to 255, from PDF.js 6.5.438
 *  src/core/metrics.js (Adobe's Core 14 metrics) by its WinAnsiEncoding names (src/core/encodings.js); Helvetica-Oblique's
 *  are Helvetica's. Courier is 600 throughout. Pinned by a test. */
const HELV_W = "278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,350,556,350,222,556,333,1000,556,556,333,1000,667,333,1000,350,611,350,350,222,222,333,333,350,556,1000,333,1000,500,333,944,350,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500".split(",").map(Number);
const HELVB_W = "278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,350,556,350,278,556,500,1000,556,556,333,1000,667,333,1000,350,611,350,350,278,278,500,500,350,556,1000,333,1000,556,333,944,350,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556".split(",").map(Number);
/** The Unicode character each WinAnsi code from 32 to 255 stands for (Windows-1252; 0 where it stands for none). */
const WIN_UNI = "32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,83,84,85,86,87,88,89,90,91,92,93,94,95,96,97,98,99,100,101,102,103,104,105,106,107,108,109,110,111,112,113,114,115,116,117,118,119,120,121,122,123,124,125,126,127,8364,0,8218,402,8222,8230,8224,8225,710,8240,352,8249,338,0,381,0,0,8216,8217,8220,8221,8226,8211,8212,732,8482,353,8250,339,0,382,376,160,161,162,163,164,165,166,167,168,169,170,171,172,173,174,175,176,177,178,179,180,181,182,183,184,185,186,187,188,189,190,191,192,193,194,195,196,197,198,199,200,201,202,203,204,205,206,207,208,209,210,211,212,213,214,215,216,217,218,219,220,221,222,223,224,225,226,227,228,229,230,231,232,233,234,235,236,237,238,239,240,241,242,243,244,245,246,247,248,249,250,251,252,253,254,255".split(",").map(Number);

/** The most pages and bytes a PDF PROMPIT writes may have. */
export const PDF_WRITE_MAX_PAGES = 200;
export const PDF_WRITE_MAX_BYTES = 16 * 1024 * 1024;
/** US Letter, as the Word file PROMPIT writes, with one-inch margins (points). */
const PAGE_W = 612, PAGE_H = 792, MARGIN = 72, TEXT_W = PAGE_W - 2 * MARGIN, TOP = PAGE_H - MARGIN, BOTTOM = MARGIN;

type Face = "R" | "B" | "I" | "C";
const FONT_OF: Record<Face, string> = { R: "F1", B: "F2", I: "F3", C: "F4" };
const BASE_FONT: Record<Face, string> = { R: "Helvetica", B: "Helvetica-Bold", I: "Helvetica-Oblique", C: "Courier" };

const UNI_TO_WIN = new Map<number, number>();
WIN_UNI.forEach((u, i) => { if (u && i + 32 !== 127) UNI_TO_WIN.set(u, i + 32); });
/** A few characters models write that Windows-1252 has no letter for, drawn as the plain characters nearest them. */
const NEAREST: Record<number, string> = { 0x2192: "->", 0x2190: "<-", 0x21d2: "=>", 0x2264: "<=", 0x2265: ">=", 0x2260: "!=", 0x2010: "-", 0x2011: "-", 0x2212: "-", 0x2002: " ", 0x2003: " ", 0x2009: " ", 0x202f: " " };

/** What the writer counts as it goes: the characters it drew as "?". */
interface Tally { replaced: number }

/** A piece of text as WinAnsi codes. Line breaks and other controls are dropped (the caller splits lines first). */
function winCodes(s: string, tally: Tally): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const u = ch.codePointAt(0)!;
    if (u < 32 || u === 127) continue;
    const c = UNI_TO_WIN.get(u);
    if (c !== undefined) { out.push(c); continue; }
    const near = NEAREST[u];
    if (near !== undefined) { for (const x of near) out.push(x.charCodeAt(0)); continue; }
    // A character outside the Basic Multilingual Plane is one code point here, so one "?".
    out.push(63);
    tally.replaced++;
  }
  return out;
}
/** Width in points of `codes` in `face` at `size`. */
function widthOf(codes: number[], face: Face, size: number): number {
  if (face === "C") return codes.length * 600 * size / 1000;
  const t = face === "B" ? HELVB_W : HELV_W;
  let w = 0;
  for (const c of codes) w += t[c - 32] ?? 600;
  return w * size / 1000;
}
/** A PDF literal string of WinAnsi codes: ( ) \ escaped, every byte outside printable ASCII as \ooo. */
function pdfString(codes: number[]): string {
  let s = "(";
  for (const c of codes) {
    if (c === 0x28 || c === 0x29 || c === 0x5c) s += "\\" + String.fromCharCode(c);
    else if (c < 32 || c > 126) s += "\\" + c.toString(8).padStart(3, "0");
    else s += String.fromCharCode(c);
  }
  return s + ")";
}
/** A number as PDF writes it: at most two decimals, no exponent. */
const num = (n: number): string => (Math.round(n * 100) / 100).toString();

/** A link in Markdown, [words](address): its words and its address, as plain text (prompit_office.ts unlink). */
const unlinkMd = (s: string): string => s.replace(/\[([^\]\n]*)\]\(([^)\s]*)\)/g, (_m, t: string, u: string) => u ? `${t} (${u})` : t);
/** A line's words as runs: `code` first, then **bold** and *italic* as prompit_office.ts reads them. */
function inlineRuns(line: string): { face: Face; text: string }[] {
  const out: { face: Face; text: string }[] = [];
  const s = unlinkMd(line);
  let at = 0;
  const plain = (t: string) => {
    let k = 0;
    for (const m of t.matchAll(/\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=[^\s*])([^*]*?[^\s*])\*/g)) {
      if (m.index! > k) out.push({ face: "R", text: t.slice(k, m.index) });
      out.push(m[1] !== undefined ? { face: "B", text: m[1] } : { face: "I", text: m[2] });
      k = m.index! + m[0].length;
    }
    if (k < t.length) out.push({ face: "R", text: t.slice(k) });
  };
  for (const m of s.matchAll(/`([^`\n]+)`/g)) {
    plain(s.slice(at, m.index));
    out.push({ face: "C", text: m[1] });
    at = m.index! + m[0].length;
  }
  plain(s.slice(at));
  return out.filter((r) => r.text !== "");
}

type Seg = { face: Face; codes: number[] };
type Line = { segs: Seg[]; width: number };
/** Runs set into lines no wider than `width` at `size`: words kept whole where they fit, a word wider than a line cut
 *  where it must be. Spaces are one space wherever the source had any. */
function setLines(runs: { face: Face; text: string }[], size: number, width: number, tally: Tally): Line[] {
  const words: { face: Face; codes: number[]; space: boolean }[] = [];
  for (const r of runs) {
    for (const t of r.text.match(/\s+|\S+/g) ?? []) {
      if (/^\s+$/.test(t)) { if (words.length && !words[words.length - 1].space) words.push({ face: r.face, codes: [32], space: true }); continue; }
      const codes = winCodes(t, tally);
      if (codes.length) words.push({ face: r.face, codes, space: false });
    }
  }
  const lines: Line[] = [];
  let cur: Seg[] = [], w = 0, pendingSpace: Seg | null = null;
  const push = (seg: Seg) => {
    const last = cur[cur.length - 1];
    if (last && last.face === seg.face) last.codes.push(...seg.codes); else cur.push({ face: seg.face, codes: [...seg.codes] });
  };
  const flush = () => { if (cur.length) lines.push({ segs: cur, width: w }); cur = []; w = 0; pendingSpace = null; };
  for (const x of words) {
    if (x.space) { if (cur.length) pendingSpace = { face: x.face, codes: [32] }; continue; }
    const ww = widthOf(x.codes, x.face, size);
    const sw = pendingSpace ? widthOf([32], pendingSpace.face, size) : 0;
    if (cur.length && w + sw + ww <= width) {
      if (pendingSpace) push(pendingSpace);
      push({ face: x.face, codes: x.codes });
      w += sw + ww;
      pendingSpace = null;
      continue;
    }
    if (cur.length) flush();
    if (ww <= width) { push({ face: x.face, codes: x.codes }); w = ww; continue; }
    // Wider than a line: cut, a character at a time.
    let piece: number[] = [], pw = 0;
    for (const c of x.codes) {
      const cw = widthOf([c], x.face, size);
      if (piece.length && pw + cw > width) { push({ face: x.face, codes: piece }); w = pw; flush(); piece = []; pw = 0; }
      piece.push(c); pw += cw;
    }
    if (piece.length) { push({ face: x.face, codes: piece }); w = pw; }
  }
  flush();
  return lines;
}

/** A block of the source. */
type Block =
  | { t: "h"; level: number; text: string }
  | { t: "p"; text: string; quote: boolean }
  | { t: "li"; level: number; marker: string; text: string }
  | { t: "code"; lines: string[] }
  | { t: "table"; rows: string[][]; head: boolean }
  | { t: "hr" }
  | { t: "break" }
  | { t: "gap" };

const tableLine = (l: string) => /^\s*\|.*\|\s*$/.test(l);
const tableCells = (l: string): string[] => l.trim().slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const ruleRow = (cells: string[]) => cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));

/** The source's blocks: # to ###### headings, paragraphs, > quotes, - * + bullets (indented by 2 spaces a level, three
 *  levels), 1. or 1) numbered items (a list counts on from its first item's number), fenced code, pipe tables (a rule
 *  row under the first makes it a header), --- rules, and a page break: a line <!-- pagebreak --> or a form feed. */
function blocksOf(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let para: string[] = [], quote = false;
  const flush = () => { if (para.length) out.push({ t: "p", text: para.join(" "), quote }); para = []; quote = false; };
  const counters: number[] = [];
  let lastWasNumbered = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(l);
    if (fence) {
      flush();
      const body: string[] = [];
      const mark = fence[1][0], len = fence[1].length;
      i++;
      while (i < lines.length) {
        const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
        if (close && close[1][0] === mark && close[1].length >= len) break;
        body.push(lines[i]);
        i++;
      }
      out.push({ t: "code", lines: body });
      lastWasNumbered = false;
      continue;
    }
    if (/^\s*<!--\s*page\s*-?\s*break\s*-->\s*$/i.test(l) || l.trim() === "\f") { flush(); out.push({ t: "break" }); lastWasNumbered = false; continue; }
    if (!l.trim()) { flush(); if (out.length && out[out.length - 1].t !== "gap") out.push({ t: "gap" }); lastWasNumbered = false; continue; }
    if (/^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(l)) { flush(); out.push({ t: "hr" }); lastWasNumbered = false; continue; }
    const h = /^[ \t]{0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(l);
    if (h) { flush(); out.push({ t: "h", level: h[1].length, text: h[2] }); lastWasNumbered = false; continue; }
    const b = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(l);
    if (b) {
      flush();
      out.push({ t: "li", level: Math.min(2, Math.floor(b[1].replace(/\t/g, "  ").length / 2)), marker: "\u2022", text: b[2] });
      lastWasNumbered = false;
      continue;
    }
    const n = /^([ \t]*)(\d{1,9})[.)][ \t]+(.*)$/.exec(l);
    if (n) {
      flush();
      const level = Math.min(2, Math.floor(n[1].replace(/\t/g, "  ").length / 2));
      if (!lastWasNumbered) counters.length = 0;
      counters.length = Math.min(counters.length, level + 1);
      counters[level] = counters[level] === undefined ? Number(n[2]) : counters[level] + 1;
      out.push({ t: "li", level, marker: `${counters[level]}.`, text: n[3] });
      lastWasNumbered = true;
      continue;
    }
    if (tableLine(l)) {
      flush();
      const rows: string[][] = [];
      let head = false;
      while (i < lines.length && tableLine(lines[i])) {
        const c = tableCells(lines[i]);
        if (ruleRow(c)) { if (rows.length === 1) head = true; } else rows.push(c);
        i++;
      }
      i--;
      if (rows.length) out.push({ t: "table", rows, head });
      lastWasNumbered = false;
      continue;
    }
    const q = /^[ \t]{0,3}>[ \t]?(.*)$/.exec(l);
    if (q) { if (para.length && !quote) flush(); quote = true; if (q[1].trim()) para.push(q[1].trim()); continue; }
    if (quote) flush();
    para.push(l.trim());
    lastWasNumbered = false;
  }
  flush();
  return out;
}

class PageFull extends Error {}

/** Pages of PDF drawing operators for the blocks, set as PROMPIT's Word file sets them. */
function drawPages(blocks: Block[], tally: Tally): string[][] {
  const pages: string[][] = [];
  let ops: string[] = [];
  let y = TOP;
  const newPage = () => {
    if (pages.length >= PDF_WRITE_MAX_PAGES) throw new PageFull();
    ops = []; pages.push(ops); y = TOP;
  };
  newPage();
  const room = (h: number) => { if (y - h < BOTTOM && y < TOP) newPage(); };
  const text = (line: Line, x: number, size: number) => {
    let s = `BT ${num(x)} ${num(y - size)} Td`;
    for (const seg of line.segs) s += ` /${FONT_OF[seg.face]} ${num(size)} Tf ${pdfString(seg.codes)} Tj`;
    ops.push(s + " ET");
  };
  const lead = (size: number) => size * 1.36;
  const lines = (ls: Line[], x: number, size: number) => {
    for (const l of ls) { room(lead(size)); text(l, x, size); y -= lead(size); }
  };
  const HEAD = [0, 20, 16, 13, 12, 11, 11];
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    if (b.t === "gap") { y -= 6; continue; }
    if (b.t === "break") { if (y < TOP) newPage(); continue; }
    if (b.t === "hr") { room(14); y -= 7; ops.push(`0.6 G 0.75 w ${MARGIN} ${num(y)} m ${MARGIN + TEXT_W} ${num(y)} l S 0 G`); y -= 7; continue; }
    if (b.t === "h") {
      const size = HEAD[b.level];
      const ls = setLines(inlineRuns(b.text).map((r) => ({ face: r.face === "C" ? "C" as Face : "B" as Face, text: r.text })), size, TEXT_W, tally);
      if (y < TOP) y -= size * 0.6;
      // A heading is kept with two lines of what follows it.
      room(ls.length * lead(size) + 2 * lead(11));
      lines(ls, MARGIN, size);
      y -= 4;
      continue;
    }
    if (b.t === "p") {
      const x = b.quote ? MARGIN + 18 : MARGIN;
      const runs = inlineRuns(b.text).map((r) => b.quote && r.face === "R" ? { face: "I" as Face, text: r.text } : r);
      const ls = setLines(runs, 11, TEXT_W - (x - MARGIN), tally);
      const top = y, onPage = pages.length;
      lines(ls, x, 11);
      // A quote's bar, on the page it ends on (from the top of that page when it began on another).
      if (b.quote && ls.length) ops.push(`0.7 G 2 w ${MARGIN + 6} ${num(pages.length === onPage ? top : TOP)} m ${MARGIN + 6} ${num(y)} l S 0 G`);
      y -= 4;
      continue;
    }
    if (b.t === "li") {
      const indent = MARGIN + 18 * b.level;
      const mk = winCodes(b.marker, tally);
      const mw = Math.max(16, widthOf(mk, "R", 11) + 6);
      const ls = setLines(inlineRuns(b.text), 11, TEXT_W - (indent - MARGIN) - mw, tally);
      room(lead(11));
      text({ segs: [{ face: "R", codes: mk }], width: 0 }, indent, 11);
      lines(ls.length ? ls : [{ segs: [], width: 0 }], indent + mw, 11);
      continue;
    }
    if (b.t === "code") {
      const size = 9, cw = size * 0.6, per = Math.max(1, Math.floor((TEXT_W - 12) / cw)), lh = 12;
      y -= 2;
      const rows: number[][] = [];
      for (const raw of b.lines.length ? b.lines : [""]) {
        const codes = winCodes(raw.replace(/\t/g, "    "), tally);
        if (!codes.length) { rows.push([]); continue; }
        for (let k = 0; k < codes.length; k += per) rows.push(codes.slice(k, k + per));
      }
      for (const r of rows) {
        if (y - lh < BOTTOM && y < TOP) newPage();
        ops.push(`0.94 g ${MARGIN} ${num(y - lh)} ${TEXT_W} ${lh} re f 0 g`);
        if (r.length) ops.push(`BT ${MARGIN + 6} ${num(y - 9)} Td /F4 ${size} Tf ${pdfString(r)} Tj ET`);
        y -= lh;
      }
      y -= 8;
      continue;
    }
    // A table: its columns share the width; a row that would not fit on a page is cut, its last line saying so.
    let widest = 1;
    for (const r of b.rows) if (r.length > widest) widest = r.length;
    const cols = Math.min(12, widest);
    const colW = TEXT_W / cols, size = 10, lh = 13, pad = 4;
    const most = Math.floor((TOP - BOTTOM - 2 * pad) / lh);
    for (const [ri, row] of b.rows.entries()) {
      const cells = Array.from({ length: cols }, (_, k) => k === cols - 1 ? row.slice(k).join(" | ") : row[k] ?? "");
      const set = cells.map((c) => {
        const runs = inlineRuns(c).map((r) => ri === 0 && b.head && r.face === "R" ? { face: "B" as Face, text: r.text } : r);
        const ls = setLines(runs, size, colW - 2 * pad, tally);
        return ls.length > most ? [...ls.slice(0, most - 1), { segs: [{ face: "R" as Face, codes: winCodes("\u2026", tally) }], width: 0 }] : ls;
      });
      const h = Math.max(1, ...set.map((s) => s.length)) * lh + 2 * pad;
      if (y - h < BOTTOM && y < TOP) newPage();
      ops.push(`0.6 G 0.5 w`);
      for (let k = 0; k < cols; k++) ops.push(`${num(MARGIN + k * colW)} ${num(y - h)} ${num(colW)} ${num(h)} re S`);
      ops.push("0 G");
      const top = y;
      set.forEach((ls, k) => {
        y = top - pad;
        for (const l of ls) { text(l, MARGIN + k * colW + pad, size); y -= lh; }
      });
      y = top - h;
    }
    y -= 8;
  }
  return pages;
}

/** zlib (FlateDecode) bytes of `b`. */
async function deflate(b: Uint8Array): Promise<Uint8Array> {
  const r = new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(r).arrayBuffer());
}
/** A text string for the info dictionary: UTF-16BE with its mark, in hex, so nothing in it is read as syntax. */
function pdfTextString(s: string): string {
  let h = "<FEFF";
  for (let i = 0; i < s.length; i++) h += s.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0");
  return h + ">";
}

/** A PDF of the Markdown `src`, titled `title` (the source's file name), with its page count and how many characters it
 *  drew as "?"; or why there is none: no words, more than PDF_WRITE_MAX_PAGES pages, or more than PDF_WRITE_MAX_BYTES. */
/** The media plan's Wave 3 (3D): a one-page PDF of one picture, `w` x `h` pixels of 8-bit RGB already deflated (zlib,
 *  as FlateDecode reads it), drawn at 96 pixels an inch (0.75 pt a pixel). PROMPIT never inflates the picture here: it is
 *  laid in as given, and the sandboxed writer's PDF SCAN checks the file whole before it is placed. PURE. */
export function pictureToPdf(w: number, h: number, zlibRgb: Uint8Array): Uint8Array | { error: string } {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || w > 4096 || h > 4096) return { error: "the picture's size is not one PROMPIT writes" };
  if (zlibRgb.length < 2 || (zlibRgb[0] & 0x0f) !== 8 || ((zlibRgb[0] << 8) | zlibRgb[1]) % 31 !== 0) return { error: "the picture's data is not zlib" };
  const te = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const offsets: number[] = [];
  const add = (b: Uint8Array) => { chunks.push(b); size += b.length; };
  const obj = (id: number, body: string) => { offsets[id] = size; add(te.encode(`${id} 0 obj\n${body}\nendobj\n`)); };
  const pw = num(w * 0.75), ph = num(h * 0.75);
  add(new Uint8Array([...te.encode("%PDF-1.7\n%"), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  offsets[4] = size;
  add(te.encode(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${zlibRgb.length} >>\nstream\n`));
  add(zlibRgb);
  add(te.encode("\nendstream\nendobj\n"));
  const draw = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
  offsets[5] = size;
  add(te.encode(`5 0 obj\n<< /Length ${draw.length} >>\nstream\n${draw}\nendstream\nendobj\n`));
  const xref = size;
  let table = "xref\n0 6\n0000000000 65535 f \n";
  for (let id = 1; id < 6; id++) table += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  add(te.encode(`${table}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export async function markdownToPdf(src: string, title: string): Promise<{ bytes: Uint8Array; pages: number; replaced: number } | { error: string }> {
  // deno-lint-ignore no-control-regex
  if (!src.replace(/[\u0000-\u0020\u007f]/g, "").trim()) return { error: "it holds no words to write" };
  const tally: Tally = { replaced: 0 };
  let pages: string[][];
  try { pages = drawPages(blocksOf(src), tally); } catch (e) {
    if (e instanceof PageFull) return { error: `it makes more than ${PDF_WRITE_MAX_PAGES} pages, the most PROMPIT writes` };
    throw e;
  }
  const n = pages.length;
  pages.forEach((ops, i) => {
    const label = winCodes(`${i + 1} / ${n}`, tally);
    ops.push(`0.4 g BT ${num((PAGE_W - widthOf(label, "R", 9)) / 2)} 40 Td /F1 9 Tf ${pdfString(label)} Tj ET 0 g`);
  });
  const te = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const offsets: number[] = [];
  const add = (b: Uint8Array) => { chunks.push(b); size += b.length; };
  const obj = (id: number, body: string) => { offsets[id] = size; add(te.encode(`${id} 0 obj\n${body}\nendobj\n`)); };
  // The header, then a comment of four bytes above 127, as the standard asks of a file that holds binary data.
  add(new Uint8Array([...te.encode("%PDF-1.7\n%"), 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const pageId = (i: number) => 8 + 2 * i;
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(" ")}] /Count ${n} >>`);
  obj(3, `<< /Title ${pdfTextString(title.slice(0, 200))} /Producer (PROMPIT) >>`);
  (["R", "B", "I", "C"] as Face[]).forEach((f, k) => obj(4 + k, `<< /Type /Font /Subtype /Type1 /BaseFont /${BASE_FONT[f]} /Encoding /WinAnsiEncoding >>`));
  for (let i = 0; i < n; i++) {
    obj(pageId(i), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R /F4 7 0 R >> >> /Contents ${pageId(i) + 1} 0 R >>`);
    const packed = await deflate(te.encode(pages[i].join("\n")));
    offsets[pageId(i) + 1] = size;
    add(te.encode(`${pageId(i) + 1} 0 obj\n<< /Length ${packed.length} /Filter /FlateDecode >>\nstream\n`));
    add(packed);
    add(te.encode("\nendstream\nendobj\n"));
    if (size > PDF_WRITE_MAX_BYTES) return { error: `it makes a PDF of more than ${PDF_WRITE_MAX_BYTES / 1024 / 1024} MB, the most PROMPIT writes` };
  }
  const count = pageId(n);
  const xref = size;
  let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (let id = 1; id < count; id++) table += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  add(te.encode(`${table}trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  if (size > PDF_WRITE_MAX_BYTES) return { error: `it makes a PDF of more than ${PDF_WRITE_MAX_BYTES / 1024 / 1024} MB, the most PROMPIT writes` };
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return { bytes: out, pages: n, replaced: tally.replaced };
}
