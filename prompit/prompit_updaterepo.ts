// prompit_updaterepo.ts
// UPDATES, step 2: "Check for updates". PROMPIT asks its own repository's Releases page which full release is the latest
// and, on the operator's press, fetches that release's update package. Everything after the fetch is Update from a file,
// unchanged (prompit_update.ts updateCheckEndpoint): the unpack child, the release signature under THIS install's pinned
// key, newer than the running version, one confirm, applied at the next start, the previous version kept.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.
//
// In the desktop app (prompit_update.ts availabilityFrom: `installer`), Update from a file stays refused (the shell owns the
// program files), and Download fetches the release's desktop installer instead: SHA256SUMS and SHA256SUMS.sig first, the
// signature checked under THIS install's pinned release key, the installer's SHA-256 against its signed line, the version
// newer; only then is it saved in the operator's Downloads folder, never over another file. PROMPIT never starts it and
// never runs sudo: the operator closes PROMPIT and runs it.
//
// The desktop app's own update (--shell-update, a shell that says it can act on it): the checked installer is kept in
// <install>/.prompit_update/installer/ instead, and one confirm installs it. Windows: PROMPIT writes the marker
// shell_update.json and closes; the SHELL starts the installer (outside the job that ends the server), never PROMPIT.
// Linux: PROMPIT asks through the system's own password box (/usr/bin/pkexec) to run ROOT_INSTALL_SCRIPT, which checks the
// file's SHA-256 again as root on a root-only copy and installs that copy; then it writes the marker and closes, and the
// shell opens it again. Whenever that cannot finish, the installer goes to Downloads with today's line.
//
// This server's own --allow-net stays loopback only. The two outside hosts, github.com:443 and
// release-assets.githubusercontent.com:443 (the engine Download's two, already approved), are the fetch child's alone
// (prompit_enginefetch.ts, in its second mode), and the child is started only:
//   - where Update from a file may run at all, or the desktop installer path (updateAvailability, canCheck), and
//   - after the operator allowed the connection once (the consent notice), and
//   - on a press of Check for updates or Download, or at the daily check the operator turned on (a check only, never a
//     download).
// Nothing identifies the operator or the install: no token, no login, no header of PROMPIT's own.

import { joinPath, lstatSafe, statSafe } from "./prompit_core.ts";
import { SCRIPT_DIR, PROMPIT_VERSION, userProfileDir } from "./prompit_config.ts";
import { state, mutateState, sanitizeUpdateRepo, isReportTime, type UpdateRepoState } from "./prompit_state.ts";
import { loopAudit } from "./prompit_record.ts";
import { json, broadcast } from "./prompit_wire.ts";
import { updateAvailability, updateCheckEndpoint, closeBlockers, closeBlockedWhy, closeEnds, closeSoon } from "./prompit_update.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { ENGINE_FETCH_HOST, ENGINE_ASSET_HOST } from "./prompit_enginecatalog.ts";
import { ENGINE_ENV_BLANKS } from "./prompit_engine.ts";
import { fileSha256 } from "./prompit_engines.ts";

/** The fetch child, beside the server and signed like it (INTEGRITY_REQUIRED): the engine Download's, in its update mode.
 *  Not a new file, so an install that predates this step can still take the release that brings it. */
export const UPDATE_FETCH_SCRIPT = "prompit_enginefetch.ts";
/** The two hosts the child may reach, in the order the window names them. */
export const UPDATE_HOSTS = [ENGINE_FETCH_HOST, ENGINE_ASSET_HOST] as const;
const CHECK_TIMEOUT_MS = 30_000;
/** 32 MB on a slow line (128 KB/s) takes about four minutes; fifteen is the limit. */
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
/** The daily check looks once a minute, as the morning report does. */
export const UPDATE_DAILY_TICK_MS = 60_000;
const DAY_MS = 24 * 3_600_000;
const TAG_RE = /^v\d{1,6}\.\d{1,6}(?:\.\d{1,6})?$/;

/** The update package's name in a release, as the child and prompit_package.ts name it (the suite holds the three equal). */
export function updatePackageName(tag: string): string { return `prompit-${tag.slice(1)}-linux.tar.gz`; }

/** The release's sums and their signature, as prompit_package.ts sums writes them (the suite holds them equal). */
export const SUMS_NAME = "SHA256SUMS";
export const SUMS_SIG_NAME = "SHA256SUMS.sig";
/** The desktop installer a release carries for this system, as the child names it (the suite holds them equal). */
export function desktopInstallerName(tag: string, os: string): string {
  return os === "windows" ? `PROMPIT-${tag.slice(1)}-setup.exe` : `prompit_${tag.slice(1)}_amd64.deb`;
}
/** The sums files are a few lines; an installer of up to 200 MB on a slow line (128 KB/s) takes about 27 minutes. */
const SUMS_TIMEOUT_MS = 2 * 60_000;
const INSTALLER_TIMEOUT_MS = 60 * 60_000;

type Avail = ReturnType<typeof updateAvailability>;
/** Where a check may run: where Update from a file may, or the desktop app's installer path. */
const canCheck = (av: Avail) => av.ok || !!av.installer;

export type UpdateRunner = (args: string[], timeoutMs: number) => Promise<{ code: number; out: string; err: string }>;

