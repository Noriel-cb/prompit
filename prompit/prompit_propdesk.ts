// prompit_propdesk.ts
// The Prop desk (v11.65): everything ABOVE the tick. The scheduler, heartbeat and liveness, watcher firing, create / rename / remove, pairing, and the Prop, task, schedule, watcher and profile endpoints. Each of these may wake a Prop, so each imports the run core and never the other way round.
//
// Moved out of prompit_server.ts byte-for-byte (v11.65). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { propRoster, saveProp, forgetTaskRecord, forgetAllTaskRecords, listTaskSummaries, readTaskRecord, propWritesSettled, removePropFile, nextTaskSeq } from "./prompit_propstore.ts";
import { appendAlert, projectRoot, state, mutateState, loopDirFor, foreignStateOwner, chatKey, type ReportCounts, type ReportState, isReportTime, type LlamaProfile } from "./prompit_state.ts";
import { propWorking, propWorkingList, propRunOf, propRunsNow, propBroadcast, propWake, PROP_TICK_MS, chatsHomeRefusal, propToday, propHalted, propLoading, propLoadBusy, propLoadNow, propSwitchEngine, propEngineReady, engineAnswering } from "./prompit_run.ts";
import { hallIntake, hallReceipts, HALL_IN, forgetCommandsRan, type HallDeps } from "./prompit_hall.ts";
import { telegramIntake, telegramReceipts, TELEGRAM_IN, slackIntake, slackReceipts, SLACK_IN } from "./prompit_telegram.ts";
import { emailIntake, EMAIL_IN } from "./prompit_email.ts";
import { llama, modelsDir, fitVerdict, stopLlama, startLlama, crashRestartHeld, LLAMA_LOAD_TIMEOUT_MS, engineParked, engineLastStartBy, engineKindOf, vllmStartPlan, vllmParsersOf, strataUnsupported, strataBinaries } from "./prompit_engine.ts";
import { propNextRun, nextScheduleId, scheduleDue, PROP_QUEUE_MAX, type PropTask, type PropSchedule, loadProp, PROP_GOAL_MAX, avatarById, PROP_NAME_MAX, sanitizeInk, PROP_CEILING_DEFAULT_M, PARTNER_TURN_CYCLES_MAX, type PropState, PROP_CEILING_MAX_M, PROP_CEILING_MIN_M, ceilingWords, PROP_SCHED_MAX, sanitizeSchedule } from "./prompit_propstate.ts";
import { loopAudit, recordSelfTest, verifyAuditChain, verifyAlertChain } from "./prompit_record.ts";
import { PORT, LOOP_DIR } from "./prompit_config.ts";
import { joinPath, sha256HexSync, isDir, ensureParentDir, statSafe, isFile, notInFuture, keepsDay, waitHolds } from "./prompit_core.ts";
import { propWatchers, PROP_WATCH_MAX_PER_HOUR, PROP_WATCH_NAME_MAX, propLastRunEnd, PROP_WATCH_COOLDOWN_MS, relativeInside, watchIgnored, PROP_SELF_WRITE_MS, watchMatches, watchFireDelay, type WatchRuntime, watchPatternRefusal } from "./prompit_watchmatch.ts";
import { partnerInboxText, partnerExchangeOver, PARTNER_TURN_CYCLES_DEFAULT, partnerSlug, PARTNER_DIR, partnerGoal } from "./prompit_partner.ts";
import { broadcast, json } from "./prompit_wire.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { refusesAsProjectRoot, renderSelfTest } from "./prompit_preview.ts";
import { profileByName, engineProfiles, storedProfiles, engineMatches, PROFILE_MAX, sanitizeProfile, PICTURES, VIDEOS } from "./prompit_profiles.ts";
import { videoFiles, VIDEO_FAMILIES } from "./prompit_videogen.ts";
import { safeTarget } from "./prompit_paths.ts";
import { imageModelPath, sdBinary, sdSearchNote, stopImageJob, imageStoppedEngine } from "./prompit_imagegen.ts";
import { stopAudioJob } from "./prompit_audio.ts";
import { stopDecision } from "./prompit_decision.ts";
import { stopAllSecondaries } from "./prompit_secondary.ts";
import { stopEmbedAll } from "./prompit_embed.ts";
import { abortAllRuns, projectRunHeld, projectRuns, readyHoldTake, readyHoldDrop, readyHeld } from "./prompit_runs.ts";
import { loadChat, saveChat } from "./prompit_chats.ts";
import { THINK_SLICE_SLACK_MS, THINK_LOG_FILE, sliceThinkingLog } from "./prompit_thinking.ts";
import { supportIntake, supportReceipts, supportEnqueue, supportProjects, supportNeedsTurn, propReadProjects, discordFirstLook, discordWaiting, discordEnqueue, SUPPORT_IN, telegramReadProjects, channelFirstLook, channelWaiting, channelEnqueue, channelTaskEnded, channelOf, TELEGRAM_CH, slackReadProjects, SLACK_CH, emailReadProjects, EMAIL_CH, pauseSupportAuto } from "./prompit_support.ts";
import { deployDirs, deployStatus, readCourierStatus, setConnectorResetHooks } from "./prompit_deploy.ts";
import { issuesPass, issuesEnqueue } from "./prompit_issues.ts";
import { sandboxSelfTest } from "./prompit_sandbox.ts";
import { outboxList, heldItems, connectorGrantsFor } from "./prompit_outbox.ts";
import { remindersDue, reminderReceipts, nextDaily, dueWords } from "./prompit_reminders.ts";

// v12.75: what a connector's RESET (prompit_deploy.ts) needs of the desk: the Props whose task from that connector is queued
// or running (a reset would move its messages away under it), and Telegram's entries out of the record of commands run.
setConnectorResetHooks({
  busy: (c) => {
    const names = new Set<string>();
    const roster = propRoster();
    for (const r of roster) if (r.st.queue.some((t) => t.src === c)) names.add(r.st.name || r.project);
    for (const run of propRunsNow()) if (run.src === c) names.add(roster.find((r) => r.project === run.project)?.st.name || run.project);
    return [...names];
  },
  forgetRan: (prefix) => forgetCommandsRan(prefix),
});

/** A line every HEARTBEAT_MS while any Prop exists. Silence is the subtle
 *  attack — a killed alarm looks exactly like one with nothing to say — so
 *  the courier alerts when the beat stops, not PROMPIT. */
export const HEARTBEAT_MS = 30 * 60 * 1000;

export let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

export function heartbeat(): void {
  try {
    const roster = propRoster();
    if (!roster.length) return;
    const queued = roster.reduce((n, r) => n + r.st.queue.length, 0);
    appendAlert("heartbeat", "",
      `${roster.length} Prop(s), ${queued} queued, ${propWorkingList().length ? `running ${propWorkingList().join(", ")}` : "idle"}, engine ${llama.child ? "up" : "down"}`,
      "info");
  } catch (e) { console.error(`[prompit] heartbeat: ${e}`); }
}

/* ---- the scheduler -------------------------------------------------------
 *
 * One timer for the whole app, not one per Prop: N timers would be N things
 * to start, stop and get wrong, and the work each does is a comparison.
 */
export let propSchedTimer: ReturnType<typeof setInterval> | null = null;

/** v12.33: support folders already said to have no Prop, once a launch. */
const supportNoPropSaid = new Set<string>();
/** v12.34: and folders a Prop-mode Discord channel is read into, likewise. */
const discordNoPropSaid = new Set<string>();
const telegramNoPropSaid = new Set<string>();
const emailNoPropSaid = new Set<string>();
const slackNoPropSaid = new Set<string>();

/** The task a due schedule queues, if it may (the part of the scheduler's pass that follows the schedule's next run being
 *  worked out). Answers what became of it: "queued"; "full" (the queue has no room: said); "already" (v12.75, review g3 R3:
 *  a task from this same schedule still waits in the queue, because the Prop is held, or busy, or the engine is away: said).
 *  The queue used to take one more each time the schedule came due, so a Prop held for a week came back to seven copies of
 *  one daily job, where the manual says a missed run fires once. Pure but for the audit line and the number it takes. */
export function queueDueSchedule(project: string, st: PropState, sch: PropSchedule, now: number): "queued" | "full" | "already" {
  // Prop: Ask for a scheduled task: a one-time schedule held back is said once, by afterScheduleFired, not at each pass.
  const say = sch.kind !== "once";
  if (st.queue.length >= PROP_QUEUE_MAX) {
    if (say) loopAudit(project, "butler-sched", `skipped "${sch.goal}": the queue is full`);
    return "full";
  }
  if (st.queue.some((t) => t.src === "sched" && t.sched === sch.id)) {
    if (say) loopAudit(project, "butler-sched", `skipped "${sch.goal}": a task from this schedule is already queued`);
    return "already";
  }
  const task: PropTask = { id: st.seq++, goal: sch.goal, src: "sched", at: now, sched: sch.id, ...(sch.profile ? { profile: sch.profile } : {}) };
  st.queue.push(task);
  loopAudit(project, "butler-sched", `#${task.id} fired: ${sch.goal}`);
  return "queued";
}

/** Prop: Ask for a scheduled task: after a schedule came due, what queueDueSchedule answered (`fired`). A one-time one is
 *  removed only in the save that queues its task ("already": its task is in the queue). Held back by a full queue it stays,
 *  still due, and is tried at each pass; said once (one audit line, one alert) until it is queued. A repeating schedule keeps
 *  its own rule (skipped, then its next time). */
export function afterScheduleFired(project: string, st: PropState, sch: PropSchedule, fired: "queued" | "full" | "already"): void {
  if (sch.kind !== "once") return;
  if (fired !== "full") {
    st.schedules = st.schedules.filter((x) => x !== sch);
    loopAudit(project, "butler-sched", `#${sch.id} ${fired === "queued" ? "is queued" : "already has its task in the queue"}: it was one-time, so it is removed: ${redactSecrets(sch.goal).slice(0, 80)}`);
    return;
  }
  if (sch.held) return;
  sch.held = true;
  loopAudit(project, "butler-sched", `#${sch.id} is due but the queue is full: being one-time, it stays and runs once there is room: ${redactSecrets(sch.goal).slice(0, 80)}`);
  appendAlert("schedule-held", project, `${st.name}'s one-time scheduled task #${sch.id} is due, but the Prop's queue is full. It runs once there is room`, "warn");
}

export function propSchedulerTick(): void {
  const now = Date.now();
  // v12.30: the support queues first: the courier's receipts and new questions (a cached answer goes
  // out from here, with no turn), so the roster pass below sees what waits for a model.
  supportCourierPass(now);
  const roster = propRoster();
  // The issue desks: receipts read back, tickets taken in and their receipts filed, and the code's half of sorting (no
  // model); a sorting turn for what is left is queued in the roster pass below.
  issuesCourierPass(roster, now);
  // v12.44: a hall's messages, routed into its Props' inbox/discord/ before their Discord tasks are queued below, and its
  // commands, which may change a Prop's profile on the very states this pass saves.
  const hallChanged = hallCourierPass(roster, now);
  // v12.33: a support channel read into a folder no Prop keeps: nothing would ever answer it, and
  // nothing said so. Said once a launch per folder, while questions wait there.
  for (const p of supportProjects()) {
    if (roster.some((r) => r.project === p) || supportNoPropSaid.has(p)) continue;
    let n = 0;
    try { n = supportNeedsTurn(p, now); } catch { n = 0; }
    if (!n) continue;
    supportNoPropSaid.add(p);
    loopAudit(p, "support-turn", `${n} question(s) wait, but no Prop keeps this folder, so none is answered`);
    appendAlert("support-refused", p, `${n} support question(s) wait in ${p}, but no Prop keeps it: create a Prop for this folder, or nothing is answered`, "warn");
  }
  // v12.34: a channel a Prop reads. Its first look is kept from the first pass after it is saved, and
  // messages waiting in a folder no Prop keeps are said once a launch, as support's are.
  for (const p of propReadProjects()) {
    discordFirstLook(p, now);
    if (roster.some((r) => r.project === p) || discordNoPropSaid.has(p)) continue;
    const n = discordWaiting(p, now);
    if (!n) continue;
    discordNoPropSaid.add(p);
    loopAudit(p, "discord-read", `${n} Discord message(s) wait, but no Prop keeps this folder, so nothing acts on them`);
    appendAlert("discord-read", p, `${n} Discord message(s) wait in ${p}, but no Prop keeps it: create a Prop for this folder, or nothing acts on them`, "warn");
  }
  // v12.50: Telegram's Props likewise.
  for (const p of telegramReadProjects()) {
    channelFirstLook(TELEGRAM_CH, p, now);
    if (roster.some((r) => r.project === p) || telegramNoPropSaid.has(p)) continue;
    const n = channelWaiting(TELEGRAM_CH, p, now);
    if (!n) continue;
    telegramNoPropSaid.add(p);
    loopAudit(p, "telegram-read", `${n} Telegram message(s) wait, but no Prop keeps this folder, so nothing acts on them`);
    appendAlert("telegram-read", p, `${n} Telegram message(s) wait in ${p}, but no Prop keeps it: create a Prop for this folder, or nothing acts on them`, "warn");
  }
  // Slack's Props likewise.
  for (const p of slackReadProjects()) {
    channelFirstLook(SLACK_CH, p, now);
    if (roster.some((r) => r.project === p) || slackNoPropSaid.has(p)) continue;
    const n = channelWaiting(SLACK_CH, p, now);
    if (!n) continue;
    slackNoPropSaid.add(p);
    loopAudit(p, "slack-read", `${n} Slack message(s) wait, but no Prop keeps this folder, so nothing acts on them`);
    appendAlert("slack-read", p, `${n} Slack message(s) wait in ${p}, but no Prop keeps it: create a Prop for this folder, or nothing acts on them`, "warn");
  }
  // v12.50: Email's Props likewise.
  for (const p of emailReadProjects()) {
    channelFirstLook(EMAIL_CH, p, now);
    if (roster.some((r) => r.project === p) || emailNoPropSaid.has(p)) continue;
    const n = channelWaiting(EMAIL_CH, p, now);
    if (!n) continue;
    emailNoPropSaid.add(p);
    loopAudit(p, "email-read", `${n} email(s) wait, but no Prop keeps this folder, so nothing acts on them`);
    appendAlert("email-read", p, `${n} email(s) wait in ${p}, but no Prop keeps it: create a Prop for this folder, or nothing acts on them`, "warn");
  }
  for (const row of roster) {
    let changed = hallChanged.has(row.project);
    // A support turn for a project whose questions wait for a model: queued in THIS pass, on the
    // state this pass saves, never by a second load (two saves of one Prop would lose a task).
    const run = propRunOf(row.project);
    if (supportEnqueue(row.project, row.st, run?.src === "support", now)) changed = true;
    // The issue desk's sorting turn likewise, when tickets wait for the model.
    if (issuesEnqueue(row.project, row.st, run?.src === "issues", now)) changed = true;
    // v12.34: new messages from a channel this Prop reads become its next task, on the same save.
    if (discordEnqueue(row.project, row.st, { busy: propWorking(row.project), running: run?.src === "discord" }, now)) changed = true;
    // v12.50: and from Telegram.
    if (channelEnqueue(TELEGRAM_CH, row.project, row.st, { busy: propWorking(row.project), running: run?.src === "telegram" }, now)) changed = true;
    // And from Slack.
    if (channelEnqueue(SLACK_CH, row.project, row.st, { busy: propWorking(row.project), running: run?.src === "slack" }, now)) changed = true;
    // v12.50: and from Email.
    if (channelEnqueue(EMAIL_CH, row.project, row.st, { busy: propWorking(row.project), running: run?.src === "email" }, now)) changed = true;
    for (const sch of row.st.schedules) {
      // v12.39: a next run further ahead than this schedule ever waits was worked out by a clock that has since moved back
      // (a VM that boots hours fast): it is worked out again from NOW, not fired, and the record says so (scheduleDue).
      const due = scheduleDue(sch, now);
      if (due === "recompute") {
        const was = sch.next;
        sch.next = propNextRun(sch, now);
        changed = true;
        loopAudit(row.project, "butler-sched", `"${redactSecrets(sch.goal).slice(0, 80)}": its next run was ${Math.round((was - now) / 3600_000)} hour(s) ahead, more than a ${sch.kind} schedule ever waits; the clock moved back, so it is now ${new Date(sch.next).toISOString()}`);
        continue;
      }
      if (due === "wait") continue;
      // Recomputed from NOW, before anything else can throw: a schedule that
      // failed to enqueue must still move on, or it fires again in 30 seconds
      // and every 30 seconds after that.
      sch.next = propNextRun(sch, now);
      changed = true;
      afterScheduleFired(row.project, row.st, sch, queueDueSchedule(row.project, row.st, sch, now));
    }
    // Prop: Set a reminder when asked: the reminders that are due, judged again and handed to the courier, on this same save.
    try { if (remindersDue(row.project, row.st, deployDirs().courier, now)) changed = true; }
    catch (e) { console.error(`[prompit] reminders: ${e}`); }
    if (changed) { void saveProp(row.project, row.st); }
  }
  propBroadcast();
  propWake();
}

