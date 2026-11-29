// prompit_propstore.ts
// A Prop's durable side (v11.62): saveProp and the roster, task records with their hash and torn-record report, and the shapes a finished task is recorded in.
//
// Moved out of prompit_server.ts byte-for-byte (v11.62). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { joinPath, sha256HexSync, statSafe, isFile, baseName } from "./prompit_core.ts";
import { loopDirFor, state, appendAlert } from "./prompit_state.ts";
import { type PropState, propFile, loadProp, propPending, propMarkRemoved } from "./prompit_propstate.ts";
import { loopAudit } from "./prompit_record.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { isInsideRoot } from "./prompit_paths.ts";

/** What a finished task left behind. The ACTION TRAIL — what it did — not what
 *  it said: the reply text is already in the project's chat transcript, and
 *  the reasoning is stored nowhere at all, deliberately (it must never be
 *  replayed as history). Written ONCE, at completion, to its own file: the
 *  queue file is rewritten on every enqueue, and records in it would mean
 *  rewriting megabytes every time a task is typed. */
export interface PropDone {
  id: number;
  goal: string;
  src: string;
  started: number;
  finished: number;
  stop: string;
  steps: string[];
  /** How many step lines were refused for being over PROP_STEPS_MAX, so a
   *  record cut off at the cap is distinguishable from one that genuinely
   *  had exactly that many steps (v11.34, wave two #22). Absent (never 0)
   *  when nothing was refused. */
  steps_over?: number;
  /** What this ONE task cost, from the engine's own per-request figures: this
   *  task's prompt tokens plus this task's output tokens, and nothing from any
   *  task before it. The same number the daily ceiling is charged, so the two
   *  can never tell different stories about the same run.
   *
   *  Optional because records written before this existed have no figure, and
   *  a task whose cost is unknown must show nothing rather than a zero that
   *  reads as "it was free". */
  tokens?: number;
  /** The profile the task ran under, and how long the engine swap took when
   *  one was needed (v11.19). */
  profile?: string;
  switchMs?: number;
  /** What became of the replies this task held until it ended (v12.37): how many it held, how many were put into
   *  outbox/ when it finished, how many stay held for the operator. Absent when it held none. */
  outbox?: { held: number; released: number; kept: number };
  /** Share of the run's context traffic that was the model's own writing,
   *  whole percent, from the loop's own breakdown tallies. Optional for the
   *  same reason tokens is: absent must read as "not measured", never 0%. */
  workShare?: number;
  /** `<model file>@<fingerprint>` of the engine that did the task (v11.14);
   *  absent for records written before, or a task run on another provider. */
  model?: string;
  /** What the task was allowed by and what it did (v11.16). */
  provenance?: {
    /** The rollback point taken before it, or null if none could be. */
    snapshot: string | null;
    /** Every path it wrote, moved into, or trashed, capped. */
    touched: string[];
    /** How many touched paths were refused for being over
     *  PROP_TOUCHED_MAX (v11.34, wave two #22). Absent (never 0) when
     *  nothing was refused. */
    touched_over?: number;
    /** First 16 hex of SHA-256 of the loop protocol it ran under. */
    protocol: string;
    rules_sha256: string | null;
    seal: "unsealed" | "ok" | "broken" | "unchecked";
    /** The project's audit-chain head when the record was written. */
    audit_head: string;
    /** What the install's own integrity check found at process start
     *  (v11.34): whether this copy verified against its signed manifest,
     *  and which key. Lets a reader of ONE record tell a verified run from
     *  one that started --unsigned over a tampered install, without cross-
     *  referencing a console log nobody archives. */
    install?: { status: string; fingerprint: string | null };
  };
}

/** Provenance keeps at most this many touched paths per task. */
export const PROP_TOUCHED_MAX = 300;

/** Thrown inside the task's try so the finally files the record without
 *  the catch calling a refused task an error. */
export class RulesUnsealed extends Error { constructor() { super("rules unsealed"); } }

/** LoopResult.workShare, parked between runGeneration returning and the
 *  Prop writing its task record — the Prop wraps the whole call and
 *  cannot see the result object. Keyed on the same `project` string both
 *  sides already share (Sec4.2 #17), consumed exactly once. */
export const lastLoopWorkShare = new Map<string, number>();

/** The tab id a headless Prop run reports under. Fixed, so the UI can tell a
 *  Prop's events from a tab's without guessing. A stored name: its value kept the word `__butler__` when the code
 *  was renamed in v12.65, because run claims and an open page already hold it. */
export const PROP_TAB = "__butler__";

