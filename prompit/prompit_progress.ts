// PROMPIT — progress through a connector (v12.70).
//
// The operator, 24 October 2026: "I send a prompt via connectors and it might take several minutes before I get a
// response because I can't see the stream. I can't even see or know if the agent recieved the message or is working on it
// already." Measured the same day on the Linux VM: a message waited 3 to 18 seconds to be read, a task ran 4 to 25 minutes,
// and its reply, held until the task finished (v12.37), came only at the end. Nothing in between said anything.
//
// With the operator's switch on for Discord, Telegram or Slack (`progress` in ConnectorsState, off until ticked), each task made
// from that connector's messages has ONE status line: a reply to the newest message of its first batch, which the courier
// posts once and then edits as the task moves (waiting its turn, starting the engine, the step it is on, how it ended).
//
// What PROMPIT writes is not words. A line is a file in the courier's own status-out/ holding a phase and whole numbers,
// the shape courier/discord.ts parseStatusLine takes and nothing else; the courier has the sentences. So a status line
// cannot carry a model's words, a file's or a message's, and it needs no approval: it is PROMPIT's own, as its answer to a
// hall's command is. The switch being turned on is audited and paged (prompit_deploy.ts, progressSwitched). Off, nothing
// is written. A courier whose code is older than this one does not read status-out/, so nothing is written for it either,
// and the record says once why. Nothing here reaches a project folder or a model.

import { joinPath, isDir, statSafe, writeFileAtomic } from "./prompit_core.ts";
import { state, CONNECTOR_NAME_RE } from "./prompit_state.ts";
import { deployDirs } from "./prompit_deploy.ts";
import { loopAudit } from "./prompit_record.ts";

/** The courier's folder for status lines (courier/discord.ts STATUS_OUT_DIR; pinned by a test). */
export const STATUS_OUT = "status-out";
/** A working line is written at most this often; every other change at once. The courier edits at most every 20 s. */
export const PROGRESS_WRITE_GAP_MS = 10_000;
/** Status files older than this are removed by PROMPIT too (the courier removes each one it is done with). */
export const PROGRESS_FILE_KEEP_MS = 24 * 3_600_000;

export type ProgressPhase = "queued" | "waiting" | "starting" | "working" | "checking" | "done" | "stopped" | "retry" | "gave_up";
export interface ProgressLine { phase: ProgressPhase; step?: number; mins?: number; retry_mins?: number; outcome?: "sent" | "approval" | "none"; final?: boolean }
/** Where a task's line goes: its connector, its destination (a nickname, or "telegram" or "slack"), and the message it
 *  answers (the courier's own number for it). */
export interface ProgressTarget { via: "discord" | "telegram" | "slack"; to: string; anchor: string }

/** Whether the operator shows progress through the connector a task's messages came from. */
export function progressOn(source: string): boolean {
  const c = state().connectors;
  if (source === "discord") return !!(c?.discord.enabled && c.discord.progress);
  if (source === "telegram") return !!(c?.telegram?.enabled && c.telegram.progress);
  if (source === "slack") return !!(c?.slack?.enabled && c.slack.progress);
  return false;
}

/** A task's line, or null: only Discord, Telegram and Slack, a nickname for Discord, a message ID of digits. Slack's is
 *  the courier's own number for the message, never Slack's ts: the courier finds the DM and ts in its own memory. */
export function progressTarget(source: string, dest: string, anchor: string | undefined): ProgressTarget | null {
  if ((source !== "discord" && source !== "telegram" && source !== "slack") || !anchor || !/^\d{1,20}$/.test(anchor)) return null;
  if (source === "discord" && !CONNECTOR_NAME_RE.test(dest)) return null;
  return { via: source, to: source === "discord" ? dest : source, anchor };
}

/** The newest of a batch's message IDs (they only grow), compared as numbers. */
export function newestId(ids: string[]): string | undefined {
  let best: string | undefined;
  for (const id of ids) {
    if (!/^\d{1,20}$/.test(id)) continue;
    if (best === undefined || BigInt(id) > BigInt(best)) best = id;
  }
  return best;
}

/** Whether a Prop task runs now, anywhere: a task queued while one runs is "waiting its turn", not "starting soon".
 *  prompit_run.ts hands in its own reading of its claims (any Prop working), which stays the one place that says so. */
let busyNow: () => boolean = () => false;
export function progressBusyFrom(f: () => boolean): void { busyNow = f; }
export function progressBusy(): boolean { return busyNow(); }

/** Whether the courier installed in `courierDir` reads status lines: its discord.ts has the deliverer, and for Slack its
 *  slack.ts has the edit of a status line too (a courier with older Slack code would leave Slack's lines unread). The files
 *  are the courier's CODE, which PROMPIT itself installed; never its settings and never its secrets. Asked again when one
 *  changes. */
