// prompit_propstate.ts
// A Prop's stored state: the types, the closed sets and caps, the schedule and watcher sanitisers, and the field-by-field loader. What a Prop IS on disk; nothing here runs one.
//
// Moved out of prompit_server.ts byte-for-byte (v11.59). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { AVATARS, AVATAR_INKS, loopDirFor, state, chatKey, CONNECTOR_NAME_RE, DISCORD_ID_RE, TELEGRAM_ID_RE, SLACK_ID_RE, EMAIL_ADDRESS_RE } from "./prompit_state.ts";
import { joinPath, waitHolds, isFile } from "./prompit_core.ts";
import { loopAudit } from "./prompit_record.ts";

// --- Prop -----------------------------------------------------------------
/**
 * A Prop is a PROJECT with a queue. It owns that project's folder, works
 * through its queue one task at a time, and sleeps when the queue is empty.
 * Each task is an ordinary LOOP run: the goal is the task text, and everything
 * downstream — the OS sandbox, handoffs, HANDOFF.md, crash recovery, the file
 * ledger, `## PROMPIT-DONE` — is the machinery loop mode already has.
 *
 * LOCAL ENGINE ONLY, by construction. There is no provider field to set, so a
 * Prop cannot be pointed anywhere but at llama.cpp, and `--allow-net` in the
 * launcher is loopback-only — which makes "nothing leaves this machine" a
 * property of the runtime rather than a promise. An unattended process that
 * could reach a third party while nobody is watching is a different thing
 * entirely from a chat turn somebody chose to send.
 *
 * EXACTLY ONE runs at a time, across every Prop: one engine, one model, one
 * GPU. More Props means more covered, never more done at once.
 */
export interface PropTask {
  id: number;
  goal: string;
  /** Where the task came from. The watcher adds its own in phase 4 without
   *  changing anything downstream. */
  src: "typed" | "sched" | "watch" | "support" | "discord" | "telegram" | "email" | "image" | "video" | "slack" | "issues";
  at: number;
  /** v12.74: a picture asked for with /image in a Discord hall or in Telegram (src "image"): where it goes back. `to` is
   *  the hall's name, or "telegram"; `id` is the command's message ID as PROMPIT took it from the courier. v12.85: a
   *  video asked for with /video (src "video") likewise. */
  reply?: TaskReply;
  /** The schedule that produced it, so its outcome can count against that
   *  schedule and nothing else. */
  sched?: number;
  /** The engine profile it asked for (v11.19). Absent = whatever engine is
   *  loaded, today's behaviour. Resolved by NAME when the task RUNS, so a
   *  profile edited between queueing and running is honoured as edited. */
  profile?: string;
}

/** v12.74: where an /image task's picture goes back (PropTask.reply). v12.85: or a /video task's video. A command from Slack
 *  is told "slack" too, but Slack takes text only, so no task is ever queued with it (sanitizeTaskReply keeps none). */
export interface TaskReply { via: "discord" | "telegram" | "slack"; to: string; id: string }

/** A stored reply target, rebuilt field by field, or null when it is not one. PURE. */
export function sanitizeTaskReply(raw: unknown): TaskReply | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const to = typeof o.to === "string" ? o.to : "", id = typeof o.id === "string" ? o.id : "";
  if (o.via === "discord" && CONNECTOR_NAME_RE.test(to) && DISCORD_ID_RE.test(id)) return { via: "discord", to, id };
  if (o.via === "telegram" && to === "telegram" && /^\d{1,20}$/.test(id)) return { via: "telegram", to, id };
  return null;
}

/** What a Prop wears when nobody has chosen. */
export const AVATAR_DEFAULT = "bob";

export const avatarById = (id: unknown) =>
  AVATARS.find((a) => a.id === String(id ?? "")) ??
  AVATARS.find((a) => a.id === AVATAR_DEFAULT)!;