/** The courier's side of the support queues (v12.30): receipts read back, then new questions taken
 *  in. Never throws: a support problem must not stop the schedules. */
export function supportCourierPass(now = Date.now()): void {
  const courier = deployDirs().courier;
  try { supportReceipts(courier, now); } catch (e) { console.error(`[prompit] support receipts: ${e}`); }
  try { supportIntake(courier, now); } catch (e) { console.error(`[prompit] support intake: ${e}`); }
}

/** The courier's side of the issue desks (prompit_issues.ts), with the courier's report for its day cap and the roster for a
 *  desk no Prop keeps. Never throws. */
export function issuesCourierPass(roster: { project: string }[], now = Date.now()): void {
  const courier = deployDirs().courier;
  let report: Record<string, unknown> | null = null;
  try { report = readCourierStatus(courier); } catch { report = null; }
  issuesPass(courier, report, (p) => roster.some((r) => r.project === p), now);
}

/** Queue an immediate issue-desk sorting turn for `project` when the operator clicks Sort now / Retry held. */
export function propIssuesWake(project: string, now = Date.now()): boolean {
  const st = loadProp(project);
  if (!st) return false;
  const run = propRunOf(project);
  const queued = issuesEnqueue(project, st, run?.src === "issues", now);
  if (queued) {
    void saveProp(project, st);
    propBroadcast();
    propWake();
  }
  return queued;
}

/** The courier's side of the halls (v12.44): receipts for PROMPIT's answers read back, then the hall's messages routed and its
 *  commands run (prompit_hall.ts), with what a command needs of the run core. The Props whose state a command changed (a
 *  profile) are returned, so this pass saves them. Never throws. */
export function hallCourierPass(roster: { project: string; st: PropState }[], now = Date.now()): Set<string> {
  const changed = new Set<string>();
  const courier = deployDirs().courier;
  try { hallReceipts(courier); } catch (e) { console.error(`[prompit] hall receipts: ${e}`); }
  // Prop: Set a reminder when asked: the courier's receipts for reminder sends, in each connector's out folder.
  try { reminderReceipts(courier); } catch (e) { console.error(`[prompit] reminder receipts: ${e}`); }
  // v12.50: one set of what a command needs, for Discord's halls and for Telegram; only the words of a stop differ.
  const deps = (via: string): HallDeps => ({
    roster,
    changed: (p) => { changed.add(p); },
    engine: () => ({ up: !!llama.child, model: llama.child ? (llama.opts?.model ?? null) : null, loading: propLoading, ...(engineParked() ? { parked: llama.opts?.model ?? "?" } : {}) }),
    current: (p) => { const run = propRunOf(p); return run ? { id: run.taskId, goal: run.goal } : null; },
    halted: (p) => propHalted(p),
    stop: (p) => {
      const run = propRunOf(p);
      if (!run) return null;
      propStopRunning(`stopped by a command in ${via}`, p);
      return run.taskId;
    },
    busy: () => propLoadBusy(),
    load: (prof) => propLoadNow(prof),
  });
  try { hallIntake(courier, deps("Discord"), now); } catch (e) { console.error(`[prompit] hall intake: ${e}`); }
  try { telegramReceipts(courier); } catch (e) { console.error(`[prompit] telegram receipts: ${e}`); }
  try { telegramIntake(courier, deps("Telegram"), now); } catch (e) { console.error(`[prompit] telegram intake: ${e}`); }
  // Slack's, by the same rules (prompit_telegram.ts), each in a try of its own.
  try { slackReceipts(courier); } catch (e) { console.error(`[prompit] slack receipts: ${e}`); }
  try { slackIntake(courier, deps("Slack"), now); } catch (e) { console.error(`[prompit] slack intake: ${e}`); }
  // v12.50: the operator's emails, routed; no commands by email, so nothing a command needs is handed in.
  try { emailIntake(courier); } catch (e) { console.error(`[prompit] email intake: ${e}`); }
  return changed;
}

/** One line the moment the scheduler actually (re)starts. Unconditional —
 *  unlike heartbeat() below, never gated on a Prop existing — so a
 *  crash-restart loop is not invisible to every off-box surface. Split out
 *  from startPropScheduler so it can be exercised without installing the
 *  real timers (finding #14, liveness dim, v11.34). */
export function noteProcessStarted(): void {
  appendAlert("started", "", `pid ${Deno.pid} port ${PORT}`, "info");
}

/* ---- a run that was cut off (v12.52) -----------------------------------------
 *
 * A run writes `start` when it begins and `stop` when it ends, and the second is
 * written by the process the run lives in. Close the desktop window, crash, lose
 * power, and that process is gone before it can write anything: the audit showed
 * a `start` followed by the next launch, with nothing to say the run had not
 * simply finished. Seen in the operator's safety tests on both machines, seven
 * runs in all, one of them a Prop task whose record was never written.
 *
 * No clean shutdown can fix that, because a power cut gets none. The next start
 * can: it is the first moment anything is able to know.
 */

/** The last `start` in an audit log with no `stop` after it, or null. Pure: it
 *  reads the text of the log and nothing else. `none` separates "this text has
 *  neither line" from "the last run ended", so the caller knows when to look in
 *  the rotated generation. */
export function cutOffRun(auditText: string): { at: string; goal: string; task: number | null } | "ended" | "none" {
  const lines = String(auditText ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const p = lines[i].split("\t");
    if (p.length < 4) continue;                       // stamp, kind, text, hash: anything less is not a line
    // v12.75 (review g3 R5): a Prop task's own end line ends it too. Refused tasks (the seal, the profile) write a task line and
    // `butler-done` with no run between, and must not read as cut off now that a task line alone does.
    if (p[1] === "stop" || p[1] === "butler-done") return "ended";
    if (p[1] === "butler-task") {
      // v12.75 (review g3 R5): the last thing the log says is a task taken off the queue, with no run begun and no end: it died
      // while the rollback point was taken, the engine started or the seal checked. Seen only through its `start` line before,
      // so it was never reported (or, with an earlier run's `stop` above it, read as ended).
      const m = /^#(\d+) \([^)]*\): ?([\s\S]*)$/.exec(p.slice(2, -1).join("\t"));
      return { at: p[0], goal: m ? m[2] : "", task: m ? Number(m[1]) : null };
    }
    if (p[1] !== "start") continue;
    const goal = p.slice(2, -1).join("\t").replace(/^goal:\s*/, "").replace(/ · model [^·]*$/, "");
    // The Prop task this run was for: its `butler-task` line comes before the run's own lines.
    let task: number | null = null;
    for (let j = i - 1; j >= 0; j--) {
      const q = lines[j].split("\t");
      if (q[1] === "stop" || q[1] === "start" || q[1] === "butler-done") break;
      if (q[1] === "butler-task") { const m = /^#(\d+)\b/.exec(q[2] ?? ""); if (m) task = Number(m[1]); break; }
    }
    return { at: p[0], goal, task };
  }
  return "none";
}

/** Once, at start: every registered project whose last run has no end gets one
 *  `stop` line saying so, one alert, and one note in its chat. A project with a
 *  run going in THIS process is left alone (asked of the registry's own function,
 *  which knows how it is keyed). Returns how many were recorded.
 *
 *  Only the process that owns the state does this. A second process started from
 *  the same folder (the unit suite, a probe) sees another PROMPIT's run as a
 *  `start` with no `stop` too, and that run is not cut off: it is running there.
 *
 *  The words say what is known. No end was recorded; why is not on disk, so the
 *  usual causes are named as that and no more. */
export function noteInterruptedRuns(projects: string[] = Object.keys(state().projects ?? {})): number {
  if (foreignStateOwner()) return 0;
  let n = 0;
  for (const project of projects) {
    try {
      if (projectRunHeld(project)) continue;
      const dir = loopDirFor(project);
      const read = (name: string): string => { try { return Deno.readTextFileSync(joinPath(dir, name)); } catch { return ""; } };
      let cut = cutOffRun(read("audit.log"));
      // A long run can have pushed its own `start` into the rotated generation.
      if (cut === "none") cut = cutOffRun(read("audit.log.1"));
      if (cut === "none" || cut === "ended") continue;
      const what = cut.task !== null ? `Prop task #${cut.task}` : "a run";
      loopAudit(project, "stop", `interrupted: ${what} began ${cut.at} and no end was ever recorded for it, which is what closing PROMPIT, a crash or a power cut in the middle of a run leaves. ` +
        `This line was written at the next start, so the time it stopped is not known. Files it had already written are on disk.`);
      appendAlert("run-interrupted", project, `${what} that began ${cut.at} has no recorded end: PROMPIT most likely stopped while it was going`, "warn");
      // The chat says so too. A note is PROMPIT's own voice: stored, shown, never sent to a model,
      // so it cannot be glued to the operator's next message the way a stored prompt with no reply was.
      const goal = cut.goal.length > 300 ? cut.goal.slice(0, 300) + "…" : cut.goal;
      const msgs = loadChat(project);
      saveChat(project, [...msgs, { role: "note", ts: Date.now(),
        content: `CUT OFF: no end was recorded for this run, which is what closing PROMPIT, a crash or a power cut in the middle of it leaves. It began ${cut.at}. The request was: ${goal}` }],
        undefined, false).catch(() => {});
      n++;
    } catch (e) { console.error(`[prompit] could not record an interrupted run for ${project}: ${e}`); }
  }
  return n;
}

/* ---- one gate for the tick, and waking on arrival (v12.38) -----------------
 *
 * The courier writes what it takes from Discord as files: a support question into its own support-in/,
 * a message a Prop reads into that project's inbox/discord/. The scheduler saw them only on its 30 s
 * clock, on top of the courier's own 15 s poll. Now a file landing there also asks for a tick, about
 * ARRIVAL_DEBOUNCE_MS later (the courier writes a batch at once). The clock stays, as the backstop.
 *
 * Every tick goes through ONE gate, the clock's included. A tick queues a Prop's work "on the state
 * this pass saves, never by a second load", and a Prop is saved asynchronously, so two ticks must
 * never overlap and a tick never starts while an earlier save is in flight (propWritesSettled). A
 * request made while a tick runs makes ONE more after it, never one each.
 */
export const ARRIVAL_DEBOUNCE_MS = 2_000;

/** A gate around `tick`: never two at once, never one while `settled` has not resolved, and requests made
 *  during a run become ONE more run after it. `idle()` resolves when nothing is running or waiting. */
export function makeTickGate(tick: () => void, settled: () => Promise<void>): { request: () => void; idle: () => Promise<void> } {
  let busy = false, again = false;
  let done: Promise<void> = Promise.resolve();
  return {
    request() {
      if (busy) { again = true; return; }
      busy = true;
      done = (async () => {
        try {
          do {
            again = false;
            await settled();
            try { tick(); } catch (e) {
              // A scheduler that dies on one bad entry stops every Prop.
              console.error(`[prompit] Prop scheduler: ${e}`);
            }
            await settled();
          } while (again);
        } finally { busy = false; }
      })();
    },
    idle: () => done,
  };
}

const schedulerGate = makeTickGate(() => propSchedulerTick(), propWritesSettled);
/** The one way a scheduler tick runs (the clock's and an arrival's). */
export function requestSchedulerTick(): void { schedulerGate.request(); }

/** The folders a new arrival lands in, of those that exist: the courier's support-in/, and inbox/discord/
 *  of every folder a Prop-read channel is read into. */
export function arrivalFolders(courierDir: string, readRoots: string[], telegramRoots: string[] = [], emailRoots: string[] = []): string[] {
  // v12.44: and the courier's hall-in/, where a hall's messages wait to be routed.
  // v12.50: and its telegram-in/ and email-in/, and Telegram's and Email's Props' inbox/telegram/ and inbox/email/.
  const out = [joinPath(courierDir, SUPPORT_IN), joinPath(courierDir, HALL_IN), joinPath(courierDir, TELEGRAM_IN), joinPath(courierDir, EMAIL_IN)];
  for (const root of readRoots) { const d = safeTarget(root, "inbox/discord"); if (d) out.push(d); }
  for (const root of telegramRoots) { const d = safeTarget(root, "inbox/telegram"); if (d) out.push(d); }
  for (const root of emailRoots) { const d = safeTarget(root, "inbox/email"); if (d) out.push(d); }
  return out.filter((d) => isDir(d));
}

/** Slack's arrival folders, as arrivalFolders gives Telegram's: the courier's slack-in/ and its Props' inbox/slack/. */
export function slackArrivalFolders(courierDir: string, slackRoots: string[]): string[] {
  const out = [joinPath(courierDir, SLACK_IN)];
  for (const root of slackRoots) { const d = safeTarget(root, "inbox/slack"); if (d) out.push(d); }
  return out.filter((d) => isDir(d));
}

/** `fn` once, `ms` after the last of a burst of calls. The timer never keeps PROMPIT from exiting. */
export function debounced(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(); }, ms);
    try { Deno.unrefTimer(timer as unknown as number); } catch { /* not a Deno timer */ }
  };
}