/** Run the child with this deno, from the install's folder: no stdin, output capped, a time limit. */
const runChild: UpdateRunner = async (args, timeoutMs) => {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const r = await new Deno.Command(Deno.execPath(), { args, cwd: SCRIPT_DIR, stdin: "null", stdout: "piped", stderr: "piped", env: ENGINE_ENV_BLANKS, signal }).output();
    const dec = new TextDecoder();
    return { code: r.code, out: dec.decode(r.stdout.subarray(0, 65536)), err: dec.decode(r.stderr.subarray(0, 8192)) };
  } catch (e) {
    return { code: -1, out: "", err: signal.aborted ? "timed out" : `${(e as Error).name}: ${(e as Error).message}` };
  }
};
let runner: UpdateRunner = runChild;
/** The suite runs the child its own way (a stand-in for GitHub), and counts every start. */
export function setUpdateRunnerForTest(r: UpdateRunner | null): void { runner = r ?? runChild; }

/** The child's permission line and arguments. Pure, so the suite pins it. A check writes nothing; a download writes only
 *  its one `.part`. */
export function updateRepoChildArgs(mode: "check"): string[];
export function updateRepoChildArgs(mode: "download", tag: string, part: string): string[];
export function updateRepoChildArgs(mode: "check" | "download", tag?: string, part?: string): string[] {
  const base = ["run", "--no-prompt", "--no-config", "--no-npm", "--no-remote", "--allow-import=127.0.0.1:1", `--allow-net=${ENGINE_FETCH_HOST}:443,${ENGINE_ASSET_HOST}:443`];
  if (mode === "check") return [...base, joinPath(SCRIPT_DIR, UPDATE_FETCH_SCRIPT), "update-check"];
  return [...base, `--allow-write=${part}`, joinPath(SCRIPT_DIR, UPDATE_FETCH_SCRIPT), "update-download", String(tag), String(part)];
}

