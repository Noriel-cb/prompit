// prompit_engineunpack.ts
// The engine Download's unpacking child (updates step 3): reads ONE llama.cpp archive that the server has already checked
// against its pinned SHA-256, and writes the files PROMPIT keeps of it into one staging folder. Nothing else.
//
// It is never imported by the server; prompit_engines.ts starts it as its own process, with only what one unpack needs:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//            --allow-read=<the archive> --allow-write=<the staging folder>
//            prompit_engineunpack.ts <zip|tgz> <the archive> <the staging folder> <entries> <all bytes>
//            (F <member> <size> <sha256> <name>)... (L <member> <target>)...
//
// No net, run, env, ffi or sys access, and it imports nothing but Deno's own node:crypto. The archive is hostile input
// from start to end, even after its hash matched. It refuses (and the server throws the staging folder away) on: more
// entries or more bytes than pinned; a name that is not printable ASCII, is absolute, holds a backslash, a colon or an
// empty, . or .. part; a name twice, or twice with names that differ only by case; a link that is not pinned by name
// and target (G2: a link is never made from archive data; the server makes the pinned ones itself); any entry type but
// a file, a folder or such a link (hard links, devices, fifos, pax and GNU records); in a zip, encryption, zip64, a
// split archive, a method other than stored or deflate, or a Unix link; a kept file of another size or SHA-256; and a
// kept file the archive does not hold. Entries PROMPIT does not keep are read past and never written (G3).

import { createHash } from "node:crypto";

/** The ceilings, the catalog's (not imported: the child imports nothing of PROMPIT's; the suite holds them equal). */
export const UNPACK_MAX_ENTRIES = 128;
export const UNPACK_MAX_BYTES = 1024 * 1024 * 1024;
export const UNPACK_MAX_FILE = 800 * 1024 * 1024;
export const UNPACK_MAX_NAME = 100;

export interface KeepFile { member: string; size: number; sha256: string; name: string }
export interface KeepLink { member: string; target: string }
export interface EngineUnpackSpec { format: "zip" | "tgz"; archive: string; staging: string; entries: number; allBytes: number; files: KeepFile[]; links: KeepLink[] }

/** The same rule as engineEntryNameOk in prompit_enginecatalog.ts (the suite holds them to the same answers). */
export function entryNameOk(raw: string): boolean {
  if (!/^[\x21-\x7e]+$/.test(raw) || raw.length > UNPACK_MAX_NAME) return false;
  if (raw.startsWith("/") || /[\\:]/.test(raw)) return false;
  const parts = (raw.endsWith("/") ? raw.slice(0, -1) : raw).split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}
const outNameOk = (n: string) => /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(n) && !n.includes("..");

/** The command line, read strictly. Null when anything is missing or malformed. */
export function parseUnpackArgs(args: string[]): EngineUnpackSpec | null {
  if (args.length < 10) return null;
  const [format, archive, staging, en, ab] = args;
  if (format !== "zip" && format !== "tgz") return null;
  if (!archive || !staging || !/^[1-9][0-9]{0,3}$/.test(en) || !/^[1-9][0-9]{0,10}$/.test(ab)) return null;
  const entries = Number(en), allBytes = Number(ab);
  if (entries > UNPACK_MAX_ENTRIES || allBytes > UNPACK_MAX_BYTES) return null;
  const files: KeepFile[] = [], links: KeepLink[] = [];
  let i = 5;
  while (i < args.length) {
    if (args[i] === "F" && i + 4 < args.length) {
      const [, member, sz, sha256, name] = args.slice(i, i + 5);
      if (!entryNameOk(member) || member.endsWith("/") || !/^[1-9][0-9]{0,9}$/.test(sz) || Number(sz) > UNPACK_MAX_FILE || !/^[0-9a-f]{64}$/.test(sha256) || !outNameOk(name)) return null;
      if (files.some((f) => f.member === member || f.name.toLowerCase() === name.toLowerCase())) return null;
      files.push({ member, size: Number(sz), sha256, name });
      i += 5;
    } else if (args[i] === "L" && i + 2 < args.length) {
      const [, member, target] = args.slice(i, i + 3);
      if (!entryNameOk(member) || !outNameOk(target) || links.some((l) => l.member === member)) return null;
      links.push({ member, target });
      i += 3;
    } else return null;
  }
  if (!files.length) return null;
  return { format, archive, staging, entries, allBytes, files, links };
}

