// prompit_archive.ts
// The media plan's Wave 3 (3E): the ARCHIVE child. It reads ONE staged copy of a .zip, .tar, .tar.gz or .tgz and either
// lists what is inside (names, sizes, and what is wrong with an entry) or hands back ONE entry's text. It never writes a
// file and never extracts anything: an entry is decompressed into memory, under a cap, and only when it is text.
//
// It is never imported by the server; prompit_inspect.ts starts it as its own process, with only what one look needs:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --v8-flags=--max-old-space-size=512
//            --allow-read=<the job's folder> prompit_archive.ts <the staged copy> <the ask, a JSON file beside it>
//
// The ask is {"kind": "zip" | "tar" | "tgz", "read": <an entry's exact name> | null}, written by the parent into the job's
// folder: a name on a command line would be quoted another way on Windows.
//
// No write, net, run, env, ffi or sys access, and it imports nothing. The archive is hostile input. It is said, and an
// entry is never read, when its name climbs out (`..`), is absolute, names a drive, holds a backslash or a control
// character; when it is a link (a symlink or a hard link), a device, encrypted, or an archive inside the archive; when it
// unpacks past AR_MAX_RATIO to one; and when it is over AR_READ_MAX_BYTES. A gzip is unpacked only as far as
// AR_MAX_UNPACKED and AR_MAX_RATIO allow. Zip64 and multi-disk zips are refused, not half read.

/** The caps. A test holds the parent's copies (prompit_inspect.ts) equal to these. */
export const AR_MAX_BYTES = 128 * 1024 * 1024;
export const AR_MAX_LISTED = 500;
export const AR_MAX_ENTRIES = 100_000;
export const AR_READ_MAX_BYTES = 256 * 1024;
export const AR_MAX_RATIO = 100;
/** An entry is judged by its ratio only from this size up. */
export const AR_RATIO_FROM = 1024 * 1024;
export const AR_MAX_UNPACKED = 512 * 1024 * 1024;
export const AR_MAX_NAME = 400;

export interface ArEntry { name: string; size: number; packed: number | null; type: "file" | "dir" | "symlink" | "hardlink" | "other"; flags: string[] }

const NESTED_RE = /\.(zip|jar|war|apk|tar|tgz|gz|bz2|xz|zst|7z|rar|cab|iso|dmg)$/i;

/** What is wrong with an entry's name, or null. */
export function arNameProblem(name: string): string | null {
  if (!name) return "an empty name";
  if (/[\u0000-\u001f\u007f]/.test(name)) return "a control character in its name";
  if (name.includes("\\")) return "a backslash in its name";
  if (name.startsWith("/")) return "an absolute name";
  if (/^[A-Za-z]:/.test(name)) return "a drive in its name";
  if (name.split("/").some((p) => p === "..")) return "a name that climbs out (..)";
  return null;
}

/** An entry's flags, the same for both kinds of archive. */
function flagsOf(name: string, type: ArEntry["type"], size: number, packed: number | null, encrypted = false): string[] {
  const f: string[] = [];
  const bad = arNameProblem(name);
  if (bad) f.push(bad);
  if (type === "symlink") f.push("a symbolic link");
  if (type === "hardlink") f.push("a hard link");
  if (type === "other") f.push("not a file or a folder");
  if (encrypted) f.push("encrypted");
  if (type === "file" && NESTED_RE.test(name)) f.push("an archive inside the archive");
  // The ratio of a bomb: only past AR_RATIO_FROM, since a small file of one repeated character packs past 100 to 1 and
  // is harmless (a read is capped at AR_READ_MAX_BYTES anyway).
  if (type === "file" && packed !== null && packed > 0 && size > AR_RATIO_FROM && size / packed > AR_MAX_RATIO) f.push(`unpacks ${Math.round(size / packed)} to 1`);
  if (type === "file" && packed === 0 && size > 0) f.push("unpacks from nothing");
  return f;
}

const showName = (raw: string) => {
  const t = raw.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "?");
  return t.length > AR_MAX_NAME ? t.slice(0, AR_MAX_NAME).replace(/[\uD800-\uDBFF]$/, "") + "…" : t;
};

/* ---- zip ---- */

const u16 = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32 = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

interface ZipEntry extends ArEntry { method: number; crc: number; local: number; rawName: string }

/** The central directory of a zip, read whole (it is the zip's own list; a local header is read only for an entry asked
 *  for). A comment after the directory is allowed, up to 64 KB, as the format says. */