function lastJson(out: string): { ok?: boolean; error?: string; tag?: unknown; bytes?: unknown } {
  try { const v = JSON.parse(out.trim().split(/\r?\n/).pop() || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

/** What is stored, read strictly. */
function repo(): UpdateRepoState { return sanitizeUpdateRepo(state().update_repo); }
/** One change, stored read strictly again. */
function saveRepo(fn: (u: UpdateRepoState) => void): UpdateRepoState {
  const s = mutateState((st) => { const u = sanitizeUpdateRepo(st.update_repo); fn(u); st.update_repo = sanitizeUpdateRepo(u); });
  return sanitizeUpdateRepo(s.update_repo);
}

/** Whether a tag is strictly newer than the running version. */
async function newerThanRunning(tag: string): Promise<boolean> {
  const a = await import("./prompit_apply.ts");
  const t = a.parseVersion(tag), me = a.parseVersion(PROMPIT_VERSION);
  return !!t && !!me && a.compareVersions(t, me) > 0;
}

/** The found release, only while it is newer than what runs: once it (or a newer one) is installed, it is no longer said. */
async function foundNow(u: UpdateRepoState): Promise<string | null> {
  return u.found && await newerThanRunning(u.found) ? u.found : null;
}

function audit(kind: "update-check" | "update-download" | "update-refused" | "update-sums" | "update-saved" | "update-install", text: string): void {
  loopAudit("_install", kind, text);
}

let busy = false;

type Why = "press" | "daily" | "start";
const WHY_WORDS: Record<Why, string> = { press: "on the operator's press", daily: "at the daily check", start: "at start (the daily check was missed)" };

/** One check. Starts the child only where Update from a file may run, after the operator's allow, and never twice at
 *  once. The answer, and one audit line for what it came to. `now` is the moment it is marked as tried (the minute's
 *  look passes its own). */
export async function runRepoCheck(why: Why, now = Date.now()): Promise<{ ok: true; tag: string; newer: boolean } | { ok: false; error: string; status: number }> {
  const av = updateAvailability();
  if (!canCheck(av)) return { ok: false, error: av.why ?? "updates are not available here", status: 409 };
  if (!repo().consent) return { ok: false, error: "Check for updates has not been allowed to connect yet", status: 409 };
  if (busy) return { ok: false, error: "a check or a download is already running; wait for it to finish", status: 409 };
  busy = true;
  try {
    // Marked BEFORE the child starts: a check that cannot be marked would be tried again every minute.
    saveRepo((u) => { u.tried = now; });
    const r = await runner(updateRepoChildArgs("check"), CHECK_TIMEOUT_MS);
    const said = lastJson(r.out);
    if (r.code !== 0 || said.ok !== true || typeof said.tag !== "string" || !TAG_RE.test(said.tag)) {
      const error = String(said.error || `could not check: ${(r.err || "the check did not finish").slice(0, 300)}`).slice(0, 400);
      audit("update-check", `${WHY_WORDS[why]}: ${error}`);
      return { ok: false, error, status: 502 };
    }
    const tag = said.tag, newer = await newerThanRunning(tag);
    saveRepo((u) => { u.checked = Date.now(); u.found = newer ? tag : null; });
    audit("update-check", `${WHY_WORDS[why]}: the latest full release on ${ENGINE_FETCH_HOST} is ${tag}; ${newer ? "newer than" : "not newer than"} ${PROMPIT_VERSION}`);
    if (newer) broadcast({ event: "UPDATE_FOUND", payload: { version: tag } });
    return { ok: true, tag, newer };
  } finally { busy = false; }
}

/** POST /api/update/repo/status: what the UPDATES window and the rail's dot show. It only reads. */
export async function updateRepoStatusEndpoint(): Promise<Response> {
  const av = updateAvailability(), u = repo(), can = canCheck(av);
  const found = can ? await foundNow(u) : null;
  return json({
    available: can, installer: !!av.installer, why: av.why, version: PROMPIT_VERSION, hosts: UPDATE_HOSTS,
    // Found is said only where it can be taken: never where updates are refused (no dot, no notice there).
    consent: u.consent, daily: u.daily, at: u.at, checked: u.checked || null, found, busy,
    // The desktop installer saved to Downloads in this run, while it is the one found.
    saved: av.installer && saved && found === saved.version ? saved : null,
    // --shell-update only (each said only when there is something to say, so the answer is as before without it): the
    // switch; what the last self-install came to, read from the marker at this start; and, where the installer could
    // not be put in Downloads, where it is.
    ...(av.installer && av.shell ? { shell: true } : {}),
    ...(av.installer && selfResult ? { self: selfResult } : {}),
    ...(av.installer && manual ? { manual } : {}),
  });
}

/** POST /api/update/repo/consent { allow: true }: the operator's Allow, remembered. Cancel never reaches the server. */
export async function updateRepoConsentEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const av = updateAvailability();
  if (!canCheck(av)) return json({ error: av.why }, 409);
  if (body.allow !== true) return json({ error: "only an allow is sent here" }, 400);
  saveRepo((u) => { u.consent = true; });
  return json({ ok: true });
}

/** POST /api/update/repo/check: Check for updates, pressed. */
export async function updateRepoCheckEndpoint(): Promise<Response> {
  const r = await runRepoCheck("press");
  if (!r.ok) {
    // A check that ran has its own audit line (runRepoCheck); one refused before any connection gets this one.
    if (r.status === 409) audit("update-refused", `check for updates: ${r.error}`);
    return json({ error: r.error, needs_consent: r.status === 409 && !repo().consent && canCheck(updateAvailability()) }, r.status);
  }
  return json({ ok: true, tag: r.tag, newer: r.newer, found: r.newer ? r.tag : null });
}

/** POST /api/update/repo/daily { on, at }: the daily check. On needs the operator's allow first; the time is "HH:MM". */
export async function updateRepoDailyEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const av = updateAvailability();
  if (!canCheck(av)) return json({ error: av.why }, 409);
  if (typeof body.on !== "boolean") return json({ error: "on must be true or false" }, 400);
  if (body.at !== undefined && !isReportTime(body.at)) return json({ error: "the time must be HH:MM (24-hour)" }, 400);
  if (body.on && !repo().consent) return json({ error: "Check for updates has not been allowed to connect yet", needs_consent: true }, 409);
  const at = isReportTime(body.at) ? body.at : null;
  const u = saveRepo((x) => { x.daily = body.on === true; if (at) x.at = at; });
  return json({ ok: true, daily: u.daily, at: u.at });
}

/** POST /api/update/repo/download { version }: fetch the found release's package, then check it exactly as Update from a
 *  file does. In the desktop app: fetch, check and save its installer instead (installerDownload). The download folder
 *  goes, pass or fail. */
export async function updateRepoDownloadEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const av = updateAvailability();
  const refuse = (why: string, status: number) => { audit("update-refused", `${av.ok ? "download" : "installer download"}: ${why}`); return json({ error: why }, status); };
  if (!canCheck(av)) return refuse(av.why ?? "updates are not available here", 409);
  const u = repo();
  if (!u.consent) return refuse("Check for updates has not been allowed to connect yet", 409);
  const tag = await foundNow(u);
  if (!tag || body.version !== tag) return refuse("that is not the newer release the last check found; check again", 409);
  if (busy) return refuse("a check or a download is already running; wait for it to finish", 409);
  busy = true;
  let dir = "";
  try {
    // The desktop app: its installer, never the package (Update from a file stays refused there).
    if (!av.ok) {
      // Its own update (--shell-update) closes PROMPIT at the end, so it is refused outright while anything is going:
      // at the press, here, and again at the yes (updateRepoInstallEndpoint).
      if (av.shell) {
        const b = closeBlockers();
        if (b.length) return refuse(closeBlockedWhy(b), 409);
      }
      return await installerDownload(tag, refuse, !!av.shell);
    }
    const a = await import("./prompit_apply.ts");
    const upd = joinPath(SCRIPT_DIR, a.UPDATE_DIR);
    // First of all, as Update from a file: nothing is fetched over an update that waits for the next start.
    if (lstatSafe(joinPath(upd, a.PENDING_FILE))) return refuse("an update is already waiting for the next start. Press \"Cancel the update\" first to get another", 409);
    const name = updatePackageName(tag);
    dir = joinPath(upd, `download-${crypto.randomUUID().slice(0, 8)}`);
    const part = joinPath(dir, name + ".part"), pkg = joinPath(dir, name);
    if (dir.includes(",")) { dir = ""; return refuse("this install's path holds a comma, which a permission line cannot carry", 409); }
    Deno.mkdirSync(upd, { recursive: true });
    Deno.mkdirSync(dir);
    audit("update-download", `${tag}: started on the operator's press, from ${UPDATE_HOSTS.join(" and ")}`);
    const r = await runner(updateRepoChildArgs("download", tag, part), DOWNLOAD_TIMEOUT_MS);
    const said = lastJson(r.out);
    if (r.code !== 0 || said.ok !== true) return refuse(`${tag} was not downloaded: ${String(said.error || (r.err || "the download did not finish").slice(0, 300)).slice(0, 400)}`, 502);
    const st = lstatSafe(part);
    if (!st || !st.isFile || st.isSymlink || st.size <= 0 || st.size !== said.bytes) return refuse(`${tag} was not written as the download said`, 502);
    Deno.renameSync(part, pkg);
    audit("update-download", `${tag}: ${st.size} bytes from ${UPDATE_HOSTS.join(" and ")}; checked now as Update from a file checks a package`);
    // Exactly Update from a file: its own endpoint, given the downloaded file's full path. It refuses, audits and says why
    // in its own words, or stages the release for the one confirm.
    return await updateCheckEndpoint(new Request("http://127.0.0.1/api/update/check", { method: "POST", body: JSON.stringify({ path: pkg }) }));
  } catch (e) {
    return refuse(`${tag} could not be downloaded: ${(e as Error).message}`, 500);
  } finally {
    // The .part, the package and their folder go, pass or fail.
    if (dir) clear(dir);
    busy = false;
  }
}

