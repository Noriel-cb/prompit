// prompit_reminders.ts
// Prop: Set a reminder when asked. A Prop's task started by a Discord, Telegram, Slack or email message may write a reminder
// request into outbox/ (prompit_outbox.ts, ReminderItem): the message it was asked in, the words, and one time. The Prop writes
// the words and the time; PROMPIT decides who, where and whether, keeps it on the Prop's state, and sends it itself, with no
// model, down the path PROMPIT's own answers take to the courier (never through outbox/).
//
//   - Who and where are never the Prop's: `reply_to` must be a message PROMPIT handed to that very task, and the person and
//     the place come from PROMPIT's record of that message (the inbox file only PROMPIT and the courier write). A reminder goes
//     back to the chat it was asked in: Discord's same channel pinging only the asker, the asker's own chat with the bot in
//     Telegram and Slack, the operator's own address the asking email came from.
//   - What PROMPIT took at the step is kept beside PROMPIT, named by the SHA-256 of the request's bytes (a ticket). A reminder
//     request with no ticket (a Pep's, a moved or copied file, a hand edit) is refused in OUTBOX and can never be approved,
//     and APPROVE of other bytes than the ticket's is refused.
//   - Approval is the reply's own rule: on, the request waits in OUTBOX as a REMINDER; off, it is held while the task works and
//     stored when the task ends cleanly. When due it is judged again: the switch, the connector, the Prop's place there, the
//     person on the list, and the approval rule in force then.
//
// Nothing here may import from prompit_server.ts, the run core, prompit_support.ts or the courier's modules: the layering
// points down, and the courier's folder is handed in.

import { state, chatKey, loopDirFor, appendAlert, type ConnectorsState } from "./prompit_state.ts";
import { joinPath, writeFileAtomic, sha256HexSync, statSafe, isFile } from "./prompit_core.ts";
import { safeTarget } from "./prompit_paths.ts";
import { loopAudit } from "./prompit_record.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { loadProp, propNextRun, strictTimeOf, REMINDER_PROP_MAX, REMINDER_PERSON_MAX, PROP_SCHED_MAX, SCHEDULE_ASK_UNAPPROVED_MAX, type PropReminder, type PropState, type ReminderVia, type PropSchedule } from "./prompit_propstate.ts";
import { saveProp } from "./prompit_propstore.ts";
import { connectorGrantsFor, autoSendDest, parseOutboxItem, reminderDateOf, dropHeld, NOTIFY_LINK_RE, REMINDER_NOT_HERE, SCHEDULE_NOT_HERE, type ConnectorGrants, type ReminderItem, type ScheduleItem, type HeldItem } from "./prompit_outbox.ts";

/** What a reminder's words open with when it is sent. Fixed: nothing else is added but the late mark (and, in Discord, the
 *  courier's ping of the one person). */
export const REMINDER_HEAD = "Reminder: ";
/** Sent more than this after its time, a reminder says so (REMINDER_LATE_WORDS). */
export const REMINDER_LATE_MS = 10 * 60_000;
/** The furthest ahead a reminder may be set, and the least. */
export const REMINDER_AHEAD_MAX_MS = 366 * 24 * 3_600_000;
export const REMINDER_AHEAD_MIN_MS = 60_000;
/** The room the reminder sentence has in a channel task's goal, taken from the quotes' share (a test holds the words to it). */
export const REMINDER_GOAL_ROOM = 300;
/** The courier's folders PROMPIT's own sends go down, per connector (prompit_hall.ts HALL_OUT, prompit_telegram.ts
 *  TELEGRAM_OUT and SLACK_OUT, prompit_support.ts EMAIL_OUT; pinned by a test, not imported: those modules sit above this). */
export const REMINDER_OUT: Record<ReminderVia, string> = { discord: "hall-out", telegram: "telegram-out", slack: "slack-out", email: "email-out" };
/** A send's file name in those folders: the Prop's, the reminder's own ID and its due time, so filing it twice replaces. The
 *  courier takes this kind only by this name (courier/discord.ts REMINDER_SEND_RE; pinned by a test). */
export const REMINDER_SEND_RE = /^rem-[0-9a-f]{8}-\d{1,9}-\d{1,15}\.json$/;
/** The tickets, under each Prop's loop folder; kept this long at most (an undecided request older than this loses its ticket,
 *  and can no longer be approved). */
export const REMINDER_ASKS_DIR = "reminder-asks";
export const REMINDER_ASK_KEEP_MS = 30 * 24 * 3_600_000;

const LABEL: Record<ReminderVia, string> = { discord: "Discord", telegram: "Telegram", slack: "Slack", email: "email" };

/** The task sources that may set a reminder: a message from a person, never a schedule, the watcher, a support channel, an
 *  issue desk, /image or /video, nor a typed task (it was asked in no chat). */
export function reminderViaOf(src: string | undefined): ReminderVia | null {
  return src === "discord" || src === "telegram" || src === "slack" || src === "email" ? src : null;
}

/** The machine's local time as "YYYY-MM-DD HH:MM (UTC+hh:mm)", what the Prop and the operator are told. */
export function dueWords(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const zone = `UTC${off < 0 ? "-" : "+"}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} (${zone})`;
}

/** The fixed late mark, with the due time's local HH:MM. */
export function reminderLateWords(due: number): string {
  const d = new Date(due);
  return ` (due ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}, sent late)`;
}

/** The next time a daily reminder at `at` is due, from `from`: a daily schedule's (propNextRun), so a week asleep sends once. */
export function nextDaily(at: string, from: number): number {
  const sch: PropSchedule = { id: 0, goal: "-", kind: "daily", at, hours: 24, on: true, next: 0, fails: 0 };
  return propNextRun(sch, from);
}

/** When a request's time falls, from the step that took it (`now`), or why it cannot be. PROMPIT does the arithmetic: the Prop
 *  never does. */