/** Watch one folder (not its subfolders) and call `onArrival` for every change in it that is neither a read
 *  nor a removal: the courier only ever adds files there, and PROMPIT itself REMOVES the support questions it
 *  takes, which must not wake the scheduler a second time. Null when the folder cannot be watched (it does not
 *  exist). */
export function watchArrivals(dir: string, onArrival: () => void, onEnd?: () => void): Deno.FsWatcher | null {
  let fs: Deno.FsWatcher;
  try { fs = Deno.watchFs(dir, { recursive: false }); } catch { return null; }
  (async () => {
    try {
      for await (const ev of fs) if (ev.kind !== "access" && ev.kind !== "remove") onArrival();
    } catch { /* the folder went away; the next sync decides */ } finally { onEnd?.(); }
  })();
  return fs;
}

const arrivalWatchers = new Map<string, Deno.FsWatcher>();
const arrivalNoticed = debounced(requestSchedulerTick, ARRIVAL_DEBOUNCE_MS);

/** Watch exactly the folders arrivalFolders names now, and nothing else. Run on the clock, so a channel
 *  switched on or off is followed within one tick; a folder that does not exist yet is picked up once it does. */
export function syncArrivalWatchers(): void {
  const roots = propReadProjects().map((p) => projectRoot(p)).filter((r): r is string => !!r);
  const tgRoots = telegramReadProjects().map((p) => projectRoot(p)).filter((r): r is string => !!r);
  const emRoots = emailReadProjects().map((p) => projectRoot(p)).filter((r): r is string => !!r);
  const want = new Set(arrivalFolders(deployDirs().courier, roots, tgRoots, emRoots));
  const slRoots = slackReadProjects().map((p) => projectRoot(p)).filter((r): r is string => !!r);
  for (const d of slackArrivalFolders(deployDirs().courier, slRoots)) want.add(d);
  for (const [dir, w] of arrivalWatchers) if (!want.has(dir)) { try { w.close(); } catch { /* closed */ } arrivalWatchers.delete(dir); }
  for (const dir of want) {
    if (arrivalWatchers.has(dir)) continue;
    const w = watchArrivals(dir, arrivalNoticed, () => { if (arrivalWatchers.get(dir) === w) arrivalWatchers.delete(dir); });
    if (w) arrivalWatchers.set(dir, w);
  }
}

export function startPropScheduler(): void {
  if (propSchedTimer !== null) return;
  noteProcessStarted();
  // After the line that says this launch began, so the record reads in order (v12.52).
  try { noteInterruptedRuns(); } catch (e) { console.error(`[prompit] interrupted runs: ${e}`); }
  propSchedTimer = setInterval(() => {
    try { syncArrivalWatchers(); } catch (e) { console.error(`[prompit] arrival watchers: ${e}`); }
    try { revivePropWatchers(); } catch (e) { console.error(`[prompit] Prop watchers: ${e}`); }
    requestSchedulerTick();
  }, PROP_TICK_MS);
  // The arrival watchers from the start, not after the first 30 s.
  try { syncArrivalWatchers(); } catch (e) { console.error(`[prompit] arrival watchers: ${e}`); }
  // Deno keeps the process alive for timers; this one must not be the reason
  // PROMPIT will not exit.
  Deno.unrefTimer(propSchedTimer as unknown as number);
  // The heartbeat: one now, so a courier sees life at once, then on the clock.
  if (heartbeatTimer === null) {
    heartbeat();
    heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);
    Deno.unrefTimer(heartbeatTimer as unknown as number);
  }
  // v12.64: the morning report looks once a minute (reportTick), whether or not a Prop exists.
  if (reportTimer === null) {
    reportTimer = setInterval(() => { reportTick(); }, REPORT_CHECK_MS);
    Deno.unrefTimer(reportTimer as unknown as number);
  }
  // The LIVENESS file for a watchdog outside this process (deploy/watchdog.ps1):
  // touched every minute whether or not a Prop exists, so "this process is
  // hung" can be told from "this process has nothing to say". Unconditional
  // and cheap; the alert heartbeat above is the one that means something.
  if (livenessTimer === null) {
    touchLiveness();
    livenessTimer = setInterval(touchLiveness, LIVENESS_MS);
    Deno.unrefTimer(livenessTimer as unknown as number);
  }
}

export const LIVENESS_MS = 60_000;

export const LIVENESS_FILE = "liveness";

export let livenessTimer: ReturnType<typeof setInterval> | null = null;

// TEST SEAM, mirroring setAlertsFileForTest: one function owns the
// directory touchLiveness writes into, so a test can point it at an
// unwritable location without touching this install's real .prompit_loop
// (finding #16, liveness dim, v11.34).
export let LIVENESS_DIR = LOOP_DIR;

export function setLivenessDirForTest(dir: string): void { LIVENESS_DIR = dir; livenessFailures = 0; livenessAlerted = false; }

export let livenessFailures = 0;

export let livenessAlerted = false;

export function touchLiveness(): void {
  try {
    Deno.mkdirSync(LIVENESS_DIR, { recursive: true });
    Deno.writeTextFileSync(joinPath(LIVENESS_DIR, LIVENESS_FILE), `${new Date().toISOString()} pid ${Deno.pid} port ${PORT}\n`);
    // "could not write the recovery folder" and "the process is hung" used
    // to be the SAME signal to a watchdog that cannot tell them apart, since
    // the failure was swallowed with no log, no counter and no alert. Two
    // consecutive failures raise it once, off-box; a healthy write clears
    // the count so a later, separate outage is reported too (finding #16,
    // liveness dim, v11.34).
    if (livenessFailures) console.error(`[prompit] liveness recovered after ${livenessFailures} failed write(s)`);
    livenessFailures = 0;
    livenessAlerted = false;
  } catch (e) {
    livenessFailures++;
    if (livenessFailures === 1) console.error(`[prompit] could not write liveness (1): ${e}`);
    if (livenessFailures >= 2 && !livenessAlerted) {
      livenessAlerted = true;
      appendAlert("liveness", "", `could not write .prompit_loop/liveness for ${livenessFailures} consecutive minute(s): ${e}`, "warn");
    }
  }
}

export function propWatchFire(project: string): void {
  const w = propWatchers.get(project);
  if (!w) return;
  w.timer = null;
  const files = [...w.pending];
  w.pending.clear();
  w.burstAt = undefined;
  if (!files.length) return;

  const st = loadProp(project);
  if (!st || !st.watch?.on) return;

  // A paired Prop (v11.39) watches ONE file, its inbox, and the partner
  // writes it more than once a turn. One wake per MESSAGE: a turn already
  // queued will read the newest inbox anyway, and content the last turn
  // already read is not a new message. Before the hourly cap, so a skipped
  // wake is not counted against it. DONE wakes nobody: reading it cost an
  // engine swap and a step to output nothing.
  if (st.partner) {
    if (st.queue.some((t) => t.src === "watch")) { loopAudit(project, "butler-watch", "skipped: a turn is already queued for the inbox"); return; }
    const text = partnerInboxText(project, st);
    if (text !== null && st.inboxSeen && sha256HexSync(text) === st.inboxSeen) { loopAudit(project, "butler-watch", "skipped: the inbox has not changed since the last turn read it"); return; }
    if (partnerExchangeOver(project, st)) { propBroadcast(); return; }
  }

  // The hourly cap. Checked at the moment of firing, not of queueing, so a
  // burst that the debounce collapsed into one task counts as one.
  const now = Date.now();
  // v12.39: a wake stamped while the clock ran ahead counts as now: still within the hour, so the cap is never loosened by
  // the clock moving back, and it ages out an hour later instead of whenever the clock catches up.
  w.firedAt = w.firedAt.map((t) => notInFuture(t, now)).filter((t) => now - t < 3600_000);
  if (w.firedAt.length >= PROP_WATCH_MAX_PER_HOUR) {
    st.watch.on = false;
    void saveProp(project, st);
    loopAudit(project, "butler-watch", `switched itself off after ${w.firedAt.length} wakes in an hour`);
    // Unattended, a NOTICE reaches nobody: a watcher that stops is a Prop
    // that has silently stopped answering (v11.35, from the collab test).
    appendAlert("watch-off", project, `the watcher switched itself off after ${w.firedAt.length} wakes in an hour; narrow what it watches`, "warn");
    broadcast({
      event: "NOTICE",
      payload: `${st.name}: the watcher woke ${w.firedAt.length} times in an hour and has switched itself off. `
        + `Narrow what it watches, or give it a task that does not change the files it is watching.`,
    });
    stopPropWatch(project);
    propBroadcast();
    return;
  }
  w.firedAt.push(now);

  if (st.queue.length >= PROP_QUEUE_MAX) {
    loopAudit(project, "butler-watch", `skipped: the queue is full`);
    return;
  }
  const named = files.slice(0, PROP_WATCH_NAME_MAX);
  const more = files.length - named.length;
  const list = named.join(", ") + (more > 0 ? ` and ${more} more` : "");
  const goal = (st.watch.goal || "Something changed in the project; bring what depends on it up to date.")
    + `\n\nChanged since you last looked: ${list}`;
  const task: PropTask = { id: st.seq++, goal: goal.slice(0, PROP_GOAL_MAX), src: "watch", at: now, ...(st.watch.profile ? { profile: st.watch.profile } : {}) };
  st.queue.push(task);
  void saveProp(project, st);
  loopAudit(project, "butler-watch", `#${task.id} queued for ${files.length} change(s): ${redactSecrets(list).slice(0, 200)}`);
  propBroadcast();
  propWake();
}

export function propWatchEvent(project: string, root: string, paths: string[]): void {
  const w = propWatchers.get(project);
  if (!w || w.stopped) return;
  // GUARD 1: its own run is writing right now.
  if (propWorking(project)) return;
  // GUARD 2: it stopped a moment ago and the OS is still catching up.
  // v12.39: an end stamped while the clock ran ahead is taken as now (notInFuture), so the cooldown keeps its own 15 s
  // instead of lasting until the clock catches up.
  const now = Date.now();
  const endedRaw = propLastRunEnd.get(project) ?? 0;
  const ended = notInFuture(endedRaw, now);
  if (ended !== endedRaw) propLastRunEnd.set(project, ended);
  // v12.75 (review g3 R7): inside the cooldown a change is no longer dropped for good. What the cooldown is for is the OS
  // delivering late news of the run's OWN writes, and a file the run wrote was last changed before the run ended; a file
  // changed AFTER it (a partner's message, the operator's edit) is real, waits for the cooldown to end, and fires once
  // with the rest (watchFireDelay). It was dropped with nothing said, and a partner that answered within 15 seconds of a
  // Prop's turn stalled the exchange.
  const cooling = now - ended < PROP_WATCH_COOLDOWN_MS;

  // v12.69 (P2): what the event is about first, the Prop's file only when some of it counts. A build churning .git or
  // node_modules read and parsed the file for every event it raised, to throw each one away.
  const rels: string[] = [];
  for (const abs of paths) {
    const rel = relativeInside(root, abs);
    if (rel && !watchIgnored(rel)) rels.push(rel);   // inside the project, and not a folder the watch ignores
  }
  if (!rels.length) return;
  const st = loadProp(project);
  if (!st || !st.watch?.on) return;
  let added = 0;
  for (const rel of rels) {
    // GUARD 3: a path the Prop wrote itself, recently (the same v12.39 rule for a time from the future).
    const key = rel.replace(/\\/g, "/");
    const selfRaw = w.self.get(key);
    const self = selfRaw === undefined ? undefined : notInFuture(selfRaw, now);
    if (self !== undefined && self !== selfRaw) w.self.set(key, self);
    if (self !== undefined && now - self < PROP_SELF_WRITE_MS) continue;
    if (!watchMatches(rel, st.watch.globs)) continue;
    // GUARD 2, for a change inside the cooldown: only one made after the run ended counts (a file that is gone, or was last
    // changed before the end, is the run's own write arriving late).
    if (cooling && (statSafe(joinPath(root, rel))?.mtime?.getTime() ?? 0) <= ended) continue;
    w.pending.add(rel);
    added++;
  }
  // v12.75 (review g3 R11): only a change that joined the burst moves its wake. A change nothing watches used to re-arm
  // the debounce too, so a build writing elsewhere every few seconds kept a watched change from ever firing.
  if (!added) return;
  // GUARD 4: one task for a burst, not one per event, fired no later than PROP_WATCH_MAX_WAIT_MS after its first change.
  w.burstAt = w.burstAt === undefined ? now : notInFuture(w.burstAt, now);
  if (w.timer !== null) clearTimeout(w.timer);
  w.timer = setTimeout(() => propWatchFire(project), watchFireDelay(now, w.burstAt, ended));
}