/** An ink the operator picked, or the one that face ships with. */
export function sanitizeInk(raw: unknown, av: { ink: string }): string {
  const s = String(raw ?? "");
  return (AVATAR_INKS as readonly string[]).includes(s) ? s : av.ink;
}

export interface PropState {
  /** The operator's own name for it. Cosmetic: it changes what the thing is
   *  called and nothing about what it does. */
  name: string;
  /** Which of AVATARS it wears, and in which ink. Optional on the type, like
   *  `watch` below it, so a state built in code need not carry them — but
   *  loadProp always populates them and propStatus normalises whatever it
   *  is given, so nothing downstream can receive a face it cannot draw. A
   *  Prop made before this existed comes back as Bob. */
  avatar?: string;
  ink?: string;
  seq: number;
  queue: PropTask[];
  schedules: PropSchedule[];
  /** Millions of tokens a day. A Prop can wake itself, so unlike a loop run
   *  it can spend a whole day's allowance without anyone deciding to. */
  ceilingM: number;
  /** Spent against that ceiling, and the LOCAL date it was spent on. Keyed by
   *  date rather than reset by a timer: a machine asleep over midnight must
   *  wake to a fresh allowance, and a timer that never fired would carry
   *  yesterday's spend forward. */
  spentToday: number;
  spentDay: string;
  watch?: PropWatch;
  /** The engine profile a task, schedule or watcher of this Prop runs
   *  under when it names none (v11.19). The answer to "I forgot to pick
   *  one": set once per Prop. */
  profile?: string;
  /** The PROJECT NAME of this Prop's partner (v11.36): a second Prop on
   *  the same folder, wired as a mailbox by pairProps. Present on both
   *  sides. A paired Prop may not watch the whole project. */
  partner?: string;
  /** Where THIS Prop's memory lives when it is paired (v11.36):
   *  `collab/HANDOFF-<slug>.md`. Two Props on one folder rewrote the one
   *  HANDOFF.md at every cycle end and each then opened with the other's NEXT
   *  list as its own memory. Absent = HANDOFF.md, as ever. */
  handoff?: string;
  /** How many cycles one of this Prop's moves may run before PROMPIT ends
   *  it (v11.38, paired Props only). The exchange no longer waits on
   *  either model's judgement of "done". */
  turnCycles?: number;
  /** SHA-256 of this paired Prop's inbox as its last turn READ it (v11.39).
   *  The partner writes that one file more than once per turn (a write,
   *  then a patch), and each write queued a turn: one message, two turns,
   *  the whole exchange doubled. A wake whose inbox hashes to this is not a
   *  new message. */
  inboxSeen?: string;
  /** QUICK ANSWERS (v12.70): a Discord or Telegram task of this Prop is first given one model call with no tools, which
   *  answers at once or hands it to the task (prompit_run.ts, propQuickAnswer). Off until the operator ticks it; only
   *  `true` is kept. */
  quick?: true;
  /** SELF-SCHEDULING (Prop: Set a reminder when asked): this Prop's channel tasks may set a reminder for the person who
   *  asked (prompit_reminders.ts). Off until the operator ticks it; only `true` is kept. */
  selfsched?: true;
  /** The reminders this Prop's tasks set, rebuilt field by field on load (sanitizeReminder), at most REMINDER_PROP_MAX.
   *  Optional on the type so a state built in code need not carry it; loadProp always fills it. */
  reminders?: PropReminder[];
}

/** One reminder a Prop's task set for the person who asked (prompit_reminders.ts). The Prop wrote only `text` and the time;
 *  who it goes to and where (`via`, `place`, `person`) are PROMPIT's own record of the message it was asked in. */