/* ---- the desktop app's installer ------------------------------------------------------------------------------------ */

/** The installer saved to Downloads in this run (not stored: after a restart a press finds it there and uses it). */
let saved: { version: string; name: string; folder: string; os: string } | null = null;
let downloadsForTest: string | null = null;
/** The suite's own Downloads folder. Nothing else calls it. */
export function setDownloadsDirForTest(d: string | null): void { downloadsForTest = d; }
let osForTest: string | null = null;
/** The suite runs the Windows path on Linux, and the other way round. Nothing else calls it. */
export function setInstallerOsForTest(os: string | null): void { osForTest = os; }
const installerOs = () => (osForTest ?? Deno.build.os) === "windows" ? "windows" : "linux";

/** The operator's Downloads folder, or null. */
async function downloadsDir(): Promise<string | null> {
  return downloadsForTest ?? await userProfileDir().then((p) => p ? joinPath(p, "Downloads") : null);
}

/** SHA256SUMS read strictly: every line `<64 lowercase hex>  <name>` (sha256sum's format), the file ending in a newline,
 *  and `name` listed exactly once. Its SHA-256, or why not. Pure. */
export function sumsLine(text: string, name: string): { ok: true; sha256: string } | { ok: false; why: string } {
  if (!text) return { ok: false, why: "SHA256SUMS is empty" };
  if (!text.endsWith("\n")) return { ok: false, why: "SHA256SUMS does not end with a newline, as sha256sum writes it" };
  const lines = text.slice(0, -1).split("\n");
  const hits: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]{1,200})$/.exec(lines[i]);
    if (!m) return { ok: false, why: `line ${i + 1} of SHA256SUMS is not "<64 lowercase hex>  <name>"` };
    if (m[2] === name) hits.push(m[1]);
  }
  if (!hits.length) return { ok: false, why: `SHA256SUMS lists no ${name}` };
  if (hits.length > 1) return { ok: false, why: `SHA256SUMS lists ${name} more than once` };
  return { ok: true, sha256: hits[0] };
}

/** One file of the release, fetched by the child to `<dir>/<name>.part`, then named `<dir>/<name>`. The bytes, or why not. */
async function fetchOne(tag: string, dir: string, name: string, timeoutMs: number): Promise<number | string> {
  const part = joinPath(dir, name + ".part");
  const r = await runner(updateRepoChildArgs("download", tag, part), timeoutMs);
  const said = lastJson(r.out);
  if (r.code !== 0 || said.ok !== true) return `${name} was not downloaded: ${String(said.error || (r.err || "the download did not finish").slice(0, 300)).slice(0, 400)}`;
  const st = lstatSafe(part);
  if (!st || !st.isFile || st.isSymlink || st.size <= 0 || st.size !== said.bytes) return `${name} was not written as the download said`;
  Deno.renameSync(part, joinPath(dir, name));
  return st.size;
}

/** Copy to a NEW file (never over another; a copy cut off part-way is removed, as it is ours). */
async function copyNew(from: string, to: string): Promise<void> {
  const src = await Deno.open(from, { read: true });
  let out: Deno.FsFile | null = null;
  try {
    out = await Deno.open(to, { write: true, createNew: true });
    const buf = new Uint8Array(1024 * 1024);
    for (;;) {
      const n = await src.read(buf);
      if (n === null) break;
      let off = 0;
      while (off < n) off += await out.write(buf.subarray(off, n));
    }
  } catch (e) {
    if (out) { try { out.close(); } catch { /* closed */ } out = null; try { Deno.removeSync(to); } catch { /* said below */ } }
    throw e;
  } finally {
    src.close();
    if (out) out.close();
  }
}

/** The desktop app's Download: SHA256SUMS and its signature under this install's pinned RELEASE key (not the seal key),
 *  the installer's SHA-256 against its one signed line, newer than this version; then saved in Downloads, never over
 *  another file. Its work folder goes, pass or fail. PROMPIT never starts the installer. Called while `busy` is held. */