export function startPropWatch(project: string): void {
  if (propWatchers.has(project)) return;
  const st = loadProp(project);
  if (!st || !st.watch?.on) return;
  const root = projectRoot(project);
  if (!root || !isDir(root)) return;
  let fs: Deno.FsWatcher;
  try {
    fs = Deno.watchFs(root, { recursive: true });
  } catch (e) {
    loopAudit(project, "butler-watch", `could not watch the folder: ${redactSecrets(String(e))}`);
    // v12.69 (B23): tried again by the scheduler, not every tick.
    propWatchRetryAt.set(project, Date.now() + PROP_WATCH_FAILED_RETRY_MS);
    return;
  }
  const w: WatchRuntime = { fs, pending: new Set(), timer: null, firedAt: [], self: new Map(), stopped: false };
  propWatchers.set(project, w);
  loopAudit(project, "butler-watch", `watching ${root}`);
  (async () => {
    try {
      for await (const ev of fs) {
        if (w.stopped) break;
        if (ev.kind === "access") continue;          // reading a file is not a change
        propWatchEvent(project, root, ev.paths);
      }
    } catch (e) {
      // The folder went away, or the watch was closed under us. Either way the
      // watcher is over; it must not take the server down with it.
      if (!w.stopped) loopAudit(project, "butler-watch", `stopped: ${redactSecrets(String(e))}`);
    } finally {
      if (propWatchers.get(project) === w) propWatchers.delete(project);
    }
  })();
}

export function stopPropWatch(project: string): void {
  const w = propWatchers.get(project);
  if (!w) return;
  w.stopped = true;
  if (w.timer !== null) { clearTimeout(w.timer); w.timer = null; }
  try { w.fs.close(); } catch { /* already closed */ }
  propWatchers.delete(project);
}

/** v12.69 (B23): when a watcher that should exist may be tried again. A watch ends when its folder goes away, even for
 *  a moment (a branch switch, a sync tool replacing the folder), and only start-up and a settings change started one:
 *  the Prop sat deaf to its folder until PROMPIT was restarted. The scheduler now revives it once the folder is back. */
export const propWatchRetryAt = new Map<string, number>();
export const PROP_WATCH_MISSING_RETRY_MS = 60_000;
export const PROP_WATCH_FAILED_RETRY_MS = 600_000;

export function revivePropWatchers(now = Date.now()): void {
  for (const row of propRoster()) {
    if (!row.st.watch?.on || propWatchers.has(row.project)) continue;
    // v12.75 (review g3 R15): a retry time stamped further ahead than any retry waits was set by a clock that has since moved
    // back (waitHolds, as every stored wait since v12.39): it is over, and said once, not held until the clock catches up.
    const retry = propWatchRetryAt.get(row.project) ?? 0;
    const held = waitHolds(retry, now, PROP_WATCH_FAILED_RETRY_MS);
    if (held === "wait") continue;
    if (held === "clock-back") {
      propWatchRetryAt.delete(row.project);
      loopAudit(row.project, "butler-watch", `its retry time was ${Math.round((retry - now) / 60_000)} minute(s) ahead, more than a retry ever waits (${PROP_WATCH_FAILED_RETRY_MS / 60_000} minutes); the clock moved back, so it is tried now`);
    }
    startPropWatch(row.project);
    if (propWatchers.has(row.project)) propWatchRetryAt.delete(row.project);
    else if (now >= (propWatchRetryAt.get(row.project) ?? 0)) propWatchRetryAt.set(row.project, now + PROP_WATCH_MISSING_RETRY_MS);
  }
}

/** Bring every watcher into line with what is on disk. Called at start-up and
 *  whenever a watch setting changes, so there is ONE place that decides which
 *  watchers should exist rather than a rule to remember at each call site. */
export function syncPropWatchers(): void {
  const want = new Set<string>();
  for (const row of propRoster()) {
    if (row.st.watch?.on) want.add(row.project);
  }
  for (const project of [...propWatchers.keys()]) {
    if (!want.has(project)) stopPropWatch(project);
  }
  for (const project of want) {
    if (!propWatchers.has(project)) startPropWatch(project);
  }
}

export function propProjectFrom(body: Record<string, unknown>): string | null {
  const project = String(body.project ?? "");
  // A Prop IS a project, so the project registry is the only place a folder
  // can come from. Nothing here takes a path off the wire.
  // v12.75 (review g3 R16): a registered name of its own (`in` also answers for "constructor", "toString" and "__proto__").
  return project && Object.hasOwn(state().projects, project) ? project : null;
}

/** A Prop's queue saved, or the answer that says it was not (v12.75, review g3 R2). saveProp has already put the failure in
 *  the audit and raised the alert; this is the endpoint's half: it answers an error, so the page does not show a task queued,
 *  a setting changed or a Prop made that is not on disk, and nothing after the save (the audit line of the change, the wake)
 *  runs for a change that was not made. */
async function savedOrAnswer(project: string, st: PropState): Promise<Response | null> {
  const why = await saveProp(project, st);
  return why === null ? null : json({ error: `that could not be saved, so it was not done: ${why}` }, 500);
}

export function propRootRefusal(project: string): string | null {
  const root = state().projects[project] ?? "";
  const why = refusesAsProjectRoot(root);
  if (why) return why;
  return chatsHomeRefusal(project, "a Prop there would be an unattended model with write and delete over all of them");
}

export async function propCreate(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  if (!project) return json({ error: "unknown project" }, 404);
  const why = propRootRefusal(project);
  if (why) return json({ error: why }, 400);
  if (loadProp(project)) return json({ error: "that project already has a Prop" }, 409);
  const av = avatarById(body.avatar);
  // Unnamed Props are called after the face they wear. Two of them would
  // otherwise both be "Bob", and since a Prop is keyed on its PROJECT rather
  // than its name that is legal, merely indistinguishable in the roster — so
  // the second is suffixed, the same way a colliding project name is (§4.1 B4).
  let name = String(body.name ?? "").trim().slice(0, PROP_NAME_MAX);
  if (!name) {
    const taken = new Set<string>();
    for (const p of Object.keys(state().projects)) {
      const b = loadProp(p);
      if (b) taken.add(b.name);
    }
    name = av.name;
    for (let n = 2; taken.has(name) && n < 99; n++) name = av.name + " " + n;
  }
  {
    const bad = await savedOrAnswer(project, {
      name, avatar: av.id, ink: sanitizeInk(body.ink, av),
      // v12.75 (review g3 R4): past every task record already on disk for this folder (nextTaskSeq), not 1: the records of a
      // Prop that was removed stay, and the new one's first tasks wrote over them.
      seq: nextTaskSeq(project), queue: [], schedules: [],
      ceilingM: PROP_CEILING_DEFAULT_M, spentToday: 0, spentDay: propToday(),
    });
    if (bad) return bad;
  }
  loopAudit(project, "butler-create", name);
  propBroadcast();
  return json({ ok: true });
}

export async function propRename(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  st.name = String(body.name ?? "").trim().slice(0, PROP_NAME_MAX) || st.name;
  // Appearance rides the same call: it is the same act — deciding what this
  // Prop is called and what it looks like — and a second endpoint would be a
  // second place to forget the closed-set check. Each is applied only when
  // sent, so renaming does not silently reset the face.
  if (body.avatar !== undefined) {
    const av = avatarById(body.avatar);
    st.avatar = av.id;
    // Follow the face's own ink unless one was chosen in the same breath: a
    // new face keeping the old face's colour is the surprising outcome.
    st.ink = body.ink !== undefined ? sanitizeInk(body.ink, av) : av.ink;
  } else if (body.ink !== undefined) {
    st.ink = sanitizeInk(body.ink, avatarById(st.avatar));
  }
  // The default engine profile rides the same endpoint as the other
  // per-Prop settings (v11.19): "" clears it, a name must resolve.
  if (body.profile !== undefined) {
    const want = String(body.profile ?? "").trim();
    if (want && !profileByName(want)) return json({ error: `no engine profile named "${want.slice(0, 40)}"` }, 400);
    if (want) st.profile = profileByName(want)!.name; else delete st.profile;
    loopAudit(project, "butler-profile", want ? `default profile: ${st.profile}` : "default profile cleared");
  }
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  propBroadcast();
  return json({ ok: true, name: st.name, avatar: st.avatar, ink: st.ink, profile: st.profile ?? null });
}

export async function propRemove(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const gone = project ? loadProp(project) : null;
  if (!project || !gone) return json({ error: "no Prop for that project" }, 404);
  if (propWorking(project)) return json({ error: "that Prop is working; wait for the task to finish" }, 409);
  // The partner keeps working alone, but must not believe it still has one.
  if (gone.partner) {
    const other = loadProp(gone.partner);
    if (other && other.partner === project) {
      delete other.partner; delete other.handoff; delete other.turnCycles;
      // v12.75 (review g3 R2): before anything is removed, so a partner that could not be told is not left believing in a Prop that is gone.
      const bad = await savedOrAnswer(gone.partner, other);
      if (bad) return bad;
    }
  }
  // The queue goes; the task RECORDS and the audit log stay. What a Prop did
  // to a project outlives the Prop — deleting the trail with it would make
  // "what happened to my files" unanswerable.
  await removePropFile(project);
  // And its watcher, which would otherwise keep an OS handle on the folder and
  // an async loop running for a Prop that no longer exists.
  stopPropWatch(project);
  loopAudit(project, "butler-remove", "queue deleted; task records kept");
  propBroadcast();
  return json({ ok: true });
}

/** Pair `project`'s Prop with a new one on the same folder. Pure of any
 *  request: the endpoint below only parses. */
