// prompit_unpack.ts
// UPDATES' unpacking child (next version): reads ONE release package the operator picked (the gzip tar that
// `prompit_package.ts linux-archive` makes) and writes its files into one empty staging folder. Nothing else.
//
// It is never imported by the server; prompit_update.ts starts it as its own process, with only what one unpack needs:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//            --allow-read=<the package> --allow-write=<the staging folder>
//            prompit_unpack.ts <the package> <the staging folder> <release name>...
//
// No net, run, env, ffi or sys access, and it imports nothing. The package is hostile input from start to end. It
// refuses, and the server then throws the staging folder away: a package over the compressed cap; an unpacked total or
// a file count over the caps; any entry type but a plain file or a folder (links, hard links, devices, fifos, pax and
// GNU long-name records); a name that is not printable ASCII of at most 99 bytes, that does not sit under `prompit/`,
// that is absolute, holds `..`, `.`, an empty part, a backslash or a colon; a name that is not one of the release
// names it was given; a name twice, or two names that differ only by case; a header with a bad checksum or no ustar
// mark; and a package that ends before its end marker. What it writes is checked again by the server (the release
// signature, the pinned key, the version) before anything is used.

/** The caps (Planning's ruling G11, 2026-11-25). A release today is about 5 MB packed and under 20 MB unpacked. */
export const UNPACK_MAX_PACKED = 32 * 1024 * 1024;
export const UNPACK_MAX_BYTES = 64 * 1024 * 1024;
export const UNPACK_MAX_FILES = 400;
/** What `tarHeader` writes: one name field, never a prefix or a long-name record. */
export const UNPACK_MAX_NAME = 99;
/** The folder every release entry sits in (linuxArchive). */
export const UNPACK_ROOT = "prompit/";

const cstr = (b: Uint8Array, at: number, len: number) => {
  const s = b.subarray(at, at + len);
  const end = s.indexOf(0);
  return new TextDecoder().decode(end < 0 ? s : s.subarray(0, end));
};
function octal(b: Uint8Array, at: number, len: number, what: string): number {
  const t = cstr(b, at, len).replace(/[ \0]+$/, "").trim();
  if (!/^[0-7]{1,11}$/.test(t)) throw new Error(`a tar header whose ${what} is not octal`);
  return parseInt(t, 8);
}
function checksumOk(h: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  const want = cstr(h, 148, 8).replace(/[ \0]+$/, "").trim();
  return /^[0-7]{1,7}$/.test(want) && parseInt(want, 8) === sum;
}

/** Exact reads over the unpacked stream, with a ceiling on everything read. */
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
    if (this.total > this.#cap) throw new Error(`the package unpacks to more than ${this.#cap} bytes`);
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
}

/** One entry's name, judged against the release names. Returns the name inside the release ("" for `prompit/` itself),
 *  or throws saying why. `dirs` is the set of folders the release names imply (deploy, courier). */
export function releaseEntryName(raw: string, isDir: boolean, allowed: Set<string>, dirs: Set<string>): string {
  if (!/^[\x21-\x7e]+$/.test(raw) || raw.length > UNPACK_MAX_NAME) throw new Error(`${JSON.stringify(raw.slice(0, 120))} is not a name a release holds`);
  if (!raw.startsWith(UNPACK_ROOT)) throw new Error(`${raw} is not inside the release's prompit/ folder`);
  let rel = raw.slice(UNPACK_ROOT.length);
  if (isDir) {
    if (rel === "") return "";
    if (!rel.endsWith("/")) throw new Error(`${raw} is a folder whose name does not end in /`);
    rel = rel.slice(0, -1);
  } else if (rel === "" || rel.endsWith("/")) throw new Error(`${raw} is a file named like a folder`);
  if (rel.startsWith("/") || /[\\:]/.test(rel)) throw new Error(`${raw} is absolute or holds a backslash or a colon`);
  if (rel.split("/").some((p) => p === "" || p === "." || p === "..")) throw new Error(`${raw} holds an empty, . or .. part`);
  if (isDir ? !dirs.has(rel) : !allowed.has(rel)) throw new Error(`${raw} is not part of a PROMPIT release`);
  return rel;
}

export interface UnpackSink {
  dir(rel: string): Promise<void>;
  file(rel: string, data: Uint8Array): Promise<void>;
}

/**
 * Read a release tar stream and hand each folder and file to `sink`, refusing everything above. Pure over the stream
 * and the sink, so the suite feeds it built tars. Returns the files written, in order.
 */