export function reminderDueAt(item: ReminderItem, now: number): { due: number; daily?: string } | { error: string } {
  if (item.in_minutes !== undefined) return { due: now + item.in_minutes * 60_000 };
  if (item.daily !== undefined) {
    const at = strictTimeOf(item.daily);
    return at ? { due: nextDaily(at, now), daily: at } : { error: 'daily must be a local time, written "HH:MM"' };
  }
  const t = reminderDateOf(item.at ?? "");
  if (t === null) return { error: 'at must be a real local date and time, written "YYYY-MM-DD HH:MM"' };
  if (t - now < REMINDER_AHEAD_MIN_MS) return { error: `at must be at least a minute ahead; the local time now is ${dueWords(now)}` };
  if (t - now > REMINDER_AHEAD_MAX_MS) return { error: "at must be at most 366 days ahead" };
  return { due: t };
}

/** Who asked, and where, from PROMPIT's own record of the message. */
export interface ReminderOrigin { via: ReminderVia; place: string; person: string; person_name: string; ask: string }

/** The message `replyTo` names among those PROMPIT handed to the task (`handed`, the names of their files in the inbox), as
 *  PROMPIT filed it: its asker and its place. Read through safeTarget; nothing is written. */
export function originOf(project: string, via: ReminderVia, handed: string[], replyTo: string): ReminderOrigin | { error: string } {
  const root = state().projects[project];
  if (!root) return { error: "the Prop's folder is not registered" };
  for (const id of handed) {
    if (!/^[A-Za-z0-9]{1,24}$/.test(id)) continue;
    let o: Record<string, unknown> | null = null;
    for (const rel of [`inbox/${via}/${id}.json`, `inbox/${via}/settled/${id}.json`]) {
      const p = safeTarget(root, rel);
      if (!p || !isFile(p) || (statSafe(p)?.size ?? 0) > 200_000) continue;
      try { const x = JSON.parse(Deno.readTextFileSync(p)); if (x && typeof x === "object" && !Array.isArray(x)) { o = x; break; } } catch { /* not a message */ }
    }
    if (!o || o.from !== via) continue;
    if (id !== replyTo && String(o.message_id ?? "") !== replyTo) continue;
    // deno-lint-ignore no-control-regex
    const person_name = String(o.author_name ?? "?").replace(/[\x00-\x1f\x7f]/g, "").slice(0, 64) || "?";
    if (via === "discord") {
      const place = String(o.destination ?? ""), person = String(o.author_id ?? "");
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(place) || !/^\d{17,20}$/.test(person)) return { error: "the message it names does not say its channel and its writer" };
      return { via, place, person, person_name, ask: id };
    }
    if (via === "email") {
      const person = String(o.author ?? "").trim().toLowerCase();
      if (!person) return { error: "the email it names does not say its sender" };
      return { via, place: person, person, person_name, ask: id };
    }
    const person = String(o.author_id ?? "");
    if (!person) return { error: "the message it names does not say its writer" };
    return { via, place: via, person, person_name, ask: id };
  }
  return { error: "reply_to is not one of the messages handed to this task: name the message_id of the message that asked for the reminder" };
}

/** Why the person may not be reached there now, or null: the connector on, this Prop one of its Props there, the place still
 *  the channel it reads (Discord), and the person still on the list of who may write (Email: one of the operator's addresses). */
export function reachRefusal(conn: ConnectorsState | null | undefined, project: string, o: { via: ReminderVia; place: string; person: string }): string | null {
  const key = chatKey(project);
  if (!conn) return "no connector is set up";
  if (o.via === "discord") {
    if (!conn.discord.enabled) return "Discord is switched off";
    const d = conn.discord.destinations.find((x) => x.name === o.place);
    const r = d && d.kind === "bot" ? d.read : undefined;
    if (!r || !((r.mode === "butler" && r.project === key) || (r.mode === "hall" && (r.members ?? []).some((m) => m.project === key)))) return `"${o.place}" is no longer a channel this Prop reads`;
    return r.allow_from.includes(o.person) ? null : "the person is no longer under that channel's Who may write";
  }
  const c = o.via === "telegram" ? conn.telegram : o.via === "slack" ? conn.slack : conn.email;
  if (!c || !c.enabled) return `${LABEL[o.via]} is switched off`;
  if (!c.members.some((m) => m.project === key)) return `this Prop is no longer one of ${LABEL[o.via]}'s Props`;
  const list = o.via === "email" ? (c as { mine: string[] }).mine : (c as { allow_ids: string[] }).allow_ids;
  return list.includes(o.person) ? null : o.via === "email" ? "the address is no longer one of yours under Email" : `the person is no longer on ${LABEL[o.via]}'s list`;
}

/** Whether the reply rule of that connector lets a reply go without approval NOW (DEPLOY): the same rule a Prop's reply there
 *  goes by (prompit_support.ts ReadChannel.auto). */
export function ruleLetsGo(conn: ConnectorsState | null | undefined, project: string, via: ReminderVia, place: string): boolean {
  if (!conn) return false;
  if (via === "discord") return autoSendDest(connectorGrantsFor(conn, chatKey(project))) === place;
  const c = via === "telegram" ? conn.telegram : via === "slack" ? conn.slack : conn.email;
  return !!(c && c.enabled && c.auto_send);
}

/** A Prop task's run, as a reminder's check needs it: which Prop, which task, its source, and the messages handed to it. */
export interface ReminderTask { project: string; task: number; src: string; handed: string[] }

/** Why this request may not be set from this task, or null; the origin and due time when it may. */
function judgeAsk(t: ReminderTask, item: ReminderItem, now: number): { error: string } | { origin: ReminderOrigin; due: number; daily?: string } {
  const st = loadProp(t.project);
  if (!st?.selfsched) return { error: REMINDER_NOT_HERE };
  const via = reminderViaOf(t.src);
  if (!via) return { error: REMINDER_NOT_HERE };
  const origin = originOf(t.project, via, t.handed, item.reply_to);
  if ("error" in origin) return origin;
  const reach = reachRefusal(state().connectors, t.project, origin);
  if (reach) return { error: reach };
  const when = reminderDueAt(item, now);
  if ("error" in when) return when;
  const over = limitRefusal(st, origin.person);
  if (over) return { error: over };
  return { origin, ...when };
}

/** Over either count, why; else null. Counted from the reminders the Prop keeps, on or off; apart from its schedules. */
export function limitRefusal(st: PropState, person: string): string | null {
  const all = st.reminders ?? [];
  if (all.length >= REMINDER_PROP_MAX) return `this Prop keeps ${all.length} reminders already, the most it may (${REMINDER_PROP_MAX})`;
  const theirs = all.filter((r) => r.person === person).length;
  if (theirs >= REMINDER_PERSON_MAX) return `this person has ${theirs} reminders with this Prop already, the most one may have (${REMINDER_PERSON_MAX})`;
  return null;
}