export async function pairProps(project: string, opts: { task: string; partnerProfile?: string; partnerName?: string; avatar?: unknown; ink?: unknown; turnCycles?: unknown }): Promise<{ ok: true; partner: string; inboxA: string; inboxB: string } | { ok: false; error: string; status: number }> {
  const st = loadProp(project);
  const root = projectRoot(project);
  if (!st || !root) return { ok: false, error: "no Prop for that project", status: 404 };
  if (st.partner) return { ok: false, error: `"${st.name}" already has a partner`, status: 409 };
  if (propWorking(project)) return { ok: false, error: "that Prop is working; wait for the task to finish", status: 409 };
  // v12.75 (review g3 R9): the first move of a partnership is a task in this queue, and pairing pushed it without asking
  // whether there was room (the cap every other way a task gets in asks). Refused here, before a file is written or a project registered.
  if (st.queue.length >= PROP_QUEUE_MAX) return { ok: false, error: `that Prop's queue is full (${PROP_QUEUE_MAX} tasks), and the first move of a partnership is a task in it`, status: 409 };
  const task = opts.task.trim().slice(0, 2000);
  if (!task) return { ok: false, error: "a partnership needs the task both Props share", status: 400 };
  const pProfile = (opts.partnerProfile ?? "").trim();
  const tc = Number(opts.turnCycles);
  const turnCycles = Number.isFinite(tc) && tc >= 1 ? Math.min(PARTNER_TURN_CYCLES_MAX, Math.round(tc)) : PARTNER_TURN_CYCLES_DEFAULT;
  if (pProfile && !profileByName(pProfile)) return { ok: false, error: `no engine profile named "${pProfile.slice(0, 40)}"`, status: 400 };
  // v12.73: no image partner, either way (the operator, 26 October 2026). A Prop makes its own pictures with the image
  // tool once IMAGE is set up in the engine settings; a Prop on Pictures makes pictures and has nothing to talk to.
  {
    const own = st.profile ? profileByName(st.profile) : null;
    if (own?.kind === "image") return { ok: false, error: `"${st.name}" makes pictures (profile ${own.name}), so it has no partner`, status: 400 };
    if (profileByName(pProfile)?.kind === "image") return { ok: false, error: `a partner cannot be the image model: since v12.73 a Prop makes its own pictures with the image tool once IMAGE is set up in the engine settings`, status: 400 };
    // v12.85: likewise the video model.
    if (own?.kind === "video") return { ok: false, error: `"${st.name}" makes videos (profile ${own.name}), so it has no partner`, status: 400 };
    if (profileByName(pProfile)?.kind === "video") return { ok: false, error: `a partner cannot be the video model: a Prop makes its own videos with the video tool once VDO is set up in the engine settings`, status: 400 };
  }
  {
    const why = propRootRefusal(project);
    if (why) return { ok: false, error: why, status: 400 };
  }
  // Names and files.
  const nameA = st.name;
  let nameB = (opts.partnerName ?? "").trim().slice(0, PROP_NAME_MAX) || `${nameA} partner`.slice(0, PROP_NAME_MAX);
  if (nameB === nameA) nameB = (nameA + " 2").slice(0, PROP_NAME_MAX);
  const slugA = partnerSlug(nameA, "a");
  let slugB = partnerSlug(nameB, "b");
  if (slugB === slugA) slugB = slugA + "-2";
  const inboxA = `${PARTNER_DIR}/to-${slugA}.md`;
  const inboxB = `${PARTNER_DIR}/to-${slugB}.md`;
  const absA = safeTarget(root, inboxA), absB = safeTarget(root, inboxB);
  if (!absA || !absB) return { ok: false, error: "could not place the mailbox inside the project", status: 400 };
  // The second project name: the same folder under another name.
  let pname = `${project}-partner`;
  for (let n = 2; Object.hasOwn(state().projects, pname) && n < 99; n++) pname = `${project}-partner-${n}`;
  if (Object.hasOwn(state().projects, pname)) return { ok: false, error: "could not find a free name for the partner's project", status: 409 };
  try {
    ensureParentDir(absA);
    Deno.writeTextFileSync(absA, `operator: ${task}\n`);
    Deno.writeTextFileSync(absB, "(nothing yet)\n");
  } catch (e) {
    return { ok: false, error: `could not write the mailbox: ${redactSecrets(String(e))}`, status: 400 };
  }
  mutateState((s) => { s.projects[pname] = root; (s.project_opened ??= {})[pname] = Date.now(); });
  // The closed-set checks every face goes through (§4.4t).
  const av = avatarById(opts.avatar);
  const partner: PropState = {
    name: nameB, avatar: av.id, ink: sanitizeInk(opts.ink, av),
    seq: nextTaskSeq(pname), queue: [], schedules: [],   // v12.75 (review g3 R4): past any record an earlier partner of this name left
    ceilingM: st.ceilingM, spentToday: 0, spentDay: propToday(),
    ...(pProfile ? { profile: profileByName(pProfile)!.name } : {}),
    partner: project,
    handoff: `${PARTNER_DIR}/HANDOFF-${slugB}.md`,
    turnCycles,
    watch: { on: true, globs: inboxB, goal: partnerGoal(nameB, nameA, inboxB, inboxA, task, turnCycles, false), ...(pProfile ? { profile: profileByName(pProfile)!.name } : {}) },
  };
  // v12.75 (review g3 R2): a save that fails ends the pairing with its reason, and the partner's project is unregistered again.
  const undo = () => mutateState((s) => { delete s.projects[pname]; if (s.project_opened) delete s.project_opened[pname]; });
  {
    const why = await saveProp(pname, partner);
    if (why !== null) { undo(); return { ok: false, error: `could not save the partner: ${why}`, status: 500 }; }
  }
  // v12.75 (review g3 R9): the Prop is read AGAIN here, and the pairing applied to what it is now. `st` was read before the
  // partner's save, and a save takes time: a task queued, a schedule fired or a setting changed in that gap was written over by
  // the second save, which wrote the Prop as it had been. Nothing is awaited between this read and the save below.
  const cur = loadProp(project);
  if (!cur) {
    // Removed while the partner was being saved: nothing is written back over it.
    await removePropFile(pname);
    undo();
    return { ok: false, error: "that Prop was removed while the partnership was being made", status: 409 };
  }
  cur.partner = pname;
  cur.handoff = `${PARTNER_DIR}/HANDOFF-${slugA}.md`;
  cur.turnCycles = turnCycles;
  cur.watch = { on: true, globs: inboxA, goal: partnerGoal(nameA, nameB, inboxA, inboxB, task, turnCycles), ...(cur.profile ? { profile: cur.profile } : {}) };
  // The first move is queued directly rather than left to the watcher: the
  // seed was written before the watcher existed, on purpose, so nothing
  // depends on an OS event that may or may not have been observed.
  // The goal alone: a "changed since you last looked" line baked into the
  // first task rode every handoff and opening for the life of the pair.
  // v12.75 (review g3 R9): only if the queue still has room; the room was checked at the start, but the gap above is real.
  if (cur.queue.length < PROP_QUEUE_MAX) cur.queue.push({ id: cur.seq++, goal: cur.watch.goal, src: "typed", at: Date.now(), ...(cur.profile ? { profile: cur.profile } : {}) });
  else loopAudit(project, "butler-partner", `the first move was not queued: the queue filled while the partnership was made (${PROP_QUEUE_MAX} tasks); the partner's inbox ${inboxA} holds the task`);
  {
    const why = await saveProp(project, cur);
    if (why !== null) {
      await removePropFile(pname);
      undo();
      return { ok: false, error: `could not save the partnership: ${why}`, status: 500 };
    }
  }
  loopAudit(project, "butler-partner", `paired with "${nameB}" (${pname}); mailbox ${inboxA} / ${inboxB}`);
  loopAudit(pname, "butler-create", `${nameB} (partner of "${nameA}", ${project})`);
  syncPropWatchers();
  propBroadcast();
  propWake();
  return { ok: true, partner: pname, inboxA, inboxB };
}

export async function propPartnerEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  if (!project) return json({ error: "unknown project" }, 404);
  const r = await pairProps(project, {
    task: String(body.task ?? ""),
    partnerProfile: typeof body.profile === "string" ? body.profile : undefined,
    partnerName: typeof body.name === "string" ? body.name : undefined,
    avatar: body.avatar, ink: body.ink, turnCycles: body.turn_cycles,
  });
  if (!r.ok) return json({ error: r.error }, r.status);
  return json({ ok: true, partner: r.partner, inbox_a: r.inboxA, inbox_b: r.inboxB });
}

/* ---- engine profile endpoints (v11.19) ----
 * Behind the launch token like every /api route; no model route reaches them.
 * The list carries the fit verdict for each profile's model against the last
 * reported free VRAM, the same verdict the ENGINE picker shows. */
export function profilesListEndpoint(): Response {
  const free = state().free_vram_mib;
  const dir = modelsDir();
  const profiles = engineProfiles().map((p) => {
    // v12.72: an image profile's three files, each where imageModelPath would hand it to sd-cli. It is never "loaded":
    // sd-cli runs once per image. v12.73: the one image profile is the built-in Pictures, made from IMAGE in the engine
    // settings (`builtin`: the editor offers no Edit or Delete for it).
    if (p.kind === "image") {
      const missing = (["gen", "encoder", "vae"] as const).filter((k) => "error" in imageModelPath(p.image[k])).map((k) => p.image[k]);
      return { ...p, present: missing.length === 0, missing, verdict: null, loaded: false, builtin: true };
    }
    // v12.85: the built-in Videos, made from VDO in the engine settings: its files, each where imageModelPath would hand it
    // to sd-cli. Never "loaded", as Pictures is not.
    if (p.kind === "video") {
      const missing = Object.values(videoFiles(p.video)).filter((f) => "error" in imageModelPath(f!)) as string[];
      return { ...p, label: VIDEO_FAMILIES[p.video.family].label, present: missing.length === 0, missing, verdict: null, loaded: false, builtin: true };
    }
    // Next version: a vLLM profile's model is a folder in vLLM's models folder; PROMPIT has no size verdict for vLLM.
    if (engineKindOf(p.engine) === "vllm") {
      const vdir = state().vllm_models_dir ?? "";
      return { ...p, present: !!vdir && isDir(joinPath(vdir, p.engine.model)), verdict: null, loaded: !!(llama.child && engineMatches(llama.opts, p.engine)) };
    }
    // Part D: a Pro-Strata profile's model is a GGUF in the models folder; the fit verdict is llama.cpp's, so it has none.
    if (engineKindOf(p.engine) === "strata") {
      return { ...p, present: isFile(joinPath(dir, p.engine.model)), verdict: null, loaded: !!(llama.child && engineMatches(llama.opts, p.engine)) };
    }
    const st = statSafe(joinPath(dir, p.engine.model));
    return {
      ...p,
      present: !!st,
      verdict: st ? fitVerdict(st.size, free) : null,
      loaded: !!(llama.child && engineMatches(llama.opts, p.engine)),
    };
  });
  return json({ ok: true, profiles, max: PROFILE_MAX });
}

export async function profilesSaveEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  // v12.73: the image model is set up under IMAGE in the engine settings, once, and is the built-in profile Pictures.
  if (body.kind === "image") return json({ error: `the image model is set up under IMAGE in the engine settings; Props and tasks use it as the profile ${PICTURES}` }, 400);
  if (body.kind === "video") return json({ error: `the video model is set up under VDO in the engine settings; Props and tasks use it as the profile ${VIDEOS}` }, 400);
  const p = sanitizeProfile(body);
  if (!p || p.kind === "image" || p.kind === "video") return json({ error: "a profile needs a name (letters, digits, space, _ . -; 40 at most) and a model" }, 400);
  if (p.name.toLowerCase() === PICTURES.toLowerCase()) return json({ error: `${PICTURES} is the image model's name in Props and tasks; give this profile another` }, 400);
  if (p.name.toLowerCase() === VIDEOS.toLowerCase()) return json({ error: `${VIDEOS} is the video model's name in Props and tasks; give this profile another` }, 400);
  // Next version: a profile runs on llama.cpp or vLLM (Planning, 13 November 2026), each checked as its start checks it.
  // Part D: or Pro-Strata, where it runs and its two programs are set, with its model in the models folder.
  const kind = engineKindOf(p.engine);
  if (kind === "strata") {
    const no = strataUnsupported() ?? strataBinaries().error;
    if (no) return json({ error: `Pro-Strata: ${no}` }, 400);
    if (!isFile(joinPath(modelsDir(), p.engine.model))) return json({ error: `${p.engine.model} is not in the models folder` }, 400);
  } else if (kind === "vllm") {
    const plan = vllmStartPlan(p.engine);
    if (plan.error) return json({ error: `vLLM: ${plan.error}` }, 400);
  } else if (!isFile(joinPath(modelsDir(), p.engine.model))) return json({ error: `${p.engine.model} is not in the models folder` }, 400);
  // `rename` names the profile being replaced, so a rename does not leave
  // the old one behind; without it, saving under an existing name replaces
  // that one in place. v12.73: from the STORED list, so the built-in Pictures is never written into it.
  const replacing = String(body.rename ?? p.name).toLowerCase();
  const list = storedProfiles().filter((x) => x.name.toLowerCase() !== replacing && x.name.toLowerCase() !== p.name.toLowerCase());
  if (list.length >= PROFILE_MAX) return json({ error: `at most ${PROFILE_MAX} profiles` }, 409);
  list.push(p);
  mutateState((s) => { s.engine_profiles = list; });
  const vp = kind === "vllm" ? vllmParsersOf(p.engine.parsers) : null;
  // Part D: a Pro-Strata profile's line names its KV QUANT and four settings (auto for Auto), not llama.cpp's GPU LAYERS and load.
  const ss = kind === "strata" ? p.engine.strataSet : undefined;
  const auto = (v: number | null | undefined) => v === null || v === undefined ? "auto" : String(v);
  loopAudit("_profiles", "profile-saved", vp
    ? `${p.name}: vLLM ${p.engine.model} ctx ${p.engine.ctx} parsers ${vp.tool}/${vp.reasoning} effort ${p.sampling.reasoning_effort} budget ${p.budget.minutes}m/${p.budget.cycles}c/${p.budget.tokens}t`
    : ss
    ? `${p.name}: Pro-Strata ${p.engine.model} ctx ${p.engine.ctx} kv ${ss.kv} skip ${auto(ss.tune.skip)} bias ${auto(ss.tune.bias)} reserve ${auto(ss.tune.reserve)} ram ${auto(ss.tune.ram)} batch ${typeof ss.tune.batch === "number" && ss.tune.batch >= 2 ? ss.tune.batch : "off"}${ss.tune.batchMtp === true ? " batch-mtp" : ""} effort ${p.sampling.reasoning_effort} decoding ${p.engine.decoding}${p.engine.draft ? " " + p.engine.draft : ""} budget ${p.budget.minutes}m/${p.budget.cycles}c/${p.budget.tokens}t`
    : `${p.name}: ${p.engine.model} ctx ${p.engine.ctx} ngl ${p.engine.ngl} load ${p.engine.load ?? "auto"} effort ${p.sampling.reasoning_effort} decoding ${p.engine.decoding}${p.engine.draft ? " " + p.engine.draft : ""} budget ${p.budget.minutes}m/${p.budget.cycles}c/${p.budget.tokens}t`);
  propBroadcast();
  return profilesListEndpoint();
}

export async function profilesDropEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body.name ?? "").trim().toLowerCase();
  // v12.73: the stored list only; Pictures is IMAGE's, never dropped from here.
  const before = storedProfiles();
  const list = before.filter((x) => x.name.toLowerCase() !== name);
  if (list.length === before.length) return json({ error: "no such profile" }, 404);
  mutateState((s) => { s.engine_profiles = list; });
  loopAudit("_profiles", "profile-dropped", name);
  propBroadcast();
  return profilesListEndpoint();
}

export async function propAddTask(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const goal = String(body.goal ?? "").trim().slice(0, PROP_GOAL_MAX);
  if (!goal) return json({ error: "a task needs some text" }, 400);
  if (st.queue.length >= PROP_QUEUE_MAX) {
    return json({ error: `that queue is full (${PROP_QUEUE_MAX} tasks)` }, 409);
  }
  const profileName = String(body.profile ?? "").trim();
  if (profileName && !profileByName(profileName)) return json({ error: `no engine profile named "${profileName.slice(0, 40)}"` }, 400);
  const task: PropTask = { id: st.seq, goal, src: "typed", at: Date.now(), ...(profileName ? { profile: profileByName(profileName)!.name } : {}) };
  st.seq++;
  st.queue.push(task);
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "butler-queue", `#${task.id} (typed${task.profile ? ", profile " + task.profile : ""}): ${goal}`);
  propBroadcast();
  propWake();
  return json({ ok: true, task });
}

