// prompit_engines.ts
// The engine Download (updates step 3): llama.cpp builds PROMPIT fetches from llama.cpp's own release page on the
// operator's press, checks against the signed catalog (prompit_enginecatalog.ts), and keeps in a folder of its own.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.
//
// The order of one download (each failure refuses, says why in plain words, writes one audit line, and keeps nothing):
//   1. The build is in the catalog for this system; this machine is x86-64 and not a Steam Deck (G8); for an NVIDIA build
//      the driver is not below NVIDIA's minimum (G9). The engines folder can be named safely (G12).
//   2. For each archive: the fetch child (prompit_enginefetch.ts) may reach only github.com:443 and
//      release-assets.githubusercontent.com:443 and write only its `.part`; then THIS server checks the whole archive's
//      size and SHA-256 again; only then the unpack child (prompit_engineunpack.ts) may read that one archive and write one
//      new staging folder, and writes only the pinned files.
//   3. Here, every staged file is checked again (a plain file, its pinned size and SHA-256), nothing else is there, the
//      pinned links are made by PROMPIT itself (Linux), the two programs get their run bit, and the staging folder is
//      renamed into place in one step, so a half-made build is never in the place a build is read from. Then every file
//      is checked once more where it now is (G5).
//   4. The engine path is set to the new llama-server only if the operator said so (the page asks first when a path was
//      already set), and the build is remembered. The engine is not started.
// This server's own --allow-net stays loopback only. The two outside hosts are the fetch child's alone, and only after
// the operator presses Download and confirms.

import { createHash } from "node:crypto";
import { IS_WIN, joinPath, lstatSafe, isAbsolutePath, normAbs } from "./prompit_core.ts";
import { SCRIPT_DIR, readEnvVar, userProfileDir } from "./prompit_config.ts";
import { isInsideRoot } from "./prompit_paths.ts";
import { state, mutateState } from "./prompit_state.ts";
import { loopAudit } from "./prompit_record.ts";
import { json } from "./prompit_wire.ts";
import { llama, llamaBinary, llamaSettingsEndpoint, ENGINE_ENV_BLANKS, DRM_CARDS_READ, isNvidiaVendor } from "./prompit_engine.ts";
import { isDeckDmi } from "./prompit_meter.ts";
import { nvidiaSmiProgram } from "./prompit_secrets.ts";
import {
  ENGINE_CATALOG, ENGINE_FETCH_HOST, ENGINE_ASSET_HOST, ENGINE_TYPE_WORDS, NVIDIA_LICENCE_NOTICE, type EngineBuild, type EngineArchive,
  type EngineBuildType, engineArchiveUrl, engineBuildFolder, engineBuildBytes, engineBuildUnpacked,
} from "./prompit_enginecatalog.ts";

export const ENGINE_FETCH_SCRIPT = "prompit_enginefetch.ts";
export const ENGINE_UNPACK_SCRIPT = "prompit_engineunpack.ts";
/** The folder of llama.cpp builds inside the engines folder; one folder per tag and type below it. */
const LLAMA_FOLDER = "llama.cpp";
/** A small note PROMPIT writes into a finished build's folder: which catalog build it is. */
export const BUILD_NOTE = ".prompit-build.json";

/* ---- NVIDIA's driver figures (G9) ----------------------------------------------------------------------------------
 * From NVIDIA's CUDA Toolkit release notes (docs.nvidia.com/cuda/archive/12.8.1/cuda-toolkit-release-notes and
 * .../12.4.0/...), read 25 November 2026. "Minimum Required Driver Version for CUDA Minor Version Compatibility", CUDA
 * 12.x: Linux x86_64 >= 525.60.13, Windows >= 528.33. "Toolkit Driver Version": CUDA 12.8 GA Linux >= 570.117 (the Linux
 * build is CUDA 12.8), CUDA 12.4 GA Windows >= 551.61 (the Windows build is CUDA 12.4). Below the minimum PROMPIT refuses
 * the NVIDIA build; between the two it warns (NVIDIA: a lower version "could be allowed in compatibility mode"); with no
 * driver version read it warns and does not refuse. */
export const NVIDIA_DRIVER_MIN: Record<"windows" | "linux", string> = { linux: "525.60.13", windows: "528.33" };
export const NVIDIA_DRIVER_FULL: Record<"windows" | "linux", string> = { linux: "570.117", windows: "551.61" };

/** Pure: compare two dotted driver versions part by part; above zero when `a` is newer. Null when either is not one. */
export function compareDriver(a: string, b: string): number | null {
  if (!/^\d{1,4}(\.\d{1,4}){0,3}$/.test(a) || !/^\d{1,4}(\.\d{1,4}){0,3}$/.test(b)) return null;
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; }
  return 0;
}