export function zipEntries(b: Uint8Array): { entries: ZipEntry[]; total: number } {
  if (b.length < 22) throw new Error("too short to be a zip");
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (u32(b, i) === 0x06054b50 && i + 22 + u16(b, i + 20) === b.length) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("no zip directory at its end (not a zip, or cut short)");
  const disk = u16(b, eocd + 4), cdDisk = u16(b, eocd + 6), onDisk = u16(b, eocd + 8), count = u16(b, eocd + 10);
  const cdSize = u32(b, eocd + 12), cdAt = u32(b, eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdAt === 0xffffffff) throw new Error("a zip64 archive, which PROMPIT does not read");
  if (disk !== 0 || cdDisk !== 0 || onDisk !== count) throw new Error("a zip split over several disks, which PROMPIT does not read");
  if (cdAt + cdSize > eocd) throw new Error("the zip's directory points past its end");
  const entries: ZipEntry[] = [];
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const latin = new TextDecoder("latin1");
  let p = cdAt;
  for (let k = 0; k < count; k++) {
    if (k >= AR_MAX_ENTRIES) throw new Error(`over ${AR_MAX_ENTRIES.toLocaleString("en-US")} entries`);
    if (p + 46 > eocd || u32(b, p) !== 0x02014b50) throw new Error(`the zip's directory is broken at entry ${k + 1}`);
    const made = b[p + 5], flags = u16(b, p + 8), method = u16(b, p + 10), crc = u32(b, p + 16);
    const packed = u32(b, p + 20), size = u32(b, p + 24), nl = u16(b, p + 28), xl = u16(b, p + 30), cl = u16(b, p + 32);
    const ext = u32(b, p + 38), local = u32(b, p + 42);
    if (p + 46 + nl + xl + cl > eocd) throw new Error(`the zip's directory is broken at entry ${k + 1}`);
    const nb = b.subarray(p + 46, p + 46 + nl);
    let rawName: string;
    // UTF-8 when it is (flag 11 says so, and many writers use it unflagged), else the bytes one for one.
    try { rawName = utf8.decode(nb); } catch { rawName = latin.decode(nb); }
    if (packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw new Error("a zip64 entry, which PROMPIT does not read");
    // The type: a name ending in / is a folder; made on Unix (3), the mode's file type in the high half of the attributes.
    const mode = made === 3 ? ext >>> 16 : 0;
    const ftype = mode & 0xf000;
    const type: ArEntry["type"] = rawName.endsWith("/") || ftype === 0x4000 ? "dir" : ftype === 0xa000 ? "symlink" : ftype && ftype !== 0x8000 ? "other" : "file";
    entries.push({ name: showName(rawName), rawName, size, packed, type, flags: flagsOf(rawName, type, size, packed, (flags & 1) === 1), method, crc, local });
    p += 46 + nl + xl + cl;
  }
  return { entries, total: count };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A stream's bytes, stopped the moment they pass `cap` (a bomb is never unpacked whole): null then. */
async function capped(stream: ReadableStream<Uint8Array>, cap: number): Promise<Uint8Array | null> {
  const parts: Uint8Array[] = [];
  let n = 0;
  const r = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      n += value.length;
      if (n > cap) { await r.cancel().catch(() => {}); return null; }
      parts.push(value);
    }
  } finally { r.releaseLock(); }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** One zip entry's bytes: stored or deflated, never past its stated size, its CRC checked. */
export async function zipEntryBytes(b: Uint8Array, e: ZipEntry): Promise<Uint8Array> {
  const p = e.local;
  if (p + 30 > b.length || u32(b, p) !== 0x04034b50) throw new Error("its local header is missing");
  const start = p + 30 + u16(b, p + 26) + u16(b, p + 28);
  const packedLen = e.packed ?? 0;
  const end = start + packedLen;
  if (end > b.length) throw new Error("its data runs past the end of the zip");
  if (e.method === 8 && packedLen > Math.max(e.size * 2 + 1024, 65_536)) throw new Error("its compressed data is far larger than its stated size");
  const data = b.slice(start, end);
  let out: Uint8Array | null;
  if (e.method === 0) out = data;
  else if (e.method === 8) {
    let pos = 0;
    const sliced = new ReadableStream<BufferSource>({
      pull(c) {
        if (pos >= data.length) { c.close(); return; }
        const chunk = data.slice(pos, pos + 4096);
        pos += chunk.length;
        c.enqueue(chunk);
      },
    }, { highWaterMark: 0 });
    out = await capped(sliced.pipeThrough(new DecompressionStream("deflate-raw")), e.size).catch(() => { throw new Error("its compressed data is broken"); });
  }
  else throw new Error(`it is compressed a way PROMPIT does not read (method ${e.method})`);
  if (!out) throw new Error("it unpacks past its stated size");
  if (out.length !== e.size) throw new Error("it unpacks to another size than it states");
  if (crc32(out) !== e.crc) throw new Error("its checksum does not match");
  return out;
}

/* ---- tar, plain or gzip'd ---- */

const tarStr = (h: Uint8Array, at: number, len: number) => {
  const s = h.subarray(at, at + len);
  const z = s.indexOf(0);
  return new TextDecoder("utf-8", { fatal: false }).decode(z >= 0 ? s.subarray(0, z) : s);
};
const tarOct = (h: Uint8Array, at: number, len: number): number => {
  if (h[at] & 0x80) throw new Error("a size in binary form, which PROMPIT does not read");
  const t = tarStr(h, at, len).trim();
  if (!/^[0-7]*$/.test(t)) throw new Error("a header with a broken number");
  return t ? parseInt(t, 8) : 0;
};
const tarSumOk = (h: Uint8Array) => {
  let s = 0;
  for (let i = 0; i < 512; i++) s += i >= 148 && i < 156 ? 32 : h[i];
  return s === tarOct(h, 148, 8);
};

/** Bytes in order from a stream, in exact sizes, with a running count. */
class Feed {
  private buf: Uint8Array = new Uint8Array(0);
  private r: ReadableStreamDefaultReader<Uint8Array>;
  done = false;
  taken = 0;
  constructor(s: ReadableStream<Uint8Array>, private cap: number) { this.r = s.getReader(); }
  async take(n: number, keep: boolean): Promise<Uint8Array | null> {
    const parts: Uint8Array[] = [];
    let need = n;
    while (need > 0) {
      if (!this.buf.length) {
        if (this.done) return null;
        const { done, value } = await this.r.read();
        if (done) { this.done = true; return null; }
        this.taken += value.length;
        if (this.taken > this.cap) throw new Error(`it unpacks past ${Math.round(this.cap / 1048576)} MB`);
        this.buf = value;
      }
      const k = Math.min(need, this.buf.length);
      if (keep) parts.push(this.buf.subarray(0, k));
      this.buf = this.buf.subarray(k);
      need -= k;
    }
    if (!keep) return new Uint8Array(0);
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }
  async close() { await this.r.cancel().catch(() => {}); }
}

/** Walk a tar: every entry, and for `want` (an entry's exact name) its bytes when it is a plain file within the read cap.
 *  `packed` is the archive's own size, for the gzip's ratio. */
export async function tarWalk(stream: ReadableStream<Uint8Array<ArrayBuffer>>, packed: number, gz: boolean, want: string | null): Promise<{ entries: ArEntry[]; total: number; unpacked: number; found: { e: ArEntry; bytes: Uint8Array | null; twice: boolean } | null }> {
  const cap = gz ? Math.min(AR_MAX_UNPACKED, Math.max(packed, 1) * AR_MAX_RATIO) : AR_MAX_BYTES;
  const f = new Feed(gz ? stream.pipeThrough(new DecompressionStream("gzip")) : stream, cap);
  const entries: ArEntry[] = [];
  let total = 0, unpacked = 0;
  let found: { e: ArEntry; bytes: Uint8Array | null; twice: boolean } | null = null;
  let longName: string | null = null;
  try {
    for (;;) {
      const h = await f.take(512, true);
      if (!h) throw new Error("it ends before its end marker");
      if (h.every((x) => x === 0)) break;
      if (!tarSumOk(h)) throw new Error(`a header with a bad checksum (entry ${total + 1})`);
      const size = tarOct(h, 124, 12);
      const flag = String.fromCharCode(h[156] || 48);
      const data = Math.ceil(size / 512) * 512;
      if (flag === "L" || flag === "x" || flag === "g") {
        // A GNU long name, or a pax record: its name is the next entry's (pax "path=" when it is one); never an entry.
        if (size > 64 * 1024) throw new Error("a long-name record over 64 KB");
        const body = await f.take(data, true);
        if (!body) throw new Error("it ends inside a header record");
        const text = new TextDecoder("utf-8", { fatal: false }).decode(body.subarray(0, size));
        if (flag === "L") longName = text.replace(/\0+$/, "");
        else if (flag === "x") { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text); if (m) longName = m[1]; }
        continue;
      }
      const prefix = tarStr(h, 345, 155);
      const raw = longName ?? (prefix ? `${prefix}/${tarStr(h, 0, 100)}` : tarStr(h, 0, 100));
      longName = null;
      const type: ArEntry["type"] = flag === "0" || flag === "7" ? "file" : flag === "5" ? "dir" : flag === "2" ? "symlink" : flag === "1" ? "hardlink" : "other";
      if (++total > AR_MAX_ENTRIES) throw new Error(`over ${AR_MAX_ENTRIES.toLocaleString("en-US")} entries`);
      const e: ArEntry = { name: showName(raw), size: type === "file" ? size : 0, packed: null, type, flags: flagsOf(raw, type, size, null) };
      unpacked += e.size;
      if (entries.length < AR_MAX_LISTED) entries.push(e);
      if (want !== null && raw === want) {
        if (found) { found.twice = true; await f.take(data, false); continue; }
        const keep = type === "file" && !e.flags.length && size <= AR_READ_MAX_BYTES;
        const body = await f.take(data, keep);
        if (!body) throw new Error("it ends inside an entry");
        found = { e, bytes: keep ? body.slice(0, size) : null, twice: false };
        continue;
      }
      if (!(await f.take(data, false))) throw new Error("it ends inside an entry");
    }
  } finally { await f.close(); }
  return { entries, total, unpacked, found };
}