export async function propDropTask(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const id = Number(body.id);
  // The running task is NOT in the queue: propTick takes it off before it
  // starts. Removing it therefore used to 404 while the model carried on
  // working on a task the operator had just deleted. Removing it means stop it.
  if (propRunOf(project)?.taskId === id) {
    propStopRunning("dropped by the operator", project);
    return json({ ok: true, stopped: true });
  }
  const before = st.queue.length;
  const dropped = st.queue.find((t) => t.id === id);
  st.queue = st.queue.filter((t) => t.id !== id);
  if (st.queue.length === before) return json({ error: "no such task in that queue" }, 404);
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "butler-drop", `#${id}`);
  // v12.34: a Discord task the operator drops settles its messages; it is not queued again. v12.50: a Telegram task too.
  const droppedCh = channelOf(dropped?.src);
  if (droppedCh) channelTaskEnded(droppedCh, project, id, "dropped");
  propBroadcast();
  return json({ ok: true });
}

/**
 * Stop the task in flight. The abort reaches runGeneration the same way HALT
 * does for a tab, so the run unwinds through its own finally: the task record
 * is written, the spend is counted, the watcher cooldown starts. Nothing is
 * special-cased, which is why this is one line and not a teardown.
 */
export function propStopRunning(why: string, project?: string): string[] {
  // Next version: `project` named, only that Prop's task; else every task in flight (several run at once on vLLM).
  const runs = project === undefined ? propRunsNow() : [propRunOf(project)].filter((r) => r !== null);
  for (const run of runs) {
    loopAudit(run.project, "butler-stop", `#${run.taskId}: ${why}`);
    try { run.controller.abort(); } catch { /* already gone */ }
  }
  return runs.map((r) => r.project);
}

export async function propStopEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  // A project may be named to stop only that Prop, or omitted to stop every Prop task in flight (next version: there may be
  // several; it used to stop whichever one was working).
  const want = typeof body.project === "string" ? body.project : undefined;
  return json({ ok: true, stopped: propStopRunning("stopped by the operator", want).length > 0 });
}

/**
 * The circuit breaker. Stops every run in the app: the Prop's, and any
 * project generating in any tab of any page, including one left behind by a
 * reload. Optionally stops the engine too, which is the difference between
 * "stop what you are doing" and "stop, and give me the card back".
 */
export async function stopEverythingEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  propStopRunning("stop everything");
  const stopped = abortAllRuns();
  // v12.64: and the check before leaving, at its next step (an engine load it started ends with the wait).
  if (readyStop()) stopped.push("the check before leaving");
  // v12.72: and the image being made (sd-cli killed). A run's or a Prop's own image ends with its run, above. (v12.73:
  // the IMAGE window, and its job, are gone.)
  if (stopImageJob()) stopped.push("the image being made");
  // AUD: and what the audio model is making (a transcript, a phrase from the microphone, a reply read aloud), and the
  // model unloaded. A run's own transcript ends with its run, above.
  {
    const aud = stopAudioJob();
    if (aud) stopped.push(aud === "use" ? "the audio model and what it was making" : "the audio model");
  }
  // EMB: and every index and search by meaning in flight, the embedding model stopped, and the background re-index paused
  // until INDEX NOW or EMB's settings change.
  if (stopEmbedAll()) stopped.push("the embedding model and its indexing");
  // v12.69: and the support cache's automatic answers, which run at no step STOP ALL could end: paused until resumed.
  if (pauseSupportAuto()) stopped.push("answers from the support cache, until you resume them in SUPPORT");
  let engine = false;
  // Crash recovery holding the engine (a restart waiting its back-off, or its own reload loading) ends here whatever the
  // answer to "Stop the engine too?": STOP ALL is the operator's stop. Read before the stop below clears it. A healthy
  // engine, and a start anyone asked for, are left to that answer as before.
  const restartCancelled = crashRestartHeld();
  // v12.72: an engine an image stopped counts as up here, so "and the engine" keeps it stopped: stopLlama marks it the
  // operator's stop at once, before the stopped image's own restart can look (nothing above awaits since the abort).
  if (body.engine === true && (llama.child || imageStoppedEngine())) { await stopLlama("operator"); engine = true; }
  else if (restartCancelled) await stopLlama("operator");
  // v12.81: and the decision model, loaded or loading, as the audio and embedding models are (v12.76 needed "and the
  // engine"). A run's own question ended with its run, above; the next question loads it again.
  const dcnStopped = await stopDecision("stop all");
  // Audit S5: and every secondary engine still live after the named stops above, as a backstop, so one started by a
  // future caller is covered too. Those already stopping are only waited for (stop() is idempotent); nothing is reported
  // twice, since each one ended above is named there.
  await stopAllSecondaries();
  const cancelSaid = restartCancelled ? "The automatic restart after the crash was cancelled." : "";
  if (stopped.length || engine || dcnStopped) {
    broadcast({
      event: "NOTICE",
      payload: `Stopped ${stopped.length} run${stopped.length === 1 ? "" : "s"}`
        + (stopped.length ? ` (${stopped.join(", ")})` : "")
        + (engine ? " and the engine." : ".")
        + (dcnStopped ? " The decision model was unloaded too." : "")
        + (cancelSaid ? " " + cancelSaid : ""),
    });
  } else if (cancelSaid) broadcast({ event: "NOTICE", payload: cancelSaid });
  propBroadcast();
  return json({ ok: true, stopped, engine, restart_cancelled: restartCancelled });
}

/**
 * Delete one finished task from the history.
 *
 * The RUNNING task is refused by name. Its record does not exist yet (it is
 * written in the run's finally), so deleting it would appear to work and then
 * the record would arrive seconds later, which reads as the deletion having
 * been undone. Stopping it is a different button and this says so.
 */
export async function propForgetTask(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  if (!project || !loadProp(project)) return json({ error: "no Prop for that project" }, 404);
  const id = Number(body.id);
  if (!Number.isFinite(id) || id < 0) return json({ error: "bad task id" }, 400);
  if (propRunOf(project)?.taskId === id) {
    return json({ error: "that task is running. Stop it first, then delete it." }, 409);
  }
  if (!forgetTaskRecord(project, id)) return json({ error: "no such task record" }, 404);
  loopAudit(project, "butler-forget", `#${id} deleted from the history by the operator`);
  propBroadcast();
  return json({ ok: true });
}

/** The whole history for one Prop. */
export async function propClearTasks(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  if (!project || !loadProp(project)) return json({ error: "no Prop for that project" }, 404);
  // THE ROWS SHOWN, when the page names them (v12.69, B10). The panel lists the latest 40 and its button said "Clear
  // done (40)", while this deleted every record on disk, hundreds for a busy Prop. A task running now is never one.
  if (Array.isArray(body.ids)) {
    if (body.ids.length > 500) return json({ error: "too many task ids" }, 400);
    let n = 0;
    for (const raw of body.ids) {
      const id = Number(raw);
      if (!Number.isInteger(id) || id < 0) continue;
      if (propRunOf(project)?.taskId === id) continue;
      if (forgetTaskRecord(project, id)) n++;
    }
    loopAudit(project, "butler-forget", `${n} task record(s) deleted by the operator (the ${body.ids.length} shown)`);
    propBroadcast();
    return json({ ok: true, deleted: n });
  }
  const n = forgetAllTaskRecords(project);
  loopAudit(project, "butler-forget", `${n} task record(s) deleted by the operator`);
  propBroadcast();
  return json({ ok: true, deleted: n });
}

export async function propSetCeiling(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const m = Math.round(Number(body.ceilingM));
  if (!Number.isFinite(m)) return json({ error: "the ceiling is a number of millions of tokens" }, 400);
  st.ceilingM = Math.min(PROP_CEILING_MAX_M, Math.max(PROP_CEILING_MIN_M, m));
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "butler-ceiling", `set to ${ceilingWords(st.ceilingM)} tokens a day`);
  propBroadcast();
  // Raising it may have freed a Prop that was held, so look again.
  propWake();
  return json({ ok: true, ceilingM: st.ceilingM });
}

/** QUICK ANSWERS on or off for one Prop (v12.70). Said in the audit either way; switching them on is an alert too, because
 *  the Prop's answers may then go out before any work is done for them: under the operator's reply rule, and not held for
 *  a TASK_COMPLETE (prompit_run.ts, propQuickAnswer). */
export async function propSetQuick(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  if (typeof body.on !== "boolean") return json({ error: "on is true or false" }, 400);
  const was = st.quick === true;
  if (body.on) st.quick = true; else delete st.quick;
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  if (was !== body.on) {
    loopAudit(project, "butler-quick", body.on ? "quick answers switched on" : "quick answers switched off");
    if (body.on) appendAlert("quick-on", project, `quick answers are on for ${st.name}: a Discord or Telegram message may be answered from one model call with no tools, before any work, and that answer is not held for a TASK_COMPLETE; it goes under your reply rule`, "warn");
  }
  propBroadcast();
  return json({ ok: true, quick: body.on });
}

/** SELF-SCHEDULING on or off for one Prop (Prop: Set a reminder when asked), set the way QUICK ANSWERS is: only `true` is kept,
 *  and each change is an audit line. Off, a reminder request is refused with the reason, the goal says nothing of it, and the
 *  reminders already set are not sent (each is dropped, said, when it comes due). */
export async function propSetSelfSched(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  if (typeof body.on !== "boolean") return json({ error: "on is true or false" }, 400);
  const was = st.selfsched === true;
  if (body.on) st.selfsched = true; else delete st.selfsched;
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  if (was !== body.on) loopAudit(project, "butler-selfsched", body.on ? "self-scheduling switched on" : "self-scheduling switched off");
  propBroadcast();
  return json({ ok: true, selfsched: body.on });
}

/** A reminder's ON/OFF in ACTIVE TASKS. A daily one switched back on is next due from now; a one-time one keeps its time, and
 *  goes at the next pass, marked late, when that has passed. */
export async function propToggleReminder(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const r = (st.reminders ?? []).find((x) => x.id === Number(body.id));
  if (!r) return json({ error: "no such reminder" }, 404);
  r.on = !r.on;
  if (r.on && r.daily) r.due = nextDaily(r.daily, Date.now());
  // Switched off, a send that waits for approval in OUTBOX goes with it.
  const waited = !r.on && r.waiting !== undefined;
  if (!r.on) delete r.waiting;
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "butler-reminder", `#${r.id} for ${r.person_name} ${r.on ? `switched on, due ${dueWords(r.due)}` : "switched off"}`);
  propBroadcast();
  if (waited) broadcast({ event: "OUTBOX_CHANGED", project });
  return json({ ok: true, reminder: r });
}

/** A reminder's x in ACTIVE TASKS: removed, a send that waits for approval with it. */
export async function propDropReminder(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const r = (st.reminders ?? []).find((x) => x.id === Number(body.id));
  if (!r) return json({ error: "no such reminder" }, 404);
  st.reminders = (st.reminders ?? []).filter((x) => x !== r);
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "reminder-dropped", `#${r.id} for ${r.person_name}: removed by the operator`);
  propBroadcast();
  broadcast({ event: "OUTBOX_CHANGED", project });
  return json({ ok: true });
}

export async function propAddSchedule(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  if (st.schedules.length >= PROP_SCHED_MAX) {
    return json({ error: `that Prop already has ${PROP_SCHED_MAX} schedules` }, 409);
  }
  const id = nextScheduleId(project, st);
  // Prop: Ask for a scheduled task: the desk's own form makes the schedules it always made: never "asked by the Prop", never one-time.
  const sch = sanitizeSchedule({ ...body, id, next: 0, fails: 0, asked: undefined, unapproved: undefined, kind: body.kind === "every" ? "every" : "daily" }, id);
  if (!sch) return json({ error: "a schedule needs a task to run" }, 400);
  st.schedules.push(sch);
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "butler-sched", `added: ${sch.goal} (${sch.kind === "daily" ? sch.at + " daily" : "every " + sch.hours + "h"})`);
  propBroadcast();
  return json({ ok: true, schedule: sch });
}

export async function propToggleSchedule(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const sch = st.schedules.find((x) => x.id === Number(body.id));
  if (!sch) return json({ error: "no such schedule" }, 404);
  // Prop: Ask for a scheduled task: one the Prop asked for is switched on only by APPROVE, after its whole goal is read.
  if (sch.unapproved) return json({ error: "this schedule was asked for by the Prop and is not approved: read its whole goal, then press APPROVE" }, 409);
  sch.on = body.on === undefined ? !sch.on : !!body.on;
  // Switching one back on clears the failure count: the operator has looked at
  // it, and holding three old failures against its next run would disable it
  // again on the first stumble.
  if (sch.on) { sch.fails = 0; sch.next = propNextRun(sch); }
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "butler-sched", `${sch.on ? "enabled" : "disabled"}: ${sch.goal}`);
  propBroadcast();
  return json({ ok: true, schedule: sch });
}

/** Prop: Ask for a scheduled task. APPROVE in ACTIVE TASKS: only for a schedule the Prop asked for that waits, and only for
 *  the goal the page showed (`goal_sha256`, the hash the status gave with it): a goal that is not that one is refused. It is
 *  switched on, and its next run is worked out from now (a one-time one keeps its time: past it, it fires at the next pass). */
export async function propApproveSchedule(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const sch = st.schedules.find((x) => x.id === Number(body.id));
  if (!sch || !sch.unapproved) return json({ error: "no such schedule waiting for approval" }, 404);
  if (typeof body.goal_sha256 !== "string" || body.goal_sha256 !== sha256HexSync(sch.goal)) return json({ error: "that is not the goal shown: look at ACTIVE TASKS again, read the goal, then approve" }, 409);
  delete sch.unapproved;
  sch.on = true;
  sch.fails = 0;
  sch.next = propNextRun(sch, Date.now());
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "butler-sched", `approved: #${sch.id}, asked by the Prop (${sch.asked?.by ?? "?"}): ${redactSecrets(sch.goal).slice(0, 160)}`);
  propBroadcast();
  return json({ ok: true, schedule: sch });
}

