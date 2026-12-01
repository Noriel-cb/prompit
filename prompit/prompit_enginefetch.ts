// prompit_enginefetch.ts
// The fetch child, in two modes that share nothing but the two hosts and the one redirect rule. Nothing else.
//
//   1. The engine Download (updates step 3): fetches ONE pinned llama.cpp archive to ONE `.part` file and checks it.
//   2. Check for updates (updates step 2): asks PROMPIT's own repository which full release is the latest, or fetches that
//      release's Linux update package to ONE `.part` file. (A second mode of this child rather than a new file: a release
//      that adds a file to the install cannot be taken by an older install's Update from a file, whose release names
//      do not hold it.)
//
// It is never imported by the server; prompit_engines.ts and prompit_updaterepo.ts start it as its own process, with only
// what one press needs:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//            --allow-net=github.com:443,release-assets.githubusercontent.com:443 --allow-write=<the .part file>
//            prompit_enginefetch.ts <url> <size> <sha256> <the .part file>
//   deno run ...the same, with no --allow-write at all... prompit_enginefetch.ts update-check
//   deno run ...the same... --allow-write=<the .part file> prompit_enginefetch.ts update-download <tag> <the .part file>
//
// No read, run, env, ffi or sys access, and it imports nothing but Deno's own node:crypto (built into the runtime: no
// download, no npm; Web Crypto's digest cannot hash a file in steps, and the NVIDIA runtime is 594 MB). Every figure on
// an engine command line comes from the signed catalog (prompit_enginecatalog.ts); the repository an update comes from is
// UPDATE_REPO below, in this signed file, never a setting and never from the page.
//
// The engine's two hops, and nothing else: ONE GET to the pinned github.com address with redirects off; the answer must be
// a 302 whose Location is https://release-assets.githubusercontent.com/... (exactly that host, no port, no user name or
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

/* ---- mode 2: Check for updates (updates step 2) -------------------------------------------------------------------------
 *
 * Check: ONE GET of https://github.com/<repo>/releases/latest with redirects off (Accept text/html: asked for JSON, GitHub
 * answers 200 instead of the redirect). GitHub answers 302 with the latest FULL release's page (a pre-release or a draft
 * is never "latest"). Its Location must be exactly https://github.com/<repo>/releases/tag/<tag>, the tag a v and two or
 * three numbers. The body is never read.
 *
 * Download: ONE GET of https://github.com/<repo>/releases/download/<tag>/prompit-<tag without v>-linux.tar.gz with
 * redirects off; the answer must be a 302 to the asset host (assetLocation, the engine's own rule); ONE GET there, redirects
 * off, which must answer 200. The body goes to a NEW file (never over another) under UPDATE_MAX_BYTES. There is no hash to
 * pin (the release is not known in advance): the server's check of the release signature under this install's pinned key
 * is the gate, and nothing is installed without it. */

/** PROMPIT's own repository. Fixed here, in signed code. */
export const UPDATE_REPO = "Noriel-cb/prompit";
/** The package ceiling, prompit_unpack.ts's UNPACK_MAX_PACKED (not imported: the child imports nothing of PROMPIT's). The
 *  suite holds the two equal. */
export const UPDATE_MAX_BYTES = 32 * 1024 * 1024;

const TAG_RE = /^v\d{1,6}\.\d{1,6}(?:\.\d{1,6})?$/;
/** A release tag in the shape PROMPIT's versions take (parseVersion in prompit_apply.ts): a v and two or three numbers. */
export function isReleaseTag(s: unknown): s is string { return typeof s === "string" && TAG_RE.test(s); }

/** The update package's name in a release: prompit_package.ts names the archive it builds the same way. */
export function updateAssetName(tag: string): string { return `prompit-${tag.slice(1)}-linux.tar.gz`; }
/** The one address a check asks. */
export function latestUrl(): string { return `https://${FETCH_HOST}/${UPDATE_REPO}/releases/latest`; }
/** The one address a download starts from. */
export function assetUrl(tag: string): string { return `https://${FETCH_HOST}/${UPDATE_REPO}/releases/download/${tag}/${updateAssetName(tag)}`; }

export type UpdateFetchSpec = { mode: "check" } | { mode: "download"; tag: string; out: string };

/** The command line, read strictly. Null when anything is missing, extra or malformed. */
export function parseUpdateFetchArgs(args: string[]): UpdateFetchSpec | null {
  if (args.length === 1 && args[0] === "update-check") return { mode: "check" };
  if (args.length !== 3 || args[0] !== "update-download") return null;
  const [, tag, out] = args;
  // The `.part` is named for the one file this tag's release holds, so the server and the child agree on it.
  if (!isReleaseTag(tag)) return null;
  if (!out.endsWith("/" + updateAssetName(tag) + ".part") && !out.endsWith("\\" + updateAssetName(tag) + ".part")) return null;
  return { mode: "download", tag, out };
}

