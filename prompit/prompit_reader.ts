/**
 * PROMPIT reader — the runtime-enforced half of a loop's reads (next version: the read wall, part 2).
 *
 * This file is never run by hand. PROMPIT starts it once per read, with permissions scoped to one project folder and
 * no write at all:
 *
 *   deno run --no-prompt --allow-read=<root> [--deny-read=<the scripts' deny list>] \
 *            --deny-net --deny-run --deny-env --deny-sys --deny-ffi prompit_reader.ts
 *
 * Why it exists: PROMPIT's server runs with unscoped --allow-read, so until now a model's read happened in a process
 * that could read the whole disk, and only PROMPIT's own code kept it inside the project. Here the RUNTIME refuses a
 * path that leaves the project or names a file on the deny list (NotCapable), whatever any check believed.
 *
 * It speaks one JSON request on stdin, one JSON answer on stdout. It holds no state between invocations and can be
 * stopped at any point without consequence. It imports nothing, as prompit_writer.ts imports nothing.
 *
 * A `list` reader is started WITHOUT the deny list (W3): a listing shows the names, sizes and times of fenced files, as it
 * always has, and the list guards their contents. `text`, `bytes`, `digest` and `search` readers are started with it.
 *
 * The checks below are a SECOND line of defence and trust none of the server's: the path joined to the root is inside
 * it lexically and by its real path, no part of it is a link (PROMPIT hands over the real path, so a link here means
 * the two disagree), and it is not a credential name. The project's own `deny-read:` and `canary:` patterns are not
 * matched here: the deny list enforces them at the runtime, and a second matcher would be one more thing to drift.
 *
 * A `digest` (next version: the outbox's pictures and videos) answers a file's size, its SHA-256 and its first
 * DIGEST_HEAD_BYTES bytes, and never its content: the outbox's video check needs no more, and a 50 MB video then never
 * crosses into PROMPIT's process. It is started with the deny list, as `text` and `bytes` are. Asked with `pdf` (the media
 * plan's Wave 2, a .pdf the outbox sends), it also answers what the PDF check found in those very bytes (null: nothing).
 *
 * A `piece` (Planning's ruling R1, a speech file that goes by the operator's rule) answers at most PIECE_MAX_BYTES of a
 * file's bytes from a given byte, with the file's size, after digest's own steps. PROMPIT asks the pieces in order after a
 * digest and keeps the bytes only if what it put together hashes to the digest's SHA-256, so a file larger than one reply
 * still crosses only through this reader, and no reply is larger than a 4 MiB image's. Started with the deny list.
 *
 * A `stage` (the media plan, Wave 0.2) copies ONE file into a job's scratch folder for a parser that runs walled off, and
 * answers its size and SHA-256, never its content. It is the one request started with a write grant: --allow-write naming
 * that folder alone. Started with the deny list, as `digest` is; a file with a second name (a hard link) is refused.
 *
 * A file's text and an image's bytes come back as base64, so the answer's size is known before it is sent: a
 * 5,000,000-byte text is at most 6,666,668 characters and a 4 MiB image 5,592,408, both under the server's reply cap.
 * JSON escaping of a text (a control character as \u00XX) could otherwise have made one six times its size.
 */

type SearchFile = { rel: string; tag: "read" | "sensitive" | "binary" | "gone" | "view"; view?: string; size?: number };
type SearchLimits = { maxHits: number; maxChars: number; maxTotal: number; maxFile: number; lineCap: number };

type Req =
  | { op: "text"; root: string; rel: string; maxBytes: number }
  | { op: "bytes"; root: string; rel: string; maxBytes: number }
  | { op: "list"; root: string; rel: string; cap: number; locale?: unknown }
  | { op: "search"; root: string; needle: string; files: SearchFile[]; limits: SearchLimits; regex?: boolean }
  | { op: "digest"; root: string; rel: string; maxBytes: number; pdf?: boolean }
  | { op: "piece"; root: string; rel: string; at: number; maxBytes: number }
  | { op: "stage"; root: string; rel: string; maxBytes: number; dir: string; out: string };