export async function propDropSchedule(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const before = st.schedules.length;
  st.schedules = st.schedules.filter((x) => x.id !== Number(body.id));
  if (st.schedules.length === before) return json({ error: "no such schedule" }, 404);
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  propBroadcast();
  return json({ ok: true });
}

export async function propSetWatch(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = propProjectFrom(body);
  const st = project ? loadProp(project) : null;
  if (!project || !st) return json({ error: "no Prop for that project" }, 404);
  const on = !!body.on;
  const goal = String(body.goal ?? st.watch?.goal ?? "").trim().slice(0, PROP_GOAL_MAX);
  if (on && !goal) {
    return json({ error: "a watcher needs a task to run when something changes" }, 400);
  }
  const globs = String(body.globs ?? st.watch?.globs ?? "").slice(0, 400);
  // A paired Prop watching the whole project wakes on every file its
  // partner builds, re-queues on stale notes, and switches itself off at
  // the hourly cap: the loop that killed the first collab test (v11.36).
  if (on && st.partner && !globs.trim()) {
    return json({ error: "a paired Prop may not watch the whole project: every file its partner writes would wake it. Watch its inbox file only." }, 400);
  }
  if (on) {
    const root = projectRoot(project);
    const why = root ? watchPatternRefusal(root, globs) : null;
    if (why) return json({ error: why }, 400);
  }
  const profileName = String(body.profile ?? st.watch?.profile ?? "").trim();
  if (on && profileName && !profileByName(profileName)) return json({ error: `no engine profile named "${profileName.slice(0, 40)}"` }, 400);
  st.watch = { on, globs, goal, ...(profileName && profileByName(profileName) ? { profile: profileByName(profileName)!.name } : {}) };
  { const bad = await savedOrAnswer(project, st); if (bad) return bad; }
  loopAudit(project, "butler-watch", on ? `on: ${st.watch.globs || "the whole project"}` : "off");
  // One place decides which watchers exist, rather than starting and stopping
  // them from each call site.
  syncPropWatchers();
  propBroadcast();
  return json({ ok: true, watch: st.watch, watching: propWatchers.has(project) });
}

export function propTasksEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);   // v12.75 (review g3 R16): own names only
  const limit = Number(url.searchParams.get("limit") ?? 30);
  // Summaries only: the step trail of every task at once would be megabytes,
  // and the panel shows one expanded at a time.
  // v12.69 (P1): from the kept summaries, which leave the trails on disk.
  const rows = listTaskSummaries(project, limit).map((r) => ({
    id: r.id, goal: r.goal, src: r.src, started: r.started, finished: r.finished,
    stop: r.stop, steps: r.stepCount, tokens: r.tokens,
    // What the cap refused (v11.35 review): without it a record showing
    // exactly PROP_STEPS_MAX reads as complete. touched_over rides inside
    // provenance below.
    ...(r.steps_over ? { steps_over: r.steps_over } : {}),
    // v11.14/v11.16: what did it and what it was allowed by, for anyone
    // reading the desk's history through the API.
    ...(r.model ? { model: r.model } : {}),
    ...(r.profile ? { profile: r.profile } : {}),
    ...(r.switchMs !== undefined ? { switchMs: r.switchMs } : {}),
    ...(r.provenance ? { provenance: r.provenance } : {}),
    // v12.64: what became of the replies it held, and its share of the work, which the DONE row reads (t.workShare) and
    // the list never carried; TRANSCRIPTS reads both beside the time, tokens and outcome.
    ...(r.outbox ? { outbox: r.outbox } : {}),
    ...(r.workShare !== undefined && r.workShare !== null ? { workShare: r.workShare } : {}),
  }));
  return json({ ok: true, tasks: rows });
}

export function propTaskEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);   // v12.75 (review g3 R16)
  const id = Number(url.searchParams.get("id"));
  if (!Number.isFinite(id) || id < 0) return json({ error: "bad task id" }, 400);
  // Read the ONE file by id, not the 500-deep listing window (v11.34, wave
  // two #24): a record older than the window is still on disk and must not
  // read as though it were never written.
  const rec = readTaskRecord(project, id);
  if (!rec) return json({ error: "no such task record" }, 404);
  return json({ ok: true, task: rec });
}

/** GET /api/butler/thinking?project=&id= : the reasoning behind ONE task.
 *  Read-only (on the audited GET list); the project name comes from the
 *  registry and the id from the task record, never a path off the wire. */
export function propThinkingEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);   // v12.75 (review g3 R16)
  const id = Number(url.searchParams.get("id"));
  if (!Number.isFinite(id) || id < 0) return json({ error: "bad task id" }, 400);
  const rec = readTaskRecord(project, id);
  if (!rec) return json({ error: "no such task record" }, 404);
  const from = (rec.started || 0) - THINK_SLICE_SLACK_MS;
  const to = (rec.finished || Date.now()) + THINK_SLICE_SLACK_MS;
  const base = joinPath(loopDirFor(project), THINK_LOG_FILE);
  // The rotated generation first (older), then the live file.
  let text = "";
  let present = false;
  for (const p of [base + ".1", base]) {
    if (!isFile(p)) continue;
    present = true;
    try { text += Deno.readTextFileSync(p) + "\n"; } catch { /* unreadable: reported as absent below */ }
  }
  const s = sliceThinkingLog(text, from, to);
  // "rotated away": the log exists and everything it holds is NEWER than
  // this task. Said so the desk does not show an empty card as "it never
  // thought".
  const rotated = present && s.steps.length === 0 && !s.before && s.after;
  return json({ ok: true, steps: s.steps, truncated: s.truncated, present, rotated });
}

/* ---- the morning report (v12.64) ------------------------------------------
 *
 * The operator's "3": one message on the phone at a time they pick. PROMPIT counts (its own task records, OUTBOX, the
 * queues, the halt files) and raises ONE alert of kind "report" whose figures ride as whole numbers (AlertExtra.report),
 * never as words, so nothing a model wrote can reach the phone through it and the courier can say it with detail off.
 * The courier words it, folds its own daily summary into it, and stops sending that summary on its own while reports
 * keep coming (courier.ts). Once a day: the day is marked BEFORE the alert is raised, a day stamped later than today
 * (the clock moved back) counts as today (keepsDay, v12.39), and a report PROMPIT was down for goes once when it is back.
 */
export const REPORT_CHECK_MS = 60_000;
export let reportTimer: ReturnType<typeof setInterval> | null = null;

/** How a finished task counts in the report: done (an accepted TASK_COMPLETE), stopped early (a budget ran out, or the
 *  operator stopped it), or failed (everything else: an error, no progress, a containment, a refusal before it ran). */
export function reportOutcome(stop: string): "done" | "stopped" | "failed" {
  if (stop === "done_verified" || stop === "done_unverified" || stop === "done") return "done";
  if (stop === "budget_time" || stop === "budget_tokens" || stop === "budget_cycles" || stop === "halted") return "stopped";
  return "failed";
}

/** The report's figures: tasks that finished after `since` and by `now`, and what waits now. */
export function reportCounts(since: number, now: number): ReportCounts {
  const c: ReportCounts = { hours: Math.max(0, Math.round((now - since) / 3_600_000)), done: 0, stopped: 0, failed: 0, replies: 0, queued: 0, halted: 0 };
  for (const r of propRoster()) {
    c.queued += r.st.queue.length;
    if (propHalted(r.project)) c.halted++;
    for (const t of listTaskSummaries(r.project, 500)) {
      if (typeof t.finished === "number" && t.finished > since && t.finished <= now) c[reportOutcome(String(t.stop))]++;
    }
    // Waiting for the operator's tap: a pending request that does not go by itself, and a reply a task that ended held.
    const root = state().projects[r.project];
    if (root) {
      try { c.replies += outboxList(root, connectorGrantsFor(state().connectors, chatKey(r.project))).pending.filter((p) => !p.auto).length; }
      catch { /* an unreadable outbox is not counted */ }
    }
    const running = propRunOf(r.project)?.taskId ?? null;
    try { c.replies += heldItems(r.project).filter((h) => h.task !== running).length; } catch { /* none */ }
  }
  return c;
}

/** The report's detail, PROMPIT's own words around its own numbers (shown on the phone only with detail on). */
export function reportDetail(c: ReportCounts): string {
  return `${c.done} done, ${c.stopped} stopped early, ${c.failed} failed in ${c.hours} h; waiting: ${c.replies} in OUTBOX, ${c.queued} queued, ${c.halted} Prop(s) held`;
}

/** Minutes past local midnight of a "HH:MM". */
function reportMinutes(at: string): number { const [h, m] = at.split(":").map(Number); return h * 60 + m; }

/** Whether today's report is due at `now`: a time is set, today's has not gone (nor been passed over), and it is time. */
export function reportDue(rep: ReportState | null | undefined, now: number): boolean {
  if (!rep || !isReportTime(rep.at)) return false;
  if (rep.day && keepsDay(rep.day, propToday(now))) return false;
  const d = new Date(now);
  return d.getHours() * 60 + d.getMinutes() >= reportMinutes(rep.at);
}

/** When the next report goes, or null when none is set. */
export function reportNext(rep: ReportState | null | undefined, now: number): number | null {
  if (!rep || !isReportTime(rep.at)) return null;
  const d = new Date(now);
  d.setHours(Math.floor(reportMinutes(rep.at) / 60), reportMinutes(rep.at) % 60, 0, 0);
  if (rep.day && keepsDay(rep.day, propToday(now))) d.setDate(d.getDate() + 1);
  return Math.max(now, d.getTime());
}

/** One minute's look: raises today's report if it is due. True when it did. */
export function reportTick(now = Date.now()): boolean {
  try {
    const rep = state().report;
    if (!rep || !reportDue(rep, now)) return false;
    const since = rep.last > 0 && rep.last < now ? rep.last : now - 24 * 3_600_000;
    const counts = reportCounts(since, now);
    // Marked BEFORE it is raised: a report that could not be marked would go every minute.
    mutateState((st) => { st.report = { at: rep.at, day: propToday(now), last: now }; });
    appendAlert("report", "", reportDetail(counts), "info", { report: counts });
    return true;
  } catch (e) { console.error(`[prompit] report: ${e}`); return false; }
}

/** GET /api/report: the time it goes at ("" for off), when it last went and when it goes next. */
export function reportGetEndpoint(): Response {
  const rep = state().report ?? null;
  return json({ ok: true, at: rep?.at ?? "", last: rep?.last || null, next: reportNext(rep, Date.now()) });
}

/** POST /api/report { at: "HH:MM" | "" }. A time set after today's has passed (or on a day one already went) starts
 *  tomorrow, so setting it never sends one at once. */
export async function reportSetEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const at = body.at === "" ? "" : isReportTime(body.at) ? body.at : null;
  if (at === null) return json({ error: "the time must be HH:MM (24-hour), or empty for off" }, 400);
  const now = Date.now(), today = propToday(now);
  const st = mutateState((s) => {
    const old = s.report ?? null;
    // Whether one really WENT today is `last`'s day: `day` is also set when a time is chosen after it has passed, and
    // reading that as "sent" moved a later time chosen the same day to tomorrow with nothing sent today.
    const sentToday = !!old?.last && old.last > 0 && keepsDay(propToday(old.last), today);
    const passed = !!at && new Date(now).getHours() * 60 + new Date(now).getMinutes() >= reportMinutes(at);
    s.report = { at, day: sentToday || passed ? today : "", last: old?.last ?? 0 };
  });
  return json({ ok: true, at, last: st.report?.last || null, next: reportNext(st.report, now) });
}

/* ---- the check before leaving (v12.64) -------------------------------------
 *
 * The operator's "2": one press runs what already exists and lists what is missing before they walk away. Nothing here
 * is a new kind of check; each leg calls what a task or DEPLOY already calls: the install's signature and the services
 * (deployStatus), the record probes and both chain verifiers, the sandbox's self-test and the render self-test in every
 * Prop's folder (the very calls a task makes before it runs), a test alert followed to Gotify through the courier's
 * own report, and each engine profile the Props use loaded through the switch a task makes (propSwitchEngine), then
 * the engine put back as it was. It starts only while nothing runs, and holds every start while it works (readyHeld,
 * prompit_runs.ts), each step for no longer than that step may take. STOP ALL ends it.
 */
export type ReadyState = "wait" | "run" | "ok" | "warn" | "fail" | "skip";
export interface ReadyLeg { id: string; name: string; state: ReadyState; lines: string[] }
export interface ReadyJob { started: number; finished: number | null; legs: ReadyLeg[]; verdict: "" | "ready" | "attention" | "stopped" }

export let readyJob: ReadyJob | null = null;
let readyController: AbortController | null = null;
/** How long the test alert is followed: three of the courier's 15-second polls, and some. */
export const READY_ALERT_WAIT_MS = 50_000;

/** What keeps the check from starting now, or null. */
export function readyBusy(): string | null {
  if (readyController) return "another check";
  return propLoadBusy() ?? (projectRuns.size ? "a rollback restore" : null);
}

/** STOP ALL's hook: the check ends at its next step. */
export function readyStop(): boolean {
  if (!readyController) return false;
  readyController.abort();
  return true;
}

export function readyStatusEndpoint(): Response {
  // `held`: whether runs are held right now, so a hold left behind would show (it never should: finally drops it).
  return json({ ok: true, job: readyJob, running: !!readyController, held: readyHeld() });
}

export function readyStopEndpoint(): Response {
  return json({ ok: true, stopped: readyStop() });
}

