// prompit_update.ts
// UPDATES, step 1 (next version): "Update from a file". No internet of any kind: the operator picks a release package
// they downloaded themselves, and PROMPIT checks it, stages it, and leaves it for the applier the launchers run at the
// NEXT START (prompit_apply.ts). The running install is never touched here.
//
// The order of the checks (each failure refuses, says why, writes one audit line, and keeps nothing):
//   1. Available at all: not started by an app (the desktop build updates with its installer, prompit_updaterepo.ts), not
//      --unsigned, its own signature check passed and a key is pinned, and not a source copy (one that runs
//      prompit_server.ts).
//   2. The package is unpacked by a separate child (prompit_unpack.ts) that may read only that file and write only the
//      staging folder, and that refuses anything a release never holds.
//   3. The staged release passes the signature check, under THIS install's pinned key (a new key is never taken here),
//      holds only release names, and carries a signed version strictly newer than the running one. checkRelease is the
//      applier's own, imported from prompit_apply.ts, so the two cannot judge differently.
// Then the operator confirms once, and the update waits for the next start. Going back to the kept previous version
// runs the same checks except "newer", and only on the kept folder, never on a file anyone picks.

import { joinPath, lstatSafe, isAbsolutePath } from "./prompit_core.ts";
import { SCRIPT_DIR, PROMPIT_VERSION, TOKEN_HANDED_IN } from "./prompit_config.ts";
import { state } from "./prompit_state.ts";
import { loopAudit } from "./prompit_record.ts";
import { json } from "./prompit_wire.ts";
import { linuxRun } from "./prompit_deploylinux.ts";
import { installIntegrity, propRunsNow } from "./prompit_run.ts";
import { runningProjects } from "./prompit_runs.ts";
import { imageBusy } from "./prompit_imagegen.ts";
import { terminals } from "./prompit_terminals.ts";
import { llama } from "./prompit_engine.ts";

/** The unpacking child, beside the server and signed like it (INTEGRITY_REQUIRED). */
export const UNPACK_SCRIPT = "prompit_unpack.ts";
/** Long enough for the largest package on a slow disk. */
const UNPACK_TIMEOUT_MS = 120_000;

/** The applier's module: the folder names and checkRelease. Loaded when needed, as the signer is. */
const applier = () => import("./prompit_apply.ts");

type Kind = "update" | "back";
interface Staged { id: string; kind: Kind; version: string; fingerprint: string; files: number; docs: string[] }

let busy = false;
let staged: Staged | null = null;
let lastResult: Record<string, unknown> | null = null;
let closeHook: (() => void) | null = null;

/** The server hands in how it closes (its own shutdown, then exit), so this module never imports the server. */
export function setUpdateCloseHook(f: (() => void) | null): void { closeHook = f; }

/** `ok`: Update from a file, Go back and the update package's download may run. `installer` (the desktop app only, where
 *  `ok` is always false): Check for updates may run, and its download is the desktop installer (prompit_updaterepo.ts).
 *  `shell` (only with `installer`, and only when the shell passed --shell-update): the checked installer is kept in this
 *  install's update folder and installed on the operator's press (prompit_updaterepo.ts updateRepoInstallEndpoint). */
type Availability = { ok: boolean; why: string | null; desktop: boolean; installer?: boolean; shell?: boolean };
let availabilityForTest: (() => Availability) | null = null;
/** The suite stands in for a release install (the suite runs in a source copy, which is never one). Nothing else calls it. */
export function setUpdateAvailabilityForTest(f: (() => Availability) | null): void { availabilityForTest = f; }

/** The desktop app's top line where its updates may run. */
export const DESKTOP_INSTALLER_WHY = "PROMPIT was started by the desktop app. Updates come as a new installer that PROMPIT downloads and checks, and that you run.";
/** The same, where the shell passed --shell-update: PROMPIT installs the checked installer on the operator's press. */
export const DESKTOP_SELF_INSTALL_WHY = "PROMPIT was started by the desktop app. Updates come as a new installer that PROMPIT downloads, checks and installs on your press.";

/** What updateAvailability reads, as plain values. `shellUpdate`: the shell passed --shell-update (read only in the
 *  desktop app; left out, it is off). */
export interface AvailabilityInputs { desktop: boolean; unsigned: boolean; integrity: string; key: boolean; sourceCopy: boolean; os: string; shellUpdate?: boolean }

