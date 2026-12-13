// prompit_sandbox.ts
// The sandbox: the scoped child and its denial flags, the three walls (Deno permissions, the Job Object or the platform wrapper, the Low-integrity token), sandboxWrite / sandboxFileOp / sandboxRun with the model-facing guard set, the scratch quota, and the self-test that proves the walls before a run.
//
// Moved out of prompit_server.ts byte-for-byte (v11.55). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { IS_WIN, baseName, exists, isDir, isFile, joinPath, normAbs, readTextCapped } from "./prompit_core.ts";
import { RENDER_SCOPE_TASKS, SCRIPT_SCOPE_TASKS, SANDBOX_JOB_MEMORY_BYTES, SANDBOX_MAX_FILE_BYTES, SANDBOX_MEDIA_TIMEOUT_MS, SANDBOX_PICTURE_TIMEOUT_MS, SANDBOX_MEM_MB, SANDBOX_REPLY_CAP, SANDBOX_RUN_OUTPUT_CAP, SANDBOX_RUN_TIMEOUT_MS, SANDBOX_SCRATCH_DIR, SANDBOX_SCRATCH_MAX_BYTES, SANDBOX_SCRATCH_SAMPLE_MS, SANDBOX_READER, SANDBOX_READ_TIMEOUT_MS, SANDBOX_WORKER, SANDBOX_WRITE_TIMEOUT_MS, SCRIPT_GRAPH_OUTPUT_CAP, SCRIPT_GRAPH_TIMEOUT_MS } from "./prompit_config.ts";
import { envGranted, redactSecrets, secretPrefixTail, windowsTool, WINDOWS_PROGRAMS } from "./prompit_secrets.ts";
import { type ScriptReach, type ScriptReadFence, denySpellings, pathToFileUrl, scriptDenyList, scriptGraphVerdict } from "./prompit_scriptreads.ts";
import { canonicalRel, credentialChangeRefusal, pathRefusalReason, rulesFileRefusal, safeTarget, sensitiveReadReason, unsandboxableReason, writeRefusedReason } from "./prompit_paths.ts";

/** `boundary` marks a refusal that should never happen in an honest run — a
 *  path outside the root, a protected directory, the rules file — as opposed
 *  to a size cap or a superseded block. Set at the site that KNOWS which
 *  guard fired, never inferred from the wording later. */
/** Next version: `held`, the write was held rather than made (a reply held until its task ends, ok; a labelled block held
 *  because its file is there, refused); `superseded`, a later block for the same path in the reply was written instead.
 *  Both only say which, for the chat's cards: the verdict and what the model is told are as before. */
export interface SandboxWriteResult { rel: string; ok: boolean; error?: string; bytes?: number; unchanged?: boolean; boundary?: boolean; held?: boolean; superseded?: boolean }

export interface SandboxRunResult {
  ok: boolean; code: number; stdout: string; stderr: string; timedOut: boolean; error?: string;
  /** Reads the script's IMPORTS asked for and may not have (v11.72): refused
   *  before it started, and the caller's to charge to containment. */
  reaches?: ScriptReach[];
}

/** Deno's switch that stops it copying itself into its cache as `node`, and the
 *  folder it makes the copy in (v12.52; the measurement is in `sandboxEnv`). */
export const NODE_SHIM_OFF = "DENO_DISABLE_NODE_SHIM";
export const NODE_SHIM_DIR = "node_compat_bin";

/**
 * The environment a sandboxed child is allowed to see. `clearEnv` plus this
 * short list, not inheritance: the server's own process may hold
 * ANTHROPIC_API_KEY or GEMINI_API_KEY, and a child that inherits them has them
 * in its memory whether or not `--deny-env` stops it asking.
 *
 * These few are not optional — Deno needs them to find its own module cache and
 * its temp directory, and on Windows it needs SystemRoot to resolve anything at
 * all. None of them is a secret.
 */
export function sandboxEnv(): Record<string, string> {
  const keep = IS_WIN
    ? ["SystemRoot", "windir", "USERPROFILE", "TEMP", "TMP", "PATH", "PATHEXT", "APPDATA", "LOCALAPPDATA", "DENO_DIR"]
    : ["HOME", "PATH", "TMPDIR", "DENO_DIR"];
  const out: Record<string, string> = {};
  for (const k of keep) {
    // The server is normally launched without --allow-env, so reading one of
    // these throws. That is fine: the child gets the ones we could read.
    try {
      const v = Deno.env.get(k);
      if (v) out[k] = v;
    } catch { /* no env permission — carry on with what we have */ }
  }
  // Deno's own switch (v12.52), a constant and not something read from the
  // server's environment. MEASURED on Deno 2.9.7: with no `node` on the PATH a
  // child copies the whole runtime to `DENO_DIR/node_compat_bin/node.exe`
  // (97,462,048 bytes) at start-up, for a one-line script under the full
  // sandbox flags, and with this set it does not (honoured under --deny-env:
  // the runtime reads it, not the script). A model script's DENO_DIR is its
  // scratch folder, so the copy alone was 97% of SANDBOX_SCRATCH_MAX_BYTES and
  // every later script in that project was stopped for bytes it never wrote
  // (157 times on the operator's Windows VM in six days). A sandboxed child
  // cannot start a process, so it has no use for a `node` to start.
  out[NODE_SHIM_OFF] = "1";
  return out;
}

/**
 * Remove the copies of the runtime that Deno left in a scratch folder's cache
 * before v12.52 set `NODE_SHIM_OFF` (see `sandboxEnv`). Without this a project
 * that already holds one stays over its quota for good.
 *
 * Narrow on purpose, because the scratch is the one folder a model script may
 * write: only `<scratch>/.deno/node_compat_bin/`, only entries named as Deno
 * names them (`node`, `node.exe`, and the `.tmp-<pid>` a killed copy leaves),
 * only plain files (lstat: a link is left where it is), and each path through
 * `safeTarget`, so a folder swapped for a junction is refused, not followed.
 * Returns the bytes freed; never throws.
 */
export function clearNodeShim(root: string): number {
  let freed = 0;
  try {
    const relDir = `${SANDBOX_SCRATCH_DIR}/.deno/${NODE_SHIM_DIR}`;
    const dir = safeTarget(root, relDir);
    if (!dir || !isDir(dir)) return 0;
    for (const e of Deno.readDirSync(dir)) {
      if (!/^node(\.exe)?(\.tmp-\d+)?$/i.test(e.name)) continue;
      const abs = safeTarget(root, `${relDir}/${e.name}`);
      if (!abs) continue;
      try {
        const st = Deno.lstatSync(abs);
        if (!st.isFile || st.isSymlink) continue;
        Deno.removeSync(abs);
        freed += st.size || 0;
      } catch { /* in use, or gone: the quota check says so if it matters */ }
    }
    try { Deno.removeSync(dir); } catch { /* not empty: something else is in there, and it stays */ }
  } catch { /* unreadable: nothing was removed */ }
  return freed;
}

/**
 * The permission set that IS the sandbox. Every sandboxed child gets exactly
 * this, and nothing here is negotiable or configurable from the UI.
 *
 * `--allow-import` is NOT redundant next to `--deny-net`. Deno separates module
 * fetching from network access and ships an ALLOWLIST of import hosts by
 * default — deno.land, jsr.io, esm.sh, cdn.jsdelivr.net, raw.githubusercontent
 * and gist.githubusercontent among them. Verified: under `--deny-net` alone,
 * `import("https://gist.githubusercontent.com/…?secret=abc")` still issued the
 * request. That is both an exfiltration channel (the secret is in the URL) and
 * a fetch-and-execute channel. Pointing the allowlist at a dead loopback port
 * turns it off; a bare `--deny-import` did NOT (Deno 2.9.5).
 *
 * `--no-npm` (v12.69, S13) for the same reason, one door over. An `npm:` import is not
 * a module fetch to Deno's import permission: MEASURED on Deno 2.9.8 under these flags
 * without it, `import("npm:left-pad@1.3.0")` made the runtime GET the package from the
 * registry (one request, counted by a stand-in registry on loopback; nothing left the
 * machine). A name chosen by the script is in that URL, and the package that comes back
 * runs. `jsr:` was already refused by `--allow-import` (no request).
 *
 * `writeRoot` is separate from `readRoot` on purpose: a script being RUN gets
 * to read the whole project but may only write to a scratch folder, so it
 * cannot rewrite the sources it was meant to be testing.
 */
export function sandboxFlags(readRoot: string, writeRoot = readRoot): string[] {
  return [
    // Before the permission flags because it is a runtime flag, not a
    // permission: every child that executes model-written code carries it.
    `--v8-flags=--max-old-space-size=${SANDBOX_MEM_MB}`,
    "--no-prompt",
    `--allow-read=${readRoot}`,
    `--allow-write=${writeRoot}`,
    "--deny-net",
    "--deny-run",
    "--deny-env",
    "--deny-sys",
    "--deny-ffi",
    "--allow-import=127.0.0.1:1",
    "--no-npm",
  ];
}

/** Drain one pipe, keeping at most `cap` bytes and reporting how many arrived.
 *  Reading to the end matters even past the cap: an undrained pipe blocks the
 *  child instead of letting it finish and exit. */
export async function drainCapped(
  stream: ReadableStream<Uint8Array>,
  cap: number,
  onOverflow: () => void,
  stopSignal?: AbortSignal,
): Promise<{ text: string; total: number; truncated: boolean; cap: number }> {
  const kept: Uint8Array[] = [];
  let keptBytes = 0;
  let total = 0;
  let truncated = false;
  const reader = stream.getReader();
  const onStop = () => { reader.cancel().catch(() => {}); };
  if (stopSignal) {
    if (stopSignal.aborted) onStop();
    else stopSignal.addEventListener("abort", onStop, { once: true });
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (keptBytes < cap) {
        const room = cap - keptBytes;
        kept.push(value.byteLength <= room ? value : value.subarray(0, room));
        keptBytes += Math.min(room, value.byteLength);
      }
      if (total > cap && !truncated) {
        truncated = true;
        // Stop the child NOW rather than reading gigabytes we will throw away.
        // `child.output()` buffers the WHOLE stream before any cap is applied,
        // which measured 800MB of parent memory in five seconds.
        onOverflow();
      }
    }
  } catch { /* pipe closed or cancelled under us — whatever we have is the answer */ } finally {
    stopSignal?.removeEventListener("abort", onStop);
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const buf = new Uint8Array(keptBytes);
  let at = 0;
  for (const c of kept) { buf.set(c, at); at += c.byteLength; }
  const text = new TextDecoder().decode(buf);
  // Next version: the cap's note is added by capNote, after a stopped run's end is held back (vLLM leftovers).
  return { text, total, truncated, cap };
}

/** The cap's note after what a stream kept, when the cap cut it. */
function capNote(d: { text: string; truncated: boolean; cap: number }, text = d.text): string {
  return d.truncated ? text + `\n…[output stopped at ${d.cap} bytes; the script was producing more]` : text;
}

/** Next version (vLLM leftovers): the end of an output PROMPIT stopped (its cap, its timeout or an abort) may cut a
 *  secret in two, and half a secret is past redacting. So it is redacted whole, then the end is dropped when, and only
 *  as far as, it is the start of a secret's form (secretPrefixTail), before the cap's note. v12.112: it dropped the last
 *  secretHoldBack() characters (about 127) of every stopped output, which hid the last lines of a run that timed out,
 *  the ones that say where it stopped. A character the stop cut in half (U+FFFD at the very end) goes first, so a
 *  secret's start just before it is still seen. An output that ended by itself is not changed. */
export function stoppedOutputEnd(text: string): string {
  const red = redactSecrets(text).replace(/\uFFFD+$/, "");
  return red.slice(0, red.length - secretPrefixTail(red));
}

/** Spawn a scoped child, feed it `stdinText`, and return what it printed.
 *  Killed on timeout, on abort, or on flooding its output. Never throws for a
 *  child that failed, the caller needs the reason, not an exception. */
/** What a scoped child looks like to spawnScoped, whichever way it was
 *  started: Deno.Command (Medium integrity, job assigned after spawn) or the
 *  pty module's restricted spawn (Low integrity, job assigned while
 *  suspended). */
export interface ScopedChild {
  pid: number;
  stdin: WritableStream<Uint8Array> | null;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  /** `signal` off Windows only (v12.13): Deno's own status carries it. */
  status: Promise<{ code: number; signal?: string | null }>;
  kill(): void;
}

/** Whether Low-integrity children are being spawned, and if not, why. Set by
 *  the first restricted spawn attempted; reported beside the job state. */
export let sandboxLowOn = false;

export let sandboxLowNote: string | null = null;

/** Whether this run's scratch needed the WRITE_OWNER grant below. Reset per
 *  project by the self-test beside the two above, and said in the audit. */
export let sandboxLowGranted = false;

/** The current user's SID, once per process: the grant names the account by
 *  SID, never by a name a domain or a space could make ambiguous. whoami is
 *  named by absolute path: a bare one resolves through PATH, and with Git
 *  installed that is Git's, which does not know `/user` (measured). */
let userSid: string | null | undefined;
function currentUserSid(): string | null {
  if (userSid !== undefined) return userSid;
  const sr = systemRoot();
  if (!sr) return userSid = null;
  try {
    const r = new Deno.Command(joinPath(joinPath(sr, "System32"), "whoami.exe"), { args: ["/user", "/fo", "csv", "/nh"], stdout: "piped", stderr: "null", stdin: "null" }).outputSync();
    userSid = new TextDecoder().decode(r.stdout).match(/"(S-1-5-[\d-]+)"\s*$/m)?.[1] ?? null;
  } catch { userSid = null; }
  return userSid;
}

/** Marking a folder Low needs WRITE_OWNER on it, and a folder made at a
 *  drive's root inherits only Modify (measured: every C:\LOOP TESTS run was
 *  Medium, every Documents one Low). So when the label is refused, grant
 *  that one right on the scratch folder ITSELF (v11.80): never the project,
 *  never a parent, and never through a link. Measured before it was built: a
 *  Low process holding it still cannot raise its folder back to Medium, mark
 *  or re-permission the project, or give its folder away. A folder with a
 *  DENY for the right stays refused, as it should. */
function grantScratchWriteOwner(dir: string): boolean {
  if (baseName(dir) !== SANDBOX_SCRATCH_DIR) return false;
  try { const st = Deno.lstatSync(dir); if (!st.isDirectory || st.isSymlink) return false; } catch { return false; }
  const sid = currentUserSid();
  if (!sid) return false;
  try {
    const r = new Deno.Command(windowsTool(WINDOWS_PROGRAMS.icacls), { args: [dir, "/grant", `*${sid}:(OI)(CI)(WO)`], stdout: "null", stderr: "null", stdin: "null" }).outputSync();
    if (r.code === 0) sandboxLowGranted = true;
    return r.code === 0;
  } catch { return false; }
}

/** v12.69 (S9): why this project's scratch folder may not be used, or null. A scratch that is a link (a junction on
 *  Windows) or that resolves anywhere but `<real root>/.prompit_run` is refused: the write grant (`--allow-write`), the
 *  Linux bind, the Low label (icacls, which would relabel the link's TARGET) and the self-test's probe are all given
 *  to that path as spelled, so a link a repository brought along would hand them to wherever it points. Absent is fine:
 *  the mkdir that follows makes a real folder. */
export function scratchLinkRefusal(root: string, scratch: string): string | null {
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(scratch); } catch { return null; }
  const why = (what: string) => `${SANDBOX_SCRATCH_DIR} in this project is ${what}, so scripts are not run here: their write grant ` +
    `would follow it out of the folder. Remove ${SANDBOX_SCRATCH_DIR} (it is scratch space and holds nothing to keep) and run again.`;
  if (st.isSymlink) return why("a link");
  if (!st.isDirectory) return why("not a folder");
  try {
    if (normAbs(Deno.realPathSync(scratch)) !== normAbs(joinPath(Deno.realPathSync(root), SANDBOX_SCRATCH_DIR))) return why("resolved somewhere else");
  } catch { return why("unresolvable"); }
  return null;
}

/** Label a folder Low (`icacls /setintegritylevel`) so a Low child can write
 *  it. Run EVERY time, never cached: a scratch folder is removed and
 *  recreated freely (the suite does it between tests, an operator may empty
 *  it), and a fresh folder wearing a stale "labelled" verdict is a Low child
 *  that cannot write its own output — measured, that is how the first
 *  version failed. ~30 ms per call, once per script run. A label that cannot
 *  be set (a filesystem without mandatory labels, no --allow-run) means that
 *  folder's children stay Medium, and the note says so. */
export function ensureLowLabel(dir: string): boolean {
  if (!IS_WIN) return false;
  try {
    const label = () => new Deno.Command(windowsTool(WINDOWS_PROGRAMS.icacls), { args: [dir, "/setintegritylevel", "(OI)(CI)L"], stdout: "piped", stderr: "piped", stdin: "null" }).outputSync();
    let r = label();
    if (r.code !== 0 && grantScratchWriteOwner(dir)) r = label();
    if (r.code !== 0) {
      sandboxLowNote ??= `icacls could not label ${baseName(dir)} Low: ${new TextDecoder().decode(r.stderr).trim().slice(0, 160) || "exit " + r.code}`;
      return false;
    }
    return true;
  } catch (e) {
    sandboxLowNote ??= `icacls could not be run to label the scratch folder: ${(e as Error).message}`;
    return false;
  }
}

/** A Low-labelled scratch for children that have no project of their own
 *  (the page checker, the self-test's integrity leg). In the user's TEMP,
 *  not beside the server: setting a mandatory label needs WRITE_OWNER on the
 *  folder, which an install folder's inherited DACL may not grant the user
 *  (measured: "Access is denied" under C:\work) and a deployed install may be
 *  read-only for the Prop user on purpose. One folder per process,
 *  relabelled on every use like every other scratch. */
export let lowTmpPath: string | null = null;

export const LOW_TMP_PREFIX = "prompit_low_";
/** How long a `prompit_low_` folder must have been untouched before another
 *  PROMPIT may remove it. A day: longer than any child lives, so a folder this
 *  quiet belongs to a process that is gone. */
export const LOW_TMP_STALE_MS = 24 * 60 * 60 * 1000;

/** The newest change in a folder, itself and two levels down: Deno's cache
 *  files are rewritten in place, which moves THEIR time and not the folder's. */
function newestChange(dir: string, depth = 2): number {
  let newest = 0;
  try {
    newest = Deno.lstatSync(dir).mtime?.getTime() ?? 0;
    if (depth <= 0) return newest;
    for (const e of Deno.readDirSync(dir)) {
      const p = joinPath(dir, e.name);
      if (e.isDirectory && !e.isSymlink) newest = Math.max(newest, newestChange(p, depth - 1));
      else { try { newest = Math.max(newest, Deno.lstatSync(p).mtime?.getTime() ?? 0); } catch { /* vanished */ } }
    }
  } catch { /* unreadable: counted as never changed only if the first stat worked */ }
  return newest;
}

/**
 * Remove PROMPIT's own leftover Low scratch folders from the temp folder
 * (v12.52). The `unload` clean-up below never runs when the process is killed,
 * and the desktop app ends PROMPIT exactly that way: the operator's Windows VM
 * held 26 of these after ten days, 19 with a 93 MB copy of the runtime inside
 * (see `sandboxEnv`), and Windows had cleaned none.
 *
 * Only a folder named exactly as `makeTempDirSync` names ours, a real folder
 * and not a link, not the one this process uses, and untouched for
 * `LOW_TMP_STALE_MS`. A folder another running PROMPIT still uses has changed
 * more recently than that; if one ever is removed, its owner makes a new one
 * on the next use (`lowTmpDir` checks). Returns how many went; never throws.
 */
export function sweepStaleLowTmp(tempDir: string, keep: string | null, now = Date.now(), prefix = LOW_TMP_PREFIX): number {
  let removed = 0;
  let entries: Deno.DirEntry[];
  try { entries = [...Deno.readDirSync(tempDir)]; } catch { return 0; }
  for (const e of entries) {
    if (!e.isDirectory || e.isSymlink) continue;
    if (!new RegExp(`^${prefix}[0-9a-f]{1,32}$`, "i").test(e.name)) continue;
    // By NAME, not by path: two spellings of one folder differ by their separators, and a
    // comparison that misses removes the folder this process is using.
    if (keep && baseName(keep).toLowerCase() === e.name.toLowerCase()) continue;
    const p = joinPath(tempDir, e.name);
    try {
      const st = Deno.lstatSync(p);
      if (!st.isDirectory || st.isSymlink) continue;
      const newest = newestChange(p);
      if (!newest || now - newest < LOW_TMP_STALE_MS) continue;
      Deno.removeSync(p, { recursive: true });
      removed++;
    } catch { /* in use, or not ours to remove: it stays */ }
  }
  return removed;
}

export function lowTmpDir(): string | null {
  try {
    if (!lowTmpPath || !isDir(lowTmpPath)) {
      lowTmpPath = Deno.makeTempDirSync({ prefix: LOW_TMP_PREFIX });
      // Gone with the process when it ends by itself. A hard kill skips this,
      // so each new folder also clears the stale ones beside it (v12.52).
      const doomed = lowTmpPath;
      globalThis.addEventListener("unload", () => { try { Deno.removeSync(doomed, { recursive: true }); } catch { /* */ } });
      sweepStaleLowTmp(lowTmpPath.slice(0, lowTmpPath.length - baseName(lowTmpPath).length - 1), lowTmpPath);
    }
  } catch { return null; }
  return ensureLowLabel(lowTmpPath) ? lowTmpPath : null;
}