/** Pure: what the driver means for the NVIDIA build. `refuse` and `warn` are the operator's words, or null. */
export function nvidiaDriverVerdict(os: "windows" | "linux", driver: string | null): { refuse: string | null; warn: string | null } {
  if (!driver) return { refuse: null, warn: "PROMPIT could not read the NVIDIA driver's version (nvidia-smi gave no answer), so it cannot tell whether the NVIDIA build will run here. If it does not, use the general graphics build." };
  const lo = compareDriver(driver, NVIDIA_DRIVER_MIN[os]), hi = compareDriver(driver, NVIDIA_DRIVER_FULL[os]);
  if (lo === null || hi === null) return { refuse: null, warn: `PROMPIT could not read the NVIDIA driver's version ("${driver.slice(0, 40)}"), so it cannot tell whether the NVIDIA build will run here.` };
  if (lo < 0) return { refuse: `The NVIDIA driver here is ${driver}. The NVIDIA build needs at least ${NVIDIA_DRIVER_MIN[os]} (NVIDIA's minimum for CUDA 12). Update the driver, or use the general graphics build.`, warn: null };
  if (hi < 0) return { refuse: null, warn: `The NVIDIA driver here is ${driver}. NVIDIA lists ${NVIDIA_DRIVER_FULL[os]} or newer for this build; older drivers from ${NVIDIA_DRIVER_MIN[os]} may run it, and some cards may not. If it fails to start, update the driver or use the general graphics build.` };
  return { refuse: null, warn: null };
}

/* ---- what this machine is ---------------------------------------------------------------------------------------- */

export interface CardFacts {
  os: "windows" | "linux" | "other"; x64: boolean; deck: boolean;
  /** nvidia-smi's driver version, or null when it gave none. */
  driver: string | null;
  /** Linux only: the vendors the kernel lists for the first cards. Windows reads none (G7). */
  nvidia: boolean; amd: boolean; intel: boolean;
}

/** Pure: the build type to propose, or null when PROMPIT cannot tell and the operator picks (G7: never guess). */
export function proposeType(c: CardFacts): { type: EngineBuildType | null; why: string } {
  if (c.driver || c.nvidia) return { type: "nvidia", why: c.driver ? `PROMPIT found an NVIDIA card (driver ${c.driver})` : "PROMPIT found an NVIDIA card" };
  if (c.os === "linux" && (c.amd || c.intel)) return { type: "vulkan", why: c.amd && c.intel ? "PROMPIT found an AMD and an Intel graphics chip" : c.amd ? "PROMPIT found an AMD card" : "PROMPIT found an Intel graphics chip" };
  if (c.os === "linux") return { type: "cpu", why: "the system lists no graphics card" };
  return { type: null, why: "PROMPIT cannot tell AMD or Intel graphics apart on Windows, and nvidia-smi gave no answer" };
}

let factsOverride: CardFacts | null = null;
/** The suite says what machine it is. */
export function setCardFactsForTest(f: CardFacts | null): void { factsOverride = f; cardCache = null; }
let cardCache: { at: number; facts: CardFacts } | null = null;

async function catText(path: string): Promise<string | null> {
  const cat = ["/usr/bin/cat", "/bin/cat"].find((p) => lstatSafe(p));
  if (!cat) return null;
  try {
    const out = await new Deno.Command(cat, { args: [path], stdin: "null", stdout: "piped", stderr: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(3000) }).output();
    return out.success && out.stdout.length <= 1024 ? new TextDecoder().decode(out.stdout) : null;
  } catch { return null; }
}
async function nvidiaDriver(): Promise<string | null> {
  try {
    const out = await new Deno.Command(nvidiaSmiProgram(), {
      args: ["--query-gpu=driver_version", "--format=csv,noheader"],
      stdout: "piped", stderr: "null", stdin: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(5000),
    }).output();
    if (!out.success || out.stdout.length > 4096) return null;
    const first = new TextDecoder().decode(out.stdout).split(/[\r\n]+/).map((s) => s.trim()).find((s) => s !== "");
    return first && /^\d{1,4}(\.\d{1,4}){0,3}$/.test(first) ? first : null;
  } catch { return null; }
}

/** Pure: which makers the kernel lists among the first cards' vendor files (Linux): NVIDIA 0x10de, AMD 0x1002, Intel
 *  0x8086 (G7). A file that could not be read is null. */
export function cardVendors(vendors: (string | null)[]): { nvidia: boolean; amd: boolean; intel: boolean } {
  return {
    nvidia: vendors.some(isNvidiaVendor),
    amd: vendors.some((v) => v !== null && /^0x1002\s*$/i.test(v)),
    intel: vendors.some((v) => v !== null && /^0x8086\s*$/i.test(v)),
  };
}