/** The grants of a Prop task's run with what a reminder needs (ConnectorGrants.reminder): only for a task whose source may set
 *  one, with Self-scheduling on. Prop: Ask for a scheduled task: and what a schedule request needs (ConnectorGrants.schedule),
 *  for a task the operator typed or one started by a message (who may ask is checked per request: May command). Every other
 *  run's grants are left as they are, so a reminder or a schedule there is refused. */
export function reminderGrants(g: ConnectorGrants, t: ReminderTask | null, now = () => Date.now()): ConnectorGrants {
  if (!t || !loadProp(t.project)?.selfsched) return g;
  const via = reminderViaOf(t.src);
  if (!via && t.src !== "typed") return g;
  return {
    ...g,
    ...(via ? {
      reminder: {
        auto: (item: ReminderItem) => {
          const j = judgeAsk(t, item, now());
          return !("error" in j) && ruleLetsGo(state().connectors, t.project, j.origin.via, j.origin.place) && !NOTIFY_LINK_RE.test(item.text);
        },
        check: (item: ReminderItem) => { const j = judgeAsk(t, item, now()); return "error" in j ? j.error : null; },
      },
    } : {}),
    schedule: { check: (item) => { const j = judgeScheduleAsk(t, item, now()); return "error" in j ? j.error : null; } },
  };
}

/** What PROMPIT took at the step, beside it, by the hash of the request's bytes. */
export interface ReminderTicket extends ReminderOrigin { task: number; text: string; due: number; daily?: string; asked: number }

function ticketDir(project: string): string { return joinPath(loopDirFor(project), REMINDER_ASKS_DIR); }

/** The ticket for exactly these bytes of a request, or null. Rebuilt field by field. */
export function reminderTicket(project: string, sha256: string): ReminderTicket | null {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const p = joinPath(ticketDir(project), `${sha256}.json`);
  try {
    if ((statSafe(p)?.size ?? 0) > 16_000) return null;
    const o = JSON.parse(Deno.readTextFileSync(p)) as Record<string, unknown>;
    const via = o.via === "discord" || o.via === "telegram" || o.via === "slack" || o.via === "email" ? o.via : null;
    const daily = o.daily === undefined ? undefined : strictTimeOf(o.daily);
    if (!via || daily === null || typeof o.text !== "string" || typeof o.place !== "string" || typeof o.person !== "string" || typeof o.ask !== "string") return null;
    const task = Number(o.task), due = Number(o.due), asked = Number(o.asked);
    if (!Number.isSafeInteger(task) || !Number.isSafeInteger(due) || !Number.isSafeInteger(asked)) return null;
    return { via, place: o.place, person: o.person, person_name: String(o.person_name ?? "?").slice(0, 64), ask: o.ask, task, text: o.text, due, ...(daily ? { daily } : {}), asked };
  } catch { return null; }
}

export function dropReminderTicket(project: string, sha256: string): void {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return;
  try { Deno.removeSync(joinPath(ticketDir(project), `${sha256}.json`)); } catch { /* gone */ }
}

/** Tickets older than REMINDER_ASK_KEEP_MS go. Never throws. */
function sweepTickets(project: string, now: number): void {
  const dir = ticketDir(project);
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !/^[0-9a-f]{64}\.json$/.test(e.name)) continue;
      const m = statSafe(joinPath(dir, e.name))?.mtime?.getTime() ?? now;
      if (now - m > REMINDER_ASK_KEEP_MS) { try { Deno.removeSync(joinPath(dir, e.name)); } catch { /* next time */ } }
    }
  } catch { /* none yet */ }
}

/** The request passed its check at the step (prompit_outbox.ts outboxRequestCheck): PROMPIT's own record of it is kept, and the
 *  model is told the exact due time and whether it waits for the operator. `held` is whether the step held it (the reply rule
 *  lets it go: stored when the task ends cleanly). */
export function takeReminderAsk(t: ReminderTask, rel: string, item: ReminderItem, raw: string, held: boolean, now = Date.now()): { note: string; audit: string } {
  const name = rel.split("/").pop() ?? rel;
  const j = judgeAsk(t, item, now);
  if ("error" in j) return { note: `[OUTBOX ${rel} will NOT be set: ${j.error}.]`, audit: `${name}: reminder refused: ${j.error}` };
  const sha = sha256HexSync(raw);
  const ticket: ReminderTicket = { ...j.origin, task: t.task, text: item.text, due: j.due, ...(j.daily ? { daily: j.daily } : {}), asked: now };
  try {
    Deno.mkdirSync(ticketDir(t.project), { recursive: true });
    sweepTickets(t.project, now);
    writeFileAtomic(joinPath(ticketDir(t.project), `${sha}.json`), JSON.stringify(ticket, null, 2) + "\n");
  } catch (e) {
    const why = `PROMPIT could not keep its record of it (${(e as Error).name})`;
    return { note: `[OUTBOX ${rel} will NOT be set: ${why}.]`, audit: `${name}: reminder refused: ${why}` };
  }
  const when = `due ${dueWords(j.due)}${j.daily ? `, then every day at ${j.daily}` : ""}`;
  const who = `for ${j.origin.person_name} in ${LABEL[j.origin.via]}`;
  const tail = held
    ? " It is set when this task ends, without waiting for the operator's approval. It is not in outbox/ until then: do not look for it there and do not write it again (writing the same name replaces it)."
    : " It waits for the operator's approval in OUTBOX. Nothing more to do for it.";
  return { note: `[OUTBOX ${rel}: a reminder ${who}, ${when}.${tail}]`, audit: `${name}: reminder ${who}, ${when}: ${held ? "held until the task ends, then set without approval" : "waits for approval"}` };
}

