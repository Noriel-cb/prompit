// prompit_libfetch.ts
// LIBRARY's download child (v12.96): fetches ONE pinned npm package, checks it, and writes the pinned files out of it.
//
// It is never imported by the server; prompit_libcatalog.ts starts it as its own process, with only what one download
// needs and nothing else:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//            --allow-net=registry.npmjs.org:443 --allow-write=<each .part file, by exact path>
//            prompit_libfetch.ts <url> <tar size> <tar bytes> <sha512> (<member> <size> <sha256> <out>)...
//
// No read, run, env, ffi or sys access, and it imports nothing. Every figure on its command line comes from the signed
// catalog (prompit_libcatalog.ts). It fails closed: a redirect, another host, a size or hash that is not the pinned
// one, or a pinned file the package does not hold, and it writes nothing it did not check. The server checks each
// written file again before it moves it onto the shelf.

/** The one host the child may be sent to; the permission line names it too. */
export const LIBFETCH_HOST = "registry.npmjs.org";
/** A pax or GNU long-name record larger than this is not a package PROMPIT pinned. */
const META_MAX = 64 * 1024;

export interface FetchWant { member: string; size: number; sha256: string; out: string }
export interface FetchSpec { url: string; tarSize: number; tarBytes: number; sha512: string; files: FetchWant[] }

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (b: ArrayBuffer) => {
  const u = new Uint8Array(b);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
export async function sha256Hex(bytes: Uint8Array): Promise<string> { return hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource)); }
export async function sha512B64(bytes: Uint8Array): Promise<string> { return b64(await crypto.subtle.digest("SHA-512", bytes as BufferSource)); }

/** The command line, read strictly. Null when anything is missing, malformed, or points anywhere but the one host. */
export function parseArgs(args: string[]): FetchSpec | null {
  if (args.length < 8 || (args.length - 4) % 4 !== 0) return null;
  const [url, ts, tb, sha512] = args;
  const num = (s: string) => /^[1-9][0-9]{0,9}$/.test(s) ? Number(s) : NaN;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== "https:" || u.hostname !== LIBFETCH_HOST || u.port !== "" || u.username || u.password || u.search || u.hash) return null;
  if (!/\.tgz$/.test(u.pathname)) return null;
  const tarSize = num(ts), tarBytes = num(tb);
  if (!Number.isFinite(tarSize) || !Number.isFinite(tarBytes) || !/^[A-Za-z0-9+/]{86}==$/.test(sha512)) return null;
  const files: FetchWant[] = [];
  for (let i = 4; i < args.length; i += 4) {
    const [member, sz, sha256, out] = args.slice(i, i + 4);
    const size = num(sz);
    if (!/^package\/[A-Za-z0-9._\/-]+$/.test(member) || member.includes("..") || !Number.isFinite(size) || !/^[0-9a-f]{64}$/.test(sha256) || !/\.part$/.test(out)) return null;
    if (files.some((f) => f.member === member || f.out === out)) return null;
    files.push({ member, size, sha256, out });
  }
  return { url, tarSize, tarBytes, sha512, files };
}