export interface PropReminder {
  id: number;
  /** The words, as the Prop wrote them; PROMPIT's fixed head goes in front when it is sent. */
  text: string;
  /** When it is next due, epoch ms. */
  due: number;
  /** "HH:MM", local, for one that repeats every day; absent for a one-time reminder. */
  daily?: string;
  via: ReminderVia;
  /** Discord: the destination's nickname; Telegram: "telegram"; Slack: "slack"; Email: the operator's address. */
  place: string;
  /** The asker: their Discord, Telegram or Slack ID, or their (the operator's own) email address. */
  person: string;
  person_name: string;
  /** The asking message's ID, as PROMPIT filed it in the project's inbox. */
  ask: string;
  on: boolean;
  /** Who let it go: the operator in OUTBOX, or the connector's reply rule when it was set. */
  by: "operator" | "rule";
  /** When it was asked for, epoch ms. */
  asked: number;
  /** The due time a send waits for the operator at (set by rule, approval on when it came due); absent otherwise. */
  waiting?: number;
}
export type ReminderVia = "discord" | "telegram" | "slack" | "email";

/** The most reminders one Prop keeps, and one person may have with one Prop. Their own counts, apart from the schedules. */
export const REMINDER_PROP_MAX = 20;
export const REMINDER_PERSON_MAX = 5;
/** A reminder's words: at most this many characters (a message's own limit, OUTBOX_TEXT_MAX). */
export const REMINDER_TEXT_MAX = 1_900;

/** "HH:MM" in range (one or two hour digits), normalised, or null: never a silent 08:00 (propTimeOf's fallback). */
export function strictTimeOf(raw: unknown): string | null {
  const m = /^([0-9]{1,2}):([0-9]{2})$/.exec(typeof raw === "string" ? raw : "");
  if (!m) return null;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (!(hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59)) return null;
  return String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
}

/** A stored reminder, rebuilt field by field, or null when any field is not one (a hand-edited file injects nothing). PURE. */
export function sanitizeReminder(raw: unknown): PropReminder | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const text = typeof o.text === "string" ? o.text : "";
  // deno-lint-ignore no-control-regex
  if (!text.trim() || text.length > REMINDER_TEXT_MAX || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return null;
  const id = Number(o.id), due = Number(o.due), asked = Number(o.asked);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(due) || due <= 0 || !Number.isSafeInteger(asked) || asked < 0) return null;
  const via = o.via === "discord" || o.via === "telegram" || o.via === "slack" || o.via === "email" ? o.via : null;
  if (!via) return null;
  const place = typeof o.place === "string" ? o.place : "", person = typeof o.person === "string" ? o.person : "";
  const placeOk = via === "discord" ? CONNECTOR_NAME_RE.test(place) : via === "telegram" ? place === "telegram" : via === "slack" ? place === "slack" : EMAIL_ADDRESS_RE.test(place);
  const personOk = via === "discord" ? DISCORD_ID_RE.test(person) : via === "telegram" ? TELEGRAM_ID_RE.test(person) : via === "slack" ? SLACK_ID_RE.test(person) : EMAIL_ADDRESS_RE.test(person) && person === place;
  if (!placeOk || !personOk) return null;
  const ask = typeof o.ask === "string" && /^[A-Za-z0-9]{1,24}$/.test(o.ask) ? o.ask : null;
  if (!ask) return null;
  const by = o.by === "operator" || o.by === "rule" ? o.by : null;
  if (!by) return null;
  const daily = o.daily === undefined ? undefined : strictTimeOf(o.daily);
  if (daily === null) return null;
  // deno-lint-ignore no-control-regex
  const person_name = (typeof o.person_name === "string" ? o.person_name : "").replace(/[\x00-\x1f\x7f]/g, "").slice(0, 64) || "?";
  const waiting = Number(o.waiting);
  return {
    id, text, due, ...(daily ? { daily } : {}), via, place, person, person_name, ask, on: o.on === true, by, asked,
    ...(Number.isSafeInteger(waiting) && waiting > 0 ? { waiting } : {}),
  };
}

export const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;

export const PROP_NAME_MAX = 40;

export const PROP_GOAL_MAX = 4000;