async function installerDownload(tag: string, refuse: (why: string, status: number) => Response, shell = false): Promise<Response> {
  const pin = state().signing_fingerprint ?? null;
  if (!pin) return refuse("this install has no pinned signing key, so no installer can be checked against it", 409);
  const os = installerOs();
  const name = desktopInstallerName(tag, os);
  const a = await import("./prompit_apply.ts");
  const upd = joinPath(SCRIPT_DIR, a.UPDATE_DIR);
  if (shell) {
    // Pressed again after a No: the kept file is used once it hashes to its signed value again; otherwise it goes and
    // the release is fetched anew.
    const k = kept;
    if (k && k.version === tag && k.os === os && await keptIntact(k)) {
      audit("update-download", `${tag} installer: the checked ${name} kept by an earlier press hashes to its signed value again; used as it is`);
      return json({ ok: true, installer: { version: tag, name, os, kept: true } });
    }
    dropKept();
  }
  const folder = shell ? null : await downloadsDir();
  if (!shell) {
    if (!folder) return refuse("this computer's Downloads folder could not be found", 409);
    if (!statSafe(folder)?.isDirectory) return refuse(`there is no Downloads folder at ${folder}`, 409);
  }
  const dir = joinPath(upd, `installer-${crypto.randomUUID().slice(0, 8)}`);
  if (dir.includes(",")) return refuse("this install's path holds a comma, which a permission line cannot carry", 409);
  Deno.mkdirSync(upd, { recursive: true });
  Deno.mkdirSync(dir);
  const hosts = UPDATE_HOSTS.join(" and ");
  try {
    audit("update-download", `${tag} installer: started on the operator's press, from ${hosts}`);
    for (const f of [SUMS_NAME, SUMS_SIG_NAME]) {
      const got = await fetchOne(tag, dir, f, SUMS_TIMEOUT_MS);
      if (typeof got === "string") return refuse(`${tag}: ${got}`, 502);
    }
    const sums = joinPath(dir, SUMS_NAME);
    const before = Deno.readFileSync(sums);
    // The signer is loaded when needed, as the server and the update check load it.
    const v = await (await import("./prompit_sign.ts")).verifySeal(sums, pin);
    const after = Deno.readFileSync(sums);
    let bad: string | null = null;
    if (v.status !== "ok") {
      bad = v.fingerprint && v.fingerprint !== pin
        ? `SHA256SUMS of ${tag} is signed by another key (${v.fingerprint}), not this install's release key (${pin})`
        : `SHA256SUMS of ${tag} does not pass its signature check under this install's release key: ${v.why ?? "it is not signed"}`;
    } else if (before.length !== after.length || before.some((b, i) => b !== after[i])) bad = `SHA256SUMS of ${tag} changed while it was checked`;
    const line = bad ? null : sumsLine(new TextDecoder("utf-8", { fatal: false }).decode(after), name);
    if (line && !line.ok) bad = `${tag}: ${line.why}`;
    if (bad || !line || !line.ok) {
      audit("update-sums", `${tag}: refused: ${bad}`);
      return refuse(String(bad), 502);
    }
    audit("update-sums", `${tag}: SHA256SUMS is signed by this install's release key ${pin}, and lists ${name} once`);
    const got = await fetchOne(tag, dir, name, INSTALLER_TIMEOUT_MS);
    if (typeof got === "string") return refuse(`${tag}: ${got}`, 502);
    const file = joinPath(dir, name);
    if (await fileSha256(file) !== line.sha256) return refuse(`${tag}: ${name} does not match its line in the signed SHA256SUMS`, 502);
    if (!await newerThanRunning(tag)) return refuse(`${tag} is not newer than ${PROMPIT_VERSION}`, 409);
    audit("update-download", `${tag} installer: ${name}, ${got} bytes from ${hosts}; it matches the signed SHA256SUMS`);
    if (shell) {
      // Kept in <install>/.prompit_update/installer/, a folder made new for this press (an older file there goes first).
      const keepDir = joinPath(upd, KEPT_DIR);
      clear(keepDir);
      Deno.mkdirSync(keepDir);
      const path = joinPath(keepDir, name);
      Deno.renameSync(file, path);
      kept = { version: tag, name, os, sha256: line.sha256, path };
      audit("update-saved", `${tag}: kept ${path} for the desktop app's own update`);
      return json({ ok: true, installer: { version: tag, name, os, kept: true } });
    }
    const target = joinPath(folder!, name);
    const there = lstatSafe(target);
    if (there) {
      // Never written over. One that is already this installer (an earlier press) is used as it is.
      const same = there.isFile && !there.isSymlink && there.size === got && await fileSha256(target) === line.sha256;
      if (!same) return refuse(`${target} is already there and is not this installer. It was left as it is: move or rename it, then press again`, 409);
      audit("update-saved", `${tag}: ${target} was already there and matches the signed SHA256SUMS; used as it is`);
    } else {
      await copyNew(file, target);
      if (await fileSha256(target) !== line.sha256) {
        try { Deno.removeSync(target); } catch { /* said below */ }
        return refuse(`${tag}: the copy in ${folder} did not match the signed SHA256SUMS, and was removed`, 500);
      }
      audit("update-saved", `${tag}: saved ${target}`);
    }
    saved = { version: tag, name, folder: folder!, os };
    return json({ ok: true, installer: saved });
  } finally {
    clear(dir);
  }
}

/** Remove the download folder, never through a link. */
function clear(p: string): void {
  const st = lstatSafe(p);
  if (!st) return;
  try { Deno.removeSync(p, { recursive: st.isDirectory && !st.isSymlink }); } catch { /* said by the next attempt */ }
}

/* ---- the desktop app installs its own update (--shell-update) ------------------------------------------------------ */

/** Inside .prompit_update: the folder the checked installer is kept in, and the marker the shell reads when PROMPIT ends
 *  (DESKTOP_CONTRACT.md, "Self-install (`--shell-update`)"). */