/** Store a reminder from its ticket on the Prop's state, as `by`. Answers the stored reminder, or why it could not be. */
export async function storeReminder(project: string, tk: ReminderTicket, by: "operator" | "rule"): Promise<{ ok: true; reminder: PropReminder } | { ok: false; error: string }> {
  const st = loadProp(project);
  if (!st) return { ok: false, error: "no Prop keeps this folder" };
  if (!st.selfsched) return { ok: false, error: "Self-scheduling is off for this Prop" };
  const over = limitRefusal(st, tk.person);
  if (over) return { ok: false, error: over };
  const list = st.reminders ?? (st.reminders = []);
  const id = list.reduce((n, r) => Math.max(n, r.id), 0) + 1;
  const reminder: PropReminder = {
    id, text: tk.text, due: tk.due, ...(tk.daily ? { daily: tk.daily } : {}), via: tk.via, place: tk.place, person: tk.person,
    person_name: tk.person_name, ask: tk.ask, on: true, by, asked: tk.asked,
  };
  list.push(reminder);
  const bad = await saveProp(project, st);
  if (bad) return { ok: false, error: `the Prop's state could not be saved (${bad})` };
  loopAudit(project, "reminder-set", `#${id} for ${tk.person_name} in ${LABEL[tk.via]}, due ${dueWords(tk.due)}${tk.daily ? `, every day at ${tk.daily}` : ""}, ${by === "operator" ? "approved by the operator" : "by the reply rule"} (asked in task #${tk.task})`);
  return { ok: true, reminder };
}

/** A task ended cleanly: each reminder it held is stored, by the reply rule, from its ticket, and its held copy goes. One that
 *  cannot be stored stays held, for the operator in OUTBOX, and the record says why. `since` is when the task started (or was
 *  last handed newer messages): what it held before is not this task's to set. */
export async function storeHeldReminders(project: string, taskId: number, held: HeldItem[], since: number): Promise<{ stored: number; kept: number }> {
  let stored = 0, kept = 0;
  for (const h of held) {
    if (h.task !== taskId || h.at < since) continue;
    let raw: string;
    try { raw = Deno.readTextFileSync(h.abs); } catch { continue; }
    const p = parseOutboxItem(raw);
    if (!("item" in p) || p.item.kind !== "reminder") continue;
    const sha = sha256HexSync(raw);
    const tk = reminderTicket(project, sha);
    const r = tk && tk.task === taskId ? await storeReminder(project, tk, "rule") : { ok: false as const, error: "PROMPIT has no record of it from this task's step" };
    if (r.ok) { dropHeld(h); dropReminderTicket(project, sha); stored++; }
    else { kept++; loopAudit(project, "reminder-dropped", `${h.name} (task #${taskId}): not set at the task's end: ${r.error}; it stays held in OUTBOX for the operator`); }
  }
  return { stored, kept };
}

/** What OUTBOX shows of a reminder request beside PROMPIT's record of it. */
export interface ReminderRowInfo { via: ReminderVia; person_name: string; due: number; due_words: string; daily?: string; task: number }
export function reminderRowInfo(tk: ReminderTicket): ReminderRowInfo {
  return { via: tk.via, person_name: tk.person_name, due: tk.due, due_words: dueWords(tk.due), ...(tk.daily ? { daily: tk.daily } : {}), task: tk.task };
}
/** Why a schedule request in OUTBOX cannot be approved there (Prop: Ask for a scheduled task). */
export const SCHEDULE_ROW_BLOCKED = "a scheduled task is never sent: a Prop's ask is kept in ACTIVE TASKS when its task ends cleanly, and approved there. Reject this one";
/** Why a reminder request in OUTBOX with no record of PROMPIT's cannot be approved. */
export const REMINDER_NO_TICKET = "PROMPIT has no record of a Prop task asking for this reminder (it was not written at a task's step, or was changed since), so it cannot be approved";

/** OUTBOX's rows, as the list endpoints answer them: each reminder request is judged by PROMPIT's record of exactly its bytes,
 *  never by the grants (which hold no reminder outside a task's run). Changed in place. */
export function judgeReminderRows(project: string, rows: { item?: { kind: string }; sha256?: string; blocked?: string; auto?: true; reminder?: ReminderRowInfo }[]): void {
  for (const row of rows) {
    // Prop: Ask for a scheduled task: a schedule request is never sent, so OUTBOX never approves one (one here was written
    // outside a Prop task that may ask, or held by a task that ended without settling it).
    if (row.item?.kind === "schedule") { delete row.auto; row.blocked = SCHEDULE_ROW_BLOCKED; continue; }
    if (row.item?.kind !== "reminder") continue;
    delete row.auto;
    const tk = row.sha256 ? reminderTicket(project, row.sha256) : null;
    if (tk) { delete row.blocked; row.reminder = reminderRowInfo(tk); }
    else row.blocked = REMINDER_NO_TICKET;
  }
}

/** The operator's APPROVE of a reminder request (in outbox/, or held by a task that did not finish): its text is the one shown
 *  (`shown`, the list's hash), PROMPIT's record is of exactly those bytes, and it is stored as approved by the operator; the
 *  request then goes. Nothing is sent now. `src` is the request's file; `cleanup` removes it once stored. */
export async function approveReminderRequest(project: string, src: string, shown: string, cleanup: () => void): Promise<{ ok: boolean; error?: string; summary?: string }> {
  let raw: string;
  try { raw = Deno.readTextFileSync(src); } catch { return { ok: false, error: "no such pending request" }; }
  const sha = sha256HexSync(raw);
  if (!shown || shown !== sha) return { ok: false, error: "cannot approve: the request is not the one shown here (it changed since OUTBOX listed it, or was not listed). Look at it again, then approve" };
  const p = parseOutboxItem(raw);
  if (!("item" in p) || p.item.kind !== "reminder") return { ok: false, error: "not a reminder request" };
  const tk = reminderTicket(project, sha);
  if (!tk) return { ok: false, error: `cannot approve: ${REMINDER_NO_TICKET}` };
  const r = await storeReminder(project, tk, "operator");
  if (!r.ok) return { ok: false, error: `cannot approve: ${r.error}` };
  try { cleanup(); } catch (e) { loopAudit(project, "reminder-set", `#${r.reminder.id}: its request could not be taken out of OUTBOX (${(e as Error).name}); it is set all the same`); }
  dropReminderTicket(project, sha);
  return { ok: true, summary: `reminder #${r.reminder.id} for ${tk.person_name} in ${LABEL[tk.via]}, due ${dueWords(tk.due)}` };
}

