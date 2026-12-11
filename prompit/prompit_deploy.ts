// prompit_deploy.ts
// The DEPLOY panel's server side: status, signing and the key folder, the Gotify and courier installs, the per-user logon tasks, the two elevated launches. PROMPIT never downloads an executable and never reads the courier's token.
//
// Moved out of prompit_server.ts byte-for-byte (v11.60). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { joinPath, isFile, parentDir, statSafe, isAbsolutePath, isDir, normAbs, exists, sha256HexBytes, sha256HexSync, writeFileAtomic, IS_WIN, baseName, isFilesystemRoot } from "./prompit_core.ts";
import { state, appendAlert, loopDirFor, ALERTS_FILE, cleanPathInput, sanitizeDeployDirs, deployPathRefusal, mutateState, SEAL_FP_RE, sealPin, chatKey, sanitizeConnectors, CONNECTOR_MINE_CAP_DEFAULT, DISCORD_ID_RE, type ConnectorsState, CONNECTOR_NAME_RE, HALL_MEMBERS_MAX, readProjectsOf, TELEGRAM_ID_RE, TELEGRAM_ALLOW_MAX, TELEGRAM_PAIR_WINDOW_MS, SLACK_ID_RE, SLACK_ALLOW_MAX, EMAIL_ADDRESS_RE, EMAIL_MINE_MAX, CONNECTOR_IMAGE_MAX_BYTES, CONNECTOR_IMAGES_PER_MESSAGE, CONNECTOR_IMAGES_PER_DAY, CONNECTOR_FILE_IN_MAX_BYTES, CONNECTOR_FILES_IN_PER_MESSAGE, CONNECTOR_FILES_IN_PER_DAY, FILE_IN_EXTS, CONNECTOR_READ_LIMITS, stateIsReadOnly, foreignStateOwner } from "./prompit_state.ts";
import { VIDEO_CAP_BYTES, VIDEOS_PER_DAY } from "./prompit_images.ts";
import { FILES_PER_DAY, courierKnowsFiles } from "./prompit_outfiles.ts";
import { SCRIPT_DIR, LOOP_DIR, readEnvVar, userProfileDir } from "./prompit_config.ts";
import { systemRoot } from "./prompit_sandbox.ts";
import { windowsTool, WINDOWS_PROGRAMS, envGranted } from "./prompit_secrets.ts";
import { json, broadcast, sessions } from "./prompit_wire.ts";
import { loopAudit } from "./prompit_record.ts";
import { safeTarget, isInsideRoot } from "./prompit_paths.ts";
import { SHELF_DIR, refreshShelf, shelfProblem, shelfStatus } from "./prompit_shelf.ts";
import {
  gotifyLinuxExe, GOTIFY_LAUNCHER_SH, gotifyLauncherSh, ssPortListening, unzipList, unzipExtract, COURIER_SH,
  courierShRunLine, COURIER_SH_RUN_LINE_BEFORE_1269, COURIER_SH_RUN_LINE_BEFORE_1275, SH_RUN_LINE_RE, courierShWithLine, rewriteCourierSh, courierShDenoPath, unitName, serviceUnitText,
  timerUnitText, readPrompitUnits, ownedUnits, foreignUnits, unitEnabled, installUnits, removeUnits, systemctlUser,
  startTransient, linuxUserExists, propSetupCommand, xdgOpen, openTextFile, tailscaleLinux, type UnitKind,
  linuxRun, linuxLaunch, linuxTerminal, linuxDetach,
} from "./prompit_deploylinux.ts";

/* -------------------------------- DEPLOY ------------------------------------
 *
 * `--doctor` made visible, with buttons (v11.17). A status ladder — signed,
 * Gotify, courier, auto-start, Tailscale, Prop user, watchdog — and one
 * action per row. Three things stay MANUAL on purpose, and each is a rule:
 *
 *   1. PROMPIT never downloads an executable. A program that fetches
 *      binaries off the internet and runs them is the trusted-convenience
 *      channel that got OpenAI; rule 4 forbids it. The panel opens the
 *      release page in YOUR browser and installs the zip YOU chose.
 *   2. The Gotify token never passes through PROMPIT. The courier holds it so
 *      a compromised PROMPIT cannot reach the phone channel. PROMPIT does not
 *      read courier.json at all; the panel opens it for you to paste into.
 *   3. Anything needing admin gets a UAC prompt: the panel launches the deploy
 *      scripts elevated, and Windows asks you.
 *
 * No new network destination: Gotify presence is read from netstat, courier
 * health from the age of its own state file, Tailscale from its local CLI.
 * Every subprocess here is a local tool with a wall clock and capped output.
 */
export const GOTIFY_EXE = "gotify-windows-amd64.exe";

export const GOTIFY_LAUNCHER = "start-gotify.bat";

export const GOTIFY_PORT = 8090;

export const DEPLOY_GOTIFY_DEFAULT = "C:\\Gotify";

export const COURIER_FILES = ["courier.ts", "outbox.ts", "discord.ts", "setup.ts", "telegram.ts", "email.ts", "images.ts", "slack.ts", "office.ts", "README.md", "courier.json.example", "courier.bat"];

/** The secrets the courier's entry window (courier/setup.ts, v12.50) sets: exactly its SECRET_FIELDS (a
 *  test holds the two lists equal), plus `webhook:<nickname>` for a webhook destination. */
export const COURIER_SECRET_FIELDS = ["gotify_token", "discord_bot_token", "telegram_bot_token", "email_password", "slack_bot_token"];

/** Whether the entry window may be opened for `field`. A webhook's nickname must be one PROMPIT's own
 *  settings hold; it is never looked up in courier.json, which PROMPIT does not read. */
export function courierSecretFieldOk(field: string, webhookNames: string[]): boolean {
  if (COURIER_SECRET_FIELDS.includes(field)) return true;
  if (!field.startsWith("webhook:")) return false;
  const name = field.slice("webhook:".length);
  return CONNECTOR_NAME_RE.test(name) && webhookNames.includes(name);
}

/** The entry window's run line (v12.50): the courier's own folder to read and write, and nothing else:
 *  no network, no environment, no other folder. */
export function secretWindowArgs(courier: string, field: string): string[] {
  // v12.50 hardening (B1): everything else denied by name, and remote imports too (Deno allows a list of public hosts
  // under --deny-net alone; --allow-import=127.0.0.1:1 is PROMPIT's sandbox rule, measured since v11.x). v12.75 (review):
  // --no-npm as well, as every scoped child since v12.69 (S13): the import flag does not stop an `npm:` specifier.
  return ["run", "--no-prompt", `--allow-read=${courier}`, `--allow-write=${courier}`,
    "--deny-net", "--deny-run", "--deny-env", "--deny-sys", "--deny-ffi", "--allow-import=127.0.0.1:1", "--no-npm",
    joinPath(courier, "setup.ts"), field];
}

/** A fresh Telegram pairing code (v12.50 hardening, B4): six digits from the system's random source, every value as likely. */
export function newPairCode(): string {
  const b = new Uint32Array(1);
  for (;;) { crypto.getRandomValues(b); if (b[0] < 4_294_000_000) return String(b[0] % 1_000_000).padStart(6, "0"); }
}

/** The entry window's title on Windows: `start` takes its first quoted word as the title, so one is
 *  always given, or the Deno path would be read as it. */
export const SECRET_WINDOW_TITLE = "PROMPIT courier - enter a secret";

export const TASK_GOTIFY = "PROMPIT Gotify";

export const TASK_COURIER = "PROMPIT courier";

export const TASK_WATCHDOG = "PROMPIT watchdog";

/** The Prop user's OS account. A machine name: the account, its folder grants and the `run-as-butler` scripts keep
 *  `prompit-butler` since the v12.65 rename. */
export const PROP_USER = "prompit-butler";

export const COURIER_STALE_MS = 90_000;

/** The only pages the panel will hand to the browser. A key, never a URL,
 *  comes off the wire. */
export const DEPLOY_URLS: Record<string, string> = {
  gotify: "https://github.com/gotify/server/releases/latest",
  "gotify-app": "https://github.com/gotify/android/releases/latest",
  tailscale: "https://tailscale.com/download/windows",
  // Discord's own page on making a webhook (v12.8), opened in the operator's browser.
  "discord-webhooks": "https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks",
  // v12.34: the pages the Discord steps name, as links: the Developer Portal, and Discord's help on IDs.
  "discord-portal": "https://discord.com/developers/applications",
  "discord-ids": "https://support.discord.com/hc/en-us/articles/206346498-Where-can-I-find-my-User-Server-Message-ID",
  // v12.51: the pages the Telegram and Email steps name, each the address the vendor's own docs give: BotFather
  // (core.telegram.org/bots/tutorial), and for PROMPIT's Gmail account Google's sign-up, 2-Step Verification and App
  // passwords pages (support.google.com/mail/answer/56256, accounts/answer/185839 and 185833).
  "telegram-botfather": "https://t.me/botfather",
  "google-signup": "https://accounts.google.com/signup",
  "google-2sv": "https://myaccount.google.com/signinoptions/two-step-verification",
  "google-app-passwords": "https://myaccount.google.com/apppasswords",
  // Slack's page for making an app, as its manifest docs link it (docs.slack.dev/app-manifests, checked 6 November 2026).
  "slack-apps": "https://api.slack.com/apps?new_app=1",
  // The issue digest's pickup steps: Claude's page on local scheduled tasks, and the privacy controls its privacy help names
  // (privacy.claude.com article 12109829), both checked 10 November 2026.
  "claude-tasks": "https://code.claude.com/docs/en/desktop-scheduled-tasks",
  "claude-privacy": "https://claude.ai/settings/data-privacy-controls",
};

/** The Slack app's manifest, shown in Slack's window for the operator to paste into Slack's "from a manifest" step: the
 *  four bot scopes Slack's connector uses (read and open the DMs, post in them, and since 26 November 2026 add the seen
 *  mark under a message there, reactions:write, used only with Show progress), the Messages tab on, and nothing that
 *  would make Slack call this machine (no events, no Socket Mode, no interactivity) or make the token expire. Pinned. */
export const SLACK_MANIFEST = {
  _metadata: { major_version: 1 },
  display_information: { name: "PROMPIT", description: "Your Props, in a private chat." },
  features: {
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    bot_user: { display_name: "PROMPIT", always_online: false },
  },
  oauth_config: { scopes: { bot: ["im:history", "im:write", "chat:write", "reactions:write"] } },
  settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
};

/* ---- per platform (v12.12) ---------------------------------------------------
 * Off Windows the services are systemd user units and the launchers are sh
 * scripts (prompit_deploylinux.ts). Every name below is the one THIS platform
 * uses, so the rest of the file asks once and never guesses. */

/** Gotify's server binary on this platform. */
export function gotifyExeName(): string { return IS_WIN ? GOTIFY_EXE : gotifyLinuxExe(); }
/** The Gotify launcher DEPLOY writes on this platform. */
export function gotifyLauncher(): string { return IS_WIN ? GOTIFY_LAUNCHER : GOTIFY_LAUNCHER_SH; }
/** The courier's shipped launcher on this platform. */
export function courierLauncher(): string { return IS_WIN ? "courier.bat" : COURIER_SH; }
/** The files DEPLOY copies into the courier's folder here: the Windows list with this platform's launcher. */
export function courierFilesHere(): string[] { return COURIER_FILES.map((f) => f === "courier.bat" ? courierLauncher() : f); }
/** Tailscale's download page for this platform. */
export const TAILSCALE_LINUX_URL = "https://tailscale.com/download/linux";

/** The courier launcher's own grammar: the run line, its pattern, and how a
 *  line is put in. One question, answered by platform. */
export function courierFlavor(): {
  file: string;
  runLine: (extra: { folders: string[]; net: string[] }) => string;
  re: RegExp;
  withLine: (text: string, line: string, appliedSha: string | null) => { text: string; changed: boolean } | { error: string; current: string };
  /** v12.69 (S14): the line this platform's launcher shipped with until v12.68. */
  before1269: string;
  /** v12.75 (review N3): and the one from v12.69 to v12.74, without `--no-npm`. */
  before1275: string;
} {
  return IS_WIN
    ? { file: "courier.bat", runLine: courierRunLine, re: RUN_LINE_RE, withLine: courierBatWithLine, before1269: COURIER_RUN_LINE_BEFORE_1269, before1275: COURIER_RUN_LINE_BEFORE_1275 }
    : { file: COURIER_SH, runLine: courierShRunLine, re: SH_RUN_LINE_RE, withLine: courierShWithLine, before1269: COURIER_SH_RUN_LINE_BEFORE_1269, before1275: COURIER_SH_RUN_LINE_BEFORE_1275 };
}

/** Where the signing key is, in the order the sign button looks: the
 *  remembered folder, then beside the server. Null = not found. */
export function resolveSignKey(keyDir: string | undefined, scriptDir: string, keyName: string): string | null {
  const candidates = [keyDir ? joinPath(keyDir, keyName) : null, joinPath(scriptDir, keyName)];
  for (const c of candidates) if (c && isFile(c)) return c;
  return null;
}

/** The launcher a "start now" press runs, and only those two (v11.23):
 *  the Gotify launcher PROMPIT wrote and the courier's shipped .bat, each
 *  inside the folder the operator configured. Anything else is refused. */
export function deployStartTarget(what: unknown, dirs: { gotify: string; courier: string }): { dir: string; bat: string; label: string } | { error: string } {
  if (what === "gotify") return { dir: dirs.gotify, bat: gotifyLauncher(), label: "Gotify" };
  if (what === "courier") return { dir: dirs.courier, bat: courierLauncher(), label: "the courier" };
  return { error: "unknown target" };
}

export function deployDirs(): { gotify: string; courier: string } {
  const d = state().deploy ?? {};
  return {
    // Off Windows (v12.12) Gotify's default is beside the install, as the courier's is.
    gotify: d.gotify_dir ?? (IS_WIN ? DEPLOY_GOTIFY_DEFAULT : joinPath(parentDir(SCRIPT_DIR) ?? SCRIPT_DIR, "Gotify")),
    courier: d.courier_dir ?? joinPath(parentDir(SCRIPT_DIR) ?? SCRIPT_DIR, "PROMPIT-courier"),
  };
}

/** A local tool, run to completion with a wall clock and capped output. Not
 *  a sandbox child: these are Windows' own utilities acting for the
 *  operator, and they inherit the environment PROMPIT cannot read itself.
 *  v12.38: the one runner for both systems is linuxRun (prompit_deploylinux.ts,
 *  which imports nothing above it); this was a line-for-line copy of it. */
export function runTool(bin: string, args: string[], timeoutMs = 20_000, cwd?: string): Promise<{ code: number; out: string; err: string }> {
  return linuxRun(bin, args, timeoutMs, cwd);
}

/** Start a program that goes on running, or that starts one (v12.23): `cmd /c start` with a
 *  launcher, Notepad, a browser through rundll32, Explorer. Its output is NOT captured. A program
 *  it starts inherits the pipe runTool reads and holds it open for as long as it runs, and runTool
 *  reads to the end: its timer ends only the direct child, which has already gone. Measured on
 *  Windows: a hidden 15-second sleep behind `cmd /c start` held runTool for 15.3 s under a
 *  5-second timer; the same launch uncaptured returned in 0.0 s. Gotify, the courier and an open
 *  Notepad run as long as they like, so DEPLOY's press did not answer until they ended, and
 *  every other DEPLOY button waited behind it: the operator's report from the Windows VM
 *  (desktop 0.2.3, "all buttons below Gotify are not working") fits it. Only the exit code
 *  comes back. v12.38: the launch itself is linuxLaunch's (prompit_deploylinux.ts), which
 *  xdg-open and gtk-launch use too; this was a copy of it with a shorter default wall clock,
 *  and that default stays here. */
export function launchTool(bin: string, args: string[], timeoutMs = 10_000, cwd?: string): Promise<{ code: number; err: string }> {
  return linuxLaunch(bin, args, timeoutMs, cwd);
}

/** Is anything LISTENING on a local TCP port, from netstat's own report.
 *  Pure over the text so it can be tested without a socket. */