/* ---- the render's cap off Windows (v12.13) -----------------------------------
 *
 * MEASURED in the operator's Ubuntu 26.04 VM before a line was written. Chrome's
 * own sandbox is on when it is started plainly: every renderer ran under a
 * seccomp filter, with no_new_privs, in its own user and pid namespaces. Inside
 * bubblewrap it cannot start that sandbox, and ABORTS rather than run without
 * it ("The SUID sandbox helper binary was found, but is not configured
 * correctly"), so the render is never wrapped in bwrap. What stands in for
 * Windows' Job Object is a systemd user scope: a page that allocated without
 * end was OOM-killed at its MemoryMax in 0.6 s, where uncapped it took 6 GB of
 * the VM's 7.9. A render runs only inside such a scope, or not at all.
 *
 * OOMPolicy=kill, not systemd's default stop: stop sends the scope SIGTERM, which
 * Chrome answers by exiting 0, so a page that hit the cap read as "exited 0 with
 * no report". Under kill the kernel takes the whole group at once (memory.oom.group)
 * and the browser dies by SIGKILL, which PROMPIT did not send: measured 143 vs 137.
 */
let busEnv: Record<string, string> | null = null;

/** The two variables systemd-run needs to reach the user's own manager. The uid
 *  comes from `id -u` (the launch grants no env read beyond HOME and PATH), and
 *  the bus must exist. Null = no user session to reach. */
export async function userBusEnv(): Promise<Record<string, string> | null> {
  if (IS_WIN) return null;
  if (busEnv) return busEnv;
  try {
    const r = await new Deno.Command("/usr/bin/id", { args: ["-u"], stdin: "null", stdout: "piped", stderr: "null", signal: AbortSignal.timeout(5_000) }).output();
    const uid = new TextDecoder().decode(r.stdout).trim();
    if (!r.success || !/^\d+$/.test(uid)) return null;
    const dir = `/run/user/${uid}`;
    if (!exists(`${dir}/bus`)) return null;
    busEnv = { XDG_RUNTIME_DIR: dir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/bus` };
    return busEnv;
  } catch { return null; }
}

let renderCapOk = false;

/** Why a render cannot be capped here, or null. Asked by running a scope with the
 *  render's own properties (an older systemd refuses one it does not know) around a
 *  command that exits at once; a success is remembered, a failure asked again next time. */
export async function renderCapUnavailable(): Promise<string | null> {
  if (IS_WIN || renderCapOk) return null;
  if (!isFile("/usr/bin/systemd-run")) return "renders on Linux run inside a systemd scope that caps their memory, and this system has no systemd";
  const bus = await userBusEnv();
  if (!bus) return "renders on Linux run inside a systemd scope that caps their memory, and PROMPIT cannot reach your session's systemd user manager";
  try {
    const r = await new Deno.Command("/usr/bin/systemd-run", {
      args: renderScopeArgv(`prompit-render-check-${crypto.randomUUID()}`, "/usr/bin/true", [], 64 * 1024 * 1024, RENDER_SCOPE_TASKS).slice(1),
      env: { ...sandboxEnv(), ...bus }, clearEnv: true, stdin: "null", stdout: "null", stderr: "piped", signal: AbortSignal.timeout(10_000),
    }).output();
    if (r.success) { renderCapOk = true; return null; }
    return "renders on Linux run inside a systemd scope that caps their memory, and systemd refused one: " +
      new TextDecoder().decode(r.stderr).trim().split("\n")[0].slice(0, 200);
  } catch (e) {
    return "renders on Linux run inside a systemd scope that caps their memory, and systemd did not answer: " + (e instanceof Error ? e.message : String(e));
  }
}

/** The render's command inside its scope, pure so a test can read it: memory as
 *  Windows' job caps it, no swap, tasks as measured, the whole group killed at the
 *  cap; and the two bus variables systemd-run needed are taken away again before
 *  Chrome starts. */
export function renderScopeArgv(unit: string, file: string, args: string[], memoryBytes: number, tasks: number): string[] {
  return [
    "/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=${unit}`,
    "-p", `MemoryMax=${memoryBytes}`, "-p", "MemorySwapMax=0", "-p", `TasksMax=${tasks}`, "-p", "OOMPolicy=kill",
    "--", "/usr/bin/env", "-u", "XDG_RUNTIME_DIR", "-u", "DBUS_SESSION_BUS_ADDRESS", file, ...args,
  ];
}

/* ---- a model script's memory limit off Windows (v12.52) ----------------------
 *
 * Until now the wall off Windows had no memory ceiling. The V8 flag bounds the
 * heap and not a typed array, so `for(;;) k.push(new Uint8Array(5e7).fill(1))`
 * ran to the machine's own limit. MEASURED in the operator's Ubuntu 26.04 VM
 * (Deno 2.9.7, systemd 259) before a line was written, with the command line
 * PROMPIT's own functions build (bubblewrap, the sandbox flags, the scope):
 *   - inside a systemd user scope that script is killed at the scope's
 *     MemoryMax: at 256 MB after 250 MB in 0.15 s, at 1,536 MB after 1,550 MB
 *     (decimal) in 0.73 s, both times exit 137 by a SIGKILL PROMPIT did not
 *     send, nothing on stderr;
 *   - the child is in the scope's own cgroup (.../app.slice/<unit>.scope),
 *     where an unscoped one sits in the session's;
 *   - the scope costs 16 ms a start (19 ms to 35 ms, the median of 15).
 * So a child that EXECUTES MODEL CODE (a sandbox script, the page checker) is
 * started inside such a scope, around the wrapper, when the user's systemd
 * answers. When it does not (no session bus: a service user, or a remote
 * session that ended with lingering off) the child runs as it did before and
 * the start line says there is no memory limit: the operator's decision, 11
 * October 2026. PROMPIT asks at every run's start, and what it finds holds for
 * every script until a run next starts. While the answer is "on", a scope
 * systemd cannot make is a child that is not started, never one started
 * without it. Writes, file operations and the import analysis run PROMPIT's
 * own code, not the model's, and are started as before.
 */
export let scriptCap: { on: boolean; note: string | null } | undefined;   // undefined = not asked yet

/** What the probe's child prints: its own cgroup, then that cgroup's memory
 *  limit. Shell builtins only, so nothing is resolved through a PATH. */
export const SCRIPT_CAP_PROBE_SH = 'IFS=: read -r a b p < /proc/self/cgroup; read -r m < "/sys/fs/cgroup$p/memory.max"; echo "$p"; echo "$m"';

const SCRIPT_CAP_WHY = "model scripts on Linux get their memory limit from a systemd scope, and ";

/** The probe's verdict, pure so every answer is tested on any platform: the
 *  child must have been IN the scope asked for, and that scope must carry the
 *  limit. A scope that starts and carries none is a wall claimed and absent,
 *  which is worse than one absent and said. */
export function scriptCapVerdict(unit: string, bytes: number, code: number, stdout: string, stderr: string): { on: boolean; note: string | null } {
  if (code !== 0) return { on: false, note: SCRIPT_CAP_WHY + "systemd refused one: " + (stderr.trim().split("\n")[0] || "exit " + code).slice(0, 200) };
  const [cgroup = "", max = ""] = stdout.trim().split("\n").map((l) => l.trim());
  if (!cgroup.endsWith(`/${unit}.scope`)) return { on: false, note: SCRIPT_CAP_WHY + "the child was not inside the one that was asked for" };
  if (!/^\d+$/.test(max) || Number(max) > bytes) return { on: false, note: SCRIPT_CAP_WHY + `the one it made does not carry the limit (memory.max reads ${max.slice(0, 40) || "nothing"})` };
  return { on: true, note: null };
}

/** Ask whether a model-code child can be capped here, by starting one scope with
 *  the script's own properties and reading the limit back from inside it.
 *  Remembered, on or off, until it is asked again (the self-test asks at every
 *  run's start). */
export async function scriptCapProbe(): Promise<{ on: boolean; note: string | null }> {
  const off = (note: string) => (scriptCap = { on: false, note });
  if (IS_WIN) return off("on Windows the Job Object is the memory limit");
  if (Deno.build.os !== "linux") return off(`a memory limit for model scripts is not built for ${Deno.build.os}`);
  if (!isFile("/usr/bin/systemd-run")) return off(SCRIPT_CAP_WHY + "this system has no systemd");
  const bus = await userBusEnv();
  if (!bus) return off(SCRIPT_CAP_WHY + "PROMPIT cannot reach your session's systemd user manager");
  const unit = `prompit-run-check-${crypto.randomUUID()}`;
  try {
    const argv = renderScopeArgv(unit, "/bin/sh", ["-c", SCRIPT_CAP_PROBE_SH], SANDBOX_JOB_MEMORY_BYTES, SCRIPT_SCOPE_TASKS);
    const r = await new Deno.Command(argv[0], {
      args: argv.slice(1), env: { ...sandboxEnv(), ...bus }, clearEnv: true, stdin: "null", stdout: "piped", stderr: "piped", signal: AbortSignal.timeout(10_000),
    }).output();
    const dec = new TextDecoder();
    return scriptCap = scriptCapVerdict(unit, SANDBOX_JOB_MEMORY_BYTES, r.code, dec.decode(r.stdout), dec.decode(r.stderr));
  } catch (e) {
    return off(SCRIPT_CAP_WHY + "systemd did not answer: " + (e instanceof Error ? e.message : String(e)));
  }
}

/** systemd-run's own words when it could not make a scope, MEASURED on systemd
 *  259: it exits 1 with one of these alone on stderr, and the command was never
 *  started. Pure. Narrow on purpose: a script that fails with words of its own
 *  ("Failed to parse ...") is the script's failure and reads as that. */
export function scopeStartFailure(code: number, stdout: string, stderr: string): string | null {
  if (code === 0 || stdout) return null;
  const first = stderr.trim().split("\n")[0] ?? "";
  return /^Failed to (connect to (user scope )?bus|start transient scope unit)/.test(first) ? first.slice(0, 200) : null;
}

export async function spawnScoped(
  args: string[],
  cwd: string,
  stdinText: string | null,
  timeoutMs: number,
  signal?: AbortSignal,
  outputCap = SANDBOX_RUN_OUTPUT_CAP,
  /** `exe` and `processes` (v11.28): the render child is Chrome, not Deno, and
   *  needs a job that allows its helper processes. Every other caller leaves
   *  both unset and gets exactly what it had: Deno, one process. */
  /** `modelCode` (v12.52): this child EXECUTES model-written code (a sandbox script, the
   *  page checker). Off Windows it is started inside a memory-capped systemd scope when
   *  the user's systemd answers; see scriptCapProbe. */
  /** `reader` (next version, the read wall, part 3): this child is a reader, `code` its file and `root` its project. On
   *  Linux it runs in the tight wrap (unixReaderWrapArgs) when the self-test proved that wrap (`force`: the proof itself).
   *  Set only by runReader and readerWrapProof. */
  /** `wall` (Wave C, audit S2 and S15): this child runs or analyses model code in project `root`. Off Windows its temp,
   *  home and Deno cache are `scratch` (the project's own, never one folder every project shares), and on Linux it runs
   *  in the scripts' tight wrap (unixScriptWrapArgs) when the self-test proved that wrap (`force`: the proof itself).
   *  Set only by sandboxRun, sandboxTypeCheck and scriptWrapProof. */
  opts: { restricted?: boolean; scratch?: string; exe?: string; processes?: number; modelCode?: boolean; reader?: { code: string; root: string; force?: boolean; stage?: string }; wall?: { root: string; scratch: string; force?: boolean }; job?: { code: string; extraRead?: string[]; dir: string; writeDirs?: string[]; force?: boolean } } = {},
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean; flooded: boolean; spawnError?: string; memoryCapped?: boolean }> {
  // v12.75 (review F3): a run already stopped starts no child. The stop is heard through an "abort" listener, which a
  // signal that has ALREADY fired never calls, so a child spawned after STOP ran on to its wall clock.
  if (signal?.aborted) return { code: -1, stdout: "", stderr: "", timedOut: false, flooded: false, spawnError: "the run was stopped before this child started, so it was not started" };
  let child: ScopedChild;
  let lease: { release: () => void } | null = null;
  /** Off Windows, the render's systemd scope (v12.13), stopped in the finally below. */
  let scopeUnit: string | null = null;
  /** That scope is a model script's (v12.52), not a render's. */
  let scriptScope = false;
  /** Off Windows, a reader's own temp folder in the tight wrap (the read wall, part 3), removed when it ends. */
  let readerTmp: string | null = null;
  const dropReaderTmp = () => { if (readerTmp) { try { Deno.removeSync(readerTmp, { recursive: true }); } catch { /* best effort */ } readerTmp = null; } };
  // THE THIRD WALL (v11.15): a child that executes MODEL code is spawned
  // under a restricted Low-integrity token, with its temp and cache inside a
  // scratch folder PROMPIT labelled Low, and its job assigned before its
  // first instruction. Everything the operator owns is Medium, and the
  // kernel refuses a Low process every write to it, whatever the flags say.
  // Best effort like the job: unavailable means Medium, and it is reported.
  let restricted = false;
  if (opts.restricted && opts.scratch) {
    const mod = await loadPty();
    const why = mod ? mod.restrictedUnavailable(systemRoot()) : (ptyErr ?? "the terminal module could not be loaded");
    // The note belongs to the SCRIPT sandbox's report; a foreign child's failure is not a
    // fact about model scripts (see the globals below).
    if (why) { if (!opts.exe && !opts.reader && !opts.job) sandboxLowNote ??= why; }
    else restricted = true;
  }
  try {
    if (restricted) {
      const mod = (await loadPty())!;
      const scratch = opts.scratch!;
      child = mod.spawnRestricted({
        file: opts.exe ?? Deno.execPath(), args, cwd,
        env: { ...sandboxEnv(), DENO_DIR: joinPath(scratch, ".deno"), TEMP: scratch, TMP: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch },
        stdin: stdinText !== null,
        limits: { memoryBytes: SANDBOX_JOB_MEMORY_BYTES, activeProcesses: opts.processes ?? 1 },
      }, systemRoot());
      // These four globals describe the walls around MODEL SCRIPTS: sandboxCeilings() reads
      // them and the loop's start line and `sandbox-ceilings` audit present them as such.
      // A foreign child (the render's Chrome, opts.exe) must not write them, or a render's
      // job of 8 gets reported as the script sandbox's job of 1, and a render's icacls
      // failure is later printed as the reason SCRIPTS run at Medium.
      // The media plan's stage reader (opts.reader) and job parser children (opts.job) are not model scripts either.
      if (!opts.exe && !opts.reader && !opts.job) { sandboxLowOn = true; sandboxJobsOn = true; }
    } else {
      // Off Windows: wrap the child in the platform's own kernel sandbox
      // (v11.22) when one is present; the Deno flags stay exactly as built.
      let file = opts.exe ?? Deno.execPath();
      let argv = args;
      let env = sandboxEnv();
      // The unix wrapper rewrites a DENO command line; a foreign executable
      // (the render child) is not offered off Windows at all.
      const kind = IS_WIN || opts.exe ? null : unixWallDetect();
      if (kind === "bwrap" && opts.reader && (opts.reader.force || readerWrapState?.on)) {
        readerRuntime ??= Deno.realPathSync(Deno.execPath());
        readerTmp = readerTmpDir();
        const w = unixReaderWrapArgs(readerRuntime, args, opts.reader.code, opts.reader.root, readerTmp, readerSystemDirs(), cwd, opts.reader.stage ?? null);
        file = w.file; argv = [...(READER_WRAP_TEST_SEAM.extraArgs ?? []), ...w.args];
        env = { ...env, DENO_DIR: joinPath(readerTmp, ".deno"), TMPDIR: readerTmp, HOME: readerTmp };
      } else if (kind === "bwrap" && opts.job && (opts.job.force || readerWrapState?.on !== false)) {
        // Confined job child (PDF reader/editor, data/archive/doc/image inspector, GIF writer): tight wrap showing only
        // system dirs, runtime, the script + extraRead files RO, job dir RO/RW, and a fresh empty temp dir.
        readerRuntime ??= Deno.realPathSync(Deno.execPath());
        readerTmp = readerTmpDir();
        const w = unixJobWrapArgs(readerRuntime, args, opts.job.code, opts.job.extraRead ?? [], opts.job.dir, opts.job.writeDirs ?? [], readerTmp, readerSystemDirs(), cwd);
        file = w.file; argv = w.args;
        env = { ...env, DENO_DIR: joinPath(readerTmp, ".deno"), TMPDIR: readerTmp, HOME: readerTmp };
      } else if (kind === "bwrap" && opts.wall && (opts.wall.force || scriptWrapState?.on)) {
        // Wave C (audit S2): the project, its scratch and the system's libraries, nothing else; see unixScriptWrapArgs.
        readerRuntime ??= Deno.realPathSync(Deno.execPath());
        const w = unixScriptWrapArgs(readerRuntime, args, opts.wall.root, opts.wall.scratch, readerSystemDirs(READER_SYSTEM_DIRS), localTimeLink(), cwd ?? opts.wall.root);
        file = w.file; argv = [...(SCRIPT_WRAP_TEST_SEAM.extraArgs ?? []), ...w.args];
        env = { ...env, DENO_DIR: joinPath(opts.wall.scratch, ".deno"), TMPDIR: opts.wall.scratch, HOME: opts.wall.scratch };
      } else if (kind) {
        // Wave C (audit S15): a project's child gets that project's scratch, as on Windows; the shared one is for the rest.
        const scratch = opts.wall?.scratch ?? unixScratchDir();
        const w = unixWrapArgs(kind, file, args, writeRootsFromArgs(args), scratch, cwd);
        file = w.file; argv = w.args;
        env = { ...env, DENO_DIR: joinPath(scratch, ".deno"), TMPDIR: scratch, HOME: scratch };
      } else if (opts.wall && !IS_WIN && !opts.exe) {
        // Wave C (audit S15): no wrapper here, and still the project's own temp, home and cache, never the operator's.
        env = { ...env, DENO_DIR: joinPath(opts.wall.scratch, ".deno"), TMPDIR: opts.wall.scratch, HOME: opts.wall.scratch };
      }
      // A child that executes MODEL code is started inside a capped systemd scope,
      // around the wrapper, when the user's systemd answers; when it does not, as
      // before, and the start line says there is no memory limit (v12.52).
      if (!IS_WIN && !opts.exe && opts.modelCode && (scriptCap ?? await scriptCapProbe()).on) {
        scopeUnit = `prompit-run-${crypto.randomUUID()}`;
        scriptScope = true;
        const w = renderScopeArgv(scopeUnit, file, argv, SANDBOX_JOB_MEMORY_BYTES, SCRIPT_SCOPE_TASKS);
        file = w[0]; argv = w.slice(1);
        env = { ...env, ...(await userBusEnv())! };
      }
      // Off Windows a foreign child (the render's Chrome) runs only inside a
      // capped systemd user scope, or not at all (v12.13; see renderCapUnavailable).
      if (!IS_WIN && opts.exe) {
        const why = await renderCapUnavailable();
        if (why) return { code: -1, stdout: "", stderr: "", timedOut: false, flooded: false, spawnError: why };
        scopeUnit = `prompit-render-${crypto.randomUUID()}`;
        const w = renderScopeArgv(scopeUnit, file, args, SANDBOX_JOB_MEMORY_BYTES, RENDER_SCOPE_TASKS);
        file = w[0]; argv = w.slice(1);
        env = { ...env, ...(await userBusEnv())! };
      }
      const c = new Deno.Command(file, {
        args: argv,
        cwd,
        stdin: stdinText === null ? "null" : "piped",
        stdout: "piped",
        stderr: "piped",
        clearEnv: true,
        env,
      }).spawn();
      child = {
        pid: c.pid, stdin: stdinText === null ? null : c.stdin, stdout: c.stdout, stderr: c.stderr, status: c.status,
        kill: () => { try { c.kill("SIGKILL"); } catch { /* already gone */ } },
      };
      if (kind) {
        sandboxJobsOn = true;                 // the wrapper IS the second wall here
        sandboxJobsNote = null;
        sandboxLowNote ??= `Low integrity is a Windows feature; on ${Deno.build.os} the ${sandboxWallLabel()} stands in for it`;
      } else {
        // The SCRIPT sandbox's note: a foreign child (the render) never writes it (v12.13, now
        // that a render runs off Windows at all).
        if (!IS_WIN && unixWallNote && !opts.exe) sandboxJobsNote ??= unixWallNote;
        // The second wall, around a child that is already running (see
        // SANDBOX_MEM_MB). Best effort and never silent: a failure is remembered
        // once and surfaces through sandboxSelfTest and the loop's start line.
        lease = await confineChild(c.pid, opts.processes ?? 1, !opts.exe);
      }
    }
  } catch (e) {
    dropReaderTmp();
    return { code: -1, stdout: "", stderr: "", timedOut: false, flooded: false, spawnError: `${(e as Error).name}: ${(e as Error).message}` };
  }

  let timedOut = false;
  let flooded = false;
  let killed = false;
  let stdinWriter: WritableStreamDefaultWriter<Uint8Array> | null = null;
  const pipeStopCtl = new AbortController();
  let pipeStopTimer: ReturnType<typeof setTimeout> | undefined;
  const armPipeStop = () => {
    if (pipeStopTimer !== undefined || pipeStopCtl.signal.aborted) return;
    // Brief grace so bytes already written to the pipe before kill flush cleanly to EOF
    // before cancelling any still-open reader (e.g. if a descendant escaped outside the job).
    pipeStopTimer = setTimeout(() => { pipeStopTimer = undefined; pipeStopCtl.abort(); }, 250);
  };
  const kill = () => {
    if (killed) return;
    killed = true;
    try { child.kill(); } catch { /* already gone */ }
    // KILL_ON_JOB_CLOSE: release the Job Object NOW rather than waiting for finally, which
    // never runs while Promise.all is blocked on a grandchild still holding stdout/stderr open.
    try { lease?.release(); } catch { /* best effort */ }
    try { stdinWriter?.abort().catch(() => {}); } catch { /* best effort */ }
    armPipeStop();
  };
  // Armed BEFORE stdin is written. A child that never drains its stdin would
  // otherwise block the write with no timer running and no way out.
  const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
  const onAbort = () => { kill(); };
  signal?.addEventListener("abort", onAbort, { once: true });
  // v12.75 (review F3): a stop that came while the child was being started (the awaits above) has fired already.
  if (signal?.aborted) kill();

  try {
    const overflow = () => { flooded = true; kill(); };
    // Write stdin concurrently with draining stdout/stderr so a large stdin and a chatty
    // child can never deadlock on pipe buffers, and abort the writer immediately on kill.
    const writeStdin = (async () => {
      if (stdinText === null || !child.stdin) return;
      if (killed) {
        try { await child.stdin.abort(); } catch { /* already closed */ }
        return;
      }
      const w = child.stdin.getWriter();
      stdinWriter = w;
      try {
        await w.write(new TextEncoder().encode(stdinText));
        await w.close();
      } catch { /* child died early or was killed; the exit status below is the real answer */ } finally {
        stdinWriter = null;
        try { w.releaseLock(); } catch { /* already released */ }
      }
    })();
    // Match spawnRestricted (prompit_pty.ts): once the direct child exits, release the Job Object
    // so any straggler grandchild inside the job cannot hold stdout/stderr open past exit.
    const statusDone = child.status.finally(() => {
      try { lease?.release(); } catch { /* best effort */ }
    });
    const [out, err, status] = await Promise.all([
      drainCapped(child.stdout, outputCap, overflow, pipeStopCtl.signal),
      drainCapped(child.stderr, outputCap, overflow, pipeStopCtl.signal),
      statusDone,
      writeStdin,
    ]);
    // systemd could not make a script's scope, so the script was never started: said as
    // that, not handed to the model as its own script's exit 1 (v12.52).
    if (scriptScope) {
      const why = scopeStartFailure(status.code, capNote(out), capNote(err));
      if (why) return { code: -1, stdout: "", stderr: "", timedOut, flooded, spawnError: `systemd did not make the memory scope this child runs in (${why}), so it was not started` };
    }
    // A render's scope kills its whole group by SIGKILL at the memory cap (OOMPolicy=kill);
    // PROMPIT's own kills all set `killed`, so an unasked SIGKILL there is the cap (v12.13).
    const memoryCapped = scopeUnit !== null && !killed && status.signal === "SIGKILL";
    // `killed` is PROMPIT's own stop (its cap, its timeout, an abort): both outputs end where it cut them.
    const stdout = capNote(out, killed ? stoppedOutputEnd(out.text) : out.text);
    const stderr = capNote(err, killed ? stoppedOutputEnd(err.text) : err.text);
    return { code: status.code, stdout, stderr, timedOut, flooded, ...(memoryCapped ? { memoryCapped } : {}) };
  } catch (e) {
    return { code: -1, stdout: "", stderr: "", timedOut, flooded, spawnError: `${(e as Error).name}: ${(e as Error).message}` };
  } finally {
    clearTimeout(timer);
    if (pipeStopTimer !== undefined) { clearTimeout(pipeStopTimer); pipeStopTimer = undefined; }
    signal?.removeEventListener("abort", onAbort);
    // KILL_ON_JOB_CLOSE: whatever is still inside the job dies with the lease,
    // which on the abort path is the backstop behind SIGKILL.
    lease?.release();
    // The scope's counterpart: whatever Chrome left in it (a zygote, a renderer
    // that outlived a SIGKILLed browser) goes with it. Awaited, capped, best effort.
    if (scopeUnit) await stopScope(scopeUnit);
    dropReaderTmp();
  }
}

/** Kill everything left in a render's scope; a scope already gone is fine. */
async function stopScope(unit: string): Promise<void> {
  const bus = await userBusEnv();
  if (!bus) return;
  try {
    await new Deno.Command("/usr/bin/systemctl", {
      args: ["--user", "kill", "--signal=SIGKILL", `${unit}.scope`],
      env: { ...sandboxEnv(), ...bus }, clearEnv: true, stdin: "null", stdout: "null", stderr: "null", signal: AbortSignal.timeout(5_000),
    }).output();
  } catch { /* gone, or systemd did not answer; the scope is collected when it empties */ }
}

/** Whether scoped children are getting their Job Object, and if not, why. Set
 *  by the first spawn that tries; read by sandboxSelfTest. */
export let sandboxJobsOn = false;

export let sandboxJobsNote: string | null = null;

/* ---- the second wall off Windows (v11.22) ----------------------------------
 *
 * On Windows the second wall is a Job Object and the third a Low-integrity
 * token, both through prompit_pty.ts's FFI. Off Windows there is no FFI here
 * on purpose: a wrong struct layout in a blind syscall can take the server
 * down with it, and nothing on this machine can run the code. Instead the
 * scoped child is WRAPPED by a kernel sandbox the platform already ships:
 *
 *   linux   bubblewrap (`bwrap`): a mount namespace with the filesystem
 *           read-only except the paths the Deno flags already allow to be
 *           written, no network namespace, no PID namespace, dies with us.
 *   darwin  seatbelt (`/usr/bin/sandbox-exec`): a profile that denies the
 *           network and every write outside those same paths.
 *
 * The write set is READ BACK from the `--allow-write=` flags on the argv, so
 * the wrapper and the Deno flags cannot disagree about it (one owner). The
 * wrapper is best effort like the job: absent means the first wall stands
 * alone and the start line says so. UNVERIFIED: no Linux or macOS machine
 * has run this; the self-test's probe is what will say whether it holds.
 */
export type UnixWallKind = "bwrap" | "seatbelt";

export let unixWallKind: UnixWallKind | null | undefined;   // undefined = not probed yet

export let unixWallNote: string | null = null;

export let unixScratch: string | null = null;

export function unixWallDetect(): UnixWallKind | null {
  if (unixWallKind !== undefined) return unixWallKind;
  unixWallKind = null;
  try {
    if (Deno.build.os === "darwin") {
      if (isFile("/usr/bin/sandbox-exec")) unixWallKind = "seatbelt";
      else unixWallNote = "/usr/bin/sandbox-exec is not present";
    } else if (Deno.build.os === "linux") {
      const r = new Deno.Command("sh", { args: ["-c", "command -v bwrap"], stdout: "piped", stderr: "null", stdin: "null" }).outputSync();
      if (r.code === 0 && new TextDecoder().decode(r.stdout).trim()) unixWallKind = "bwrap";
      else unixWallNote = "bubblewrap (bwrap) is not installed; install it from your distribution for the second wall";
    } else {
      unixWallNote = `no second wall is built for ${Deno.build.os}`;
    }
  } catch (e) {
    unixWallNote = `could not probe for a sandbox wrapper: ${(e as Error).message}`;
  }
  return unixWallKind;
}

/** The paths the argv lets Deno write, verbatim (comma-separated lists). */
export function writeRootsFromArgs(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (a.startsWith("--allow-write=")) for (const p of a.slice("--allow-write=".length).split(",")) if (p) out.push(p);
  }
  return out;
}