/** Read locally: nvidia-smi's driver version; on Linux the card vendors and whether this is a Steam Deck. Kept a minute. */
export async function cardFacts(): Promise<CardFacts> {
  if (factsOverride) return factsOverride;
  if (cardCache && Date.now() - cardCache.at < 60_000) return cardCache.facts;
  const os = IS_WIN ? "windows" : Deno.build.os === "linux" ? "linux" : "other";
  const driver = await nvidiaDriver();
  let nvidia = false, amd = false, intel = false, deck = false;
  if (os === "linux") {
    const vendors = await Promise.all(Array.from({ length: DRM_CARDS_READ }, (_, n) => catText(`/sys/class/drm/card${n}/device/vendor`)));
    ({ nvidia, amd, intel } = cardVendors(vendors));
    const [v, p] = await Promise.all([catText("/sys/class/dmi/id/sys_vendor"), catText("/sys/class/dmi/id/product_name")]);
    deck = v !== null && p !== null && isDeckDmi(v.trim() + "\n" + p.trim());
  }
  const facts: CardFacts = { os, x64: Deno.build.arch === "x86_64", deck, driver, nvidia, amd, intel };
  cardCache = { at: Date.now(), facts };
  return facts;
}

/** Pure: why this machine gets no Download at all, or null. */
export function downloadRefusal(c: CardFacts): string | null {
  if (c.os === "other") return "Downloads of llama.cpp are offered on Windows and Linux only.";
  if (!c.x64) return "The llama.cpp builds PROMPIT offers are for x86-64 machines; this one is not.";
  if (c.deck) return "No Download on the Steam Deck yet: nobody has run these llama.cpp builds on SteamOS. Build or place llama-server yourself and set its path under Engine paths.";
  return null;
}

/* ---- the engines folder (G12) -------------------------------------------------------------------------------------- */

let enginesDirOverride: string | null = null;
/** The suite points the engines folder at its own. */
export function setEnginesDirForTest(dir: string | null): void { enginesDirOverride = dir; }

/** Where downloaded engines live: %LOCALAPPDATA%\PROMPIT\engines on Windows (the machine's own profile, never the
 *  roaming one, which can be copied around a network at sign-in), ~/.local/share/prompit/engines elsewhere. Null, with
 *  why, when it cannot be named safely: not absolute, inside the install or a registered project, or holding a comma a
 *  permission flag would split on. Never falls back to another folder. */
export async function enginesDir(): Promise<{ dir: string } | { error: string }> {
  let base: string | null = enginesDirOverride;
  if (!base) {
    if (IS_WIN) {
      const p = await readEnvVar("LOCALAPPDATA");
      if (!p) return { error: "PROMPIT could not read LOCALAPPDATA, the folder Windows keeps for this machine's programs, so it has nowhere safe to put an engine. Nothing was downloaded." };
      base = joinPath(joinPath(p, "PROMPIT"), "engines");
    } else {
      const p = await userProfileDir();
      if (!p) return { error: "PROMPIT could not read your home folder, so it has nowhere safe to put an engine. Nothing was downloaded." };
      base = joinPath(joinPath(joinPath(joinPath(p, ".local"), "share"), "prompit"), "engines");
    }
  }
  if (!isAbsolutePath(base) || base.includes(",")) return { error: `The engines folder (${base}) is not a plain absolute path PROMPIT can hand to a download. Nothing was downloaded.` };
  const inst = normAbs(SCRIPT_DIR).toLowerCase(), b = normAbs(base).toLowerCase();
  if (b === inst || b.startsWith(inst + "\\") || b.startsWith(inst + "/")) return { error: "The engines folder would be inside PROMPIT's own folder, which is refused. Nothing was downloaded." };
  if (Object.values(state().projects ?? {}).some((root) => isInsideRoot(root, base!) || isInsideRoot(base!, root))) return { error: `The engines folder (${base}) is inside a project folder, or holds one, where a model could write. Nothing was downloaded.` };
  return { dir: base };
}

/** Make a folder and each one above it, refusing one that is a link (a link could aim the build anywhere). */
function makeFolder(p: string): void {
  const st = lstatSafe(p);
  if (st) {
    if (!st.isDirectory || st.isSymlink) throw new Error(`${p} is not a plain folder`);
    return;
  }
  Deno.mkdirSync(p, { recursive: true });
  const again = lstatSafe(p);
  if (!again || !again.isDirectory || again.isSymlink) throw new Error(`${p} is not a plain folder`);
}

/* ---- checking files ------------------------------------------------------------------------------------------------ */