export function netstatListening(text: string, port: number): boolean {
  const re = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING`, "im");
  return re.test(text);
}

export async function portListening(port: number): Promise<boolean | null> {
  // netstat is not installed on Ubuntu by default; ss is (v12.12).
  if (!IS_WIN) return await ssPortListening(port);
  const r = await runTool("netstat", ["-an", "-p", "tcp"], 15_000);
  if (r.code !== 0) return null;
  return netstatListening(r.out, port);
}

/* ---- whose scheduled task it is (v11.91) ------------------------------------
 * Every install registered its tasks under the same names and judged
 * "registered" by the name alone. So a second install on the machine (the
 * desktop build beside main) took main's courier task for its own, and its
 * "start now" ran MAIN's task: measured on 24 September 2026, the desktop's
 * courier never started and no error was shown. And "start with Windows" from
 * the second install would have replaced main's tasks.
 *
 * A task is this install's only when it RUNS this install's launcher,
 * whatever it is called. A new registration carries this install's own name
 * (installTaskName). Tasks registered under the bare names before v11.91 are
 * found by what they run, so they keep working without being registered
 * again, and a task that runs another install's launcher is never started,
 * replaced or removed from here. Two installs set to ONE Gotify folder share
 * that folder's task, because it runs the same launcher: that is the same
 * service, not a collision. */

/** A scheduled task as Task Scheduler reports it: its name and what it runs. */
export interface SchedTask { name: string; actions: { exe: string; args: string }[] }

/** The name this install registers a service's task under: the service's
 *  name and eight hex characters of this install's folder. */
export function installTaskName(base: string, installDir: string = SCRIPT_DIR): string {
  return `${base} ${sha256HexSync(normAbs(installDir).toLowerCase()).slice(0, 8)}`;
}

/** True when one of the task's actions runs this launcher: the whole path,
 *  between quotes, spaces or the ends of the text, without case (Windows
 *  paths) and with either slash. `C:\a\courier.bat` is not found inside
 *  `C:\a\courier.bat.old` or `D:\x\C:\a\courier.bat`. */
export function taskRunsLauncher(t: SchedTask, launcher: string): boolean {
  const norm = (s: string) => String(s ?? "").replace(/\//g, "\\").toLowerCase();
  const want = norm(launcher);
  if (!want) return false;
  const edge = (c: string) => c === "" || c === '"' || c === "'" || c === " ";
  for (const a of t.actions) {
    for (const text of [a.exe, a.args]) {
      const hay = norm(text);
      for (let i = hay.indexOf(want); i !== -1; i = hay.indexOf(want, i + 1)) {
        if (edge(i === 0 ? "" : hay[i - 1]) && edge(hay[i + want.length] ?? "")) return true;
      }
    }
  }
  return false;
}

/** The tasks for one service that are this install's: named for the service
 *  (the bare name, or the name with an install's eight hex characters) AND
 *  running this install's launcher. This install's own name comes first. */
export function ownedTasks(tasks: SchedTask[], base: string, launcher: string, mine: string): string[] {
  const named = new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "( [0-9a-f]{8})?$", "i");
  return tasks.filter((t) => named.test(t.name) && taskRunsLauncher(t, launcher)).map((t) => t.name)
    .sort((a, b) => (a.toLowerCase() === mine.toLowerCase() ? -1 : b.toLowerCase() === mine.toLowerCase() ? 1 : 0));
}

/** The tasks named for a service that are NOT this install's: another
 *  install's, shown so the panel can say why it is not counting them. */
export function foreignTasks(tasks: SchedTask[], base: string, launcher: string): string[] {
  const named = new RegExp("^" + base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "( [0-9a-f]{8})?$", "i");
  return tasks.filter((t) => named.test(t.name) && !taskRunsLauncher(t, launcher)).map((t) => t.name);
}

/** The listing PowerShell prints. Null = not a listing, which the callers
 *  treat as "cannot tell", never as "no tasks". */
export function parseTaskList(text: string): SchedTask[] | null {
  const t = String(text ?? "").trim();
  if (!t) return null;
  let v: unknown;
  try { v = JSON.parse(t); } catch { return null; }
  const out: SchedTask[] = [];
  for (const x of Array.isArray(v) ? v : [v]) {
    if (!x || typeof x !== "object" || typeof (x as { name?: unknown }).name !== "string") return null;
    const acts = (x as { actions?: unknown }).actions;
    const list = Array.isArray(acts) ? acts : acts && typeof acts === "object" ? [acts] : [];
    out.push({
      name: (x as { name: string }).name,
      actions: list.map((a) => ({ exe: String((a as { exe?: unknown })?.exe ?? ""), args: String((a as { args?: unknown })?.args ?? "") })),
    });
  }
  return out;
}

/** Root-folder tasks whose names begin with PROMPIT, with what each runs.
 *  A wildcard name with no match is an empty list, not an error (measured on
 *  Windows 11; with -TaskPath added, no match IS an error, hence the filter).
 *  Output as UTF-8 so a path with non-ASCII letters is compared as written. */
const TASK_LIST_PS = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$t = @(Get-ScheduledTask -TaskName 'PROMPIT*' | Where-Object { $_.TaskPath -eq '\\' } | ForEach-Object { [pscustomobject]@{ name = [string]$_.TaskName; actions = @($_.Actions | ForEach-Object { [pscustomobject]@{ exe = [string]$_.Execute; args = [string]$_.Arguments } }) } })",
  "ConvertTo-Json -InputObject $t -Depth 4 -Compress",
].join("; ");

export async function listPrompitTasks(): Promise<SchedTask[] | null> {
  if (!IS_WIN) return [];
  const r = await runTool("powershell", ["-NoProfile", "-NonInteractive", "-Command", TASK_LIST_PS], 30_000);
  return r.code === 0 ? parseTaskList(r.out) : null;
}

/** What each service's task runs, for the folders this install is set to. */
export function taskLaunchers(): { gotify: string; courier: string; watchdog: string } {
  const { gotify, courier } = deployDirs();
  return {
    gotify: joinPath(gotify, gotifyLauncher()),
    courier: joinPath(courier, courierLauncher()),
    watchdog: joinPath(joinPath(SCRIPT_DIR, "deploy"), IS_WIN ? "watchdog.ps1" : "watchdog.sh"),
  };
}

/** Off Windows: every PROMPIT unit, and this install's for each service with
 *  whether it is enabled (v12.12). `listed` false = the unit folder could not
 *  be read, which counts nothing, as an unreadable task list does. */
export async function linuxServices(): Promise<{
  listed: boolean; home: string | null;
  own: Record<UnitKind, string | null>; enabled: Record<UnitKind, boolean>; others: string[];
}> {
  const none = { gotify: null, courier: null, watchdog: null };
  const off = { gotify: false, courier: false, watchdog: false };
  const home = await userProfileDir();
  const units = home ? readPrompitUnits(home) : null;
  if (!units) return { listed: false, home, own: none, enabled: off, others: [] };
  const L = taskLaunchers();
  const own: Record<UnitKind, string | null> = { ...none };
  const enabled: Record<UnitKind, boolean> = { ...off };
  for (const k of ["gotify", "courier", "watchdog"] as UnitKind[]) {
    own[k] = ownedUnits(units, k, L[k], unitName(k, SCRIPT_DIR))[0] ?? null;
    // The watchdog is enabled through its timer; the others are the service itself.
    if (own[k]) enabled[k] = (await unitEnabled(own[k] + (k === "watchdog" ? ".timer" : ".service"))) === true;
  }
  return { listed: true, home, own, enabled, others: [...foreignUnits(units, "gotify", L.gotify), ...foreignUnits(units, "courier", L.courier)] };
}

export const TASK_BASES = { gotify: TASK_GOTIFY, courier: TASK_COURIER, watchdog: TASK_WATCHDOG } as const;

/** This install's task for one service, by name, or null. */
export function ownTask(tasks: SchedTask[], which: keyof typeof TASK_BASES): string | null {
  const base = TASK_BASES[which];
  return ownedTasks(tasks, base, taskLaunchers()[which], installTaskName(base))[0] ?? null;
}

export function newestGotifyZip(dir: string): { path: string; bytes: number } | null {
  let best: { path: string; bytes: number; mtime: number } | null = null;
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !/^gotify.*\.zip$/i.test(e.name)) continue;
      const st = statSafe(joinPath(dir, e.name));
      if (!st) continue;
      const m = st.mtime?.getTime() ?? 0;
      if (!best || m > best.mtime) best = { path: joinPath(dir, e.name), bytes: st.size, mtime: m };
    }
  } catch { /* no such folder */ }
  return best ? { path: best.path, bytes: best.bytes } : null;
}

export async function deployStatus(): Promise<Record<string, unknown>> {
  const signer = await import("./prompit_sign.ts");
  const integ = await signer.verify(SCRIPT_DIR);
  const { gotify, courier } = deployDirs();
  const gotifyExe = isFile(joinPath(gotify, gotifyExeName()));
  // Off Windows (v12.12): systemd units for the tasks, getent for the Prop
  // user, Tailscale's CLI by absolute path.
  const lin = IS_WIN ? null : await linuxServices();
  const [listening, tasks, userExists, ts, profile, sealDir] = await Promise.all([
    portListening(GOTIFY_PORT),
    listPrompitTasks(),
    IS_WIN ? runTool("net", ["user", PROP_USER], 10_000).then((r) => r.code === 0) : linuxUserExists(PROP_USER).then((x) => x === true),
    IS_WIN ? tailscaleWindows() : tailscaleLinux(),
    userProfileDir(),
    sealKeyDir(),
  ]);
  const sealPresent = sealDir ? isFile(joinPath(sealDir, signer.SEAL_KEY_NAME)) : false;
  const stateFile = joinPath(courier, "courier.state.json");
  const stateAge = (() => { const st = statSafe(stateFile); return st?.mtime ? Date.now() - st.mtime.getTime() : null; })();
  const downloads = profile ? joinPath(profile, "Downloads") : null;
  // Only a task that runs THIS install's launcher counts (v11.91). A listing
  // that could not be read counts nothing, and says so.
  const L = taskLaunchers();
  // Off Windows a unit counts only while it is enabled: that is "starts at login".
  const unit = (k: UnitKind) => lin && lin.enabled[k] ? lin.own[k] : null;
  const gotifyTask = lin ? unit("gotify") : tasks ? ownTask(tasks, "gotify") : null;
  const courierTask = lin ? unit("courier") : tasks ? ownTask(tasks, "courier") : null;
  const watchdogTask = lin ? unit("watchdog") : tasks ? ownTask(tasks, "watchdog") : null;
  const others = lin ? lin.others : tasks ? [...foreignTasks(tasks, TASK_GOTIFY, L.gotify), ...foreignTasks(tasks, TASK_COURIER, L.courier)] : [];
  return {
    install_dir: SCRIPT_DIR,
    // What the panel words its rows by (v12.12): Task Scheduler or systemd, .bat or .sh.
    os: Deno.build.os,
    launchers: { gotify: gotifyLauncher(), courier: courierLauncher() },
    signed: { status: integ.status, fingerprint: integ.fingerprint, checked: integ.checked, problems: integ.problems,
      key_beside: isFile(joinPath(SCRIPT_DIR, signer.KEY_NAME)), pinned: state().signing_fingerprint ?? null,
      // Where the key is kept and whether it is there (v11.23), so the row can
      // offer "sign" only when a sign would succeed.
      key_dir: state().deploy?.key_dir ?? null,
      key_found: resolveSignKey(state().deploy?.key_dir, SCRIPT_DIR, signer.KEY_NAME) !== null,
      // A verified release (v11.96): the files match a pinned key this machine
      // has never held and was never told where to find. A shipped install;
      // its updates arrive signed, so nothing here asks for a key.
      release: integ.status === "ok" && !!state().signing_fingerprint && !state().deploy?.key_dir &&
        resolveSignKey(undefined, SCRIPT_DIR, signer.KEY_NAME) === null },
    // The key a seal is checked against (v11.96), and where the operator's own
    // sealing key lives. `own` = the operator's sealing key is the pin.
    seal: { pin: sealPin(), own: !!state().seal_fingerprint, dir: sealDir, present: sealPresent,
      // The fingerprint of the key now in that folder (next version), so the row can tell "yours" from "another
      // install replaced it": only for an install with its own key, and only when there is a file to read.
      folder_fp: state().seal_fingerprint && sealPresent && sealDir ? await folderKeyFingerprint(joinPath(sealDir, signer.SEAL_KEY_NAME)) : null },
    gotify: { dir: gotify, exe: gotifyExe, launcher: isFile(joinPath(gotify, gotifyLauncher())), listening, port: GOTIFY_PORT,
      zip: downloads ? newestGotifyZip(downloads) : null, downloads },
    courier: { dir: courier, code: isFile(joinPath(courier, "courier.ts")), config: isFile(joinPath(courier, "courier.json")),
      alive: stateAge !== null && stateAge < COURIER_STALE_MS, state_age_ms: stateAge, alerts_file: isFile(ALERTS_FILE),
      source: isFile(joinPath(joinPath(SCRIPT_DIR, "courier"), "courier.ts")),
      // v12.29 (the bug sweep): whether the courier's code on disk is PROMPIT's own, and whether the
      // running courier runs it (its report's code_sha). "set up" showed only while courier.ts was
      // missing, so an installed courier could never be updated from here.
      ...courierCodeStatus(courier),
      // 25 November 2026: why an update waits for the operator (it names the addresses), or null when none waits.
      update_waits: courierUpdateWaiting(),
      // v12.34: the courier's own report asks for a restart (its permission line grants less than its
      // settings need), so the row can offer one.
      restart_needed: (readCourierStatus(courier)?.discord as Record<string, unknown> | undefined)?.restart_needed === true,
      // v12.27: what the courier's own report says is wrong with courier.json (a line number, never
      // the file's text; PROMPIT still never reads that file).
      problem: courierProblem(readCourierStatus(courier), stateAge !== null && stateAge < COURIER_STALE_MS) },
    autostart: { gotify: !!gotifyTask, courier: !!courierTask, gotify_task: gotifyTask, courier_task: courierTask,
      others, listed: lin ? lin.listed : tasks !== null },
    butler_user: { name: PROP_USER, exists: userExists },
    watchdog: { registered: !!watchdogTask, task: watchdogTask },
    tailscale: ts,
  };
}

/** Audit S2: what `where` is asked for Tailscale's CLI. `$PATH:` searches only the folders on PATH (a bare name also
 *  searches the current folder first, which is PROMPIT's own), and the .exe only (a bare name also matches .bat and .cmd). */
export const TAILSCALE_WHERE_ARGS = ["$PATH:tailscale.exe"];

/** The first line of `where`'s answer when it is a full path to tailscale.exe, else null. Pure. */
export function tailscaleWherePath(out: string): string | null {
  const first = out.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return /^(?:[A-Za-z]:\\|\\\\)[^"*?<>|]*\\tailscale\.exe$/i.test(first) ? first : null;
}

/** Tailscale's CLI on Windows, and this machine's Tailscale address when signed in. */
async function tailscaleWindows(): Promise<{ installed: boolean; ip: string | null }> {
  const tsWhere = await runTool("where", TAILSCALE_WHERE_ARGS, 5_000);
  let tailscaleIp: string | null = null;
  const tsPath = tsWhere.code === 0 ? tailscaleWherePath(tsWhere.out) : null;
  if (tsPath) {
    // Audit S2: the very program `where` found on PATH, not a second search by name.
    const ip = await runTool(tsPath, ["ip", "-4"], 8_000);
    tailscaleIp = ip.code === 0 ? ip.out.trim().split(/\r?\n/)[0] || null : null;
  }
  return { installed: !!tsPath, ip: tailscaleIp };
}

/** The shelf's status for the LIBRARY panel (v11.88), which took it over from
 *  DEPLOY. A read: it verifies the seal and lists the folder, and changes nothing. */
export async function shelfStatusEndpoint(): Promise<Response> {
  return json({ ok: true, shelf: await shelfStatus() });
}

/* ---- the sealing key (v11.96) ----------------------------------------------
 * A seal (the rules, a tool, the library shelf) is checked against ONE key,
 * `sealPin()`: the operator's own sealing key once there is one, else the
 * install's signing key. A shipped install is pinned to its publisher's
 * release key, which its user never holds, so without a key of their own they
 * could never seal anything. The sealing key is made the first time it is
 * needed, after the operator confirms, in a folder of theirs outside every
 * install and every project, and is never made where the operator's own
 * signing key already serves: that would retire every seal they have.
 */
let sealKeyDirOverride: string | null = null;
/** The suite points the sealing key at its own folder, as it does the shelf. */
export function setSealKeyDirForTest(dir: string | null): void { sealKeyDirOverride = dir; }

/** Where the operator's own sealing key lives: %APPDATA%\PROMPIT\seal on
 *  Windows, ~/.config/prompit/seal elsewhere. Read through readEnvVar, the one
 *  reader of a variable the launch did not grant (v11.98; echoing %APPDATA% through
 *  cmd failed on a name holding & ( ) % and garbled a non-ASCII one). Null when no such
 *  folder can be named safely: not absolute, inside the install, or with a
 *  comma a permission flag would split on. */
export async function sealKeyDir(): Promise<string | null> {
  let base: string | null = sealKeyDirOverride;
  if (!base) {
    if (IS_WIN) {
      const p = await readEnvVar("APPDATA");
      base = p ? joinPath(joinPath(p, "PROMPIT"), "seal") : null;
    } else {
      const p = await userProfileDir();
      base = p ? joinPath(joinPath(joinPath(p, ".config"), "prompit"), "seal") : null;
    }
  }
  if (!base || !isAbsolutePath(base) || base.includes(",")) return null;
  const inst = normAbs(SCRIPT_DIR).toLowerCase(), b = normAbs(base).toLowerCase();
  if (b === inst || b.startsWith(inst + "\\") || b.startsWith(inst + "/")) return null;
  return base;
}

/** A key file's fingerprint, read by a child that may read that one folder. */
async function childKeyFingerprint(keyPath: string): Promise<string | null> {
  const folder = keyPath.replace(/[\\/][^\\/]+$/, "");
  const r = await runTool(Deno.execPath(), ["run", `--allow-read=${SCRIPT_DIR},${folder}`, "prompit_sign.ts", "keyfp", keyPath], 30_000, SCRIPT_DIR);
  if (r.code !== 0) return null;
  try {
    const fp = (JSON.parse(r.out.trim().split(/\r?\n/).pop() ?? "") as { fingerprint?: unknown }).fingerprint;
    return typeof fp === "string" && SEAL_FP_RE.test(fp) ? fp : null;
  } catch { return null; }
}

export type SealKeyChoice =
  | { key: string; own: boolean }
  | { error: string; needs_key_dir?: true; needs_seal_key?: true; seal_dir?: string };

/** Which key a seal is made with, or why none can be used. The refusals name
 *  the panel and the button, because SEAL is pressed in LIBRARY (v11.91). */
export async function sealKeyChoice(installDir: string = SCRIPT_DIR): Promise<SealKeyChoice> {
  const st = state();
  const signer = await import("./prompit_sign.ts");
  if (st.seal_fingerprint) {
    const dir = await sealKeyDir();
    const p = dir ? joinPath(dir, signer.SEAL_KEY_NAME) : null;
    if (!p || !isFile(p)) return { error: `Your sealing key (${st.seal_fingerprint}) is not in ${dir ?? "your user folder"}. Put it back there to seal; seals already made with it still hold.` };
    const fp = await childKeyFingerprint(p);
    if (fp !== st.seal_fingerprint) return { error: `The key in ${dir} (${fp ?? "unreadable"}) is not the sealing key this install trusts (${st.seal_fingerprint}), so nothing sealed with it would be served. Put your own sealing key back.` };
    return { key: p, own: true };
  }
  if (!st.signing_fingerprint) return { error: "Sign this install first: open DEPLOY and press \"sign this install\". A seal is only trusted once the install itself is." };
  const install = resolveSignKey(st.deploy?.key_dir, installDir, signer.KEY_NAME);
  if (install) return { key: install, own: false };
  // The operator keeps their signing key somewhere they told PROMPIT about,
  // and it is not there now (a USB stick that is out). A new key here would
  // retire every seal they made with it, so the answer is to bring it back.
  if (st.deploy?.key_dir) return { error: "The signing key is not where PROMPIT looks. Open DEPLOY and press \"key folder…\", or plug in the drive you keep it on.", needs_key_dir: true };
  const dir = await sealKeyDir();
  if (!dir) return { error: "PROMPIT could not find a folder of yours to keep a sealing key in, so it cannot seal." };
  return { error: "Sealing needs a key of your own. PROMPIT can make one now, in a folder of yours, and use it for every seal from here on.", needs_seal_key: true, seal_dir: dir };
}

/** Make the operator's own sealing key, or adopt the one already in their
 *  folder, and pin it. Only where `sealKeyChoice` asks for one: never beside a
 *  signing key the operator holds. The key is made by a child that may write
 *  only that folder; the server keeps the fingerprint. */
export async function makeSealKey(installDir: string = SCRIPT_DIR, auditAs = "_install"): Promise<{ fingerprint: string; made: boolean; dir: string } | { error: string }> {
  const choice = await sealKeyChoice(installDir);
  if (!("error" in choice) || !choice.needs_seal_key || !choice.seal_dir) {
    return { error: "error" in choice ? choice.error : "This install already has a key for seals." };
  }
  const dir = choice.seal_dir;
  try { Deno.mkdirSync(dir, { recursive: true }); } catch (e) { return { error: `could not make ${dir}: ${(e as Error).message}` }; }
  const r = await runTool(Deno.execPath(), ["run", `--allow-read=${SCRIPT_DIR},${dir}`, `--allow-write=${dir}`, "prompit_sign.ts", "sealkey", dir], 30_000, SCRIPT_DIR);
  if (r.code !== 0) return { error: `the sealing key could not be made: ${(r.err || r.out).slice(0, 300)}` };
  let out: { made?: unknown; fingerprint?: unknown };
  try { out = JSON.parse(r.out.trim().split(/\r?\n/).pop() ?? ""); } catch { return { error: "the sealing key gave no readable answer" }; }
  const fp = typeof out.fingerprint === "string" && SEAL_FP_RE.test(out.fingerprint) ? out.fingerprint : null;
  if (!fp) return { error: "the sealing key gave no fingerprint" };
  const made = out.made === true;
  mutateState((s) => { s.seal_fingerprint = fp; });
  loopAudit(auditAs, "seal-key", `${made ? "made" : "adopted"} the sealing key in ${dir}, key ${fp}; seals are checked against it from now on`);
  return { fingerprint: fp, made, dir };
}

/** DEPLOY's "make my sealing key" (v11.96). */
export async function deploySealKeyEndpoint(): Promise<Response> {
  const m = await makeSealKey();
  if ("error" in m) return json({ error: m.error }, 409);
  return json({ ok: true, ...m });
}

/* ---- changing the sealing key (next version) -------------------------------
 * Until now a pinned sealing key could never be changed: a stolen or lost one
 * stayed the only key seals were checked against. "replace key" makes a new
 * one (the old file moved aside, never deleted), and "trust this key" lets a
 * second install for the same user adopt the key the first one made. Either
 * way every seal made under the old key is then refused, and is LISTED, never
 * re-sealed in bulk: a stolen key may have sealed something that is not the
 * operator's, and only the operator looking at each one can tell.
 */

/** The fingerprint of the key file in the sealing folder, for the DEPLOY row. The status asks on every load, so a
 *  child reads the file again only when its time or size changed; the endpoints below always read it afresh. */
let folderFpCache: { path: string; mtime: number; size: number; fp: string | null } | null = null;
export async function folderKeyFingerprint(keyPath: string): Promise<string | null> {
  const st = statSafe(keyPath);
  if (!st || !st.isFile) return null;
  const mtime = st.mtime?.getTime() ?? 0;
  const c = folderFpCache;
  if (c && c.path === keyPath && c.mtime === mtime && c.size === st.size) return c.fp;
  const fp = await childKeyFingerprint(keyPath);
  folderFpCache = { path: keyPath, mtime, size: st.size, fp };
  return fp;
}

/** One seal that has to be made again after a key change: where it is, and how to seal it. `command` is null for the
 *  shelf, which LIBRARY's SEAL button seals. Text for the operator to read and run; PROMPIT never runs it. */
export interface SealToRedo { kind: "shelf" | "tool" | "rules"; name: string; path: string; command: string | null }

/** The command to seal one thing again, for the operator to paste (v12.93, review). A registered folder may have any name, and
 *  inside double quotes a shell still acts on these characters, so such a path gets words instead of a command. Pure. */
export function sealCommand(verb: "tool" | "seal", target: string, keyPath: string): string {
  const acts = /["$`%!\r\n]/;
  if (acts.test(target) || acts.test(keyPath)) return `(no command to paste: this path has a character a shell would act on. Seal it by hand, as the manual's Sealing section says: ${target})`;
  return `deno run --allow-read --allow-write prompit_sign.ts ${verb} "${target}" "${keyPath}"`;
}

/** Every seal this install uses that was made by the key `fp`: the library shelf, each tool, each project's rules.
 *  A seal is counted by the key that made it, whether or not its file changed since. */
export async function sealsUnderKey(fp: string, keyPath: string): Promise<SealToRedo[]> {
  const signer = await import("./prompit_sign.ts");
  const { TOOLS_DIR, TOOL_NAME_RE } = await import("./prompit_tools.ts");
  const { projectRulesPath } = await import("./prompit_rules.ts");
  const madeBy = async (file: string) => (await signer.verifySeal(file, fp)).fingerprint === fp;
  const out: SealToRedo[] = [];
  const shelf = joinPath(SHELF_DIR, signer.SHELF_MANIFEST);
  if (isFile(shelf) && await madeBy(shelf)) out.push({ kind: "shelf", name: "library shelf", path: SHELF_DIR, command: null });
  if (isDir(TOOLS_DIR)) {
    const names: string[] = [];
    try { for (const e of Deno.readDirSync(TOOLS_DIR)) if (e.isDirectory && TOOL_NAME_RE.test(e.name)) names.push(e.name); } catch { /* unreadable: nothing listed */ }
    for (const name of names.sort()) {
      const dir = joinPath(TOOLS_DIR, name);
      const file = joinPath(dir, "tool.json");
      if (isFile(file) && await madeBy(file)) out.push({ kind: "tool", name, path: dir, command: sealCommand("tool", dir, keyPath) });
    }
  }
  for (const [name, root] of Object.entries(state().projects ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (typeof root !== "string" || !isDir(root)) continue;
    const file = projectRulesPath(root);
    if (file && await madeBy(file)) out.push({ kind: "rules", name, path: file, command: sealCommand("seal", root, keyPath) });
  }
  return out;
}

/** One key change at a time: two presses must not race each other's rename and pin. */
let sealKeyBusy = false;

const RETIRED_SEAL_RE = /^prompit_seal\.\d{8}T\d{6}Z\.retired\.key$/;

/** "replace key": a new sealing key in the operator's folder, made by a child that may write only that folder, and
 *  pinned. Only for an install whose seals use a key of its own; one whose seals use the signing key changes that key
 *  instead (manual, 9i). */
export async function replaceOwnSealKey(auditAs = "_install"): Promise<{ fingerprint: string; old: string; retired: string | null; dir: string; reseal: SealToRedo[] } | { error: string }> {
  if (sealKeyBusy) return { error: "A sealing key change is already running." };
  sealKeyBusy = true;
  try {
    const old = state().seal_fingerprint ?? null;
    if (!old) return { error: "This install has no sealing key of its own: its seals use your signing key. Change that key as the manual's section 9i says." };
    const dir = await sealKeyDir();
    if (!dir) return { error: "PROMPIT could not find the folder your sealing key lives in, so it cannot make a new one." };
    try { Deno.mkdirSync(dir, { recursive: true }); } catch (e) { return { error: `could not make ${dir}: ${(e as Error).message}` }; }
    const signer = await import("./prompit_sign.ts");
    const r = await runTool(Deno.execPath(), ["run", `--allow-read=${SCRIPT_DIR},${dir}`, `--allow-write=${dir}`, "prompit_sign.ts", "sealkey-replace", dir], 30_000, SCRIPT_DIR);
    folderFpCache = null;
    if (r.code !== 0) return { error: `no new sealing key was made: ${(r.err || r.out).slice(0, 300)}` };
    let o: { fingerprint?: unknown; retired?: unknown };
    try { o = JSON.parse(r.out.trim().split(/\r?\n/).pop() ?? ""); } catch { return { error: "the new sealing key gave no readable answer, so this install still trusts the old one. The Sealing key row now shows what is in the folder." }; }
    const fp = typeof o.fingerprint === "string" && SEAL_FP_RE.test(o.fingerprint) ? o.fingerprint : null;
    if (!fp) return { error: "the new sealing key gave no fingerprint, so this install still trusts the old one. The Sealing key row now shows what is in the folder." };
    const retired = typeof o.retired === "string" && RETIRED_SEAL_RE.test(o.retired) ? o.retired : null;
    mutateState((s) => { s.seal_fingerprint = fp; });
    await refreshShelf();
    loopAudit(auditAs, "seal-key", `replaced the sealing key in ${dir}: ${old} -> ${fp}; ${retired ? `the old key file is now ${retired}` : "there was no old key file"}; seals made with the old key are refused until sealed again`);
    return { fingerprint: fp, old, retired, dir, reseal: await sealsUnderKey(old, joinPath(dir, signer.SEAL_KEY_NAME)) };
  } finally { sealKeyBusy = false; }
}

/** "trust this key": adopt the sealing key now in the operator's folder, when it is not the one this install pinned
 *  (another install for the same user replaced it). `expect` is the fingerprint the operator was shown and agreed to;
 *  a different key found there now is refused, so what is pinned is exactly what was confirmed. */
export async function trustFolderSealKey(expect: unknown, auditAs = "_install"): Promise<{ fingerprint: string; old: string; dir: string; reseal: SealToRedo[] } | { error: string }> {
  if (sealKeyBusy) return { error: "A sealing key change is already running." };
  sealKeyBusy = true;
  try {
    const old = state().seal_fingerprint ?? null;
    if (!old) return { error: "This install has no sealing key of its own to change." };
    if (typeof expect !== "string" || !SEAL_FP_RE.test(expect)) return { error: "Name the key to trust by its fingerprint." };
    const dir = await sealKeyDir();
    const signer = await import("./prompit_sign.ts");
    const p = dir ? joinPath(dir, signer.SEAL_KEY_NAME) : null;
    if (!dir || !p || !isFile(p)) return { error: `There is no sealing key in ${dir ?? "your user folder"} to trust.` };
    const fp = await childKeyFingerprint(p);
    folderFpCache = null;
    if (!fp) return { error: `The file in ${dir} is not a key PROMPIT can read. Nothing was changed.` };
    if (fp === old) return { error: "This install already trusts that key." };
    if (fp !== expect) return { error: `The key in ${dir} is now ${fp}, not the ${expect} you were shown. Nothing was changed; look at it again.` };
    mutateState((s) => { s.seal_fingerprint = fp; });
    await refreshShelf();
    loopAudit(auditAs, "seal-key", `trusted the sealing key now in ${dir}: ${old} -> ${fp}; seals made with the old key are refused until sealed again`);
    return { fingerprint: fp, old, dir, reseal: await sealsUnderKey(old, p) };
  } finally { sealKeyBusy = false; }
}

/** DEPLOY's "replace key" (next version). */
export async function deploySealKeyReplaceEndpoint(): Promise<Response> {
  const m = await replaceOwnSealKey();
  if ("error" in m) return json({ error: m.error }, 409);
  return json({ ok: true, ...m });
}

/** DEPLOY's "trust this key" (next version): `{ fingerprint }` is the one the operator was shown. */
export async function deploySealKeyTrustEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
  const m = await trustFolderSealKey(body && typeof body === "object" ? body.fingerprint : undefined);
  if ("error" in m) return json({ error: m.error }, 409);
  return json({ ok: true, ...m });
}

/** Seal the library shelf (v11.81), the way "sign" signs the install: a
 *  separate prompit_sign.ts process reads the key and writes only the shelf
 *  folder, so the server never holds the private key. The key is the one
 *  `sealKeyChoice` names; `{ make_seal_key: true }` makes the operator's own
 *  first when the choice asks for one (the LIBRARY panel confirms before). */
export async function deployShelfSealEndpoint(req?: Request): Promise<Response> {
  const body = req ? await req.json().catch(() => ({} as Record<string, unknown>)) : {} as Record<string, unknown>;
  if (!isDir(SHELF_DIR)) return json({ error: `The shelf folder does not exist yet. Press "open shelf folder", put the library files in it, then seal.` }, 409);
  let choice = await sealKeyChoice();
  if ("error" in choice && choice.needs_seal_key && body.make_seal_key === true) {
    const m = await makeSealKey();
    if ("error" in m) return json({ error: m.error }, 409);
    choice = await sealKeyChoice();
  }
  if ("error" in choice) {
    return json({ error: choice.error, ...(choice.needs_key_dir ? { needs_key_dir: true } : {}), ...(choice.needs_seal_key ? { needs_seal_key: true, seal_dir: choice.seal_dir } : {}) }, 409);
  }
  const keyPath = choice.key;
  const keyFolder = keyPath.replace(/[\\/][^\\/]+$/, "");
  const s = await runTool(Deno.execPath(), ["run", `--allow-read=${SCRIPT_DIR},${SHELF_DIR},${keyFolder}`, `--allow-write=${SHELF_DIR}`, "prompit_sign.ts", "shelf", SHELF_DIR, keyPath], 60_000, SCRIPT_DIR);
  if (s.code !== 0) return json({ error: `seal failed: ${(s.err || s.out).slice(0, 300)}` }, 500);
  let r: { files: Record<string, string>; skipped: { name: string; why: string }[]; fingerprint: string };
  try { r = JSON.parse(s.out.trim().split(/\r?\n/).pop() ?? ""); } catch { return json({ error: "the seal produced no readable result" }, 500); }
  const served = await refreshShelf();
  const names = Object.keys(r.files);
  loopAudit("_install", "shelf-sealed", `${names.length} file(s)${names.length ? ": " + names.join(", ") : ""}; key ${r.fingerprint}${r.skipped.length ? `; left out: ${r.skipped.map((x) => `${x.name} (${x.why})`).join("; ")}` : ""}`);
  return json({ ok: true, sealed: names, served, skipped: r.skipped, problem: shelfProblem });
}

/** Windows' own bsdtar, by ABSOLUTE path. A bare "tar" resolves through
 *  PATH, and a machine with Git installed can put GNU tar first — which
 *  reads "C:\..." as a remote host named C and fails with "Cannot connect".
 *  Measured here. bsdtar handles Windows paths and zip files natively. */
export function windowsTar(): string {
  return joinPath(joinPath(systemRoot() ?? "C:\\Windows", "System32"), "tar.exe");
}

/** Zip entries that could land outside the target folder. bsdtar refuses
 *  these itself; this is the explicit check in front of it, so the refusal
 *  is PROMPIT's and named. */
export function zipEntriesUnsafe(listing: string): string[] {
  return listing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .filter((e) => /^([A-Za-z]:|[\\/])/.test(e) || e.split(/[\\/]/).some((seg) => seg === ".."));
}