/* ---- when due ------------------------------------------------------------------------------------------------------------ */

/** The courier's code knows a reminder: its discord.ts has the pass (courier/discord.ts reminderPass). One older than this skips
 *  every reminder send (its passes take only their own kinds and names), so nothing is lost; PROMPIT waits for it, and the
 *  ACTIVE TASKS row says a courier update is needed. The file is the courier's CODE, which PROMPIT itself installed; never its
 *  settings and never its secrets. */
export function courierKnowsReminders(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "discord.ts");
    const s = Deno.statSync(p);
    return s.isFile && s.size < 2_000_000 && Deno.readTextFileSync(p).includes("export async function reminderPass(");
  } catch { return false; }
}

/** What becomes of a due reminder now, judged again: dropped (with which check failed), filed as decided by `by`, or waiting
 *  for the operator in OUTBOX (set by the rule, and approval is on now). */
export function judgeDue(conn: ConnectorsState | null | undefined, project: string, st: PropState, r: PropReminder): { drop: string } | { send: "operator" | "rule" } | { wait: true } {
  if (!st.selfsched) return { drop: "Self-scheduling is off for this Prop" };
  const reach = reachRefusal(conn, project, r);
  if (reach) return { drop: reach };
  if (r.by === "operator") return { send: "operator" };
  if (ruleLetsGo(conn, project, r.via, r.place) && !NOTIFY_LINK_RE.test(r.text)) return { send: "rule" };
  return { wait: true };
}

/** The send's file name: the Prop's (8 hex of its name's hash), the reminder's ID and its due time. */
export function reminderSendName(project: string, r: { id: number; due: number }): string {
  return `rem-${sha256HexSync(project).slice(0, 8)}-${r.id}-${r.due}.json`;
}

/** File one send for the courier, as decided by `by`, through a temp file and a rename. The words are PROMPIT's head, the
 *  stored words and, past REMINDER_LATE_MS, the late mark. Throws when it cannot be written. */
export function fileReminderSend(courierDir: string, project: string, r: PropReminder, by: "operator" | "rule", now: number): string {
  const dir = joinPath(joinPath(courierDir, REMINDER_OUT[r.via]), "approved");
  Deno.mkdirSync(dir, { recursive: true });
  const name = reminderSendName(project, r);
  const text = REMINDER_HEAD + r.text + (now - r.due > REMINDER_LATE_MS ? reminderLateWords(r.due) : "");
  const body = { kind: "reminder", to: r.place, person: r.person, text, decided: "approve", decided_by: by, decided_at: new Date(now).toISOString(), project, reminder: r.id };
  writeFileAtomic(joinPath(dir, name), JSON.stringify(body, null, 2) + "\n");
  return name;
}

/** After a send (or the operator's rejection of one that waited): a one-time reminder goes, a daily one moves on from now. */
function afterSend(st: PropState, r: PropReminder, now: number): void {
  if (r.daily) { r.due = nextDaily(r.daily, now); delete r.waiting; }
  else st.reminders = (st.reminders ?? []).filter((x) => x !== r);
}

/** Said once a launch per reminder: a send that could not be filed, and the courier that cannot take one yet. */
const fileFailSaid = new Set<string>();

/** The scheduler's pass over one Prop's reminders (prompit_propdesk.ts propSchedulerTick), on the state that pass saves.
 *  Answers whether the state changed. Never throws. */
export function remindersDue(project: string, st: PropState, courierDir: string, now = Date.now()): boolean {
  let changed = false;
  const conn = state().connectors;
  let knows: boolean | null = null;
  for (const r of [...(st.reminders ?? [])]) {
    if (!r.on || r.waiting) continue;
    // A daily one whose next time lies further ahead than a day and an hour was worked out by a clock that has moved back.
    if (r.daily && r.due - now > 25 * 3_600_000) { r.due = nextDaily(r.daily, now); changed = true; continue; }
    if (r.due > now) continue;
    const v = judgeDue(conn, project, st, r);
    if ("drop" in v) {
      st.reminders = (st.reminders ?? []).filter((x) => x !== r);
      changed = true;
      loopAudit(project, "reminder-dropped", `#${r.id} for ${r.person_name} in ${LABEL[r.via]}, due ${dueWords(r.due)}: ${v.drop}`);
      continue;
    }
    if ("wait" in v) {
      r.waiting = r.due;
      changed = true;
      continue;
    }
    if (knows === null) knows = courierKnowsReminders(courierDir);
    if (!knows) continue;
    try {
      const name = fileReminderSend(courierDir, project, r, v.send, now);
      loopAudit(project, "reminder-sent", `#${r.id} for ${r.person_name} in ${LABEL[r.via]}, due ${dueWords(r.due)}: handed to the courier as ${name}${now - r.due > REMINDER_LATE_MS ? ", marked late" : ""}${v.send === "rule" ? ", by the reply rule" : ""}`);
      fileFailSaid.delete(`${project}\u0000${r.id}`);
      afterSend(st, r, now);
      changed = true;
    } catch (e) {
      const key = `${project}\u0000${r.id}`;
      if (!fileFailSaid.has(key)) { fileFailSaid.add(key); loopAudit(project, "reminder-sent", `#${r.id}: could not be handed to the courier (${redactSecrets((e as Error).message).slice(0, 120)}); tried again at each pass`); }
    }
  }
  return changed;
}

/** OUTBOX's rows for the sends that wait for the operator (set by the rule, approval on when they came due). */
export function reminderWaitingRows(st: PropState | null): { name: string; item: { kind: "reminder"; text: string; reply_to: string }; bytes: number; at: number; hall: true; reminder: ReminderRowInfo }[] {
  return (st?.reminders ?? []).filter((r) => r.waiting).map((r) => ({
    name: `reminder/${r.id}`, item: { kind: "reminder" as const, text: r.text, reply_to: r.ask }, bytes: r.text.length, at: r.waiting!, hall: true as const,
    reminder: { via: r.via, person_name: r.person_name, due: r.waiting!, due_words: dueWords(r.waiting!), ...(r.daily ? { daily: r.daily } : {}), task: 0 },
  }));
}