/** A file's SHA-256, read in steps (an NVIDIA runtime library is 752 MB), or null when it is not a plain file. */
export async function fileSha256(p: string): Promise<string | null> {
  const st = lstatSafe(p);
  if (!st || !st.isFile || st.isSymlink) return null;
  const h = createHash("sha256");
  const f = await Deno.open(p, { read: true });
  try {
    const buf = new Uint8Array(1024 * 1024);
    for (;;) { const n = await f.read(buf); if (n === null) break; h.update(buf.subarray(0, n)); }
  } finally { f.close(); }
  return h.digest("hex");
}

/** Every kept file of a build in `dir`: a plain file of its pinned size and SHA-256, and nothing else in the folder.
 *  `made` is a finished build: the pinned links as pinned and the build note are there too; a folder just unpacked has
 *  neither yet. The first problem in words, or null. */
export async function checkBuildFolder(b: EngineBuild, dir: string, made: boolean): Promise<string | null> {
  const files = b.archives.flatMap((a) => a.files), links = made ? b.archives.flatMap((a) => a.links) : [];
  const expected = new Set([...files.map((f) => f.name), ...links.map((l) => l.name), ...(made ? [BUILD_NOTE] : [])]);
  try {
    for (const e of Deno.readDirSync(dir)) if (!expected.has(e.name)) return `${e.name} is in the build's folder and is not part of it`;
  } catch (e) { return `the build's folder cannot be read: ${(e as Error).message}`; }
  for (const f of files) {
    const p = joinPath(dir, f.name), st = lstatSafe(p);
    if (!st || !st.isFile || st.isSymlink) return `${f.name} is missing or not a plain file`;
    if (st.size !== f.size) return `${f.name} is ${st.size} bytes, not the pinned ${f.size}`;
    if (await fileSha256(p) !== f.sha256) return `${f.name} does not match its pinned SHA-256`;
  }
  for (const l of links) {
    const p = joinPath(dir, l.name), st = lstatSafe(p);
    if (!st || !st.isSymlink) return `${l.name} is missing or not a link`;
    let t = "";
    try { t = Deno.readLinkSync(p); } catch { return `${l.name} cannot be read`; }
    if (t !== l.target) return `${l.name} points at ${t}, not ${l.target}`;
  }
  return null;
}

/* ---- the children -------------------------------------------------------------------------------------------------- */

export type EngineRunner = (args: string[], timeoutMs: number, signal: AbortSignal) => Promise<{ code: number; out: string; err: string }>;

/** Run a child of this deno, from the install's folder: no stdin, output capped, a time limit, and the job's abort. */
const runChild: EngineRunner = async (args, timeoutMs, signal) => {
  const both = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    const r = await new Deno.Command(Deno.execPath(), { args, cwd: SCRIPT_DIR, stdin: "null", stdout: "piped", stderr: "piped", env: ENGINE_ENV_BLANKS, signal: both }).output();
    const dec = new TextDecoder();
    return { code: r.code, out: dec.decode(r.stdout.subarray(0, 65536)), err: dec.decode(r.stderr.subarray(0, 8192)) };
  } catch (e) {
    return { code: -1, out: "", err: signal.aborted ? "cancelled" : both.aborted ? "timed out" : `${(e as Error).name}: ${(e as Error).message}` };
  }
};

/** The fetch child's permission line and arguments. Pure, so the suite pins it. */
export function engineFetchArgs(b: EngineBuild, a: EngineArchive, part: string): string[] {
  return [
    "run", "--no-prompt", "--no-config", "--no-npm", "--no-remote", "--allow-import=127.0.0.1:1",
    `--allow-net=${ENGINE_FETCH_HOST}:443,${ENGINE_ASSET_HOST}:443`,
    `--allow-write=${part}`,
    joinPath(SCRIPT_DIR, ENGINE_FETCH_SCRIPT),
    engineArchiveUrl(b, a), String(a.size), a.sha256, part,
  ];
}
/** The unpack child's permission line and arguments. Pure, so the suite pins it. */
export function engineUnpackArgs(a: EngineArchive, archive: string, staging: string): string[] {
  return [
    "run", "--no-prompt", "--no-config", "--no-npm", "--no-remote", "--allow-import=127.0.0.1:1",
    `--allow-read=${archive}`, `--allow-write=${staging}`,
    joinPath(SCRIPT_DIR, ENGINE_UNPACK_SCRIPT),
    a.format, archive, staging, String(a.entries), String(a.allBytes),
    ...a.files.flatMap((f) => ["F", f.member, String(f.size), f.sha256, f.name]),
    ...a.links.flatMap((l) => ["L", l.member, l.target]),
  ];
}
/** Long enough for the largest archive on a slow line (128 KB/s), never more than three hours. */
export function engineFetchTimeout(a: EngineArchive): number {
  return Math.min(3 * 3600_000, 60_000 + Math.ceil(a.size / 131_072) * 1000);
}
const UNPACK_TIMEOUT_MS = 20 * 60_000;

