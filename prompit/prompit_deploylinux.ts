// prompit_deploylinux.ts
// DEPLOY on Linux (v12.12): Gotify and the courier as systemd user services, the watchdog as a systemd user timer, the sh launchers, unzip and ss in place of bsdtar and netstat, the Prop user looked up with getent and set up by a command the operator runs with sudo. PROMPIT never runs sudo, never downloads an executable, and never reads the courier's secrets.
//
// Nothing here may import from prompit_server.ts or prompit_deploy.ts: the layering
// only points DOWN, and prompit_deploy.ts dispatches here off Windows.

import { joinPath, isFile, isDir, sha256HexSync, normAbs, writeFileAtomic } from "./prompit_core.ts";
import { windowsProgram } from "./prompit_secrets.ts";

/* ------------------------------ tools ------------------------------
 * Every program by ABSOLUTE path, never a bare name, as everywhere else in DEPLOY
 * (the v11.17 tar lesson): what PATH finds first is not always what was meant. */

/** A system program by absolute path, or null. */
export function sysTool(name: string, dirs: string[] = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin"]): string | null {
  for (const d of dirs) {
    const p = `${d}/${name}`;
    try {
      const s = Deno.statSync(p);
      if (s.isFile && ((s.mode ?? 0) & 0o111) !== 0) return p;
    } catch { /* not here */ }
  }
  return null;
}

/** A local tool, run to completion with a wall clock and capped output. Nothing in it is
 *  Linux's: since v12.38 it is also what prompit_deploy.ts's runTool runs on Windows (it was a
 *  copy), and it lives here because this module imports nothing above it. On Windows a bare
 *  system name (netstat, powershell, schtasks, ...) is started by its full path (audit S2,
 *  windowsProgram); off Windows the name is unchanged. */
export async function linuxRun(bin: string, args: string[], timeoutMs = 20_000, cwd?: string): Promise<{ code: number; out: string; err: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await new Deno.Command(windowsProgram(bin), { args, cwd, stdin: "null", stdout: "piped", stderr: "piped", signal: ctl.signal }).output();
    const dec = new TextDecoder();
    return { code: r.code, out: dec.decode(r.stdout).slice(0, 65536), err: dec.decode(r.stderr).slice(0, 8192) };
  } catch (e) {
    return { code: -1, out: "", err: ctl.signal.aborted ? "timed out" : `${(e as Error).name}: ${(e as Error).message}` };
  } finally { clearTimeout(timer); }
}

/** linuxRun for a program that goes on running or starts one (v12.23): xdg-open handing a page
 *  to the browser, gtk-launch opening an editor. Output NOT captured, for launchTool's reason
 *  (prompit_deploy.ts): whatever it starts would hold the pipe for as long as it runs. Only the
 *  exit code comes back. Since v12.38 also what launchTool runs on Windows (it was a copy). */
export async function linuxLaunch(bin: string, args: string[], timeoutMs = 20_000, cwd?: string): Promise<{ code: number; err: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await new Deno.Command(windowsProgram(bin), { args, cwd, stdin: "null", stdout: "null", stderr: "null", signal: ctl.signal }).output();
    return { code: r.code, err: "" };
  } catch (e) {
    return { code: -1, err: ctl.signal.aborted ? "timed out" : `${(e as Error).name}: ${(e as Error).message}` };
  } finally { clearTimeout(timer); }
}

/* ------------------------------ Gotify ------------------------------ */

/** The server binary inside Gotify's Linux release zip. */
export function gotifyLinuxExe(arch: string = Deno.build.arch): string {
  return arch === "aarch64" ? "gotify-linux-arm64" : "gotify-linux-amd64";
}

export const GOTIFY_LAUNCHER_SH = "start-gotify.sh";

/** start-gotify.sh: the same settings start-gotify.bat carries, for sh. */
export function gotifyLauncherSh(exe: string, port: number): string {
  return [
    "#!/bin/sh",
    "# Start Gotify for PROMPIT. Written by the DEPLOY panel.",
    "# Gotify reads ENVIRONMENT VARIABLES, not config.yml - a config file beside",
    "# the binary is silently ignored and the server comes up on port 80. Always",
    "# start it with this file.",
    'cd "$(dirname "$0")" || exit 1',
    `export GOTIFY_SERVER_PORT=${port}`,
    "# Empty = every interface, so a phone on the same network can reach it. This is",
    "# Gotify's own exception; PROMPIT still binds 127.0.0.1 and makes no calls.",
    "export GOTIFY_SERVER_LISTENADDR=",
    "export GOTIFY_DATABASE_DIALECT=sqlite3",
    "export GOTIFY_DATABASE_CONNECTION=data/gotify.db",
    "export GOTIFY_UPLOADEDIMAGESDIR=data/images",
    "export GOTIFY_PLUGINSDIR=data/plugins",
    "export GOTIFY_REGISTRATION=false",
    "export GOTIFY_DEFAULTUSER_NAME=admin",
    "export GOTIFY_DEFAULTUSER_PASS=admin",
    "export GOTIFY_PASSSTRENGTH=10",
    "export GOTIFY_SERVER_SSL_ENABLED=false",
    `echo "Gotify on http://localhost:${port}"`,
    `exec ./${exe} serve`,
    "",
  ].join("\n");
}