/** The operator's decision on a send that waits ("reminder/<id>"): approved, it is judged again (all but the rule) and filed as
 *  theirs; rejected, this time is skipped. Either way a one-time reminder then goes and a daily one moves on. */
export async function reminderSendDecide(project: string, courierDir: string, key: string, decision: "approve" | "reject", now = Date.now()): Promise<{ ok: boolean; error?: string; summary?: string }> {
  const m = /^reminder\/(\d{1,9})$/.exec(key);
  if (!m) return { ok: false, error: "not a reminder" };
  const st = loadProp(project);
  const r = st?.reminders?.find((x) => x.id === Number(m[1]) && x.waiting);
  if (!st || !r) return { ok: false, error: "no such reminder waiting" };
  if (decision === "approve") {
    const v = judgeDue(state().connectors, project, st, { ...r, by: "operator" });
    if ("drop" in v) return { ok: false, error: `cannot approve: ${v.drop}` };
    if (!courierKnowsReminders(courierDir)) return { ok: false, error: "the courier's code is older than this PROMPIT's: press update code under DEPLOY, Courier, then approve" };
    try { fileReminderSend(courierDir, project, { ...r, due: r.waiting! }, "operator", now); }
    catch (e) { return { ok: false, error: `could not hand it to the courier: ${(e as Error).message}` }; }
    loopAudit(project, "reminder-sent", `#${r.id} for ${r.person_name} in ${LABEL[r.via]}, due ${dueWords(r.waiting!)}: approved by the operator and handed to the courier`);
  } else loopAudit(project, "reminder-dropped", `#${r.id} for ${r.person_name}, due ${dueWords(r.waiting!)}: the operator rejected this time`);
  afterSend(st, r, now);
  const bad = await saveProp(project, st);
  if (bad) return { ok: false, error: `the Prop's state could not be saved (${bad})` };
  return { ok: true, summary: `reminder #${r.id} for ${r.person_name} in ${LABEL[r.via]}` };
}

/** The courier's receipts for reminder sends, in every connector's out folder: each read into the audit of the Prop that set
 *  it (`project` in the receipt, PROMPIT's own field, only when it is a registered Prop), then deleted. Never throws. */
export function reminderReceipts(courierDir: string): number {
  let n = 0;
  for (const out of Object.values(REMINDER_OUT)) {
    for (const folder of ["sent", "failed"] as const) {
      const dir = joinPath(joinPath(courierDir, out), folder);
      let names: string[] = [];
      try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && REMINDER_RECEIPT_RE.test(e.name)).map((e) => e.name); } catch { continue; }
      for (const name of names) {
        let o: Record<string, unknown> = {};
        try { o = JSON.parse(Deno.readTextFileSync(joinPath(dir, name))); } catch { /* said as unreadable */ }
        const project = typeof o?.project === "string" && Object.hasOwn(state().projects, o.project) ? o.project : "_install";
        const c = (o?.courier && typeof o.courier === "object" ? o.courier : {}) as Record<string, unknown>;
        loopAudit(project, "reminder-sent", `#${Number(o?.reminder) || "?"} ${folder === "sent" ? "sent" : "NOT sent"}: ${redactSecrets(String(c.detail ?? c.outcome ?? "unreadable receipt")).slice(0, 160)}`);
        try { Deno.removeSync(joinPath(dir, name)); n++; } catch { /* next time */ }
      }
    }
  }
  return n;
}
/** A receipt's name: a send's, with the courier's free-name suffix when one was taken (courier/discord.ts receiptPath). */
export const REMINDER_RECEIPT_RE = /^rem-[0-9a-f]{8}-\d{1,9}-\d{1,15}(\.\d+)?\.json$/;

/** The sentence a channel task's goal carries while the Prop's Self-scheduling is on: the request's shape and the local time
 *  now with its zone. Within REMINDER_GOAL_ROOM (a test holds it). */
export function reminderGoalLine(now = Date.now()): string {
  return `To set a reminder for the person who asked, write outbox/<name>.json holding {"kind": "reminder", "reply_to": "<its message_id>", "text": "...", and one of "in_minutes": N, "at": "YYYY-MM-DD HH:MM" or "daily": "HH:MM"}. Local time now: ${dueWords(now)}.`;
}

/* ---- Prop: Ask for a scheduled task ------------------------------------------------------------------------------------
 *
 * A Prop task the operator typed, or one started by a message from someone on that connector's May command list, may write
 * outbox/<name>.json {"kind": "schedule", "goal", one time} (prompit_outbox.ts, ScheduleItem). It is never sent and never lands
 * in outbox/: the step holds it (goesOutByItself), PROMPIT keeps a record of who asked by the request's bytes, and only a clean
 * end of the task stores it, OFF and unapproved, inside PROP_SCHED_MAX, with an alert. Nothing runs until the operator reads the
 * whole goal and presses APPROVE in ACTIVE TASKS. A task a schedule fires (src "sched") can ask for neither kind. */

/** The records of schedule asks, under each Prop's loop folder, beside the reminders'. */
export const SCHEDULE_ASKS_DIR = "schedule-asks";
/** The room the schedule sentence has (scheduleAskLine; a test holds it): in a chat task's goal it is taken from the quotes'
 *  share, as the reminder sentence's is. It is never in the protocol prompt, which stays the same with the switch on or off. */
export const SCHEDULE_ASK_ROOM = 340;

/** How to ask for a scheduled task, as the task is told it: in a chat task's goal (`chat`: it names the asking message), or
 *  under the words of a task the operator typed (with the local time now, which a chat task's reminder sentence gives). */
export function scheduleAskLine(chat: boolean, now = Date.now()): string {
  return `To ask the operator for a scheduled task, write outbox/<name>.json holding {"kind": "schedule", "goal": "..."${chat ? ', "reply_to": "<the asking message_id>"' : ""}, and one of "daily": "HH:MM", "every_hours": N, "at": "YYYY-MM-DD HH:MM" or "in_minutes": N}. It stays off until the operator reads the goal and approves it.${chat ? "" : ` Local time now: ${dueWords(now)}.`}`;
}

/** What the model is given as a task the operator typed: the operator's words, and under them, while the Prop's
 *  Self-scheduling is on, how to ask for a scheduled task. The stored goal stays the operator's words only. */