/** Which check refused: this file's own (lexical, link, outside, credential) or the runtime's (NotCapable). */
type Layer = "lexical" | "link" | "outside" | "credential" | "runtime";
type Refusal = { ok: false; error: string; refused: Layer; boundary: true };
type Failure = { ok: false; error: string; missing?: true; notFile?: true; tooLarge?: true; listFailed?: true; empty?: true; changed?: true; linked?: true };

/** The server's SENSITIVE_FILE_RE (prompit_paths.ts), this file's own copy: a test pins the two equal. */
const SENSITIVE_FILE_RE =
  /(^|\/)(\.env(\..+)?|\.envrc|\.npmrc|\.netrc|_netrc|\.pgpass|\.htpasswd|\.git-credentials|credentials|id_rsa|id_dsa|id_ecdsa|id_ed25519|secrets\.json|prompit_secrets\.json|codit_secrets\.json|courier\.json|\.git\/(?:[^/]+\/)*config|credentials\.json|client_secret[^/]*\.json|\.pypirc|\.docker\/config\.json|\.kube\/config)$|\.(pem|key|p12|pfx|jks|keystore|asc|gpg|kdbx|tfvars|tfvars\.json|tfstate|tfstate\.backup)$/i;

const READER_IS_WIN = Deno.build.os === "windows";

/** True when the runtime, not this code, refused: the kernel-level word for "that permission was not granted". */
function isRuntimeRefusal(e: unknown): boolean {
  return (e as Error)?.name === "NotCapable";
}

/** Segment rules, mirroring the write worker's (prompit_writer.ts safeSegment). */
function safeSegment(seg: string): boolean {
  if (seg === "" || seg === "." || seg === "..") return false;
  if (seg.includes(":")) return false;
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(seg)) return false;
  if (READER_IS_WIN) {
    if (/[<>"|?*]/.test(seg)) return false;
    if (/[. ]$/.test(seg)) return false;
    if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(seg)) return false;
    // An 8.3 short name aliases a long one, and the deny list names the long one: refused outright here, as the writer
    // refuses it.
    if (/^[^\\/]{1,6}~[0-9]+(\.[^.\\/]{0,3})?$/.test(seg)) return false;
  }
  return true;
}

function joinPath(a: string, b: string): string {
  const sep = READER_IS_WIN ? "\\" : "/";
  return a.replace(/[\\/]+$/, "") + sep + b;
}

function normAbs(p: string): string {
  let out = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (READER_IS_WIN) out = out.toLowerCase();
  return out;
}

/** The segments of `rel` below the root, or null when it is not a path inside it as spelled: absolute, a drive, a
 *  scheme, `..`, or a segment no file of PROMPIT's may have. `""` is the root itself, where `allowRoot`. */
function segmentsOf(rel: string, allowRoot: boolean): string[] | null {
  const raw = String(rel ?? "");
  if (/^[\\/]/.test(raw)) return null;
  if (/^[a-z]+:/i.test(raw)) return null;
  const parts = raw.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length) return allowRoot ? [] : null;
  for (const seg of parts) if (!safeSegment(seg)) return null;
  return parts;
}

const refusal = (refused: Layer, error: string): Refusal => ({ ok: false, error, refused, boundary: true });

/**
 * The reader's own checks, before anything is opened. Returns the absolute path, a refusal, or a failure for a path
 * that is not there. `seen` remembers folders already found plain within one request (a search asks many files under
 * the same ones).
 */
/** Small pure glob matcher for in-worker `fences` enforcement (audit S4 defense-in-depth when --deny-read degrades). */
function readerGlobRe(pat: string): RegExp {
  const norm = pat.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i];
    if (c === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (/[.+^${}()|[\]\\]/.test(c)) re += "\\" + c;
    else re += c;
  }
  return new RegExp(re + "$", Deno.build.os === "windows" || Deno.build.os === "darwin" ? "i" : "");
}