export const PROP_QUEUE_MAX = 200;

/** A Prop's state file. A stored name: every install already has `.prompit_loop/<project>/butler.json`, so the file
 *  kept that name when the code was renamed in v12.65. */
export function propFile(project: string): string {
  return joinPath(loopDirFor(project), "butler.json");
}

/** v12.69 (B24): a Prop's state as last SAVED, by project, while that save is still on its way to disk: the exact text
 *  being written. A save is asynchronous and loadProp read the disk, so a second change made in that window started
 *  from the state before the first and wrote over it. loadProp reads this first. */
export const propPending = new Map<string, string>();
/** A Prop is being removed (v12.69, B24): what is pending for it is no longer its state. removePropFile then waits for
 *  every save already queued and deletes the file after the last of them, so none lands after it. */
export function propMarkRemoved(project: string): void {
  propPending.delete(project);
}

/** The one registered name of a folder that reads its Discord messages (v12.44, the operator: "Only one then"). Paired
 *  Props are two names on one folder (one chatKey, each its own loop folder), and both took every message: the work twice,
 *  edits over each other's, two answers. The first name registered that has a Prop; with no Prop at all, the first name, so
 *  the messages still wait for one and are said. A removed Prop hands reading to its partner. */
export function discordReaderOf(key: string): string | null {
  const names = Object.keys(state().projects).filter((n) => chatKey(n) === key);
  return names.find((n) => propPending.has(n) || isFile(propFile(n))) ?? names[0] ?? null;
}

/** v12.75 (review g3 R16): the Props whose damaged queue entries have been said this launch. */
const queueSkipSaid = new Set<string>();