/** One task's trail may not become a document. Both caps matter: a run that
 *  refuses the same thing five hundred times would otherwise write a file
 *  nothing can open. */
export const PROP_STEPS_MAX = 500;

export const PROP_STEP_CHARS = 400;

/** Next version: a step line cut to PROP_STEP_CHARS ends in "…", so a cut line says it was cut (it read as the whole
 *  line). One within the limit is returned unchanged; a cut never splits a character made of two UTF-16 units. PURE. */
export function propStepCut(line: string): string {
  if (line.length <= PROP_STEP_CHARS) return line;
  let end = PROP_STEP_CHARS - 1;
  const last = line.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return line.slice(0, end) + "…";
}

/** Push onto a capped array unless it is already full; returns whether the
 *  item landed, so a caller can COUNT what it refused instead of discarding
 *  the fact silently (v11.34, wave two #22: a record showing exactly the cap
 *  was indistinguishable from a genuinely complete one). */
export function cappedPush<T>(arr: T[], item: T, max: number): boolean {
  if (arr.length >= max) return false;
  arr.push(item);
  return true;
}

export function propTasksDir(project: string): string {
  return joinPath(loopDirFor(project), "tasks");
}

/** Serialised per project, temp file + rename, exactly as the state file is:
 *  two saves racing would otherwise truncate each other's queue. */
export const propWrites = new Map<string, Promise<void>>();

/** v12.75 (review g3 R2): the Props whose saves are failing, and how many in a row. A streak is audited and alerted once,
 *  when it begins, and its end is audited once: the scheduler saves again every 30 seconds, and a full disk would
 *  otherwise raise an alert at every tick. */
const propSaveFailing = new Map<string, number>();

/** A save that failed (v12.75, review g3 R2): said in the console as before, and now in the project's audit and as an
 *  alert, once for a streak. Answers why, redacted. It never throws: it runs where a save's failure is handled. */
function propSaveFailed(project: string, e: unknown): string {
  const why = redactSecrets(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300);
  console.error(`[prompit] could not save the Prop queue: ${why}`);
  const n = (propSaveFailing.get(project) ?? 0) + 1;
  propSaveFailing.set(project, n);
  if (n === 1) {
    try { loopAudit(project, "butler-save-failed", `the Prop's queue could not be written: ${why}. What was queued, scheduled or fired by a watcher since the last good save is not kept, and a schedule that fired may fire again`); } catch { /* the console has it */ }
    try { appendAlert("butler-save-failed", project, `the Prop's queue could not be saved (${why}): a task queued, scheduled or fired by a watcher since the last good save is not kept`, "warn"); } catch { /* the audit has it */ }
  }
  return why;
}

/** A save that landed after a streak of failures: the end of the streak, on record. */
function propSaveLanded(project: string): void {
  const n = propSaveFailing.get(project);
  if (n === undefined) return;
  propSaveFailing.delete(project);
  try { loopAudit(project, "butler-save-recovered", `the Prop's queue saved again, after ${n} save(s) that failed`); } catch { /* best effort */ }
}

/** Saves a Prop's queue. Answers null once it is on disk, or why it could not be written (v12.75, review g3 R2): it used to
 *  answer the same in both cases, so an endpoint reported a task queued that had not been saved, and a schedule that fired
 *  into a queue that could not be written fired again 30 seconds later. It never rejects: the chain every later save waits
 *  on stays whole, and the callers that can do nothing about a failure (`void saveProp(...)`) are not left with an
 *  unhandled rejection. The failure is audited and alerted here, so no caller has to remember to. */
export function saveProp(project: string, st: PropState): Promise<string | null> {
  // v12.69 (B24): the text is fixed at the call and readable at once through loadProp until it is on disk.
  const text = JSON.stringify(st, null, 2);
  propPending.set(project, text);
  const prev = propWrites.get(project) ?? Promise.resolve();
  const next = prev.then(async (): Promise<string | null> => {
    let tmp = "";
    try {
      const dir = loopDirFor(project);
      await Deno.mkdir(dir, { recursive: true });
      const target = propFile(project);
      tmp = target + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
      await Deno.writeTextFile(tmp, text);
      await Deno.rename(tmp, target);
    } catch (e) {
      if (tmp) { try { await Deno.remove(tmp); } catch { /* it was never made, or is gone */ } }
      return propSaveFailed(project, e);
    }
    propSaveLanded(project);
    return null;
  }).finally(() => { if (propPending.get(project) === text) propPending.delete(project); });
  propWrites.set(project, next.then(() => {}));
  return next;
}