export function gotifyLauncherText(): string {
  return [
    "@echo off",
    "REM Start Gotify for PROMPIT. Written by the DEPLOY panel.",
    "REM Gotify 3.x reads ENVIRONMENT VARIABLES, not config.yml - a config file beside",
    "REM the exe is silently ignored and the server comes up on port 80. Always start",
    "REM it with this file.",
    'cd /d "%~dp0"',
    `set GOTIFY_SERVER_PORT=${GOTIFY_PORT}`,
    "REM Empty = every interface, so a phone on the same network can reach it. This is",
    "REM Gotify's own exception; PROMPIT still binds 127.0.0.1 and makes no calls.",
    "set GOTIFY_SERVER_LISTENADDR=",
    "set GOTIFY_DATABASE_DIALECT=sqlite3",
    "set GOTIFY_DATABASE_CONNECTION=data/gotify.db",
    "set GOTIFY_UPLOADEDIMAGESDIR=data/images",
    "set GOTIFY_PLUGINSDIR=data/plugins",
    "set GOTIFY_REGISTRATION=false",
    "set GOTIFY_DEFAULTUSER_NAME=admin",
    "set GOTIFY_DEFAULTUSER_PASS=admin",
    "set GOTIFY_PASSSTRENGTH=10",
    "set GOTIFY_SERVER_SSL_ENABLED=false",
    `echo Gotify on http://localhost:${GOTIFY_PORT}  (close this window to stop)`,
    `${GOTIFY_EXE} serve`,
    "pause",
    "",
  ].join("\r\n");
}

/** The courier's launcher with its `set` lines pointed at THIS install, THIS
 *  Gotify and, since v11.91, the Deno this install runs on. Pure over the
 *  text. `deno` null leaves the launcher's own line, which finds deno on PATH. */
/* ------------------------------ connectors (v12.6) ------------------------------
 *
 * The courier is the one process that may reach a connector's host, and what
 * it may reach is decided HERE, from the operator's settings, never by hand:
 * its run line is generated. With no connector on, the line is exactly the
 * one courier/courier.bat ships, so an untouched install reads as PROMPIT's
 * own; a line that is neither that nor the last one PROMPIT generated was
 * edited by someone, and Apply stops rather than drop what they added.
 */

/** Discord's API host, the only one the Discord connector needs. */
export const DISCORD_NET_HOST = "discord.com:443";

/** The courier's run line for these extra outbox folders and hosts. v12.69 (S14): with `--allow-import=127.0.0.1:1`, as
 *  every sandboxed child and the secret-entry window have it. Deno gates a module FETCH apart from `--allow-net`, behind
 *  an allowlist of public hosts that is on by default; the courier imports only its own files, so it loses nothing, and
 *  an import from anywhere else is refused instead of fetched. */
export function courierRunLine(extra: { folders: string[]; net: string[] }): string {
  const f = extra.folders.map((p) => `,"${p}"`).join("");
  const n = extra.net.map((h) => `,${h}`).join("");
  return `"%DENO%" run --no-prompt --allow-import=127.0.0.1:1 --no-npm --allow-read="%PROMPIT_LOOP%","%~dp0."${f} --allow-write="%~dp0."${f} --allow-net=%GOTIFY%${n} courier.ts`;
}

/** v12.69 (S14): the run line courier.bat shipped with until v12.68, without the import flag. An install that still
 *  carries it is PROMPIT's own, not hand-edited: Save & apply and update code replace it like the shipped one. */
export const COURIER_RUN_LINE_BEFORE_1269 = `"%DENO%" run --no-prompt --allow-read="%PROMPIT_LOOP%","%~dp0." --allow-write="%~dp0." --allow-net=%GOTIFY% courier.ts`;
/** v12.75 (review N3): the run line shipped from v12.69 to v12.74, without `--no-npm`. Deno fetches an `npm:` import past
 *  every other flag the line has (measured in v12.69, S13); the courier imports none, so it loses nothing. A launcher still
 *  carrying this line is PROMPIT's own, as the one before it. */
export const COURIER_RUN_LINE_BEFORE_1275 = `"%DENO%" run --no-prompt --allow-import=127.0.0.1:1 --allow-read="%PROMPIT_LOOP%","%~dp0." --allow-write="%~dp0." --allow-net=%GOTIFY% courier.ts`;

/** What the settings mean for the courier: connectors.json's contents, the
 *  run line's extras, and the projects that cannot be routed (a folder whose
 *  path cmd would read as syntax is refused by deployPathRefusal, the one
 *  owner). Pure: `keyOf` maps a project name to its grant key. */
export function connectorsPlan(conn: ConnectorsState | null | undefined, projects: Record<string, string>, keyOf: (name: string) => string): {
  file: Record<string, unknown>; folders: string[]; net: string[]; refused: { project: string; why: string }[];
} {
  const discord = conn?.discord ?? { enabled: false, destinations: [], mine_daily_cap: CONNECTOR_MINE_CAP_DEFAULT };
  const routes: { project: string; outbox: string; allow: string[] }[] = [];
  const refused: { project: string; why: string }[] = [];
  // v12.30: the folders a Prop channel's messages are written into, one per project read into.
  const inboxes: string[] = [];
  const sorted = Object.entries(projects).sort(([a], [b]) => a.localeCompare(b));
  if (discord.enabled) {
    for (const [name, root] of sorted) {
      const allow = conn?.grants[keyOf(name)] ?? [];
      if (!allow.length) continue;
      const outbox = joinPath(root, "outbox");
      const why = deployPathRefusal(outbox);
      if (why) { refused.push({ project: name, why }); continue; }
      routes.push({ project: name, outbox, allow });
    }
  }
  // v12.30: what the courier needs of each destination. A webhook stays { name, mine }, exactly as
  // before. A bot channel carries its channel ID, and its read settings when it is read: the project
  // by NAME (for the courier's messages) and, in Prop mode, the one folder it may write into. A read
  // whose project is gone, or whose folder cmd could not quote, is left out and said.
  const destinations = discord.destinations.map((d) => {
    // v12.36: approval switched off for the destination marked as the operator's, said to the courier here.
    if (d.kind !== "bot") return { name: d.name, mine: d.mine, ...(d.auto_send ? { auto_send: true } : {}) };
    const out: Record<string, unknown> = { name: d.name, mine: d.mine, kind: "bot", channel: d.channel, ...(d.auto_send ? { auto_send: true } : {}) };
    const r = d.read;
    if (!r) return out;
    const hit = sorted.find(([name]) => keyOf(name) === r.project);
    if (!hit) { refused.push({ project: d.name, why: "the project it reads into is not registered any more" }); return out; }
    const [name, root] = hit;
    const read: Record<string, unknown> = { mode: r.mode, project: name, allow_from: r.allow_from, per_author_hour: r.per_author_hour, daily_files: r.daily_files, reply_daily_cap: r.reply_daily_cap };
    // v12.34: a support channel answered in private; an issue desk taking tickets in private.
    if ((r.mode === "support" || r.mode === "issues") && r.private) read.private = true;
    // An issue desk's own limits. Its tickets go to the courier's own issues-in/, so no folder is granted for it.
    if (r.mode === "issues") Object.assign(read, { per_author_day: r.per_author_day, follow_ups: r.follow_ups, min_account_days: r.min_account_days, shots_per_ticket: r.shots_per_ticket, ...(r.screenshots ? { screenshots: true } : {}), ...(r.questions_to ? { questions_to: r.questions_to } : {}) });
    // v12.44: a hall's members by NAME and address (the courier puts the address in front of each member's post), and the
    // operator's rule for PROMPIT's answers. Its messages go to the courier's own hall-in/, so no folder is granted for it.
    if (r.mode === "hall") {
      const members: { address: string; project: string }[] = [];
      for (const m of r.members ?? []) {
        const mh = sorted.find(([n]) => keyOf(n) === m.project);
        if (!mh) { refused.push({ project: d.name, why: `the project @${m.address} reaches is not registered any more` }); continue; }
        members.push({ address: m.address, project: mh[0] });
      }
      if (!members.length) { refused.push({ project: d.name, why: "none of its Props' projects is registered any more" }); return out; }
      read.members = members;
      if (r.answers_auto) read.answers_auto = true;
    }
    if (r.mode === "butler") {
      const inbox = joinPath(joinPath(root, "inbox"), "discord");
      const why = deployPathRefusal(inbox);
      if (why) { refused.push({ project: name, why }); return out; }
      read.inbox = inbox;
      if (discord.enabled) inboxes.push(inbox);
    }
    out.read = read;
    return out;
  });
  // v12.50: Telegram, a private channel to the Props. The courier is told its members by NAME with their outbox (it
  // delivers a member's approved `telegram` requests from there and files the receipt beside them), the default, who is
  // read, and the operator's rule. Its messages go to the courier's own telegram-in/, which PROMPIT routes into each
  // member's inbox/telegram/; so no inbox folder is granted for it. Off, or with nobody to read: no section, no host.
  const tg = conn?.telegram;
  let telegram: Record<string, unknown> | null = null;
  const tgOutboxes: string[] = [];
  if (tg && tg.enabled) {
    const members: { address: string; project: string; outbox: string }[] = [];
    for (const m of tg.members) {
      const hit = sorted.find(([n]) => keyOf(n) === m.project);
      if (!hit) { refused.push({ project: "telegram", why: `the project @${m.address} reaches is not registered any more` }); continue; }
      const outbox = joinPath(hit[1], "outbox");
      const why = deployPathRefusal(outbox);
      if (why) { refused.push({ project: hit[0], why }); continue; }
      members.push({ address: m.address, project: hit[0], outbox });
      tgOutboxes.push(outbox);
    }
    // A default whose project is gone: the first Prop still there takes its place, and that is said.
    const dfltHit = sorted.find(([n]) => keyOf(n) === tg.project);
    if (members.length) {
      if (!dfltHit) refused.push({ project: "telegram", why: `the default Prop's project is not registered any more, so @${members[0].address} is told it is the default` });
      telegram = { enabled: true, allow_ids: tg.allow_ids, members, default: dfltHit ? dfltHit[0] : members[0].project, daily_cap: tg.daily_cap, ...(tg.auto_send ? { auto_send: true } : {}),
        // v12.53: images, only when the operator switched them on. No host is added: a photo comes from Telegram's own.
        ...(tg.images ? { images: true } : {}),
        // v12.70: receipts and status lines, only when the operator switched them on.
        ...(tg.progress ? { progress: true } : {}),
        // v12.85: videos out, only when the operator switched them on. No host: they go to Telegram's own.
        ...(tg.videos ? { videos: true } : {}),
        // Files: a Prop's file out with a reply, only when the operator switched Files on. No host: Telegram's own.
        ...(tg.files ? { files: true } : {}),
        // v12.50 hardening (B4): the pairing code and its expiry when pairing is open. Who may COMMAND is PROMPIT's to decide,
        // so the courier is never told it. Omitted once pairing is closed.
        ...(tg.pair_code ? { pair_code: tg.pair_code, ...(tg.pair_until ? { pair_until: tg.pair_until } : {}) } : {}) };
    } else refused.push({ project: "telegram", why: "none of its Props' projects is registered any more" });
  }
  // Slack, as Telegram: the courier is told its Props by NAME with their outbox, the default, who is read, the rule and its
  // cap. Its messages go to the courier's own slack-in/, which PROMPIT routes into each member's inbox/slack/. Off, or with
  // nobody to read: no section, no host.
  const sl = conn?.slack;
  let slack: Record<string, unknown> | null = null;
  const slOutboxes: string[] = [];
  if (sl && sl.enabled && sl.allow_ids.length) {
    const members: { address: string; project: string; outbox: string }[] = [];
    for (const m of sl.members) {
      const hit = sorted.find(([n]) => keyOf(n) === m.project);
      if (!hit) { refused.push({ project: "slack", why: `the project @${m.address} reaches is not registered any more` }); continue; }
      const outbox = joinPath(hit[1], "outbox");
      const why = deployPathRefusal(outbox);
      if (why) { refused.push({ project: hit[0], why }); continue; }
      members.push({ address: m.address, project: hit[0], outbox });
      slOutboxes.push(outbox);
    }
    const dfltHit = sorted.find(([n]) => keyOf(n) === sl.project);
    if (members.length) {
      if (!dfltHit) refused.push({ project: "slack", why: `the default Prop's project is not registered any more, so @${members[0].address} is told it is the default` });
      slack = { enabled: true, allow_ids: sl.allow_ids, members, default: dfltHit ? dfltHit[0] : members[0].project, daily_cap: sl.daily_cap, ...(sl.auto_send ? { auto_send: true } : {}),
        // The seen mark and status lines, only when the operator switched them on. No host: they go to slack.com.
        ...(sl.progress ? { progress: true } : {}) };
    } else refused.push({ project: "slack", why: "none of its Props' projects is registered any more" });
  }
  // v12.50: Email. The courier is told the account's address (never its password), the operator's own addresses, the Props
  // by NAME with their outbox, the default, and the support limits it enforces itself (questions written per day, automatic
  // answers per day). PROMPIT routes instructions from the courier's email-in/ and keeps the support queue; so no project
  // inbox is granted for it. Off, or with nothing left to do: no section, no hosts.
  const em = conn?.email;
  let email: Record<string, unknown> | null = null;
  const emOutboxes: string[] = [];
  // The outboxes the courier may reach: only those of the Props it is told, never one it would not use.
  let emFolders: string[] = [];
  if (em && em.enabled) {
    const members: { address: string; project: string; outbox: string }[] = [];
    for (const m of em.members) {
      const hit = sorted.find(([n]) => keyOf(n) === m.project);
      if (!hit) { refused.push({ project: "email", why: `the project @${m.address} reaches is not registered any more` }); continue; }
      const outbox = joinPath(hit[1], "outbox");
      const why = deployPathRefusal(outbox);
      if (why) { refused.push({ project: hit[0], why }); continue; }
      members.push({ address: m.address, project: hit[0], outbox });
      emOutboxes.push(outbox);
    }
    const dfltHit = sorted.find(([n]) => keyOf(n) === em.project);
    if (members.length && !dfltHit) refused.push({ project: "email", why: `the default Prop's project is not registered any more, so @${members[0].address} is told it is the default` });
    const supHit = em.support ? sorted.find(([n]) => keyOf(n) === em.support!.project) : undefined;
    if (em.support && !supHit) refused.push({ project: "email", why: "the support project is not registered any more, so support by email is off" });
    const props = members.length > 0 && em.mine.length > 0;
    if (props) emFolders = emOutboxes;
    if (props || supHit) {
      email = {
        enabled: true, address: em.address, mine: em.mine, members: props ? members : [], default: props ? (dfltHit ? dfltHit[0] : members[0].project) : "",
        daily_cap: em.daily_cap, ...(em.auto_send ? { auto_send: true } : {}),
        // v12.53: images, only with Props (the operator's own mail); never for support. They ride inside the mail itself.
        ...(em.images && props ? { images: true } : {}),
        // v12.85: a Prop's video out, only with Props: it goes only to the operator's own addresses.
        ...(em.videos && props ? { videos: true } : {}),
        // Files: a Prop's file out, only with Props: it goes only to the operator's own addresses.
        ...(em.files && props ? { files: true } : {}),
        ...(supHit && em.support ? { support: { daily_in: em.support.daily_in, reply_daily_cap: em.support.reply_daily_cap } } : {}),
      };
    } else refused.push({ project: "email", why: "none of its Props' projects, nor its support project, is registered any more" });
  }
  return {
    file: {
      "//": "Written by PROMPIT (DEPLOY, Connectors). No secrets here: each destination's webhook address goes in courier.json under discord_webhooks, and the bot's token under discord_bot_token, which PROMPIT never reads.",
      version: 1,
      // v12.85: `videos` only when the operator switched them on; a video goes to discord.com like any post, so no host.
      discord: { enabled: discord.enabled, destinations, mine_daily_cap: discord.mine_daily_cap, ...(discord.images ? { images: true } : {}), ...(discord.progress ? { progress: true } : {}), ...(discord.videos ? { videos: true } : {}), ...(discord.files ? { files: true } : {}) },
      routes,
      ...(telegram ? { telegram } : {}),
      ...(slack ? { slack } : {}),
      ...(email ? { email } : {}),
    },
    folders: [...new Set([...routes.map((r) => r.outbox), ...inboxes, ...(telegram ? tgOutboxes : []), ...(slack ? slOutboxes : []), ...(email ? emFolders : [])])],
    // The host whenever Discord is on with a destination (v12.8), not only once a project is
    // routed, so the operator's test reaches it before any project is ticked. The courier still
    // posts only to a pasted address that is a Discord webhook; with Discord off, no host.
    // v12.50: Telegram's API host only while Telegram is on with someone to read and a Prop to reach.
    // v12.50: Gmail's two hosts only while Email is on with something to do.
    // v12.53: the host Discord serves attachments from, only while Discord is on, images are on, and the bot reads a
    // channel into a Prop (a Prop channel or a hall): the one place an image is ever downloaded from there. A support
    // channel never needs it, and sending an image needs no host beyond discord.com. An issue desk with its Screenshots
    // switch on needs the same host (its own switch, apart from Images). Files in: so does Files, under Images' conditions:
    // a Prop channel's or a hall's text files come from the same host.
    net: [...(discord.enabled && discord.destinations.length ? [DISCORD_NET_HOST] : []),
      ...(discord.enabled && destinations.some((d) => {
        const r = (d as { read?: { mode?: string; screenshots?: boolean } }).read;
        return !!r && (((!!discord.images || !!discord.files) && (r.mode === "butler" || r.mode === "hall")) || (r.mode === "issues" && r.screenshots === true));
      }) ? [DISCORD_IMAGE_NET_HOST] : []),
      ...(telegram ? [TELEGRAM_NET_HOST] : []), ...(slack ? [SLACK_NET_HOST] : []), ...(email ? EMAIL_NET_HOSTS : [])],
    refused,
  };
}

/** v12.53: where Discord serves a message's attachments from (courier/images.ts DISCORD_IMAGE_HOST; pinned by a test). On
 *  the courier's run line only under the three conditions connectorsPlan names. */
export const DISCORD_IMAGE_NET_HOST = "cdn.discordapp.com:443";
/** Telegram's API host (v12.50), the only one the Telegram connector needs. */
export const TELEGRAM_NET_HOST = "api.telegram.org:443";
/** Slack's Web API host, the only one the Slack connector needs while it is text only (courier/slack.ts SLACK_HOST; pinned). */
export const SLACK_NET_HOST = "slack.com:443";
/** Gmail's IMAP and SMTP hosts (v12.50), the only ones the Email connector needs (courier/email.ts EMAIL_NET_HOSTS; pinned). */
export const EMAIL_NET_HOSTS = ["imap.gmail.com:993", "smtp.gmail.com:465"];

/** The file PROMPIT writes in the courier's folder to ask for one test post (v12.8). */
export const DISCORD_TEST_FILE = "discord-test.json";

/** Ask the courier to post its FIXED test line to one saved destination (v12.8). The request names
 *  a nickname and nothing else: the courier writes the text itself, checks the destination and its
 *  address as it does for every post, and reports what happened in courier.status.json. One at a
 *  time: a request the courier has not taken yet refuses a second. */
export async function deployConnectorsTestEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const name = typeof body.name === "string" ? body.name.trim().toLowerCase() : "";
  const conn = state().connectors;
  if (!conn || !conn.discord.enabled) return json({ error: "Discord is switched off (save it on first)" }, 400);
  if (!conn.discord.destinations.some((d) => d.name === name)) return json({ error: "that is not a saved destination" }, 400);
  const { courier } = deployDirs();
  if (!isFile(joinPath(courier, "courier.ts"))) return json({ error: "the courier is not set up (PHONE ALERTS)" }, 400);
  const path = joinPath(courier, DISCORD_TEST_FILE);
  const st = statSafe(path);
  if (st && Date.now() - (st.mtime?.getTime() ?? 0) < 120_000) return json({ error: "a test is already waiting for the courier; it takes it at its next check" }, 409);
  const id = crypto.randomUUID().slice(0, 8);
  try { writeFileAtomic(path, JSON.stringify({ to: name, requested_at: new Date().toISOString(), id }) + "\n"); }
  catch (e) { return json({ error: `could not write the test request: ${(e as Error).message}` }, 500); }
  loopAudit("_install", "connectors-test", `asked the courier to post its test line to ${name} (${id})`);
  return json({ ok: true, id });
}

// v12.29: the run line may end in " & goto :eof" (courier.bat runs it from a called label, so cmd
// never reads the file again after it). The match stops at "courier.ts", so the comparisons with the
// shipped and the last generated line are what they were, and the suffix survives a rewrite.
const RUN_LINE_RE = /^"%DENO%" run .* courier\.ts(?= & goto :eof\r?$|\r?$)/m;

/** courier.bat with its run line replaced by `line`, or why not: the file has
 *  no run line, or its run line is neither the shipped one nor the last one
 *  PROMPIT generated (`appliedSha`), i.e. someone edited it. */
export function courierBatWithLine(bat: string, line: string, appliedSha: string | null): { text: string; changed: boolean } | { error: string; current: string } {
  const m = RUN_LINE_RE.exec(bat);
  if (!m) return { error: "courier.bat has no courier run line; reinstall the courier from DEPLOY", current: "" };
  const current = m[0].replace(/\r$/, "");
  const shipped = courierRunLine({ folders: [], net: [] });
  if (current !== shipped && current !== COURIER_RUN_LINE_BEFORE_1269 && current !== COURIER_RUN_LINE_BEFORE_1275 && sha256HexSync(current) !== appliedSha) {
    return { error: "courier.bat's run line was edited by hand, so PROMPIT will not replace it; add what it needs to the connectors or put the shipped line back", current };
  }
  const cr = m[0].endsWith("\r") ? "\r" : "";
  return { text: bat.replace(RUN_LINE_RE, () => line + cr), changed: current !== line };
}

/** v12.75 (review K2): why a path cannot go into courier.bat's `set "PROMPIT_LOOP=..."` and the run line's grant, or
 *  null. In quotes `& ( ) ^` stay literal, so an install in `C:\Program Files (x86)` keeps working (and `!`, with no
 *  delayed expansion in courier.bat); a `%` is still expanded, a `"` ends the value, and a comma would split the grant
 *  into a list (`C:\a,b` grants `C:\a`). */