/** The rule itself, pure. Outside the desktop app it is exactly as before. In the desktop app (the launch token handed in)
 *  the shell owns the program files, so Update from a file, Go back and the package download stay refused; the desktop
 *  installer path is open when the install's signature check passed, a key is pinned and --unsigned was not passed. The
 *  source-copy check does not apply there: the Windows desktop app runs prompit_server.ts, and its installer replaces the
 *  whole install, not files. Windows and Linux only (the two installers a release carries). */
export function availabilityFrom(i: AvailabilityInputs): Availability {
  if (i.desktop) {
    const why = (s: string) => ({ ok: false, desktop: true, installer: false, why: "PROMPIT was started by the desktop app. " + s });
    if (i.unsigned) return why("It was started with --unsigned, so nothing it says about itself can be trusted, and it takes no update.");
    if (i.integrity !== "ok") return why("This install's own signature check did not pass (or it is not signed), so it takes no update.");
    if (!i.key) return why("This install has no pinned signing key, so no update can be checked against it.");
    if (i.os !== "windows" && i.os !== "linux") return why("Updates come with a new installer.");
    // --shell-update: only a shell that starts the kept installer (Windows) or opens PROMPIT again (Linux) passes it.
    // The refusals above stand first. Without it, exactly as before.
    if (i.shellUpdate === true) return { ok: false, desktop: true, installer: true, shell: true, why: DESKTOP_SELF_INSTALL_WHY };
    return { ok: false, desktop: true, installer: true, why: DESKTOP_INSTALLER_WHY };
  }
  if (i.unsigned) return { ok: false, desktop: false, why: "PROMPIT was started with --unsigned, so nothing it says about itself can be trusted, and it takes no update." };
  if (i.integrity !== "ok") return { ok: false, desktop: false, why: "This install's own signature check did not pass (or it is not signed), so it takes no update." };
  if (!i.key) return { ok: false, desktop: false, why: "This install has no pinned signing key, so no update can be checked against it." };
  if (i.sourceCopy) return { ok: false, desktop: false, why: "This is a source copy (it runs prompit_server.ts). Update it with git; Update from a file is for release installs." };
  return { ok: true, desktop: false, why: null };
}

/** Whether Update from a file may run here (`ok`), whether the desktop installer path may (`installer`), and if neither,
 *  why (in the operator's words). Check for updates (prompit_updaterepo.ts) may run where either may. */
export function updateAvailability(): Availability {
  if (availabilityForTest) return availabilityForTest();
  return availabilityFrom({
    desktop: TOKEN_HANDED_IN, unsigned: Deno.args.includes("--unsigned"), integrity: installIntegrity.status !== "ok" ? "failed" : "ok",
    key: !!state().signing_fingerprint, sourceCopy: !!lstatSafe(joinPath(SCRIPT_DIR, "prompit_server.ts")), os: Deno.build.os,
    // Read as --no-open is read. Outside the desktop app availabilityFrom never looks at it.
    shellUpdate: Deno.args.includes("--shell-update"),
  });
}

async function paths() {
  const a = await applier();
  const upd = joinPath(SCRIPT_DIR, a.UPDATE_DIR);
  return { a, upd, stagedDir: joinPath(upd, a.STAGED_DIR), pending: joinPath(upd, a.PENDING_FILE), result: joinPath(upd, a.RESULT_FILE), prev: joinPath(SCRIPT_DIR, a.PREVIOUS_DIR) };
}

/** Remove a folder of ours, never through a link (a link itself is removed, not what it points at). */
function clear(p: string): void {
  const st = lstatSafe(p);
  if (!st) return;
  Deno.removeSync(p, { recursive: st.isDirectory && !st.isSymlink });
}

/** The audit line of a refusal in the window (kind update-refused). */
export function auditRefusal(kind: Kind, why: string): void {
  loopAudit("_install", "update-refused", `${kind === "back" ? "go back" : "update from a file"}: ${why}`);
}

/** One audit line for a refusal, and the answer the operator reads. Whatever was staged is thrown away. */
async function refuse(kind: Kind, why: string, status = 400): Promise<Response> {
  auditRefusal(kind, why);
  staged = null;
  try { clear((await paths()).stagedDir); } catch { /* said by the next attempt */ }
  return json({ error: why }, status);
}

/** The kept previous version's own version line, or null. */
async function previousVersion(): Promise<string | null> {
  const { a, prev } = await paths();
  try { return a.versionFromFile(Deno.readTextFileSync(joinPath(prev, a.VERSION_FILE))); } catch { return null; }
}