export function loadProp(project: string): PropState | null {
  try {
    // A save still on its way to disk is the state (v12.69, B24), read through the same field-by-field rebuild.
    const raw = propPending.get(project) ?? Deno.readTextFileSync(propFile(project));
    const j = JSON.parse(raw) as Record<string, unknown>;
    // Rebuilt field by field, like readStateFromDisk: a hand-edited or corrupt
    // file must not be able to inject arbitrary state.
    const queue: PropTask[] = [];
    // v12.75 (review g3 R16): an entry that is not an object (null, a number, a string) is skipped and counted, not a throw
    // that took the whole Prop out of the roster: `o.goal` on null threw into the catch below, and loadProp answered null.
    let notTasks = 0;
    for (const t of Array.isArray(j.queue) ? j.queue : []) {
      if (!t || typeof t !== "object" || Array.isArray(t)) { notTasks++; continue; }
      const o = t as Record<string, unknown>;
      const goal = String(o.goal ?? "").slice(0, PROP_GOAL_MAX);
      if (!goal.trim()) continue;
      // src and sched are REBUILT, not hardcoded. Written as "typed" here, a
      // scheduled task lost both the moment the queue was read back: its badge
      // said TYPED, and — far worse — propNoteOutcome had no schedule to
      // count the outcome against, so the failure backoff could never fire.
      // The §4.2d class exactly: a field added to a type but not to the
      // field-by-field loader is discarded in silence.
      const sched = Number(o.sched);
      queue.push({
        id: Number(o.id) || 0,
        goal,
        // v12.30: "support" rebuilt as itself. Read back as "typed", a support turn would run as an
        // ordinary loop task, with tools, on a goal nobody typed.
        // v12.34: "discord" too: read back as "typed", its messages would never be settled.
        // v12.50: "telegram" and "email" likewise.
        // v12.74: "image" with its reply target, or not at all: read back as "typed", an /image task would draw its
        // picture and never send it back; without its target it has nowhere to go, so it is dropped instead.
        // v12.85: "video" exactly so. And "slack", as "telegram". And "issues" (the issue desk's sorting turn), as "support".
        src: o.src === "sched" ? "sched" : o.src === "watch" ? "watch" : o.src === "support" ? "support" : o.src === "discord" ? "discord" : o.src === "telegram" ? "telegram" : o.src === "email" ? "email" : o.src === "image" ? "image" : o.src === "video" ? "video" : o.src === "slack" ? "slack" : o.src === "issues" ? "issues" : "typed",
        at: Number(o.at) || 0,
        ...(Number.isFinite(sched) && sched > 0 ? { sched } : {}),
        ...(typeof o.profile === "string" && PROFILE_NAME_RE.test(o.profile) ? { profile: o.profile } : {}),
        ...((o.src === "image" || o.src === "video") && sanitizeTaskReply(o.reply) ? { reply: sanitizeTaskReply(o.reply)! } : {}),
      });
      if ((o.src === "image" || o.src === "video") && !sanitizeTaskReply(o.reply)) queue.pop();
      if (queue.length >= PROP_QUEUE_MAX) break;
    }
    const schedules: PropSchedule[] = [];
    for (const raw of Array.isArray(j.schedules) ? j.schedules : []) {
      const sch = sanitizeSchedule(raw, schedules.length + 1);
      if (sch) schedules.push(sch);
      if (schedules.length >= PROP_SCHED_MAX) break;
    }
    const ceil = Math.round(Number(j.ceilingM));
    // REBUILT, not carried through: a field added to the type but not to this
    // loader is written to disk and discarded in silence on the next read
    // (§4.2d, and `src`/`sched` above for the same reason).
    const av = avatarById(j.avatar);
    // One flag for all three pairing fields (v11.50). `handoff` and
    // `turnCycles` only mean anything while there IS a partner, and a forgotten
    // base project left them on its surviving sibling: a solo Prop kept
    // writing its memory to collab/HANDOFF-<slug>.md instead of HANDOFF.md.
    // Decided once, here, because the partner rule already lives here and two
    // places deciding "is this still a pairing" would drift (§4.2 #17).
    // v12.75 (review g3 R16): a registered name of its own (`in` also answered for "constructor" and "toString").
    const paired = typeof j.partner === "string" && Object.hasOwn(state().projects, j.partner);
    // Said once for a Prop a launch (loadProp runs at every tick): the next save writes the queue without them.
    if (notTasks > 0 && !queueSkipSaid.has(project)) {
      queueSkipSaid.add(project);
      try { loopAudit(project, "butler-queue-skipped", `${notTasks} entr${notTasks === 1 ? "y" : "ies"} in the Prop's queue file ${notTasks === 1 ? "is" : "are"} not a task and ${notTasks === 1 ? "was" : "were"} skipped; the Prop carries on without ${notTasks === 1 ? "it" : "them"}`); } catch { /* the Prop still loads */ }
    }
    return {
      name: String(j.name ?? "Prop").slice(0, PROP_NAME_MAX) || "Prop",
      avatar: av.id,
      ink: sanitizeInk(j.ink, av),
      seq: Math.max(1, Number(j.seq) || 1),
      queue,
      schedules,
      ceilingM: Number.isFinite(ceil)
        ? Math.min(PROP_CEILING_MAX_M, Math.max(PROP_CEILING_MIN_M, ceil))
        : PROP_CEILING_DEFAULT_M,
      spentToday: Math.max(0, Number(j.spentToday) || 0),
      spentDay: String(j.spentDay ?? ""),
      watch: sanitizeWatch(j.watch),
      ...(typeof j.profile === "string" && PROFILE_NAME_RE.test(j.profile) ? { profile: j.profile } : {}),
      // Rebuilt like every field above (§4.2 #16): a partner that is no
      // longer a registered project is no partner, and its settings go with it.
      ...(paired ? { partner: j.partner as string } : {}),
      ...(paired && typeof j.handoff === "string" && PARTNER_HANDOFF_RE.test(j.handoff) ? { handoff: j.handoff } : {}),
      ...(paired && Number.isFinite(Number(j.turnCycles)) && Number(j.turnCycles) >= 1 ? { turnCycles: Math.min(PARTNER_TURN_CYCLES_MAX, Math.round(Number(j.turnCycles))) } : {}),
      ...(typeof j.inboxSeen === "string" && /^[0-9a-f]{64}$/.test(j.inboxSeen) ? { inboxSeen: j.inboxSeen } : {}),
      // v12.70: on only when it says so in so many words.
      ...(j.quick === true ? { quick: true as const } : {}),
      // Self-scheduling likewise; and the reminders, each rebuilt, a reminder's ID taken once.
      ...(j.selfsched === true ? { selfsched: true as const } : {}),
      reminders: loadReminders(j.reminders),
    };
  } catch {
    return null;
  }
}