export function courierBatPathRefusal(p: string): string | null {
  const m = /[,%"]|[\x00-\x1f\x7f]/.exec(p);
  if (!m) return null;
  return m[0] === "," ? "a comma would split the courier's permission list"
    : `the character ${m[0].trim() ? `"${m[0]}"` : "a control character"} cannot be kept literal in courier.bat`;
}

/** v12.75 (review K6): why the courier may not live in `dir`, or null. Its run line grants it its whole folder to write,
 *  so a drive, or a folder that holds this install, would be PROMPIT's own code and records. */
export function courierDirRefusal(dir: string): string | null {
  if (isFilesystemRoot(dir)) return `the courier's folder (${dir}) is a whole drive, and the courier may write all of its folder; choose a folder of its own`;
  if (isInsideRoot(dir, SCRIPT_DIR)) return `the courier's folder (${dir}) holds PROMPIT's own folder (${SCRIPT_DIR}), and the courier may write all of its folder; choose a folder outside it`;
  return null;
}

/** Whether `dir` is safe to lock with owner-only Windows NTFS ACLs (`icacls /inheritance:r`). Never touches a drive root,
 *  PROMPIT's install, Windows/Program Files, a user profile root, or a standard top-level user folder. Pure. */
export function courierAclSafe(dir: string, profile: string | null = null): boolean {
  if (!dir || courierDirRefusal(dir)) return false;
  // normAbs normalizes separators to forward slashes (and lowercases on Windows); also lowercase here so tests work on any OS.
  const n = normAbs(dir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  // Require a concrete local Windows drive path (never UNC shares, device paths, or relative paths).
  if (!/^[a-z]:\/.+/.test(n)) return false;
  if (/^[a-z]:\/(?:windows|program files|program files \(x86\)|programdata|users)(?:\/|$)/.test(n)) {
    // Allow dedicated subfolders under C:\Users\<user>\<sub...>, but never C:\Users, C:\Users\<user>, or standard shell folders.
    if (!/^[a-z]:\/users\/[^/]+\/[^/]+/.test(n)) return false;
  }
  const topShell = ["desktop", "documents", "downloads", "appdata", "appdata/local", "appdata/roaming", "appdata/locallow", "appdata/local/temp", "pictures", "videos", "music", "onedrive", "contacts", "favorites", "links", "searches"];
  if (profile) {
    const p = normAbs(profile).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (n === p) return false;
    for (const f of topShell) if (n === `${p}/${f}`) return false;
  }
  const m = /^[a-z]:\/users\/[^/]+\/(.+)$/.exec(n);
  if (m && topShell.includes(m[1])) return false;
  return true;
}

/** Parse a Windows user SID from `whoami /user /fo csv /nh` (or plain `whoami /user`) output, or null. Pure. */
export function windowsCurrentUserSid(out: string): string | null {
  const m = /\b(S-1-5-21(?:-\d+){4,})\b/.exec(String(out ?? ""));
  return m ? m[1] : null;
}

/** Lock the courier folder on Windows to SYSTEM, Administrators, and the current user (removing inherited Users/Authenticated
 *  Users grants from C:\). Best-effort and synchronous so deployCourierInstallEndpoint stays synchronous; never blocks setup. */
function lockCourierDirWindowsSync(dir: string): { locked: boolean; note: string } {
  if (!IS_WIN) return { locked: true, note: "posix" };
  try { if (Deno.permissions.querySync({ name: "run" }).state !== "granted") return { locked: false, note: "run permission not granted" }; } catch { return { locked: false, note: "run permission check failed" }; }
  const profile = envGranted("USERPROFILE") ? Deno.env.get("USERPROFILE") ?? null : null;
  if (!courierAclSafe(dir, profile)) return { locked: false, note: "skipped (broad or system folder)" };
  try {
    const sr = systemRoot();
    if (!sr) return { locked: false, note: "no system root" };
    const who = new Deno.Command(joinPath(joinPath(sr, "System32"), "whoami.exe"), { args: ["/user", "/fo", "csv", "/nh"], stdout: "piped", stderr: "null", stdin: "null" }).outputSync();
    if (!who.success) return { locked: false, note: "whoami failed" };
    const sid = windowsCurrentUserSid(new TextDecoder().decode(who.stdout));
    if (!sid) return { locked: false, note: "could not parse user SID" };
    const r = new Deno.Command(windowsTool(WINDOWS_PROGRAMS.icacls), {
      args: [dir, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", `*${sid}:(OI)(CI)F`],
      stdout: "null", stderr: "null", stdin: "null",
    }).outputSync();
    return r.success ? { locked: true, note: "owner-only NTFS ACL applied" } : { locked: false, note: `icacls exited ${r.code}` };
  } catch (e) {
    return { locked: false, note: e instanceof Error ? e.name : "error" };
  }
}

export function rewriteCourierBat(text: string, loopDir: string, gotifyHostPort: string, deno: string | null = null): string {
  const out = text
    // v12.75 (review K2): in quotes, so an install in `C:\Tools & Co` is one value and not a value and a command; and by
    // a function, so a `$&` in a path is written as it is. `courierBatPathRefusal` keeps out what quotes do not stop.
    .replace(/^set "?PROMPIT_LOOP=.*$/m, () => `set "PROMPIT_LOOP=${loopDir}"`)
    .replace(/^set GOTIFY=.*$/m, () => `set GOTIFY=${gotifyHostPort}`);
  return deno === null ? out : out.replace(/^set "DENO=.*"\r?$/m, (line) => `set "DENO=${deno}"` + (line.endsWith("\r") ? "\r" : ""));
}

/** The Deno path the courier's launcher may carry, or null to leave it on
 *  PATH (v11.91). It sits in `set "DENO=…"`, where quotes keep & ( ) ^ and
 *  spaces literal; a `%` or `!` would still be read by cmd, and a quote or a
 *  line break would end the line, so a path holding one is not written. A
 *  machine whose only deno.exe is the one a desktop build ships has no deno
 *  on PATH, which is why the launcher no longer relies on it. */
export function courierDenoPath(execPath: string): string | null {
  const p = String(execPath ?? "");
  if (!p || !isAbsolutePath(p) || /[%!"\x00-\x1f]/.test(p)) return null;
  return p;
}

/** The PowerShell that registers (or removes) the per-user logon tasks. No
 *  admin: current user, limited run level, hidden window, restart on
 *  failure. Pure over its inputs so the quoting can be tested. */
export function autostartScript(tasks: { name: string; launcher: string; enable: boolean; description?: string }[]): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const lines = ["$ErrorActionPreference = 'Stop'", "$sys = Join-Path $env:SystemRoot 'System32'"];
  for (const t of tasks) {
    // cmd reads its syntax characters inside the path as commands, so such a
    // path is refused, never quoted around (deployPathRefusal, the one owner).
    const bad = deployPathRefusal(t.launcher);
    if (bad) throw new Error(`${t.name}: the launcher path cannot be run by cmd safely, ${bad}: ${t.launcher}`);
    lines.push(`Unregister-ScheduledTask -TaskName ${q(t.name)} -Confirm:$false -ErrorAction SilentlyContinue`);
    if (!t.enable) continue;
    lines.push(
      // v11.69: the console is hosted EXPLICITLY by conhost --headless. Started any other way, Windows 11
      // hands a task's console to Windows Terminal (measured: one more OpenConsole per task, and a
      // terminal window titled powershell.exe), so "close all terminals" stopped Gotify and the courier.
      // "< NUL" gives a trailing `pause` end-of-input, so a launcher whose service stopped really ends
      // instead of waiting for a key nobody can press. Both programs by absolute path, not through PATH
      // (the v11.17 tar lesson).
      `$a = New-ScheduledTaskAction -Execute (Join-Path $sys 'conhost.exe') -Argument ('--headless "' + (Join-Path $sys 'cmd.exe') + '" /d /c ""' + ${q(t.launcher)} + '" < NUL"')`,
      // What brings a stopped service back (v11.69): a second trigger that fires every minute, for ever,
      // from the moment it is registered, while a run already in progress is left alone (IgnoreNew).
      // Restart-on-failure alone never did it: Task Scheduler records conhost's exit code, which is 0,
      // so a stopped service counted as a success. A repetition on the LOGON trigger was tried first
      // and only begins at the next logon (measured: nothing restarted), hence the time trigger.
      `$t = @((New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)))`,
      `$s = New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650) -StartWhenAvailable`,
      `Register-ScheduledTask -TaskName ${q(t.name)} -Action $a -Trigger $t -Settings $s -RunLevel Limited${t.description ? ` -Description ${q(t.description)}` : ""} -Force | Out-Null`,
    );
  }
  lines.push("'ok'");
  return lines.join("\r\n") + "\r\n";
}

export async function runPowershellScript(text: string, timeoutMs = 60_000): Promise<{ code: number; out: string; err: string }> {
  Deno.mkdirSync(LOOP_DIR, { recursive: true });
  const file = joinPath(LOOP_DIR, `_deploy_${crypto.randomUUID().slice(0, 8)}.ps1`);
  Deno.writeTextFileSync(file, text);
  try { return await runTool("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], timeoutMs); }
  finally { try { Deno.removeSync(file); } catch { /* */ } }
}

export function deployDirCheck(p: unknown, what: string): { dir: string } | { error: string } {
  const dir = typeof p === "string" ? cleanPathInput(p) : "";
  if (!dir || !isAbsolutePath(dir)) return { error: `${what} must be an absolute path` };
  const bad = deployPathRefusal(dir);
  if (bad) return { error: `${what} cannot be used: ${bad}. Pick a folder whose path has none.` };
  if (!isDir(dir)) return { error: `${what} does not exist: ${dir}` };
  return { dir };
}

export function deployStatusEndpoint(): Promise<Response> { return deployStatus().then((s) => json({ ok: true, ...s })); }

export async function deployDirsEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const clean = sanitizeDeployDirs(body);
  // v12.33: a DEPLOY folder that overlaps a project is one a model working there could read (the
  // courier's secrets file, the signing key) or rewrite (the courier's code and the replies it posts).
  for (const [k, dir] of Object.entries(clean ?? {})) {
    if (!dir) continue;
    if (k === "courier_dir") { const why = courierDirRefusal(dir); if (why) return json({ error: why }, 400); }
    for (const [name, root] of Object.entries(state().projects)) {
      if (normAbs(dir) === normAbs(root) || isInsideRoot(root, dir) || isInsideRoot(dir, root)) {
        return json({ error: `${dir} overlaps the project ${name} (${root}). A model working there could read or rewrite this ${k === "key_dir" ? "key" : k === "courier_dir" ? "courier" : "Gotify"} folder. Choose a folder outside every project.` }, 400);
      }
    }
  }
  // MERGED, not replaced (v11.23): the key folder and the two service
  // folders are set from different buttons, and one must not erase another.
  mutateState((s) => { s.deploy = { ...(s.deploy ?? {}), ...(clean ?? {}) }; });
  return json({ ok: true, deploy: deployDirs(), key_dir: state().deploy?.key_dir ?? null });
}

export async function deploySignEndpoint(): Promise<Response> {
  const signer = await import("./prompit_sign.ts");
  const pinned = state().signing_fingerprint ?? null;
  // The key where the operator keeps it (v11.23), then beside the server.
  // It is never moved by signing; only its path is read.
  const keyDir = state().deploy?.key_dir;
  let keyPath = resolveSignKey(keyDir, SCRIPT_DIR, signer.KEY_NAME);
  if (!keyPath) {
    if (pinned) {
      return json({
        error: `This install trusts key ${pinned} and the key file is not ${keyDir ? `in ${keyDir} or ` : ""}beside the server. Use "key folder…" to point at where you keep it. To re-key on purpose, run prompit_sign.ts keygen yourself and start once with --accept-new-key.`,
        needs_key_dir: true,
      }, 409);
    }
    // FIRST signing of an unpinned install: a key is made beside the server
    // (and "move key to…" then appears). Never for a pinned install, which
    // is how a stray second key got made on a staging copy.
    const kg = await runTool(Deno.execPath(), ["run", `--allow-read=${SCRIPT_DIR}`, `--allow-write=${SCRIPT_DIR}`, "prompit_sign.ts", "keygen"], 30_000, SCRIPT_DIR);
    if (kg.code !== 0) return json({ error: `keygen failed: ${(kg.err || kg.out).slice(0, 300)}` }, 500);
    keyPath = joinPath(SCRIPT_DIR, signer.KEY_NAME);
  }
  const keyFolder = keyPath.replace(/[\\/][^\\/]+$/, "");
  const s = await runTool(Deno.execPath(), ["run", `--allow-read=${SCRIPT_DIR},${keyFolder}`, `--allow-write=${SCRIPT_DIR}`, "prompit_sign.ts", "sign", SCRIPT_DIR, keyPath], 60_000, SCRIPT_DIR);
  if (s.code !== 0) return json({ error: `sign failed: ${(s.err || s.out).slice(0, 300)}` }, 500);
  const v = await signer.verify(SCRIPT_DIR);
  let warning: string | null = null;
  if (v.fingerprint) {
    if (!pinned) mutateState((st) => { st.signing_fingerprint = v.fingerprint; });
    else if (pinned !== v.fingerprint) warning = `signed under key ${v.fingerprint}, but this install trusts ${pinned}. The next start will refuse unless it is started once with --accept-new-key.`;
  }
  loopAudit("_install", "signed", `manifest written, ${v.checked} file(s), key ${v.fingerprint}${warning ? " (DIFFERS from the pinned key)" : ""} from ${keyFolder}`);
  return json({ ok: true, fingerprint: v.fingerprint, checked: v.checked, key_beside: isFile(joinPath(SCRIPT_DIR, signer.KEY_NAME)), ...(warning ? { warning } : {}) });
}

export async function deployMoveKeyEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const signer = await import("./prompit_sign.ts");
  const src = joinPath(SCRIPT_DIR, signer.KEY_NAME);
  if (!isFile(src)) return json({ error: "the key is not in the install folder" }, 404);
  const d = deployDirCheck(body.to, "the destination");
  if ("error" in d) return json({ error: d.error }, 400);
  if (normAbs(d.dir).toLowerCase().startsWith(normAbs(SCRIPT_DIR).toLowerCase())) return json({ error: "the destination must be outside the install folder; that is the point of moving it" }, 400);
  const dst = joinPath(d.dir, signer.KEY_NAME);
  if (exists(dst)) return json({ error: `${dst} already exists` }, 409);
  try {
    // Copy then remove: a rename cannot cross to a removable drive.
    Deno.writeFileSync(dst, Deno.readFileSync(src));
    if (Deno.readFileSync(dst).length !== Deno.readFileSync(src).length) throw new Error("copy size mismatch");
    Deno.removeSync(src);
  } catch (e) { return json({ error: `could not move the key: ${(e as Error).message}` }, 500); }
  loopAudit("_install", "key-moved", `signing key moved to ${d.dir}`);
  return json({ ok: true, to: dst });
}

export async function deployGotifyInstallEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const zip = typeof body.zip === "string" ? cleanPathInput(body.zip) : "";
  if (!zip || !isAbsolutePath(zip) || !/\.zip$/i.test(zip) || !isFile(zip)) return json({ error: "pick the Gotify .zip you downloaded" }, 400);
  const { gotify } = deployDirs();
  const exe = gotifyExeName();
  // Refuse to overwrite a RUNNING copy: its exe is locked and a half-replaced
  // folder is worse than either. A listener on the port with no exe in the
  // configured folder is some other Gotify, which this install does not touch.
  if (isFile(joinPath(gotify, exe)) && await portListening(GOTIFY_PORT)) {
    return json({ error: `Gotify in ${gotify} is running on ${GOTIFY_PORT}; stop it before reinstalling` }, 409);
  }
  const want = typeof body.sha256 === "string" ? body.sha256.trim().toLowerCase() : "";
  if (want) {
    if (!/^[0-9a-f]{64}$/.test(want)) return json({ error: "that is not a SHA-256 (64 hex characters)" }, 400);
    const got = sha256HexBytes(Deno.readFileSync(zip));
    if (got !== want) return json({ error: `the zip's SHA-256 does not match what you pasted (got ${got.slice(0, 16)}…). Do not install it.` }, 400);
  }
  // The listing, read by Windows' own bsdtar there and by unzip elsewhere (v12.12).
  let listing: string;
  if (IS_WIN) {
    const list = await runTool(windowsTar(), ["-tf", zip], 30_000);
    if (list.code !== 0) return json({ error: `could not read the zip: ${(list.err || list.out).slice(0, 200)}` }, 400);
    listing = list.out;
  } else {
    const list = await unzipList(zip);
    if ("error" in list) return json({ error: `could not read the zip: ${list.error}` }, 400);
    // A link in the zip would be created, and a later entry written THROUGH it.
    if (list.links) return json({ error: "the zip contains a symbolic link, which could send a later file outside the folder; refusing" }, 400);
    listing = list.names.join("\n");
  }
  const unsafe = zipEntriesUnsafe(listing);
  if (unsafe.length) return json({ error: `the zip contains paths that would land outside the folder; refusing: ${unsafe.slice(0, 3).join(", ")}` }, 400);
  if (!listing.split(/\r?\n/).some((l) => l.trim().toLowerCase().endsWith(exe))) return json({ error: `the zip does not contain ${exe}` }, 400);
  try { Deno.mkdirSync(gotify, { recursive: true }); } catch (e) { return json({ error: `could not create ${gotify}: ${(e as Error).message}` }, 500); }
  const x = IS_WIN ? await runTool(windowsTar(), ["-xf", zip, "-C", gotify], 120_000) : await unzipExtract(zip, gotify);
  if (x.code !== 0 || !isFile(joinPath(gotify, exe))) return json({ error: `extraction failed: ${(x.err || x.out).slice(0, 200)}` }, 500);
  if (!IS_WIN) { try { Deno.chmodSync(joinPath(gotify, exe), 0o755); } catch (e) { return json({ error: `could not make ${exe} runnable: ${(e as Error).message}` }, 500); } }
  writeGotifyLauncher(gotify);
  loopAudit("_install", "gotify-installed", `${zip} -> ${gotify}${want ? " (sha256 verified)" : " (no checksum given)"}`);
  return json({ ok: true, dir: gotify, verified: !!want });
}

export function deployGotifyLauncherEndpoint(): Response {
  const { gotify } = deployDirs();
  try { Deno.mkdirSync(gotify, { recursive: true }); writeGotifyLauncher(gotify); }
  catch (e) { return json({ error: `could not write the launcher: ${(e as Error).message}` }, 500); }
  return json({ ok: true, path: joinPath(gotify, gotifyLauncher()) });
}

/** This platform's Gotify launcher, in the Gotify folder (v12.12: start-gotify.sh off Windows). */
function writeGotifyLauncher(gotify: string): void {
  if (IS_WIN) { writeFileAtomic(joinPath(gotify, GOTIFY_LAUNCHER), gotifyLauncherText()); return; }
  const p = joinPath(gotify, GOTIFY_LAUNCHER_SH);
  writeFileAtomic(p, gotifyLauncherSh(gotifyExeName(), GOTIFY_PORT));
  Deno.chmodSync(p, 0o755);
}

/** Whether the courier's code on disk is PROMPIT's own, and whether the running courier runs it (its
 *  report's code_sha). v12.29's test, one function since v12.33 so the Discord window asks the same. */
export function courierCodeStatus(courier: string): { code_current: boolean; running_current: boolean } {
  const src = courierCodeSha(joinPath(SCRIPT_DIR, "courier"));
  const disk = courierCodeSha(courier);
  const ran = readCourierStatus(courier)?.code_sha;
  return { code_current: !!src && disk === src, running_current: !!src && ran === src };
}

/** The courier's own report (v12.6), courier.status.json: names, counts and
 *  times, never an address. Read as data; any string holding "://" is dropped
 *  here too, so a courier that ever wrote one could not put it on the page. */
export function readCourierStatus(dir: string): Record<string, unknown> | null {
  const p = joinPath(dir, "courier.status.json");
  if (!isFile(p)) return null;
  try {
    const raw = JSON.parse(Deno.readTextFileSync(p));
    // Six levels: the report's deepest value is a route's allow list at five
    // (the file, discord, routes, a route, allow, a name).
    const clean = (v: unknown, depth = 0): unknown => {
      if (depth > 6) return null;
      if (typeof v === "string") return v.includes("://") ? "(withheld)" : v.slice(0, 300);
      if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
      if (Array.isArray(v)) return v.slice(0, 50).map((x) => clean(x, depth + 1));
      if (typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 40).map(([k, x]) => [k.slice(0, 60), clean(x, depth + 1)]));
      return null;
    };
    return raw && typeof raw === "object" ? clean(raw) as Record<string, unknown> : null;
  } catch { return null; }
}

/** What is wrong with courier.json, from the courier's own report (v12.27), or null: why it could not
 *  start (while it is not running), else what it says of the file on its last check. The report is
 *  already cleaned by readCourierStatus; a line holding "://" never reaches here. */
export function courierProblem(report: Record<string, unknown> | null, alive: boolean): string | null {
  if (!report) return null;
  if (!alive && typeof report.startup_error === "string" && report.startup_error) return "cannot start: " + report.startup_error;
  if (typeof report.courier_json === "string" && report.courier_json) return report.courier_json;
  return null;
}

/** The lines the operator pastes into courier.json: one per destination,
 *  with a placeholder where the webhook address goes. */
export function webhookPasteText(conn: ConnectorsState | null | undefined): string {
  // v12.30: a bot channel has no webhook line; it uses the one bot token.
  const names = conn?.discord.destinations.filter((d) => d.kind !== "bot").map((d) => d.name) ?? [];
  if (!names.length) return "";
  return `"discord_webhooks": {\n${names.map((n) => `  "${n}": "${discordPlaceholder(n)}"`).join(",\n")}\n}`;
}

/** The bot token's placeholder in courier.json (v12.30): the courier's own words (BOT_TOKEN_PLACEHOLDER
 *  in courier/discord.ts), held equal by a test. */
export const DISCORD_BOT_TOKEN_PLACEHOLDER = "PASTE-THE-DISCORD-BOT-TOKEN";

/** A Discord destination's placeholder in courier.json (v12.27): the courier's own words
 *  (`webhookPlaceholder` in courier/courier.ts), held equal by a test. */
export function discordPlaceholder(name: string): string {
  return `PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-${name.toUpperCase()}`;
}

/** The DEPLOY panel's Connectors section (v12.6): the settings, which
 *  projects may use which destination, the courier's own report, and whether
 *  its run line is PROMPIT's. A read; changes nothing. */
export function deployConnectorsEndpoint(): Response {
  const { courier } = deployDirs();
  const conn = state().connectors ?? null;
  const projects = state().projects;
  const plan = connectorsPlan(conn, projects, chatKey);
  const F = courierFlavor();
  const bat = joinPath(courier, F.file);
  let line: "missing" | "shipped" | "generated" | "hand-edited" = "missing";
  if (isFile(bat)) {
    const m = F.re.exec(Deno.readTextFileSync(bat));
    const cur = m ? m[0].replace(/\r$/, "") : "";
    line = !m ? "missing" : cur === F.before1275 || cur === F.runLine({ folders: [], net: [] }) || cur === F.before1269 ? "shipped" : sha256HexSync(cur) === conn?.applied?.line_sha ? "generated" : "hand-edited";
  }
  // v12.30: a read names its project by key in the state; the page is given the project's NAME, as
  // grants are given (projects[].allowed), and sends names back.
  const nameOf = (key: string) => Object.keys(projects).find((n) => chatKey(n) === key) ?? "";
  // v12.44: a hall's members by name too.
  const shown = conn ? { ...conn, discord: { ...conn.discord, destinations: conn.discord.destinations.map((x) => x.read ? { ...x, read: { ...x.read, project: nameOf(x.read.project), ...(x.read.members ? { members: x.read.members.map((m) => ({ ...m, project: nameOf(m.project) })) } : {}) } } : x) } } : null;
  // v12.50: Telegram's Props and its default by name too.
  // v12.50: Email's Props, default and support project by name too.
  if (shown && conn?.email) shown.email = { ...conn.email, project: nameOf(conn.email.project), members: conn.email.members.map((m) => ({ ...m, project: nameOf(m.project) })),
    ...(conn.email.support ? { support: { ...conn.email.support, project: nameOf(conn.email.support.project) } } : {}) };
  if (shown && conn?.telegram) shown.telegram = { ...conn.telegram, project: nameOf(conn.telegram.project), members: conn.telegram.members.map((m) => ({ ...m, project: nameOf(m.project) })) };
  // Slack's likewise.
  if (shown && conn?.slack) shown.slack = { ...conn.slack, project: nameOf(conn.slack.project), members: conn.slack.members.map((m) => ({ ...m, project: nameOf(m.project) })) };
  return json({
    ok: true,
    connectors: shown ?? { discord: { enabled: false, destinations: [], mine_daily_cap: CONNECTOR_MINE_CAP_DEFAULT }, grants: {} },
    projects: Object.keys(projects).sort().map((name) => ({ name, allowed: conn?.grants[chatKey(name)] ?? [], refused: plan.refused.find((r) => r.project === name)?.why ?? null })),
    // v12.29 (the bug sweep): whether the courier is running, the same test the Courier row uses, so
    // the Discord row never shows a dead courier's last report as current.
    courier: { dir: courier, installed: isFile(joinPath(courier, "courier.ts")), line, status: readCourierStatus(courier), launcher: F.file,
      alive: courierStateAge(courier) !== null && courierStateAge(courier)! < COURIER_STALE_MS,
      // v12.33: whether it runs this PROMPIT's own courier code, the proof the bot steps need.
      ...courierCodeStatus(courier),
      // v12.75: the resets PROMPIT asked for that the courier has not taken yet.
      resets_waiting: RESET_CONNECTORS.filter((c) => isFile(joinPath(courier, `${CONNECTOR_RESET_PREFIX}${c}.json`))) },
    paste: webhookPasteText(conn),
    // The Slack app's manifest, to copy into Slack (SLACK_MANIFEST), on one line: Slack reads it the same, and the window stays short.
    slack_manifest: JSON.stringify(SLACK_MANIFEST),
  });
}

/** How long ago the courier in `dir` last saved its state, in ms, or null (v12.29). It saves every
 *  poll, so this is DEPLOY's test of whether it is running. */
export function courierStateAge(dir: string): number | null {
  const st = statSafe(joinPath(dir, "courier.state.json"));
  return st?.mtime ? Date.now() - st.mtime.getTime() : null;
}

/** The courier's code files (v12.29): what an update copies, and what is compared. */
export const COURIER_CODE_FILES = ["courier.ts", "discord.ts", "outbox.ts", "setup.ts", "telegram.ts", "email.ts", "images.ts", "slack.ts", "office.ts"];

/** SHA-256 over the courier's code files in `dir`, in a fixed order, or null if one is missing
 *  (v12.29). The courier reports the same digest of the code it is RUNNING (its `code_sha`), so
 *  DEPLOY can tell three things apart: the code on disk is older than PROMPIT's, the code on disk is
 *  current but the running courier started before it was copied, and all is current. Reads code
 *  files only; never courier.json. */
export function courierCodeSha(dir: string): string | null {
  const parts: string[] = [];
  for (const f of COURIER_CODE_FILES) {
    try { parts.push(f + "\n" + sha256HexSync(Deno.readTextFileSync(joinPath(dir, f)))); } catch { return null; }
  }
  return sha256HexSync(parts.join("\n"));
}

/** Apply connector settings (v12.50: the second half of the Discord save, moved here unchanged so Telegram's save is the
 *  same act): connectors.json and the courier's run line written, the settings saved, the folders PROMPIT routes messages
 *  into made. A Response when a file could not be written; otherwise what the caller reports. */
function applyConnectors(next: ConnectorsState, projects: Record<string, string>): Response | { plan: ReturnType<typeof connectorsPlan>; installed: boolean; lineChanged: boolean; lineRefused: { error: string; current: string } | null } {
  const plan = connectorsPlan(next, projects, chatKey);
  const { courier } = deployDirs();
  const installed = isFile(joinPath(courier, "courier.ts"));
  let lineChanged = false;
  let lineRefused: { error: string; current: string } | null = null;
  if (installed) {
    try { writeFileAtomic(joinPath(courier, "connectors.json"), JSON.stringify(plan.file, null, 2) + "\n"); }
    catch (e) { return json({ error: `could not write connectors.json: ${(e as Error).message}` }, 500); }
    const F = courierFlavor();
    const batPath = joinPath(courier, F.file);
    if (isFile(batPath)) {
      const line = F.runLine({ folders: plan.folders, net: plan.net });
      const r = F.withLine(Deno.readTextFileSync(batPath), line, next.applied?.line_sha ?? null);
      if ("error" in r) lineRefused = r;
      else {
        try { if (r.changed) writeFileAtomic(batPath, r.text); } catch (e) { return json({ error: `could not write ${F.file}: ${(e as Error).message}` }, 500); }
        lineChanged = r.changed;
        next.applied = { at: new Date().toISOString(), line_sha: sha256HexSync(line) };
      }
    }
  }
  mutateState((st) => { st.connectors = next; });
  // v12.30: the folder a Prop channel's messages land in, made here, through safeTarget, so the
  // courier only ever writes inside the one folder it was granted.
  // v12.44: and the folders a hall's messages are routed into (PROMPIT writes those, not the courier).
  for (const dest of next.discord.destinations) {
    if (dest.read?.mode !== "butler" && dest.read?.mode !== "hall") continue;
    for (const key of readProjectsOf(dest.read)) {
      const pname = Object.keys(projects).find((n) => chatKey(n) === key);
      const dir = pname ? safeTarget(projects[pname], "inbox/discord") : null;
      if (dir) { try { Deno.mkdirSync(dir, { recursive: true }); } catch { /* the courier says so if it cannot write there */ } }
    }
  }
  // v12.50: and the folder each Telegram member's messages are routed into (PROMPIT writes those, not the courier).
  for (const m of next.telegram?.enabled ? next.telegram.members : []) {
    const pname = Object.keys(projects).find((n) => chatKey(n) === m.project);
    const dir = pname ? safeTarget(projects[pname], "inbox/telegram") : null;
    if (dir) { try { Deno.mkdirSync(dir, { recursive: true }); } catch { /* the intake says so if it cannot write there */ } }
  }
  // And each Slack Prop's inbox/slack (PROMPIT writes those, from the courier's slack-in/).
  for (const m of next.slack?.enabled ? next.slack.members : []) {
    const pname = Object.keys(projects).find((n) => chatKey(n) === m.project);
    const dir = pname ? safeTarget(projects[pname], "inbox/slack") : null;
    if (dir) { try { Deno.mkdirSync(dir, { recursive: true }); } catch { /* the intake says so if it cannot write there */ } }
  }
  // v12.50: and each Email Prop's inbox/email (PROMPIT writes those, from the courier's email-in/).
  for (const m of next.email?.enabled ? next.email.members : []) {
    const pname = Object.keys(projects).find((n) => chatKey(n) === m.project);
    const dir = pname ? safeTarget(projects[pname], "inbox/email") : null;
    if (dir) { try { Deno.mkdirSync(dir, { recursive: true }); } catch { /* the intake says so if it cannot write there */ } }
  }
  return { plan, installed, lineChanged, lineRefused };
}

/** Save the Connectors settings and apply them (v12.6): the state first
 *  (sanitised, the one intake), then connectors.json and the courier's run
 *  line in its folder when the courier is installed. Grants arrive by project
 *  NAME and are stored by chatKey. A hand-edited run line is left alone and
 *  said; nothing else is refused for it. */
export async function deployConnectorsSaveEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  // v12.29: sanitizeConnectors makes settings out of any object, so a request that did not parse, or
  // that carried no Discord section, saved Discord as OFF with nothing in it and rewrote the
  // courier's files. Refused instead; what is saved stays as it is.
  if (!body || typeof body !== "object" || !body.discord || typeof body.discord !== "object" || Array.isArray(body.discord)) {
    return json({ error: "no connector settings in the request" }, 400);
  }
  const projects = state().projects;
  const byName = (body.grants && typeof body.grants === "object" ? body.grants : {}) as Record<string, unknown>;
  const grants: Record<string, unknown> = {};
  for (const [name, names] of Object.entries(byName)) if (projects[name]) grants[chatKey(name)] = names;
  // v12.30: a bot channel needs its channel ID, and a read names a registered project by NAME, kept
  // by chatKey like a grant. Said and refused here, rather than dropped by the sanitiser in silence.
  const d0 = body.discord as Record<string, unknown>;
  const problems: string[] = [];
  const readInto = new Set<string>();
  const dests = (Array.isArray(d0.destinations) ? d0.destinations : []).map((x: unknown) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return x;
    const o = { ...(x as Record<string, unknown>) };
    const label = String(o.name ?? "?").slice(0, 32);
    if (o.kind !== "bot") { delete o.read; return o; }
    if (!DISCORD_ID_RE.test(String(o.channel ?? "").trim())) problems.push(`${label}: a bot channel needs its channel ID (17 to 20 digits)`);
    const r = o.read;
    if (r && typeof r === "object" && !Array.isArray(r)) {
      const rr = { ...(r as Record<string, unknown>) };
      const pname = String(rr.project ?? "");
      // v12.44: a hall reaches several projects, each a Prop's, each with its @address; its default is one of them.
      if (rr.mode === "hall") {
        const ms = Array.isArray(rr.members) ? rr.members : [];
        if (!ms.length) problems.push(`${label}: add at least one Prop to the hall`);
        if (ms.length > HALL_MEMBERS_MAX) problems.push(`${label}: a hall reaches at most ${HALL_MEMBERS_MAX} Props`);
        const addrs = new Set<string>(), roles = new Set<string>();
        rr.members = ms.map((x: unknown) => {
          const m = (x && typeof x === "object" && !Array.isArray(x) ? x : {}) as Record<string, unknown>;
          const mp = String(m.project ?? ""), addr = String(m.address ?? "").trim().toLowerCase(), role = String(m.role ?? "").trim();
          if (!projects[mp]) problems.push(`${label}: choose the project of each Prop in the hall`);
          else if (readInto.has(mp)) problems.push(`${mp} already gets the messages of another channel`);
          else readInto.add(mp);
          if (!CONNECTOR_NAME_RE.test(addr)) problems.push(`${label}: "@${addr.slice(0, 32)}" cannot be an address (lower-case letters, digits, - and _, up to 32)`);
          else if (addrs.has(addr)) problems.push(`${label}: two Props share the address @${addr}`);
          addrs.add(addr);
          if (role && !DISCORD_ID_RE.test(role)) problems.push(`${label}: a Discord role ID is 17 to 20 digits`);
          else if (role && roles.has(role)) problems.push(`${label}: two Props share one Discord role`);
          if (role) roles.add(role);
          return { project: projects[mp] ? chatKey(mp) : "", address: addr, ...(role ? { role } : {}) };
        });
        if (!projects[pname] || !ms.some((x: unknown) => !!x && typeof x === "object" && String((x as Record<string, unknown>).project ?? "") === pname)) problems.push(`${label}: choose which Prop gets the messages that name nobody`);
        const cmd = (Array.isArray(rr.may_command) ? rr.may_command : []).map((v) => String(v ?? "").trim());
        const allow = (Array.isArray(rr.allow_from) ? rr.allow_from : []).map((v) => String(v ?? "").trim());
        if (cmd.some((v) => !allow.includes(v))) problems.push(`${label}: everyone under May command must also be under Who may write`);
      } else if (!projects[pname]) problems.push(`${label}: choose the project its messages go to`);
      else if (readInto.has(pname)) problems.push(`${pname} already gets the messages of another channel`);
      else readInto.add(pname);
      // v12.50: one support source per project: a project that answers support by email is not a support channel's too.
      if (rr.mode === "support" && projects[pname] && state().connectors?.email?.support?.project === chatKey(pname)) problems.push(`${pname} already answers support by email (DEPLOY, Email): a project has one support source`);
      if (rr.mode !== "butler" && rr.mode !== "support" && rr.mode !== "hall" && rr.mode !== "issues") problems.push(`${label}: choose who may write`);
      // v12.33: notes to the operator go out without a tap; on a support channel the public reads them.
      if (rr.mode === "support" && o.mine === true) problems.push(`${label}: a support channel cannot also be marked Mine, or notes meant for you would be posted where the public reads them`);
      // And on an issue desk, which anyone in the channel reads.
      if (rr.mode === "issues" && o.mine === true) problems.push(`${label}: an issue desk cannot also be marked Mine, or notes meant for you would be posted where anyone in it reads them`);
      const ids = (Array.isArray(rr.allow_from) ? rr.allow_from : []).map((v) => String(v ?? "").trim());
      if (ids.some((v) => !DISCORD_ID_RE.test(v))) problems.push(`${label}: a Discord user ID is 17 to 20 digits`);
      if ((rr.mode === "butler" || rr.mode === "hall") && !ids.length) problems.push(`${label}: list at least one Discord user ID who may write`);
      rr.project = projects[pname] ? chatKey(pname) : "";
      o.read = rr;
    } else delete o.read;
    return o;
  });
  // 26 November 2026: the Application ID, when given, is 17 to 20 digits: said and refused, never dropped in silence.
  if (d0.app_id !== undefined && (typeof d0.app_id !== "string" || !DISCORD_ID_RE.test(d0.app_id))) problems.push("the Application ID is 17 to 20 digits");
  if (problems.length) return json({ error: problems.join("; ") }, 400);
  // v12.50: Telegram's settings are its own window's; a Discord save carries them over unchanged.
  const next = sanitizeConnectors({ discord: { ...d0, destinations: dests }, grants, applied: state().connectors?.applied ?? null, telegram: state().connectors?.telegram, email: state().connectors?.email, slack: state().connectors?.slack });
  if (!next) return json({ error: "no connector settings in the request" }, 400);
  // v12.36: approval switched off for the operator's own destination is recorded when it changes, in the
  // audit and on the phone: it is the one setting that lets a model's words leave without a person.
  const wasAuto = state().connectors?.discord.destinations.find((d) => d.auto_send)?.name ?? null;
  const wasImages = !!(state().connectors?.discord.enabled && state().connectors?.discord.images);
  const wasProgress = !!(state().connectors?.discord.enabled && state().connectors?.discord.progress);
  const wasVideos = !!(state().connectors?.discord.enabled && state().connectors?.discord.videos);   // v12.85
  const wasFiles = !!(state().connectors?.discord.enabled && state().connectors?.discord.files);
  const filesNo = filesOnRefusal(wasFiles, next.discord.enabled && next.discord.files === true);
  if (filesNo) return json({ error: filesNo }, 400);
  const nowAuto = next.discord.destinations.find((d) => d.auto_send)?.name ?? null;
  // v12.44: the operator's rule that PROMPIT's answers to hall commands go without approval, likewise.
  const hallAuto = (c: ConnectorsState | null | undefined) => (c?.discord.destinations ?? []).filter((d) => d.read?.mode === "hall" && d.read.answers_auto).map((d) => d.name);
  const wasHallAuto = new Set(hallAuto(state().connectors));
  const nowHallAuto = hallAuto(next);
  // An issue desk switched on (Discord on, a channel read as one): anyone in it can file, and fixed receipts and notes go
  // without approval. Recorded and alerted when it starts, as approval switched off is.
  const desks = (c: ConnectorsState | null | undefined) => c?.discord.enabled ? c.discord.destinations.filter((d) => d.kind === "bot" && d.read?.mode === "issues").map((d) => d.name) : [];
  const wasDesks = new Set(desks(state().connectors));
  const nowDesks = desks(next);
  // A desk's Screenshots switch, likewise: it lets pictures in from anyone in the channel.
  const shotDesks = (c: ConnectorsState | null | undefined) => c?.discord.enabled ? c.discord.destinations.filter((d) => d.kind === "bot" && d.read?.mode === "issues" && d.read.screenshots).map((d) => d.name) : [];
  const wasShots = new Set(shotDesks(state().connectors));
  const nowShots = shotDesks(next);
  // A desk's "Take tickets in private" switch: recorded both ways, as the desk's other changes are.
  const privDesks = (c: ConnectorsState | null | undefined) => c?.discord.enabled ? c.discord.destinations.filter((d) => d.kind === "bot" && d.read?.mode === "issues" && d.read.private).map((d) => d.name) : [];
  const wasPriv = new Set(privDesks(state().connectors));
  const nowPriv = privDesks(next);
  // A desk's per-person daily ticket limit set to 0 (testing): channel daily cap and store max still apply.
  const limitOffDesks = (c: ConnectorsState | null | undefined) => c?.discord.enabled ? c.discord.destinations.filter((d) => d.kind === "bot" && d.read?.mode === "issues" && d.read.per_author_day === 0).map((d) => d.name) : [];
  const wasLimitOff = new Set(limitOffDesks(state().connectors));
  const nowLimitOff = limitOffDesks(next);
  const applied = applyConnectors(next, projects);
  if (applied instanceof Response) return applied;
  const { plan, installed, lineChanged, lineRefused } = applied;
  loopAudit("_install", "connectors-applied",
    `discord ${next.discord.enabled ? "on" : "off"} · ${next.discord.destinations.length} destination(s)${next.discord.destinations.some((d) => d.mine) ? " (one is the operator's)" : ""} · ` +
    `${plan.folders.length} project(s) routed · cap ${next.discord.mine_daily_cap}/day · ` +
    (installed ? (lineRefused ? "run line hand-edited, left alone" : lineChanged ? "run line regenerated" : "run line unchanged") : "courier not installed") +
    (nowAuto ? ` · messages to ${nowAuto} go out without approval` : "") +
    (plan.refused.length ? ` · refused: ${plan.refused.map((r) => r.project).join(", ")}` : ""));
  if (nowAuto !== wasAuto) {
    loopAudit("_install", "outbox-approval", nowAuto
      ? `approval switched OFF for ${nowAuto}: its messages go out like notes (cap ${next.discord.mine_daily_cap}/day, no links, 1,900 characters)`
      : `approval is ON again for ${wasAuto}: its messages wait in OUTBOX`);
    // Only turning it off reaches the phone: that is the change that lowers a guard.
    if (nowAuto) appendAlert("approval-off", "_install", `messages to ${nowAuto} now go out without your approval (up to ${next.discord.mine_daily_cap} a day, no links)`, "warn");
  }
  // v12.44: likewise for PROMPIT's own answers to a hall's commands (fixed words, never a model's).
  for (const name of nowHallAuto) {
    if (wasHallAuto.has(name)) continue;
    loopAudit("_install", "outbox-approval", `PROMPIT's answers to commands in ${name} now go out without approval`);
    appendAlert("approval-off", "_install", `PROMPIT's answers to commands in ${name} now go out without your approval (fixed words, no links)`, "warn");
  }
  for (const name of wasHallAuto) if (!nowHallAuto.includes(name)) loopAudit("_install", "outbox-approval", `PROMPIT's answers to commands in ${name} wait in OUTBOX again`);
  for (const name of nowDesks) {
    if (wasDesks.has(name)) continue;
    loopAudit("_install", "issues-desk", `${name} is an issue desk now: anyone in it can file tickets, and PROMPIT's fixed receipts and the courier's fixed notes go there without approval`);
    appendAlert("issues-on", "_install", `${name} is an issue desk now: anyone in it can file a ticket, and fixed receipts and notes are posted without your approval`, "warn");
  }
  for (const name of wasDesks) if (!nowDesks.includes(name)) loopAudit("_install", "issues-desk", `${name} is no longer an issue desk`);
  for (const name of nowShots) {
    if (wasShots.has(name)) continue;
    const per = next.discord.destinations.find((d) => d.name === name)?.read?.shots_per_ticket ?? CONNECTOR_READ_LIMITS.shots_per_ticket;
    loopAudit("_install", "issues-desk", `screenshots switched ON for the issue desk ${name}: PNG, JPEG, GIF and WebP up to ${CONNECTOR_IMAGE_MAX_BYTES / 1024 / 1024} MB from anyone in it, ${per} a ticket with its follow-ups, ${CONNECTOR_IMAGES_PER_DAY} a day, only with tickets the desk keeps; kept as evidence beside the courier, never in a project; no model sees them${plan.net.includes(DISCORD_IMAGE_NET_HOST) ? `; the courier may now reach ${DISCORD_IMAGE_NET_HOST.split(":")[0]} (after its restart)` : ""}`);
    appendAlert("issues-shots-on", "_install", `the issue desk ${name} now takes screenshots from anyone in it (${per} a ticket, ${CONNECTOR_IMAGES_PER_DAY} a day), kept as evidence; no model sees them; the courier needs a restart the first time`, "warn");
  }
  for (const name of wasShots) if (!nowShots.includes(name)) loopAudit("_install", "issues-desk", `screenshots switched OFF for ${name}: its attachments are names only again`);
  for (const name of nowPriv) if (!wasPriv.has(name)) loopAudit("_install", "issues-desk", `${name} takes tickets in private now: each ticket is taken down from the channel (the bot needs Manage Messages there) and continued in the direct messages of the person who filed it`);
  for (const name of wasPriv) if (!nowPriv.includes(name)) loopAudit("_install", "issues-desk", `${name} no longer takes tickets in private: new tickets stay in the channel; tickets already taken in private still get their notes in direct messages`);
  for (const name of nowLimitOff) {
    if (wasLimitOff.has(name)) continue;
    const cap = next.discord.destinations.find((d) => d.name === name)?.read?.daily_files ?? CONNECTOR_READ_LIMITS.issues.daily_files;
    loopAudit("_install", "issues-desk", `per-person daily ticket limit set to 0 (testing) for ${name}; the channel daily cap (${cap}/day) and queue limit still apply`);
    appendAlert("issues-limit-off", "_install", `the per-person daily ticket limit is OFF for ${name} (testing); the channel daily cap (${cap}/day) still applies`, "warn");
  }
  for (const name of wasLimitOff) {
    if (nowLimitOff.includes(name)) continue;
    const per = next.discord.destinations.find((d) => d.name === name)?.read?.per_author_day;
    loopAudit("_install", "issues-desk", `per-person daily ticket limit is ON again for ${name}${per ? ` (${per}/person/day)` : ""}`);
  }
  imagesSwitched("Discord", wasImages, next.discord.enabled && next.discord.images === true, plan.net.includes(DISCORD_IMAGE_NET_HOST));
  progressSwitched("Discord", wasProgress, next.discord.enabled && next.discord.progress === true);
  videosSwitched("Discord", VIDEO_CAP_BYTES.discord, wasVideos, next.discord.enabled && next.discord.videos === true);
  filesSwitched("Discord", wasFiles, next.discord.enabled && next.discord.files === true, plan.net.includes(DISCORD_IMAGE_NET_HOST));
  return json({
    ok: true, installed, restart_needed: lineChanged, refused: plan.refused, launcher: courierLauncher(),
    ...(lineRefused ? { line_refused: lineRefused } : {}),
    paste: webhookPasteText(next),
  });
}

/** v12.53: the images switch of one connector, recorded when it changes, in the audit and (turned on) in the alerts: it
 *  is the setting that lets a file come in from outside, and for Discord it puts one more host on the courier's run line.
 *  An image going OUT goes the way its reply goes (8 December 2026), and that is said here too. */
function imagesSwitched(label: string, was: boolean, now: boolean, host: boolean): void {
  if (was === now) return;
  loopAudit("_install", "connectors-images", now
    ? `images switched ON for ${label}: PNG, JPEG, GIF and WebP up to ${CONNECTOR_IMAGE_MAX_BYTES / 1024 / 1024} MB, ${CONNECTOR_IMAGES_PER_MESSAGE} a message, ${CONNECTOR_IMAGES_PER_DAY} a day, only from people who may already instruct a Prop there; a Prop's image out goes the way its reply goes${host ? `; the courier may now reach ${DISCORD_IMAGE_NET_HOST.split(":")[0]} (after its restart)` : ""}`
    : `images switched OFF for ${label}: none is taken in and none is sent`);
  if (now) appendAlert("images-on", "_install", `images are now taken in from ${label} (from the people who may instruct a Prop there) and a Prop may send one back with a reply; it goes the way the reply goes, so where replies go without your approval, so does the image`, "info");
}

/** v12.85: the videos switch of one connector, recorded when it changes, in the audit and (turned on) in the alerts, as
 *  the images switch is: it is the setting that lets a Prop ask to send a file the size of a video. Nothing comes in by
 *  it. A video goes the way its reply goes (8 December 2026), so where replies go without approval, it goes unseen. */
function videosSwitched(label: string, cap: number, was: boolean, now: boolean): void {
  if (was === now) return;
  loopAudit("_install", "connectors-videos", now
    ? `videos switched ON for ${label}: a Prop's reply may carry one WebM video (${cap / 1024 / 1024} MB at most here, ${VIDEOS_PER_DAY} a day), which goes the way its reply goes; none is taken in`
    : `videos switched OFF for ${label}: none is sent`);
  if (now) appendAlert("videos-on", "_install", `a Prop may now send one video with a reply through ${label}; it goes the way the reply goes, so where replies go without your approval, so does the video`, "info");
}

/** Files: the Files switch of one connector, recorded when it changes, in the audit and (turned on) in the alerts. On, a
 *  Prop's reply may carry one text file or page, and it goes the way the reply goes: where the operator's rule sends the
 *  reply without approval, the file goes with it unseen. */
function filesSwitched(label: string, was: boolean, now: boolean, host = false): void {
  if (was === now) return;
  loopAudit("_install", "connectors-files", now
    ? `files switched ON for ${label}: a Prop's reply may carry one text file or page (a page inside the locked frame), ${FILES_PER_DAY} a day; it goes the way its reply goes, and waits for approval while its text holds an outside address; text files (${FILE_IN_EXTS.join(", ")}, up to ${CONNECTOR_FILE_IN_MAX_BYTES / 1024 / 1024} MB, ${CONNECTOR_FILES_IN_PER_MESSAGE} a message, ${CONNECTOR_FILES_IN_PER_DAY} a day) are taken in from people who may already instruct a Prop there${host ? `; the courier may now reach ${DISCORD_IMAGE_NET_HOST.split(":")[0]} (after its restart)` : ""}`
    : `files switched OFF for ${label}: none is sent or taken in`);
  if (now) appendAlert("files-on", "_install", `a Prop may now send one file with a reply through ${label}; it goes the way the reply goes, so where replies go without your approval, so does the file. Text files people who may instruct a Prop there send now come in too`, "info");
}

/** Files: switching Files on is refused while the courier installed is older than this PROMPIT: such a courier knows
 *  nothing of a file and would send a reply's words without it. Null when it may be switched on (no courier installed
 *  sends nothing at all; one installed later is this PROMPIT's code). */
export function filesOnRefusal(was: boolean, now: boolean): string | null {
  if (was || !now) return null;
  const courier = deployDirs().courier;
  if (!courier || !isDir(courier) || courierKnowsFiles(courier)) return null;
  return "the courier's code is older than this PROMPIT's and would send a reply's words without its file. Press update code first (DEPLOY, Courier), then switch Files on";
}

/** v12.70: the progress switch of one connector, recorded when it changes, in the audit and (turned on) on the phone, as
 *  the operator's rule for PROMPIT's answers to a hall's commands is: receipts and status lines are PROMPIT's own fixed
 *  words, and they go out without a person. */
function progressSwitched(label: string, was: boolean, now: boolean): void {
  if (was === now) return;
  loopAudit("_install", "outbox-approval", now
    ? `progress switched ON for ${label}: a receipt under each message kept from someone who may instruct a Prop, and one status line per task (PROMPIT's own words and numbers, never a model's), go out without approval`
    : `progress switched OFF for ${label}: no receipt and no status line is sent`);
  if (now) appendAlert("approval-off", "_install", `${label}: receipts and status lines (PROMPIT's own fixed words, never a model's) now go out without your approval`, "warn");
}

/** Telegram's settings saved from its own window (v12.50), in the request's words: Props by project NAME, the default by
 *  NAME, the Telegram user IDs who may write, the operator's rule and its cap. Said and refused here rather than dropped by
 *  the sanitiser in silence; Discord's settings stay exactly as saved. Then the same apply as Discord's save. */
export async function deployTelegramSaveEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const t = body && typeof body === "object" && body.telegram && typeof body.telegram === "object" && !Array.isArray(body.telegram) ? body.telegram as Record<string, unknown> : null;
  if (!t) return json({ error: "no Telegram settings in the request" }, 400);
  const projects = state().projects;
  const problems: string[] = [];
  const ids = (Array.isArray(t.allow_ids) ? t.allow_ids : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (ids.some((v) => !TELEGRAM_ID_RE.test(v))) problems.push("a Telegram user ID is digits only (the number the bot showed, never a @name)");
  if (ids.length > TELEGRAM_ALLOW_MAX) problems.push(`at most ${TELEGRAM_ALLOW_MAX} people may write to it: it is a private channel`);
  // v12.50 hardening (B3): who may give commands, each of them on the list.
  const cmds = (Array.isArray(t.may_command) ? t.may_command : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (cmds.some((v) => !ids.includes(v))) problems.push("everyone who may give commands must also be on the list of who may write");
  const ms = Array.isArray(t.members) ? t.members : [];
  if (ms.length > HALL_MEMBERS_MAX) problems.push(`Telegram reaches at most ${HALL_MEMBERS_MAX} Props`);
  const addrs = new Set<string>(), seen = new Set<string>();
  const members = ms.map((x: unknown) => {
    const m = (x && typeof x === "object" && !Array.isArray(x) ? x : {}) as Record<string, unknown>;
    const mp = String(m.project ?? ""), addr = String(m.address ?? "").trim().toLowerCase();
    if (!projects[mp]) problems.push("choose the project of each Prop");
    else if (seen.has(mp)) problems.push(`${mp} is listed twice`);
    seen.add(mp);
    if (!CONNECTOR_NAME_RE.test(addr)) problems.push(`"@${addr.slice(0, 32)}" cannot be an address (lower-case letters, digits, - and _, up to 32)`);
    else if (addrs.has(addr)) problems.push(`two Props share the address @${addr}`);
    addrs.add(addr);
    return { project: projects[mp] ? chatKey(mp) : "", address: addr };
  });
  const dflt = String(t.project ?? "");
  if (t.enabled === true) {
    if (!members.length) problems.push("add at least one Prop");
    else if (!projects[dflt] || !ms.some((x: unknown) => !!x && typeof x === "object" && String((x as Record<string, unknown>).project ?? "") === dflt)) problems.push("choose which Prop gets the messages that name nobody");
  }
  if (problems.length) return json({ error: [...new Set(problems)].join("; ") }, 400);
  const cur = state().connectors;
  // Time-bounded pairing window: open automatically on initial setup (no allow_ids yet) or when explicitly requested
  // (`open_pairing: true`), and closed automatically once allow_ids is populated (or when `close_pairing: true` / off).
  const openPair = t.enabled === true && t.close_pairing !== true && (ids.length === 0 || t.open_pairing === true);
  const pairCode = openPair ? newPairCode() : "";
  const pairUntil = openPair ? new Date(Date.now() + TELEGRAM_PAIR_WINDOW_MS).toISOString() : "";
  const next = sanitizeConnectors({
    discord: cur?.discord ?? { enabled: false, destinations: [], mine_daily_cap: CONNECTOR_MINE_CAP_DEFAULT },
    grants: cur?.grants ?? {}, applied: cur?.applied ?? null,
    telegram: {
      enabled: t.enabled === true, allow_ids: ids, may_command: cmds, members, project: projects[dflt] ? chatKey(dflt) : "",
      daily_cap: t.daily_cap, auto_send: t.auto_send === true,
      ...(pairCode ? { pair_code: pairCode, pair_until: pairUntil } : {}),
      images: t.images === true, progress: t.progress === true, videos: t.videos === true, files: t.files === true },
    email: cur?.email, slack: cur?.slack,
  });
  if (!next || !next.telegram) return json({ error: "no Telegram settings in the request" }, 400);
  const wasAuto = !!(cur?.telegram?.enabled && cur.telegram.auto_send);
  const wasImages = !!(cur?.telegram?.enabled && cur.telegram.images);
  const wasProgress = !!(cur?.telegram?.enabled && cur.telegram.progress);
  const wasVideos = !!(cur?.telegram?.enabled && cur.telegram.videos);   // v12.85
  const wasFiles = !!(cur?.telegram?.enabled && cur.telegram.files);
  const filesNo = filesOnRefusal(wasFiles, !!(next.telegram.enabled && next.telegram.files));
  if (filesNo) return json({ error: filesNo }, 400);
  const nowAuto = !!(next.telegram.enabled && next.telegram.auto_send);
  const applied = applyConnectors(next, projects);
  if (applied instanceof Response) return applied;
  const { plan, installed, lineChanged, lineRefused } = applied;
  const tg = next.telegram;
  loopAudit("_install", "connectors-applied",
    `telegram ${tg.enabled ? "on" : "off"} · ${tg.members.length} Prop(s) · ${tg.allow_ids.length} person(s) may write, ${tg.may_command.length} may command · cap ${tg.daily_cap}/day · ${tg.pair_code ? "pairing open (10 min)" : "pairing closed"} · ` +
    (installed ? (lineRefused ? "run line hand-edited, left alone" : lineChanged ? "run line regenerated" : "run line unchanged") : "courier not installed") +
    (nowAuto ? " · replies and PROMPIT's answers go out without approval" : "") +
    (plan.refused.length ? ` · refused: ${plan.refused.map((r) => r.project).join(", ")}` : ""));
  if (nowAuto !== wasAuto) {
    loopAudit("_install", "outbox-approval", nowAuto
      ? `approval switched OFF for Telegram: replies and PROMPIT's answers go out without it (cap ${tg.daily_cap}/day, no links)`
      : "approval is ON again for Telegram: replies and PROMPIT's answers wait in OUTBOX");
    // Only turning it off reaches the phone: that is the change that lowers a guard.
    if (nowAuto) appendAlert("approval-off", "_install", `Telegram replies and PROMPIT's answers there now go out without your approval (up to ${tg.daily_cap} a day, no links)`, "warn");
  }
  imagesSwitched("Telegram", wasImages, tg.enabled && tg.images === true, false);
  progressSwitched("Telegram", wasProgress, tg.enabled && tg.progress === true);
  videosSwitched("Telegram", VIDEO_CAP_BYTES.telegram, wasVideos, tg.enabled && tg.videos === true);
  filesSwitched("Telegram", wasFiles, tg.enabled && tg.files === true);
  return json({ ok: true, installed, restart_needed: lineChanged, refused: plan.refused, launcher: courierLauncher(), ...(lineRefused ? { line_refused: lineRefused } : {}) });
}

/** Slack's settings saved from its own window, as Telegram's: Props by project NAME, the default by NAME, the Slack member
 *  IDs who may write (at most SLACK_ALLOW_MAX: each is one DM read every pass), who may command, the rule and its cap. Said
 *  and refused here rather than dropped by the sanitiser in silence; every other connector's settings stay exactly as saved.
 *  The bot token is never part of this: it goes into courier.json from the courier's own window. */
export async function deploySlackSaveEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const t = body && typeof body === "object" && body.slack && typeof body.slack === "object" && !Array.isArray(body.slack) ? body.slack as Record<string, unknown> : null;
  if (!t) return json({ error: "no Slack settings in the request" }, 400);
  const projects = state().projects;
  const problems: string[] = [];
  const ids = (Array.isArray(t.allow_ids) ? t.allow_ids : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (ids.some((v) => !SLACK_ID_RE.test(v))) problems.push("a Slack member ID starts with U or W, then capital letters and digits (in Slack: your profile, ⋮, Copy member ID)");
  if (ids.length > SLACK_ALLOW_MAX) problems.push(`at most ${SLACK_ALLOW_MAX} people may write to it: it is a private chat`);
  const cmds = (Array.isArray(t.may_command) ? t.may_command : []).map((v) => String(v ?? "").trim()).filter(Boolean);
  if (cmds.some((v) => !ids.includes(v))) problems.push("everyone who may give commands must also be on the list of who may write");
  const ms = Array.isArray(t.members) ? t.members : [];
  if (ms.length > HALL_MEMBERS_MAX) problems.push(`Slack reaches at most ${HALL_MEMBERS_MAX} Props`);
  const addrs = new Set<string>(), seen = new Set<string>();
  const members = ms.map((x: unknown) => {
    const m = (x && typeof x === "object" && !Array.isArray(x) ? x : {}) as Record<string, unknown>;
    const mp = String(m.project ?? ""), addr = String(m.address ?? "").trim().toLowerCase();
    if (!projects[mp]) problems.push("choose the project of each Prop");
    else if (seen.has(mp)) problems.push(`${mp} is listed twice`);
    seen.add(mp);
    if (!CONNECTOR_NAME_RE.test(addr)) problems.push(`"@${addr.slice(0, 32)}" cannot be an address (lower-case letters, digits, - and _, up to 32)`);
    else if (addrs.has(addr)) problems.push(`two Props share the address @${addr}`);
    addrs.add(addr);
    return { project: projects[mp] ? chatKey(mp) : "", address: addr };
  });
  const dflt = String(t.project ?? "");
  if (t.enabled === true) {
    if (!members.length) problems.push("add at least one Prop");
    else if (!projects[dflt] || !ms.some((x: unknown) => !!x && typeof x === "object" && String((x as Record<string, unknown>).project ?? "") === dflt)) problems.push("choose which Prop gets the messages that name nobody");
    if (!ids.length) problems.push("add the member ID of at least one person who may write");
  }
  if (problems.length) return json({ error: [...new Set(problems)].join("; ") }, 400);
  const cur = state().connectors;
  const next = sanitizeConnectors({
    discord: cur?.discord ?? { enabled: false, destinations: [], mine_daily_cap: CONNECTOR_MINE_CAP_DEFAULT },
    grants: cur?.grants ?? {}, applied: cur?.applied ?? null, telegram: cur?.telegram, email: cur?.email,
    slack: { enabled: t.enabled === true, allow_ids: ids, may_command: cmds, members, project: projects[dflt] ? chatKey(dflt) : "", daily_cap: t.daily_cap, auto_send: t.auto_send === true, progress: t.progress === true },
  });
  if (!next || !next.slack) return json({ error: "no Slack settings in the request" }, 400);
  const wasAuto = !!(cur?.slack?.enabled && cur.slack.auto_send);
  const wasProgress = !!(cur?.slack?.enabled && cur.slack.progress);
  const nowAuto = !!(next.slack.enabled && next.slack.auto_send);
  const applied = applyConnectors(next, projects);
  if (applied instanceof Response) return applied;
  const { plan, installed, lineChanged, lineRefused } = applied;
  const sl = next.slack;
  loopAudit("_install", "connectors-applied",
    `slack ${sl.enabled ? "on" : "off"} · ${sl.members.length} Prop(s) · ${sl.allow_ids.length} person(s) may write, ${sl.may_command.length} may command · cap ${sl.daily_cap}/day · ` +
    (installed ? (lineRefused ? "run line hand-edited, left alone" : lineChanged ? "run line regenerated" : "run line unchanged") : "courier not installed") +
    (nowAuto ? " · replies and PROMPIT's answers go out without approval" : "") +
    (plan.refused.length ? ` · refused: ${plan.refused.map((r) => r.project).join(", ")}` : ""));
  if (nowAuto !== wasAuto) {
    loopAudit("_install", "outbox-approval", nowAuto
      ? `approval switched OFF for Slack: replies and PROMPIT's answers go out without it (cap ${sl.daily_cap}/day, no links)`
      : "approval is ON again for Slack: replies and PROMPIT's answers wait in OUTBOX");
    // Only turning it off reaches the phone: that is the change that lowers a guard.
    if (nowAuto) appendAlert("approval-off", "_install", `Slack replies and PROMPIT's answers there now go out without your approval (up to ${sl.daily_cap} a day, no links)`, "warn");
  }
  progressSwitched("Slack", wasProgress, sl.enabled && sl.progress === true);
  return json({ ok: true, installed, restart_needed: lineChanged, refused: plan.refused, launcher: courierLauncher(), ...(lineRefused ? { line_refused: lineRefused } : {}) });
}

/** Email's settings saved from its own window (v12.50), in the request's words: the account's address, the operator's own
 *  addresses, the Props by project NAME, the default and the support project by NAME, the rule and its cap, the support
 *  limits. Said and refused here rather than dropped by the sanitiser in silence; Discord's and Telegram's settings stay
 *  exactly as saved. Then the same apply as theirs. The app password is never part of this: it goes into courier.json
 *  from the courier's own window. */
export async function deployEmailSaveEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const e = body && typeof body === "object" && body.email && typeof body.email === "object" && !Array.isArray(body.email) ? body.email as Record<string, unknown> : null;
  if (!e) return json({ error: "no Email settings in the request" }, 400);
  const projects = state().projects;
  const cur = state().connectors;
  const problems: string[] = [];
  const address = String(e.address ?? "").trim().toLowerCase();
  if (address && (!EMAIL_ADDRESS_RE.test(address) || address.length > 254)) problems.push("PROMPIT's account is not an email address");
  const mine = (Array.isArray(e.mine) ? e.mine : []).map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean);
  if (mine.some((v) => !EMAIL_ADDRESS_RE.test(v) || v.length > 254)) problems.push("each of your addresses must be an email address");
  if (mine.length > EMAIL_MINE_MAX) problems.push(`at most ${EMAIL_MINE_MAX} addresses of your own`);
  if (address && mine.includes(address)) problems.push("PROMPIT's account cannot be one of your own addresses: mail from it would read as yours");
  if (new Set(mine).size !== mine.length) problems.push("one of your addresses is listed twice");
  const ms = Array.isArray(e.members) ? e.members : [];
  if (ms.length > HALL_MEMBERS_MAX) problems.push(`Email reaches at most ${HALL_MEMBERS_MAX} Props`);
  const addrs = new Set<string>(), seen = new Set<string>();
  const members = ms.map((x: unknown) => {
    const m = (x && typeof x === "object" && !Array.isArray(x) ? x : {}) as Record<string, unknown>;
    const mp = String(m.project ?? ""), addr = String(m.address ?? "").trim().toLowerCase();
    if (!projects[mp]) problems.push("choose the project of each Prop");
    else if (seen.has(mp)) problems.push(`${mp} is listed twice`);
    seen.add(mp);
    if (!CONNECTOR_NAME_RE.test(addr)) problems.push(`"@${addr.slice(0, 32)}" cannot be an address (lower-case letters, digits, - and _, up to 32)`);
    else if (addrs.has(addr)) problems.push(`two Props share the address @${addr}`);
    addrs.add(addr);
    return { project: projects[mp] ? chatKey(mp) : "", address: addr };
  });
  const dflt = String(e.project ?? "");
  if (ms.length && (!projects[dflt] || !ms.some((x: unknown) => !!x && typeof x === "object" && String((x as Record<string, unknown>).project ?? "") === dflt))) problems.push("choose which Prop gets the instructions that name nobody");
  const s = e.support && typeof e.support === "object" && !Array.isArray(e.support) ? e.support as Record<string, unknown> : null;
  const sp = s ? String(s.project ?? "") : "";
  if (s && !projects[sp]) problems.push("choose the project whose support queue answers mail");
  // One support source per project: a support channel's project does not answer support by email too.
  if (s && projects[sp] && (cur?.discord.destinations ?? []).some((d) => d.kind === "bot" && d.read?.mode === "support" && d.read.project === chatKey(sp))) {
    problems.push(`${sp} already answers a Discord support channel: a project has one support source`);
  }
  if (e.enabled === true) {
    if (!address) problems.push("type PROMPIT's own Gmail address");
    if (ms.length && !mine.length) problems.push("add your own address: a Prop takes instructions only from it");
    if (!ms.length && !s) problems.push("add a Prop, or choose a support project");
  }
  if (problems.length) return json({ error: [...new Set(problems)].join("; ") }, 400);
  const next = sanitizeConnectors({
    discord: cur?.discord ?? { enabled: false, destinations: [], mine_daily_cap: CONNECTOR_MINE_CAP_DEFAULT },
    grants: cur?.grants ?? {}, applied: cur?.applied ?? null, telegram: cur?.telegram, slack: cur?.slack,
    email: {
      enabled: e.enabled === true, address, mine, members, project: projects[dflt] ? chatKey(dflt) : "", daily_cap: e.daily_cap, auto_send: e.auto_send === true, images: e.images === true, videos: e.videos === true, files: e.files === true,
      ...(s ? { support: { ...s, project: chatKey(sp) } } : {}),
    },
  });
  if (!next || !next.email) return json({ error: "no Email settings in the request" }, 400);
  const wasAuto = !!(cur?.email?.enabled && cur.email.auto_send);
  const wasImages = !!(cur?.email?.enabled && cur.email.images);
  const wasVideos = !!(cur?.email?.enabled && cur.email.videos);   // v12.85
  const wasFiles = !!(cur?.email?.enabled && cur.email.files);
  const filesNo = filesOnRefusal(wasFiles, !!(next.email.enabled && next.email.files));
  if (filesNo) return json({ error: filesNo }, 400);
  const nowAuto = !!(next.email.enabled && next.email.auto_send);
  const applied = applyConnectors(next, projects);
  if (applied instanceof Response) return applied;
  const { plan, installed, lineChanged, lineRefused } = applied;
  const em = next.email;
  loopAudit("_install", "connectors-applied",
    `email ${em.enabled ? "on" : "off"} · ${em.members.length} Prop(s) · ${em.mine.length} address(es) of yours · support ${em.support ? "on" : "off"} · cap ${em.daily_cap}/day · ` +
    (installed ? (lineRefused ? "run line hand-edited, left alone" : lineChanged ? "run line regenerated" : "run line unchanged") : "courier not installed") +
    (nowAuto ? " · email to you goes out without approval" : "") +
    (plan.refused.length ? ` · refused: ${plan.refused.map((r) => r.project).join(", ")}` : ""));
  if (nowAuto !== wasAuto) {
    loopAudit("_install", "outbox-approval", nowAuto
      ? `approval switched OFF for Email: a Prop's email to you goes out without it (cap ${em.daily_cap}/day, no links)`
      : "approval is ON again for Email: a Prop's email waits in OUTBOX");
    // Only turning it off reaches the phone: that is the change that lowers a guard.
    if (nowAuto) appendAlert("approval-off", "_install", `Email from a Prop to you now goes out without your approval (up to ${em.daily_cap} a day, no links)`, "warn");
  }
  imagesSwitched("Email", wasImages, em.enabled && em.images === true, false);
  videosSwitched("Email", VIDEO_CAP_BYTES.email, wasVideos, em.enabled && em.videos === true);
  filesSwitched("Email", wasFiles, em.enabled && em.files === true);
  return json({ ok: true, installed, restart_needed: lineChanged, refused: plan.refused, launcher: courierLauncher(), ...(lineRefused ? { line_refused: lineRefused } : {}) });
}