/** Exact reads over a byte stream, with a ceiling on everything read: the pinned unpacked size. */
class Bytes {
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
    if (this.total > this.#cap) throw new Error("the package unpacks to more than its pinned size");
    this.#chunk = value;
    this.#pos = 0;
    return true;
  }
  /** Exactly n bytes, or null when the stream ends first. */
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
  /** Pass over n bytes without keeping them; false when the stream ends first. */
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
/** A tar size field: octal digits only. A base-256 size (a file of 8 GB or more) is not a pinned package. */
function octal(b: Uint8Array, at: number, len: number): number {
  const t = cstr(b, at, len).replace(/[ \0]+$/, "").trim();
  if (!/^[0-7]{1,11}$/.test(t)) throw new Error("a tar header with a size that is not octal");
  return parseInt(t, 8);
}
/** The header checksum, as tar defines it: the checksum field counted as spaces. */
function checksumOk(h: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  const want = cstr(h, 148, 8).replace(/[ \0]+$/, "").trim();
  return /^[0-7]{1,7}$/.test(want) && parseInt(want, 8) === sum;
}
/** A pax record set's `path`, or null. */
function paxPath(b: Uint8Array): string | null {
  const text = new TextDecoder().decode(b);
  let i = 0, path: string | null = null;
  while (i < text.length) {
    const sp = text.indexOf(" ", i);
    if (sp < 0) break;
    const len = parseInt(text.slice(i, sp), 10);
    if (!(len > 0) || i + len > text.length) throw new Error("a pax header that does not parse");
    const rec = text.slice(sp + 1, i + len - 1);
    const eq = rec.indexOf("=");
    if (eq > 0 && rec.slice(0, eq) === "path") path = rec.slice(eq + 1);
    i += len;
  }
  return path;
}

/**
 * Read a tar stream and return the bytes of each wanted member, checked against its pinned size and SHA-256. Stops as
 * soon as every one is found. Throws on anything malformed, on a wanted member of another size or hash, or when a
 * wanted member is missing. Pure over the stream, so the suite feeds it built tars.
 */
export async function extractPinned(tar: ReadableStream<Uint8Array>, cap: number, want: { member: string; size: number; sha256: string }[]): Promise<Map<string, Uint8Array>> {
  const reader = tar.getReader();
  const src = new Bytes(reader, cap);
  const found = new Map<string, Uint8Array>();
  const wanted = new Map(want.map((w) => [w.member, w]));
  let longName: string | null = null;
  try {
    while (found.size < wanted.size) {
      const h = await src.take(512);
      if (!h) break;
      if (h.every((x) => x === 0)) break;
      if (!checksumOk(h)) throw new Error("a tar header with a bad checksum");
      const size = octal(h, 124, 12);
      const type = String.fromCharCode(h[156]);
      const pad = (512 - (size % 512)) % 512;
      if (type === "x" || type === "L") {
        if (size > META_MAX) throw new Error("a tar long-name record that is too large");
        const meta = await src.take(size);
        if (!meta || !await src.skip(pad)) throw new Error("the package ends inside a tar record");
        const p = type === "x" ? paxPath(meta) : cstr(meta, 0, meta.length);
        if (p !== null) longName = p;
        continue;
      }
      const prefix = new TextDecoder().decode(h.subarray(257, 262)) === "ustar" ? cstr(h, 345, 155) : "";
      const name = longName ?? (prefix ? prefix + "/" + cstr(h, 0, 100) : cstr(h, 0, 100));
      longName = null;
      const w = (type === "0" || type === "\0" || type === "7") ? wanted.get(name) : undefined;
      if (w && !found.has(name)) {
        if (size !== w.size) throw new Error(`${name} is ${size} bytes in the package, not the pinned ${w.size}`);
        const data = await src.take(size);
        if (!data || !await src.skip(pad)) throw new Error("the package ends inside " + name);
        if (await sha256Hex(data) !== w.sha256) throw new Error(`${name} does not match its pinned SHA-256`);
        found.set(name, data);
      } else if (!await src.skip(size + pad)) throw new Error("the package ends inside a tar entry");
    }
  } finally { reader.cancel().catch(() => {}); }
  const missing = want.filter((w) => !found.has(w.member)).map((w) => w.member);
  if (missing.length) throw new Error("the package does not hold " + missing.join(", "));
  return found;
}

/** Fetch the pinned tarball: one GET, no redirect, exactly the pinned size, then the pinned SHA-512. */
export async function fetchPinned(spec: FetchSpec, fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const res = await fetcher(spec.url, { redirect: "manual", headers: { accept: "application/octet-stream" } });
  if (res.status !== 200) { await res.body?.cancel().catch(() => {}); throw new Error(`the registry answered ${res.status}${res.status >= 300 && res.status < 400 ? " (a redirect, which is refused)" : ""}`); }
  const cl = res.headers.get("content-length");
  if (cl !== null && Number(cl) !== spec.tarSize) { await res.body?.cancel().catch(() => {}); throw new Error(`the registry offered ${cl} bytes, not the pinned ${spec.tarSize}`); }
  if (!res.body) throw new Error("the registry sent no body");
  const out = new Uint8Array(spec.tarSize);
  let got = 0;
  const r = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      if (!value) continue;
      if (got + value.length > spec.tarSize) throw new Error(`the registry sent more than the pinned ${spec.tarSize} bytes`);
      out.set(value, got);
      got += value.length;
    }
  } finally { r.cancel().catch(() => {}); }
  if (got !== spec.tarSize) throw new Error(`the registry sent ${got} bytes, not the pinned ${spec.tarSize}`);
  if (await sha512B64(out) !== spec.sha512) throw Object.assign(new Error("the package does not match its pinned SHA-512"), { mismatch: true });
  return out;
}

/** The whole job: fetch, check, extract, write each file to its `.part` path (never over an existing file). */
export async function runFetch(spec: FetchSpec, fetcher: typeof fetch = fetch): Promise<string[]> {
  const tgz = await fetchPinned(spec, fetcher);
  const tar = new Blob([tgz as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  const found = await extractPinned(tar, spec.tarBytes, spec.files);
  const written: string[] = [];
  for (const f of spec.files) {
    await Deno.writeFile(f.out, found.get(f.member)!, { createNew: true });
    written.push(f.out);
  }
  return written;
}

if (import.meta.main) {
  const spec = parseArgs(Deno.args);
  if (!spec) {
    console.log(JSON.stringify({ ok: false, error: "the download was asked for with arguments that do not parse" }));
    Deno.exit(2);
  }
  try {
    await runFetch(spec);
    console.log(JSON.stringify({ ok: true }));
  } catch (e) {
    const err = e as Error & { mismatch?: boolean };
    // Only a fingerprint that is not the pinned one is a MISMATCH (the server raises an alert for it); a short or
    // broken transfer is an ordinary failure.
    const mismatch = !!err.mismatch || /pinned SHA-/.test(err.message);
    console.log(JSON.stringify({ ok: false, error: String(err.message).slice(0, 400), mismatch }));
    Deno.exit(1);
  }
}
