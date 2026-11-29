// prompit_shelf.ts
// The library shelf: what the Preview and the render serve at /_shelf/<name>, and what the model is told is there.
//
// New in v11.81 (not moved from the old server). Nothing here may import from
// prompit_server.ts: the layering only points DOWN, so module init can never
// meet a binding in its temporal dead zone.

/**
 * The shelf is a folder beside the server, outside every project root, so
 * the model has no route to write, delete or replace anything on it. Only
 * the operator puts files there, and a file is served only while it is
 * listed in shelf.json, the list is sealed under this install's PINNED key,
 * and the file's bytes still hash to what the list says. The rules for what
 * may be shelved (names, count, size) live in prompit_sign.ts, the one place
 * that builds the list.
 *
 * The seal is checked asynchronously (at start, at every run's start, on the
 * DEPLOY status and after a seal) into a SNAPSHOT that remembers the exact
 * bytes of shelf.json and its seal. Serving is synchronous and re-reads both
 * to compare: anything changed since the check is served nothing until it
 * is checked again, and each file is hashed again on every request, because
 * size and mtime are not content (v11.50).
 */
import { SCRIPT_DIR } from "./prompit_config.ts";
import { isFile, isDir, joinPath, sha256HexBytes } from "./prompit_core.ts";
import { sealPin } from "./prompit_state.ts";

export let SHELF_DIR = joinPath(SCRIPT_DIR, ".prompit_shelf");
/** The suite points the shelf at its own folder, as it does the alert file. */
export function setShelfDirForTest(dir: string): void { SHELF_DIR = dir; snapshot = null; shelfProblem = null; }

interface Snapshot { dir: string; pin: string | null; manifestSha: string; sigSha: string; files: Map<string, string>; maxBytes: number }
let snapshot: Snapshot | null = null;
/** Why a shelf that exists is not being served; null when it is, or when there is none. */
export let shelfProblem: string | null = null;

const shaOf = (p: string): string | null => { try { return sha256HexBytes(Deno.readFileSync(p)); } catch { return null; } };
const manifestPath = () => joinPath(SHELF_DIR, "shelf.json");

/* Checks overlap. shelfFile starts one in the background the moment it sees the list change,
   and a run's start, the DEPLOY status and LIBRARY start their own. A check reads the seal,
   awaits several WebCrypto steps and only then hashes the list, so an older check can finish
   after a newer one; until v12.0 it wrote its out-of-date problem over the newer one's
   (measured once in 300 tries). So only the most recently STARTED check writes the snapshot and
   the problem, and an older one answers its caller with the newest one's result. Serving never
   depended on this: shelfFile re-checks the list, the seal, the pin and each file per request. */
let refreshGen = 0;
let latestRefresh: Promise<string[]> = Promise.resolve([]);

/** Check the seal and take a snapshot. Answers the names currently servable. */
export function refreshShelf(): Promise<string[]> {
  const gen = ++refreshGen;
  const p: Promise<string[]> = checkShelf(gen).then((names) => gen === refreshGen || latestRefresh === p ? names : latestRefresh);
  latestRefresh = p;
  return p;
}