function matchesFence(rel: string, fences?: string[]): boolean {
  if (!Array.isArray(fences) || !fences.length) return false;
  const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
  for (const pat of fences) {
    if (typeof pat !== "string" || !pat) continue;
    try { if (readerGlobRe(pat).test(clean)) return true; } catch { /* ignore */ }
  }
  return false;
}

let activeFences: string[] | undefined;

function checked(root: string, rel: string, opts: { allowRoot?: boolean; nameCheck?: boolean; seen?: Set<string> } = {}): { abs: string } | Refusal | Failure {
  const parts = segmentsOf(rel, opts.allowRoot === true);
  if (!parts) return refusal("lexical", `${rel} is not a path inside the project`);
  let abs = root;
  for (const seg of parts) abs = joinPath(abs, seg);
  const r = normAbs(root), a = normAbs(abs);
  if (a !== r && !a.startsWith(r + "/")) return refusal("lexical", `${rel} is not a path inside the project`);
  if (opts.nameCheck && SENSITIVE_FILE_RE.test(parts.join("/"))) return refusal("credential", `${rel} holds credentials`);
  // Audit S4: the trash, by the reader's own name check too (a file's, a digest's, a search's and a list's read), as a
  // second check behind the server's: what an assistant deleted stays unread even when that one is not asked.
  if (parts.some((seg) => seg.toLowerCase() === ".prompit_trash")) return refusal("credential", `${rel} is in PROMPIT's trash`);
  if (opts.nameCheck && matchesFence(parts.join("/"), activeFences)) return refusal("runtime", `the reader refused fenced path ${rel}`);
  // No part of the path below the root is a link. PROMPIT resolved the links before it asked, so one here means the two
  // disagree, and it is not followed.
  let p = root;
  for (let i = 0; i < parts.length; i++) {
    p = joinPath(p, parts[i]);
    const folder = i < parts.length - 1;
    if (folder && opts.seen?.has(p)) continue;
    let st: Deno.FileInfo;
    try { st = Deno.lstatSync(p); } catch (e) {
      if (isRuntimeRefusal(e)) return refusal("runtime", `the runtime refused ${rel}`);
      return { ok: false, error: "file not found", missing: true };
    }
    if (st.isSymlink) return refusal("link", `${rel} goes through a link`);
    if (folder) opts.seen?.add(p);
  }
  // And by its real path: inside the root's real path.
  try {
    const realRoot = normAbs(Deno.realPathSync(root)), real = normAbs(Deno.realPathSync(abs));
    if (real !== realRoot && !real.startsWith(realRoot + "/")) return refusal("outside", `${rel} is outside the project by its real path`);
  } catch (e) {
    if (isRuntimeRefusal(e)) return refusal("runtime", `the runtime refused ${rel}`);
    return { ok: false, error: "file not found", missing: true };
  }
  return { abs };
}

/** Bytes as base64, in chunks: one apply() over a large array overflows the stack. */
function toBase64(bytes: Uint8Array): string {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CH)));
  return btoa(s);
}

/** One file's bytes, under the caller's cap: a `text` read (decoded by the server, as Deno.readTextFileSync decodes)
 *  and a `bytes` read alike. */