export function typedTaskPrompt(project: string, goal: string, now = Date.now()): string {
  return loadProp(project)?.selfsched ? `${goal}\n\n${scheduleAskLine(false, now)}` : goal;
}

/** Why this person may not ask for a scheduled task there, or null: they must be on that connector's May command list. A
 *  connector with no such list (a Prop channel in Discord, Email) has no one who may. */
export function mayCommandRefusal(conn: ConnectorsState | null | undefined, o: { via: ReminderVia; place: string; person: string }): string | null {
  if (!conn) return "no connector is set up";
  if (o.via === "telegram" || o.via === "slack") {
    const c = o.via === "telegram" ? conn.telegram : conn.slack;
    return c && c.may_command.includes(o.person) ? null : `the person is not on ${LABEL[o.via]}'s May command list`;
  }
  if (o.via === "discord") {
    const d = conn.discord.destinations.find((x) => x.name === o.place);
    const r = d && d.kind === "bot" ? d.read : undefined;
    if (!r || r.mode !== "hall") return `"${o.place}" has no May command list, so no one there may ask for a scheduled task`;
    return (r.may_command ?? []).includes(o.person) ? null : "the person is not on that hall's May command list";
  }
  return "Email has no May command list, so no one there may ask for a scheduled task";
}

/** When a schedule request runs, from the step (`now`): its kind, time and hours as a schedule keeps them, or why not. */
export function scheduleAskWhen(item: ScheduleItem, now: number): { kind: "daily" | "every" | "once"; at: string; hours: number; next: number } | { error: string } {
  if (item.every_hours !== undefined) return { kind: "every", at: "08:00", hours: item.every_hours, next: now + item.every_hours * 3_600_000 };
  if (item.daily !== undefined) {
    const at = strictTimeOf(item.daily);
    return at ? { kind: "daily", at, hours: 24, next: nextDaily(at, now) } : { error: 'daily must be a local time, written "HH:MM"' };
  }
  if (item.in_minutes !== undefined) return { kind: "once", at: "08:00", hours: 24, next: now + item.in_minutes * 60_000 };
  const t = reminderDateOf(item.at ?? "");
  if (t === null) return { error: 'at must be a real local date and time, written "YYYY-MM-DD HH:MM"' };
  if (t - now < REMINDER_AHEAD_MIN_MS) return { error: `at must be at least a minute ahead; the local time now is ${dueWords(now)}` };
  if (t - now > REMINDER_AHEAD_MAX_MS) return { error: "at must be at most 366 days ahead" };
  return { kind: "once", at: "08:00", hours: 24, next: t };
}

/** How a schedule's time is said: "daily 08:00", "every 6h", "once at <local time>". */
export function scheduleWhenWords(s: { kind: "daily" | "every" | "once"; at: string; hours: number; next: number }): string {
  return s.kind === "daily" ? `daily ${s.at}` : s.kind === "every" ? `every ${s.hours}h` : `once at ${dueWords(s.next)}`;
}

/** Over either count, why; else null: the unapproved asks, and every schedule the Prop keeps. */
export function scheduleLimitRefusal(st: PropState): string | null {
  const waiting = st.schedules.filter((x) => x.unapproved).length;
  if (waiting >= SCHEDULE_ASK_UNAPPROVED_MAX) return `this Prop has ${waiting} scheduled tasks waiting for the operator's approval already, the most it may (${SCHEDULE_ASK_UNAPPROVED_MAX})`;
  if (st.schedules.length >= PROP_SCHED_MAX) return `this Prop has ${st.schedules.length} schedules already, the most it may (${PROP_SCHED_MAX})`;
  return null;
}

/** Why this request may not be asked from this task, or null; who asked and when it runs when it may. */
function judgeScheduleAsk(t: ReminderTask, item: ScheduleItem, now: number): { error: string } | { by: string; when: { kind: "daily" | "every" | "once"; at: string; hours: number; next: number } } {
  const st = loadProp(t.project);
  if (!st?.selfsched) return { error: SCHEDULE_NOT_HERE };
  let by: string;
  if (t.src === "typed") by = `a task you typed (#${t.task})`;
  else {
    const via = reminderViaOf(t.src);
    if (!via) return { error: SCHEDULE_NOT_HERE };
    if (!item.reply_to) return { error: "reply_to is needed: name the message_id of the message that asked for it" };
    const origin = originOf(t.project, via, t.handed, item.reply_to);
    if ("error" in origin) return origin;
    const conn = state().connectors;
    const why = reachRefusal(conn, t.project, origin) ?? mayCommandRefusal(conn, origin);
    if (why) return { error: why };
    by = `${origin.person_name} in ${LABEL[via]}`;
  }
  const when = scheduleAskWhen(item, now);
  if ("error" in when) return when;
  const over = scheduleLimitRefusal(st);
  if (over) return { error: over };
  return { by, when };
}

/** What PROMPIT took at the step for a schedule request, beside it, by the hash of its bytes. */
export interface ScheduleTicket { task: number; by: string; goal: string; kind: "daily" | "every" | "once"; at: string; hours: number; next: number; asked: number }
function scheduleTicketDir(project: string): string { return joinPath(loopDirFor(project), SCHEDULE_ASKS_DIR); }

export function scheduleTicket(project: string, sha256: string): ScheduleTicket | null {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const p = joinPath(scheduleTicketDir(project), `${sha256}.json`);
  try {
    if ((statSafe(p)?.size ?? 0) > 64_000) return null;
    const o = JSON.parse(Deno.readTextFileSync(p)) as Record<string, unknown>;
    const kind = o.kind === "daily" || o.kind === "every" || o.kind === "once" ? o.kind : null;
    const task = Number(o.task), hours = Number(o.hours), next = Number(o.next), asked = Number(o.asked);
    if (!kind || typeof o.by !== "string" || typeof o.goal !== "string" || typeof o.at !== "string") return null;
    if (![task, hours, next, asked].every(Number.isSafeInteger)) return null;
    return { task, by: o.by.slice(0, 120), goal: o.goal, kind, at: o.at, hours, next, asked };
  } catch { return null; }
}
export function dropScheduleTicket(project: string, sha256: string): void {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return;
  try { Deno.removeSync(joinPath(scheduleTicketDir(project), `${sha256}.json`)); } catch { /* gone */ }
}