/* ---- v12.75: RESET, one connector back to its first day ----
 * The operator, 27 October 2026: "a way for me to cleanly and properly undo or reset connectors so I can properly start the
 * setup from scratch". RESET in a connector's window: its settings cleared here (the window opens as on the first day),
 * connectors.json and the courier's run line written again (its host leaves the permission line), what was waiting MOVED
 * into a dated folder beside the server (never deleted), PROMPIT's record of what it handled for it moved there too, and the
 * courier asked, by a file in its own folder that names the connector and nothing else, to forget what it kept for it and
 * to put the connector's secrets in courier.json back to their PASTE- text. PROMPIT never reads courier.json. Refused while
 * a Prop has a task from that connector queued or running: its messages are what a reset moves away. */

/** The file PROMPIT leaves in the courier's folder: this, the connector, ".json" (courier/courier.ts; pinned by a test). */
export const CONNECTOR_RESET_PREFIX = "connector-reset-";
export type ResetConnector = "discord" | "telegram" | "email" | "slack";
export const RESET_CONNECTORS: ResetConnector[] = ["discord", "telegram", "email", "slack"];
const RESET_LABEL: Record<ResetConnector, string> = { discord: "Discord", telegram: "Telegram", email: "Email", slack: "Slack" };
/** Where a reset puts what it moved, in the install's own record folder (.prompit_loop/_install...). */
export const CONNECTOR_RESET_DIR = "connector-reset";