/** Where kept files go: each a NEW file in the staging folder (never over another). The suite passes its own. */
export interface EngineSink { open(name: string): Promise<{ write(b: Uint8Array): Promise<void>; close(): void }> }

/** Copy a stream into a kept file, under its pinned size, hashing as it goes; then check size and SHA-256. */
async function keep(src: AsyncIterable<Uint8Array>, f: KeepFile, sink: EngineSink): Promise<void> {
  const out = await sink.open(f.name);
  const h = createHash("sha256");
  let got = 0;
  try {
    for await (const chunk of src) {
      got += chunk.length;
      if (got > f.size) throw new Error(`${f.member} is larger in the archive than the pinned ${f.size} bytes`);
      h.update(chunk);
      await out.write(chunk);
    }
  } finally { out.close(); }
  if (got !== f.size) throw new Error(`${f.member} is ${got} bytes in the archive, not the pinned ${f.size}`);
  if (h.digest("hex") !== f.sha256) throw new Error(`${f.member} does not match its pinned SHA-256`);
}

function seenOnce(seen: Set<string>, name: string): void {
  const k = name.toLowerCase().replace(/\/$/, "");
  if (seen.has(k)) throw new Error(`${name} is in the archive twice, or twice with names that differ only by case`);
  seen.add(k);
}
function checkLink(spec: EngineUnpackSpec, member: string, target: string): void {
  const pin = spec.links.find((l) => l.member === member);
  if (!pin || pin.target !== target) throw new Error(`${member} is a link PROMPIT did not pin, which is refused`);
}
function missing(spec: EngineUnpackSpec, kept: Set<string>, links: Set<string>): void {
  const gone = [...spec.files.filter((f) => !kept.has(f.member)).map((f) => f.member), ...spec.links.filter((l) => !links.has(l.member)).map((l) => l.member)];
  if (gone.length) throw new Error("the archive does not hold " + gone.slice(0, 5).join(", "));
}

/* ------------------------------------------------ tar (gzip) ------------------------------------------------ */