/** POST /api/ready: starts the check, or says why not. The hold is taken before the first await. */
export function readyStartEndpoint(): Response {
  const busy = readyBusy();
  if (busy) return json({ error: `the check cannot start while ${busy} is going. Try again when it ends.` }, 409);
  const controller = new AbortController();
  readyController = controller;
  readyHoldTake(120_000);
  const legs: ReadyLeg[] = [
    ["install", "PROMPIT's own files"], ["records", "The records"], ["sandbox", "The sandbox, in each Prop's folder"],
    ["renders", "Renders, in each Prop's folder"], ["phone", "Alerts reach your phone"], ["restart", "After a restart"],
    ["engine", "Each Prop's engine"],
  ].map(([id, name]) => ({ id, name, state: "wait" as ReadyState, lines: [] }));
  readyJob = { started: Date.now(), finished: null, legs, verdict: "" };
  runReadyCheck(readyJob, controller.signal)
    .catch((e) => { console.error(`[prompit] the check before leaving: ${e}`); })
    .finally(() => {
      if (readyJob) {
        readyJob.finished = Date.now();
        readyJob.verdict = controller.signal.aborted ? "stopped" : readyJob.legs.some((l) => l.state === "fail") ? "attention" : "ready";
      }
      readyController = null;
      readyHoldDrop();
      broadcast({ event: "READY_CHECK", payload: readyJob });
      // What waited for the check runs now.
      propBroadcast();
      propWake();
    });
  return json({ ok: true, job: readyJob });
}

/** The legs, in order. Each sets its own state and lines; a throw in one is that leg's failure, not the check's. */
export async function runReadyCheck(job: ReadyJob, signal: AbortSignal): Promise<void> {
  const leg = (id: string) => job.legs.find((l) => l.id === id)!;
  const said = () => broadcast({ event: "READY_CHECK", payload: job });
  const step = async (id: string, holdMs: number, fn: (l: ReadyLeg) => Promise<void> | void) => {
    const l = leg(id);
    if (signal.aborted) { l.state = "skip"; l.lines.push("not run: the check was stopped"); return; }
    readyHoldTake(holdMs);
    l.state = "run"; said();
    try { await fn(l); } catch (e) { l.state = "fail"; l.lines.push(redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300)); }
    if (l.state === "run") l.state = "ok";
    said();
  };
  const worst = (l: ReadyLeg, s: ReadyState) => { const rank = ["run", "ok", "skip", "warn", "fail"]; if (rank.indexOf(s) > rank.indexOf(l.state)) l.state = s; };
  const roster = propRoster();
  const props = roster.map((r) => ({ project: r.project, name: r.st.name, root: state().projects[r.project] ?? null, st: r.st }));
  /** A field of deployStatus's answer as an object, or an empty one. */
  const o = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? v as Record<string, unknown> : {});
  let dep: Record<string, unknown> = {};
  await step("install", 90_000, async (l) => {
    dep = await deployStatus();
    const s = o(dep.signed).status;
    if (s === "ok") l.lines.push("signed and unchanged");
    else { worst(l, "fail"); l.lines.push(`not as signed (${String(s ?? "unknown")}): run PROMPIT with --doctor to see which file`); }
  });
  await step("records", 60_000, (l) => {
    const alerts = verifyAlertChain();
    if (alerts.ok) l.lines.push("the alert record checks out");
    else { worst(l, "fail"); l.lines.push(`the alert record does not check out: ${alerts.broken?.why ?? "broken"}`); }
    for (const p of props) {
      const w = recordSelfTest(p.project);
      const chain = verifyAuditChain(p.project);
      if (!w.ok) { worst(l, "fail"); l.lines.push(`${p.name}: its record cannot be written (${w.error ?? "unknown"}), so its tasks are refused`); }
      else if (!chain.ok) { worst(l, "fail"); l.lines.push(`${p.name}: its audit log does not check out (${chain.broken?.why ?? "broken"})`); }
      else l.lines.push(`${p.name}: writable, and its audit log checks out`);
    }
  });
  if (!props.length) {
    for (const id of ["sandbox", "renders", "engine"]) { const l = leg(id); l.state = "skip"; l.lines.push("no Prop yet"); }
  } else {
    await step("sandbox", 60_000, async (l) => {
      for (const p of props) {
        if (!p.root) { worst(l, "fail"); l.lines.push(`${p.name}: its folder is not registered`); continue; }
        readyHoldTake(150_000);
        const r = await sandboxSelfTest(p.root, signal);
        if (!r.ok) { worst(l, "fail"); l.lines.push(`${p.name}: ${r.error ?? "the walls could not be proven"}; its tasks are refused until this passes`); continue; }
        const c = r.ceilings;
        if (c && (!c.on || !c.low)) { worst(l, "warn"); l.lines.push(`${p.name}: proven, with a wall missing: ${[c.on ? null : c.note, c.low ? null : c.lowNote].filter(Boolean).join("; ")}`); }
        else l.lines.push(`${p.name}: every wall proven`);
      }
    });
    await step("renders", 60_000, async (l) => {
      for (const p of props) {
        if (!p.root) continue;
        readyHoldTake(150_000);
        const r = await renderSelfTest(p.project, p.root, signal);
        if (r.ok) l.lines.push(`${p.name}: a page renders`);
        else { worst(l, "warn"); l.lines.push(`${p.name}: renders are off (${r.error ?? "unknown"}); its tasks still run, without looking at pages`); }
      }
    });
  }
  await step("phone", READY_ALERT_WAIT_MS + 20_000, async (l) => {
    const g = o(dep.gotify), c = o(dep.courier);
    if (!g.listening) { worst(l, "fail"); l.lines.push("Gotify is not running on this PC, so no alert can reach your phone. Start it under DEPLOY."); }
    if (!c.alive) { worst(l, "fail"); l.lines.push("the courier is not running, so no alert leaves this PC. Start it under DEPLOY."); }
    if (l.state === "fail") return;
    const sent = appendAlert("ready-test", "", "a test from the check before leaving", "info");
    if (!sent) { worst(l, "fail"); l.lines.push("the test alert could not be written"); return; }
    // A courier older than this PROMPIT forwards it under its fallback words and reports no Gotify delivery to follow.
    if (c.running_current === false) {
      worst(l, "warn");
      l.lines.push(`the test alert (#${sent.seq}) was sent, but the courier that runs is older than this PROMPIT, so its delivery cannot be followed: press update code under DEPLOY, then check again.`);
      return;
    }
    const t0 = Date.now();
    const courierDir = deployDirs().courier;
    while (Date.now() - t0 < READY_ALERT_WAIT_MS && !signal.aborted) {
      await new Promise((r) => setTimeout(r, 1_000));
      const gs = (courierDir ? readCourierStatus(courierDir)?.gotify : null) as Record<string, unknown> | null | undefined;
      if (gs && typeof gs.last_ok_seq === "number" && gs.last_ok_seq >= sent.seq) {
        l.lines.push(`the test alert (#${sent.seq}) was delivered to Gotify in ${Math.round((Date.now() - t0) / 1000)} s. Your phone should show "Test alert" now; if it does not, open the Gotify app and check it is signed in to this PC's Gotify.`);
        return;
      }
      if (gs && typeof gs.last_fail_at === "string" && Date.parse(gs.last_fail_at) > t0) {
        worst(l, "fail");
        l.lines.push(`Gotify did not take the test alert (#${sent.seq}); the courier will keep trying. Check Gotify under DEPLOY, and the courier's Gotify token.`);
        return;
      }
    }
    worst(l, "fail");
    l.lines.push(`the test alert (#${sent.seq}) was not delivered within ${READY_ALERT_WAIT_MS / 1000} s. Check the courier and Gotify under DEPLOY.`);
  });
  await step("restart", 30_000, (l) => {
    const a = o(dep.autostart), w = o(dep.watchdog);
    const missing = [a.gotify ? null : "Gotify", a.courier ? null : "the courier"].filter(Boolean);
    if (missing.length) { worst(l, "warn"); l.lines.push(`${missing.join(" and ")} will not start by itself after a restart: set it up under DEPLOY.`); }
    else l.lines.push("Gotify and the courier start by themselves after a restart");
    if (w.registered) l.lines.push("the watchdog is registered");
    else { worst(l, "warn"); l.lines.push("the watchdog is not registered (DEPLOY): a hung PROMPIT is not stopped by anything"); }
    l.lines.push(props.length
      ? "PROMPIT itself starts when you open it. While a Prop exists, the courier tells your phone if PROMPIT goes silent for an hour."
      : "PROMPIT itself starts when you open it. With no Prop it sends no heartbeat, so the courier cannot tell if it stops.");
  });
  if (props.length) await step("engine", 60_000, async (l) => { await readyEngineLeg(l, props.map((p) => p.st), signal, worst); });
}

/** Each engine profile the Props use, loaded through a task's own switch; a Prop with none, checked as a task would
 *  wake it. The engine is put back as it was (the same settings running, or stopped) unless the check was stopped. */
async function readyEngineLeg(l: ReadyLeg, sts: PropState[], signal: AbortSignal, worst: (l: ReadyLeg, s: ReadyState) => void): Promise<void> {
  const names = new Set<string>();
  let asLoaded = false;
  for (const st of sts) {
    for (const n of [st.profile, ...st.queue.map((t) => t.profile || st.profile), ...st.schedules.filter((s) => s.on).map((s) => s.profile || st.profile)]) {
      if (n) names.add(n); else asLoaded = true;
    }
  }
  const ours = !!llama.child;
  const foreign = !ours && await engineAnswering();
  if (asLoaded) {
    if (ours || foreign) l.lines.push(`"as loaded" tasks run on the engine that is up${ours && llama.opts?.model ? ` (${llama.opts.model})` : ""}`);
    else if (llama.opts?.model && isFile(joinPath(modelsDir(), llama.opts.model))) l.lines.push(`"as loaded" tasks start ${llama.opts.model} when they need it`);
    else { worst(l, "fail"); l.lines.push(`"as loaded" tasks have no engine: none is running and none was started from ENGINE, so they would be refused`); }
  }
  if (!names.size) return;
  const profiles = [...names].map((n) => ({ n, p: profileByName(n) }));
  for (const { n, p } of profiles) if (!p) { worst(l, "fail"); l.lines.push(`profile ${n} no longer exists: the tasks that name it are refused`); }
  // v12.72: an image profile is not loaded to try it (sd-cli runs once per image, a minute and more); its program and its
  // three files are looked for where makeImage would take them.
  for (const x of profiles) {
    const p = x.p;
    if (!p || p.kind !== "image") continue;
    const bad = (["gen", "encoder", "vae"] as const).map((k) => imageModelPath(p.image[k])).find((r) => "error" in r);
    if (!sdBinary()) { worst(l, "fail"); l.lines.push(`${p.name}: sd-cli (stable-diffusion.cpp) was not found, so its tasks would be refused. ${sdSearchNote()}`); }
    else if (bad && "error" in bad) { worst(l, "fail"); l.lines.push(`${p.name}: ${bad.error}`); }
    else l.lines.push(`${p.name}: sd-cli and the three image files are in place (not run: an image takes a minute or more)`);
  }
  // v12.85 (review, 31 October 2026): nor a video profile, which has no engine to load (it was tried as one, and the check
  // failed on it); its program and its files are looked for where makeVideo would take them.
  for (const x of profiles) {
    const p = x.p;
    if (!p || p.kind !== "video") continue;
    const bad = Object.values(videoFiles(p.video)).map((f) => imageModelPath(f!)).find((r) => "error" in r);
    if (!sdBinary()) { worst(l, "fail"); l.lines.push(`${p.name}: sd-cli (stable-diffusion.cpp) was not found, so its tasks would be refused. ${sdSearchNote()}`); }
    else if (bad && "error" in bad) { worst(l, "fail"); l.lines.push(`${p.name}: ${bad.error}`); }
    else l.lines.push(`${p.name}: sd-cli and the video model's files are in place (not run: a video takes many minutes, and whether this sd-cli has ${VIDEO_FAMILIES[p.video.family].label}'s video mode is asked when one is made)`);
  }
  const usable = profiles.map((x) => x.p).filter((p): p is LlamaProfile => !!p && p.kind !== "image" && p.kind !== "video");
  if (!usable.length) return;
  if (foreign) { worst(l, "warn"); l.lines.push("an engine PROMPIT did not start holds the port, so the profiles were not loaded to try them"); return; }
  const before = ours ? llama.opts : null;
  // Next version: and who put it on its kind, given back with it, so the check does not change what a swap back may do.
  const beforeBy = ours ? engineLastStartBy() : null;
  // The profile the engine is on now first (nothing to load), so as few loads as possible are made.
  usable.sort((a, b) => Number(!!(before && engineMatches(before, b.engine))) - Number(!!(before && engineMatches(before, a.engine))));
  for (const p of usable) {
    if (signal.aborted) { l.lines.push("stopped before the rest were loaded"); return; }
    readyHoldTake(LLAMA_LOAD_TIMEOUT_MS + 120_000);
    const t0 = Date.now();
    try {
      const said = await propSwitchEngine(p, signal);
      l.lines.push(said.startsWith("engine already") ? `${p.name}: loaded already` : `${p.name}: loaded in ${Math.round((Date.now() - t0) / 1000)} s`);
    } catch (e) { worst(l, "fail"); l.lines.push(`${p.name}: ${redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 240)}`); }
  }
  if (signal.aborted) { l.lines.push("the engine was left as the stop found it"); return; }
  readyHoldTake(LLAMA_LOAD_TIMEOUT_MS + 120_000);
  if (before && !(llama.child && llama.opts && engineMatches(llama.opts, before))) {
    if (llama.child) await stopLlama("restart");
    const r = await startLlama(before, { by: beforeBy ?? "operator" }).catch((e) => ({ ok: false, error: String(e) }));
    const why = r.ok ? await propEngineReady(signal) : `could not start it: ${redactSecrets(String(r.error ?? "unknown"))}`;
    if (why) { worst(l, "warn"); l.lines.push(`the engine could not be put back on ${before.model}: ${why}`); }
    else l.lines.push(`the engine is back on ${before.model}, as it was`);
  } else if (!before && llama.child) {
    await stopLlama("idle");
    l.lines.push("the engine is stopped again, as it was");
  }
}