/** Remove a Prop's state file (v12.69, B24): every save queued before this, the one already writing included, is let
 *  finish, and then the file goes, so nothing written for the Prop lands after it. It used to be deleted at once, and a
 *  save still on its way landed afterwards and brought the Prop back, queue and schedules included. */
export async function removePropFile(project: string): Promise<void> {
  propMarkRemoved(project);
  await (propWrites.get(project) ?? Promise.resolve());
  propSaveFailing.delete(project);
  try { Deno.removeSync(propFile(project)); } catch { /* no Prop, or already gone */ }
}

/** v12.38: every Prop save still in flight has landed. The scheduler waits on this before each tick
 *  (prompit_propdesk.ts requestSchedulerTick): a tick LOADS every Prop from disk, and a save is
 *  asynchronous, so a tick that loaded while an earlier tick's save was pending would queue onto the
 *  state before it and its own save would then lose that task. */
export function propWritesSettled(): Promise<void> {
  return Promise.all([...propWrites.values()]).then(() => {});
}

/** Every project that has a Prop, in registration order. */
export function propRoster(): { project: string; path: string; st: PropState }[] {
  const out: { project: string; path: string; st: PropState }[] = [];
  for (const [name, path] of Object.entries(state().projects)) {
    const st = loadProp(name);
    if (st) out.push({ project: name, path, st });
  }
  return out;
}

/** Files already reported as unreadable, so one bad record does not raise an
 *  alert on every listing. Bounded by the number of task records. */
export const reportedBadRecords = new Set<string>();

/** A record that will not parse: said once per file, in the audit log and as an alert (v11.33). */
function reportBadRecord(project: string, name: string, err: unknown): void {
  const key = project + "/" + name;
  if (reportedBadRecords.has(key)) return;
  reportedBadRecords.add(key);
  loopAudit(project, "task-record-unreadable", `${name}: ${redactSecrets(String(err))}`);
  appendAlert("task-record-unreadable", project, `${name} will not parse, so what that task did is no longer recorded`, "warn");
}

/** A short fingerprint of a finished task's WHOLE record (v11.34, wave two
 *  #18). Neither audit.log nor alerts.jsonl names anything about a task
 *  beyond its id and step count, so `touched`, `tokens`, `model`, `profile`,
 *  `snapshot`, `rules_sha256` and `seal` could all be edited afterward with
 *  nothing in the chained record to disagree. This does not chain or sign
 *  the record file itself — it stays a plain readable JSON file — but it
 *  puts a hash of the whole record into the tamper-evident audit chain at
 *  the moment the task finished, so a later edit to the file no longer
 *  matches the fingerprint the chain already committed to. */
export function taskRecordHash(rec: PropDone): string {
  return sha256HexSync(JSON.stringify(rec)).slice(0, 16);
}

/** v12.75 (review g3 R14): a task id as a number that can be a filename, or null. A plain whole number, nothing turned into
 *  one: the old filter kept the digits of whatever came, so 1.5 became 15 and -3 became 3, and the record of a different
 *  task was read, deleted or written over. A string is not a number here: every caller holds one. */
export function plainTaskId(id: unknown): number | null {
  return typeof id === "number" && Number.isSafeInteger(id) && id >= 0 ? id : null;
}

/** v12.75 (review g3 R4): the number a Prop made now gives its first task: one past the highest record on disk for this
 *  folder. A Prop removed and made again on the same folder started at 1 again, and its first tasks wrote over the records of
 *  the ones before, which are kept when a Prop is removed (what a Prop did to a project outlives it). */
export function nextTaskSeq(project: string): number {
  let top = 0;
  try {
    for (const e of Deno.readDirSync(propTasksDir(project))) {
      const m = e.isFile ? /^(\d+)\.json$/.exec(e.name) : null;
      const n = m ? Number(m[1]) : 0;
      if (Number.isSafeInteger(n) && n > top) top = n;
    }
  } catch { /* no tasks yet */ }
  return top + 1;
}

/** v12.75 (review g3 R13): how many touched paths a RUNNING task remembers, for the partner handover's question ("did this
 *  Prop write its partner's inbox?"). It was PROP_TOUCHED_MAX (300), the cap on what the task's record shows, and a file
 *  written after the 300th made PROMPIT add a second note beside the real one. A bound against a runaway, not a working limit:
 *  what goes past it is counted (`touched_over` in the record). */
export const PROP_TOUCHED_KEEP_MAX = 100_000;