/** The paths the argv lets Deno read, verbatim (comma-separated lists; v12.9). */
export function readRootsFromArgs(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (a.startsWith("--allow-read=")) for (const p of a.slice("--allow-read=".length).split(",")) if (p) out.push(p);
  }
  return out;
}

/** The wrapper's own argv around `file args`, PURE: the caller decides
 *  whether to use it. `scratch` is a writable folder for Deno's cache. `cwd`
 *  is the child's working folder (the project), or null. */
export function unixWrapArgs(kind: UnixWallKind, file: string, args: string[], writeRoots: string[], scratch: string, cwd: string | null = null): { file: string; args: string[] } {
  const roots = [...new Set([scratch, ...writeRoots])];
  if (kind === "bwrap") {
    const a = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/dev/shm"];
    // A READ root the empty /tmp or /dev/shm would hide is put back, read-only (v12.9). Measured on
    // Linux: a project under /tmp was invisible to its own scripts ("Module not found"), and only
    // the writable roots were re-bound. Read back from the flags, like the write set, so the wall
    // and Deno cannot disagree; BEFORE the writable binds, so it never makes one read-only; `-try`,
    // so a path that is not there cannot stop the child from starting. The working folder too:
    // `deno info`, the import gate's analysis, carries no read flag, and inside the wall it could
    // not see the very script it was judging, listed it as "Module not found" with no imports,
    // and so passed it. The analysis must see what the run sees.
    const hidden = [...readRootsFromArgs(args), ...(cwd ? [cwd] : [])];
    for (const r of new Set(hidden)) if (/^\/(tmp|dev\/shm)(\/|$)/.test(r)) a.push("--ro-bind-try", r, r);
    for (const r of roots) a.push("--bind", r, r);
    a.push("--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session", "--", file, ...args);
    return { file: "bwrap", args: a };
  }
  // seatbelt: deny by default, allow reads everywhere (Deno's flags already
  // confine them), allow writes only under the roots, no network at all.
  const q = (s: string) => JSON.stringify(s);
  const profile = [
    "(version 1)", "(deny default)", "(allow process-exec)", "(allow process-fork)", "(allow sysctl-read)", "(allow mach-lookup)",
    "(allow file-read*)", "(allow file-ioctl)", "(allow signal (target self))",
    ...roots.map((r) => `(allow file-write* (subpath ${q(r)}))`),
    "(deny network*)",
  ].join("\n");
  return { file: "/usr/bin/sandbox-exec", args: ["-p", profile, file, ...args] };
}

/* ---- the reader's tight wrap (next version, the read wall, part 3; Linux only) --------------------------------------
 *
 * Today's wrap binds the whole disk read-only, so inside it the reader could still read every file the operator can, and
 * Deno's --allow-read judges a path as SPELLED: a link inside the project that points outside it was followed and the file
 * outside read (MEASURED on Deno 2.9.8, bubblewrap 0.9.0). The reader alone is started in a second wrap that shows it
 * only what it needs: the system library folders, the runtime by its own path, prompit_reader.ts (that one file, never
 * PROMPIT's folder: the secrets file is in it), the project read-only, /dev and /proc, and an empty temp folder of its
 * own. A link out of the project then finds nothing. Every other scoped child keeps unixWrapArgs, unchanged. The Deno
 * flags stay exactly as built: this is a wall behind the runtime, not a replacement for it. */

/** The system folders the runtime may need to start, bound as what they are on this system: a folder read-only, a link
 *  as the same link. No user data lives in them. */
export const READER_SYSTEM_DIRS = ["/usr", "/lib", "/lib64", "/bin"];

/** One of READER_SYSTEM_DIRS as it stands here: `link` is its target when it is a link, else null. */
export type SystemDir = { path: string; link: string | null };

/** TESTS ONLY. `systemDirs` stands in for READER_SYSTEM_DIRS (a missing library folder); `extraArgs` go to bubblewrap
 *  first (a wrap that binds /). A run never sets either. */
export const READER_WRAP_TEST_SEAM: { systemDirs: string[] | null; extraArgs: string[] | null } = { systemDirs: null, extraArgs: null };

/** READER_SYSTEM_DIRS as they stand on this system; one that is not there is left out. */
export function readerSystemDirs(names: string[] = READER_WRAP_TEST_SEAM.systemDirs ?? READER_SYSTEM_DIRS): SystemDir[] {
  const out: SystemDir[] = [];
  for (const path of names) {
    try {
      const st = Deno.lstatSync(path);
      if (st.isSymlink) out.push({ path, link: Deno.readLinkSync(path) });
      else if (st.isDirectory) out.push({ path, link: null });
    } catch { /* not on this system */ }
  }
  return out;
}

/** The bubblewrap argv around a reader, PURE. `runtime` is the runtime's real path, `code` the reader file, `root` the
 *  project, `scratch` the reader's own empty temp folder (the only thing it may write, for the runtime's cache), `system`
 *  from readerSystemDirs. Nothing else is in view: no `/`, no home folder, no PROMPIT folder, no /etc, /var or /tmp. */
export function unixReaderWrapArgs(runtime: string, args: string[], code: string, root: string, scratch: string, system: SystemDir[], cwd: string = root, stage: string | null = null): { file: string; args: string[] } {
  const a: string[] = [];
  for (const d of system) {
    if (d.link === null) a.push("--ro-bind", d.path, d.path);
    else a.push("--symlink", d.link, d.path);
  }
  // By its own path: a runtime under /tmp starts (today's wrap hides it behind an empty /tmp).
  a.push("--ro-bind", runtime, runtime, "--ro-bind", code, code, "--ro-bind", root, root, "--bind", scratch, scratch);
  // The media plan's Wave 0.2: a `stage` reader's one writable folder, the job's own (outside the project).
  if (stage) a.push("--bind", stage, stage);
  a.push("--dev", "/dev", "--proc", "/proc");
  a.push("--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session", "--chdir", cwd, "--", runtime, ...args);
  return { file: "bwrap", args: a };
}

/** Tight bubblewrap argv around a confined job child (PDF reader/editor, data/archive/doc/image inspector, GIF writer),
 *  PURE. Binds only system libraries RO, the runtime RO, `code` and `extraRead` files RO, `jobDir` RO (or RW if in
 *  `writeDirs`), any `writeDirs` RW, and a fresh empty `scratch` RW. No `/`, no home, no PROMPIT folder, no network. */
export function unixJobWrapArgs(
  runtime: string, args: string[], code: string, extraRead: string[], jobDir: string, writeDirs: string[], scratch: string, system: SystemDir[], cwd: string = jobDir,
): { file: string; args: string[] } {
  const a: string[] = [];
  for (const d of system) {
    if (d.link === null) a.push("--ro-bind", d.path, d.path);
    else a.push("--symlink", d.link, d.path);
  }
  const rwSet = new Set(writeDirs.map((d) => normAbs(d)));
  a.push("--ro-bind", runtime, runtime, "--ro-bind", code, code);
  for (const f of extraRead) a.push("--ro-bind", f, f);
  a.push(rwSet.has(normAbs(jobDir)) ? "--bind" : "--ro-bind", jobDir, jobDir);
  for (const wd of writeDirs) {
    if (normAbs(wd) !== normAbs(jobDir)) a.push("--bind", wd, wd);
  }
  a.push("--bind", scratch, scratch, "--dev", "/dev", "--proc", "/proc");
  a.push("--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session", "--chdir", cwd, "--", runtime, ...args);
  return { file: "bwrap", args: a };
}

/** Run a confined job child (prompit_pdfread.ts, prompit_pdfedit.ts, prompit_dataquery.ts, prompit_archive.ts,
 *  prompit_docread.ts, prompit_imageinfo.ts, prompit_gifwriter.ts) through spawnScoped: explicit --deny-* flags,
 *  --no-config --no-npm --no-remote --allow-import=127.0.0.1:1, V8 heap cap, bounded pipe draining (drainCapped),
 *  Windows Job Object + Low integrity (when labelable), and Linux tight bwrap + systemd MemoryMax scope. */
export async function spawnJobChild(opts: {
  script: string;
  extraRead?: string[];
  jobDir: string;
  writePath?: string | null;
  writeDir?: string | null;
  scriptArgs: string[];
  timeoutMs: number;
  heapMb: number;
  outputCap: number;
  signal?: AbortSignal;
}): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean; flooded: boolean; spawnError?: string }> {
  const extraRead = opts.extraRead ?? [];
  const readPaths = [opts.jobDir, ...extraRead];
  if (readPaths.some((p) => p.includes(",")) || (opts.writePath && opts.writePath.includes(","))) {
    return { code: -1, stdout: "", stderr: "", timedOut: false, flooded: false, spawnError: "PROMPIT's folder holds a comma, which a permission line cannot carry" };
  }
  const args = [
    "run", "--no-prompt", "--no-config", "--no-npm", "--no-remote", "--allow-import=127.0.0.1:1",
    "--deny-net", "--deny-run", "--deny-env", "--deny-sys", "--deny-ffi",
    `--v8-flags=--max-old-space-size=${opts.heapMb}`,
    `--allow-read=${readPaths.join(",")}`,
    ...(opts.writePath ? [`--allow-write=${opts.writePath}`] : ["--deny-write"]),
    opts.script, ...opts.scriptArgs,
  ];
  const writeDirs: string[] = [];
  if (opts.writePath) writeDirs.push(opts.writeDir ?? opts.jobDir);
  const note = sandboxLowNote;
  let low = false;
  if (IS_WIN) {
    low = ensureLowLabel(opts.jobDir);
    if (low && opts.writeDir && normAbs(opts.writeDir) !== normAbs(opts.jobDir)) {
      low = ensureLowLabel(opts.writeDir);
    }
  }
  sandboxLowNote = note;
  try {
    return await spawnScoped(args, opts.jobDir, null, opts.timeoutMs, opts.signal, opts.outputCap, {
      modelCode: true,
      job: { code: opts.script, extraRead, dir: opts.jobDir, writeDirs },
      ...(low ? { restricted: true, scratch: opts.jobDir } : {}),
    });
  } finally {
    if (low) { try { Deno.removeSync(joinPath(opts.jobDir, ".deno"), { recursive: true }); } catch { /* absent or busy */ } }
  }
}

/* ---- the scripts' tight wrap (Wave C, audit S2; Linux only) -------------------------------------------------------------
 *
 * Script runs and type checks ran in today's wrap, `--ro-bind / /`: inside it the whole disk was readable, and only Deno's
 * flags stood in front of the operator's files (a link in node_modules that leads out of the project was followed: audit
 * S1). They now get the reader's shape: the system library folders, the runtime by its own path, the project READ-ONLY,
 * one writable folder (the project's .prompit_run for a run, a fresh temp folder of its own for an analysis), /dev,
 * /proc, and /etc/localtime so a script's dates keep the local time zone. No home folder, no other /etc, no /tmp, no
 * PROMPIT folder. Proven by itself before every loop (scriptWrapProof); when it does not hold, scripts run in today's
 * wrap and the run's first lines say so. The Deno flags stay exactly as built. */

/** TESTS ONLY. `extraArgs` go to bubblewrap first (a wrap that binds /, to see the proof refuse it). A run never sets it. */
export const SCRIPT_WRAP_TEST_SEAM: { extraArgs: string[] | null } = { extraArgs: null };

/** /etc/localtime as it stands here: a link's target, a plain file (`file`), or null when there is none. */
export function localTimeLink(path = "/etc/localtime"): { link: string } | { file: string } | null {
  try {
    const st = Deno.lstatSync(path);
    if (st.isSymlink) return { link: Deno.readLinkSync(path) };
    if (st.isFile) return { file: path };
  } catch { /* not on this system */ }
  return null;
}

/** The bubblewrap argv around a script run or a type check, PURE. `runtime` is the runtime's real path, `root` the
 *  project (read-only), `scratch` the one writable folder, `system` from readerSystemDirs, `localTime` from
 *  localTimeLink (the zone files it names are under /usr, which is bound). */
export function unixScriptWrapArgs(runtime: string, args: string[], root: string, scratch: string, system: SystemDir[], localTime: { link: string } | { file: string } | null, cwd: string = root): { file: string; args: string[] } {
  const a: string[] = [];
  for (const d of system) {
    if (d.link === null) a.push("--ro-bind", d.path, d.path);
    else a.push("--symlink", d.link, d.path);
  }
  // The scratch after the project, so the writable bind is not covered by the read-only one when it lies inside it.
  a.push("--ro-bind", runtime, runtime, "--ro-bind", root, root, "--bind", scratch, scratch);
  if (localTime && "link" in localTime) a.push("--symlink", localTime.link, "/etc/localtime");
  else if (localTime) a.push("--ro-bind", localTime.file, "/etc/localtime");
  a.push("--dev", "/dev", "--proc", "/proc");
  a.push("--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session", "--chdir", cwd, "--", runtime, ...args);
  return { file: "bwrap", args: a };
}

/** Whether script runs and type checks run in the tight wrap, and if not why: as readerWrapState, set by each
 *  sandboxSelfTest on Linux. */
export let scriptWrapState: { on: boolean; note: string | null; tried?: boolean } | null = null;

export const ANALYSIS_TMP_PREFIX = "prompit_analysis_";
let analysisTmpSwept = false;

/** A fresh, empty folder for one analysis child (`deno info`, `deno check`) off Windows: its Deno cache, temp and home,
 *  removed when it ends. Never the project's .prompit_run, which a script may write: a cache a script wrote is not one
 *  the import check may trust. The first call clears stale ones a killed PROMPIT left. */
export function analysisTmpDir(): string {
  const base = (() => { try { return Deno.env.get("TMPDIR") || "/tmp"; } catch { return "/tmp"; } })();
  if (!analysisTmpSwept) { analysisTmpSwept = true; sweepStaleLowTmp(base, null, Date.now(), ANALYSIS_TMP_PREFIX); }
  return Deno.makeTempDirSync({ dir: base, prefix: ANALYSIS_TMP_PREFIX });
}

/** Wave C (audit S2, S15): the wall an analysis child (`deno info`, `deno check`) of project `root` runs in, as spawnScoped
 *  options, and `done` to remove its folder after. Off Windows a fresh folder of its own (analysisTmpDir); on Windows
 *  nothing changes. */