/** The request passed its check at the step: PROMPIT's record of it is kept, and the model is told it waits for the
 *  operator. Only a held one is taken: the hold is what keeps it out of outbox/. */
export function takeScheduleAsk(t: ReminderTask, rel: string, item: ScheduleItem, raw: string, held: boolean, now = Date.now()): { note: string; audit: string } {
  const name = rel.split("/").pop() ?? rel;
  const j = judgeScheduleAsk(t, item, now);
  if ("error" in j) return { note: `[OUTBOX ${rel} will NOT be set: ${j.error}.]`, audit: `${name}: schedule refused: ${j.error}` };
  if (!held) return { note: `[OUTBOX ${rel} will NOT be set: a scheduled task is asked for only by a write of this task's own.]`, audit: `${name}: schedule refused: not held` };
  const sha = sha256HexSync(raw);
  const ticket: ScheduleTicket = { task: t.task, by: j.by, goal: item.goal, ...j.when, asked: now };
  try {
    Deno.mkdirSync(scheduleTicketDir(t.project), { recursive: true });
    sweepDir(scheduleTicketDir(t.project), now);
    writeFileAtomic(joinPath(scheduleTicketDir(t.project), `${sha}.json`), JSON.stringify(ticket, null, 2) + "\n");
  } catch (e) {
    const why = `PROMPIT could not keep its record of it (${(e as Error).name})`;
    return { note: `[OUTBOX ${rel} will NOT be set: ${why}.]`, audit: `${name}: schedule refused: ${why}` };
  }
  const words = scheduleWhenWords(j.when);
  return {
    note: `[OUTBOX ${rel}: a scheduled task (${words}), asked by ${j.by}. It is kept when this task ends cleanly, switched OFF until the operator reads the whole goal and approves it. It is not in outbox/: do not look for it there and do not write it again (writing the same name replaces it).]`,
    audit: `${name}: scheduled task (${words}) asked by ${j.by}: held until the task ends, then kept off for approval`,
  };
}

/** Records older than REMINDER_ASK_KEEP_MS go. Never throws. */
function sweepDir(dir: string, now: number): void {
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !/^[0-9a-f]{64}\.json$/.test(e.name)) continue;
      const m = statSafe(joinPath(dir, e.name))?.mtime?.getTime() ?? now;
      if (now - m > REMINDER_ASK_KEEP_MS) { try { Deno.removeSync(joinPath(dir, e.name)); } catch { /* next time */ } }
    }
  } catch { /* none yet */ }
}

/** A task ended: the schedule requests it held. A clean end (`clean`) stores each of this task's, from its record, OFF and
 *  unapproved, with an alert; any other end, or one held before `since`, or one with no record, drops it, said in the audit.
 *  Never in outbox/, never left for OUTBOX. Answers the held items it took. */
export async function settleScheduleAsks(project: string, taskId: number, held: HeldItem[], clean: boolean, stop: string, since: number): Promise<Set<HeldItem>> {
  const took = new Set<HeldItem>();
  for (const h of held) {
    let raw: string;
    try { raw = Deno.readTextFileSync(h.abs); } catch { continue; }
    const p = parseOutboxItem(raw);
    if (!("item" in p) || p.item.kind !== "schedule") continue;
    took.add(h);
    const sha = sha256HexSync(raw);
    const tk = scheduleTicket(project, sha);
    const drop = (why: string) => { dropHeld(h); dropScheduleTicket(project, sha); loopAudit(project, "butler-sched", `task #${taskId}'s ask for a scheduled task (${h.name}) is dropped: ${why}`); };
    if (!clean) { drop(`the task did not end cleanly (${stop})`); continue; }
    if (h.task !== taskId || h.at < since || !tk || tk.task !== taskId) { drop("PROMPIT has no record of it from this task's step"); continue; }
    const st = loadProp(project);
    if (!st?.selfsched) { drop("Self-scheduling is off for this Prop"); continue; }
    const over = scheduleLimitRefusal(st);
    if (over) { drop(over); continue; }
    const id = st.schedules.reduce((n, x) => Math.max(n, x.id), 0) + 1;
    const sch: PropSchedule = { id, goal: tk.goal, kind: tk.kind, at: tk.at, hours: tk.hours, on: false, next: tk.next, fails: 0, asked: { by: tk.by, at: tk.asked }, unapproved: true };
    st.schedules.push(sch);
    const bad = await saveProp(project, st);
    if (bad) { st.schedules = st.schedules.filter((x) => x !== sch); drop(`the Prop's state could not be saved (${bad})`); continue; }
    dropHeld(h);
    dropScheduleTicket(project, sha);
    loopAudit(project, "butler-sched", `asked by the Prop (${tk.by}, task #${taskId}): #${id}, ${scheduleWhenWords(tk)}, kept OFF until you approve it: ${redactSecrets(tk.goal).slice(0, 160)}`);
    appendAlert("prop-schedule-ask", project, `${st.name} asks for a scheduled task (${scheduleWhenWords(tk)}, asked by ${tk.by}). Read the whole goal in ACTIVE TASKS, then APPROVE it or remove it with x`, "warn");
  }
  return took;
}

/** Whether a Prop task may ask for a scheduled task, as it is told: "typed" (a task the operator typed), "chat" (a
 *  message handed to it is from someone on that connector's May command list), or null (it is told nothing). */
export function scheduleAskerOf(t: ReminderTask | null): "typed" | "chat" | null {
  if (!t || !loadProp(t.project)?.selfsched) return null;
  if (t.src === "typed") return "typed";
  return chatMayAsk(t) ? "chat" : null;
}

/** Whether a message handed to this chat task is from someone who may ask for a scheduled task there (May command, and still
 *  reachable). The Prop's switch is the caller's to check. */
export function chatMayAsk(t: ReminderTask): boolean {
  const via = reminderViaOf(t.src);
  if (!via) return false;
  const conn = state().connectors;
  for (const id of t.handed) {
    const o = originOf(t.project, via, [id], id);
    if (!("error" in o) && !reachRefusal(conn, t.project, o) && !mayCommandRefusal(conn, o)) return true;
  }
  return false;
}