/** v12.75 (review g3 R13): what a task's record keeps of the files it touched: the first PROP_TOUCHED_MAX, and how many it
 *  left out (`alsoOver` more are the ones the running task itself could not keep, PROP_TOUCHED_KEEP_MAX). */
export function touchedForRecord(all: string[], alsoOver = 0): { touched: string[]; over: number } {
  return all.length > PROP_TOUCHED_MAX
    ? { touched: all.slice(0, PROP_TOUCHED_MAX), over: all.length - PROP_TOUCHED_MAX + alsoOver }
    : { touched: all.slice(), over: alsoOver };
}

export function saveTaskRecord(project: string, rec: PropDone): void {
  const plain = plainTaskId(rec.id);
  const id = plain === null ? String(rec.id).slice(0, 40) : String(plain);
  try {
    // v12.75 (review g3 R14): refused, and said in the catch below, never written under another number.
    if (plain === null) throw new Error(`the task number ${id} is not a plain whole number`);
    const dir = propTasksDir(project);
    Deno.mkdirSync(dir, { recursive: true });
    // TEMP THEN RENAME (v11.33). This wrote straight onto the final path, so
    // a crash or a power cut mid-write left a half-written record — and
    // `listTaskRecords` swallowed the parse failure, so the only account of
    // what an unattended run did to real files disappeared with nothing said
    // anywhere. The id is a plain whole number before it becomes a filename:
    // generated here and nowhere else, but still a filename.
    const file = joinPath(dir, id + ".json");
    const tmp = file + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
    Deno.writeTextFileSync(tmp, JSON.stringify(rec, null, 2));
    // v12.75 (review g3 R4): a record already under this number is another life's (or an earlier write of this one), and the
    // account of what a task did is never written over: it is kept beside the new one, out of every listing (".prev"), and said.
    let aside = "";
    if (isFile(file)) {
      aside = joinPath(dir, `${id}.${Date.now()}-${crypto.randomUUID().slice(0, 6)}.prev`);
      try { Deno.renameSync(file, aside); }
      catch (e) { try { Deno.removeSync(tmp); } catch { /* best effort */ } throw e; }
      loopAudit(project, "task-record-kept", `task ${id}: a record with that number was already there, so it was kept as ${baseName(aside)} and not written over`);
    }
    try { Deno.renameSync(tmp, file); }
    catch (e) {
      try { Deno.removeSync(tmp); } catch { /* best effort */ }
      if (aside) { try { Deno.renameSync(aside, file); } catch { /* it stays where it was put, named in the audit */ } }
      throw e;
    }
    dropTaskSummary(file);
  } catch (e) {
    // ...AND A LOST RECORD IS NOT A CONSOLE LINE (v11.33). Under the shipped
    // hidden-window autostart task there is no console to read it in.
    console.error(`[prompit] could not write the Prop task record: ${e}`);
    loopAudit(project, "task-record-lost", `task ${id}: ${redactSecrets(String(e))}`);
    appendAlert("task-record-lost", project, `task ${id} finished but its record could not be written: ${e}`, "warn");
  }
}

/**
 * Delete one finished task's record. Returns false when there was nothing
 * there, so the endpoint can say "no such task" rather than reporting a
 * success for a file it never found.
 *
 * The id goes through the SAME two gates saveTaskRecord uses, in the same
 * order: a plain whole number (plainTaskId), then the resolved path checked to
 * be inside the tasks directory. It is generated by PROMPIT and arrives back over the wire,
 * so it is treated as something a caller chose.
 */
export function forgetTaskRecord(project: string, id: number): boolean {
  // v12.75 (review g3 R14): a plain whole number or nothing (plainTaskId), not the digits of whatever came.
  const plain = plainTaskId(id);
  if (plain === null) return false;
  const digits = String(plain);
  const dir = propTasksDir(project);
  const file = joinPath(dir, digits + ".json");
  if (!isInsideRoot(dir, file)) return false;
  try {
    Deno.removeSync(file);
    dropTaskSummary(file);
    return true;
  } catch { return false; }
}

/**
 * One finished task's record, read DIRECTLY by id rather than through
 * `listTaskRecords`'s windowed listing (v11.34, wave two #24). A Prop
 * with more than 500 finished tasks made every record outside that window
 * indistinguishable from one that was deleted or never written — a 404 for
 * a file sitting right there on disk, and nothing ever prunes the
 * directory, so this was guaranteed rather than hypothetical. Same two
 * gates `forgetTaskRecord` already uses, in the same order: a plain whole
 * number, then the resolved path checked to be inside the tasks directory.
 */