/** At the start (after the signature check): what the applier did before this start, said once, then forgotten. */
export async function noteUpdateResult(resultFile?: string): Promise<void> {
  const result = resultFile ?? (await paths()).result;
  let r: Record<string, unknown>;
  try { r = JSON.parse(Deno.readTextFileSync(result)); } catch { return; }
  try { Deno.removeSync(result); } catch { /* read again next start: said twice rather than never */ }
  if (!r || typeof r !== "object") return;
  const s = (k: string) => typeof r[k] === "string" ? String(r[k]).slice(0, 400) : "?";
  lastResult = { outcome: s("outcome"), from: s("from"), to: s("to"), fingerprint: s("fingerprint"), why: typeof r.why === "string" ? s("why") : null, at: s("at") };
  const line = updateAuditFor(lastResult);
  if (line) loopAudit("_install", line[0], line[1]);
  const red = updateConnectNotice();
  if (red) console.log(`[prompit] ${red}`);
}

/** The one audit line for what the applier did before this start: [kind, text], or null for anything else. */
export function updateAuditFor(r: Record<string, unknown> | null): [string, string] | null {
  if (!r) return null;
  const s = (k: string) => typeof r[k] === "string" ? String(r[k]) : "?";
  if (r.outcome === "applied") return ["update-applied", `${s("from")} -> ${s("to")}, key ${s("fingerprint")}`];
  if (r.outcome === "went-back") return ["update-went-back", `${s("from")} -> ${s("to")} (the kept previous version), key ${s("fingerprint")}`];
  if (r.outcome === "rolled-back") return ["update-rolled-back", `${s("from")} -> ${s("to")}: ${s("why")}`];
  if (r.outcome === "refused") return ["update-refused", `at start, ${s("from")} -> ${s("to")}: ${s("why")}`];
  return null;
}

/** The red line for a result: an update refused or put back. Null for one that was applied or went back. The cause is
 *  the applier's own words (cut off part-way, or the new files failed their check). */
export function updateNoticeFor(r: Record<string, unknown> | null, running: string): string | null {
  if (!r) return null;
  const to = typeof r.to === "string" && r.to !== "?" ? ` to ${r.to}` : "";
  if (r.outcome === "rolled-back") return `The update${to} was put back at this start: ${r.why}. You are running ${running}. UPDATES says more.`;
  if (r.outcome === "refused") return `The waiting update was not applied at this start: ${r.why}. You are running ${running}.`;
  return null;
}

/** The red line every page that connects is told once (prompit_http.ts sendConnectState), when the update waiting for
 *  this start was refused or put back: seen without opening UPDATES. Null otherwise. */
export function updateConnectNotice(): string | null {
  return updateNoticeFor(lastResult, PROMPIT_VERSION);
}

/** POST /api/update/status: what the UPDATES window shows. It only reads; POST so a page navigated to cannot ask. */
export async function updateStatusEndpoint(): Promise<Response> {
  const { a, pending } = await paths();
  const av = updateAvailability();
  let waiting: { kind: string; version: string } | null = null;
  try { const p = a.readPending(Deno.readTextFileSync(pending)); if (p) waiting = { kind: p.kind, version: p.version }; } catch { /* none */ }
  return json({
    version: PROMPIT_VERSION, available: av.ok, why: av.why, desktop: av.desktop, installer: !!av.installer,
    key: state().signing_fingerprint ?? null,
    previous: av.ok ? await previousVersion() : null,
    staged, pending: waiting, last: lastResult, busy,
  });
}

/** Stage a release folder's check and remember it for the confirm. */
function remember(kind: Kind, c: { version: string; fingerprint: string; files: string[]; docs: string[] }): Response {
  staged = { id: crypto.randomUUID(), kind, version: c.version, fingerprint: c.fingerprint, files: c.files.length, docs: c.docs };
  return json({ ok: true, staged });
}

/** While an update waits for the next start, nothing new is staged over it (its staged files are what it applies). */
async function waitingUpdate(): Promise<string | null> {
  const { pending } = await paths();
  return lstatSafe(pending) ? "an update is already waiting for the next start. Press \"Cancel the update\" first to pick another" : null;
}

/** A fresh, empty staging folder; an earlier attempt that was checked but not confirmed is cleared, never trusted. Never
 *  called while an update waits (waitingUpdate). */
async function freshStaging(): Promise<string> {
  const { upd, stagedDir } = await paths();
  staged = null;
  clear(stagedDir);
  Deno.mkdirSync(upd, { recursive: true });
  Deno.mkdirSync(stagedDir);
  return stagedDir;
}