/** Is anything LISTENING on a local TCP port, from `ss -ltn`'s own report
 *  (netstat is not installed on Ubuntu by default). Pure over the text. */
export function ssListening(text: string, port: number): boolean {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 4 && cols[0] === "LISTEN" && cols[3].endsWith(":" + port)) return true;
  }
  return false;
}

export async function ssPortListening(port: number): Promise<boolean | null> {
  const ss = sysTool("ss");
  if (!ss) return null;
  const r = await linuxRun(ss, ["-ltnH"], 10_000);
  return r.code === 0 ? ssListening(r.out, port) : null;
}

/** Does zipinfo's listing show a symbolic link? unzip would create it, and a
 *  later entry could then be written THROUGH it, outside the folder. Refused
 *  outright: Gotify's release zip holds none. Pure over the text. */
export function zipinfoHasLinks(text: string): boolean {
  return String(text ?? "").split(/\r?\n/).some((l) => /^l[r-][w-][xsStT-]/.test(l));
}

/** The zip's entry names and whether it holds links, or why it cannot be read. */
export async function unzipList(zip: string): Promise<{ names: string[]; links: boolean } | { error: string }> {
  const unzip = sysTool("unzip");
  if (!unzip) return { error: "unzip is not installed here (sudo apt install unzip)" };
  const names = await linuxRun(unzip, ["-Z1", zip], 30_000);
  if (names.code !== 0) return { error: (names.err || names.out).slice(0, 200) };
  const long = await linuxRun(unzip, ["-Z", zip], 30_000);
  if (long.code !== 0) return { error: (long.err || long.out).slice(0, 200) };
  return { names: names.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), links: zipinfoHasLinks(long.out) };
}

export async function unzipExtract(zip: string, dir: string): Promise<{ code: number; out: string; err: string }> {
  const unzip = sysTool("unzip");
  if (!unzip) return { code: -1, out: "", err: "unzip is not installed here" };
  return await linuxRun(unzip, ["-o", "-q", zip, "-d", dir], 120_000);
}

/* ------------------------------ the courier's launcher ------------------------------ */

export const COURIER_SH = "courier.sh";

/** courier.sh's run line for these extra outbox folders and hosts: the same
 *  permissions courier.bat's line carries. Every path here passed
 *  deployPathRefusal, which off Windows refuses `"`, `$`, `\` and the
 *  backtick, the only characters sh reads inside double quotes. */
export function courierShRunLine(extra: { folders: string[]; net: string[] }): string {
  const f = extra.folders.map((p) => `,"${p}"`).join("");
  const n = extra.net.map((h) => `,${h}`).join("");
  return `"$DENO" run --no-prompt --allow-import=127.0.0.1:1 --no-npm --allow-read="$PROMPIT_LOOP","$HERE"${f} --allow-write="$HERE"${f} --allow-net="$GOTIFY"${n} courier.ts`;
}

/** v12.69 (S14): the run line courier.sh shipped with until v12.68, without the import flag (prompit_deploy.ts
 *  courierRunLine says why it has one now). Recognised as PROMPIT's own, like the shipped line. */
export const COURIER_SH_RUN_LINE_BEFORE_1269 = `"$DENO" run --no-prompt --allow-read="$PROMPIT_LOOP","$HERE" --allow-write="$HERE" --allow-net="$GOTIFY" courier.ts`;
/** v12.75 (review N3): the line from v12.69 to v12.74, without `--no-npm`; PROMPIT's own, as the one before it. */
export const COURIER_SH_RUN_LINE_BEFORE_1275 = `"$DENO" run --no-prompt --allow-import=127.0.0.1:1 --allow-read="$PROMPIT_LOOP","$HERE" --allow-write="$HERE" --allow-net="$GOTIFY" courier.ts`;