function lastJson(out: string): { ok?: boolean; error?: string; mismatch?: boolean } {
  try { return JSON.parse(out.trim().split(/\r?\n/).pop() || "{}"); } catch { return {}; }
}

/* ---- the catalog this server reads -------------------------------------------------------------------------------- */

let catalogOverride: readonly EngineBuild[] | null = null;
/** The suite installs a small build of its own making; the real catalog's archives are tens of megabytes. */
export function setEngineCatalogForTest(c: readonly EngineBuild[] | null): void { catalogOverride = c; }
const catalog = (): readonly EngineBuild[] => catalogOverride ?? ENGINE_CATALOG;
const findBuild = (id: unknown): EngineBuild | null => catalog().find((b) => b.id === id) ?? null;

/* ---- one download at a time ---------------------------------------------------------------------------------------- */

interface Job {
  id: string; started: number; phase: "fetch" | "check" | "unpack" | "install" | "done" | "failed";
  archive: number; part: string | null; partBytes: number; total: number;
  abort: AbortController; error: string | null; path: string | null; pathSet: boolean;
}
let job: Job | null = null;
/** True while a Download press is between its first check and its job (it reads the machine and the folder first), so a
 *  second press in that time is refused like one during the job. */
let claiming = false;
let runner: EngineRunner = runChild;
let afterMove: ((dir: string) => void) | null = null;
/** The suite changes a file in the moment after the move, to see the check there catch it. */
export function setAfterMoveForTest(f: ((dir: string) => void) | null): void { afterMove = f; }
/** The suite runs the children its own way (a stand-in for both hosts). */
export function setEngineRunnerForTest(r: EngineRunner | null): void { runner = r ?? runChild; }

function remove(p: string): void {
  const st = lstatSafe(p);
  if (!st) return;
  try { Deno.removeSync(p, { recursive: st.isDirectory && !st.isSymlink }); } catch { /* said by the next attempt */ }
}

/** One failed download, audited. A fingerprint that did not match (something other than the pinned file came from
 *  GitHub) is marked so in the audit; the operator, who pressed Download, sees the reason in the window. No phone alert:
 *  a new alert kind would need the courier's own words for it, a courier change outside this step. */
function failed(b: EngineBuild, why: string, mismatch: boolean): string {
  loopAudit("_install", "engine-download-refused", `${b.id}: ${mismatch ? "FINGERPRINT MISMATCH, thrown away: " : ""}${why}`);
  return why;
}