export const KEPT_DIR = "installer";
export const SHELL_MARKER_NAME = "shell_update.json";
/** The marker's fields, in the order they are written (the suite holds them equal to the contract's). */
export const SHELL_MARKER_FIELDS = { installer: ["v", "kind", "file", "sha256", "version", "from", "at"], restart: ["v", "kind", "version", "from", "at"] } as const;
/** A marker older than this is not acted on at a start. */
const MARKER_MAX_AGE_MS = 7 * DAY_MS;
/** The system's own password box. Only this path; nothing on PATH. */
export const PKEXEC = "/usr/bin/pkexec";
/** The Linux install's limit; then it is ended and counted as failed. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** Run as root by pkexec, with exactly two arguments: the kept .deb ($1) and its signed SHA-256 ($2). It refuses a $2 that
 *  is not 64 lowercase hexadecimal characters, copies the file into a new folder only root can enter, checks the COPY's
 *  SHA-256 against $2 (so a file swapped after PROMPIT's own check is refused here), installs that copy, and removes the
 *  folder. Absolute program paths; every failing step ends it non-zero (never 126 or 127, pkexec's own two). It holds no
 *  text from a request, a release or a file. */
export const ROOT_INSTALL_SCRIPT = [
  `[ "$#" -eq 2 ] || exit 2`,
  `case "$2" in *[!0-9a-f]*) exit 2;; esac`,
  `[ "\${#2}" -eq 64 ] || exit 2`,
  `d=$(/usr/bin/mktemp -d) || exit 3`,
  `trap '/usr/bin/rm -rf -- "$d"' EXIT`,
  `/usr/bin/cp -- "$1" "$d/update.deb" || exit 4`,
  `printf '%s  %s\\n' "$2" "$d/update.deb" | /usr/bin/sha256sum -c --status - || exit 5`,
  `/usr/bin/apt-get install -y "$d/update.deb" || exit 6`,
].join("\n");
/** pkexec's arguments: the script and its two values, each its own argument, never pasted into the script's text. */
export function rootInstallArgs(deb: string, sha256: string): string[] {
  return ["/bin/sh", "-c", ROOT_INSTALL_SCRIPT, "prompit-update", deb, sha256];
}
/** The closed list of reasons a Linux install did not finish. */
export const INSTALL_REASONS = {
  password: "the password box was closed or the password was refused",
  time: "the install took too long",
  refused: "the system's installer refused it",
} as const;
/** The reason for an exit that was not 0. Pure. */
export function installReason(code: number, timedOut: boolean): string {
  if (timedOut) return INSTALL_REASONS.time;
  if (code === 126 || code === 127) return INSTALL_REASONS.password;
  return INSTALL_REASONS.refused;
}

export type InstallRunner = (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number; out: string; err: string; timedOut: boolean }>;
/** pkexec, with no shell of PROMPIT's own in between: no stdin, output capped, a time limit. */
const runInstall: InstallRunner = async (cmd, args, timeoutMs) => {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const r = await new Deno.Command(cmd, { args, stdin: "null", stdout: "piped", stderr: "piped", signal }).output();
    const dec = new TextDecoder();
    return { code: r.code, out: dec.decode(r.stdout.subarray(0, 65536)), err: dec.decode(r.stderr.subarray(0, 8192)), timedOut: signal.aborted };
  } catch (e) {
    return { code: -1, out: "", err: `${(e as Error).name}: ${(e as Error).message}`, timedOut: signal.aborted };
  }
};
let installRunner: InstallRunner = runInstall;
let pkexecForTest: string | null = null;
/** The suite's stand-in for pkexec (and the path looked for). Nothing else calls it. */
export function setInstallRunnerForTest(r: InstallRunner | null, pkexecPath: string | null = null): void { installRunner = r ?? runInstall; pkexecForTest = pkexecPath; }

/** The checked installer kept for the next confirm, in this run only (after a restart it is fetched and checked anew). */
let kept: { version: string; name: string; os: string; sha256: string; path: string } | null = null;
/** What the last self-install came to, from the marker read at this start. */
let selfResult: { outcome: "updated" | "not-installed"; from: string; to: string } | null = null;
/** Where the installer is when it could not be put in Downloads. */
let manual: { version: string; name: string; folder: string; os: string; moved: false } | null = null;

/** The kept file is still a plain file at its signed SHA-256. */
async function keptIntact(k: NonNullable<typeof kept>): Promise<boolean> {
  const st = lstatSafe(k.path);
  try { return !!st && st.isFile && !st.isSymlink && await fileSha256(k.path) === k.sha256; } catch { return false; }
}
/** Forget the kept installer and remove its folder. */
function dropKept(): void {
  kept = null;
  clear(joinPath(joinPath(SCRIPT_DIR, ".prompit_update"), KEPT_DIR));
}

