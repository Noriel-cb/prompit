// prompit_enginefetch.ts
// The engine Download's fetch child (updates step 3): fetches ONE pinned llama.cpp archive to ONE `.part` file and checks
// it. Nothing else.
//
// It is never imported by the server; prompit_engines.ts starts it as its own process, with only what one download
// needs:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//            --allow-net=github.com:443,release-assets.githubusercontent.com:443 --allow-write=<the .part file>
//            prompit_enginefetch.ts <url> <size> <sha256> <the .part file>
//
// No read, run, env, ffi or sys access, and it imports nothing but Deno's own node:crypto (built into the runtime: no
// download, no npm; Web Crypto's digest cannot hash a file in steps, and the NVIDIA runtime is 594 MB). Every figure on
// its command line comes from the signed catalog (prompit_enginecatalog.ts).
//
// The two hops, and nothing else: ONE GET to the pinned github.com address with redirects off; the answer must be a
// 302 whose Location is https://release-assets.githubusercontent.com/... (exactly that host, no port, no user name or
// password); ONE GET there, redirects off, which must answer 200. The body goes to a NEW file (never over another) under
// a hard ceiling of the pinned size, and the whole file's SHA-256 must be the pinned one. It fails closed; the server
// throws the `.part` away on any failure and checks the file again itself before anything is unpacked.

import { createHash } from "node:crypto";

/** The hosts, the same two the permission line names (prompit_enginecatalog.ts holds them for the server). */
export const FETCH_HOST = "github.com";
export const ASSET_HOST = "release-assets.githubusercontent.com";
/** The pinned address's shape: llama.cpp's own release page, a build tag, one archive name. */
const PINNED_URL = /^https:\/\/github\.com\/ggml-org\/llama\.cpp\/releases\/download\/b\d{3,6}\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(?:zip|tar\.gz)$/;
/** The archive ceiling, the catalog's ENGINE_MAX_ARCHIVE_BYTES (not imported: the child imports nothing of PROMPIT's).
 *  The suite holds the two equal. */
export const FETCH_MAX_BYTES = 640 * 1024 * 1024;

export interface EngineFetchSpec { url: string; size: number; sha256: string; out: string }

/** The command line, read strictly. Null when anything is missing, malformed, or points anywhere but the pinned page. */
export function parseFetchArgs(args: string[]): EngineFetchSpec | null {
  if (args.length !== 4) return null;
  const [url, sz, sha256, out] = args;
  if (!PINNED_URL.test(url)) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== "https:" || u.hostname !== FETCH_HOST || u.port !== "" || u.username || u.password || u.search || u.hash) return null;
  if (!/^[1-9][0-9]{0,9}$/.test(sz)) return null;
  const size = Number(sz);
  if (size > FETCH_MAX_BYTES) return null;
  if (!/^[0-9a-f]{64}$/.test(sha256) || !/\.part$/.test(out)) return null;
  return { url, size, sha256, out };
}

/** The one redirect's target, if it is one PROMPIT follows: https, exactly the asset host, no port, no user name or
 *  password, no fragment. Its signed, short-lived query is kept. Null for anything else. */
export function assetLocation(loc: string | null): string | null {
  if (!loc) return null;
  let u: URL;
  try { u = new URL(loc); } catch { return null; }
  if (u.protocol !== "https:" || u.hostname !== ASSET_HOST || u.port !== "" || u.username || u.password || u.hash) return null;
  if (!loc.startsWith(`https://${ASSET_HOST}/`)) return null;
  return u.href;
}

const drop = (res: Response) => res.body?.cancel().catch(() => {});

/** Fetch, stream to `spec.out` (a new file), and check. Returns the bytes written. `fetcher` is the suite's stand-in for
 *  both hosts; the child passes nothing and gets the real fetch. Throws on everything that is not exactly the pin. */
export async function runEngineFetch(spec: EngineFetchSpec, fetcher: typeof fetch = fetch): Promise<number> {
  const first = await fetcher(spec.url, { redirect: "manual", headers: { accept: "application/octet-stream" } });
  if (first.status !== 302) { await drop(first); throw new Error(`github.com answered ${first.status}, not the one redirect to its download host`); }
  const next = assetLocation(first.headers.get("location"));
  await drop(first);
  if (!next) throw new Error(`github.com redirected somewhere other than ${ASSET_HOST}, which is refused`);
  const res = await fetcher(next, { redirect: "manual", headers: { accept: "application/octet-stream" } });
  if (res.status !== 200) { await drop(res); throw new Error(`the download host answered ${res.status}${res.status >= 300 && res.status < 400 ? " (a second redirect, which is refused)" : ""}`); }
  const cl = res.headers.get("content-length");
  if (cl !== null && Number(cl) !== spec.size) { await drop(res); throw new Error(`the download host offered ${cl} bytes, not the pinned ${spec.size}`); }
  if (!res.body) throw new Error("the download host sent no body");
  const hash = createHash("sha256");
  const file = await Deno.open(spec.out, { write: true, createNew: true });
  let got = 0;
  const r = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      if (!value || !value.length) continue;
      if (got + value.length > spec.size) throw new Error(`the download host sent more than the pinned ${spec.size} bytes`);
      hash.update(value);
      let off = 0;
      while (off < value.length) off += await file.write(value.subarray(off));
      got += value.length;
    }
  } finally {
    r.cancel().catch(() => {});
    file.close();
  }
  if (got !== spec.size) throw new Error(`the download host sent ${got} bytes, not the pinned ${spec.size}`);
  if (hash.digest("hex") !== spec.sha256) throw Object.assign(new Error("the archive does not match its pinned SHA-256"), { mismatch: true });
  return got;
}

if (import.meta.main) {
  const spec = parseFetchArgs(Deno.args);
  if (!spec) {
    console.log(JSON.stringify({ ok: false, error: "the download was asked for with arguments that do not parse" }));
    Deno.exit(2);
  }
  try {
    const n = await runEngineFetch(spec);
    console.log(JSON.stringify({ ok: true, bytes: n }));
  } catch (e) {
    const err = e as Error & { mismatch?: boolean };
    console.log(JSON.stringify({ ok: false, error: String(err.message).slice(0, 400), mismatch: !!err.mismatch }));
    Deno.exit(1);
  }
}