/** The whole download, after the checks the endpoint makes. Returns the new llama-server's path, or throws the reason. */
async function install(b: EngineBuild, root: string, j: Job): Promise<string> {
  const llamaDir = joinPath(root, LLAMA_FOLDER);
  makeFolder(root);
  makeFolder(llamaDir);
  const final = joinPath(llamaDir, engineBuildFolder(b));
  if (lstatSafe(final)) throw new Error(`a folder for llama.cpp ${b.tag} (${ENGINE_TYPE_WORDS[b.type]}) is already there (${final}). Use it from UPDATES, or remove it there first.`);
  const parts = joinPath(llamaDir, ".parts");
  makeFolder(parts);
  const staging = joinPath(llamaDir, `.staging-${engineBuildFolder(b)}-${crypto.randomUUID().slice(0, 8)}`);
  Deno.mkdirSync(staging);
  const partPaths: string[] = [];
  try {
    for (let i = 0; i < b.archives.length; i++) {
      const a = b.archives[i];
      j.archive = i;
      const part = joinPath(parts, a.file + ".part");
      partPaths.push(part);
      // A `.part` is only ever ours; one left by a stopped download is cleared, but never through a link.
      const old = lstatSafe(part);
      if (old) { if (!old.isFile || old.isSymlink) throw new Error(`${part} is not a file; remove it first`); Deno.removeSync(part); }
      j.phase = "fetch"; j.part = part;
      loopAudit("_install", "engine-download", `${b.id}: fetching ${engineArchiveUrl(b, a)} (${a.size} bytes)`);
      const r = await runner(engineFetchArgs(b, a, part), engineFetchTimeout(a), j.abort.signal);
      if (j.abort.signal.aborted) throw new Error("the download was cancelled");
      const said = lastJson(r.out);
      if (r.code !== 0 || said.ok !== true) throw Object.assign(new Error(said.error || (r.err || "the download did not finish").slice(0, 300)), { mismatch: !!said.mismatch });
      // The child said yes; this server checks the whole archive again before anything is unpacked.
      j.phase = "check";
      const st = lstatSafe(part);
      if (!st || !st.isFile || st.isSymlink || st.size !== a.size) throw new Error(`${a.file} was not written as pinned`);
      if (await fileSha256(part) !== a.sha256) throw Object.assign(new Error(`${a.file} does not match its pinned SHA-256`), { mismatch: true });
      j.phase = "unpack";
      const u = await runner(engineUnpackArgs(a, part, staging), UNPACK_TIMEOUT_MS, j.abort.signal);
      if (j.abort.signal.aborted) throw new Error("the download was cancelled");
      const us = lastJson(u.out);
      if (u.code !== 0 || us.ok !== true) throw new Error(`${a.file} could not be unpacked: ${us.error || (u.err || "the unpack did not finish").slice(0, 300)}`);
      remove(part);
      j.partBytes += a.size;
    }
    j.phase = "install"; j.part = null;
    const why = await checkBuildFolder(b, staging, false);
    if (why) throw new Error(why);
    // The pinned links (G2), made here, never from archive data; then the run bit on the two programs.
    for (const l of b.archives.flatMap((a) => a.links)) Deno.symlinkSync(l.target, joinPath(staging, l.name));
    if (!IS_WIN) {
      for (const f of b.archives.flatMap((a) => a.files)) Deno.chmodSync(joinPath(staging, f.name), /^LICENSE/.test(f.name) ? 0o644 : 0o755);
    }
    Deno.writeTextFileSync(joinPath(staging, BUILD_NOTE), JSON.stringify({ id: b.id, tag: b.tag, type: b.type }) + "\n", { createNew: true });
    const again = await checkBuildFolder(b, staging, true);
    if (again) throw new Error(again);
    if (lstatSafe(final)) throw new Error("a folder for this build appeared during the download; nothing was replaced");
    Deno.renameSync(staging, final);
    afterMove?.(final);
    // Checked once more where it now is (G5). A failure here takes the folder away again: no partial install is left usable.
    const moved = await checkBuildFolder(b, final, true);
    if (moved) { remove(final); throw new Error(`after the move: ${moved}`); }
    return joinPath(final, IS_WIN ? "llama-server.exe" : "llama-server");
  } finally {
    remove(staging);
    for (const p of partPaths) { const st = lstatSafe(p); if (st && st.isFile && !st.isSymlink) remove(p); }
  }
}

/* ---- what is installed ------------------------------------------------------------------------------------------- */

export interface InstalledBuild { id: string; tag: string; type: EngineBuildType; dir: string; server: string; inUse: boolean }

/** Pure of the network: the builds in the engines folder that carry PROMPIT's note and name a catalog build of this
 *  system. Not hashed here (that is what Use does); a folder without the note is not PROMPIT's and is not listed. */
export function installedBuilds(root: string): InstalledBuild[] {
  const out: InstalledBuild[] = [];
  const llamaDir = joinPath(root, LLAMA_FOLDER);
  const set = state().llama_binary ?? "";
  for (const b of catalog()) {
    const dir = joinPath(llamaDir, engineBuildFolder(b));
    const st = lstatSafe(dir);
    if (!st || !st.isDirectory || st.isSymlink) continue;
    let note: { id?: unknown } = {};
    try { note = JSON.parse(Deno.readTextFileSync(joinPath(dir, BUILD_NOTE))); } catch { continue; }
    if (note.id !== b.id) continue;
    const server = joinPath(dir, b.os === "windows" ? "llama-server.exe" : "llama-server");
    out.push({ id: b.id, tag: b.tag, type: b.type, dir, server, inUse: !!set && normAbs(set).toLowerCase() === normAbs(server).toLowerCase() });
  }
  return out;
}

/* ---- endpoints ----------------------------------------------------------------------------------------------------- */

const thisOs = () => IS_WIN ? "windows" : "linux";
let mismatchTold = false;

/** Pure: the remembered build in use no longer matches the card read locally (brief 7), or null. Only when PROMPIT can
 *  tell the card, and only for a build PROMPIT installed and that is the engine path now. */
export function buildMismatch(c: CardFacts, inUse: InstalledBuild | null): { now: EngineBuildType; want: EngineBuildType } | null {
  if (!inUse) return null;
  const p = proposeType(c);
  if (!p.type || p.type === inUse.type) return null;
  return { now: inUse.type, want: p.type };
}