/** The courier's folders that hold a connector's messages and answers, and which of their files are that connector's:
 *  support-in/ holds Discord's support questions (named by their Discord ID) and Email's (e<number>); status-out/ holds
 *  Discord's and Telegram's status lines (<connector>-<message>). */
export const RESET_COURIER: Record<ResetConnector, { dir: string; name?: RegExp }[]> = {
  discord: [{ dir: "hall-in" }, { dir: "hall-out" }, { dir: "support-in", name: /^\d/ }, { dir: "support-out" }, { dir: "issues-in" }, { dir: "issues-out" }, { dir: "status-out", name: /^discord-/ }, { dir: DISCORD_TEST_FILE }],
  telegram: [{ dir: "telegram-in" }, { dir: "telegram-out" }, { dir: "status-out", name: /^telegram-/ }],
  email: [{ dir: "email-in" }, { dir: "email-out" }, { dir: "support-in", name: /^e\d/ }],
  slack: [{ dir: "slack-in" }, { dir: "slack-out" }],
};
/** Each project's inbox for a connector, and the record beside the server its messages are read through
 *  (prompit_support.ts DISCORD_CH, TELEGRAM_CH, EMAIL_CH; pinned by a test). */
export const RESET_PROJECT: Record<ResetConnector, { inbox: string; record: string }> = {
  discord: { inbox: "inbox/discord", record: "discord-read.json" },
  telegram: { inbox: "inbox/telegram", record: "telegram-read.json" },
  email: { inbox: "inbox/email", record: "email-read.json" },
  slack: { inbox: "inbox/slack", record: "slack-read.json" },
};

/** What the desk answers for a reset (prompit_propdesk.ts sets them; this module cannot import the desk): the Props with a
 *  task from the connector queued or running, and Telegram's entries taken out of the record of commands run (null when the
 *  record could not be written). */
let resetHooks: { busy: (c: ResetConnector) => string[]; forgetRan: (prefix: "tg:" | "sl:") => Record<string, number> | null } = { busy: () => [], forgetRan: () => ({}) };
export function setConnectorResetHooks(h: typeof resetHooks): void { resetHooks = h; }

/** Move one file, or every plain file under a folder (the folders stay), from `src` to the same place under `dst`: a
 *  rename, else (another drive) a copy checked by size and then the removal. `keep` picks a folder's top-level files, and
 *  `deep` false leaves its subfolders where they are. A link is never followed nor moved; what cannot be moved stays where
 *  it is and is counted. Nothing is ever deleted that was not first copied whole. */
export function moveAside(src: string, dst: string, keep: (name: string) => boolean = () => true, deep = true): { moved: number; left: number } {
  const out = { moved: 0, left: 0 };
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(src); } catch { return out; }
  if (st.isSymlink) { out.left++; return out; }
  if (st.isFile) {
    try {
      const up = parentDir(dst);
      if (!up) throw new Error("no folder");
      Deno.mkdirSync(up, { recursive: true });
      if (exists(dst)) throw new Error("taken");
      try { Deno.renameSync(src, dst); }
      catch {
        Deno.copyFileSync(src, dst);
        if ((statSafe(dst)?.size ?? -1) !== st.size) { try { Deno.removeSync(dst); } catch { /* the original stays either way */ } throw new Error("copy differs"); }
        Deno.removeSync(src);
      }
      out.moved++;
    } catch { out.left++; }
    return out;
  }
  if (!st.isDirectory) return out;
  let entries: Deno.DirEntry[];
  try { entries = [...Deno.readDirSync(src)]; } catch { out.left++; return out; }
  for (const e of entries) {
    if (e.isFile && !keep(e.name)) continue;
    if (e.isDirectory && !deep) continue;
    const r = moveAside(joinPath(src, e.name), joinPath(dst, e.name));
    out.moved += r.moved; out.left += r.left;
  }
  return out;
}

/** RESET (v12.75): one connector back to its first day. See above. */
export async function deployConnectorResetEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const c = String(body && typeof body === "object" ? (body as Record<string, unknown>).connector ?? "" : "") as ResetConnector;
  if (!RESET_CONNECTORS.includes(c)) return json({ error: "name the connector to reset: discord, telegram, email or slack" }, 400);
  const label = RESET_LABEL[c];
  const busy = resetHooks.busy(c);
  if (busy.length) {
    return json({ error: `${busy.join(", ")} ${busy.length === 1 ? "has" : "have"} a ${label} task queued or running, and its messages are what a reset moves away. Drop it in TASKS, or let it finish, then reset.` }, 409);
  }
  const projects = state().projects;
  const cur = state().connectors;
  const off = { enabled: false, destinations: [], mine_daily_cap: CONNECTOR_MINE_CAP_DEFAULT };
  const next = sanitizeConnectors({
    discord: c === "discord" ? off : cur?.discord ?? off,
    // Grants say which project may post to which Discord destination: Discord's own.
    grants: c === "discord" ? {} : cur?.grants ?? {},
    applied: cur?.applied ?? null,
    telegram: c === "telegram" ? undefined : cur?.telegram,
    email: c === "email" ? undefined : cur?.email,
    slack: c === "slack" ? undefined : cur?.slack,
  });
  if (!next) return json({ error: "the connector settings could not be made" }, 500);
  const applied = applyConnectors(next, projects);
  if (applied instanceof Response) return applied;
  const { installed, lineChanged, lineRefused } = applied;
  const { courier } = deployDirs();
  const at = new Date().toISOString();
  const dest = joinPath(joinPath(loopDirFor("_install"), CONNECTOR_RESET_DIR), `${at.replace(/[:.]/g, "-")}-${c}`);
  let moved = 0, left = 0;
  const add = (r: { moved: number; left: number }) => { moved += r.moved; left += r.left; };
  // The courier's folders: Telegram and Email are off in connectors.json already, so the courier writes no more there.
  if (isDir(courier)) {
    for (const x of RESET_COURIER[c]) add(moveAside(joinPath(courier, x.dir), joinPath(joinPath(dest, "courier"), x.dir), x.name ? (n) => x.name!.test(n) : undefined));
  }
  // Each registered project's waiting messages (the files at the top of its inbox, through safeTarget, which refuses a
  // linked folder; settled/ stays, the operator's own copy of what was handled) and its read record.
  const P = RESET_PROJECT[c];
  for (const [name, root] of Object.entries(projects)) {
    const into = joinPath(joinPath(dest, "projects"), baseName(loopDirFor(name)));
    const inbox = safeTarget(root, P.inbox);
    if (inbox && isDir(inbox)) add(moveAside(inbox, joinPath(into, P.inbox.replace("/", "-")), undefined, false));
    add(moveAside(joinPath(loopDirFor(name), P.record), joinPath(into, P.record)));
  }
  // Telegram's message numbers are its bot's: a new bot can repeat one the record of commands run still holds.
  let ranNote = "";
  // Slack's likewise: a new workspace or a lost courier state numbers its messages from 1 again.
  if (c === "telegram" || c === "slack") {
    const gone = resetHooks.forgetRan(c === "telegram" ? "tg:" : "sl:");
    if (gone === null) ranNote = `; the record of commands run could not be written, so its ${label} entries stay`;
    else if (Object.keys(gone).length) {
      try { Deno.mkdirSync(dest, { recursive: true }); writeFileAtomic(joinPath(dest, `commands-ran-${c}.json`), JSON.stringify({ v: 1, ran: gone }) + "\n"); }
      catch { ranNote = `; the ${label} entries taken out of the record of commands run could not be kept beside the rest`; }
    }
  }
  // The courier, asked by a file naming the connector and nothing else. It does the rest on its next pass.
  let asked = false;
  if (installed) {
    try { writeFileAtomic(joinPath(courier, `${CONNECTOR_RESET_PREFIX}${c}.json`), JSON.stringify({ connector: c, at }) + "\n"); asked = true; }
    catch { /* said below */ }
  }
  const code = installed ? courierCodeStatus(courier) : null;
  loopAudit("_install", "connectors-reset",
    `${label} reset: its settings cleared · ${moved} file(s) moved to ${dest}${left ? `, ${left} could not be moved and stay where they were` : ""}${ranNote} · ` +
    (installed ? (asked ? "the courier asked to forget it and put its secret back to the PASTE- text" : "the courier could NOT be asked (its folder could not be written)") + " · " +
      (lineRefused ? "run line hand-edited, left alone" : lineChanged ? "run line regenerated" : "run line unchanged") : "courier not installed"));
  appendAlert("connector-reset", "_install", `${label} was reset from DEPLOY: switched off, its settings cleared, ${moved} waiting file(s) moved aside`, "info");
  return json({
    ok: true, connector: c, moved, left, dest, installed, asked, restart_needed: lineChanged, launcher: courierLauncher(),
    ...(code ? { courier_current: code.running_current } : {}),
    ...(lineRefused ? { line_refused: lineRefused } : {}),
  });
}