/** The marker's exact text. Pure. */
export function shellMarkerText(m: { kind: "installer"; file: string; sha256: string; version: string; from: string; at: number } | { kind: "restart"; version: string; from: string; at: number }): string {
  return m.kind === "installer"
    ? JSON.stringify({ v: 1, kind: "installer", file: m.file, sha256: m.sha256, version: m.version, from: m.from, at: m.at })
    : JSON.stringify({ v: 1, kind: "restart", version: m.version, from: m.from, at: m.at });
}
/** Written in one step: a new temporary file, then a rename over the marker's name. */
function writeMarker(text: string): void {
  const upd = joinPath(SCRIPT_DIR, ".prompit_update");
  Deno.mkdirSync(upd, { recursive: true });
  const tmp = joinPath(upd, `${SHELL_MARKER_NAME}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    Deno.writeTextFileSync(tmp, text, { createNew: true });
    Deno.renameSync(tmp, joinPath(upd, SHELL_MARKER_NAME));
  } catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
}

/** A marker read strictly: exactly its fields, of its kind, not older than seven days. Pure. */
export function readShellMarker(text: string, now: number): { ok: true; kind: "installer" | "restart"; file: string | null; version: string; from: string } | { ok: false; why: string } {
  let m: unknown;
  try { m = JSON.parse(text); } catch { return { ok: false, why: "it is not JSON" }; }
  if (!m || typeof m !== "object" || Array.isArray(m)) return { ok: false, why: "it is not an object" };
  const o = m as Record<string, unknown>;
  const kind = o.kind === "installer" || o.kind === "restart" ? o.kind : null;
  if (o.v !== 1 || !kind) return { ok: false, why: "its v or kind is not one PROMPIT writes" };
  const keys = Object.keys(o);
  const want: readonly string[] = SHELL_MARKER_FIELDS[kind];
  if (keys.length !== want.length || !want.every((k) => keys.includes(k))) return { ok: false, why: "its fields are not the marker's" };
  if (typeof o.version !== "string" || !TAG_RE.test(o.version) || typeof o.from !== "string" || !TAG_RE.test(o.from)) return { ok: false, why: "a version in it is not one" };
  if (typeof o.at !== "number" || !Number.isSafeInteger(o.at) || o.at <= 0) return { ok: false, why: "its time is not one" };
  if (now - o.at > MARKER_MAX_AGE_MS) return { ok: false, why: "it is older than 7 days" };
  if (kind === "installer") {
    if (o.file !== desktopInstallerName(o.version, "windows")) return { ok: false, why: "its file is not this version's installer" };
    if (typeof o.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(o.sha256)) return { ok: false, why: "its sha256 is not one" };
  }
  return { ok: true, kind, file: kind === "installer" ? String(o.file) : null, version: o.version, from: o.from };
}

/** Move the kept installer to Downloads, never over another file (one there already at the same hash is used). Says
 *  where it is now; sets what the window's manual line reads. */
async function toDownloads(version: string, name: string, os: string, path: string, sha256: string | null): Promise<void> {
  const keptFolder = path.slice(0, path.length - name.length - 1);
  manual = null;
  const st = lstatSafe(path);
  if (!st || !st.isFile || st.isSymlink) return;
  const folder = await downloadsDir().catch(() => null);
  try {
    if (!folder || !statSafe(folder)?.isDirectory) throw new Error("there is no Downloads folder");
    const target = joinPath(folder, name);
    const there = lstatSafe(target);
    if (there) {
      const same = !!sha256 && there.isFile && !there.isSymlink && await fileSha256(target) === sha256;
      if (!same) throw new Error(`${target} is already there and is not this installer`);
    } else await copyNew(path, target);
    clear(keptFolder);
    saved = { version, name, folder, os };
    audit("update-saved", `${version}: the installer was put in ${target}`);
  } catch (e) {
    manual = { version, name, folder: keptFolder, os, moved: false };
    audit("update-saved", `${version}: the installer could not be put in Downloads (${(e as Error).message}); it is at ${path}`);
  }
}

/** POST /api/update/repo/install { version, yes }: the desktop app's own update, on the operator's page only. Without yes
 *  it answers what would end; refused while a run or task goes (at the press and again at the yes). On yes the kept
 *  installer is hashed again; Windows: the marker, then PROMPIT closes and the shell starts it; Linux: pkexec runs
 *  ROOT_INSTALL_SCRIPT, then the marker and the close. */
export async function updateRepoInstallEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const av = updateAvailability();
  const refuse = (why: string, status: number, more: Record<string, unknown> = {}) => { audit("update-refused", `install: ${why}`); return json({ error: why, ...more }, status); };
  if (!av.installer || !av.shell) return refuse(av.installer ? "this desktop app installs no update itself; run the installer from Downloads" : av.why ?? "updates are not available here", 409);
  const tag = await foundNow(repo());
  const k = kept;
  if (!k || !tag || k.version !== tag || body.version !== tag) return refuse("no checked installer for that version is waiting; press Update again", 409);
  if (busy) return refuse("a check, a download or an install is already running; wait for it to finish", 409);
  const blockers = closeBlockers();
  if (blockers.length) return refuse(closeBlockedWhy(blockers), 409, { blockers });
  // closeEnds' last line says to start PROMPIT again; here it opens again by itself.
  if (body.yes !== true) return json({ needs_yes: true, ends: closeEnds().slice(0, -1), os: k.os });
  busy = true;
  try {
    if (!await keptIntact(k)) {
      dropKept();
      return refuse("the installer changed after it was checked", 409);
    }
    if (k.os === "windows") {
      writeMarker(shellMarkerText({ kind: "installer", file: k.name, sha256: k.sha256, version: k.version, from: PROMPIT_VERSION, at: Date.now() }));
      audit("update-install", `${PROMPIT_VERSION} -> ${k.version}: ${k.name} (${k.sha256}) handed to the desktop app, which starts it once PROMPIT has closed`);
      if (!closeSoon()) return refuse("PROMPIT cannot close itself from here; close its window instead", 500);
      return json({ ok: true, closing: true });
    }
    const pkexec = pkexecForTest ?? PKEXEC;
    const fallback = async (why: string) => {
      const name = k.name, path = k.path;
      kept = null;
      await toDownloads(k.version, name, k.os, path, k.sha256);
      return refuse(`PROMPIT ${k.version} was not installed: ${why}`, 409);
    };
    const pk = statSafe(pkexec);
    if (!pk || !pk.isFile) return await fallback(`this system has no ${PKEXEC}, so PROMPIT cannot ask for the administrator password`);
    audit("update-install", `${PROMPIT_VERSION} -> ${k.version}: asking the system's password box to install ${k.name} (${k.sha256})`);
    const r = await installRunner(pkexec, rootInstallArgs(k.path, k.sha256), INSTALL_TIMEOUT_MS);
    const said = redactSecrets(`${r.out}\n${r.err}`.trim()).slice(0, 600);
    audit("update-install", `${k.version}: the system's installer ended with ${r.timedOut ? "the time limit" : `exit ${r.code}`}${said ? `: ${said}` : ""}`);
    if (r.code !== 0 || r.timedOut) return await fallback(installReason(r.code, r.timedOut));
    const now = closeBlockers();
    if (now.length) {
      // Installed, but something started meanwhile: nothing closes and no marker is written.
      dropKept();
      return json({ ok: true, closing: false, message: `PROMPIT ${k.version} is installed. It is used the next time PROMPIT starts.` });
    }
    writeMarker(shellMarkerText({ kind: "restart", version: k.version, from: PROMPIT_VERSION, at: Date.now() }));
    if (!closeSoon()) return refuse("PROMPIT cannot close itself from here; close its window instead", 500);
    return json({ ok: true, closing: true });
  } catch (e) {
    return refuse(`the update could not be started: ${(e as Error).message}`, 500);
  } finally { busy = false; }
}