/** POST /api/engines/status: what the PROVIDER menu, the Download window and UPDATES show. It only reads. */
export async function enginesStatusEndpoint(): Promise<Response> {
  const c = await cardFacts();
  const root = await enginesDir();
  const installed = "dir" in root ? installedBuilds(root.dir) : [];
  const inUse = installed.find((x) => x.inUse) ?? null;
  const offer = catalog().filter((b) => b.os === thisOs());
  const proposal = proposeType(c);
  const mismatch = buildMismatch(c, inUse);
  return json({
    ok: true,
    hosts: [ENGINE_FETCH_HOST, ENGINE_ASSET_HOST],
    refusal: downloadRefusal(c),
    folder: "dir" in root ? root.dir : null, folder_error: "error" in root ? root.error : null,
    llama_found: !!llamaBinary(),
    proposal: proposal.type, proposal_why: proposal.why,
    driver: c.driver,
    licence_notice: NVIDIA_LICENCE_NOTICE,
    builds: offer.map((b) => ({
      id: b.id, tag: b.tag, type: b.type, words: ENGINE_TYPE_WORDS[b.type],
      bytes: engineBuildBytes(b), unpacked: engineBuildUnpacked(b), ran_on: b.ranOn || null,
      files: b.archives.map((a) => ({ name: a.file, size: a.size, url: engineArchiveUrl(b, a) })),
      driver: b.type === "nvidia" ? nvidiaDriverVerdict(b.os, c.driver) : null,
    })),
    installed: installed.map((x) => ({ id: x.id, tag: x.tag, type: x.type, words: ENGINE_TYPE_WORDS[x.type], dir: x.dir, in_use: x.inUse })),
    remembered: state().llama_build ?? null,
    mismatch: mismatch ? { ...mismatch, now_words: ENGINE_TYPE_WORDS[mismatch.now], want_words: ENGINE_TYPE_WORDS[mismatch.want], installed: installed.some((x) => x.type === mismatch.want), told: mismatchTold } : null,
    job: job ? { id: job.id, phase: job.phase, archive: job.archive, archives: findBuild(job.id)?.archives.length ?? 0, bytes: job.part ? (lstatSafe(job.part)?.size ?? 0) + job.partBytes : job.partBytes, total: job.total, error: job.error, path: job.path, path_set: job.pathSet } : null,
  });
}

/** POST /api/engines/download { id, set_path }: the Download button, after the operator's confirm. Starts the job and
 *  answers at once; the page follows it through /api/engines/status. */
export async function enginesDownloadEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const b = findBuild(body && typeof body === "object" ? body.id : undefined);
  if (!b || b.os !== thisOs()) return json({ error: "there is no such llama.cpp build for this system in PROMPIT's list" }, 400);
  if (claiming || (job && job.phase !== "done" && job.phase !== "failed")) return json({ error: "a download is already running; wait for it to finish or cancel it" }, 409);
  // Claimed before the first wait: two presses sent together both passed the check above while the machine and the
  // folder were read, and then shared one .part (review of PR #60).
  claiming = true;
  try {
    return await startDownload(b, body);
  } finally { claiming = false; }
}

async function startDownload(b: EngineBuild, body: Record<string, unknown>): Promise<Response> {
  const c = await cardFacts();
  const no = downloadRefusal(c);
  if (no) { failed(b, no, false); return json({ error: no }, 409); }
  if (b.type === "nvidia") {
    const v = nvidiaDriverVerdict(b.os, c.driver);
    if (v.refuse) { failed(b, v.refuse, false); return json({ error: v.refuse }, 409); }
  }
  const root = await enginesDir();
  if ("error" in root) { failed(b, root.error, false); return json({ error: root.error }, 409); }
  const setPath = body.set_path === true;
  const j: Job = { id: b.id, started: Date.now(), phase: "fetch", archive: 0, part: null, partBytes: 0, total: engineBuildBytes(b), abort: new AbortController(), error: null, path: null, pathSet: false };
  job = j;
  loopAudit("_install", "engine-download", `${b.id}: started on the operator's press (${engineBuildBytes(b)} bytes from ${ENGINE_FETCH_HOST} and ${ENGINE_ASSET_HOST})`);
  (async () => {
    try {
      const server = await install(b, root.dir, j);
      j.path = server;
      loopAudit("_install", "engine-download", `${b.id}: installed in ${joinPath(joinPath(root.dir, LLAMA_FOLDER), engineBuildFolder(b))}, every file's SHA-256 checked before and after the move`);
      // The build is remembered only when it becomes the engine path (here, or later with Use).
      if (setPath) {
        const err = await setEnginePath(server, b);
        if (err) j.error = `Installed, but the engine path was not set: ${err}`;
        else j.pathSet = true;
      }
      j.phase = "done";
    } catch (e) {
      const err = e as Error & { mismatch?: boolean };
      j.error = failed(b, String(err.message).slice(0, 400), !!err.mismatch);
      j.phase = "failed";
    }
  })().catch(() => {});
  return json({ ok: true, started: b.id });
}