/** What each file hashed to in this install's signed manifest, kept from the start-up check once its signature held
 *  (v12.69, S12), or null for an unsigned copy. In memory, so a file changed on disk after the start cannot change it. */
let signedFiles: Record<string, string> | null = null;
export function rememberSignedFiles(files: Record<string, string> | null | undefined): void { signedFiles = files ? { ...files } : null; }

/** Why one of the courier's source files may not be copied, or null (v12.69, S12). In a signed install, a file the
 *  manifest names must still hash to what was signed: the copy is the courier's code from then on, and it runs as the
 *  operator, so the check is made on the bytes about to be copied, not only when PROMPIT started. An unsigned copy and a
 *  file the manifest does not name (the README, the example settings) are copied as before. Pure apart from the read. */
export function courierSourceRefusal(f: string, bytes: Uint8Array): string | null {
  const want = signedFiles?.["courier/" + f];
  if (want === undefined) return null;
  return sha256HexBytes(bytes) === want ? null
    : `courier/${f} has CHANGED since this install was signed, so it is not copied into the courier's folder, where it would run as you. Re-sign the install if you changed it on purpose.`;
}

/** The launcher "update code" writes (deployCourierInstallEndpoint), worked out without writing it (25 November 2026), so
 *  the update PROMPIT makes by itself at start-up can compare its addresses with the launcher on disk: the shipped
 *  `shipped` pointed at this install, its Gotify and the Deno it runs on, with the connectors' generated run line. A test
 *  holds it byte-equal to what the install writes. Throws when the line cannot be put in. */
export function courierLauncherFor(shipped: string): { text: string; runLine: string } {
  const F = courierFlavor();
  const plan = connectorsPlan(state().connectors, state().projects, chatKey);
  const runLine = F.runLine({ folders: plan.folders, net: plan.net });
  const text = IS_WIN ? rewriteCourierBat(shipped, LOOP_DIR, `127.0.0.1:${GOTIFY_PORT}`, courierDenoPath(Deno.execPath()))
    : rewriteCourierSh(shipped, LOOP_DIR, `127.0.0.1:${GOTIFY_PORT}`, courierShDenoPath(Deno.execPath()));
  const r = F.withLine(text, runLine, null);
  if ("error" in r) throw new Error(r.error);
  return { text: r.text, runLine };
}

/* ---- the courier's code, updated at start-up (25 November 2026) ---------------------------------------------------
 * On a signed install whose start-up check passed, a courier whose code is older than this PROMPIT's is updated by the
 * same copy "update code" makes (deployCourierInstallEndpoint) and restarted by the same restart (restartCourier), once,
 * when PROMPIT starts. Never when the new launcher would let the courier reach an address its launcher on disk does not
 * allow now: that waits for the operator's press, and DEPLOY names the addresses. */

/** The addresses a courier launcher's run line lets the courier reach, sorted, its Gotify variable read from the
 *  launcher's own `GOTIFY=` line, or null when that cannot be told. The line is split into words with double quotes kept
 *  whole (a folder may hold a space, and then anything), and every word must be one PROMPIT's own lines carry: the Deno
 *  word, `run`, `--no-prompt`, `--no-npm`, `--allow-import=127.0.0.1:1`, `--allow-read=`, `--allow-write=`, one
 *  `--allow-net=` and `courier.ts` last. Any other word (another permission, another import host, a hand edit) gives null,
 *  so the update waits for the operator. Pure over the text; reads both launchers' grammar (courier.bat and courier.sh). */
export function courierLauncherHosts(text: string): string[] | null {
  const line = RUN_LINE_RE.exec(text)?.[0] ?? SH_RUN_LINE_RE.exec(text)?.[0] ?? null;
  if (line === null) return null;
  const words: string[] = [];
  let cur = "", quoted = false;
  for (const ch of line.replace(/\r$/, "")) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && /\s/.test(ch)) { if (cur) words.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (quoted) return null;
  if (cur) words.push(cur);
  if ((words[0] !== '"%DENO%"' && words[0] !== '"$DENO"') || words[1] !== "run" || words[words.length - 1] !== "courier.ts") return null;
  let grant: string | null = null;
  for (const w of words.slice(2, -1)) {
    if (w === "--no-prompt" || w === "--no-npm" || w === "--allow-import=127.0.0.1:1" || w.startsWith("--allow-read=") || w.startsWith("--allow-write=")) continue;
    if (w.startsWith("--allow-net=") && grant === null) { grant = w.slice("--allow-net=".length); continue; }
    return null;
  }
  if (grant === null) return [];
  const gotify = /^(?:set )?"?GOTIFY="?([^"\r\n]*)"?\r?$/m.exec(text)?.[1] ?? null;
  const out = new Set<string>();
  for (const raw of grant.split(",")) {
    const item = raw.replace(/"/g, "");
    if (item === "") continue;
    if (item === "%GOTIFY%" || item === "$GOTIFY") {
      if (gotify === null) return null;
      for (const g of gotify.split(",")) if (g) out.add(g);
      continue;
    }
    if (/[%$]/.test(item)) return null;
    out.add(item);
  }
  return [...out].sort();
}

/** Why an update waits for the operator, worded to follow "it" ("lets the courier reach ..."), or null when none waits.
 *  Shown in DEPLOY, under PHONE ALERTS and in the Courier window. */
let courierUpdateWaits: string | null = null;
export function courierUpdateWaiting(): string | null { return courierUpdateWaits; }

/** The note the start-up update leaves for the page, held until a page has really been told (see prompit_http.ts). */
let courierStartNote: { text: string; error: boolean } | null = null;
export function courierStartNoteHeld(): { text: string; error: boolean } | null { return courierStartNote; }
export function clearCourierStartNote(): void { courierStartNote = null; }

/** What the start-up update came to: `nothing` (signed and current, not signed, no courier...), `waits` (an address
 *  would be added), `updated`, or `failed`. */
export interface CourierStartUpdate { done: "nothing" | "waits" | "updated" | "failed"; why: string; added?: string[] }

/** Once per start, after the signature check (prompit_server.ts). `signed`: the install's signed-file check passed and
 *  PROMPIT was not started with --unsigned. `restart` is restartCourier, swapped only by the tests. */
export async function courierUpdateAtStart(signed: boolean, restart: () => Promise<CourierRestart> = restartCourier): Promise<CourierStartUpdate> {
  if (!signed) return { done: "nothing", why: "not a signed install whose check passed" };
  if (stateIsReadOnly || foreignStateOwner()) return { done: "nothing", why: "this session does not save its settings" };
  const { courier } = deployDirs();
  if (!isFile(joinPath(courier, "courier.ts")) || !isFile(joinPath(courier, "courier.json"))) return { done: "nothing", why: "no courier is set up" };
  const srcDir = joinPath(SCRIPT_DIR, "courier");
  const src = courierCodeSha(srcDir);
  if (!src) return { done: "nothing", why: "this install has no courier code to copy" };
  const old = courierCodeSha(courier);
  if (old === src) return { done: "nothing", why: "its code is this PROMPIT's" };
  const say = (text: string, error: boolean) => {
    courierStartNote = { text, error };
    if (sessions.size) { broadcast({ event: "NOTICE", payload: text, error, once: "courier-update" }); courierStartNote = null; }
  };
  const fail = (why: string): CourierStartUpdate => {
    loopAudit("_install", "courier-update-failed", `automatic: ${why}`);
    say(`PROMPIT could not update the courier's code by itself: ${why}. Open DEPLOY, press Courier, then update code.`, true);
    return { done: "failed", why };
  };
  // The addresses: the launcher the copy would write, against the launcher on disk. Sets, not text.
  const F = courierFlavor();
  let next: { text: string; runLine: string };
  try { next = courierLauncherFor(Deno.readTextFileSync(joinPath(srcDir, F.file))); }
  catch (e) { return fail(`its new launcher could not be made (${(e as Error).message})`); }
  const will = courierLauncherHosts(next.text);
  if (will === null) return fail("its new launcher's addresses could not be read");
  let disk: string | null = null;
  try { disk = Deno.readTextFileSync(joinPath(courier, F.file)); } catch { disk = null; }
  const was = disk === null ? null : courierLauncherHosts(disk);
  const added = was === null ? null : will.filter((h) => !was.includes(h));
  // A run line neither shipped nor last generated by PROMPIT was edited by hand (the test Save & apply makes,
  // courierBatWithLine / courierShWithLine): the copy would replace it, so that waits for the press too.
  const handEdited = disk !== null && "error" in F.withLine(disk, next.runLine, state().connectors?.applied?.line_sha ?? null);
  if (added === null || added.length || handEdited) {
    const why = added === null ? `may change where the courier may connect, since what its ${F.file} allows now could not be read`
      : added.length ? `lets the courier reach ${added.join(", ")}`
      : `would replace the run line in its ${F.file}, which was edited by hand`;
    courierUpdateWaits = why;
    loopAudit("_install", "courier-update-waits", `automatic update not made: it ${why}`);
    say(`The courier's code is older than this PROMPIT's, and its update waits for you because it ${why}. Open DEPLOY, press Courier, then update code if you agree.`, false);
    return { done: "waits", why, added: added ?? [] };
  }
  // The same copy and the same restart as the button.
  const inst = await deployCourierInstallEndpoint().json().catch(() => ({ error: "its answer could not be read" })) as { ok?: boolean; error?: string };
  if (!inst.ok) return fail(`the copy was refused (${inst.error ?? "no reason given"}); the courier keeps running its old code`);
  const r = await restart();
  const codes = `code ${old ? old.slice(0, 12) : "(incomplete)"} -> ${src.slice(0, 12)}`;
  if (!r.ok) {
    loopAudit("_install", "courier-updated", `automatic: ${codes}; the restart failed: ${r.error ?? "no reason given"}`);
    say(`PROMPIT updated the courier's code, but could not restart it: ${r.error ?? "no reason given"}. It may still run its old code: open DEPLOY, press Courier, then restart.`, true);
    return { done: "failed", why: r.error ?? "the restart failed" };
  }
  if (r.restarted && r.running_current === false) {
    loopAudit("_install", "courier-updated", `automatic: ${codes}; restarted (${r.how}), but it runs other code than this PROMPIT's`);
    say("PROMPIT updated the courier's code and restarted it, but it runs other code than this PROMPIT's. Open DEPLOY, press Courier, then restart.", true);
    return { done: "failed", why: "it runs other code after the restart" };
  }
  loopAudit("_install", "courier-updated", `automatic: ${codes}; ${r.restarted ? `restarted (${r.how})` : "it was not running, so it runs the new code when it next starts"}`);
  say(r.restarted ? "PROMPIT updated the courier's code to this version's and restarted it." : "PROMPIT updated the courier's code to this version's. The courier was not running; it runs the new code when it next starts.", false);
  return { done: "updated", why: r.restarted ? "updated and restarted" : "updated; it was not running" };
}

/** Copies the courier's SOURCE to its folder and writes a config with
 *  everything but the token. Never touches an existing courier.json or
 *  state file, and never reads either. */
export function deployCourierInstallEndpoint(): Response {
  const { courier } = deployDirs();
  const srcDir = joinPath(SCRIPT_DIR, "courier");
  if (!isFile(joinPath(srcDir, "courier.ts"))) return json({ error: "the courier source is missing from the install (courier/ folder)" }, 500);
  // v12.69 (S12): every file first, so a changed one stops the copy before anything is written.
  for (const f of courierFilesHere()) {
    const from = joinPath(srcDir, f);
    if (!isFile(from)) continue;
    let why: string | null;
    try { why = courierSourceRefusal(f, Deno.readFileSync(from)); } catch (e) { why = `courier/${f} could not be read: ${(e as Error).message}`; }
    if (why) return json({ error: why }, 409);
  }
  // The launcher runs the courier on the Deno PROMPIT itself runs on (v11.91),
  // not whatever `deno` PATH finds, if any.
  const F = courierFlavor();
  const deno = courierDenoPath(Deno.execPath());
  // Off Windows (v12.12) the path goes into courier.sh, whose quoting has its own refusals.
  const launcherDeno = IS_WIN ? deno : courierShDenoPath(Deno.execPath());
  // Off Windows (v12.12) the loop folder goes into courier.sh inside double
  // quotes, so this install's own path must pass the same refusal a service
  // folder does.
  // v12.75 (review K2): on Windows too, by what courier.bat's quoted `set` line cannot keep literal.
  {
    const bad = IS_WIN ? courierBatPathRefusal(LOOP_DIR) : deployPathRefusal(LOOP_DIR);
    if (bad) return json({ error: `this install's folder cannot be written into ${F.file}: ${bad}` }, 400);
  }
  // v12.75 (review K6): the courier writes its whole folder, so the folder may not be a drive or hold PROMPIT.
  const cbad = courierDirRefusal(courier);
  if (cbad) return json({ error: cbad }, 400);
  try {
    // Off Windows the folder is its owner's alone from the start (v12.12): it
    // will hold the Gotify token and any webhook addresses.
    Deno.mkdirSync(courier, { recursive: true, ...(IS_WIN ? {} : { mode: 0o700 }) });
    if (!IS_WIN) Deno.chmodSync(courier, 0o700);
    // v12.6: the run line is the connectors' generated one, so a reinstall
    // keeps what the operator switched on instead of dropping it.
    const plan = connectorsPlan(state().connectors, state().projects, chatKey);
    const runLine = F.runLine({ folders: plan.folders, net: plan.net });
    for (const f of courierFilesHere()) {
      const from = joinPath(srcDir, f);
      if (!isFile(from)) continue;
      // v12.69 (S12): and the bytes actually copied are the ones checked.
      const bytes = Deno.readFileSync(from);
      const changed = courierSourceRefusal(f, bytes);
      if (changed) throw new Error(changed);
      let text = new TextDecoder().decode(bytes);
      if (f === F.file) {
        text = IS_WIN ? rewriteCourierBat(text, LOOP_DIR, `127.0.0.1:${GOTIFY_PORT}`, deno) : rewriteCourierSh(text, LOOP_DIR, `127.0.0.1:${GOTIFY_PORT}`, launcherDeno);
        const r = F.withLine(text, runLine, null);
        if ("error" in r) throw new Error(r.error);
        text = r.text;
      }
      writeFileAtomic(joinPath(courier, f), text);
      if (!IS_WIN && f === F.file) Deno.chmodSync(joinPath(courier, f), 0o755);
    }
    writeFileAtomic(joinPath(courier, "connectors.json"), JSON.stringify(plan.file, null, 2) + "\n");
    if (state().connectors) mutateState((st) => { if (st.connectors) st.connectors.applied = { at: new Date().toISOString(), line_sha: sha256HexSync(runLine) }; });
    const cfg = joinPath(courier, "courier.json");
    if (!isFile(cfg)) {
      writeFileAtomic(cfg, JSON.stringify({
        "//": "Written by PROMPIT's DEPLOY panel; PROMPIT never reads this file. Replace PASTE-THE-APPLICATION-TOKEN-HERE with the Gotify application token. Each Discord destination you save in DEPLOY gets its own line under discord_webhooks with a PASTE-... placeholder: replace only that text with its webhook address. Keep the quotes.",
        alerts: ALERTS_FILE, gotify_url: `http://127.0.0.1:${GOTIFY_PORT}`, gotify_token: "PASTE-THE-APPLICATION-TOKEN-HERE",
        poll_seconds: 15, heartbeat_minutes: 30, digest_hour: 8, include_detail: false,
        // v12.27: the Discord section is there from the start, so nothing is ever added by hand.
        discord_webhooks: Object.fromEntries((state().connectors?.discord.destinations ?? []).filter((d) => d.kind !== "bot").map((d) => [d.name, discordPlaceholder(d.name)])),
        // v12.30: and the bot token's line, when a destination is a bot channel.
        ...((state().connectors?.discord.destinations ?? []).some((d) => d.kind === "bot") ? { discord_bot_token: DISCORD_BOT_TOKEN_PLACEHOLDER } : {}),
      }, null, 2) + "\n");
      // It will hold the token: its owner's alone, like the folder (v12.12, measured 664 before).
      if (!IS_WIN) Deno.chmodSync(cfg, 0o600);
    }
    if (IS_WIN) {
      const acl = lockCourierDirWindowsSync(courier);
      loopAudit("_install", "courier-acl", `${courier}: ${acl.note}`);
    }
  } catch (e) { return json({ error: `could not set up the courier folder: ${(e as Error).message}` }, 500); }
  loopAudit("_install", "courier-installed", `${courier}; deno ${launcherDeno ?? `from PATH (this Deno's path cannot be written into ${F.file} safely)`}`);
  // 25 November 2026: an update that waited for the operator is made now.
  courierUpdateWaits = null;
  return json({ ok: true, dir: courier, config: joinPath(courier, "courier.json"), deno: launcherDeno });
}

export async function deployOpenEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const what = String(body.what ?? "");
  const { gotify, courier } = deployDirs();
  // The shelf folder is made on first open (v11.81): an empty folder beside
  // the server, by the operator's own press, so there is somewhere to put the
  // first library.
  if (what === "shelf-dir") {
    try { Deno.mkdirSync(SHELF_DIR, { recursive: true }); } catch (e) { return json({ error: `could not make ${SHELF_DIR}: ${(e as Error).message}` }, 500); }
    if (IS_WIN) await launchTool("explorer", [SHELF_DIR], 5_000);
    else await xdgOpen(SHELF_DIR);
    return json({ ok: true, target: SHELF_DIR });
  }
  if (what.startsWith("url:")) {
    // Off Windows (v12.12) Tailscale's page is its Linux one, and the browser
    // is whatever the desktop's xdg-open answers with.
    const key = what.slice(4);
    const url = key === "tailscale" && !IS_WIN ? TAILSCALE_LINUX_URL : DEPLOY_URLS[key];
    if (!url) return json({ error: "unknown page" }, 400);
    const r = IS_WIN ? await launchTool("rundll32", ["url.dll,FileProtocolHandler", url], 5_000) : { code: await xdgOpen(url) ? 0 : -1 };
    return r.code === 0 ? json({ ok: true, url }) : json({ error: "could not open a browser; open this yourself", url }, 500);
  }
  if (what.startsWith("secret:")) {
    // v12.50: the courier's own entry window for one secret. PROMPIT starts it with the field's NAME and
    // nothing else, in a console of its own, with no input pipe of PROMPIT's: what is typed there goes
    // from that window's keyboard into courier.json and never passes through this process.
    const field = what.slice("secret:".length);
    const names = (state().connectors?.discord?.destinations ?? []).filter((x) => x.kind !== "bot").map((x) => x.name);
    if (!courierSecretFieldOk(field, names)) return json({ error: "there is no such secret to enter" }, 400);
    if (!isFile(joinPath(courier, "courier.json"))) return json({ error: "set the courier up first (PHONE ALERTS, Courier, set up)" }, 404);
    if (!isFile(joinPath(courier, "setup.ts"))) return json({ error: "the courier's code is older than this PROMPIT's: first press Courier in DEPLOY, then update code" }, 409);
    const bad = deployPathRefusal(courier);
    if (bad) return json({ error: `the courier's folder cannot be opened this way: ${bad}` }, 400);
    const deno = courierDenoPath(Deno.execPath());
    // v12.75 (review K2): cmd reads the window's command line, and a path with no space is not quoted on its way there.
    // MEASURED: `C:\A&B\deno.exe` ran `B\deno.exe` as a second command.
    if (!deno || (IS_WIN && /[&|^<>]/.test(deno))) return json({ error: "this Deno's path cannot be handed to a window safely: open courier.json instead" }, 400);
    const args = secretWindowArgs(courier, field);
    const command = [deno, ...args].map((a) => /[\s"']/.test(a) ? `"${a}"` : a).join(" ");
    let opened = false;
    if (IS_WIN) opened = (await launchTool("cmd", ["/c", "start", SECRET_WINDOW_TITLE, deno, ...args], 5_000, courier)).code === 0;
    else {
      const term = linuxTerminal();
      opened = !!term && linuxDetach(term.bin, [...term.pre, deno, ...args], courier);
    }
    loopAudit("_install", "secret-window", `${field}: ${opened ? "the courier's entry window was opened" : "no window could be opened; the command was shown"}`);
    return opened ? json({ ok: true, field }) : json({ error: "no window could be opened here. Run this in a terminal instead:", command }, 500);
  }
  const targets: Record<string, string | null> = {
    "courier-config": isFile(joinPath(courier, "courier.json")) ? joinPath(courier, "courier.json") : null,
    "courier-dir": isDir(courier) ? courier : null,
    "gotify-dir": isDir(gotify) ? gotify : null,
    "install-dir": SCRIPT_DIR,
    downloads: await userProfileDir().then((p) => p ? joinPath(p, "Downloads") : null),
  };
  const target = targets[what];
  if (target === undefined) return json({ error: "unknown target" }, 400);
  if (!target) return json({ error: "it does not exist yet" }, 404);
  if (!IS_WIN) {
    // courier.json in the desktop's text editor, never a browser; folders in its file manager (v12.12).
    const opened = what === "courier-config" ? await openTextFile(target) : await xdgOpen(target);
    return opened ? json({ ok: true, target }) : json({ error: `could not open it; it is at ${target}` }, 500);
  }
  const r = what === "courier-config"
    ? await launchTool("cmd", ["/c", "start", "", windowsTool(WINDOWS_PROGRAMS.notepad), target], 5_000)
    : await launchTool("explorer", [target], 5_000);
  // explorer returns 1 even on success; existence was checked above.
  return json({ ok: true, target, code: r.code });
}

/** What "start with Windows" does for each service asked about (v11.91),
 *  pure over the task list so the choices can be tested without Task
 *  Scheduler. ON: nothing when this install already has a task for the
 *  service (whatever its name), else register this install's own name. OFF:
 *  remove every task of this install's, and nothing else. A task that runs
 *  another install's launcher is never in the plan. */
export function autostartPlan(
  tasks: SchedTask[],
  want: { which: "gotify" | "courier"; enable: boolean; launcher: string; mine: string; description: string }[],
): { plan: { name: string; launcher: string; enable: boolean; description?: string }[]; already: string[] } {
  const plan: { name: string; launcher: string; enable: boolean; description?: string }[] = [];
  const already: string[] = [];
  for (const w of want) {
    const owned = ownedTasks(tasks, TASK_BASES[w.which], w.launcher, w.mine);
    if (w.enable) {
      if (owned.length) already.push(owned[0]);
      else plan.push({ name: w.mine, launcher: w.launcher, enable: true, description: w.description });
    } else for (const name of owned) plan.push({ name, launcher: w.launcher, enable: false });
  }
  return { plan, already };
}

export async function deployAutostartEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const { gotify, courier } = deployDirs();
  const L = taskLaunchers();
  const want: { which: "gotify" | "courier"; enable: boolean; launcher: string; mine: string; description: string }[] = [];
  if (typeof body.gotify === "boolean") {
    if (body.gotify && !isFile(L.gotify)) return json({ error: `no ${gotifyLauncher()} in ${gotify}; install Gotify first` }, 400);
    want.push({ which: "gotify", enable: body.gotify, launcher: L.gotify, mine: installTaskName(TASK_GOTIFY), description: `Gotify for the PROMPIT install at ${SCRIPT_DIR}` });
  }
  if (typeof body.courier === "boolean") {
    if (body.courier && !isFile(L.courier)) return json({ error: `no ${courierLauncher()} in ${courier}; set up the courier first` }, 400);
    want.push({ which: "courier", enable: body.courier, launcher: L.courier, mine: installTaskName(TASK_COURIER), description: `The courier for the PROMPIT install at ${SCRIPT_DIR}` });
  }
  if (!want.length) return json({ error: "nothing to do" }, 400);
  if (!IS_WIN) return await linuxAutostart(want);
  // Which tasks are this install's is read from Task Scheduler every time. A
  // list that cannot be read is a refusal: guessing could start a second
  // courier beside the first, or remove another install's.
  const listed = await listPrompitTasks();
  if (!listed) return json({ error: "could not read Task Scheduler's list of tasks, so nothing was changed" }, 500);
  const { plan, already } = autostartPlan(listed, want);
  if (plan.length) {
    let script: string;
    try { script = autostartScript(plan); } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400); }
    const r = await runPowershellScript(script);
    if (r.code !== 0 || !/^ok\s*$/m.test(r.out)) return json({ error: `Task Scheduler refused: ${(r.err || r.out).slice(0, 300)}` }, 500);
    loopAudit("_install", "autostart", plan.map((t) => `${t.name}: ${t.enable ? "on" : "off"}`).join(", "));
  }
  return json({ ok: true, tasks: plan.map((t) => ({ name: t.name, enabled: t.enable })), already });
}

/** "Start at login" off Windows (v12.12): a systemd user service per service,
 *  this install's own name, restarted a minute after it stops. The same rules
 *  as the tasks: ON leaves an enabled unit that runs this launcher alone, and
 *  OFF removes only this install's units. A folder that cannot be read is a
 *  refusal, never a guess. */
async function linuxAutostart(want: { which: "gotify" | "courier"; enable: boolean; launcher: string; description: string }[]): Promise<Response> {
  const home = await userProfileDir();
  if (!home) return json({ error: "PROMPIT cannot name your home folder, so it cannot register a service" }, 500);
  const badInstall = deployPathRefusal(SCRIPT_DIR);
  if (badInstall) return json({ error: `this install's folder cannot go into a systemd unit: ${badInstall}` }, 400);
  const units = readPrompitUnits(home);
  if (!units) return json({ error: "could not read your systemd user folder, so nothing was changed" }, 500);
  const done: { name: string; enabled: boolean }[] = [];
  const already: string[] = [];
  for (const w of want) {
    const bad = deployPathRefusal(w.launcher);
    if (bad) return json({ error: `${w.which}: the launcher path cannot go into a systemd unit, ${bad}: ${w.launcher}` }, 400);
    const owned = ownedUnits(units, w.which, w.launcher, unitName(w.which, SCRIPT_DIR));
    if (w.enable) {
      if (owned.length && (await unitEnabled(owned[0] + ".service")) === true) { already.push(owned[0]); continue; }
      const name = owned[0] ?? unitName(w.which, SCRIPT_DIR);
      const exec = ["/bin/sh", w.launcher, ...(w.which === "courier" ? ["--service"] : [])];
      const text = serviceUnitText({ description: w.description, exec, workDir: parentDir(w.launcher) ?? SCRIPT_DIR });
      const r = await installUnits(home, [{ name: name + ".service", text }], name + ".service");
      if ("error" in r) return json({ error: r.error }, 500);
      done.push({ name, enabled: true });
    } else {
      for (const name of owned) {
        const r = await removeUnits(home, [name + ".service"], name + ".service");
        if ("error" in r) return json({ error: r.error }, 500);
        done.push({ name, enabled: false });
      }
    }
  }
  if (done.length) loopAudit("_install", "autostart", done.map((t) => `${t.name}: ${t.enabled ? "on" : "off"}`).join(", "));
  return json({ ok: true, tasks: done, already });
}

/** "start now" without a scheduled task (v11.23): launch the service's own
 *  launcher, detached in its own window, from the folder the operator
 *  configured. Only the two launchers PROMPIT wrote or shipped; the same act
 *  as the operator's double-click, and nothing is read on the way. */
export async function deployStartEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const t = deployStartTarget(body.what, deployDirs());
  if ("error" in t) return json({ error: t.error }, 400);
  if (!isFile(joinPath(t.dir, t.bat))) return json({ error: `${t.bat} is not in ${t.dir}; set ${t.label} up first` }, 404);
  if (!IS_WIN) {
    // Off Windows (v12.12): a transient systemd user service, which outlives
    // PROMPIT the way the launcher's own console window does on Windows.
    const launcher = joinPath(t.dir, t.bat);
    const bad = deployPathRefusal(launcher);
    if (bad) return json({ error: `the launcher path cannot go into a systemd unit, ${bad}: ${launcher}` }, 400);
    const which: UnitKind = body.what === "gotify" ? "gotify" : "courier";
    const r = await startTransient(unitName(which, SCRIPT_DIR) + "-now", ["/bin/sh", launcher, ...(which === "courier" ? ["--service"] : [])], t.dir);
    if (r.code !== 0) return json({ error: `could not start ${t.label}: ${(r.err || r.out).slice(0, 200)}` }, 500);
    loopAudit("_install", "started", `${t.label} via ${t.bat} in ${t.dir}, as a transient systemd unit`);
    return json({ ok: true });
  }
  // `start` returns at once; the launcher keeps its own console window, so
  // closing PROMPIT does not take the service with it.
  const r = await launchTool("cmd", ["/c", "start", "", "/D", t.dir, t.bat], 10_000, t.dir);
  if (r.code !== 0) return json({ error: `could not start ${t.label}: ${r.err || `cmd exit code ${r.code}`}` }, 500);
  loopAudit("_install", "started", `${t.label} via ${t.bat} in ${t.dir}`);
  return json({ ok: true });
}

/** "start now" through the scheduled task: THIS install's task only
 *  (v11.91), looked up again at the press. Before, the task was named, not
 *  found, so a second install ran main's task instead of its own. */
export async function deployRunTaskEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const which = body.task === "gotify" || body.task === "courier" ? body.task : null;
  if (!which) return json({ error: "unknown task" }, 400);
  const label = which === "gotify" ? "Gotify" : "the courier";
  if (!IS_WIN) {
    // This install's own unit (v12.12), looked up again at the press.
    const lin = await linuxServices();
    if (!lin.listed) return json({ error: "could not read your systemd user folder, so nothing was started" }, 500);
    const unit = lin.own[which as UnitKind];
    if (!unit) return json({ error: `This install has no service for ${label}. A unit that runs another install's launcher is not started from here.` }, 409);
    const r = await systemctlUser(["start", unit + ".service"], 30_000);
    if (r.code !== 0) return json({ error: `could not start ${unit}: ${(r.err || r.out).slice(0, 200)}` }, 500);
    loopAudit("_install", "started", `${label} via its systemd unit ${unit}`);
    return json({ ok: true, task: unit });
  }
  const listed = await listPrompitTasks();
  if (!listed) return json({ error: "could not read Task Scheduler's list of tasks, so nothing was started" }, 500);
  const name = ownTask(listed, which);
  if (!name) return json({ error: `This install has no scheduled task for ${label}. A task that runs another install's launcher is not started from here.` }, 409);
  const r = await runTool("schtasks", ["/Run", "/TN", name], 15_000);
  if (r.code !== 0) return json({ error: `could not start ${name}: ${(r.err || r.out).slice(0, 200)}` }, 500);
  loopAudit("_install", "started", `${label} via its scheduled task ${name}`);
  return json({ ok: true, task: name });
}

/** The watchdog off Windows (v12.12): watchdog.sh every 5 minutes, as a
 *  systemd user timer and the oneshot service it starts, under this install's
 *  own name. No admin: it runs under the operator's account. */
async function linuxWatchdog(restart: boolean): Promise<Response> {
  const home = await userProfileDir();
  if (!home) return json({ error: "PROMPIT cannot name your home folder, so it cannot register the watchdog" }, 500);
  const script = joinPath(joinPath(SCRIPT_DIR, "deploy"), "watchdog.sh");
  if (!isFile(script)) return json({ error: "watchdog.sh is missing from deploy/" }, 500);
  const bad = deployPathRefusal(SCRIPT_DIR);
  if (bad) return json({ error: `this install's folder cannot go into a systemd unit: ${bad}` }, 400);
  const units = readPrompitUnits(home);
  if (!units) return json({ error: "could not read your systemd user folder, so nothing was changed" }, 500);
  const name = ownedUnits(units, "watchdog", script, unitName("watchdog", SCRIPT_DIR))[0] ?? unitName("watchdog", SCRIPT_DIR);
  const exec = ["/bin/sh", script, "--install", SCRIPT_DIR, ...(restart ? ["--restart"] : [])];
  const r = await installUnits(home, [
    { name: name + ".service", text: serviceUnitText({ description: `The watchdog for the PROMPIT install at ${SCRIPT_DIR}`, exec, workDir: SCRIPT_DIR, oneshot: true }) },
    { name: name + ".timer", text: timerUnitText(`Runs ${name}.service every 5 minutes`, 5) },
  ], name + ".timer");
  if ("error" in r) return json({ error: r.error }, 500);
  loopAudit("_install", "watchdog", `${name}: on, every 5 minutes${restart ? ", restarts a dead PROMPIT" : ""}`);
  return json({ ok: true, unit: name });
}

/** One argument for Windows PowerShell 5.1's Start-Process -ArgumentList,
 *  which joins the list with spaces and quotes nothing: measured, a projects
 *  folder `C:\LOOP TESTS` arrived as `C:\LOOP` with `TESTS` left over, and so
 *  did an install folder or task name with a space. Each argument is wrapped
 *  in double quotes, and trailing backslashes are doubled, or `"D:\"` would
 *  escape its own closing quote (measured: the next argument was swallowed).
 *  A Windows path cannot hold a double quote, and none of the flags do. */
export function startProcessArg(s: string): string {
  return `"${s.replace(/(\\+)$/, "$1$1")}"`;
}

/** The whole -ArgumentList, each argument wrapped for Start-Process and then
 *  single-quoted for the PowerShell line that carries it. */
export function startProcessArgList(args: string[]): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  return args.map(startProcessArg).map(q).join(",");
}