/** POST /api/update/check { path }: unpack and check the package the operator picked. */
export async function updateCheckEndpoint(req: Request, run = linuxRun): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  // First of all: nothing is staged over an update that waits for the next start (its staged files are what it applies).
  const waits = await waitingUpdate();
  if (waits) return json({ error: waits }, 409);
  const av = updateAvailability();
  if (!av.ok) return json({ error: av.why }, 409);
  if (busy) return json({ error: "an update is already being checked; wait for it to finish" }, 409);
  busy = true;
  try {
    const pkg = typeof body.path === "string" ? body.path.trim() : "";
    if (!pkg || !isAbsolutePath(pkg)) return await refuse("update", "pick the release package (a .tar.gz) by its full path");
    if (!/\.tar\.gz$/i.test(pkg)) return await refuse("update", "an update is the release's .tar.gz; on Windows too (the .zip is for a first install)");
    const st = lstatSafe(pkg);
    if (!st || !st.isFile || st.isSymlink) return await refuse("update", "that is not a plain file (a link is refused)");
    const stagedDir = await freshStaging();
    if (pkg.includes(",") || stagedDir.includes(",")) return await refuse("update", "the package's path or this install's path holds a comma, which a permission line cannot carry");
    const { releaseNames } = await import("./prompit_package.ts");
    const names = [...releaseNames()];
    const r = await run(Deno.execPath(), [
      "run", "--no-prompt", "--no-config", "--no-npm", "--no-remote", "--allow-import=127.0.0.1:1",
      `--allow-read=${pkg}`, `--allow-write=${stagedDir}`,
      joinPath(SCRIPT_DIR, UNPACK_SCRIPT), pkg, stagedDir, ...names,
    ], UNPACK_TIMEOUT_MS, SCRIPT_DIR);
    let said: { ok?: boolean; error?: string } = {};
    try { said = JSON.parse(r.out.trim().split(/\r?\n/).pop() || "{}"); } catch { said = {}; }
    if (r.code !== 0 || said.ok !== true) return await refuse("update", `the package was not unpacked: ${said.error || (r.err || "the unpacker did not finish").slice(0, 300)}`);
    const { a } = await paths();
    const c = await a.checkRelease(stagedDir, { pinned: state().signing_fingerprint ?? null, newerThan: PROMPIT_VERSION, names: new Set(names) });
    if (!c.ok) return await refuse("update", c.why);
    return remember("update", c);
  } catch (e) {
    return await refuse("update", `the package could not be checked: ${(e as Error).message}`, 500);
  } finally { busy = false; }
}

/** POST /api/update/back: stage the kept previous version (a copy; the kept one stays until the next start applies). */
export async function updateBackEndpoint(): Promise<Response> {
  // First of all: nothing is staged over an update that waits for the next start (its staged files are what it applies).
  const waits = await waitingUpdate();
  if (waits) return json({ error: waits }, 409);
  const av = updateAvailability();
  if (!av.ok) return json({ error: av.why }, 409);
  if (busy) return json({ error: "an update is already being checked; wait for it to finish" }, 409);
  busy = true;
  try {
    const { a, prev } = await paths();
    const pst = lstatSafe(prev);
    if (!pst || !pst.isDirectory || pst.isSymlink) return await refuse("back", "no previous version is kept");
    const stagedDir = await freshStaging();
    // The kept folder is PROMPIT's own (the applier filled it from a checked install), so it is copied whole, one level of
    // folders at most, plain files only; checkRelease below then judges the copy by the kept version's own signed manifest.
    const copy = (rel: string) => {
      for (const e of Deno.readDirSync(rel ? joinPath(prev, rel) : prev)) {
        const r = rel ? rel + "/" + e.name : e.name;
        const st = lstatSafe(joinPath(prev, r));
        if (!st || st.isSymlink || !(st.isFile || st.isDirectory)) throw new Error(`${r} in the kept version is not a plain file or folder`);
        if (st.isDirectory) {
          if (rel || (e.name !== "deploy" && e.name !== "courier")) throw new Error(`${r}/ is not a folder a release holds`);
          Deno.mkdirSync(joinPath(stagedDir, r));
          copy(r);
        } else Deno.copyFileSync(joinPath(prev, r), joinPath(stagedDir, r));
      }
    };
    try { copy(""); } catch (e) { return await refuse("back", (e as Error).message); }
    const c = await a.checkRelease(stagedDir, { pinned: state().signing_fingerprint ?? null, newerThan: null });
    if (!c.ok) return await refuse("back", `the kept previous version does not pass its check: ${c.why}`);
    return remember("back", c);
  } catch (e) {
    return await refuse("back", `the kept version could not be checked: ${(e as Error).message}`, 500);
  } finally { busy = false; }
}