export const SH_RUN_LINE_RE = /^"\$DENO" run .* courier\.ts$/m;

/** courier.sh with its run line replaced, or why not: the same rule as
 *  courier.bat (a line that is neither the shipped one nor the last one
 *  PROMPIT generated was edited by someone, and is left alone). */
export function courierShWithLine(text: string, line: string, appliedSha: string | null): { text: string; changed: boolean } | { error: string; current: string } {
  const m = SH_RUN_LINE_RE.exec(text);
  if (!m) return { error: "courier.sh has no courier run line; reinstall the courier from DEPLOY", current: "" };
  const current = m[0];
  const shipped = courierShRunLine({ folders: [], net: [] });
  if (current !== shipped && current !== COURIER_SH_RUN_LINE_BEFORE_1269 && current !== COURIER_SH_RUN_LINE_BEFORE_1275 && sha256HexSync(current) !== appliedSha) {
    return { error: "courier.sh's run line was edited by hand, so PROMPIT will not replace it; add what it needs to the connectors or put the shipped line back", current };
  }
  return { text: text.replace(SH_RUN_LINE_RE, () => line), changed: current !== line };
}

/** The settings courier.sh carries, pointed at THIS install, THIS Gotify and
 *  the Deno this install runs on. Pure over the text. `deno` null leaves the
 *  launcher's own `DENO="deno"`, which PATH finds. */
export function rewriteCourierSh(text: string, loopDir: string, gotifyHostPort: string, deno: string | null = null): string {
  const out = text
    .replace(/^PROMPIT_LOOP=.*$/m, () => `PROMPIT_LOOP="${loopDir}"`)
    .replace(/^GOTIFY=.*$/m, () => `GOTIFY="${gotifyHostPort}"`);
  return deno === null ? out : out.replace(/^DENO=.*$/m, () => `DENO="${deno}"`);
}

/** The Deno path courier.sh may carry, or null to leave it on PATH: inside
 *  double quotes `"`, `$`, `\` and the backtick would be read by sh. */