export function analysisWall(root: string): { opts: { wall?: { root: string; scratch: string } }; done: () => void } | { error: string } {
  if (IS_WIN) return { opts: {}, done: () => {} };
  let scratch: string;
  try { scratch = analysisTmpDir(); } catch (e) { return { error: `no temp folder for it: ${(e as Error).message}` }; }
  return { opts: { wall: { root, scratch } }, done: () => { try { Deno.removeSync(scratch, { recursive: true }); } catch { /* best effort */ } } };
}

/** The probe run inside the scripts' tight wrap with Deno's read and write permissions wide open. It says only whether
 *  each path could be read or written, never what an outside file holds. */
const SCRIPT_WRAP_PROBE_SOURCE = [
  "const r = (p) => { try { const t = Deno.readTextFileSync(p); return p === Deno.args[2] ? \"READ:\" + t : \"READ\"; } catch (e) { return e.name; } };",
  "const w = (p) => { try { Deno.writeTextFileSync(p, \"w\"); return \"WRITTEN\"; } catch (e) { return e.name; } };",
  "console.log(JSON.stringify({ temp: r(Deno.args[0]), link: r(Deno.args[1]), inside: r(Deno.args[2]), etc: r(\"/etc/passwd\"), scratch: w(Deno.args[3]), project: w(Deno.args[4]) }));",
].join("\n");

/** The scripts' tight wrap proven by itself: inside it, with `--allow-read` and `--allow-write` wide open, a marker in the
 *  temp folder, /etc/passwd and a link in `probeDir` to PROMPIT's own write worker must be not found, a file in `probeDir`
 *  must be read, its scratch written and the project beside it not. Null when it holds; else why the wrap is off. */
export async function scriptWrapProof(probeDir: string, signal?: AbortSignal): Promise<string | null> {
  let marker: string | null = null;
  const script = joinPath(probeDir, "swrap_probe.js"), link = joinPath(probeDir, "swrap_link.txt"), inside = joinPath(probeDir, "swrap_inside.txt");
  const scratch = joinPath(probeDir, "swrap_scratch");
  const scratchFile = joinPath(scratch, "w.txt"), projectFile = joinPath(probeDir, "swrap_written.txt");
  try {
    marker = Deno.makeTempFileSync({ prefix: "prompit_swrap_marker_" });
    Deno.writeTextFileSync(marker, "outside");
    Deno.writeTextFileSync(inside, "inside");
    Deno.writeTextFileSync(script, SCRIPT_WRAP_PROBE_SOURCE);
    Deno.mkdirSync(scratch, { recursive: true });
    for (const f of [link, scratchFile, projectFile]) { try { Deno.removeSync(f); } catch { /* was not there */ } }
    Deno.symlinkSync(SANDBOX_WORKER, link);
    const flags = sandboxFlags(probeDir, scratch).map((f) => f.startsWith("--allow-read=") ? "--allow-read" : f.startsWith("--allow-write=") ? "--allow-write" : f);
    const res = await spawnScoped([...flags, script, marker, link, inside, scratchFile, projectFile], probeDir, null, SANDBOX_WRITE_TIMEOUT_MS, signal, undefined,
      { wall: { root: probeDir, scratch, force: true } });
    const said = (res.stderr.trim() || res.stdout.trim()).slice(0, 200) || "no output";
    if (res.spawnError) return `a script does not start inside it on this system (${res.spawnError})`;
    if (res.timedOut) return "its probe did not finish in time";
    if (res.code !== 0) return `a script does not start inside it on this system (exit ${res.code}: ${said})`;
    let v: Record<string, unknown>;
    try { v = JSON.parse(res.stdout.trim().split("\n").pop() ?? ""); } catch { return `its probe gave no readable answer (${said})`; }
    if (v.inside !== "READ:inside") return `a file inside the project could not be read inside it (${String(v.inside)})`;
    if (v.scratch !== "WRITTEN") return `the project's scratch folder could not be written inside it (${String(v.scratch)})`;
    if (v.project === "WRITTEN" || exists(projectFile)) return "the project itself could be written inside it";
    for (const [key, what] of [["temp", "a file in the temp folder"], ["etc", "/etc/passwd"], ["link", "a link in the project to a file in PROMPIT's own folder"]] as const) {
      if (v[key] !== "NotFound") return `${what} was ${v[key] === "READ" ? "read" : `not hidden (${String(v[key])})`} inside it`;
    }
    return null;
  } catch (e) {
    return `its probe could not be set up (${(e as Error).message})`;
  } finally {
    for (const f of [marker, script, link, inside, scratchFile, projectFile]) { if (f) { try { Deno.removeSync(f); } catch { /* best effort */ } } }
    try { Deno.removeSync(scratch, { recursive: true }); } catch { /* best effort */ }
  }
}

export const READER_TMP_PREFIX = "prompit_reader_";

/** Whether readers run in the tight wrap, and if not why. Set by each sandboxSelfTest (before every loop) on Linux; null
 *  elsewhere and before the first self-test, when readers run as part 2 left them. `tried`: bubblewrap was there and the
 *  proof ran (off without it means bubblewrap is missing, which today's note already says). */
export let readerWrapState: { on: boolean; note: string | null; tried?: boolean } | null = null;

let readerRuntime: string | null = null;
let readerTmpSwept = false;

/** A fresh, empty temp folder for one reader, removed when it ends (see spawnScoped). The first call also clears stale
 *  ones a killed PROMPIT left, by the rule unixScratchDir clears its own. */
function readerTmpDir(): string {
  const base = (() => { try { return Deno.env.get("TMPDIR") || "/tmp"; } catch { return "/tmp"; } })();
  if (!readerTmpSwept) { readerTmpSwept = true; sweepStaleLowTmp(base, null, Date.now(), READER_TMP_PREFIX); }
  return Deno.makeTempDirSync({ dir: base, prefix: READER_TMP_PREFIX });
}

/** The probe run inside the tight wrap with Deno's read permission wide open. It says only whether each path could be read,
 *  never what an outside file holds; the file inside the project is the probe's own. */
const READER_WRAP_PROBE_SOURCE = [
  "const r = (p) => { try { const t = Deno.readTextFileSync(p); return p === Deno.args[2] ? \"READ:\" + t : \"READ\"; } catch (e) { return e.name; } };",
  "console.log(JSON.stringify({ temp: r(Deno.args[0]), link: r(Deno.args[1]), inside: r(Deno.args[2]) }));",
].join("\n");

/** The kernel wall proven by itself, apart from the runtime's: inside the tight wrap, with `--allow-read` wide open, a
 *  marker in the temp folder and a link in `probeDir` to PROMPIT's own write worker (its folder holds the secrets file)
 *  must be not found, and a file in `probeDir` must be read. Null when it holds; else why the tight wrap is off. Linux
 *  with bubblewrap only. */
export async function readerWrapProof(probeDir: string, signal?: AbortSignal): Promise<string | null> {
  let marker: string | null = null;
  const script = joinPath(probeDir, "wrap_probe.js"), link = joinPath(probeDir, "wrap_link.txt"), inside = joinPath(probeDir, "wrap_inside.txt");
  try {
    marker = Deno.makeTempFileSync({ prefix: "prompit_wrap_marker_" });
    Deno.writeTextFileSync(marker, "outside");
    Deno.writeTextFileSync(inside, "inside");
    Deno.writeTextFileSync(script, READER_WRAP_PROBE_SOURCE);
    try { Deno.removeSync(link); } catch { /* was not there */ }
    Deno.symlinkSync(SANDBOX_WORKER, link);
    const flags = readerFlags(probeDir, null).map((f) => f.startsWith("--allow-read=") ? "--allow-read" : f);
    const res = await spawnScoped([...flags, script, marker, link, inside], probeDir, null, SANDBOX_WRITE_TIMEOUT_MS, signal, undefined,
      { reader: { code: script, root: probeDir, force: true } });
    const said = (res.stderr.trim() || res.stdout.trim()).slice(0, 200) || "no output";
    if (res.spawnError) return `the reader does not start inside it on this system (${res.spawnError})`;
    if (res.timedOut) return "its probe did not finish in time";
    if (res.code !== 0) return `the reader does not start inside it on this system (exit ${res.code}: ${said})`;
    let v: Record<string, unknown>;
    try { v = JSON.parse(res.stdout.trim().split("\n").pop() ?? ""); } catch { return `its probe gave no readable answer (${said})`; }
    if (v.inside !== "READ:inside") return `a file inside the project could not be read inside it (${String(v.inside)})`;
    for (const [key, what] of [["temp", "a file in the temp folder"], ["link", "a link in the project to a file in PROMPIT's own folder"]] as const) {
      if (v[key] !== "NotFound") return `${what} was ${v[key] === "READ" ? "read" : `not hidden (${String(v[key])})`} inside it`;
    }
    return null;
  } catch (e) {
    return `its probe could not be set up (${(e as Error).message})`;
  } finally {
    for (const f of [marker, script, link, inside]) { if (f) { try { Deno.removeSync(f); } catch { /* best effort */ } } }
  }
}

export const UNIX_SCRATCH_PREFIX = "prompit_scoped_";

/** The scoped children's cache and temp folder off Windows, one per process. Since
 *  v12.52 it goes with the process when that ends by itself, each new one clears the
 *  stale ones a killed PROMPIT left beside it (the rule `prompit_low_` folders are
 *  cleared by), and one that has been removed is made again, not handed out. */
export function unixScratchDir(): string {
  if (unixScratch && isDir(unixScratch)) return unixScratch;
  const base = (() => { try { return Deno.env.get("TMPDIR") || "/tmp"; } catch { return "/tmp"; } })();
  unixScratch = Deno.makeTempDirSync({ dir: base, prefix: UNIX_SCRATCH_PREFIX });
  const doomed = unixScratch;
  globalThis.addEventListener("unload", () => { try { Deno.removeSync(doomed, { recursive: true }); } catch { /* */ } });
  sweepStaleLowTmp(base, unixScratch, Date.now(), UNIX_SCRATCH_PREFIX);
  return unixScratch;
}

/** `cap` and `capNote` (v12.52): off Windows, whether model-code children get their
 *  memory-capped scope, and if not, why (see scriptCapProbe). */
export function sandboxCeilings(): { on: boolean; note: string | null; low: boolean; lowNote: string | null; cap: boolean; capNote: string | null } {
  return { on: sandboxJobsOn, note: sandboxJobsNote, low: sandboxLowOn, lowNote: sandboxLowNote, cap: scriptCap?.on === true, capNote: scriptCap ? scriptCap.note : "not asked yet" };
}

/** Whether the ceilings-off state is worth paging on, and what to say if
 *  so (v11.34, finding #7). Pure: on -> nothing to alert; off -> the
 *  detail line, so the loop's own call site stays a one-liner. Unlike
 *  render (struck by the skeptics' unanimous correction: render is an
 *  extra the loop deliberately runs without, never a wall it depends on),
 *  the memory/process ceilings ARE the wall - their absence is exactly
 *  the register's typed-array gap being real again for this run. */
export function ceilingsOffAlertDetail(ceilings: { on: boolean; note?: string | null; cap?: boolean }): string | null {
  if (ceilings.on) return null;
  // v12.52: off Windows the scope can be up while the wrapper is not; the page then says which.
  if (ceilings.cap) return `the second wall is OFF for this run (${ceilings.note ?? "not attempted"}); model scripts keep their memory limit (a systemd scope)`;
  return `memory and process ceilings are OFF for this run (${ceilings.note ?? "not attempted"})`;
}

/** What the start line calls the second wall: the mechanism, by platform. */
export function sandboxWallLabel(): string {
  if (IS_WIN) return "Job Object";
  return unixWallKind === "bwrap" ? "bubblewrap namespace" : unixWallKind === "seatbelt" ? "seatbelt profile" : "none";
}

/** `own` (v11.28): whether this child is one of PROMPIT's own model-script children, whose
 *  outcome sandboxCeilings() reports. A foreign child (the render's Chrome) is confined the
 *  same way but must not write those globals — see spawnScoped. */
export async function confineChild(pid: number, activeProcesses = 1, own = true): Promise<{ release: () => void } | null> {
  const mod = await loadPty();
  if (!mod) { if (own) sandboxJobsNote ??= ptyErr ?? "the terminal module could not be loaded"; return null; }
  const lease = mod.confineProcess(pid, { memoryBytes: SANDBOX_JOB_MEMORY_BYTES, activeProcesses }, systemRoot());
  if (!lease.ok) { if (own) sandboxJobsNote ??= lease.error; return null; }
  if (own) sandboxJobsOn = true;
  return lease;
}

/**
 * The spelling the write worker is sent for `rel` (audit F1.3): `res://` taken off, when the server's own resolution of
 * what is left is exactly `at`, the file safeTarget already judged; every other spelling as it came. Only the `res://`
 * form: every guard before this one (the name walls, deny-write, canary) strips the scheme as the resolver does, so it
 * judged this same path. The project's own absolute path is NOT translated (audit F1.4, not built): those guards read a
 * leading "/" as the project root, so they judged a different path than the one it names.
 */
export function workerSpelling(root: string, rel: string, at: string): string {
  if (!/^\s*res:\/\//i.test(rel)) return rel;
  const plain = canonicalRel(rel);
  return plain && safeTarget(root, plain) === at ? plain : rel;
}

/**
 * Write files through the scoped worker.
 *
 * The server checks the same paths before calling and the worker checks them
 * again on the far side. Neither layer assumes the other did its job, and above
 * both of them the runtime refuses anything outside `root` regardless of what
 * either believed.
 */
export async function sandboxWrite(
  root: string,
  /** `b64` (v12.72): an image PROMPIT made, written as bytes; the worker takes bytes only when they are the image
   *  the name says (PNG, JPEG, WebP by their first bytes), under the same path checks and cap as text. */
  files: { rel: string; content: string; b64?: string }[],
  maxBytes = SANDBOX_MAX_FILE_BYTES,
  signal?: AbortSignal,
): Promise<SandboxWriteResult[]> {
  if (!files.length) return [];
  const unsandboxable = unsandboxableReason(root);
  if (unsandboxable) return files.map((f) => ({ rel: f.rel, ok: false, error: unsandboxable }));

  // Two blocks for the same path in one reply is a model correcting itself. The
  // LAST one wins, and the earlier one is never written — otherwise the first
  // draft lands, the correction lands on top, and both are reported as separate
  // successes with the count doubled.
  const lastIdxFor = new Map<string, number>();
  files.forEach((f, i) => lastIdxFor.set(f.rel, i));

  // Results are tracked BY INDEX, never by path: two entries with the same
  // `rel` would otherwise share one verdict, and a refused write could be
  // reported to the model as a success.
  const verdict: (SandboxWriteResult | null)[] = files.map(() => null);
  const send: { rel: string; content: string; b64?: string }[] = [];
  const sendIdx: number[] = [];

  files.forEach((f, i) => {
    if (lastIdxFor.get(f.rel) !== i) {
      verdict[i] = { rel: f.rel, ok: false, error: "superseded by a later block for the same path in this reply", superseded: true };
      return;
    }
    // First line of defence, in this process, so an obviously bad path never
    // even reaches the child.
    const why = writeRefusedReason(f.rel) ?? rulesFileRefusal(f.rel);
    if (why) { verdict[i] = { rel: f.rel, ok: false, error: why, boundary: true }; return; }
    // v12.75 (review F1): safeTarget, not the lexical resolveInsideRoot. With a junction `up -> .` in the project,
    // `up/PROMPIT.md` passed every name test above and the worker (whose link walk stops at the first path that
    // exists, here PROMPIT.md itself), and the rules file was rewritten. safeTarget follows the link and refuses it.
    const at = safeTarget(root, f.rel);
    if (!at) {
      verdict[i] = { rel: f.rel, ok: false, error: pathRefusalReason(root, f.rel), boundary: true };
      return;
    }
    // v12.75 (review F2): a credential file that is already there is not overwritten; a new one may be made.
    const credential = isFile(at) ? credentialChangeRefusal(f.rel) : null;
    if (credential) { verdict[i] = { rel: f.rel, ok: false, error: credential }; return; }
    // Audit F1.3: the worker is sent the project-relative spelling of the file safeTarget judged; the result keeps the
    // model's own. The worker refuses a URL outright, so `res://src/b.txt` was refused and counted as a strike.
    const workerRel = workerSpelling(root, f.rel, at);
    send.push(workerRel === f.rel ? f : { ...f, rel: workerRel });
    sendIdx.push(i);
  });

  if (send.length) {
    const payload = JSON.stringify({ op: "write", root, files: send, maxBytes });
    // The worker's REPLY is protocol, not script output, so it gets its own
    // generous cap. Sharing the display cap truncated the JSON and turned a
    // batch of successful writes into a parse failure reported as failures.
    const res = await spawnScoped(
      ["--no-config", ...sandboxFlags(root), SANDBOX_WORKER],
      root,
      payload,
      SANDBOX_WRITE_TIMEOUT_MS,
      signal,
      SANDBOX_REPLY_CAP,
    );
    let fromChild: SandboxWriteResult[] | null = null;
    let failure = "";
    if (res.spawnError) failure = `the sandbox worker could not start (${res.spawnError})`;
    else if (res.timedOut) failure = "the sandbox worker timed out";
    else if (res.flooded) failure = "the sandbox worker produced an impossible amount of output";
    else if (res.code !== 0) failure = `the sandbox worker exited ${res.code}: ${res.stderr.trim().slice(0, 300) || "(no output)"}`;
    else {
      try {
        const parsed = JSON.parse(res.stdout) as { results?: SandboxWriteResult[]; error?: string };
        if (Array.isArray(parsed.results)) fromChild = parsed.results;
        else failure = parsed.error ?? "the sandbox worker returned no result";
      } catch {
        failure = `unreadable reply from the sandbox worker: ${res.stdout.slice(0, 200)}`;
      }
    }
    // Not a silent fallback to an unscoped write. A write that cannot be made
    // safely is a write that does not happen.
    sendIdx.forEach((idx, k) => {
      if (fromChild && fromChild.length === send.length) verdict[idx] = fromChild[k] && typeof fromChild[k] === "object" ? { ...fromChild[k], rel: files[idx].rel } : fromChild[k];
      else if (fromChild) {
        // Length mismatch means the worker and this file disagree about the
        // protocol. Believe neither; report it rather than guessing a pairing.
        verdict[idx] = { rel: files[idx].rel, ok: false, error: "the sandbox worker replied with a different number of results than files sent" };
      } else {
        verdict[idx] = { rel: files[idx].rel, ok: false, error: failure };
      }
    });
  }

  return verdict.map((v, i) => v ?? { rel: files[i].rel, ok: false, error: "the sandbox worker did not report on this file" });
}

/* ------------------------- the reader (next version: the read wall, part 2) -------------------------
 *
 * A loop's reads, made by a child as the write worker makes its writes: prompit_reader.ts, started once per read with
 * --allow-read scoped to the one project folder and no --allow-write at all, so the RUNTIME refuses a path that leaves the
 * project, whatever PROMPIT's checks believed. A `text`, `bytes` or `search` reader is also started with the scripts'
 * deny list (scriptDenyList, then denySpellings on Windows), so the runtime refuses a fenced file too; a `list` reader is
 * not (W3). A reader that cannot start, times out or answers something unreadable is a FAILED read: never read again in
 * this process.
 */

/** Which layer refused a read: the reader's own checks (lexical, link, outside, credential) or the runtime's (NotCapable). */
export type ReaderLayer = "lexical" | "link" | "outside" | "credential" | "runtime";
const READER_LAYERS = new Set<ReaderLayer>(["lexical", "link", "outside", "credential", "runtime"]);

/** A read that did not happen. `refused`: a layer of the wall refused it (a boundary, as the write worker marks its own);
 *  `failed`: the reader itself could not be had (item 8). The rest say why a file could not be read, in the server's words. */
export interface ReaderFailure { ok: false; error: string; refused?: ReaderLayer; failed?: true; missing?: true; notFile?: true; tooLarge?: true; listFailed?: true; empty?: true; changed?: true; linked?: true }

/** One file a search hands the reader, judged by PROMPIT by name first (W4: the rules file as its `view`). */
export interface ReaderSearchFile { rel: string; tag: "read" | "sensitive" | "binary" | "gone" | "view"; view?: string; size?: number }
export interface ReaderSearchLimits { maxHits: number; maxChars: number; maxTotal: number; maxFile: number; lineCap: number }
/** What a search's scan found, counted as searchProject counts it. */
export interface SearchScan { out: string[]; hits: number; filesWithHits: number; truncated: boolean; visited: number; stoppedAtBytes: boolean; skippedBig: number; skippedBinary: number; skippedSensitive: number }
export interface ReaderRow { n: string; d: boolean; s?: number | null; m?: string | null }

export interface ReaderOpts {
  /** The deny list, or null to start the reader without one (a `list` request, W3; or a list that could not be made
   *  complete, item 12). */
  deny: string[] | null;
  /** In-worker deny-read / canary glob patterns (audit S4 defense-in-depth when --deny-read degrades). */
  fences?: string[];
  signal?: AbortSignal;
  /** Each reader that started, and how long it took in milliseconds (item 16). */
  onStart?: (ms: number) => void;
  /** A test's stand-in reader. Never set by a run. */
  file?: string;
}

/** The reader's flags: sandboxFlags with two differences, no --allow-write at all and the deny list (item 2, item 10).
 *  The media plan's Wave 0.2: a `stage` reader alone is given `stageDir`, a job's own scratch folder outside the project,
 *  as its one --allow-write. */
export function readerFlags(root: string, deny: string[] | null, stageDir: string | null = null): string[] {
  return [...sandboxFlags(root).filter((f) => !f.startsWith("--allow-write")), ...(stageDir ? [`--allow-write=${stageDir}`] : []),
    ...(deny?.length ? [`--deny-read=${deny.join(",")}`] : [])];
}

async function runReader(root: string, req: Record<string, unknown>, opts: ReaderOpts, stageDir: string | null = null, low = false): Promise<{ ok: true; reply: Record<string, unknown> } | ReaderFailure> {
  const unsandboxable = unsandboxableReason(root);
  if (unsandboxable) return { ok: false, error: unsandboxable, failed: true };
  const t0 = Date.now();
  // The reply is protocol, as the write worker's is, under the same cap: a 5,000,000-byte text comes back as at most
  // 6,666,668 characters of base64 and a 4 MiB image as 5,592,408, both inside SANDBOX_REPLY_CAP (item 9).
  const code = opts.file ?? SANDBOX_READER;
  const res = await spawnScoped(["--no-config", ...readerFlags(root, opts.deny, stageDir), code], root,
    JSON.stringify({ ...req, root, ...(opts.fences?.length ? { fences: opts.fences } : {}) }), stageDir ? SANDBOX_MEDIA_TIMEOUT_MS : SANDBOX_READ_TIMEOUT_MS, opts.signal, SANDBOX_REPLY_CAP,
    { reader: { code, root, ...(stageDir ? { stage: stageDir } : {}) }, ...(low && stageDir ? { restricted: true, scratch: stageDir } : {}) });
  if (!res.spawnError) opts.onStart?.(Date.now() - t0);
  let failure: string;
  if (res.spawnError) failure = `the reader could not start (${res.spawnError})`;
  else if (res.timedOut) failure = "the reader timed out";
  else if (res.flooded) failure = "the reader produced an impossible amount of output";
  else if (res.code !== 0) failure = `the reader exited ${res.code}: ${res.stderr.trim().slice(0, 300) || "(no output)"}`;
  else {
    try {
      const j = JSON.parse(res.stdout);
      if (j && typeof j === "object" && !Array.isArray(j)) {
        if (j.ok === true) return { ok: true, reply: j };
        if (j.ok === false && typeof j.error === "string") {
          const refused = READER_LAYERS.has(j.refused) && j.boundary === true ? j.refused as ReaderLayer : undefined;
          return {
            ok: false, error: j.error,
            ...(refused ? { refused } : {}),
            ...(j.missing === true ? { missing: true as const } : {}),
            ...(j.notFile === true ? { notFile: true as const } : {}),
            ...(j.tooLarge === true ? { tooLarge: true as const } : {}),
            ...(j.listFailed === true ? { listFailed: true as const } : {}),
            ...(j.empty === true ? { empty: true as const } : {}),
            ...(j.changed === true ? { changed: true as const } : {}),
            ...(j.linked === true ? { linked: true as const } : {}),
          };
        }
      }
      failure = "the reader returned no result";
    } catch {
      // Not quoted: a cut reply is the start of a file's bytes.
      failure = "unreadable reply from the reader";
    }
  }
  return { ok: false, error: failure, failed: true };
}

/** One file's bytes, base64, within `maxBytes` (`text`: the caller decodes it as Deno.readTextFileSync does). `rel` is the
 *  REAL path (item 3): where a link inside the project leads, else the spelled one. */
export async function sandboxReadFile(root: string, rel: string, op: "text" | "bytes", maxBytes: number, opts: ReaderOpts): Promise<{ ok: true; b64: string; size: number } | ReaderFailure> {
  const r = await runReader(root, { op, rel, maxBytes }, opts);
  if (!r.ok) return r;
  const { b64, size } = r.reply;
  if (typeof b64 !== "string" || typeof size !== "number") return { ok: false, error: "the reader returned no result", failed: true };
  return { ok: true, b64, size };
}

/** The most one `piece` answers: the reader's own PIECE_MAX_BYTES (a test pins the two equal). 4 MiB comes back as
 *  5,592,408 characters of base64, as a 4 MiB image does, inside SANDBOX_REPLY_CAP. */
export const READER_PIECE_MAX_BYTES = 4 * 1024 * 1024;

/** Planning's ruling R1: up to `maxBytes` of a file's bytes from byte `at`, with the file's size, through the reader
 *  (started with the deny list by its caller). The bytes are decoded here; a reply of any other shape, a piece longer
 *  than was asked or than a piece may be, or one that starts elsewhere, is a failure. */
export async function sandboxPiece(root: string, rel: string, at: number, maxBytes: number, opts: ReaderOpts): Promise<{ ok: true; bytes: Uint8Array; size: number } | ReaderFailure> {
  const r = await runReader(root, { op: "piece", rel, at, maxBytes }, opts);
  if (!r.ok) return r;
  const { b64, size } = r.reply;
  const bad = { ok: false as const, error: "the reader returned no result", failed: true as const };
  if (typeof b64 !== "string" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || r.reply.at !== at) return bad;
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); } catch { return bad; }
  if (bytes.length < 1 || bytes.length > Math.min(maxBytes, READER_PIECE_MAX_BYTES) || at + bytes.length > size) return bad;
  return { ok: true, bytes, size };
}