/** The tag a check's redirect names, or null unless the Location is exactly this repository's tag page for a tag in the
 *  release shape (no query, no fragment, no other host, repository or path). */
export function tagFromLocation(loc: string | null): string | null {
  if (!loc) return null;
  const head = `https://${FETCH_HOST}/${UPDATE_REPO}/releases/tag/`;
  if (!loc.startsWith(head)) return null;
  const tag = loc.slice(head.length);
  return isReleaseTag(tag) ? tag : null;
}

/** The status in the operator's words: a 429 says GitHub is limiting requests, so try later. */
function said(host: string, status: number): string {
  if (status === 429) return `${host} answered 429: GitHub is limiting requests from this address. Try again later`;
  return `${host} answered ${status}`;
}

/** One check. Returns the latest full release's tag; throws with the reason for anything else. The body is never read:
 *  it is cancelled unread. `fetcher` is the suite's stand-in; the child passes nothing and gets the real fetch. */
export async function runUpdateCheck(fetcher: typeof fetch = fetch): Promise<string> {
  const res = await fetcher(latestUrl(), { redirect: "manual", headers: { accept: "text/html" } });
  const loc = res.headers.get("location");
  await drop(res);
  if (res.status !== 302) throw new Error(`could not check: ${said(FETCH_HOST, res.status)}, not the one redirect to the latest release`);
  const tag = tagFromLocation(loc);
  if (!tag) throw new Error("could not check: github.com redirected somewhere other than this repository's release page, which is refused");
  return tag;
}

/** One download to `out` (a new file). Returns the bytes written; throws on everything that is not exactly the two hops. */
export async function runUpdateDownload(tag: string, out: string, fetcher: typeof fetch = fetch): Promise<number> {
  const name = updateAssetName(tag);
  const first = await fetcher(assetUrl(tag), { redirect: "manual", headers: { accept: "application/octet-stream" } });
  const loc = first.headers.get("location");
  await drop(first);
  if (first.status === 404) throw new Error(`release ${tag} has no file named ${name}`);
  if (first.status !== 302) throw new Error(`${said(FETCH_HOST, first.status)}, not the one redirect to its download host (looking for ${name})`);
  const next = assetLocation(loc);
  if (!next) throw new Error(`github.com redirected somewhere other than ${ASSET_HOST}, which is refused`);
  const res = await fetcher(next, { redirect: "manual", headers: { accept: "application/octet-stream" } });
  if (res.status !== 200) { await drop(res); throw new Error(`${said(ASSET_HOST, res.status)}${res.status >= 300 && res.status < 400 ? " (a second redirect, which is refused)" : ""}`); }
  const cl = res.headers.get("content-length");
  if (cl !== null && !(/^\d{1,12}$/.test(cl) && Number(cl) <= UPDATE_MAX_BYTES)) { await drop(res); throw new Error(`the download host offered ${cl} bytes, more than an update package may be (${UPDATE_MAX_BYTES})`); }
  if (!res.body) throw new Error("the download host sent no body");
  const file = await Deno.open(out, { write: true, createNew: true });
  let got = 0;
  const r = res.body.getReader();
  try {
    for (;;) {
      const { value, done } = await r.read();
      if (done) break;
      if (!value || !value.length) continue;
      if (got + value.length > UPDATE_MAX_BYTES) throw new Error(`the download host sent more than ${UPDATE_MAX_BYTES} bytes, more than an update package may be`);
      let off = 0;
      while (off < value.length) off += await file.write(value.subarray(off));
      got += value.length;
    }
  } finally {
    r.cancel().catch(() => {});
    file.close();
  }
  if (cl !== null && got !== Number(cl)) throw new Error(`the download host sent ${got} bytes, not the ${cl} it offered`);
  if (!got) throw new Error("the download host sent an empty file");
  return got;
}

if (import.meta.main) {
  // The mode is the first argument: an update word, or the engine's pinned address. Each is read by its own strict parser.
  const updating = !!Deno.args[0]?.startsWith("update-");
  const upd = updating ? parseUpdateFetchArgs(Deno.args) : null;
  const spec = updating ? null : parseFetchArgs(Deno.args);
  if (!upd && !spec) {
    console.log(JSON.stringify({ ok: false, error: "the download was asked for with arguments that do not parse" }));
    Deno.exit(2);
  }
  try {
    if (upd?.mode === "check") console.log(JSON.stringify({ ok: true, tag: await runUpdateCheck() }));
    else if (upd?.mode === "download") console.log(JSON.stringify({ ok: true, bytes: await runUpdateDownload(upd.tag, upd.out) }));
    else console.log(JSON.stringify({ ok: true, bytes: await runEngineFetch(spec!) }));
  } catch (e) {
    const err = e as Error & { mismatch?: boolean };
    console.log(JSON.stringify({ ok: false, error: String(err.message).slice(0, 400), mismatch: !!err.mismatch }));
    Deno.exit(1);
  }
}