/** Set the engine path through Engine paths' own SAVE, so a downloaded build is checked and probed like any other. */
async function setEnginePath(server: string, b: EngineBuild): Promise<string | null> {
  const r = await llamaSettingsEndpoint(new Request("http://127.0.0.1/api/llama/settings", { method: "POST", body: JSON.stringify({ binary: server }) }));
  const said = await r.json().catch(() => ({})) as { error?: string };
  if (!r.ok) return said.error || "the engine path was not set";
  mutateState((st) => { st.llama_build = { id: b.id }; });
  loopAudit("_install", "engine-switch", `${b.id}: the engine path is now ${server}`);
  return null;
}

/** POST /api/engines/cancel: stop the running download; what it had is thrown away. */
export function enginesCancelEndpoint(): Response {
  if (!job || job.phase === "done" || job.phase === "failed") return json({ error: "no download is running" }, 409);
  job.abort.abort();
  return json({ ok: true });
}

/** POST /api/engines/use { id }: make an installed build the engine path, after checking every file again. */
export async function enginesUseEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const b = findBuild(body && typeof body === "object" ? body.id : undefined);
  if (!b || b.os !== thisOs()) return json({ error: "there is no such llama.cpp build for this system in PROMPIT's list" }, 400);
  const root = await enginesDir();
  if ("error" in root) return json({ error: root.error }, 409);
  const x = installedBuilds(root.dir).find((i) => i.id === b.id);
  if (!x) return json({ error: `llama.cpp ${b.tag} (${ENGINE_TYPE_WORDS[b.type]}) is not installed` }, 404);
  const why = await checkBuildFolder(b, x.dir, true);
  if (why) {
    loopAudit("_install", "engine-switch-refused", `${b.id}: ${why}`);
    return json({ error: `That build no longer matches what PROMPIT pinned (${why}), so it was not used. Remove it and download it again.` }, 409);
  }
  const err = await setEnginePath(x.server, b);
  if (err) { loopAudit("_install", "engine-switch-refused", `${b.id}: ${err}`); return json({ error: err }, 409); }
  mismatchTold = true;
  return json({ ok: true, path: x.server });
}

/** POST /api/engines/remove { id }: delete an installed build. Refused while the engine runs from it. If it was the
 *  engine path, the path is cleared, so PROMPIT never points at a folder that is gone. */
export async function enginesRemoveEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const b = findBuild(body && typeof body === "object" ? body.id : undefined);
  if (!b) return json({ error: "there is no such llama.cpp build in PROMPIT's list" }, 400);
  if (job && job.id === b.id && job.phase !== "done" && job.phase !== "failed") return json({ error: "that build is downloading; cancel it first" }, 409);
  const root = await enginesDir();
  if ("error" in root) return json({ error: root.error }, 409);
  const x = installedBuilds(root.dir).find((i) => i.id === b.id);
  if (!x) return json({ error: `llama.cpp ${b.tag} (${ENGINE_TYPE_WORDS[b.type]}) is not installed` }, 404);
  if (x.inUse && (llama.child || llama.starting)) return json({ error: "The engine is running from this build. Stop it first, then remove the build." }, 409);
  try { Deno.removeSync(x.dir, { recursive: true }); } catch (e) { return json({ error: `the build could not be removed: ${(e as Error).message}` }, 500); }
  if (x.inUse) {
    const r = await llamaSettingsEndpoint(new Request("http://127.0.0.1/api/llama/settings", { method: "POST", body: JSON.stringify({ binary: "" }) }));
    await r.body?.cancel().catch(() => {});
  }
  if (state().llama_build?.id === b.id) mutateState((st) => { st.llama_build = null; });
  loopAudit("_install", "engine-remove", `${b.id}: removed from ${x.dir}${x.inUse ? "; it was the engine path, which is now cleared" : ""}`);
  return json({ ok: true, cleared: x.inUse });
}

/** POST /api/engines/mismatch-seen: the page has said it once this run (brief 7: said, never acted on by itself). */
export function enginesMismatchSeenEndpoint(): Response {
  mismatchTold = true;
  return json({ ok: true });
}

/** For the suite: forget the job and the note. */
export function resetEnginesForTest(): void { job = null; claiming = false; mismatchTold = false; catalogOverride = null; afterMove = null; }
/** For the suite: wait for the running job. */
export async function engineJobSettled(): Promise<void> {
  for (let i = 0; i < 2000 && job && job.phase !== "done" && job.phase !== "failed"; i++) await new Promise((r) => setTimeout(r, 10));
}