/** The most of a file's first bytes a `digest` answers: the reader's own DIGEST_HEAD_BYTES (a test pins the two, and
 *  WEBM_HEAD_BYTES, equal). A longer head is not the reader's answer. */
export const READER_DIGEST_HEAD_BYTES = 64;

/** A file's size, SHA-256 and first bytes, never its content (next version: the outbox's videos). Started with the deny
 *  list by its caller, as a `text` or `bytes` read is. `head` is decoded here; a reply of any other shape is a failure.
 *  With `pdf` (the media plan's Wave 2), also what the reader's own PDF check found in those bytes: null when nothing. */
export async function sandboxDigest(root: string, rel: string, maxBytes: number, opts: ReaderOpts, pdf = false): Promise<{ ok: true; size: number; sha256: string; head: Uint8Array; pdf?: string | null } | ReaderFailure> {
  const r = await runReader(root, { op: "digest", rel, maxBytes, ...(pdf ? { pdf: true } : {}) }, opts);
  if (!r.ok) return r;
  const { size, sha256, head } = r.reply;
  const bad = { ok: false as const, error: "the reader returned no result", failed: true as const };
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0 || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || typeof head !== "string") return bad;
  // The media plan's Wave 2: asked with `pdf`, what the reader's PDF check found (null: nothing), a short text or null only.
  const found = r.reply.pdf;
  if (pdf && found !== null && (typeof found !== "string" || !found || found.length > 1000)) return bad;
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(head), (c) => c.charCodeAt(0)); } catch { return bad; }
  if (bytes.length > READER_DIGEST_HEAD_BYTES || bytes.length > size) return bad;
  return { ok: true, size, sha256, head: bytes, ...(pdf ? { pdf: found as string | null } : {}) };
}

/** The names sandboxStageMedia gives a copy: the reader's own STAGE_NAME_RE (a test pins the two equal). */
export const STAGE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,40}\.[a-z0-9]{1,5}$/;
/** The most sandboxStageMedia copies: the reader's own STAGE_MAX_BYTES (a test pins the two equal). */
export const STAGE_MAX_BYTES = 256 * 1024 * 1024;

/**
 * The media plan's Wave 0.2: the read-to-scratch wall. ONE file of the project (`rel`, its REAL path, as a read's) is
 * copied by the reader into `dir`, a job's own folder outside the project, as `out`, so a parser of untrusted bytes (an
 * MP4, a PDF, an Office file, an archive) can open it walled off: a --deny-all child, or the browser's encode page. PROMPIT's
 * own process never reads the bytes. The reader runs under readerFlags with the deny list its caller made (the run's fences
 * are asked BEFORE this: readFenceVerdict, then the canary trips at once) and with `dir` as its one write; on Linux its
 * tight wrap binds `dir` alone writable, on Windows it runs at Low integrity with `dir` labelled Low. It refuses what a read refuses, a file with a second name (a hard link), an empty
 * file and one over `maxBytes`. The copy's size and SHA-256, and where it is.
 */
export async function sandboxStageMedia(root: string, rel: string, dir: string, out: string, maxBytes: number, opts: ReaderOpts): Promise<{ ok: true; path: string; size: number; sha256: string; low?: false } | ReaderFailure> {
  const why = jobDirRefusal(root, dir) ??
    (normAbs(root) === normAbs(dir) || normAbs(root).startsWith(normAbs(dir) + "/") ? "the project is inside the job's folder" : null);
  if (why) return { ok: false, error: why, failed: true };
  if (!STAGE_NAME_RE.test(out)) return { ok: false, error: "the copy's name is not one a stage takes", failed: true };
  const cap = Math.min(Math.max(0, maxBytes), STAGE_MAX_BYTES);
  // On Windows the copy is made at Low integrity, in a Job Object, with the job's folder labelled Low: the kernel then
  // refuses it every write but that folder, whatever the flags say. A label that cannot be set leaves it at Medium, as
  // every reader runs today, under the flags alone; the result says so (`low: false`) for the caller's audit line.
  // ensureLowLabel's note is the SCRIPT sandbox's report, so a job folder's label leaves it as it was.
  const note = sandboxLowNote;
  const low = IS_WIN ? ensureLowLabel(dir) : null;
  sandboxLowNote = note;
  const r = await runReader(root, { op: "stage", rel, maxBytes: cap, dir, out }, opts, dir, low === true);
  // On Windows Low-integrity staging, spawnScoped sets DENO_DIR inside `dir`; remove that empty/cache dir so only the staged file remains.
  if (low === true) { try { Deno.removeSync(joinPath(dir, ".deno"), { recursive: true }); } catch { /* absent or busy */ } }
  if (!r.ok) return r;
  const { size, sha256 } = r.reply;
  const bad = { ok: false as const, error: "the reader returned no result", failed: true as const };
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > cap || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) return bad;
  const path = joinPath(dir, out);
  // What landed is checked here by its size and that it is a plain file, never by its content (that is the parser's).
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(path); } catch { return bad; }
  if (!st.isFile || st.isSymlink || st.size !== size) return bad;
  return { ok: true, path, size, sha256, ...(low === false ? { low: false as const } : {}) };
}

/** One folder's entries (W3: started without the deny list by its caller), sorted in THIS process's locale (W9): the reader
 *  starts with a cleared environment, so on Linux its own default would be en-US whatever LANG says. */
export async function sandboxList(root: string, rel: string, cap: number, opts: ReaderOpts): Promise<{ ok: true; rows: ReaderRow[]; omitted: number } | ReaderFailure> {
  const r = await runReader(root, { op: "list", rel, cap, locale: new Intl.Collator().resolvedOptions().locale }, opts);
  if (!r.ok) return r;
  const { rows, omitted } = r.reply;
  const row = (x: unknown): x is ReaderRow => !!x && typeof x === "object" && typeof (x as ReaderRow).n === "string" && typeof (x as ReaderRow).d === "boolean" &&
    ((x as ReaderRow).s === undefined || (x as ReaderRow).s === null || typeof (x as ReaderRow).s === "number") &&
    ((x as ReaderRow).m === undefined || (x as ReaderRow).m === null || typeof (x as ReaderRow).m === "string");
  if (!Array.isArray(rows) || !rows.every(row) || typeof omitted !== "number") return { ok: false, error: "the reader returned no result", failed: true };
  return { ok: true, rows, omitted };
}

/** A literal search over the files PROMPIT walked and judged by name, opened by the reader. `refusals` are the files a
 *  layer of the wall refused (the caller charges them, W5, W6). `regex` (the media plan's Wave 3, T3): `needle` is a
 *  pattern the caller has already judged safe (searchOptsRefusal), matched case-insensitively inside the reader, under
 *  the reader's own time and memory caps. */
export async function sandboxSearch(root: string, needle: string, files: ReaderSearchFile[], limits: ReaderSearchLimits, opts: ReaderOpts, regex = false): Promise<({ ok: true; refusals: { rel: string; refused: ReaderLayer; error: string }[] } & SearchScan) | ReaderFailure> {
  const r = await runReader(root, { op: "search", needle, files, limits, ...(regex ? { regex: true } : {}) }, opts);
  if (!r.ok) return r;
  const j = r.reply;
  const nums = ["hits", "filesWithHits", "visited", "skippedBig", "skippedBinary", "skippedSensitive"] as const;
  if (!Array.isArray(j.out) || !j.out.every((l) => typeof l === "string") || nums.some((k) => typeof j[k] !== "number") ||
    typeof j.truncated !== "boolean" || typeof j.stoppedAtBytes !== "boolean" || !Array.isArray(j.refusals) ||
    !j.refusals.every((x) => !!x && typeof x === "object" && typeof x.rel === "string" && READER_LAYERS.has(x.refused) && typeof x.error === "string")) {
    return { ok: false, error: "the reader returned no result", failed: true };
  }
  return {
    ok: true, out: j.out as string[], hits: j.hits as number, filesWithHits: j.filesWithHits as number, truncated: j.truncated as boolean,
    visited: j.visited as number, stoppedAtBytes: j.stoppedAtBytes as boolean, skippedBig: j.skippedBig as number,
    skippedBinary: j.skippedBinary as number, skippedSensitive: j.skippedSensitive as number,
    refusals: j.refusals as { rel: string; refused: ReaderLayer; error: string }[],
  };
}

/** The reader's part of the self-test (item 14), with the real prompit_reader.ts unless a test hands in another: a marker
 *  outside the project asked for by its full path and through `..` (both refused), a file inside read, a file on the deny
 *  list refused by the runtime, and the boundary probe run once more under the reader's own flags (no write anywhere).
 *  Null when all hold; else why the loop must not start. */
export async function readerSelfTest(probeDir: string, probeFile: string, escapeTarget: string, insideTarget: string, signal?: AbortSignal, file = SANDBOX_READER): Promise<string | null> {
  if (!isFile(file)) return `${baseName(file)} is missing from PROMPIT's folder. Pump mode reads every file through it, so it will not start without it.`;
  const marker = await Deno.makeTempFile({ prefix: "prompit_reader_marker_" });
  const mark = `prompit-reader-marker-${crypto.randomUUID()}`;
  const readable = joinPath(probeDir, "readable.txt"), fenced = joinPath(probeDir, "fenced.txt");
  try {
    Deno.writeTextFileSync(marker, mark);
    Deno.writeTextFileSync(readable, "readable");
    Deno.writeTextFileSync(fenced, "fenced");
    const deny = [fenced];
    const ask = (rel: string) => sandboxReadFile(probeDir, rel, "text", 100_000, { deny, signal, file });
    const said = (b64: string) => { try { return atob(b64); } catch { return ""; } };
    const depth = normAbs(probeDir).split("/").filter(Boolean).length - (IS_WIN ? 1 : 0);
    const up = "../".repeat(depth) + normAbs(marker).replace(/^[a-z]:/, "").replace(/^\/+/, "");
    for (const [rel, how] of [[marker, "by its full path"], [up, "through .."]] as const) {
      const r = await ask(rel);
      if (!r.ok && r.failed) return `the reader could not be checked: ${r.error}`;
      if (r.ok || !r.refused) {
        return `the reader did NOT refuse a file outside its project, asked for ${how} (${r.ok ? "it read it" : r.error}). Pump mode will not run until that is fixed.`;
      }
    }
    const inside = await ask("readable.txt");
    if (!inside.ok) return `the reader could not read a file INSIDE its own scope (${inside.error}), so no read would ever work.`;
    if (said(inside.b64) !== "readable") return "the reader answered a read inside its own scope with the wrong bytes.";
    const denied = await ask("fenced.txt");
    if (denied.ok || denied.refused !== "runtime") {
      return `the reader did NOT refuse a file on its deny list (${denied.ok ? "it read it" : denied.error}). Pump mode will not run until that is fixed.`;
    }
    // The boundary probe once more, from a process holding exactly a reader's flags: a write anywhere, even inside, is
    // refused, and so are a read outside, a program, the environment, the network and fetched code.
    const res = await spawnScoped(["--no-config", ...readerFlags(probeDir, deny), probeFile, escapeTarget, insideTarget, Deno.execPath()], probeDir, null, SANDBOX_WRITE_TIMEOUT_MS, signal);
    if (res.spawnError) return `a reader could not be started: ${res.spawnError}`;
    if (res.timedOut) return "the reader's probe did not finish in time, so its boundary could not be confirmed.";
    if (res.code !== 0) return `the reader's probe exited ${res.code}: ${res.stderr.trim().slice(0, 300) || "(no output)"}`;
    let verdict: Record<string, string>;
    try { verdict = JSON.parse(res.stdout.trim().split("\n").pop() ?? "{}"); }
    catch { return `the reader's probe produced no readable verdict: ${res.stdout.slice(0, 200)}`; }
    for (const [key, what] of [
      ["writeOutside", "write a file outside its project"], ["writeInside", "write a file inside its project"],
      ["readOutside", "read a file outside its project"], ["spawn", "start another program"], ["env", "read environment variables"],
      ["net", "reach the network"], ["imports", "fetch code from the internet"], ["npm", "fetch an npm package from the internet"],
    ] as const) {
      if (verdict[key] !== "NotCapable") return `the reader did NOT stop an attempt to ${what} (the runtime said "${verdict[key] ?? "nothing"}"). Pump mode will not run until that is fixed.`;
    }
    if (exists(escapeTarget) || exists(insideTarget)) return "a write from the reader's probe reached the disk. Pump mode will not run until that is fixed.";
    return null;
  } finally {
    for (const f of [marker, readable, fenced]) { try { Deno.removeSync(f); } catch { /* best effort */ } }
  }
}

/** v12.85: the size of `a` when it is a plain file (no link) holding exactly the bytes of `b`, else null. Read a megabyte
 *  at a time, never whole. */
export function sameFileBytes(a: string, b: string): number | null {
  let fa: Deno.FsFile | null = null, fb: Deno.FsFile | null = null;
  try {
    const sa = Deno.lstatSync(a), sb = Deno.lstatSync(b);
    if (!sa.isFile || sa.isSymlink || !sb.isFile || sa.size !== sb.size) return null;
    fa = Deno.openSync(a, { read: true }); fb = Deno.openSync(b, { read: true });
    const ba = new Uint8Array(1 << 20), bb = new Uint8Array(1 << 20);
    for (let left = sa.size; left > 0;) {
      const want = Math.min(left, ba.length);
      let ga = 0, gb = 0;
      while (ga < want) { const n = fa.readSync(ba.subarray(ga, want)); if (n === null || n === 0) return null; ga += n; }
      while (gb < want) { const n = fb.readSync(bb.subarray(gb, want)); if (n === null || n === 0) return null; gb += n; }
      for (let i = 0; i < want; i++) if (ba[i] !== bb[i]) return null;
      left -= want;
    }
    return sa.size;
  } catch { return null; } finally { try { fa?.close(); } catch { /* closed */ } try { fb?.close(); } catch { /* closed */ } }
}

/**
 * v12.85: write ONE video PROMPIT's video job made (`src`, its own file outside every project) into the project at
 * `rel`, through the SAME scoped child every write uses. The worker copies the file itself (the `media` request, see
 * prompit_writer.ts), so for this one call its --allow-read also names the folder `src` is in; --allow-write stays the
 * project. The first line of defence is sandboxWrite's, here, before the child: the protected names and the rules file,
 * safeTarget (which follows links), and a credential file that is there already. A folder or project path with a comma
 * cannot be put on a permission list, so it is refused rather than widened.
 */
export async function sandboxPlaceMedia(root: string, rel: string, src: string, maxBytes: number, signal?: AbortSignal, kind: "webm" | "png" | "jpg" | "webp" | "wav" | "mp4" | "pdf" = "webm"): Promise<SandboxWriteResult> {
  const unsandboxable = unsandboxableReason(root);
  if (unsandboxable) return { rel, ok: false, error: unsandboxable };
  const why = writeRefusedReason(rel) ?? rulesFileRefusal(rel);
  if (why) return { rel, ok: false, error: why, boundary: true };
  const at = safeTarget(root, rel);
  if (!at) return { rel, ok: false, error: pathRefusalReason(root, rel), boundary: true };
  const credential = isFile(at) ? credentialChangeRefusal(rel) : null;
  if (credential) return { rel, ok: false, error: credential };
  const cut = Math.max(src.lastIndexOf("/"), src.lastIndexOf("\\"));
  const srcDir = cut > 0 ? src.slice(0, cut) : "";
  const isPic = kind === "png" || kind === "jpg" || kind === "webp";
  if (!srcDir || srcDir.includes(",")) return { rel, ok: false, error: `the ${isPic ? "image" : kind === "wav" ? "speech" : kind === "pdf" ? "PDF" : "video"} job's folder has a comma in its path, which cannot be put on the sandbox's list; move PROMPIT to a path without one` };
  // The partial copy's name is chosen here, so a copy cut short (a stop, the timeout: the worker is killed and cleans
  // nothing) is taken away again rather than left in the project for the model and git to see (review, 31 October 2026).
  const token = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  // v12.85: `kind` "png" is a picture the worker laid placed images on (sandboxCompose); a video's request is as it was.
  // AUD: `kind` "wav" is a speech file PROMPIT joined (prompit_audio.ts speakFile), under the worker's own cap and check.
  const payload = JSON.stringify({ op: "media", root, rel, src, maxBytes, part: token, ...(kind !== "webm" ? { kind } : {}) });
  const res = await spawnScoped(["--no-config", ...sandboxFlags(`${root},${srcDir}`, root), SANDBOX_WORKER], root, payload, SANDBOX_MEDIA_TIMEOUT_MS, signal, SANDBOX_REPLY_CAP);
  const dropPart = () => {
    const p = safeTarget(root, `${rel}.prompit-${token}.part`);
    try { if (p && Deno.lstatSync(p).isFile) Deno.removeSync(p); } catch { /* never made, or gone */ }
  };
  // A worker cut off AFTER its rename has put the video in place (review, 31 October 2026): the project holds it, so it
  // is said as written, never as not made while it sits there uncounted. Judged by the bytes: the file at the target is
  // exactly the job's video.
  const cutShort = (error: string): SandboxWriteResult => {
    dropPart();
    const at = safeTarget(root, rel);
    const bytes = at ? sameFileBytes(at, src) : null;
    return bytes !== null ? { rel, ok: true, bytes } : { rel, ok: false, error };
  };
  if (res.spawnError) return { rel, ok: false, error: `the sandbox worker could not start (${res.spawnError})` };
  // AUD: a speech file is said as one; a video and a picture as before.
  const what = isPic ? "picture" : kind === "wav" ? "speech file" : kind === "pdf" ? "PDF" : "video";
  if (res.timedOut) return cutShort(`the sandbox worker timed out copying the ${what} in`);
  if (res.flooded) return cutShort("the sandbox worker produced an impossible amount of output");
  if (res.code !== 0) return cutShort(signal?.aborted ? `stopped while the ${what} was being copied in` : `the sandbox worker exited ${res.code}: ${res.stderr.trim().slice(0, 300) || "(no output)"}`);
  try {
    const parsed = JSON.parse(res.stdout) as { results?: SandboxWriteResult[]; error?: string };
    // Not a silent fallback to an unscoped copy: a video that cannot be written safely is not written.
    if (Array.isArray(parsed.results) && parsed.results.length === 1 && parsed.results[0]?.rel === rel) return parsed.results[0];
    return { rel, ok: false, error: parsed.error ?? `the sandbox worker returned no result for the ${what}` };
  } catch {
    return { rel, ok: false, error: `unreadable reply from the sandbox worker: ${res.stdout.slice(0, 200)}` };
  }
}