/** Launches one of the two admin scripts ELEVATED. Windows shows the UAC
 *  prompt; the script's own window stays open for its prompts and output. */
export async function deployElevatedEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const which = String(body.script ?? "");
  if (!IS_WIN) {
    // Off Windows (v12.12) neither needs PROMPIT to hold admin rights. The
    // Prop user is made by a command the operator runs with sudo; PROMPIT
    // shows it and runs nothing. The watchdog is a timer under their own
    // account, which needs no admin at all.
    if (which === "butler-user") {
      const d = deployDirCheck(body.projects, "the projects folder");
      if ("error" in d) return json({ error: d.error }, 400);
      const bad = deployPathRefusal(SCRIPT_DIR);
      if (bad) return json({ error: `this install's folder cannot be put in the command: ${bad}` }, 400);
      loopAudit("_install", "butler-user-command", `shown for projects ${d.dir}; PROMPIT runs nothing with sudo`);
      return json({ ok: true, command: propSetupCommand(SCRIPT_DIR, d.dir) });
    }
    if (which === "watchdog") return await linuxWatchdog(body.restart === true);
    return json({ error: "unknown script" }, 400);
  }
  let script: string; const args: string[] = ["-Install", SCRIPT_DIR];
  if (which === "butler-user") {
    script = joinPath(joinPath(SCRIPT_DIR, "deploy"), "setup-butler-user.ps1");
    const d = deployDirCheck(body.projects, "the projects folder");
    if ("error" in d) return json({ error: d.error }, 400);
    args.push("-Projects", d.dir);
  } else if (which === "watchdog") {
    script = joinPath(joinPath(SCRIPT_DIR, "deploy"), "register-watchdog.ps1");
    if (body.restart === true) args.push("-Restart");
    // This install's own task name (v11.91): the script's default is the bare
    // name every install shared, so a second install's watchdog replaced the
    // first's.
    args.push("-TaskName", installTaskName(TASK_WATCHDOG));
  } else return json({ error: "unknown script" }, 400);
  if (!isFile(script)) return json({ error: `${baseName(script)} is missing from deploy/` }, 500);
  const inner = startProcessArgList(["-NoProfile", "-ExecutionPolicy", "Bypass", "-NoExit", "-File", script, ...args]);
  // Audit S2: the elevated PowerShell by its full path too, as a PowerShell literal (not an argument for the program).
  const elevated = `'${windowsTool(WINDOWS_PROGRAMS.powershell).replace(/'/g, "''")}'`;
  const r = await runTool("powershell", ["-NoProfile", "-Command", `Start-Process -FilePath ${elevated} -Verb RunAs -ArgumentList ${inner}`], 15_000);
  if (r.code !== 0) return json({ error: `could not launch: ${(r.err || r.out).slice(0, 200)} (a declined UAC prompt lands here too)` }, 500);
  loopAudit("_install", "elevated", `${which} launched`);
  return json({ ok: true });
}

/* ---- restarting the courier (v12.34) ---------------------------------------
 * The operator, 3 October 2026, after update code needed the machine restarted: "what a crap update
 * if users need to restart their pc or vm every new code update". The courier reads its code and its
 * permission line once, when it starts, so after update code, and after a Save & apply that changed
 * what it may reach, PROMPIT restarts it itself:
 *
 *   - only THIS install's courier. Its processes are found by the courier folder in their command
 *     line (deno's carries it: courier.bat runs it with --allow-write="%~dp0."), edge-checked as
 *     taskRunsLauncher is, so another install's courier (the desktop build's beside main) is never
 *     in the list; never by image name;
 *   - listed BEFORE its task is stopped, so a courier the task's one-minute repetition starts in
 *     between (already running the new code) is not in the list and is left running;
 *   - cmd before deno: once deno ends, cmd reads courier.bat again from the byte where it stopped,
 *     and update code has just rewritten that file (v12.29 measured cmd running a piece of a line);
 *   - each process stopped by its id, and only while its command line is still the one listed,
 *     compared by digest, so no command line is ever written into the script;
 *   - started again by its own task, or by its launcher as "start" does when it has none;
 *   - done only when the courier's own report, written AFTER it was stopped, says which code it runs.
 * Off Windows it is this install's systemd unit (restarted), or the transient one "start" made
 * (stopped, and started again). A courier that is not running is not started. */

/** One process as Windows lists it. `cmd` is "" when its command line cannot be read (another user's). */
export interface WinProc { pid: number; ppid: number; name: string; cmd: string }

/** Whether `want` (a path) is in `hay` (a command line) as a whole path: without case, with either
 *  slash, after a quote, a space, = or a comma (or nothing), and before one of `after` (or nothing). */
export function pathInCommand(hay: string, want: string, after: string): boolean {
  const norm = (s: string) => String(s ?? "").replace(/\//g, "\\").toLowerCase();
  const h = norm(hay), w = norm(want);
  if (!w) return false;
  for (let i = h.indexOf(w); i !== -1; i = h.indexOf(w, i + 1)) {
    const before = i === 0 ? "" : h[i - 1];
    const next = h[i + w.length] ?? "";
    if ((before === "" || "\"' =,".includes(before)) && (next === "" || after.includes(next))) return true;
  }
  return false;
}

/** The processes that are this install's courier, in the order they are stopped: the launcher's cmd
 *  (named by courier.bat's path, or the parent of a courier deno), then deno, then the hidden console
 *  host a scheduled task runs it in. `unseen` counts deno processes whose command line could not be
 *  read: one of them might be the courier, so nothing is then said to be "not running". Pure. */
export function courierProcesses(list: WinProc[], folder: string): { stop: WinProc[]; unseen: number } {
  const dir = String(folder ?? "").replace(/\//g, "\\").replace(/\\+$/, "");
  if (!dir) return { stop: [], unseen: 0 };
  const bat = dir + "\\courier.bat";
  const name = (p: WinProc) => String(p.name ?? "").toLowerCase();
  const deno = list.filter((p) => name(p) === "deno.exe" && pathInCommand(p.cmd, dir, "\\\"' ") && /(^|[\s"'\\/])courier\.ts(["'\s]|$)/i.test(p.cmd));
  const cmds = list.filter((p) => name(p) === "cmd.exe" && (pathInCommand(p.cmd, bat, "\"' ") || deno.some((d) => d.ppid === p.pid)));
  const hosts = list.filter((p) => name(p) === "conhost.exe" && pathInCommand(p.cmd, bat, "\"' "));
  const unseen = list.filter((p) => name(p) === "deno.exe" && !String(p.cmd ?? "").trim()).length;
  return { stop: [...cmds, ...deno, ...hosts], unseen };
}

/** What Windows lists, as COURIER_PROC_PS prints it. Null = not a listing: the caller restarts nothing. */
export function parseProcList(text: string): WinProc[] | null {
  const t = String(text ?? "").trim();
  if (!t) return null;
  let v: unknown;
  try { v = JSON.parse(t); } catch { return null; }
  const out: WinProc[] = [];
  for (const x of Array.isArray(v) ? v : [v]) {
    if (!x || typeof x !== "object") return null;
    const o = x as Record<string, unknown>;
    const pid = Number(o.pid), ppid = Number(o.ppid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    out.push({ pid, ppid: Number.isInteger(ppid) ? ppid : 0, name: String(o.name ?? ""), cmd: o.cmd === null || o.cmd === undefined ? "" : String(o.cmd) });
  }
  return out;
}

/** Every deno, cmd and console host with its parent and command line, as UTF-8 JSON. */
export const COURIER_PROC_PS = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$p = @(Get-CimInstance Win32_Process -Filter \"Name = 'deno.exe' OR Name = 'cmd.exe' OR Name = 'conhost.exe'\" | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name; cmd = [string]$_.CommandLine } })",
  "ConvertTo-Json -InputObject $p -Depth 3 -Compress",
].join("\r\n") + "\r\n";

/** The PowerShell that stops the courier (v12.34): its task first, so Task Scheduler does not count
 *  what follows as a failure to restart, then each listed process by id while its command line still
 *  hashes to the one listed. Only digits, hex and this install's task name are written into it. Pure. */
export function courierStopScript(stop: WinProc[], task: string | null): string {
  if (task !== null && !/^PROMPIT courier( [0-9a-f]{8})?$/i.test(task)) throw new Error(`not a courier task name: ${task}`);
  // Measured on Windows (v12.34): a function named H was never called, because H is an alias of
  // Get-History and an alias wins over a function; the check threw inside its `if` and the stop below
  // it ran anyway. So the digest has a name no alias has, and any error stops nothing: Stop is the
  // preference, and each process is judged inside its own try.
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "$sha = [Security.Cryptography.SHA256]::Create()",
    "function Get-CourierDigest([string]$s) { -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($s)) | ForEach-Object { $_.ToString('x2') }) }",
  ];
  if (task) lines.push(`try { Stop-ScheduledTask -TaskName '${task}' -ErrorAction Stop; 'task stopped' } catch { 'task not stopped' }`);
  // `+= ,@(...)`: a one-element @(@(...)) would flatten into the pair itself.
  lines.push("$want = @()");
  for (const p of stop) lines.push(`$want += ,@(${Math.trunc(p.pid)}, '${sha256HexSync(p.cmd)}')`);
  lines.push(
    "foreach ($w in $want) {",
    "  try {",
    "    $p = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $w[0])",
    "    if (-not $p) { 'gone ' + $w[0]; continue }",
    "    $d = Get-CourierDigest ([string]$p.CommandLine)",
    "    if ($d -ne $w[1]) { 'changed ' + $w[0]; continue }",
    "    Stop-Process -Id $w[0] -Force",
    "    'stopped ' + $w[0]",
    "  } catch { 'refused ' + $w[0] }",
    "}",
    "'ok'",
  );
  return lines.join("\r\n") + "\r\n";
}

/** Stop and start this install's courier on Windows. `how` null = it was not running. */
async function restartCourierWindows(courier: string, alive: boolean): Promise<{ how: string | null; note?: string } | { error: string }> {
  const listed = await runPowershellScript(COURIER_PROC_PS, 30_000);
  const procs = listed.code === 0 ? parseProcList(listed.out) : null;
  if (!procs) return { error: "could not list the running programs, so the courier was not restarted" };
  const { stop, unseen } = courierProcesses(procs, courier);
  // A list that cannot be read is a refusal, as everywhere in DEPLOY: read as "no task", the courier would be started
  // by its launcher while its task, still registered, started a second one within a minute.
  const tasks = await listPrompitTasks();
  if (!tasks) return { error: "could not read Task Scheduler's list of tasks, so the courier was not restarted" };
  const task = ownTask(tasks, "courier");
  if (!stop.length) {
    if (unseen) return { error: "Windows would not show every running program's command line, so the courier's could not be told apart and it was not restarted" };
    if (alive) return { error: `the courier reports in, but no courier is running from ${courier}, so it was not restarted` };
    return { how: null, note: "the courier is not running, so there was nothing to restart" };
  }
  let script: string;
  try { script = courierStopScript(stop, task); } catch (e) { return { error: (e as Error).message }; }
  const r = await runPowershellScript(script, 60_000);
  if (r.code !== 0 || !/^ok\s*$/m.test(r.out)) return { error: `could not stop the courier: ${(r.err || r.out).slice(0, 300)}` };
  const refused = (r.out.match(/^refused \d+/gm) ?? []).length;
  if (refused) return { error: `Windows refused to stop ${refused} of the courier's ${stop.length} program(s); it was not started again` };
  if (task) {
    const s = await runTool("schtasks", ["/Run", "/TN", task], 15_000);
    if (s.code !== 0) return { error: `stopped, but its task ${task} did not start: ${(s.err || s.out).slice(0, 200)}` };
    return { how: `its scheduled task ${task}` };
  }
  const s = await launchTool("cmd", ["/c", "start", "", "/D", courier, "courier.bat"], 10_000, courier);
  if (s.code !== 0) return { error: `stopped, but courier.bat did not start: ${s.err || `cmd exit code ${s.code}`}` };
  return { how: "courier.bat, in its own window" };
}

/** Is this unit running now (v12.34). Null = cannot tell. */
async function unitActive(unit: string): Promise<boolean | null> {
  const r = await systemctlUser(["is-active", unit], 10_000);
  const s = r.out.trim().split(/\r?\n/)[0] ?? "";
  if (s === "active" || s === "activating" || s === "reloading") return true;
  if (/^(inactive|failed|deactivating|unknown)$/.test(s)) return false;
  return null;
}

/** Stop and start this install's courier off Windows. `how` null = it was not running. */
async function restartCourierLinux(courier: string, alive: boolean): Promise<{ how: string | null; note?: string } | { error: string }> {
  const lin = await linuxServices();
  if (!lin.listed) return { error: "could not read your systemd user folder, so the courier was not restarted" };
  const unit = lin.own.courier;
  if (unit && await unitActive(unit + ".service") === true) {
    const r = await systemctlUser(["restart", unit + ".service"], 30_000);
    if (r.code !== 0) return { error: `could not restart ${unit}: ${(r.err || r.out).slice(0, 200)}` };
    return { how: `its systemd unit ${unit}` };
  }
  // What "start" made (deployStartEndpoint): a transient unit, stopped and made again rather than
  // restarted, since a transient unit has no file to restart from.
  const now = unitName("courier", SCRIPT_DIR) + "-now";
  if (await unitActive(now + ".service") === true) {
    const launcher = joinPath(courier, COURIER_SH);
    const bad = deployPathRefusal(launcher);
    if (bad) return { error: `the launcher path cannot go into a systemd unit, ${bad}: ${launcher}` };
    const st = await systemctlUser(["stop", now + ".service"], 30_000);
    if (st.code !== 0) return { error: `could not stop ${now}: ${(st.err || st.out).slice(0, 200)}` };
    // --collect unloads the stopped unit; its name may take a moment to come free.
    let r = { code: -1, out: "", err: "" };
    for (let i = 0; i < 5; i++) {
      r = await startTransient(now, ["/bin/sh", launcher, "--service"], courier);
      if (r.code === 0) break;
      await new Promise((res) => setTimeout(res, 500));
    }
    if (r.code !== 0) return { error: `stopped, but could not start it again: ${(r.err || r.out).slice(0, 200)}` };
    return { how: "its launcher, as a transient systemd unit" };
  }
  if (alive) return { error: "the courier reports in, but not from a systemd unit of this install (was it started by hand?), so it was not restarted: stop it, then press start" };
  return { how: null, note: "the courier is not running, so there was nothing to restart" };
}

/** What a restart came to. `restarted` false with ok true: it was not running. */
export interface CourierRestart { ok: boolean; restarted: boolean; how?: string; note?: string; error?: string; running_current?: boolean; restart_needed?: boolean; waited_ms?: number }

/** Whether the courier's report says it is up again (v12.34): written at or after `since`, by code
 *  `src`. Null = no such report yet. Pure over the report. */
export function courierBackUp(report: Record<string, unknown> | null, since: number, src: string | null): { error?: string; running_current: boolean; restart_needed: boolean } | null {
  const at = report && typeof report.at === "string" ? Date.parse(report.at) : NaN;
  if (!report || !Number.isFinite(at) || at < since) return null;
  if (typeof report.startup_error === "string" && report.startup_error) return { error: `it started again and stopped: ${report.startup_error}`, running_current: false, restart_needed: false };
  const d = report.discord && typeof report.discord === "object" ? report.discord as Record<string, unknown> : null;
  return { running_current: !!src && report.code_sha === src, restart_needed: d?.restart_needed === true };
}

/** A restart in flight; two presses never run two. Taken synchronously. */
let courierRestarting = false;

/** Restart this install's courier and wait for its own report (v12.34). */
export async function restartCourier(opts: { waitMs?: number; pollMs?: number } = {}): Promise<CourierRestart> {
  if (courierRestarting) return { ok: false, restarted: false, error: "a restart of the courier is already under way" };
  courierRestarting = true;
  try {
    const { courier } = deployDirs();
    if (!isFile(joinPath(courier, "courier.ts"))) return { ok: false, restarted: false, error: "the courier is not set up" };
    const age = courierStateAge(courier);
    const alive = age !== null && age < COURIER_STALE_MS;
    const r = IS_WIN ? await restartCourierWindows(courier, alive) : await restartCourierLinux(courier, alive);
    if ("error" in r) {
      loopAudit("_install", "courier-restart-failed", r.error);
      return { ok: false, restarted: false, error: r.error };
    }
    if (r.how === null) return { ok: true, restarted: false, note: r.note };
    // From here, a report can only come from the courier just started: the old one was stopped above.
    const since = Date.now();
    const src = courierCodeSha(joinPath(SCRIPT_DIR, "courier"));
    const waitMs = opts.waitMs ?? 60_000, pollMs = opts.pollMs ?? 1_000;
    for (;;) {
      const up = courierBackUp(readCourierStatus(courier), since, src);
      const waited = Date.now() - since;
      if (up) {
        if (up.error) {
          loopAudit("_install", "courier-restart-failed", `${r.how}: ${up.error}`);
          return { ok: false, restarted: true, how: r.how, error: up.error, waited_ms: waited };
        }
        loopAudit("_install", "courier-restarted", `${r.how}; it runs ${up.running_current ? "this PROMPIT's courier code" : "other code than this PROMPIT's"}${up.restart_needed ? "; it still asks for a restart" : ""}; reported after ${waited} ms`);
        return { ok: true, restarted: true, how: r.how, running_current: up.running_current, restart_needed: up.restart_needed, waited_ms: waited };
      }
      if (waited >= waitMs) {
        const error = `it was stopped and started again (${r.how}), but has not reported in ${Math.round(waitMs / 1000)} seconds`;
        loopAudit("_install", "courier-restart-failed", error);
        return { ok: false, restarted: true, how: r.how, error, waited_ms: waited };
      }
      await new Promise((res) => setTimeout(res, pollMs));
    }
  } finally { courierRestarting = false; }
}

export async function deployCourierRestartEndpoint(): Promise<Response> {
  const r = await restartCourier();
  return json(r, r.ok ? 200 : r.error === "a restart of the courier is already under way" ? 409 : 500);
}
