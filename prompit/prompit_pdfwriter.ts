// prompit_pdfwriter.ts
// PDFs PROMPIT writes itself, and the check every PDF meets before it is placed in a project. PURE: no file, no network,
// no import; nothing here may import from prompit_server.ts (the layering only points DOWN).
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
 *  object streams it holds (their packed bytes and whether they are packed in a way this check reads). */
function pdfScanPass(b: Uint8Array): { names: Set<string>; objects: number; objStms: { data: Uint8Array; flate: boolean }[]; error?: string } {
  const names = new Set<string>();
  const objStms: { data: Uint8Array; flate: boolean }[] = [];
  let objects = 0;
  let i = 0;
  const n = b.length;
  /** The names of the dictionary that closed last at depth 0, and of the one being read. */
  let depth = 0;
  let dictNames: string[] = [];
  let lastDict: string[] = [];
  let lastDictEnd = -1;
  let lengthAt = -1;
  while (i < n) {
    const c = b[i];
    if (c === 0x25) { while (i < n && b[i] !== 0x0a && b[i] !== 0x0d) i++; continue; }                  // % comment
    if (c === 0x28) {                                                                                     // ( string )
      let level = 1; i++;
      while (i < n && level > 0) {
        const x = b[i];
        if (x === 0x5c) { i += 2; continue; }
        if (x === 0x28) level++; else if (x === 0x29) level--;
        i++;
      }
      continue;
    }
    if (c === 0x3c && b[i + 1] === 0x3c) { depth++; if (depth === 1) { dictNames = []; lengthAt = -1; } i += 2; continue; }
    if (c === 0x3e && b[i + 1] === 0x3e) {
      if (depth > 0) depth--;
      if (depth === 0) { lastDict = dictNames; lastDictEnd = i + 2; }
      i += 2; continue;
    }
    if (c === 0x3c) { while (i < n && b[i] !== 0x3e) i++; i++; continue; }                               // <hex string>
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
      if (word === "obj") {
        if (++objects > PDF_SCAN_MAX_OBJECTS) return { names, objects, objStms, error: `it holds more than ${PDF_SCAN_MAX_OBJECTS} objects` };
      } else if (word === "stream") {
        // Its data starts after one end of line; its length is the dictionary's direct /Length when that holds, else up to
        // the first "endstream". Either way the data is never read as names.
        let at = j;
        if (b[at] === 0x0d && b[at + 1] === 0x0a) at += 2; else if (b[at] === 0x0a || b[at] === 0x0d) at += 1;
        let len = -1;
        if (lengthAt > 0 && lastDictEnd > 0 && lengthAt < lastDictEnd) {
          const m = /^\s*(\d{1,10})(?!\d)(?!\s+\d+\s+R)/.exec(String.fromCharCode(...b.subarray(lengthAt, Math.min(lengthAt + 32, lastDictEnd))));
          if (m) len = Number(m[1]);
        }
        let end = -1;
        if (len >= 0 && at + len <= n) {
          const tail = String.fromCharCode(...b.subarray(at + len, Math.min(n, at + len + 12)));
          if (/^\s*endstream/.test(tail)) end = at + len;
        }
        if (end < 0) {
          const k = pdfIndexOf(b, "endstream", at);
          if (k < 0) return { names, objects, objStms, error: "a stream has no end" };
          end = k;
        }
        const isObjStm = lastDict.some((x, q) => x === "Type" && lastDict[q + 1] === "ObjStm");
        if (isObjStm) {
          const filters = lastDict.filter((x) => x === "FlateDecode" || x === "Fl" || x === "LZWDecode" || x === "ASCIIHexDecode" || x === "ASCII85Decode" || x === "RunLengthDecode" || x === "Crypt" || x === "DecodeParms");
          objStms.push({ data: b.subarray(at, end), flate: filters.length === 1 && (filters[0] === "FlateDecode" || filters[0] === "Fl") });
        }
        lastDict = []; lastDictEnd = -1; lengthAt = -1;
        i = end + 9;
        continue;
      }
      i = j; continue;
    }
    i++;
  }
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
  const first = pdfScanPass(b);
  if (first.error) return first.error;
  const found = new Set(first.names);
  let total = 0;
  for (const s of first.objStms) {
    if (!s.flate) return "it holds an object stream packed in a way PROMPIT does not read";
    const raw = await pdfInflateCapped(s.data, PDF_SCAN_STREAM_MAX);
    if (!raw) return "it holds an object stream that is damaged or too large";
    total += raw.length;
    if (total > PDF_SCAN_TOTAL_MAX) return "its object streams are too large together";
    const inner = pdfScanPass(raw);
    if (inner.error) return inner.error;
    for (const x of inner.names) found.add(x);
  }
  if (found.has("Encrypt")) return "it is encrypted, so what it holds cannot be checked";
  if (found.size) return `it holds what a PDF may not when PROMPIT places it: ${[...found].sort().map((x) => "/" + x).join(", ")}`;
  return null;
}
// <<< PDF SCAN

export { pdfActiveContentRefusal, pdfInflateCapped, PDF_ACTIVE_KEYS, PDF_SCAN_MAX_OBJECTS };