export async function unpackRelease(tar: ReadableStream<Uint8Array>, names: Iterable<string>, sink: UnpackSink): Promise<{ files: string[]; bytes: number }> {
  const allowed = new Set(names);
  const dirs = new Set([...allowed].filter((n) => n.includes("/")).map((n) => n.slice(0, n.lastIndexOf("/"))));
  // Headers, padding and the end marker ride on top of the data cap; a release never comes near it.
  const reader = tar.getReader();
  const src = new Bytes(reader, UNPACK_MAX_BYTES + (UNPACK_MAX_FILES + 16) * 1024 + 1024);
  const seen = new Set<string>();
  const made = new Set<string>();
  const files: string[] = [];
  let bytes = 0, ended = false;
  try {
    for (;;) {
      const h = await src.take(512);
      if (!h) break;
      if (h.every((x) => x === 0)) {
        const second = await src.take(512);
        if (!second || !second.every((x) => x === 0)) throw new Error("the package's end marker is broken");
        ended = true;
        break;
      }
      if (!checksumOk(h)) throw new Error("a tar header with a bad checksum");
      if (cstr(h, 257, 6) !== "ustar") throw new Error("a tar header that is not ustar");
      if (cstr(h, 345, 155) !== "") throw new Error("a tar header with a name prefix, which a release never has");
      const type = String.fromCharCode(h[156]);
      const isDir = type === "5";
      if (!isDir && type !== "0" && type !== "\0") {
        const what = type === "1" ? "a hard link" : type === "2" ? "a symbolic link" : type === "3" || type === "4" ? "a device" : type === "6" ? "a fifo" : type === "x" || type === "g" ? "a pax record" : type === "L" || type === "K" ? "a GNU long-name record" : `an entry of type ${JSON.stringify(type)}`;
        throw new Error(`the package holds ${what}, which a release never does`);
      }
      const size = octal(h, 124, 12, "size");
      if (isDir && size !== 0) throw new Error("a folder entry with a size");
      const raw = cstr(h, 0, 100);
      const rel = releaseEntryName(raw, isDir, allowed, dirs);
      const key = rel.toLowerCase();
      if (seen.has(key)) throw new Error(`${raw} is in the package twice, or twice with names that differ only by case`);
      seen.add(key);
      if (isDir) {
        if (rel !== "") { await sink.dir(rel); made.add(rel); }
        continue;
      }
      if (files.length + 1 > UNPACK_MAX_FILES) throw new Error(`the package holds more than ${UNPACK_MAX_FILES} files`);
      bytes += size;
      if (bytes > UNPACK_MAX_BYTES) throw new Error(`the package's files add up to more than ${UNPACK_MAX_BYTES} bytes`);
      const data = await src.take(size);
      const pad = (512 - (size % 512)) % 512;
      if (!data || (pad && !await src.take(pad))) throw new Error(`the package ends inside ${raw}`);
      const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      if (parent && !made.has(parent)) { await sink.dir(parent); made.add(parent); }
      await sink.file(rel, data);
      files.push(rel);
    }
  } finally { reader.cancel().catch(() => {}); }
  if (!ended) throw new Error("the package ends before its end marker (cut short, or not a release)");
  return { files, bytes };
}

/** The whole job: the package's size, then gunzip and unpack into `staging`, each file new (never over another). */
export async function runUnpack(pkg: string, staging: string, names: string[]): Promise<{ files: string[]; bytes: number }> {
  const st = await Deno.lstat(pkg);
  if (!st.isFile) throw new Error("the chosen package is not a plain file");
  if (st.size > UNPACK_MAX_PACKED) throw new Error(`the package is larger than ${UNPACK_MAX_PACKED} bytes`);
  // The server hands over a folder it has just made empty; every file is written createNew, so nothing there is ever
  // written over (the child may not read the folder, only write into it).
  const root = staging.replace(/[\\/]+$/, "") + "/";
  const f = await Deno.open(pkg, { read: true });
  // The stream closes the file when it ends or is cancelled.
  const tar = f.readable.pipeThrough(new DecompressionStream("gzip"));
  return await unpackRelease(tar, names, {
    dir: (rel) => Deno.mkdir(root + rel),
    file: (rel, data) => Deno.writeFile(root + rel, data, { createNew: true }),
  });
}

if (import.meta.main) {
  const [pkg, staging, ...names] = Deno.args;
  if (!pkg || !staging || !names.length) {
    console.log(JSON.stringify({ ok: false, error: "the unpack was asked for with arguments that do not parse" }));
    Deno.exit(2);
  }
  try {
    const r = await runUnpack(pkg, staging, names);
    console.log(JSON.stringify({ ok: true, files: r.files.length, bytes: r.bytes }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 400) }));
    Deno.exit(1);
  }
}