export function readTaskRecord(project: string, id: number): PropDone | null {
  // v12.75 (review g3 R14): a plain whole number or nothing (plainTaskId), not the digits of whatever came.
  const plain = plainTaskId(id);
  if (plain === null) return null;
  const digits = String(plain);
  const dir = propTasksDir(project);
  const file = joinPath(dir, digits + ".json");
  if (!isInsideRoot(dir, file)) return null;
  try { return JSON.parse(Deno.readTextFileSync(file)) as PropDone; }
  catch { return null; }
}

/** Every record for one Prop. Returns how many went, for the report. */
export function forgetAllTaskRecords(project: string): number {
  let n = 0;
  const dir = propTasksDir(project);
  try {
    // Collected first, then deleted: removing entries from a directory while
    // iterating it is not something to rely on across platforms.
    const names: string[] = [];
    for (const e of Deno.readDirSync(dir)) {
      if (e.isFile && /^\d+\.json$/.test(e.name)) names.push(e.name);
    }
    for (const name of names) {
      try { Deno.removeSync(joinPath(dir, name)); n++; } catch { /* already gone */ }
      dropTaskSummary(joinPath(dir, name));
    }
  } catch { /* no tasks yet */ }
  return n;
}

export function listTaskRecords(project: string, limit: number): PropDone[] {
  const out: PropDone[] = [];
  try {
    for (const e of Deno.readDirSync(propTasksDir(project))) {
      if (!e.isFile || !/^\d+\.json$/.test(e.name)) continue;
      try {
        const j = JSON.parse(Deno.readTextFileSync(joinPath(propTasksDir(project), e.name)));
        out.push(j as PropDone);
      } catch (err) {
        // One unreadable record must not hide the rest — but it must not be
        // SILENT either (v11.33). This catch was empty, so a torn record
        // simply stopped existing as far as every surface was concerned.
        // Reported once per file: a listing runs often and an alarm that
        // repeats on every poll is noise on the one channel that must stay
        // worth reading.
        reportBadRecord(project, e.name, err);
      }
    }
  } catch { /* no tasks yet */ }
  out.sort((a, b) => (b.finished || 0) - (a.finished || 0));
  return out.slice(0, Math.max(1, Math.min(500, limit)));
}

/** A finished task without its step trail (v12.69, P1): what the DONE list, TRANSCRIPTS and the morning report read.
 *  `stepCount` is the length of the trail it leaves out. */
export type TaskSummary = Omit<PropDone, "steps"> & { stepCount: number };

/** v12.69 (P1): each record's summary, kept while its file is as it was read (the same modification time and size), so
 *  a listing reads only what is new or changed. Every listing read and parsed every record, trail and all, on each page
 *  open and each task end, and the folder only grows: a record is the account of what a task did, so nothing prunes it.
 *  A record PROMPIT writes or deletes drops its entry at once (dropTaskSummary); the time and size catch a hand edit. */
const taskSummaries = new Map<string, { dir: string; mtime: number; size: number; sum: TaskSummary }>();
export function dropTaskSummary(file: string): void { taskSummaries.delete(file); }

export function listTaskSummaries(project: string, limit: number): TaskSummary[] {
  const dir = propTasksDir(project);
  const out: TaskSummary[] = [];
  const seen = new Set<string>();
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !/^\d+\.json$/.test(e.name)) continue;
      const file = joinPath(dir, e.name);
      seen.add(file);
      const st = statSafe(file);
      const mtime = st && st.mtime ? st.mtime.getTime() : null;
      const hit = taskSummaries.get(file);
      if (st && mtime !== null && hit && hit.mtime === mtime && hit.size === st.size) { out.push(hit.sum); continue; }
      try {
        const { steps, ...rest } = JSON.parse(Deno.readTextFileSync(file)) as PropDone;
        // Frozen: one summary is handed to every listing until its file changes, so no reader may change it.
        const sum: TaskSummary = Object.freeze({ ...rest, stepCount: Array.isArray(steps) ? steps.length : 0 });
        if (st && mtime !== null) taskSummaries.set(file, { dir, mtime, size: st.size, sum });
        else taskSummaries.delete(file);
        out.push(sum);
      } catch (err) {
        taskSummaries.delete(file);
        reportBadRecord(project, e.name, err);
      }
    }
  } catch { /* no tasks yet */ }
  for (const [k, v] of taskSummaries) if (v.dir === dir && !seen.has(k)) taskSummaries.delete(k);
  out.sort((a, b) => (b.finished || 0) - (a.finished || 0));
  return out.slice(0, Math.max(1, Math.min(500, limit)));
}