/** The stored reminders, each through sanitizeReminder, an ID kept once, at most REMINDER_PROP_MAX. */
function loadReminders(raw: unknown): PropReminder[] {
  const out: PropReminder[] = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    const rem = sanitizeReminder(r);
    if (rem && !out.some((x) => x.id === rem.id)) out.push(rem);
    if (out.length >= REMINDER_PROP_MAX) break;
  }
  return out;
}

/* ---- schedules, the daily ceiling, and failure backoff -------------------
 *
 * Phase 3. Two brakes that loop mode never needed, because a loop run is
 * something the operator started: a Prop can wake itself, so it can also
 * spend the day by lunchtime, and it can fail the same way every morning
 * for ever.
 */
export interface PropSchedule {
  id: number;
  goal: string;
  /** "daily" at a wall-clock time, or "every" N hours from the last run. Prop: Ask for a scheduled task: or "once", at `next`,
   *  then removed (only a schedule a Prop asked for). */
  kind: "daily" | "every" | "once";
  /** "HH:MM" for daily. */
  at: string;
  /** hours, for "every". */
  hours: number;
  on: boolean;
  /** When it is next due, epoch ms. */
  next: number;
  /** Consecutive failures. Reset by a task that finishes cleanly. */
  fails: number;
  /** Engine profile every task it fires asks for (v11.19). */
  profile?: string;
  /** Prop: Ask for a scheduled task: a schedule a Prop asked for, and who asked (PROMPIT's words: the typed task, or the
   *  person and the connector), and when. */
  asked?: { by: string; at: number };
  /** And not yet approved by the operator: kept off, never due, until APPROVE (only with `asked`). */
  unapproved?: true;
  /** A one-time one due while the queue was full: said once (prompit_propdesk.ts, afterScheduleFired); it stays until queued. */
  held?: true;
}

export const PROP_SCHED_MAX = 12;

/** Prop: Ask for a scheduled task (Planning's R3): the `sched` of each Prop's task taken from its queue and not yet ended
 *  (prompit_run.ts sets it at the take and clears it when the task's run is over). */
export const schedInFlight = new Map<string, number>();
/** A new schedule's ID: one more than the highest among the stored schedules, the `sched` of every queued task and of the task
 *  in flight, so an ID is never given out again while a task still carries it (queueDueSchedule's "already", and the outcome a
 *  finished task counts against its schedule, go by it). Every place that makes a schedule uses this. */
export function nextScheduleId(project: string, st: PropState): number {
  let n = schedInFlight.get(project) ?? 0;
  for (const s of st.schedules) n = Math.max(n, s.id);
  for (const t of st.queue) if (typeof t.sched === "number") n = Math.max(n, t.sched);
  return n + 1;
}
/** Prop: Ask for a scheduled task: the most asks a Prop may have waiting for the operator's APPROVE. */
export const SCHEDULE_ASK_UNAPPROVED_MAX = 3;

export const PROP_CEILING_MIN_M = 1;

export const PROP_CEILING_MAX_M = 10_000;

/** A daily ceiling in words: millions as "M", from 1,000M on as "B" (10,000 is "10B"). */
export function ceilingWords(m: number): string {
  return m >= 1000 ? `${m / 1000}B` : `${m}M`;
}