const knows = new Map<string, { mtime: number; size: number; yes: boolean }>();
function codeHas(courierDir: string, file: string, marker: string): boolean {
  const p = joinPath(courierDir, file);
  const st = statSafe(p);
  if (!st || !st.isFile || st.size > 600_000) return false;
  const mtime = st.mtime?.getTime() ?? 0;
  const had = knows.get(p);
  if (had && had.mtime === mtime && had.size === st.size) return had.yes;
  let yes = false;
  try { yes = Deno.readTextFileSync(p).includes(marker); } catch { yes = false; }
  if (knows.size > 20) knows.clear();
  knows.set(p, { mtime, size: st.size, yes });
  return yes;
}
export function courierKnowsStatus(courierDir: string, via: ProgressTarget["via"] = "discord"): boolean {
  if (!codeHas(courierDir, "discord.ts", "export async function deliverDiscordStatus(")) return false;
  return via !== "slack" || codeHas(courierDir, "slack.ts", "export async function slackStatusEdit(");
}

/** What was last written for each line (by its file name), so the same state is not written twice. */
const lastWritten = new Map<string, { body: string; phase: ProgressPhase; at: number }>();
const saidOld = new Set<string>();
const saidFail = new Set<string>();
let sweptAt = 0;

/** Write a task's line (or not: switched off, no courier, or nothing new). True when a file was written. Never throws:
 *  a line that cannot be written costs the line, never the task, and the record says so once per project. */
export function writeProgress(project: string, t: ProgressTarget | null, line: ProgressLine, now = Date.now()): boolean {
  try {
    if (!t || !progressOn(t.via)) return false;
    const courier = deployDirs().courier;
    if (!courier || !isDir(courier)) return false;
    if (!courierKnowsStatus(courier, t.via)) {
      if (!saidOld.has(project)) {
        saidOld.add(project);
        loopAudit(project, "progress", "progress is on, but the courier's code is older than this PROMPIT's: no status line is written until you press update code under DEPLOY, Courier");
      }
      return false;
    }
    const n = (v: number | undefined) => v === undefined || !Number.isFinite(v) ? undefined : Math.max(0, Math.min(100_000, Math.floor(v)));
    const o: Record<string, unknown> = { kind: "status", via: t.via, to: t.to, reply_to: t.anchor, phase: line.phase };
    for (const k of ["step", "mins", "retry_mins"] as const) { const v = n(line[k]); if (v !== undefined) o[k] = v; }
    if (line.phase === "done" && line.outcome) o.outcome = line.outcome;
    o.final = line.final === true;
    const body = JSON.stringify(o);
    const name = `${t.via}-${t.anchor}.json`;
    const prev = lastWritten.get(name);
    if (prev && prev.body === body) return false;
    if (prev && !line.final && line.phase === "working" && prev.phase === "working" && now - prev.at < PROGRESS_WRITE_GAP_MS) return false;
    const dir = joinPath(courier, STATUS_OUT);
    Deno.mkdirSync(dir, { recursive: true });
    writeFileAtomic(joinPath(dir, name), JSON.stringify({ ...o, at: new Date(now).toISOString() }) + "\n");
    lastWritten.set(name, { body, phase: line.phase, at: now });
    if (lastWritten.size > 500) lastWritten.delete(lastWritten.keys().next().value!);
    if (now - sweptAt > 3_600_000) { sweptAt = now; sweepStatusOut(dir, now); }
    return true;
  } catch (e) {
    if (!saidFail.has(project)) {
      saidFail.add(project);
      try { loopAudit(project, "progress", `a status line could not be written (${(e as Error).name}); the task goes on without it`); } catch { /* the task matters more */ }
    }
    return false;
  }
}

/** Status files left longer than PROGRESS_FILE_KEEP_MS (a courier that was stopped): removed, and nothing else. */
function sweepStatusOut(dir: string, now: number): void {
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !/^(discord|telegram|slack)-\d{1,20}\.json(\.[A-Za-z0-9-]+\.tmp)?$/.test(e.name)) continue;
      const m = statSafe(joinPath(dir, e.name))?.mtime?.getTime() ?? now;
      if (now - m > PROGRESS_FILE_KEEP_MS) { try { Deno.removeSync(joinPath(dir, e.name)); } catch { /* next sweep */ } }
    }
  } catch { /* no folder */ }
}

/** Whole minutes from `started` to `now`. */
export function minutesSince(started: number, now = Date.now()): number {
  return Math.max(0, Math.floor((now - started) / 60_000));
}