/** POST /api/update/confirm { id }: the operator's one yes. The staged files are checked again now, then the update
 *  waits for the next start. */
export async function updateConfirmEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const av = updateAvailability();
  if (!av.ok) return json({ error: av.why }, 409);
  if (busy) return json({ error: "an update is being checked; wait for it to finish" }, 409);
  const s = staged;
  if (!s || body.id !== s.id) return json({ error: "nothing checked is waiting for a yes; pick the file again" }, 409);
  busy = true;
  try {
    const { a, stagedDir, pending } = await paths();
    // A package is held to the release names again; the kept version to its own signed manifest, as at Go back.
    const names = s.kind === "update" ? (await import("./prompit_package.ts")).releaseNames() : undefined;
    const c = await a.checkRelease(stagedDir, { pinned: state().signing_fingerprint ?? null, newerThan: s.kind === "update" ? PROMPIT_VERSION : null, names });
    if (!c.ok) return await refuse(s.kind, `the staged files changed after the check: ${c.why}`);
    if (c.version !== s.version || c.fingerprint !== s.fingerprint) return await refuse(s.kind, "the staged files are not the release that was checked");
    Deno.writeTextFileSync(pending, JSON.stringify({ kind: s.kind, version: s.version, from: PROMPIT_VERSION, fingerprint: s.fingerprint, at: new Date().toISOString() }) + "\n");
    staged = null;
    return json({ ok: true, pending: { kind: s.kind, version: s.version } });
  } catch (e) {
    return await refuse(s.kind, `the update could not be made ready: ${(e as Error).message}`, 500);
  } finally { busy = false; }
}

/** POST /api/update/cancel: drop what is staged or waiting. */
export async function updateCancelEndpoint(): Promise<Response> {
  if (busy) return json({ error: "an update is being checked; wait for it to finish" }, 409);
  const { stagedDir, pending } = await paths();
  staged = null;
  try { clear(pending); clear(stagedDir); } catch (e) { return json({ error: `could not clear it: ${(e as Error).message}` }, 500); }
  return json({ ok: true });
}

/** What closing PROMPIT now would end, named for the one question. */
export function closeEnds(): string[] {
  const ends: string[] = [];
  if (llama.child) ends.push("the engine (the model is unloaded)");
  if (terminals.size) ends.push(`${terminals.size} terminal${terminals.size === 1 ? "" : "s"} and what runs in them`);
  ends.push("this page's connection: start PROMPIT again to finish the update");
  return ends;
}

/** What closing must wait for: a run or a task going. */
export function closeBlockers(): string[] {
  if (blockersForTest) return blockersForTest();
  const b = [...runningProjects().map((p) => `a run in ${p}`), ...propRunsNow().map((r) => `a Prop task in ${r.project}`)];
  if (imageBusy()) b.push("an image being made");
  return b;
}
let blockersForTest: (() => string[]) | null = null;
/** The suite stands in for a run or a task going. Nothing else calls it. */
export function setCloseBlockersForTest(f: (() => string[]) | null): void { blockersForTest = f; }

/** The one sentence a close refused for `blockers` says (Close PROMPIT now, and the desktop app's own update). */
export function closeBlockedWhy(blockers: string[]): string {
  return `Not closed: ${blockers.join(", ")} is going. Let it finish or stop it first.`;
}

/** Close PROMPIT the way Close PROMPIT now does: through the server's own hook, after the answer has left. False when
 *  the server handed in none. */
export function closeSoon(): boolean {
  if (!closeHook) return false;
  setTimeout(closeHook, 400);
  return true;
}

/** POST /api/update/close { yes }: close PROMPIT now, so the next start applies the waiting update. Without yes it
 *  answers what would end; it is refused while a run or task is going. */
export async function updateCloseEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const { pending } = await paths();
  if (!lstatSafe(pending)) return json({ error: "no update is waiting, so PROMPIT is not closed from here" }, 409);
  const blockers = closeBlockers();
  if (blockers.length) return json({ error: closeBlockedWhy(blockers), blockers }, 409);
  if (body.yes !== true) return json({ needs_yes: true, ends: closeEnds() });
  if (!closeHook) return json({ error: "PROMPIT cannot close itself from here; close its window instead" }, 500);
  const hook = closeHook;
  // After the answer has left, so the page reads it before the connection ends.
  setTimeout(hook, 400);
  return json({ ok: true });
}