export function courierShDenoPath(execPath: string): string | null {
  const p = String(execPath ?? "");
  if (!p.startsWith("/") || /["$`\\\x00-\x1f]/.test(p)) return null;
  return p;
}

/* ------------------------------ systemd user units ------------------------------
 *
 * The Windows tasks' counterparts. A unit is this install's only when it RUNS this
 * install's launcher (the v11.91 rule): whatever its name, a unit that runs another
 * install's launcher is never started, replaced or removed from here. A new one carries
 * this install's own name: the service's and eight hex characters of the install folder,
 * the same hash the Windows task names carry. */

export type UnitKind = "gotify" | "courier" | "watchdog";

export function unitName(kind: UnitKind, installDir: string): string {
  return `prompit-${kind}-${sha256HexSync(normAbs(installDir).toLowerCase()).slice(0, 8)}`;
}

/** Where a user's own units live. */
export function userUnitDir(home: string): string {
  return joinPath(joinPath(joinPath(home, ".config"), "systemd"), "user");
}

/** One argument of ExecStart, double-quoted. What reaches here passed
 *  deployPathRefusal: no `"`, `$`, `\`, `%` or control character, which are
 *  the only ones systemd reads inside quotes. */
export function unitArg(s: string): string { return `"${s}"`; }

/** A service unit. A long-lived one restarts a minute after it stops, as the
 *  Windows tasks' one-minute repetition does; a oneshot (the watchdog's) runs
 *  and ends, started by its timer. */
export function serviceUnitText(o: { description: string; exec: string[]; workDir: string; oneshot?: boolean }): string {
  return [
    "# Written by PROMPIT's DEPLOY panel. It removes this file when you turn the service off.",
    "[Unit]",
    `Description=${o.description}`,
    "",
    "[Service]",
    o.oneshot ? "Type=oneshot" : "Type=simple",
    `WorkingDirectory=${o.workDir}`,
    `ExecStart=${o.exec.map(unitArg).join(" ")}`,
    ...(o.oneshot ? [] : ["Restart=always", "RestartSec=60"]),
    ...(o.oneshot ? [] : ["", "[Install]", "WantedBy=default.target"]),
    "",
  ].join("\n");
}

/** The watchdog's timer: a minute after it is turned on, then every `minutes`. */
export function timerUnitText(description: string, minutes: number): string {
  return [
    "# Written by PROMPIT's DEPLOY panel. It removes this file when you turn the watchdog off.",
    "[Unit]",
    `Description=${description}`,
    "",
    "[Timer]",
    "OnActiveSec=1min",
    `OnUnitActiveSec=${minutes}min`,
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
}

/** ExecStart's arguments, as serviceUnitText writes them (quoted or bare). */
export function unitExec(text: string): string[] | null {
  const m = /^ExecStart=(.*)$/m.exec(String(text ?? ""));
  if (!m) return null;
  const out: string[] = [];
  for (const x of m[1].matchAll(/"([^"]*)"|(\S+)/g)) out.push(x[1] ?? x[2]);
  return out;
}

export interface LinuxUnit { name: string; kind: UnitKind; exec: string[] }

const UNIT_FILE_RE = /^prompit-(gotify|courier|watchdog)(-[0-9a-f]{8})?\.service$/;

/** Every PROMPIT service unit in the user's unit folder, with what it runs.
 *  An absent folder is none; one that cannot be read is null ("cannot tell"). */
export function readPrompitUnits(home: string): LinuxUnit[] | null {
  const dir = userUnitDir(home);
  if (!isDir(dir)) return [];
  const out: LinuxUnit[] = [];
  try {
    for (const e of Deno.readDirSync(dir)) {
      const m = UNIT_FILE_RE.exec(e.name);
      if (!m || !e.isFile) continue;
      let text = "";
      try { text = Deno.readTextFileSync(joinPath(dir, e.name)).slice(0, 16384); } catch { continue; }
      out.push({ name: e.name.replace(/\.service$/, ""), kind: m[1] as UnitKind, exec: unitExec(text) ?? [] });
    }
  } catch { return null; }
  return out;
}

/** This install's units for one service: named for it AND running this
 *  install's launcher. This install's own name first. */
export function ownedUnits(units: LinuxUnit[], kind: UnitKind, launcher: string, mine: string): string[] {
  return units.filter((u) => u.kind === kind && u.exec.includes(launcher)).map((u) => u.name)
    .sort((a, b) => (a === mine ? -1 : b === mine ? 1 : 0));
}

/** Another install's units for one service, shown so the panel can say why it does not count them. */
export function foreignUnits(units: LinuxUnit[], kind: UnitKind, launcher: string): string[] {
  return units.filter((u) => u.kind === kind && !u.exec.includes(launcher)).map((u) => u.name);
}

export async function systemctlUser(args: string[], timeoutMs = 20_000): Promise<{ code: number; out: string; err: string }> {
  const ctl = sysTool("systemctl");
  if (!ctl) return { code: -1, out: "", err: "systemctl is not here: this system does not run systemd" };
  return await linuxRun(ctl, ["--user", ...args], timeoutMs);
}

/** Is this unit enabled, i.e. will it start at login. Null = cannot tell. */
export async function unitEnabled(unit: string): Promise<boolean | null> {
  const r = await systemctlUser(["is-enabled", unit], 10_000);
  const s = r.out.trim().split(/\r?\n/)[0] ?? "";
  if (s === "enabled") return true;
  if (/^(disabled|masked|static|indirect|not-found)$/.test(s) || /No such file|not found/i.test(r.err)) return false;
  return null;
}

/** Write a unit's files, reload, and enable it with --now (it starts at once
 *  and at every login). `enable` names the one to enable (a timer, or the service). */
export async function installUnits(home: string, files: { name: string; text: string }[], enable: string): Promise<{ ok: true } | { error: string }> {
  const dir = userUnitDir(home);
  try {
    Deno.mkdirSync(dir, { recursive: true });
    for (const f of files) writeFileAtomic(joinPath(dir, f.name), f.text);
  } catch (e) { return { error: `could not write the unit: ${(e as Error).message}` }; }
  const reload = await systemctlUser(["daemon-reload"]);
  if (reload.code !== 0) return { error: `systemd did not reload: ${(reload.err || reload.out).slice(0, 200)}` };
  const en = await systemctlUser(["enable", "--now", enable], 30_000);
  if (en.code !== 0) return { error: `systemd refused ${enable}: ${(en.err || en.out).slice(0, 200)}` };
  return { ok: true };
}

/** Stop and disable a unit, then remove its files. Only ever called with a
 *  unit this install owns. */
export async function removeUnits(home: string, names: string[], disable: string): Promise<{ ok: true } | { error: string }> {
  const dis = await systemctlUser(["disable", "--now", disable], 30_000);
  if (dis.code !== 0 && !/not loaded|does not exist|No such file/i.test(dis.err)) return { error: `systemd refused to stop ${disable}: ${(dis.err || dis.out).slice(0, 200)}` };
  try { for (const n of names) { const p = joinPath(userUnitDir(home), n); if (isFile(p)) Deno.removeSync(p); } }
  catch (e) { return { error: `could not remove the unit: ${(e as Error).message}` }; }
  await systemctlUser(["daemon-reload"]);
  return { ok: true };
}

/** "Start now" without a registered unit: a transient service that outlives
 *  PROMPIT and is collected when it stops. */
export async function startTransient(unit: string, exec: string[], workDir: string): Promise<{ code: number; out: string; err: string }> {
  const run = sysTool("systemd-run");
  if (!run) return { code: -1, out: "", err: "systemd-run is not here: start the launcher yourself" };
  return await linuxRun(run, ["--user", "--collect", "--quiet", `--unit=${unit}`, `--working-directory=${workDir}`, "--", ...exec], 20_000);
}

/* ------------------------------ the Prop user ------------------------------ */

/** Does a user of this name exist. Null = cannot tell. */
export async function linuxUserExists(name: string): Promise<boolean | null> {
  const getent = sysTool("getent");
  if (!getent) return null;
  const r = await linuxRun(getent, ["passwd", name], 5_000);
  return r.code === 0 ? true : r.code === 2 ? false : null;
}

/** The command the operator runs to create the Prop user. PROMPIT shows it
 *  and never runs it. Both paths passed deployPathRefusal, so they are safe
 *  inside double quotes in the operator's own shell. */
export function propSetupCommand(install: string, projects: string): string {
  // A Linux command, so a Linux path whatever machine builds the text.
  const script = `${install.replace(/\/+$/, "")}/deploy/setup-butler-user.sh`;
  return `sudo sh "${script}" --install "${install}" --projects "${projects}"`;
}

/* ------------------------------ opening things ------------------------------ */

/** A folder or a web page, in whatever the desktop uses for it. */
export async function xdgOpen(target: string): Promise<boolean> {
  const x = sysTool("xdg-open");
  if (!x) return false;
  return (await linuxLaunch(x, [target], 15_000)).code === 0;
}

/** A text file in the desktop's own text editor: the text/plain handler by
 *  its desktop id through gtk-launch, so a .json never opens in a browser.
 *  Falls back to xdg-open. */
export async function openTextFile(file: string): Promise<boolean> {
  const mime = sysTool("xdg-mime"), launch = sysTool("gtk-launch");
  if (mime && launch) {
    const q = await linuxRun(mime, ["query", "default", "text/plain"], 5_000);
    const id = q.out.trim().split(/\r?\n/)[0] ?? "";
    if (q.code === 0 && /^[A-Za-z0-9._-]+\.desktop$/.test(id)) {
      if ((await linuxLaunch(launch, [id, file], 15_000)).code === 0) return true;
    }
  }
  return await xdgOpen(file);
}

/** The terminal windows the courier's entry window can open in (v12.50), in order, with the words each
 *  takes before the program it runs. None found: DEPLOY shows the command to run instead. */
export const LINUX_TERMINALS: [string, string[]][] = [
  ["gnome-terminal", ["--"]], ["konsole", ["-e"]], ["xfce4-terminal", ["-x"]], ["x-terminal-emulator", ["-e"]], ["xterm", ["-e"]],
];

/** The first terminal this desktop has, or null. */
export function linuxTerminal(find: (name: string) => string | null = sysTool): { bin: string; pre: string[] } | null {
  for (const [name, pre] of LINUX_TERMINALS) {
    const bin = find(name);
    if (bin) return { bin, pre };
  }
  return null;
}

/** Start a window that stays open after this returns (v12.50): a terminal may run for as long as its
 *  window is open, so it is NOT waited for (linuxLaunch's wall clock would close the window on the
 *  person typing in it). No input, output or error pipe of PROMPIT's: nothing typed in it reaches
 *  this process. Spawned and let go; a failure to start is the false. */
export function linuxDetach(bin: string, args: string[], cwd?: string): boolean {
  try {
    const child = new Deno.Command(bin, { args, cwd, stdin: "null", stdout: "null", stderr: "null" }).spawn();
    child.status.catch(() => {});
    child.unref();
    return true;
  } catch { return false; }
}

/** Tailscale's CLI, and this machine's Tailscale address when signed in. */
export async function tailscaleLinux(): Promise<{ installed: boolean; ip: string | null }> {
  const ts = sysTool("tailscale");
  if (!ts) return { installed: false, ip: null };
  const r = await linuxRun(ts, ["ip", "-4"], 8_000);
  return { installed: true, ip: r.code === 0 ? r.out.trim().split(/\r?\n/)[0] || null : null };
}