/** Exact reads over the unpacked stream, with a ceiling on everything read. Large entries pass through in pieces. */
class TarBytes {
  #r: ReadableStreamDefaultReader<Uint8Array>;
  #chunk: Uint8Array = new Uint8Array(0);
  #pos = 0;
  #cap: number;
  total = 0;
  constructor(r: ReadableStreamDefaultReader<Uint8Array>, cap: number) { this.#r = r; this.#cap = cap; }
  async #more(): Promise<boolean> {
    const { value, done } = await this.#r.read();
    if (done || !value) return false;
    this.total += value.length;
    if (this.total > this.#cap) throw new Error("the archive unpacks to more than its pinned size");
    this.#chunk = value;
    this.#pos = 0;
    return true;
  }
  async take(n: number): Promise<Uint8Array | null> {
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      if (this.#pos >= this.#chunk.length && !await this.#more()) return null;
      const k = Math.min(n - got, this.#chunk.length - this.#pos);
      out.set(this.#chunk.subarray(this.#pos, this.#pos + k), got);
      this.#pos += k;
      got += k;
    }
    return out;
  }
  /** n bytes in pieces, for a kept file; throws when the stream ends first. */
  async *pieces(n: number): AsyncGenerator<Uint8Array> {
    while (n > 0) {
      if (this.#pos >= this.#chunk.length && !await this.#more()) throw new Error("the archive ends inside a file");
      const k = Math.min(n, this.#chunk.length - this.#pos);
      // A copy: the reader may reuse its chunk.
      yield this.#chunk.slice(this.#pos, this.#pos + k);
      this.#pos += k;
      n -= k;
    }
  }
  async skip(n: number): Promise<boolean> {
    while (n > 0) {
      if (this.#pos >= this.#chunk.length && !await this.#more()) return false;
      const k = Math.min(n, this.#chunk.length - this.#pos);
      this.#pos += k;
      n -= k;
    }
    return true;
  }
}
const cstr = (b: Uint8Array, at: number, len: number) => {
  const s = b.subarray(at, at + len);
  const end = s.indexOf(0);
  return new TextDecoder().decode(end < 0 ? s : s.subarray(0, end));
};
function octal(b: Uint8Array, at: number, len: number): number {
  const t = cstr(b, at, len).replace(/[ \0]+$/, "").trim();
  if (!/^[0-7]{1,11}$/.test(t)) throw new Error("a tar header whose size is not octal");
  return parseInt(t, 8);
}
function checksumOk(h: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  const want = cstr(h, 148, 8).replace(/[ \0]+$/, "").trim();
  return /^[0-7]{1,7}$/.test(want) && parseInt(want, 8) === sum;
}

/** Read a tar stream, keeping the pinned files. Pure over the stream and the sink, so the suite feeds it built tars. */
export async function unpackTar(tar: ReadableStream<Uint8Array>, spec: EngineUnpackSpec, sink: EngineSink): Promise<number> {
  const reader = tar.getReader();
  // Headers, padding and the end marker ride on top of the pinned bytes.
  const src = new TarBytes(reader, spec.allBytes + (spec.entries + 16) * 1024 + 10240);
  const want = new Map(spec.files.map((f) => [f.member, f]));
  const kept = new Set<string>(), linked = new Set<string>(), seen = new Set<string>();
  let count = 0, bytes = 0, ended = false;
  try {
    for (;;) {
      const h = await src.take(512);
      if (!h) break;
      if (h.every((x) => x === 0)) { ended = true; break; }
      if (!checksumOk(h)) throw new Error("a tar header with a bad checksum");
      const magic = cstr(h, 257, 6);
      if (!magic.startsWith("ustar")) throw new Error("a tar header that is not ustar");
      // POSIX ustar carries a name prefix at 345; the old GNU layout keeps times there, which are not names.
      if (new TextDecoder().decode(h.subarray(257, 263)) === "ustar\0" && cstr(h, 345, 155) !== "") throw new Error("a tar header with a name prefix, which a pinned archive never has");
      if (++count > spec.entries) throw new Error(`the archive holds more than its pinned ${spec.entries} entries`);
      const type = String.fromCharCode(h[156]);
      const raw = cstr(h, 0, 100);
      if (!entryNameOk(raw)) throw new Error(`${JSON.stringify(raw.slice(0, 120))} is not a name a pinned archive holds`);
      seenOnce(seen, raw);
      const size = octal(h, 124, 12);
      const pad = (512 - (size % 512)) % 512;
      if (type === "5") {
        if (size !== 0 || !raw.endsWith("/")) throw new Error(`${raw} is a folder entry that is not one`);
        continue;
      }
      if (type === "2") {
        if (size !== 0) throw new Error(`${raw} is a link with data`);
        checkLink(spec, raw, cstr(h, 157, 100));
        linked.add(raw);
        continue;
      }
      if (type !== "0" && type !== "\0") {
        const what = type === "1" ? "a hard link" : type === "3" || type === "4" ? "a device" : type === "6" ? "a fifo" : type === "x" || type === "g" ? "a pax record" : type === "L" || type === "K" ? "a GNU long-name record" : `an entry of type ${JSON.stringify(type)}`;
        throw new Error(`the archive holds ${what}, which a pinned archive never does`);
      }
      if (raw.endsWith("/")) throw new Error(`${raw} is a file named like a folder`);
      bytes += size;
      if (bytes > spec.allBytes) throw new Error("the archive's files add up to more than pinned");
      const f = want.get(raw);
      if (f) {
        if (size !== f.size) throw new Error(`${raw} is ${size} bytes in the archive, not the pinned ${f.size}`);
        await keep(src.pieces(size), f, sink);
        kept.add(raw);
        if (pad && !await src.skip(pad)) throw new Error(`the archive ends inside ${raw}`);
      } else if (!await src.skip(size + pad)) throw new Error(`the archive ends inside ${raw}`);
    }
  } finally { reader.cancel().catch(() => {}); }
  if (!ended) throw new Error("the archive ends before its end marker");
  if (count !== spec.entries) throw new Error(`the archive holds ${count} entries, not the pinned ${spec.entries}`);
  missing(spec, kept, linked);
  return kept.size;
}

/* ------------------------------------------------ zip ------------------------------------------------ */

/** Random access to the archive: the suite passes bytes, the child a file. */
export interface ZipSource { size: number; read(at: number, n: number): Promise<Uint8Array> }

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;

/** Read a zip through its central directory, keeping the pinned files. Stored and deflate only. */
export async function unpackZip(src: ZipSource, spec: EngineUnpackSpec, sink: EngineSink): Promise<number> {
  if (src.size < 22) throw new Error("the archive is too small to be a zip");
  const tailLen = Math.min(src.size, 22 + 65535);
  const tail = await src.read(src.size - tailLen, tailLen);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) === 0x06054b50 && i + 22 + u16(tail, i + 20) === tail.length) { e = i; break; }
  }
  if (e < 0) throw new Error("the archive has no zip end record");
  if (e >= 20 && u32(tail, e - 20) === 0x07064b50) throw new Error("the archive is zip64, which a pinned archive never is");
  const disk = u16(tail, e + 4), cdDisk = u16(tail, e + 6), onDisk = u16(tail, e + 8), total = u16(tail, e + 10);
  const cdSize = u32(tail, e + 12), cdOff = u32(tail, e + 16);
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) throw new Error("the archive is split, which a pinned archive never is");
  if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) throw new Error("the archive is zip64, which a pinned archive never is");
  if (total !== spec.entries) throw new Error(`the archive holds ${total} entries, not the pinned ${spec.entries}`);
  const endAt = src.size - tailLen + e;
  if (cdOff + cdSize !== endAt) throw new Error("the zip's directory is not where its end record says");
  const cd = await src.read(cdOff, cdSize);
  const want = new Map(spec.files.map((f) => [f.member, f]));
  const kept = new Set<string>(), seen = new Set<string>();
  const todo: { f: KeepFile; method: number; comp: number; local: number }[] = [];
  let p = 0, bytes = 0;
  for (let n = 0; n < total; n++) {
    if (p + 46 > cd.length || u32(cd, p) !== 0x02014b50) throw new Error("a broken entry in the zip's directory");
    const madeBy = u16(cd, p + 4), flags = u16(cd, p + 8), method = u16(cd, p + 10);
    const comp = u32(cd, p + 20), plain = u32(cd, p + 24);
    const nl = u16(cd, p + 28), xl = u16(cd, p + 30), cl = u16(cd, p + 32);
    const ext = u32(cd, p + 38), local = u32(cd, p + 42);
    if (p + 46 + nl + xl + cl > cd.length) throw new Error("a broken entry in the zip's directory");
    const raw = new TextDecoder().decode(cd.subarray(p + 46, p + 46 + nl));
    const extra = cd.subarray(p + 46 + nl, p + 46 + nl + xl);
    p += 46 + nl + xl + cl;
    if (!entryNameOk(raw)) throw new Error(`${JSON.stringify(raw.slice(0, 120))} is not a name a pinned archive holds`);
    seenOnce(seen, raw);
    if (flags & 0x41 || flags & 0x2000) throw new Error(`${raw} is encrypted, which a pinned archive never is`);
    if (comp === 0xffffffff || plain === 0xffffffff || local === 0xffffffff) throw new Error(`${raw} is zip64, which a pinned archive never is`);
    for (let x = 0; x + 4 <= extra.length;) {
      if (u16(extra, x) === 0x0001) throw new Error(`${raw} is zip64, which a pinned archive never is`);
      x += 4 + u16(extra, x + 2);
    }
    // A Unix link (made on Unix, file type 0o120000) is never made from archive data, and a zip pins none.
    if ((madeBy >> 8) === 3 && ((ext >>> 16) & 0o170000) === 0o120000) throw new Error(`${raw} is a link, which a pinned zip never holds`);
    if (raw.endsWith("/")) { if (plain !== 0) throw new Error(`${raw} is a folder with data`); continue; }
    if (method !== 0 && method !== 8) throw new Error(`${raw} is packed with method ${method}; only stored and deflate are read`);
    if (local + 30 > cdOff) throw new Error(`${raw} starts outside the archive's data`);
    bytes += plain;
    if (bytes > spec.allBytes) throw new Error("the archive's files add up to more than pinned");
    const f = want.get(raw);
    if (!f) continue;
    if (plain !== f.size) throw new Error(`${raw} is ${plain} bytes in the archive, not the pinned ${f.size}`);
    todo.push({ f, method, comp, local });
  }
  for (const t of todo) {
    const lh = await src.read(t.local, 30);
    if (u32(lh, 0) !== 0x04034b50) throw new Error(`${t.f.member} has no local header where the directory says`);
    if ((u16(lh, 6) & 0x41) || u16(lh, 8) !== t.method) throw new Error(`${t.f.member}'s local header does not agree with the directory`);
    const nl = u16(lh, 26), xl = u16(lh, 28);
    const name = new TextDecoder().decode(await src.read(t.local + 30, nl));
    if (name !== t.f.member) throw new Error(`${t.f.member}'s local header names ${JSON.stringify(name.slice(0, 120))}`);
    const start = t.local + 30 + nl + xl;
    if (start + t.comp > cdOff) throw new Error(`${t.f.member} runs past the archive's data`);
    const packed = zipPieces(src, start, t.comp);
    const body = t.method === 0 ? packed : streamPieces((ReadableStream.from(packed) as ReadableStream<BufferSource>).pipeThrough(new DecompressionStream("deflate-raw")));
    await keep(body, t.f, sink);
    kept.add(t.f.member);
  }
  missing(spec, kept, new Set());
  return kept.size;
}
async function* zipPieces(src: ZipSource, at: number, n: number): AsyncGenerator<Uint8Array> {
  const STEP = 1024 * 1024;
  for (let done = 0; done < n;) {
    const k = Math.min(STEP, n - done);
    yield await src.read(at + done, k);
    done += k;
  }
}
async function* streamPieces(s: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const r = s.getReader();
  try {
    for (;;) { const { value, done } = await r.read(); if (done) return; if (value && value.length) yield value; }
  } finally { r.cancel().catch(() => {}); }
}

/* ------------------------------------------------ the child ------------------------------------------------ */

/** Kept files go into `staging`, each a new file. */
export function folderSink(staging: string): EngineSink {
  const root = staging.replace(/[\\/]+$/, "") + "/";
  return {
    async open(name) {
      const f = await Deno.open(root + name, { write: true, createNew: true });
      return { async write(b) { let o = 0; while (o < b.length) o += await f.write(b.subarray(o)); }, close() { try { f.close(); } catch { /* closed */ } } };
    },
  };
}

export async function runEngineUnpack(spec: EngineUnpackSpec): Promise<number> {
  const st = await Deno.lstat(spec.archive);
  if (!st.isFile) throw new Error("the archive is not a plain file");
  const sink = folderSink(spec.staging);
  if (spec.format === "tgz") {
    const f = await Deno.open(spec.archive, { read: true });
    // The stream closes the file when it ends or is cancelled.
    return await unpackTar(f.readable.pipeThrough(new DecompressionStream("gzip")), spec, sink);
  }
  const f = await Deno.open(spec.archive, { read: true });
  try {
    return await unpackZip({
      size: st.size,
      async read(at, n) {
        if (at < 0 || n < 0 || at + n > st.size) throw new Error("a zip offset outside the archive");
        await f.seek(at, Deno.SeekMode.Start);
        const out = new Uint8Array(n);
        let got = 0;
        while (got < n) { const k = await f.read(out.subarray(got)); if (k === null) throw new Error("the archive ends early"); got += k; }
        return out;
      },
    }, spec, sink);
  } finally { try { f.close(); } catch { /* closed */ } }
}

if (import.meta.main) {
  const spec = parseUnpackArgs(Deno.args);
  if (!spec) {
    console.log(JSON.stringify({ ok: false, error: "the unpack was asked for with arguments that do not parse" }));
    Deno.exit(2);
  }
  try {
    const n = await runEngineUnpack(spec);
    console.log(JSON.stringify({ ok: true, files: n }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 400) }));
    Deno.exit(1);
  }
}