/** At the start, after the signature check (beside noteUpdateResult): the marker the last self-install left, read once
 *  and removed. Said in the UPDATES window and the audit; a bad or old marker only in the audit. */
export async function noteShellUpdate(now = Date.now()): Promise<void> {
  const upd = joinPath(SCRIPT_DIR, ".prompit_update");
  const p = joinPath(upd, SHELL_MARKER_NAME);
  const st = lstatSafe(p);
  if (!st) return;
  let text = "";
  try { if (st.isFile && !st.isSymlink && st.size <= 4096) text = Deno.readTextFileSync(p); } catch { /* read as bad */ }
  clear(p);
  const m = readShellMarker(text, now);
  if (!m.ok) { audit("update-install", `at start: the desktop app's update marker was removed unread: ${m.why}`); return; }
  const a = await import("./prompit_apply.ts");
  const want = a.parseVersion(m.version), me = a.parseVersion(PROMPIT_VERSION);
  const keepDir = joinPath(upd, KEPT_DIR);
  if (want && me && a.compareVersions(want, me) === 0) {
    selfResult = { outcome: "updated", from: m.from, to: m.version };
    audit("update-install", `at start: updated from ${m.from} to ${m.version}`);
    clear(keepDir);
    return;
  }
  selfResult = { outcome: "not-installed", from: m.from, to: m.version };
  audit("update-install", `at start: the update to ${m.version} was not installed; ${PROMPIT_VERSION} is running`);
  const os = m.kind === "installer" ? "windows" : "linux";
  const name = m.file ?? desktopInstallerName(m.version, os);
  await toDownloads(m.version, name, os, joinPath(keepDir, name), null);
}

/** The suite forgets what a press kept and what a start read. Nothing else calls it. */
export function resetSelfInstallForTest(): void { kept = null; selfResult = null; manual = null; saved = null; }

/* ---- the daily check --------------------------------------------------------------------------------------------- */

/** Today's moment for a "HH:MM", local time. */
function slotOf(at: string, now: number): number {
  const d = new Date(now);
  const [h, m] = at.split(":").map(Number);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}
/** Whether the daily check is due at `now`: on and allowed, today's time has come while PROMPIT ran (since `started`),
 *  and no check was tried since that time. A time that passed while PROMPIT was closed is updateMissedDue's. Pure. */
export function updateDailyDue(u: UpdateRepoState, now: number, started: number): boolean {
  if (!u.daily || !u.consent || !isReportTime(u.at)) return false;
  const slot = slotOf(u.at, now);
  return now >= slot && slot > started && u.tried < slot;
}
/** Whether a missed daily check runs at this start: on and allowed, and more than 24 hours since the last one (or none
 *  yet). Pure. */
export function updateMissedDue(u: UpdateRepoState, now: number): boolean {
  return u.daily && u.consent && (u.tried === 0 || now - u.tried > DAY_MS);
}

let started = 0;
let dailyTimer: ReturnType<typeof setInterval> | null = null;

/** One minute's look: starts today's check if it is due and may run here. True when it started one. */
export function updateDailyTick(now = Date.now()): boolean {
  try {
    if (!updateDailyDue(repo(), now, started)) return false;
    if (!canCheck(updateAvailability())) return false;
    runRepoCheck("daily", now).catch(() => {});
    return true;
  } catch (e) { console.error(`[prompit] update check: ${e}`); return false; }
}

/** At start: the missed daily check, once, if it is due and may run here. True when it started one. Never a download. */
export function updateAtStart(now = Date.now()): boolean {
  started = now;
  try {
    if (!updateMissedDue(repo(), now) || !canCheck(updateAvailability())) return false;
    runRepoCheck("start", now).catch(() => {});
    return true;
  } catch (e) { console.error(`[prompit] update check: ${e}`); return false; }
}

/** At start, once this process owns the state: the missed check, then the minute's look. */
export function startUpdateDaily(now = Date.now()): void {
  updateAtStart(now);
  if (dailyTimer !== null) return;
  dailyTimer = setInterval(() => { updateDailyTick(); }, UPDATE_DAILY_TICK_MS);
  // Deno keeps the process alive for timers; this one must not be the reason PROMPIT will not exit.
  Deno.unrefTimer(dailyTimer as unknown as number);
}