export const PROP_CEILING_DEFAULT_M = 10;

/** The next time a schedule is due, computed from NOW.
 *
 *  A missed schedule fires ONCE. Computing the next slot from the missed one
 *  would mean a laptop shut for a week woke to seven backlogged runs of the
 *  same task, which is the opposite of what a daily job is for. */
export function propNextRun(sch: PropSchedule, from = Date.now()): number {
  // Prop: Ask for a scheduled task: a one-time schedule's time never moves.
  if (sch.kind === "once") return sch.next > 0 ? sch.next : from;
  if (sch.kind === "every") {
    const raw = Math.round(sch.hours);
    const h = Number.isFinite(raw) && raw > 0 ? Math.min(168, raw) : 6;
    return from + h * 3600_000;
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(sch.at || "");
  const hh = m ? Math.min(23, Math.max(0, parseInt(m[1], 10))) : 8;
  const mm = m ? Math.min(59, Math.max(0, parseInt(m[2], 10))) : 0;
  const d = new Date(from);
  d.setHours(hh, mm, 0, 0);
  if (d.getTime() <= from) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** v12.39: the furthest ahead propNextRun ever puts a schedule's next run: its own interval for "every" (clamped as
 *  propNextRun clamps it), a day plus an hour for "daily" (a clock change at a season's turn moves a local time by an hour).
 *  A stored next run further ahead than this was worked out by a clock that has since moved back. */
export function scheduleLongestMs(sch: PropSchedule): number {
  // A one-time schedule is set up to 366 days ahead, and its time is never worked out again.
  if (sch.kind === "once") return Infinity;
  if (sch.kind === "every") {
    const raw = Math.round(sch.hours);
    const h = Number.isFinite(raw) && raw > 0 ? Math.min(168, raw) : 6;
    return h * 3600_000;
  }
  return 25 * 3600_000;
}

/** v12.39: what the scheduler does with one schedule NOW: "fire" once its next run has come; "wait" before it (and for a
 *  schedule that is off); "recompute" when its next run lies further ahead than it ever waits (scheduleLongestMs), which only
 *  a clock that moved back since can cause: it is worked out again from now, not fired. */
export function scheduleDue(sch: PropSchedule, now: number): "fire" | "wait" | "recompute" {
  // Prop: Ask for a scheduled task: one the operator has not approved is never due, whatever it says of itself.
  if (!sch.on || sch.unapproved) return "wait";
  const w = waitHolds(sch.next, now, scheduleLongestMs(sch));
  return w === "over" ? "fire" : w === "clock-back" ? "recompute" : "wait";
}

/** "H:MM" or "HH:MM" in range, normalised to HH:MM, or 08:00. */
export function propTimeOf(raw: unknown): string {
  const m = /^([0-9]{1,2}):([0-9]{2})$/.exec(String(raw ?? ""));
  if (!m) return "08:00";
  const hh = Number(m[1]), mm = Number(m[2]);
  if (!(hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59)) return "08:00";
  return String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
}

export function sanitizeSchedule(raw: unknown, id: number): PropSchedule | null {
  const o = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  const goal = String(o.goal ?? "").trim().slice(0, PROP_GOAL_MAX);
  if (!goal) return null;
  const kind = o.kind === "every" ? "every" : o.kind === "once" ? "once" : "daily";
  // Range-checked, not just shape-checked: "99:99" matches HH:MM and is not a
  // time. propNextRun clamps it, so behaviour was safe either way — but the
  // nonsense was being STORED and shown back, which is its own kind of wrong.
  const at = propTimeOf(o.at);
  // A NEGATIVE or nonsensical interval falls back to the default rather than
  // being clamped to the minimum: clamping -5 gave "every hour", which is the
  // most aggressive setting available and nothing anyone asked for.
  const rawHours = Math.round(Number(o.hours));
  const hours = Number.isFinite(rawHours) && rawHours > 0 ? Math.min(168, rawHours) : 6;
  const sch: PropSchedule = {
    id: Number(o.id) || id,
    goal, kind, at, hours,
    on: o.on === undefined ? true : !!o.on,
    next: Number(o.next) || 0,
    fails: Math.max(0, Math.min(99, Math.round(Number(o.fails)) || 0)),
  };
  // Kept as a NAME, checked against the alphabet only: whether it resolves is
  // decided when a task runs (v11.19), so renaming a profile does not silently
  // strip it off every schedule that used it.
  const profile = String(o.profile ?? "").trim();
  if (profile && PROFILE_NAME_RE.test(profile)) sch.profile = profile;
  // Prop: Ask for a scheduled task. Who asked, rebuilt; a one-time schedule exists only as one a Prop asked for, with its time.
  // One not yet approved stays off, and never carries a profile (a Prop names none).
  const a = o.asked && typeof o.asked === "object" && !Array.isArray(o.asked) ? o.asked as Record<string, unknown> : null;
  // deno-lint-ignore no-control-regex
  const by = a && typeof a.by === "string" ? a.by.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 120) : "";
  const at2 = a ? Number(a.at) : NaN;
  if (by && Number.isSafeInteger(at2) && at2 >= 0) sch.asked = { by, at: at2 };
  if (kind === "once" && (!sch.asked || !(sch.next > 0))) return null;
  if (kind === "once" && o.held === true) sch.held = true;
  if (sch.asked && o.unapproved === true) { sch.unapproved = true; sch.on = false; delete sch.profile; }
  if (!sch.next) sch.next = propNextRun(sch);
  return sch;
}

/* ---- watching the project ------------------------------------------------
 *
 * The failure mode here is obvious and fatal, and it is why this was built
 * last: the Prop's OWN writes land in the folder it is watching, so a naive
 * watcher queues a task, which writes, which queues a task, for ever.
 *
 * Four guards, layered, because any one of them alone has a hole:
 *
 *   1. Events for a project are ignored OUTRIGHT while that project's Prop
 *      is running. This covers every write the loop makes, because the loop
 *      only writes while it runs.
 *   2. A cooldown after it stops, for events the OS delivers late. Guard 1
 *      alone loses that race on a busy filesystem.
 *   3. Paths the run itself reported are ignored by NAME for a window after
 *      the fact — the belt to guard 2's braces, for an event that arrives
 *      later still.
 *   4. Everything is debounced into ONE task naming what changed. A single
 *      save can produce a dozen events; a dozen tasks for one edit would
 *      exhaust the day's ceiling by lunchtime.
 *
 * And a hard cap on top: past so many wakes an hour the watcher switches
 * itself off and says so. If all four guards somehow fail together, that is
 * what stops it, and the operator is told rather than left to find out from
 * the token bill.
 */
export interface PropWatch {
  on: boolean;
  /** Comma-separated patterns, matched against the project-relative path.
   *  Empty means the whole project. */
  globs: string;
  /** What to do when something changes. */
  goal: string;
  /** Engine profile every task it fires asks for (v11.19). */
  profile?: string;
}

export function sanitizeWatch(raw: unknown): PropWatch | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const profile = String(o.profile ?? "").trim();
  return {
    on: !!o.on,
    globs: String(o.globs ?? "").slice(0, 400),
    goal: String(o.goal ?? "").slice(0, PROP_GOAL_MAX),
    ...(profile && PROFILE_NAME_RE.test(profile) ? { profile } : {}),
  };
}

/** The only shape a paired Prop's memory file may take; the loader
 *  rebuilds the field through it, so a hand-edited butler.json cannot point
 *  the memory anywhere else. */
export const PARTNER_HANDOFF_RE = /^collab\/HANDOFF-[a-z0-9-]{1,32}\.md$/;

export const PARTNER_TURN_CYCLES_MAX = 50;