/* ---- the answer ---- */

/** The text of an entry's bytes, or why it is not shown. */
function textOf(bytes: Uint8Array): { text: string } | { error: string } {
  if (bytes.includes(0)) return { error: "it is binary (it holds NUL bytes), so it is not shown" };
  try { return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; } catch { return { error: "it is not UTF-8 text, so it is not shown" }; }
}

/** Why an entry may not be read, or null. */
function readRefusal(e: ArEntry): string | null {
  if (e.type !== "file") return `it is ${e.type === "dir" ? "a folder" : e.type === "symlink" ? "a symbolic link" : e.type === "hardlink" ? "a hard link" : "not a file"}, which is never read`;
  if (e.flags.length) return `it is never read: ${e.flags.join(", ")}`;
  if (e.size > AR_READ_MAX_BYTES) return `it is ${e.size.toLocaleString("en-US")} bytes; an entry is read up to ${AR_READ_MAX_BYTES / 1024} KB`;
  return null;
}

export async function arMain(file: string, kind: string, want: string | null): Promise<Record<string, unknown>> {
  if (kind !== "zip" && kind !== "tar" && kind !== "tgz") return { ok: false, error: "not a kind of archive PROMPIT reads" };
  if (want !== null && (!want || want.length > 1024)) return { ok: false, error: "the entry's name is empty or too long" };
  let size: number;
  try { const st = Deno.statSync(file); size = st.size; } catch (e) { return { ok: false, error: `the copy could not be read (${(e as Error).name})` }; }
  if (size > AR_MAX_BYTES) return { ok: false, error: `the archive is over ${AR_MAX_BYTES / 1048576} MB` };
  try {
    if (kind === "zip") {
      const b = Deno.readFileSync(file);
      const { entries, total } = zipEntries(b);
      const listed = entries.slice(0, AR_MAX_LISTED).map(({ name, size, packed, type, flags }) => ({ name, size, packed, type, flags }));
      if (want === null) return { ok: true, op: "list", kind, total, entries: listed, unpacked: entries.reduce((n, e) => n + e.size, 0) };
      const hits = entries.filter((e) => e.rawName === want);
      if (!hits.length) return { ok: false, error: "no entry by that exact name" };
      if (hits.length > 1) return { ok: false, error: "two entries share that name, so neither is read" };
      const e = hits[0];
      const no = readRefusal(e);
      if (no) return { ok: false, error: no };
      const t = textOf(await zipEntryBytes(b, e));
      return "error" in t ? { ok: false, error: t.error } : { ok: true, op: "read", kind, name: e.name, size: e.size, text: t.text };
    }
    const fh = await Deno.open(file, { read: true });
    // The stream owns the file from here and closes it when it ends or is cancelled.
    const r = await tarWalk(fh.readable, size, kind === "tgz", want);
    if (want === null) return { ok: true, op: "list", kind, total: r.total, entries: r.entries, unpacked: r.unpacked };
    if (!r.found) return { ok: false, error: "no entry by that exact name" };
    if (r.found.twice) return { ok: false, error: "two entries share that name, so neither is read" };
    const no = readRefusal(r.found.e);
    if (no) return { ok: false, error: no };
    const t = textOf(r.found.bytes ?? new Uint8Array(0));
    return "error" in t ? { ok: false, error: t.error } : { ok: true, op: "read", kind, name: r.found.e.name, size: r.found.e.size, text: t.text };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : "the archive could not be read" };
  }
}

if (import.meta.main) {
  const [file, askFile] = Deno.args;
  let out: Record<string, unknown>;
  try {
    let ask: { kind?: unknown; read?: unknown } = {};
    try { ask = JSON.parse(Deno.readTextFileSync(askFile ?? "")); } catch { /* refused below */ }
    out = typeof ask?.kind !== "string" || (ask.read !== null && typeof ask.read !== "string") ? { ok: false, error: "the ask could not be read" }
      : await arMain(file ?? "", ask.kind, ask.read as string | null);
  } catch (e) { out = { ok: false, error: `the archive could not be read (${(e as Error).name})` }; }
  console.log(JSON.stringify(out));
}