async function checkShelf(gen: number): Promise<string[]> {
  const current = () => gen === refreshGen;
  snapshot = null;
  shelfProblem = null;
  const manifest = manifestPath(), sig = manifest + ".sig";
  if (!isFile(manifest)) return [];
  let signer: typeof import("./prompit_sign.ts");
  try { signer = await import("./prompit_sign.ts"); }
  catch { if (current()) shelfProblem = "the signing tool is missing, so the shelf cannot be verified"; return []; }
  const pin = sealPin();
  const before = [shaOf(manifest), shaOf(sig)];
  const v = await signer.verifySeal(manifest, pin);
  // A newer check started while this one waited: its result is the one that stands. Nothing
  // below awaits, so nothing can start in between from here on.
  if (!current()) return [];
  if (v.status !== "ok") { shelfProblem = v.status === "unsealed" ? "shelf.json is not sealed: press SEAL in LIBRARY" : v.why ?? "the seal does not verify"; return []; }
  // The seal was checked against the file as it was READ by verifySeal; the
  // same bytes before and after is what makes the snapshot describe them.
  let raw: Uint8Array;
  try { raw = Deno.readFileSync(manifest); } catch { shelfProblem = "shelf.json could not be read"; return []; }
  if (!before[0] || before[0] !== sha256HexBytes(raw) || before[1] !== shaOf(sig)) { shelfProblem = "the shelf changed while it was being checked; check again"; return []; }
  let parsed: { version?: unknown; files?: unknown };
  try { parsed = JSON.parse(new TextDecoder().decode(raw)); } catch { shelfProblem = "shelf.json is not JSON"; return []; }
  const entries = parsed && parsed.version === 1 && parsed.files && typeof parsed.files === "object" ? Object.entries(parsed.files as Record<string, unknown>) : null;
  if (!entries || entries.length > signer.SHELF_MAX_FILES || entries.some(([n, h]) => !signer.SHELF_NAME_RE.test(n) || typeof h !== "string" || !/^[0-9a-f]{64}$/.test(h))) {
    shelfProblem = "shelf.json is not a list the shelf rules allow; seal it again";
    return [];
  }
  snapshot = { dir: SHELF_DIR, pin, manifestSha: before[0], sigSha: before[1]!, files: new Map(entries as [string, string][]), maxBytes: signer.SHELF_MAX_BYTES };
  return [...snapshot.files.keys()].filter((n) => shelfFile(n) !== null).sort();
}

/** The bytes of one shelved file, or null. `name` is matched EXACTLY against
 *  the sealed list: no decoding, no case folding, so an encoded or dotted
 *  path matches nothing. */
export function shelfFile(name: string): Uint8Array | null {
  const s = snapshot;
  if (!s || s.dir !== SHELF_DIR || s.pin !== sealPin()) return null;
  const manifest = manifestPath();
  if (shaOf(manifest) !== s.manifestSha || shaOf(manifest + ".sig") !== s.sigSha) {
    snapshot = null;
    refreshShelf().catch(() => {});
    return null;
  }
  const want = s.files.get(name);
  if (!want) return null;
  const path = joinPath(SHELF_DIR, name);
  try { if (Deno.statSync(path).size > s.maxBytes) return null; } catch { return null; }
  let bytes: Uint8Array;
  try { bytes = Deno.readFileSync(path); } catch { return null; }
  return sha256HexBytes(bytes) === want ? bytes : null;
}

/** What the DEPLOY row shows: sealed and servable, present but not on the
 *  sealed list, and on the list but changed since. */
export async function shelfStatus(): Promise<{ dir: string; exists: boolean; served: string[]; unsealed: string[]; changed: string[]; problem: string | null; sizes: Record<string, number> }> {
  const served = await refreshShelf();
  const exists = isDir(SHELF_DIR);
  // A `.part` is a download under way or one that was cut off (v12.97): a seal cannot take that name, so it is not listed as waiting for one.
  const onDisk = exists ? [...Deno.readDirSync(SHELF_DIR)].filter((e) => e.isFile && e.name !== "shelf.json" && e.name !== "shelf.json.sig" && !e.name.endsWith(".part")).map((e) => e.name).sort() : [];
  const listed = snapshot ? [...snapshot.files.keys()] : [];
  // Sizes for the LIBRARY panel (v11.88): what is on disk now, by lstat.
  const sizes: Record<string, number> = {};
  for (const n of onDisk) { try { sizes[n] = Deno.lstatSync(joinPath(SHELF_DIR, n)).size; } catch { /* gone since the listing */ } }
  return {
    dir: SHELF_DIR, exists, served,
    unsealed: onDisk.filter((n) => !listed.includes(n)),
    changed: listed.filter((n) => !served.includes(n)),
    problem: shelfProblem,
    sizes,
  };
}