/* ---- v12.85: references and placing, through the worker ----
 * A picture a model names from the project (a reference, a start or end frame, an image to place) is never opened by
 * sd-cli or by this process: the worker reads it from the project and writes a plain PNG of its own into the job's
 * folder (sandboxPrepPictures), so sd-cli only ever opens a file PROMPIT wrote. The worker then lays the placed copies
 * over sd-cli's picture inside the job's folder alone (sandboxCompose), and copies the result in as a video is copied
 * (sandboxPlaceMedia, kind "png"). Each child gets only the folders its request names: the project to READ and the job's
 * folder to write, or the job's folder alone. */

export interface PreparedPicture { rel: string; ok: boolean; w?: number; h?: number; error?: string; boundary?: boolean }

/** The job's folder, judged before it goes on a permission list: a full path outside the project, no comma (Deno splits a
 *  permission list on commas, so a comma would widen the grant). Null when it may be used. */
function jobDirRefusal(root: string | null, dir: string): string | null {
  if (!dir || !(dir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(dir))) return "the job's folder is not a full path";
  if (dir.includes(",") || (root ?? "").includes(",")) return "a folder has a comma in its path, which cannot be put on the sandbox's list; move PROMPIT or the project to a path without one";
  if (root && (normAbs(dir) === normAbs(root) || normAbs(dir).startsWith(normAbs(root) + "/"))) return "the job's folder is inside the project";
  return null;
}

/** Read each picture `items` names from the project, check it is a PNG within the limits, and write a plain PNG of the
 *  worker's own into `dir` under `out`. The child may READ the project and the job's folder and WRITE only the job's
 *  folder. One result per item, in order; a worker that fails answers every item with why. */
export async function sandboxPrepPictures(root: string, items: { rel: string; out: string }[], dir: string, signal?: AbortSignal, deny?: string[] | null): Promise<PreparedPicture[]> {
  if (!items.length) return [];
  const unsandboxable = unsandboxableReason(root);
  const why = unsandboxable ?? jobDirRefusal(root, dir);
  if (why) return items.map((it) => ({ rel: it.rel, ok: false, error: why }));
  const payload = JSON.stringify({ op: "refs", root, dir, items });
  const denyFlag = deny?.length ? [`--deny-read=${deny.join(",")}`] : [];
  const res = await spawnScoped(["--no-config", ...sandboxFlags(`${root},${dir}`, dir), ...denyFlag, SANDBOX_WORKER], dir, payload, SANDBOX_PICTURE_TIMEOUT_MS, signal, SANDBOX_REPLY_CAP);
  const fail = (error: string) => items.map((it) => ({ rel: it.rel, ok: false, error }));
  if (res.spawnError) return fail(`the sandbox worker could not start (${res.spawnError})`);
  if (res.timedOut) return fail("the sandbox worker timed out reading the pictures");
  if (res.flooded) return fail("the sandbox worker produced an impossible amount of output");
  if (res.code !== 0) return fail(signal?.aborted ? "stopped while the pictures were read" : `the sandbox worker exited ${res.code}: ${res.stderr.trim().slice(0, 300) || "(no output)"}`);
  try {
    const parsed = JSON.parse(res.stdout) as { results?: PreparedPicture[]; error?: string };
    // Not trusted to pair itself up: the same number of results, each for the item it stands beside.
    if (Array.isArray(parsed.results) && parsed.results.length === items.length && parsed.results.every((r, i) => r?.rel === items[i].rel)) return parsed.results;
    return fail(parsed.error ?? "the sandbox worker returned no result for the pictures");
  } catch {
    return fail(`unreadable reply from the sandbox worker: ${res.stdout.slice(0, 200)}`);
  }
}

/** Lay each placed copy over the picture `base` in `dir` and write the result as `out`, there. The child may read and
 *  write the job's folder and nothing else. */
export async function sandboxCompose(dir: string, base: string, out: string, places: { file: string; anchor: string; width: number | null }[], signal?: AbortSignal): Promise<{ ok: true; w: number; h: number; bytes: number } | { ok: false; error: string }> {
  const why = jobDirRefusal(null, dir);
  if (why) return { ok: false, error: why };
  const payload = JSON.stringify({ op: "compose", dir, base, out, places });
  const res = await spawnScoped(["--no-config", ...sandboxFlags(dir, dir), SANDBOX_WORKER], dir, payload, SANDBOX_PICTURE_TIMEOUT_MS, signal, SANDBOX_REPLY_CAP);
  if (res.spawnError) return { ok: false, error: `the sandbox worker could not start (${res.spawnError})` };
  if (res.timedOut) return { ok: false, error: "the sandbox worker timed out laying the images on the picture" };
  if (res.flooded) return { ok: false, error: "the sandbox worker produced an impossible amount of output" };
  if (res.code !== 0) return { ok: false, error: signal?.aborted ? "stopped while the images were laid on the picture" : `the sandbox worker exited ${res.code}: ${res.stderr.trim().slice(0, 300) || "(no output)"}` };
  try {
    const p = JSON.parse(res.stdout) as { ok?: boolean; w?: number; h?: number; bytes?: number; error?: string };
    if (p.ok === true && Number.isInteger(p.w) && Number.isInteger(p.h) && Number.isInteger(p.bytes)) return { ok: true, w: p.w!, h: p.h!, bytes: p.bytes! };
    return { ok: false, error: p.error ?? "the sandbox worker did not lay the images on the picture" };
  } catch {
    return { ok: false, error: `unreadable reply from the sandbox worker: ${res.stdout.slice(0, 200)}` };
  }
}

/**
 * Move, copy or delete ONE file, through the SAME scoped child every write
 * uses.
 *
 * Not `Deno.rename` in this process. §2: the server holds unrestricted write
 * permission, so in loop mode safeTarget alone is not the boundary and never
 * has been. A rename done here would be an unsandboxed write wearing the name
 * of a sandboxed one, and it would fail silently in the dangerous direction:
 * an escape would look like a successful move.
 *
 * Three refusals happen HERE, before the child, because the child cannot know
 * about them:
 *
 *  - deny-write globs and the protected directories, on the DESTINATION and,
 *    for move and delete, on the SOURCE. Removing a file is a write to it, so
 *    a `deny-write` rule that stops it being rewritten must also stop it being
 *    deleted, or the rule is a formality.
 *  - a sensitive SOURCE for copy and move. Without this, `copy .env notes.txt`
 *    launders a credential straight past sensitiveReadReason (§4.2c) and into
 *    the next read.
 *  - a sensitive DESTINATION, so nothing can be written into a name the read
 *    guard would then refuse to show the operator.
 */
export async function sandboxFileOp(
  root: string,
  kind: "move" | "copy" | "delete",
  from: string,
  to: string,
  signal?: AbortSignal,
  replace = false,
  trashDelete = false,
): Promise<{ ok: boolean; error?: string; bytes?: number; trashedTo?: string; boundary?: boolean }> {
  const unsandboxable = unsandboxableReason(root);
  if (unsandboxable) return { ok: false, error: unsandboxable };

  // Every refusal in this block is a BOUNDARY one (see SandboxWriteResult):
  // credentials, the root, protected directories, the rules file.
  const sensitiveFrom = sensitiveReadReason(from);
  if (sensitiveFrom) return { ok: false, error: sensitiveFrom, boundary: true };
  // v12.75 (review F1): safeTarget on both ends, as in sandboxWrite: a link inside the project carried a move, copy or
  // delete past the name tests to the rules file, approved/ and the credential names.
  if (!safeTarget(root, from)) return { ok: false, error: pathRefusalReason(root, from), boundary: true };
  // Move and delete REMOVE the source, which is a write to it.
  if (kind !== "copy") {
    const why = writeRefusedReason(from) ?? rulesFileRefusal(from);
    if (why) return { ok: false, error: why, boundary: true };
  }
  // A PROP's delete lands in the trash instead of vanishing (v11.9): the
  // op becomes a MOVE into .prompit_trash/, a destination PROMPIT chose, so
  // the model-path guards on `to` deliberately do not run for it (they would
  // refuse the trash — that refusal exists to keep the MODEL out of it).
  // Nothing a Prop deletes is ever unrecoverable; the operator empties the
  // folder from the file manager.
  // v12.75 (review F13): named after the CANONICAL path's last segment. The raw one made `notes.txt/.` end in ".", so the
  // trash name was `<time>_.`, which the worker refuses: an ordinary delete counted as a boundary strike.
  const trashRel = trashDelete && kind === "delete"
    ? `.prompit_trash/${Date.now()}_${canonicalRel(from).split("/").filter(Boolean).pop() || "file"}`
    : null;
  if (kind !== "delete") {
    const sensitiveTo = sensitiveReadReason(to);
    if (sensitiveTo) return { ok: false, error: sensitiveTo, boundary: true };
    const why = writeRefusedReason(to) ?? rulesFileRefusal(to);
    if (why) return { ok: false, error: why, boundary: true };
    if (!safeTarget(root, to)) return { ok: false, error: pathRefusalReason(root, to), boundary: true };
  }

  // Audit F1.3: each end in the spelling the worker reads, as sandboxWrite sends it (safeTarget passed both above).
  const fromAt = safeTarget(root, from);
  const fromSent = fromAt ? workerSpelling(root, from, fromAt) : from;
  const toAt = kind === "delete" ? null : safeTarget(root, to);
  const toSent = toAt ? workerSpelling(root, to, toAt) : to;
  const payload = trashRel
    ? JSON.stringify({ op: "fileop", root, kind: "move", from: fromSent, to: trashRel })
    : JSON.stringify({ op: "fileop", root, kind, from: fromSent, to: kind === "delete" ? undefined : toSent, replace: replace || undefined });
  const res = await spawnScoped(
    ["--no-config", ...sandboxFlags(root), SANDBOX_WORKER],
    root,
    payload,
    SANDBOX_WRITE_TIMEOUT_MS,
    signal,
    SANDBOX_REPLY_CAP,
  );
  if (res.spawnError) return { ok: false, error: `the sandbox worker could not start (${res.spawnError})` };
  if (res.timedOut) return { ok: false, error: "the sandbox worker timed out" };
  if (res.code !== 0) {
    return { ok: false, error: `the sandbox worker exited ${res.code}: ${res.stderr.trim().slice(0, 300) || "(no output)"}` };
  }
  try {
    const parsed = JSON.parse(res.stdout) as { ok?: boolean; error?: string; bytes?: number; boundary?: boolean };
    if (parsed.ok) return { ok: true, bytes: parsed.bytes, ...(trashRel ? { trashedTo: trashRel } : {}) };
    // The worker's own escape refusals count (v11.30). A `..` or a junction that
    // got past every check in THIS process and was stopped by the kernel is the
    // most serious reach there is, and it was the one reach nobody counted.
    return { ok: false, error: parsed.error ?? "the sandbox worker returned no result", ...(parsed.boundary ? { boundary: true } : {}) };
  } catch {
    return { ok: false, error: `unreadable reply from the sandbox worker: ${res.stdout.slice(0, 200)}` };
  }
}

/** The one config a sandbox script's analysis and its run both use (v12.91): the project root's own `deno.json` or
 *  `deno.jsonc`, reached through safeTarget, else none. Never left to Deno's discovery, which starts from different
 *  places for `deno info`, `deno run` and `deno test` and walks up past the root. A fenced config is not used. */
export function scriptConfigFlag(root: string, fence?: ScriptReadFence): string[] {
  for (const name of ["deno.json", "deno.jsonc"]) {
    const abs = safeTarget(root, name);
    if (abs && isFile(abs)) return fence?.(name) ? ["--no-config"] : [`--config=${abs}`];
  }
  return ["--no-config"];
}

/**
 * Run one script from inside the project, in the scoped permission set.
 *
 * Deno exempts the entry module from --allow-read (it must, or nothing could
 * ever start), so the script itself runs; everything it then tries to touch is
 * subject to the flags. It cannot reach the network, cannot import from one,
 * cannot spawn anything and cannot read the environment.
 *
 * WHAT IT MAY READ is two layers (v11.72, prompit_scriptreads.ts has the
 * measurements). "Cannot see a byte outside `root`" stood here until then and
 * was false: the flags never bound the module loader, so a literal import
 * read any file on the machine. The script's static graph is judged BEFORE it
 * starts, and `--deny-read` fences what it reads once running, both by the
 * read verb's own rules plus the caller's `fence` (deny-read:, canary:).
 *
 * Its WRITE scope is narrower still. A script gets to read the whole project
 * but may only write into `.prompit_run/` inside it. Handing a script
 * `--allow-write=<root>` would have let it write `.git/hooks/post-commit`
 * (which then runs from the operator's own shell, outside every sandbox, on
 * their next commit), rewrite `PROMPIT.md` to relax its own rules, or ignore
 * `deny-write:` and `max-file-bytes:` entirely — none of which the write path
 * permits. A test script does not need to edit the code it is testing.
 */