function doFile(req: { root: string; rel: string; maxBytes: number }): { ok: true; b64: string; size: number } | Refusal | Failure {
  const at = checked(req.root, req.rel, { nameCheck: true });
  if (!("abs" in at)) return at;
  let f: Deno.FsFile | null = null;
  try {
    const st = Deno.lstatSync(at.abs);
    if (st.isSymlink) return refusal("link", `${req.rel} goes through a link`);
    if (!st.isFile) return { ok: false, error: "file not found", notFile: true };
    const cap = Math.max(0, Number(req.maxBytes) || 0);
    if (st.size > cap) return { ok: false, error: `file is too large to read (${st.size} bytes, cap ${cap})`, tooLarge: true };
    f = Deno.openSync(at.abs, { read: true });
    const o = f.statSync();
    const same = o.isFile && (st.ino !== null && o.ino !== null ? o.ino === st.ino && o.dev === st.dev : o.size === st.size && o.mtime?.getTime() === st.mtime?.getTime());
    if (!same || o.size !== st.size) return { ok: false, error: "the file changed while it was read", changed: true };
    const bytes = new Uint8Array(st.size);
    let n = 0;
    while (n < bytes.length) {
      const got = f.readSync(bytes.subarray(n));
      if (got === null) break;
      n += got;
    }
    if (n !== bytes.length || f.readSync(new Uint8Array(1)) !== null) {
      return { ok: false, error: `file is too large to read (changed while reading, cap ${cap})`, tooLarge: true };
    }
    return { ok: true, b64: toBase64(bytes), size: n };
  } catch (e) {
    if (isRuntimeRefusal(e)) return refusal("runtime", `the runtime refused ${req.rel}`);
    if ((e as Error)?.name === "NotFound") return { ok: false, error: "file not found", missing: true };
    return { ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  } finally {
    try { f?.close(); } catch { /* closed */ }
  }
}

/** How many of a file's first bytes a `digest` answers: the reader's own constant, never a field of the request, so no
 *  request can make it answer more of a file. A test pins it equal to WEBM_HEAD_BYTES (prompit_images.ts). */
const DIGEST_HEAD_BYTES = 64;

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

/** A file's size, SHA-256 and first DIGEST_HEAD_BYTES bytes, never its content. `checked` as `text` and `bytes` are, then
 *  readOutVideo's own steps (prompit_images.ts) line for line: lstat, a plain file, not empty, within the cap before a
 *  byte is read, then read through the handle that was opened and only if it is the very file lstat saw, to the end. */
async function doDigest(req: Extract<Req, { op: "digest" }>): Promise<{ ok: true; size: number; sha256: string; head: string; pdf?: string | null } | Refusal | Failure> {
  const at = checked(req.root, req.rel, { nameCheck: true });
  if (!("abs" in at)) return at;
  let f: Deno.FsFile | null = null;
  try {
    const st = Deno.lstatSync(at.abs);
    if (st.isSymlink || !st.isFile) return { ok: false, error: "file not found", notFile: true };
    if (st.size === 0) return { ok: false, error: "the file is empty", empty: true };
    const cap = Math.max(0, Number(req.maxBytes) || 0);
    if (st.size > cap) return { ok: false, error: `file is too large to read (${st.size} bytes, cap ${cap})`, tooLarge: true };
    f = Deno.openSync(at.abs, { read: true });
    const o = f.statSync();
    // The inode where the system gives one; else the size and the time, which a link to another file would not share.
    const same = o.isFile && (st.ino !== null && o.ino !== null ? o.ino === st.ino && o.dev === st.dev : o.size === st.size && o.mtime?.getTime() === st.mtime?.getTime());
    if (!same) return { ok: false, error: "the file changed while it was read", changed: true };
    const bytes = new Uint8Array(st.size);
    let n = 0;
    while (n < bytes.length) {
      const got = f.readSync(bytes.subarray(n));
      if (got === null) break;
      n += got;
    }
    if (n !== bytes.length || f.readSync(new Uint8Array(1)) !== null) return { ok: false, error: "the file changed while it was read", changed: true };
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
    // The media plan's Wave 2: a PDF the outbox sends is checked here, on the very bytes hashed, never in PROMPIT's process.
    if (req.pdf === true) return { ok: true, size: bytes.length, sha256, head: toBase64(bytes.subarray(0, DIGEST_HEAD_BYTES)), pdf: await pdfActiveContentRefusal(bytes) };
    return { ok: true, size: bytes.length, sha256, head: toBase64(bytes.subarray(0, DIGEST_HEAD_BYTES)) };
  } catch (e) {
    if (isRuntimeRefusal(e)) return refusal("runtime", `the runtime refused ${req.rel}`);
    if ((e as Error)?.name === "NotFound") return { ok: false, error: "file not found", missing: true };
    return { ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  } finally { try { f?.close(); } catch { /* closed already */ } }
}

/** The most one `piece` answers: the reader's own constant (a test pins it equal to prompit_sandbox.ts
 *  READER_PIECE_MAX_BYTES). A request that asks for more is refused, never cut down: the asker has it wrong. */
const PIECE_MAX_BYTES = 4 * 1024 * 1024;

/** Up to `maxBytes` of a file's bytes from byte `at`, with its size. `checked` as `digest` is, then digest's steps: lstat,
 *  a plain file, not empty, the very file lstat saw opened; then `at` inside it, and the piece read to its full length. */
function doPiece(req: Extract<Req, { op: "piece" }>): { ok: true; b64: string; size: number; at: number } | Refusal | Failure {
  const at = checked(req.root, req.rel, { nameCheck: true });
  if (!("abs" in at)) return at;
  const max = req.maxBytes, from = req.at;
  if (!Number.isSafeInteger(max) || max < 1 || max > PIECE_MAX_BYTES) return { ok: false, error: `a piece is 1 to ${PIECE_MAX_BYTES} bytes` };
  if (!Number.isSafeInteger(from) || from < 0) return { ok: false, error: "a piece starts at a byte of the file" };
  let f: Deno.FsFile | null = null;
  try {
    const st = Deno.lstatSync(at.abs);
    if (st.isSymlink || !st.isFile) return { ok: false, error: "file not found", notFile: true };
    if (st.size === 0) return { ok: false, error: "the file is empty", empty: true };
    if (from >= st.size) return { ok: false, error: `a piece starts past the file's end (${st.size} bytes)` };
    f = Deno.openSync(at.abs, { read: true });
    const o = f.statSync();
    const same = o.isFile && (st.ino !== null && o.ino !== null ? o.ino === st.ino && o.dev === st.dev : o.size === st.size && o.mtime?.getTime() === st.mtime?.getTime());
    if (!same || o.size !== st.size) return { ok: false, error: "the file changed while it was read", changed: true };
    f.seekSync(from, Deno.SeekMode.Start);
    const bytes = new Uint8Array(Math.min(max, st.size - from));
    let n = 0;
    while (n < bytes.length) {
      const got = f.readSync(bytes.subarray(n));
      if (got === null) break;
      n += got;
    }
    if (n !== bytes.length) return { ok: false, error: "the file changed while it was read", changed: true };
    return { ok: true, b64: toBase64(bytes), size: st.size, at: from };
  } catch (e) {
    if (isRuntimeRefusal(e)) return refusal("runtime", `the runtime refused ${req.rel}`);
    if ((e as Error)?.name === "NotFound") return { ok: false, error: "file not found", missing: true };
    return { ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  } finally { try { f?.close(); } catch { /* closed already */ } }
}

/** The names a `stage` may give its copy: the reader's own pattern, never a path (a test pins it equal to
 *  prompit_sandbox.ts STAGE_NAME_RE). */
const STAGE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,40}\.[a-z0-9]{1,5}$/;
/** The most a `stage` copies, whatever the request asks: the reader's own constant (a test pins it equal to
 *  prompit_sandbox.ts STAGE_MAX_BYTES). */
const STAGE_MAX_BYTES = 256 * 1024 * 1024;

/** The media plan's Wave 0.2: copy ONE file of the project, unread by PROMPIT's own process, into a job's scratch folder
 *  `dir` under the name `out`, for a parser that runs walled off (a --deny-all child or the browser's encode page). This
 *  reader is started for it with --allow-write naming `dir` alone. `checked` as `digest` is, then digest's steps: lstat, a
 *  plain file with one name only (a hard link is a second name of a file some fence may cover by its other one), not empty,
 *  within the cap before a byte is read, and the very file lstat saw opened. The copy is written beside `out` and renamed
 *  over it only when every byte arrived; its SHA-256 comes back. */
async function doStage(req: Extract<Req, { op: "stage" }>): Promise<{ ok: true; size: number; sha256: string } | Refusal | Failure> {
  const at = checked(req.root, req.rel, { nameCheck: true });
  if (!("abs" in at)) return at;
  const dir = String(req.dir ?? ""), out = String(req.out ?? "");
  if (!dir || !(dir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(dir))) return { ok: false, error: "the job's folder is not a full path" };
  if (!STAGE_NAME_RE.test(out)) return { ok: false, error: "the copy's name is not one a stage takes" };
  const nd = normAbs(dir), nr = normAbs(req.root);
  if (nd === nr || nd.startsWith(nr + "/") || nr.startsWith(nd + "/")) return { ok: false, error: "the job's folder and the project overlap" };
  const cap = Math.min(Math.max(0, Number(req.maxBytes) || 0), STAGE_MAX_BYTES);
  let f: Deno.FsFile | null = null, w: Deno.FsFile | null = null, done = false;
  // Written in place under its own name, new (never over one there): the reader may not READ the job's folder, and Deno asks
  // for that to rename or stat a file. A copy cut short is removed again below, which needs only the write.
  const dest = joinPath(dir, out);
  try {
    const st = Deno.lstatSync(at.abs);
    if (st.isSymlink || !st.isFile) return { ok: false, error: "file not found", notFile: true };
    if (st.nlink !== null && st.nlink > 1) return { ok: false, error: `${req.rel} has another name (a hard link), so it is not copied out`, linked: true };
    if (st.size === 0) return { ok: false, error: "the file is empty", empty: true };
    if (st.size > cap) return { ok: false, error: `file is too large to read (${st.size} bytes, cap ${cap})`, tooLarge: true };
    f = Deno.openSync(at.abs, { read: true });
    const o = f.statSync();
    const same = o.isFile && (st.ino !== null && o.ino !== null ? o.ino === st.ino && o.dev === st.dev : o.size === st.size && o.mtime?.getTime() === st.mtime?.getTime());
    if (!same || o.size !== st.size) return { ok: false, error: "the file changed while it was read", changed: true };
    // One buffer of the file's own size, as a digest reads it: read to the end, then written, then hashed.
    const all = new Uint8Array(st.size);
    let n = 0;
    while (n < all.length) {
      const got = f.readSync(all.subarray(n));
      if (got === null) break;
      n += got;
    }
    if (n !== all.length || f.readSync(new Uint8Array(1)) !== null) return { ok: false, error: "the file changed while it was read", changed: true };
    w = Deno.openSync(dest, { write: true, createNew: true });
    for (let put = 0; put < n;) put += w.writeSync(all.subarray(put));
    w.close(); w = null;
    done = true;
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
    return { ok: true, size: n, sha256: Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") };
  } catch (e) {
    if (isRuntimeRefusal(e)) return refusal("runtime", `the runtime refused ${req.rel}`);
    if ((e as Error)?.name === "NotFound") return { ok: false, error: "file not found", missing: true };
    return { ok: false, error: `${(e as Error).name}: ${(e as Error).message}` };
  } finally {
    try { f?.close(); } catch { /* closed already */ }
    try { w?.close(); } catch { /* closed already */ }
    if (!done && w !== null) { try { Deno.removeSync(dest); } catch { /* none left */ } }
  }
}

/** Whether the link at `abs` leads to a place inside the project (W7). MEASURED on Deno 2.9.8: under
 *  --allow-read=<root>, a stat, a read and a folder listing all FOLLOW a link inside the root to a target outside it, and
 *  realPath names that target without asking for any permission. So this is the reader's own rule, the same with and
 *  without a wrap and on every system: it does not report on a target outside the project. A link it cannot resolve is
 *  not followed either. */
function linkStaysInside(root: string, abs: string): boolean {
  try {
    const realRoot = normAbs(Deno.realPathSync(root)), real = normAbs(Deno.realPathSync(abs));
    return real === realRoot || real.startsWith(realRoot + "/");
  } catch {
    return false;
  }
}

/** W9: the server's own sorting locale, taken only when it is 1 to 35 letters, digits and hyphens and the runtime accepts
 *  it; else undefined, which sorts as this process's default. A listing never fails because of it. */
function sortLocale(v: unknown): string | undefined {
  if (typeof v !== "string" || !/^[A-Za-z0-9-]{1,35}$/.test(v)) return undefined;
  try { "a".localeCompare("b", v); return v; } catch { return undefined; }
}

/** One folder's entries, in listFolder's order (folders first, then files, each by localeCompare in the server's locale,
 *  W9: this process starts with a cleared environment, so its own default is not the server's), each file with its
 *  size and modified time while the cap lasts; `omitted` counts the rest. A size or time that cannot be had is null, and
 *  so is one of a link's target outside the project (W7): that entry shows "?" as a broken link does. */
function doList(req: Extract<Req, { op: "list" }>) {
  const at = checked(req.root, req.rel, { allowRoot: true });
  if (!("abs" in at)) return at;
  try {
    const entries = [...Deno.readDirSync(at.abs)];
    const locale = sortLocale(req.locale);
    entries.sort((a, b) => (a.isDirectory === b.isDirectory) ? a.name.localeCompare(b.name, locale) : (a.isDirectory ? -1 : 1));
    const cap = Math.max(0, Number(req.cap) || 0);
    const rows: { n: string; d: boolean; s?: number | null; m?: string | null }[] = [];
    let omitted = 0;
    for (const e of entries) {
      if (rows.length >= cap) { omitted++; continue; }
      if (e.isDirectory) { rows.push({ n: e.name, d: true }); continue; }
      let s: number | null = null, m: string | null = null;
      const p = joinPath(at.abs, e.name);
      try {
        const own = Deno.lstatSync(p);
        if (!own.isSymlink || linkStaysInside(req.root, p)) {
          const st = Deno.statSync(p);
          s = st.size;
          m = st.mtime ? st.mtime.toISOString() : null;
        }
      } catch { /* "?" */ }
      rows.push({ n: e.name, d: false, s, m });
    }
    return { ok: true as const, rows, omitted };
  } catch (e) {
    if (isRuntimeRefusal(e)) return refusal("runtime", `the runtime refused ${req.rel || "."}`);
    return { ok: false as const, error: String(e), listFailed: true as const };
  }
}

/**
 * A literal, case-insensitive search over the files the server walked and judged by name, in its order. The loop is
 * searchProject's (prompit_looptools.ts) line for line: the same ceilings, counted the same way, so the server can
 * write the same answer. `view` is a file the server hands over as the model sees it (the rules file); every other
 * file is opened here, after this file's own checks.
 */
function doSearch(req: Extract<Req, { op: "search" }>) {
  const q = String(req.needle ?? "").toLowerCase();
  // The media plan's Wave 3 (T3): a pattern the server judged safe, case-insensitive, no g flag (no lastIndex to carry).
  let re: RegExp | null = null;
  if (req.regex === true) { try { re = new RegExp(String(req.needle ?? ""), "i"); } catch { return { ok: false as const, error: "the pattern is not a regular expression" }; } }
  const has = (s: string) => re ? re.test(s) : s.toLowerCase().includes(q);
  const L = req.limits;
  const out: string[] = [];
  const refusals: { rel: string; refused: Layer; error: string }[] = [];
  let hits = 0, chars = 0, filesWithHits = 0, truncated = false;
  let scanned = 0, skippedBig = 0, skippedBinary = 0, skippedSensitive = 0;
  let visited = 0, stoppedAtBytes = false;
  const seen = new Set<string>();
  for (const f of req.files) {
    if (hits >= L.maxHits || chars >= L.maxChars) { truncated = true; break; }
    if (scanned >= L.maxTotal) { truncated = true; stoppedAtBytes = true; break; }
    visited++;
    if (f.tag === "sensitive") { skippedSensitive++; continue; }
    if (f.tag === "binary") { skippedBinary++; continue; }
    if (f.tag === "gone") continue;
    let size = 0;
    let body: string;
    if (f.tag === "view") {
      size = Number(f.size) || 0;
      if (size > L.maxFile) { skippedBig++; continue; }
      body = String(f.view ?? "");
    } else {
      const at = checked(req.root, f.rel, { nameCheck: true, seen });
      if (!("abs" in at)) {
        if ("refused" in at) refusals.push({ rel: f.rel, refused: at.refused, error: at.error });
        continue;
      }
      try {
        const st = Deno.statSync(at.abs);
        if (!st.isFile) continue;
        size = st.size;
      } catch (e) {
        if (isRuntimeRefusal(e)) refusals.push({ rel: f.rel, refused: "runtime", error: `the runtime refused ${f.rel}` });
        continue;
      }
      if (size > L.maxFile) { skippedBig++; continue; }
      try { body = Deno.readTextFileSync(at.abs); } catch (e) {
        if (isRuntimeRefusal(e)) refusals.push({ rel: f.rel, refused: "runtime", error: `the runtime refused ${f.rel}` });
        continue;
      }
    }
    scanned += size;
    if (body.indexOf("\n") === -1 && body.length > L.lineCap * 4) continue;
    // A literal search counts the file as before (its text holds the needle); a pattern, at its first matching line.
    if (!re) { if (!body.toLowerCase().includes(q)) continue; filesWithHits++; }
    const lines = body.split("\n");
    let found = !re;
    for (let i = 0; i < lines.length; i++) {
      if (hits >= L.maxHits || chars >= L.maxChars) { truncated = true; break; }
      if (!has(lines[i])) continue;
      if (!found) { found = true; filesWithHits++; }
      const text = lines[i].length > L.lineCap ? lines[i].slice(0, L.lineCap) + "…" : lines[i];
      const line = `${f.rel}:${i + 1}: ${text.trim()}`;
      out.push(line);
      hits++; chars += line.length + 1;
    }
  }
  return { ok: true as const, out, hits, filesWithHits, truncated, visited, stoppedAtBytes, skippedBig, skippedBinary, skippedSensitive, refusals };
}

async function main(): Promise<void> {
  const raw = await new Response(Deno.stdin.readable).text();
  let req: Req;
  try {
    req = JSON.parse(raw);
  } catch {
    console.log(JSON.stringify({ ok: false, error: "bad request" }));
    return;
  }
  try {
    const rawFences = (req as unknown as { fences?: unknown }).fences;
    activeFences = Array.isArray(rawFences) ? rawFences.filter((x): x is string => typeof x === "string") : undefined;
    if (!req || typeof req !== "object" || typeof req.root !== "string" || !req.root) console.log(JSON.stringify({ ok: false, error: "bad request" }));
    else if (req.op === "text" || req.op === "bytes") console.log(JSON.stringify(doFile(req)));
    else if (req.op === "list") console.log(JSON.stringify(doList(req)));
    else if (req.op === "search") console.log(JSON.stringify(doSearch(req)));
    else if (req.op === "digest") console.log(JSON.stringify(await doDigest(req)));
    else if (req.op === "piece") console.log(JSON.stringify(doPiece(req)));
    else if (req.op === "stage") console.log(JSON.stringify(await doStage(req)));
    else console.log(JSON.stringify({ ok: false, error: "unknown op" }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: `${(e as Error).name}: ${(e as Error).message}` }));
  }
}

if (import.meta.main) await main();