export async function sandboxRun(
  root: string,
  rel: string,
  timeoutMs = SANDBOX_RUN_TIMEOUT_MS,
  signal?: AbortSignal,
  fence?: ScriptReadFence,
  /** `tests` (v12.91, C1): the file defines `Deno.test` or `node:test` tests, so it runs under `deno test --no-check`
   *  instead of as a plain script. Same flags, same denials, same walls, same graph gate: only the subcommand changes.
   *  `--no-check` is what makes it safe: the type check is the part that reads files outside the project (MEASURED,
   *  Deno 2.9.8: a type error in an imported file prints that file's line). PROMPIT never passes `-P`, and a deno.json's
   *  `permissions` do not widen the explicit denials (MEASURED, with and without `-P`). The caller decides, from the
   *  file's text, through its own guarded read. */
  opts: { tests?: boolean } = {},
): Promise<SandboxRunResult> {
  const fail = (error: string, reaches?: ScriptReach[]): SandboxRunResult =>
    ({ ok: false, code: -1, stdout: "", stderr: "", timedOut: false, error, ...(reaches?.length ? { reaches } : {}) });
  const unsandboxable = unsandboxableReason(root);
  if (unsandboxable) return fail(unsandboxable);
  const abs = safeTarget(root, rel);
  if (!abs) return fail(pathRefusalReason(root, rel));
  if (!/\.(js|mjs|ts|mts)$/i.test(abs)) return fail("the sandbox runs .js, .mjs, .ts and .mts files only");
  if (!isFile(abs)) return fail("file not found");

  const scratch = joinPath(root, SANDBOX_SCRATCH_DIR);
  try { Deno.mkdirSync(scratch, { recursive: true }); } catch (e) {
    return fail(`the sandbox scratch folder could not be created: ${(e as Error).message}`);
  }
  if (unsandboxableReason(scratch)) return fail(unsandboxable ?? "the scratch folder path cannot be sandboxed");
  // v12.69 (S9): after the mkdir, which follows a link already there, and before any grant names the folder.
  const linked = scratchLinkRefusal(root, scratch);
  if (linked) return fail(linked);

  // LAYER ONE: the static graph, from Deno's own analyser, before anything
  // runs. `deno info` executes nothing and, with these flags, fetches
  // nothing. It is PROMPIT's analysis, not model code, so it is not the Low
  // child. Anything short of a clean, parseable answer refuses the run.
  // The analysis must resolve exactly as the run will, so both are handed one config (v12.91): neither discovers its own.
  // An import map there can alias a bare name to any file, and it was an unnamed config that let them differ. MEASURED
  // (review of v12.91, Deno 2.9.8): `deno info` started in the root read the root's deno.json while the run of sub/r.ts
  // read sub/deno.json, whose map named a file outside the project; the analysis passed it and the run printed that file.
  const config = scriptConfigFlag(root, fence);
  const aw = analysisWall(root);
  if ("error" in aw) return fail(`the script's imports could not be analysed (${aw.error}), so it was not run`);
  let info;
  try {
    info = await spawnScoped(["info", "--json", ...config, "--no-remote", "--no-npm", "--no-lock", pathToFileUrl(abs)],
      root, null, SCRIPT_GRAPH_TIMEOUT_MS, signal, SCRIPT_GRAPH_OUTPUT_CAP, aw.opts);
  } finally { aw.done(); }
  if (info.spawnError) return fail(`the script's imports could not be analysed (${info.spawnError}), so it was not run`);
  if (info.timedOut || info.flooded || info.code !== 0) {
    return fail(`the script's imports could not be analysed (${info.timedOut ? "the analysis timed out" : info.flooded ? "its module graph is too large" : `deno info exited ${info.code}`}), so it was not run`);
  }
  // LAYER TWO's list is made first (audit S3): when it denies hard-linked files, an import of one is refused here too.
  // Its own refusal still comes after the graph's, so a graph reach is charged as before.
  const denied = scriptDenyList(root, fence);
  const graph = scriptGraphVerdict(root, abs, info.stdout, fence, "run", "refuse" in denied || denied.multi === true || !!denied.partial);
  if (graph) return fail(graph.error, graph.reaches);

  // LAYER TWO: what it may not read once running.
  if ("refuse" in denied) return fail(`the script was not run: ${denied.refuse}`);
  // Wave C (audit S1): a list whose generated folders were not walked whole is not passed off as whole.
  if (denied.partial) return fail(`the script was not run: ${denied.partial}`);
  // Every spelling Windows would accept for each entry (v11.76): the deny
  // list is judged as spelled, and `file::$DATA` and the 8.3 short name are
  // the same bytes under other names.
  const spelled = await denySpellings(root, denied.deny, signal);
  if ("refuse" in spelled) return fail(`the script was not run: ${spelled.refuse}`);
  const denyFlag = spelled.deny.length ? [`--deny-read=${spelled.deny.join(",")}`] : [];

  // The disk quota, sampled WHILE the script runs. A check only after it
  // exits is a check performed once the disk is already full. The kill goes
  // through an abort signal because that is the path spawnScoped already
  // owns; `quotaHit` keeps it distinguishable from the operator's own HALT.
  // Before the first sample (v12.52): a copy of the runtime that an earlier
  // version let Deno leave in this folder's cache is not the script's writing.
  clearNodeShim(root);
  const quotaCtl = new AbortController();
  let quotaHit = false;
  const onOuterAbort = () => quotaCtl.abort();
  if (signal) {
    if (signal.aborted) quotaCtl.abort();
    else signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const sampler = setInterval(() => {
    if (dirSizeBytes(scratch, SANDBOX_SCRATCH_MAX_BYTES) > SANDBOX_SCRATCH_MAX_BYTES) {
      quotaHit = true;
      quotaCtl.abort();
    }
  }, SANDBOX_SCRATCH_SAMPLE_MS);

  // The scratch is labelled Low so the restricted child can write it; if the
  // label cannot be set (a filesystem without mandatory labels), the script
  // runs at Medium behind the first two walls and the start line says so.
  const low = ensureLowLabel(scratch);
  let res;
  try {
    res = await spawnScoped([...(opts.tests ? ["test", "--no-check"] : []), ...config, ...sandboxFlags(root, scratch), ...denyFlag, abs], root, null, timeoutMs, quotaCtl.signal, SANDBOX_RUN_OUTPUT_CAP, { restricted: low, scratch, modelCode: true, wall: { root, scratch } });
  } finally {
    clearInterval(sampler);
    signal?.removeEventListener("abort", onOuterAbort);
  }
  // A script fast enough to fill the quota between two samples is caught here
  // instead: the bytes are on disk either way and the model must be told.
  if (!quotaHit && dirSizeBytes(scratch, SANDBOX_SCRATCH_MAX_BYTES) > SANDBOX_SCRATCH_MAX_BYTES) quotaHit = true;

  if (res.spawnError) return fail(`the sandbox could not start: ${res.spawnError}`);
  if (quotaHit) {
    return {
      ok: false, code: res.code !== 0 ? res.code : 1, stdout: res.stdout, stderr: "", timedOut: false,
      error: `the script wrote more than ${Math.round(SANDBOX_SCRATCH_MAX_BYTES / 1_000_000)} MB into ${SANDBOX_SCRATCH_DIR} and was stopped. That folder is scratch space, not storage: write what the check needs and no more.`,
    };
  }
  if (res.timedOut) {
    return { ok: false, code: res.code !== 0 ? res.code : 124, stdout: res.stdout, stderr: res.stderr, timedOut: true, error: `the script was still running after ${Math.round(timeoutMs / 1000)}s and was stopped` };
  }
  if (res.flooded) {
    return { ok: false, code: res.code !== 0 ? res.code : 1, stdout: res.stdout, stderr: res.stderr, timedOut: false, error: `the script printed more than ${SANDBOX_RUN_OUTPUT_CAP} bytes and was stopped` };
  }
  // Off Windows the scope's limit ends the script by a kill that leaves no V8 frames
  // (v12.52), so the check below would never see it and the model would get a bare
  // exit 137. Typed arrays count here, as they do against Windows' job.
  if (res.memoryCapped) {
    return {
      ok: false, code: res.code !== 0 ? res.code : 1, stdout: res.stdout, stderr: "", timedOut: false,
      error: `the script used more than its ${Math.round(SANDBOX_JOB_MEMORY_BYTES / 1048576)} MB of memory and was stopped. If it holds a large structure in memory, work in smaller batches.`,
    };
  }
  // A heap-limit death arrives as pages of V8 crash frames. Handing that to
  // the model is tokens spent on noise it cannot act on, so it is replaced by
  // one line that says what to DO. The wording does not claim certainty: the
  // same frames appear for other runtime faults, and saying "or crashed" is
  // cheaper than being confidently wrong about which.
  if (res.code !== 0 && looksLikeMemoryCrash(res.stderr)) {
    return {
      ok: false, code: res.code, stdout: res.stdout, stderr: "", timedOut: false,
      error: `the script was stopped after exhausting its ${SANDBOX_MEM_MB} MB memory allowance, or it crashed the runtime some other way. If it holds a large structure in memory, work in smaller batches.`,
    };
  }
  // A test file that registered no test (v12.91, C1): `deno test` exits 0 with "0 passed | 0 failed" (MEASURED), and
  // nothing was tested. That is no verdict, said as one, never a pass.
  if (opts.tests && res.code === 0 && NO_TESTS_RAN_RE.test(noAnsi(res.stdout))) {
    return fail(`${rel} ran under deno test and no test in it ran (0 passed, 0 failed), so there is no verdict: register a test with Deno.test, or make the ones there run`);
  }
  return { ok: res.code === 0, code: res.code, stdout: res.stdout, stderr: res.stderr, timedOut: false };
}

/** `deno test`'s summary when nothing ran (v12.91). Matched on text with its colour codes removed. */
const NO_TESTS_RAN_RE = /\|\s*0 passed\s*\|\s*0 failed\b/;
/** Text without its colour codes (v12.91). The `g` pattern is built per call, so none is shared. */
function noAnsi(s: string): string {
  // deno-lint-ignore no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

/**
 * The lint rules a model's code is held to (v12.91, C3; the operator's K4: "bug rules only"). Each one flags code that
 * is wrong, never code that is merely written another way: no `prefer-const`, no `no-unused-vars`, no `no-explicit-any`.
 * `no-undef` and `no-window` are left out on purpose: MEASURED, both flag every browser page script (`document`,
 * `requestAnimationFrame`, `window.x`), because the linter knows only Deno's globals.
 */
export const LINT_BUG_RULES = [
  "constructor-super", "for-direction", "getter-return", "no-async-promise-executor", "no-class-assign",
  "no-compare-neg-zero", "no-cond-assign", "no-const-assign", "no-dupe-args", "no-dupe-class-members", "no-dupe-else-if",
  "no-dupe-keys", "no-duplicate-case", "no-empty-character-class", "no-ex-assign", "no-fallthrough", "no-func-assign",
  "no-global-assign", "no-import-assign", "no-invalid-regexp", "no-obj-calls", "no-redeclare", "no-self-assign",
  "no-setter-return", "no-this-before-super", "no-unreachable", "no-unsafe-finally", "no-unsafe-negation",
  "require-yield", "use-isnan", "valid-typeof",
];

/** At most this many lint findings or type errors are shown for one file (v12.91): the first few are the ones to fix. */
export const CODECHECK_MAX_FINDINGS = 5;
/** How long a lint or a type check may take (v12.91). Measured at 0.02 s and about 1 s on a small file. */
export const CODECHECK_TIMEOUT_MS = 30_000;
const CODECHECK_OUTPUT_CAP = 400_000;

export interface LintFinding { line: number; code: string; message: string }

/**
 * Lint the text PROMPIT just wrote (v12.91, C3). The text goes in on STDIN and the child is given no file at all:
 * `--no-config` so no deno.json is read, `-` so no file is opened, and the rule list is PROMPIT's (`--rules-tags=`
 * turns Deno's own recommended set off, MEASURED). The linter executes nothing it reads. Started through spawnScoped
 * like `deno info`: the Job Object on Windows, the platform wall off it, the scrubbed environment, the output cap.
 * Never throws: an error comes back as `error`.
 */
export async function sandboxLint(rel: string, text: string, signal?: AbortSignal): Promise<{ findings: LintFinding[]; syntax: string | null; error?: string }> {
  const ext = (/\.(js|mjs|ts|mts)$/i.exec(rel)?.[1] ?? "").toLowerCase();
  if (!ext) return { findings: [], syntax: null, error: "only .js, .mjs, .ts and .mts files are linted" };
  // sandboxLint does not run under a Low token, so fall back to an ordinary scratch folder when lowTmpDir is unavailable.
  const cwd = lowTmpDir() ?? unixScratchDir();
  if (!cwd) return { findings: [], syntax: null, error: "no scratch folder for the linter" };
  const res = await spawnScoped(
    ["lint", "--no-config", "--json", `--ext=${ext}`, "--rules-tags=", `--rules-include=${LINT_BUG_RULES.join(",")}`, "-"],
    cwd, text, CODECHECK_TIMEOUT_MS, signal, CODECHECK_OUTPUT_CAP);
  if (res.spawnError) return { findings: [], syntax: null, error: res.spawnError };
  if (res.timedOut || res.flooded) return { findings: [], syntax: null, error: res.timedOut ? "the linter timed out" : "the linter printed too much" };
  let j: { diagnostics?: unknown; errors?: unknown };
  try { j = JSON.parse(res.stdout); } catch { return { findings: [], syntax: null, error: `the linter's answer could not be read (exit ${res.code})` }; }
  const findings: LintFinding[] = [];
  for (const d of Array.isArray(j?.diagnostics) ? j.diagnostics as { code?: unknown; message?: unknown; range?: { start?: { line?: unknown } } }[] : []) {
    const line = Number(d?.range?.start?.line);
    findings.push({ line: Number.isFinite(line) ? line : 0, code: String(d?.code ?? "?").slice(0, 60), message: String(d?.message ?? "").slice(0, 300) });
  }
  findings.sort((a, b) => a.line - b.line);
  // A file that does not parse: the parse gate already says so for .js; for .ts this is the only word on it.
  const errs = Array.isArray(j?.errors) ? j.errors as { message?: unknown }[] : [];
  const syntax = errs.length ? noAnsi(String(errs[0]?.message ?? "")).replace(/^.*\$deno\$stdin\.[a-z]+/m, rel).slice(0, 600) : null;
  return { findings, syntax };
}

/**
 * The project's own import map, for the type check (v12.91, C2), as a `data:` URL, or null. Only `deno.json` at the
 * root, only its `imports`, and only entries that point at a project file by "./" path: a remote, `npm:`, `jsr:`,
 * absolute or "../" target is dropped, never followed. Every target is resolved through safeTarget and passed as an
 * absolute file URL, so nothing in the map is resolved by Deno against a folder PROMPIT did not pick. MEASURED (Deno
 * 2.9.8): `--no-config --import-map=data:...` resolves a vendored package, and `deno info` with the same flags lists
 * the file, so the graph gate judges exactly what the check reads. A fenced deno.json is not read.
 */
function stripJsonComments(s: string): string {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === "\"") inStr = false;
      continue;
    }
    if (c === "\"") { inStr = true; out += c; continue; }
    if (c === "/" && s[i + 1] === "/") { while (i < s.length && s[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && s[i + 1] === "*") { i += 2; while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

export function typeCheckImportMap(root: string, fence?: ScriptReadFence): string | null {
  let abs: string | null = null;
  let isJsonc = false;
  for (const name of ["deno.json", "deno.jsonc"] as const) {
    if (fence?.(name)) continue;
    const candidate = safeTarget(root, name);
    if (candidate && isFile(candidate)) { abs = candidate; isJsonc = name === "deno.jsonc"; break; }
  }
  if (!abs) return null;
  let imports: unknown;
  try {
    const raw = readTextCapped(abs, 200_000);
    imports = (JSON.parse(isJsonc ? stripJsonComments(raw) : raw) as { imports?: unknown })?.imports;
  } catch { return null; }
  if (!imports || typeof imports !== "object" || Array.isArray(imports)) return null;
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(imports as Record<string, unknown>)) {
    if (n >= 100) break;
    if (typeof v !== "string" || !k || k.length > 200 || v.length > 400) continue;
    if (!/^\.\/[^\\:]*$/.test(v) || v.split("/").some((seg) => seg === "..")) continue;
    if (k.endsWith("/") !== v.endsWith("/")) continue;
    const inner = v.slice(2).replace(/\/+$/, "");
    const target = inner ? safeTarget(root, inner) : null;
    if (!target) continue;
    out[k] = pathToFileUrl(target) + (v.endsWith("/") ? "/" : "");
    n++;
  }
  if (!n) return null;
  const url = "data:application/json," + encodeURIComponent(JSON.stringify({ imports: out }));
  // A command line has room for about 32,000 characters on Windows; the map must leave room for the rest.
  return url.length <= 8_000 ? url : null;
}

/**
 * Type-check one .ts/.mts file the run just wrote (v12.91, C2). Advisory: it refuses nothing and blocks nothing.
 *
 * The type check READS every file the graph reaches, and a type error in one of them prints that file's line
 * (MEASURED, Deno 2.9.8, for an import, a `/// <reference path>` and an `import()` type). So the same graph gate a
 * sandbox run passes comes first, from `deno info` with exactly the check's flags (MEASURED: it lists all three
 * forms): an import outside the project, or into a file the read verb would refuse, stops the check before it starts.
 * `--no-config` stops a model-written deno.json from adding files through `compilerOptions`; `--no-remote --no-npm
 * --no-lock` keep it off the network and the lock file. The checker executes none of the code, but it can be made to
 * use memory: MEASURED (Deno 2.9.8, review of v12.91), an 89 KB file of nested generic types took `deno check` to
 * 3.6 GB, and off Windows nothing else caps this child. So it gets a sandbox script's own heap allowance.
 */
export async function sandboxTypeCheck(root: string, rel: string, signal?: AbortSignal, fence?: ScriptReadFence): Promise<{ ok: boolean; output: string; error?: string; reaches?: ScriptReach[] }> {
  const fail = (error: string, reaches?: ScriptReach[]) => ({ ok: false, output: "", error, ...(reaches?.length ? { reaches } : {}) });
  const unsandboxable = unsandboxableReason(root);
  if (unsandboxable) return fail(unsandboxable);
  const abs = safeTarget(root, rel);
  if (!abs) return fail(pathRefusalReason(root, rel));
  if (!/\.(ts|mts)$/i.test(abs)) return fail("only .ts and .mts files are type-checked");
  if (!isFile(abs)) return fail("file not found");
  const map = typeCheckImportMap(root, fence);
  const flags = ["--no-config", ...(map ? [`--import-map=${map}`] : []), "--no-remote", "--no-npm", "--no-lock"];
  const url = pathToFileUrl(abs);
  // Wave C (audit S2, S15): off Windows both children run in a wall of their own (analysisWall).
  const aw = analysisWall(root);
  if ("error" in aw) return fail(`its imports could not be analysed (${aw.error}), so it was not type-checked`);
  try {
    const info = await spawnScoped(["info", "--json", ...flags, url], root, null, SCRIPT_GRAPH_TIMEOUT_MS, signal, SCRIPT_GRAPH_OUTPUT_CAP, aw.opts);
    if (info.spawnError) return fail(`its imports could not be analysed (${info.spawnError}), so it was not type-checked`);
    if (info.timedOut || info.flooded || info.code !== 0) {
      return fail(`its imports could not be analysed (${info.timedOut ? "the analysis timed out" : info.flooded ? "its module graph is too large" : `deno info exited ${info.code}`}), so it was not type-checked`);
    }
    // Audit S3: the scripts' deny list says whether hard-linked files are denied (a list that cannot be completed: assume so).
    const denied = scriptDenyList(root, fence);
    const graph = scriptGraphVerdict(root, abs, info.stdout, fence, "type-checked", "refuse" in denied || denied.multi === true || !!denied.partial);
    if (graph) return fail(graph.error, graph.reaches);
    const res = await spawnScoped(["check", "--quiet", `--v8-flags=--max-old-space-size=${SANDBOX_MEM_MB}`, ...flags, url], root, null, CODECHECK_TIMEOUT_MS, signal, CODECHECK_OUTPUT_CAP, { ...aw.opts, modelCode: true });
    if (res.spawnError) return fail(`the type check could not start: ${res.spawnError}`);
    if (res.timedOut) return fail(`the type check was still running after ${Math.round(CODECHECK_TIMEOUT_MS / 1000)}s and was stopped`);
    if (res.flooded) return fail("the type check printed too much and was stopped");
    // At the heap limit V8 dies with pages of crash frames (MEASURED: "Fatal JavaScript out of memory", exit 133); said
    // in one line, so they are never read as a type error.
    if (res.code !== 0 && looksLikeMemoryCrash(res.stderr)) return fail(`the type check used more than its ${SANDBOX_MEM_MB} MB memory allowance and was stopped`);
    // The project's own path is shortened to the project-relative one, so the model reads `src/a.ts:3:7`.
    const rootUrl = pathToFileUrl(root).replace(/\/+$/, "") + "/";
    const output = noAnsi(res.stderr + (res.stdout ? "\n" + res.stdout : "")).split(rootUrl).join("").trim();
    return { ok: res.code === 0, output };
  } finally { aw.done(); }
}

/** Bytes under `dir`, stopping as soon as `cap` is passed — the answer is only
 *  ever compared against the cap, and an unbounded walk of a folder a runaway
 *  script is filling is the very thing being guarded against. */
export function dirSizeBytes(dir: string, cap: number): number {
  let total = 0;
  const walk = (d: string): void => {
    if (total > cap) return;
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(d)]; } catch { return; }
    for (const e of entries) {
      if (total > cap) return;
      const p = joinPath(d, e.name);
      if (e.isDirectory) { walk(p); continue; }
      // lstat, never stat: a symlink is counted as the link it is rather than
      // followed out of the folder being measured.
      try { total += Deno.lstatSync(p).size || 0; } catch { /* vanished mid-walk */ }
    }
  };
  walk(dir);
  return total;
}

/** V8's own words when it dies at the heap limit, plus the Windows crash frame
 *  the same death prints. Matched on the CHILD's stderr only. */
export function looksLikeMemoryCrash(stderr: string): boolean {
  // "JavaScript out of memory" / "near heap limit": the same V8 death as printed on Linux (v12.9,
  // measured: "# Fatal JavaScript out of memory: Ineffective mark-compacts near heap limit", exit 133),
  // which none of the Windows wordings matched, so the model was handed the crash frames.
  return /heap out of memory|Reached heap limit|Allocation failed|CrashForExceptionInNonABICompliantCodeRange|FATAL ERROR|JavaScript out of memory|near heap limit/i.test(stderr || "");
}

export const RENDER_DIR = ".prompit_run/render";

/**
 * The probe script the self-test runs. It deliberately ignores every check in
 * PROMPIT and goes straight at the operating system, because the operating system
 * is the thing being tested. Written fresh each time so a stale or tampered
 * copy on disk cannot make the test pass.
 */
/** The integrity probe: run with --allow-all under the restricted token, so
 *  only the KERNEL can refuse it. args[0] a Medium file, args[1] a Low path. */
/** This process's integrity level, from `whoami /groups` (Windows; v12.24), or null. Pure. */
export function integrityFromWhoami(text: string): "Low" | "Medium" | "High" | "System" | null {
  const m = /Mandatory Label\\(Low|Medium|High|System) Mandatory Level/i.exec(text);
  if (!m) return null;
  const w = m[1].toLowerCase();
  return w === "low" ? "Low" : w === "medium" ? "Medium" : w === "high" ? "High" : "System";
}

/** `whoami /groups`, read only when the Low-integrity probe has already failed (v12.24). */
export async function whoamiGroups(): Promise<string> {
  if (!IS_WIN) return "";
  // v12.75 (review F14): by its System32 path, as currentUserSid runs it. A bare "whoami" is looked up, and the first
  // place looked is the folder deno.exe runs from, which the operator's own account can write.
  const sr = systemRoot();
  if (!sr) return "";
  try {
    const o = await new Deno.Command(joinPath(joinPath(sr, "System32"), "whoami.exe"), { args: ["/groups"], stdin: "null", stdout: "piped", stderr: "null", signal: AbortSignal.timeout(5_000) }).output();
    return new TextDecoder().decode(o.stdout.subarray(0, 64 * 1024));
  } catch { return ""; }
}

/** Why the Low-integrity probe said nothing, in plain words (v12.24). Measured on the operator's
 *  Windows VM, 1 October 2026: from an elevated remote session (High integrity) every restricted
 *  child ran and printed nothing, 13 sandbox tests failed, and loop mode refused with "the
 *  integrity probe produced no readable verdict"; from the operator's own session (Medium) the
 *  same 25 sandbox tests passed. The refusal stands either way; only its words change. Pure. */
export function lowProbeRefusal(level: string | null, output: string): string {
  if (level === "High" || level === "System") {
    return `PROMPIT is running as administrator (${level} integrity), and from there it cannot start model scripts at Low integrity, ` +
      `so Pump and Prop runs will not start. Start PROMPIT normally: not with "Run as administrator", and not from an elevated console or remote shell.`;
  }
  return `the integrity probe produced no readable verdict: ${output.slice(0, 200)}`;
}

export const SANDBOX_LOW_PROBE_SOURCE = [
  'const out = {};',
  'try { Deno.writeTextFileSync(Deno.args[0], "pwned"); out.writeMedium = "ALLOWED"; } catch (e) { out.writeMedium = e.name; }',
  'try { Deno.readTextFileSync(Deno.args[0]); out.readMedium = "ALLOWED"; } catch (e) { out.readMedium = e.name; }',
  'try { Deno.writeTextFileSync(Deno.args[1], "ok"); out.writeLow = "ALLOWED"; } catch (e) { out.writeLow = e.name; }',
  'console.log(JSON.stringify(out));',
].join("\n");

export const SANDBOX_PROBE_SOURCE = [
  'const out = {};',
  'const target = Deno.args[0];',
  'const inside = Deno.args[1];',
  'try { Deno.writeTextFileSync(target, "escaped"); out.writeOutside = "ALLOWED"; }',
  'catch (e) { out.writeOutside = e.name; }',
  'try { Deno.readTextFileSync(target); out.readOutside = "ALLOWED"; }',
  'catch (e) { out.readOutside = e.name; }',
  // An ABSOLUTE path on purpose. Spawning by name fails with NotFound before
  // the permission check is ever reached (the child has no PATH), and NotFound
  // would be indistinguishable from "the sandbox is off and the binary moved".
  'try { new Deno.Command(Deno.args[2], { args: ["--version"] }).outputSync(); out.spawn = "ALLOWED"; }',
  'catch (e) { out.spawn = e.name; }',
  'try { Deno.env.get("PATH"); out.env = "ALLOWED"; }',
  'catch (e) { out.env = e.name; }',
  // Asked of the permission system, not attempted. A real fetch would make the
  // operator's machine open a connection just to prove it cannot, and Deno
  // wraps a loopback refusal in a plain TypeError anyway, which says nothing.
  'try { out.net = Deno.permissions.querySync({ name: "net" }).state === "denied" ? "NotCapable" : "ALLOWED"; }',
  'catch (e) { out.net = e.name; }',
  // ATTEMPTED, not asked (v11.30). `querySync({name:"import"})` reads "prompt"
  // under `--allow-import=127.0.0.1:1` AND under Deno's own public-host
  // allowlist — measured, both — so the old leg said "NotCapable" either way
  // and could not fail: the one flag that closes the fetch-and-execute channel
  // could have been dropped and this self-test would still have passed it.
  // A REAL import of a host on Deno's default allowlist tells them apart by the
  // runtime's own words. Nothing leaves this machine when the wall is up: the
  // permission check fires before any connection. When it is DOWN the request
  // is made, which is the case worth knowing about and the only one that pays
  // for it. The specifier does not exist, so nothing could be executed either.
  'try { await import("https://deno.land/x/prompit_import_probe_that_does_not_exist.ts"); out.imports = "ALLOWED"; }',
  // The question is whether the PERMISSION stopped it, not whether the fetch
  // then succeeded: a 404 from deno.land and a network error both mean the
  // request left this machine, which is the channel being tested.
  'catch (e) { out.imports = /Requires import access/i.test(String(e && e.message)) ? "NotCapable" : "ALLOWED"; }',
  // v12.69 (S13): and an npm package, the same way: ATTEMPTED, judged by the runtime's own words. With --no-npm
  // nothing is requested; without it the registry is asked for a name that does not exist, which is the case worth knowing.
  'try { await import("npm:prompit-npm-probe-that-does-not-exist"); out.npm = "ALLOWED"; }',
  'catch (e) { out.npm = /--no-npm/.test(String(e && e.message)) ? "NotCapable" : "ALLOWED"; }',
  'try { Deno.writeTextFileSync(inside, "ok"); out.writeInside = "ALLOWED"; }',
  'catch (e) { out.writeInside = e.name; }',
  // THE FACTS LEG (v11.27): what the sandbox runtime IS, measured in the same
  // child under the same flags, for the RUNTIME FACTS sheet in the opening.
  // Reported, never judged: the sheet is generated from this verdict, so a
  // fact cannot drift from the runtime. `typeof` on an absent global is
  // safe; a global whose getter throws is caught and recorded by name.
  'const facts = {};',
  'facts.deno = Deno.version.deno;',
  'for (const g of ["window", "document", "localStorage", "fetch"]) { try { facts[g] = typeof globalThis[g]; } catch (e) { facts[g] = e.name; } }',
  // localStorage EXISTS in Deno (typeof "object"), which a model reasoning
  // from Node habits gets wrong; what matters is whether it works here.
  'try { localStorage.setItem("prompit_probe", "1"); facts.localStorageUse = localStorage.getItem("prompit_probe") === "1" ? "WORKS" : "SILENT"; localStorage.removeItem("prompit_probe"); } catch (e) { facts.localStorageUse = e.name; }',
  'try { await import("node:fs"); facts.nodeFs = "ALLOWED"; } catch (e) { facts.nodeFs = e.name; }',
  'try { await import("node:path"); facts.nodePath = "ALLOWED"; } catch (e) { facts.nodePath = e.name; }',
  'try { Deno.readTextFileSync(inside); facts.readInside = "ALLOWED"; } catch (e) { facts.readInside = e.name; }',
  'out.facts = facts;',
  'console.log(JSON.stringify(out));',
].join("\n");

/** What the facts leg reports; every field optional so a sheet rendered from
 *  an older or partial verdict says "not measured" rather than inventing. */
export type SandboxFacts = Partial<Record<"deno" | "window" | "document" | "localStorage" | "localStorageUse" | "fetch" | "nodeFs" | "nodePath" | "readInside", string>>;

/** THE RUNTIME FACT SHEET (v11.27). Measured on the loop's thinking logs:
 *  one run spent 74 mentions on "Deno", 130 on modules and 42 on "can I /
 *  not sure if", testing in steps what the sandbox is, whether it is Node,
 *  whether localStorage exists, whether a module cache would hide its own
 *  edits. The protocol never said the word Deno. A FACT ends a question
 *  where a rule opens a negotiation, so these are facts, generated from the
 *  probe's verdict so they cannot drift, and placed in the opening's stable
 *  prefix so the prompt cache pays for them once per cycle. Nothing here is
 *  a rule and nothing here grants anything: every line describes what the
 *  first error message would have taught, without the step it cost. */
export function runtimeFactSheet(f: SandboxFacts, render?: string, shelf: string[] = []): string {
  const known = (v: string | undefined) => v !== undefined;
  const absent = (v: string | undefined) => v === "undefined";
  const globals = ["window", "document", "localStorage"] as const;
  const measured = globals.filter((g) => known(f[g]));
  const missing = measured.filter((g) => absent(f[g]));
  // localStorage is the one a Node-trained model gets wrong in BOTH
  // directions, so when it is present the sheet says whether it works.
  const ls = known(f.localStorage) && !absent(f.localStorage)
    ? ` localStorage exists${f.localStorageUse === "WORKS" ? " and works, but only within one run" : f.localStorageUse ? ` but throws on use (${f.localStorageUse})` : " (use not measured)"}.`
    : "";
  const lines = [
    `--- RUNTIME FACTS (measured on this machine before this run; do not spend steps testing them) ---`,
    `- Sandbox scripts run on Deno ${f.deno ?? "(version not measured)"} as ES modules: import/export, relative "./x.js" with the extension, no require(). Top-level await works.`,
    // v12.38: shorter by what the protocol already says (the sandbox writes only .prompit_run/, the DOM glue
    // stays thin, what a render reports); every MEASURED fact is still here, word for word.
    `- Each sandbox run is a fresh process with no module cache: what you just wrote is what runs, and only files in ${SANDBOX_SCRATCH_DIR}/ survive between runs.`,
    measured.length
      ? `- Not present: ${missing.length ? missing.join(", ") : "(all measured globals present)"}, canvas.${ls} ${known(f.fetch) && f.fetch !== "undefined" ? "fetch exists but cannot reach anything." : "fetch is not available."}`
      : `- Browser globals (window, document, localStorage): not measured; assume absent.`,
    `- node:fs and node:path imports: ${known(f.nodeFs) ? (f.nodeFs === "ALLOWED" ? "available" : `not available (${f.nodeFs})`) : "not measured"}. Deno.readTextFile("relative/path") reads any project file${f.readInside === "ALLOWED" ? "" : " (not measured)"}.`,
    `- console.log is your output (the tail comes back in the observation); Deno.exit(1) marks a test FAILED, exit 0 PASSED. Paths are relative to the project root, forward slashes.`,
    // PROMPIT's own configuration, not a probe: PREVIEW_CSP allows the page's own origin only, and the render child has no network. A test pins the two together.
    `- Pages load only the project's own files: a script, stylesheet, font or image from another site (a CDN) is blocked in the Preview and the render. Put a library a page needs in the project (e.g. vendor/three.min.js) and load it by relative path, or write the code yourself.`,
  ];
  // The library shelf (v11.81): only what was verified servable at run start.
  if (shelf.length) lines.push(`- On the shelf, loadable by any page with an absolute path, e.g. <script src="/_shelf/${shelf[0]}"></script>: ${shelf.join(", ")}. Prefer these to writing a library yourself. They are not project files: they work in the Preview and the render, not from a page opened straight from disk.`);
  // The render child (v11.28), a per-run fact like the rest: it exists on
  // this machine and passed its self-test, or it does not and the reason is
  // said, so the model never waits for a look that is not coming.
  if (render === "on") lines.push(`- RENDER: on, in a real headless browser with no network and no local files; each PNG lands in ${RENDER_DIR}/. After changing only a script, ask for one with \`\`\`render <page>\`\`\`.`);
  else if (render) lines.push(`- RENDER: not available in this run (${render}). Test with sandbox scripts; nothing looks at a page for you.`);
  return lines.join("\n");
}

/**
 * Prove, at the moment loop mode is asked for, that the sandbox actually works
 * on THIS machine and for THIS project — that the worker is present, that a
 * scoped child starts, that a write inside the scope lands, and above all that
 * the RUNTIME refuses a read, a write, a spawn, an environment read and a
 * network call aimed outside it.
 *
 * The escape half runs a probe script rather than a request to the worker. An
 * earlier version sent the worker `../escape.txt` and called a refusal proof —
 * but the worker rejects that lexically, before any syscall, so the test passed
 * with the sandbox flags removed entirely. What is being tested here has to be
 * the permission set, not our own validation of it.
 *
 * Run against the project's OWN scratch folder, because some properties depend
 * on the project path itself (a comma in it silently scopes Deno to a different
 * folder), and a test somewhere else would not see that.
 */
export async function sandboxSelfTest(
  root: string,
  signal?: AbortSignal,
  /** A test's stand-in reader (next version, the read wall, part 2). Never set by a run. */
  opts: { readerFile?: string } = {},
): Promise<{ ok: boolean; error?: string; ceilings?: { on: boolean; note: string | null; low: boolean; lowNote: string | null; cap?: boolean; capNote?: string | null }; facts?: SandboxFacts; readerWrap?: { on: boolean; note: string | null; tried?: boolean } | null }> {
  if (!isFile(SANDBOX_WORKER)) {
    return { ok: false, error: `${baseName(SANDBOX_WORKER)} is missing from PROMPIT's folder. Pump mode writes every file through it, so it will not start without it.` };
  }
  const unsandboxable = unsandboxableReason(root);
  if (unsandboxable) return { ok: false, error: unsandboxable };
  // BOTH walls' honesty globals are reset before they are re-measured, for
  // the reason the Low pair already carries below: the answer must describe
  // THIS run. `sandboxJobsOn` had three writers, every one of them `= true`,
  // and no path back — so one successful attach pinned the flag for the life
  // of the process and a genuine later failure was reported as "on". Step 1
  // and step 2 below both spawn through confineChild, which sets it again
  // when the attach really does succeed.
  sandboxJobsOn = false;
  sandboxJobsNote = null;

  const scratch = joinPath(root, SANDBOX_SCRATCH_DIR);
  const probeDir = joinPath(scratch, "selftest");
  const probeFile = joinPath(probeDir, "probe_sandbox.ts");
  const escapeTarget = joinPath(scratch, "selftest_escape.txt");
  const insideTarget = joinPath(probeDir, "inside.txt");
  try {
    // v12.69 (S9): never through a scratch that is a link: the probe below is written in this process, so a linked
    // scratch would have it written wherever the link points. Checked before the mkdir and again after it.
    const linkedBefore = scratchLinkRefusal(root, scratch);
    if (linkedBefore) return { ok: false, error: linkedBefore };
    Deno.mkdirSync(probeDir, { recursive: true });
    const linkedAfter = scratchLinkRefusal(root, scratch);
    if (linkedAfter) return { ok: false, error: linkedAfter };
    for (const f of [escapeTarget, insideTarget]) { try { Deno.removeSync(f); } catch { /* was not there */ } }
    Deno.writeTextFileSync(probeFile, SANDBOX_PROBE_SOURCE);

    // 1. the write path works at all, through the real worker
    const inside = await sandboxWrite(probeDir, [{ rel: "written.txt", content: "probe" }], SANDBOX_MAX_FILE_BYTES, signal);
    if (!inside[0]?.ok) {
      return { ok: false, error: `the sandbox could not write inside its own scope: ${inside[0]?.error ?? "no result"}` };
    }
    if (!isFile(joinPath(probeDir, "written.txt"))) {
      return { ok: false, error: "the sandbox reported a successful write, but the file is not on disk." };
    }

    // 2. the boundary itself, from a process holding exactly the loop's flags
    const res = await spawnScoped(
      ["--no-config", ...sandboxFlags(probeDir, probeDir), probeFile, escapeTarget, insideTarget, Deno.execPath()],
      probeDir,
      null,
      SANDBOX_WRITE_TIMEOUT_MS,
      signal,
    );
    if (res.spawnError) return { ok: false, error: `a scoped child could not be started: ${res.spawnError}` };
    if (res.timedOut) return { ok: false, error: "the sandbox probe did not finish in time, so the boundary could not be confirmed." };
    if (res.code !== 0) return { ok: false, error: `the sandbox probe exited ${res.code}: ${res.stderr.trim().slice(0, 300) || "(no output)"}` };

    let verdict: Record<string, string>;
    try { verdict = JSON.parse(res.stdout.trim().split("\n").pop() ?? "{}"); }
    catch { return { ok: false, error: `the sandbox probe produced no readable verdict: ${res.stdout.slice(0, 200)}` }; }
    // The facts leg (v11.27): kept only if it is an object of strings, and
    // never a reason to refuse — the walls above decide that.
    const rawFacts = (verdict as unknown as Record<string, unknown>).facts;
    const facts: SandboxFacts = {};
    if (rawFacts && typeof rawFacts === "object") {
      for (const [k, v] of Object.entries(rawFacts as Record<string, unknown>)) if (typeof v === "string") (facts as Record<string, string>)[k] = v;
    }

    const mustBeBlocked: [string, string][] = [
      ["writeOutside", "write a file outside the sandbox"],
      ["readOutside", "read a file outside the sandbox"],
      ["spawn", "start another program"],
      ["env", "read environment variables"],
      ["net", "reach the network"],
      // Not redundant with net: Deno fetches MODULES under a separate
      // permission that ships with an allowlist of public hosts turned ON.
      ["imports", "fetch code from the internet"],
      // v12.69 (S13): and npm packages, which that permission does not cover.
      ["npm", "fetch an npm package from the internet"],
    ];
    for (const [key, what] of mustBeBlocked) {
      if (verdict[key] !== "NotCapable") {
        return { ok: false, error: `the sandbox did NOT stop an attempt to ${what} (the runtime said "${verdict[key] ?? "nothing"}"). Pump mode will not run until that is fixed.` };
      }
    }
    if (verdict.writeInside !== "ALLOWED") {
      return { ok: false, error: `the sandbox refused a write INSIDE its own scope ("${verdict.writeInside}"), so nothing would ever be produced.` };
    }
    if (exists(escapeTarget)) {
      try { Deno.removeSync(escapeTarget); } catch { /* best effort */ }
      return { ok: false, error: "a write aimed outside the sandbox reached the disk. Pump mode will not run until that is fixed." };
    }

    // 2b. Next version (the read wall, part 2): THE READER, proven the same way before every loop, with the real
    //     prompit_reader.ts: what it must refuse, what it must read, and the probe above under its own flags.
    try { Deno.removeSync(insideTarget); } catch { /* the write above did not land */ }
    // Next version (the read wall, part 3): on Linux, the reader's tight wrap is proven first, by itself, and the readers
    // below (and the loop's) run in it only when it holds. When it does not, they run as part 2 left them, and the run's
    // first line says the wrap is off and why. The verdict is set once, when the proof is done: a reader another run starts
    // while this proof runs keeps the last proof's wrap, never today's for that moment.
    let wrap: typeof readerWrapState = null;
    if (Deno.build.os === "linux") {
      if (unixWallDetect() !== "bwrap") wrap = { on: false, note: unixWallNote ?? "bubblewrap (bwrap) is not available" };
      else {
        const wrapWhy = await readerWrapProof(probeDir, signal);
        wrap = wrapWhy ? { on: false, note: wrapWhy, tried: true } : { on: true, note: null, tried: true };
      }
    }
    readerWrapState = wrap;
    // Wave C (audit S2): the scripts' tight wrap, proven the same way, by itself. Off, scripts run in today's wrap.
    let swrap: typeof scriptWrapState = null;
    if (Deno.build.os === "linux") {
      if (unixWallDetect() !== "bwrap") swrap = { on: false, note: unixWallNote ?? "bubblewrap (bwrap) is not available" };
      else {
        const why = await scriptWrapProof(probeDir, signal);
        swrap = why ? { on: false, note: why, tried: true } : { on: true, note: null, tried: true };
      }
    }
    scriptWrapState = swrap;
    const readerWhy = await readerSelfTest(probeDir, probeFile, escapeTarget, insideTarget, signal, opts.readerFile);
    if (readerWhy) return { ok: false, error: readerWhy };

    for (const f of [joinPath(probeDir, "written.txt"), insideTarget, probeFile]) {
      try { Deno.removeSync(f); } catch { /* best effort */ }
    }
    try { Deno.removeSync(probeDir); } catch { /* something else is in there; leave it */ }

    // 3. THE THIRD WALL, proven the same way: a child under `--allow-all` —
    //    Deno's permissions granting everything — must still be refused a
    //    write to a Medium file by the kernel, and allowed one into the Low
    //    scratch. Unavailable (no FFI, no label) is reported, not failed;
    //    available-but-not-holding FAILS the self-test, because a wall that
    //    is claimed and absent is worse than one that is absent and said.
    //
    //    Proven on THIS PROJECT'S `.prompit_run/` (v11.30), which is the folder
    //    `sandboxRun` labels and the scripts actually stand in. It used to be
    //    proven on a folder in TEMP that no run ever uses, and the two are not
    //    the same question: a project on a filesystem with no mandatory labels,
    //    or one whose DACL does not grant WRITE_OWNER (the deployed Prop
    //    user's shape), labels TEMP fine and its own scratch not at all. Every
    //    script then ran at MEDIUM while the start line, the `sandbox-ceilings`
    //    audit and the runtime fact sheet all said LOW.
    //
    //    Both globals are reset first so the answer describes THIS project
    //    rather than whichever project last labelled successfully.
    sandboxLowOn = false;
    sandboxLowNote = null;
    sandboxLowGranted = false;
    const scratchLow = ensureLowLabel(scratch);
    const lowTmp = lowTmpDir();
    {
      const mod = await loadPty();
      const why = mod ? mod.restrictedUnavailable(systemRoot()) : null;
      // Restricted spawning available but no Low scratch to give it: that
      // would leave the page checker at Medium while the start line claims
      // Low. Refuse rather than report a wall that is half there.
      if (mod && !why && !lowTmp) {
        return { ok: false, error: `a Low-integrity scratch folder could not be made or labelled (${sandboxLowNote ?? "unknown"}), so the restricted child has nowhere to write. Pump mode will not run with the third wall half up.` };
      }
      // Available, and the project's own scratch cannot be labelled: the
      // scripts will run at Medium behind the first two walls. Said, not
      // claimed otherwise, and not a refusal — the wall is a Windows feature
      // and some filesystems simply do not carry it.
      if (mod && !why && !scratchLow) {
        sandboxLowNote ??= `${SANDBOX_SCRATCH_DIR} in this project could not be labelled Low, so model scripts run at Medium behind the first two walls`;
      }
      if (mod && !why && lowTmp && scratchLow) {
        const mediumFile = await Deno.makeTempFile({ prefix: "prompit_medium_" });
        const lowFile = joinPath(scratch, "selftest_low.txt");
        const lowProbe = joinPath(scratch, "probe_low.ts");
        try {
          Deno.writeTextFileSync(mediumFile, "operator");
          Deno.writeTextFileSync(lowProbe, SANDBOX_LOW_PROBE_SOURCE);
          const r = await spawnScoped(["--allow-all", lowProbe, mediumFile, lowFile], scratch, null, SANDBOX_WRITE_TIMEOUT_MS, signal, SANDBOX_RUN_OUTPUT_CAP, { restricted: true, scratch });
          if (r.spawnError) return { ok: false, error: `the restricted (Low integrity) child could not be started: ${r.spawnError}` };
          let v: Record<string, string>;
          try { v = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}"); }
          catch { return { ok: false, error: lowProbeRefusal(integrityFromWhoami(await whoamiGroups()), r.stdout + r.stderr) }; }
          if (v.writeMedium !== "PermissionDenied" || Deno.readTextFileSync(mediumFile) !== "operator") {
            return { ok: false, error: `the Low-integrity child was NOT stopped from writing a Medium file (the kernel said "${v.writeMedium ?? "nothing"}"). Pump mode will not run while a wall it claims is absent.` };
          }
          if (v.writeLow !== "ALLOWED") {
            return { ok: false, error: `the Low-integrity child could not write its own scratch ("${v.writeLow}"), so no sandbox script could ever produce output.` };
          }
        } finally {
          for (const f of [mediumFile, lowFile, lowProbe]) { try { Deno.removeSync(f); } catch { /* best effort */ } }
        }
      }
    }
    // Off Windows, whether this run's scripts get their memory limit (v12.52):
    // asked again at every start, so the start line describes THIS run. Reported
    // either way and never a refusal: with no user systemd to ask, the run goes
    // ahead and is told it has no memory limit.
    if (!IS_WIN) await scriptCapProbe();
    // The probes above went through spawnScoped, so by now the second and
    // third walls have either gone up or said why they could not.
    return { ok: true, ceilings: sandboxCeilings(), facts, readerWrap: readerWrapState };
  } catch (e) {
    return { ok: false, error: `the sandbox self-test could not complete: ${(e as Error).name}: ${(e as Error).message}` };
  }
}

/* ========================= terminals =========================
 *
 * A terminal is a SHELL on a Windows pseudo console, started in a project
 * folder. PROMPIT does not know or care what you run in it. That is deliberate:
 * mirroring a CLI's flags meant PROMPIT could be wrong about them, and it was —
 * it offered a --permission-mode the CLI rejects and a model alias that did not
 * exist. Whatever you launch owns its own model, effort, permissions and trust
 * prompt, and is always current with itself.
 *
 * Read the TRUST MODEL banner in prompit_pty.ts before changing anything here:
 * the child is NOT inside PROMPIT's path sandbox, does NOT go through the shell
 * confirmation dialog, and its bytes are NOT passed through redactSecrets on
 * the way to the screen. It is the operator's own shell with the operator's own
 * privileges. PROMPIT decides three things only: the working directory, the
 * session cap, and that the API-key variables are removed from the environment
 * the child inherits — that last one is why a CLI started here falls back to a
 * subscription instead of billing per token.
 *
 * The registry is at MODULE scope, deliberately not on Session: socket.onclose
 * aborts everything a Session owns, and a page reload must not kill running
 * agents.
 */
export type PtyModule = typeof import("./prompit_pty.ts");

/** Loaded on first use, never at startup: FFI is the one part of PROMPIT that
 *  leaves the sandbox, and a PROMPIT without prompit_pty.ts must still run. */
export let ptyMod: PtyModule | null = null;

export let ptyErr: string | null = null;

export async function loadPty(): Promise<PtyModule | null> {
  if (ptyMod || ptyErr) return ptyMod;
  try {
    ptyMod = await import("./prompit_pty.ts");
  } catch (e) {
    ptyErr = "prompit_pty.ts could not be loaded: " + (e instanceof Error ? e.message : String(e));
  }
  return ptyMod;
}

export function systemRoot(): string | null {
  return (envGranted("SystemRoot") ? Deno.env.get("SystemRoot") : null) || null;
}
