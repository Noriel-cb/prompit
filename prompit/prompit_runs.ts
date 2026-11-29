// prompit_runs.ts
// The run registry: which project is busy, who owns it, and how a claim is released. One map, keyed by chatKey, that every 'is this project running' question goes through, including a rollback restore's hold and STOP ALL.
//
// Moved out of prompit_server.ts byte-for-byte (v11.59). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { chatKey } from "./prompit_state.ts";

/** Stop the run holding this project, whoever owns it — the reload-survival
 *  counterpart of abortAllRuns (§4.1p): a reloaded page's own tabRuns cannot
 *  see a loop that outlived its old socket, but the project registry can. */
export function abortProjectRun(project: string): boolean {
  const r = projectRuns.get(chatKey(project));
  // Only an OPERATOR's loop. A Prop's run on the same project is not the
  // reloaded page's to kill — STOP ALL remains the deliberate way to reach it.
  if (!r || !r.opLoop) return false;
  try { r.abort(); } catch { /* already gone */ }
  return true;
}

/**
 * The newest run for each PROJECT, across every socket session.
 *
 * Two faults lived here, and together they produced the worst kind of bug: a
 * halted prompt reappearing several turns later and derailing a fresh run.
 *
 *  1. A superseded run still wrote its transcript. `runGeneration` saved in its
 *     `finally` unconditionally. If the newer run had already read the history
 *     — which it does at its very first step — the older run's save landed on
 *     top afterwards, and the stored conversation reverted to a state whose
 *     LAST user message was the halted one. The next run then read that back
 *     and worked on it.
 *  2. Superseding was per SESSION, not per project. `START_GEN` aborted only
 *     the previous run of the same tab on the same socket. Reload the page —
 *     which is exactly what one does after a HALT that seems slow — and the new
 *     page is a new session with an empty map, so the old run kept going:
 *     still generating against the single llama.cpp slot, still writing files,
 *     still about to save its transcript over the new one.
 *
 * A run now claims its project. Claiming aborts whatever held it before,
 * whatever session that belonged to, and only the holder may save.
 */
export interface ProjectRun {
  seq: number; name: string; abort: () => void;
  /** True while a ROLLBACK RESTORE holds the project rather than a generation
   *  (v11.50). It is here so `projectRunHeld` — which propPick already
   *  respects — covers the restore's full duration; it is excluded from
   *  `abortAllRuns` and `runningProjects` because STOP ALL cannot stop a
   *  restore and must not say it did. */
  restore?: boolean;
  /** True only for a LOOP the OPERATOR started. The ABORT fallback (§4.5l)
   *  may stop these — and nothing else: without the flag, closing a project
   *  tab could kill a PROP's task mid-run, which close never did. */
  opLoop?: boolean;
}

export const projectRuns = new Map<string, ProjectRun>();

export let runSeq = 0;

/** Is a generation in flight for this project, whoever started it?
 *
 *  One function so there is ONE place that knows how projectRuns is keyed.
 *  Every caller asking the map directly is a second place to get that wrong,
 *  and the Prop's "do not fight the operator for a project" guard was
 *  exactly that mistake: it asked with the project name and the map is keyed
 *  on the resolved root, so it silently never matched. */
export function projectRunHeld(project: string): boolean {
  return projectRuns.has(chatKey(project));
}

/** Is a ROLLBACK RESTORE holding this project? A generation started now would
 *  supersede the claim (claimProjectRun aborts the previous holder), so
 *  START_GEN asks this first and refuses before a run exists. */
export function restoreHeldFor(project: string): boolean {
  return projectRuns.get(chatKey(project))?.restore === true;
}

/** Hold the project for the length of a rollback restore, through the SAME map
 *  every other "is this project busy" question already goes through (§4.2 #17).
 *
 *  The restore endpoint checked `projectRunHeld || propBusy` ONCE, at the
 *  instant it was entered, and then awaited a capture and a restore that both
 *  yield the event loop once per file. Nothing was held across those awaits, so
 *  the 30-second Prop tick — or any of the four endpoints that wake one
 *  immediately — could pick a queued task for the SAME project and start
 *  writing into the tree the restore was replacing files in and deleting files
 *  from. Both operations then reported success over a tree that is neither the
 *  restored point nor the task's finished work. */
export function claimRestore(project: string): number {
  const key = chatKey(project);
  const seq = ++runSeq;
  projectRuns.set(key, { seq, name: project, abort: () => {}, restore: true });
  return seq;
}

export function claimProjectRun(project: string, controller: AbortController, opLoop = false): number {
  const key = chatKey(project);
  const prev = projectRuns.get(key);
  // Whatever was running for this project stops now. One project, one run.
  if (prev) { try { prev.abort(); } catch { /* already gone */ } }
  const seq = ++runSeq;
  projectRuns.set(key, { seq, name: project, abort: () => controller.abort(), opLoop });
  return seq;
}

/** Is this still the run that owns the project? A superseded run must not
 *  write the transcript, emit DONE, or otherwise speak for the project. */
export function ownsProjectRun(project: string, seq: number): boolean {
  return (projectRuns.get(chatKey(project))?.seq ?? -1) === seq;
}

/**
 * Release a claim by its SEQUENCE, which is what identifies it — not by
 * recomputing the key (v11.50).
 *
 * `chatKey` folds the project's registered PATH into the key, so forgetting
 * the project or REPOINTing it to another folder while a claim is held moves
 * the key out from under the holder. The lookup then missed, the entry was
 * never deleted, and `projectRunHeld` stayed true for that key for the life of
 * the process: every Prop task on that folder skipped for ever, with no run
 * to stop and nothing on any surface saying why. STOP ALL could not clear it
 * either — it iterates the map and aborts, and a restore's abort is a no-op
 * while a finished run's controller is already spent.
 *
 * `runSeq` is a monotonic process-global counter, so a seq names exactly one
 * claim wherever it ended up. The fast path is unchanged; the scan is the
 * fallback and runs only when the key has moved.
 */
export function releaseProjectRun(project: string, seq: number): void {
  const key = chatKey(project);
  if (projectRuns.get(key)?.seq === seq) { projectRuns.delete(key); return; }
  for (const [k, r] of projectRuns) {
    if (r.seq === seq) { projectRuns.delete(k); return; }
  }
}

/**
 * v12.64: the CHECK BEFORE LEAVING holds every new run while it works. Its sandbox legs run sandboxSelfTest, which
 * re-measures process-wide wall flags (Low label, Job Objects) that a running script's spawn reads; a run starting in
 * that window could spawn while a flag is down. So nothing starts while it is held: START_GEN refuses, a Prop's tick
 * picks nothing, a hall's /load is refused and the engine is not put to sleep. It is taken only while nothing runs,
 * dropped by its owner in a `finally`, and ends by itself at `until` should the owner never drop it, so a check that
 * died can never stop an unattended machine.
 */
let readyHoldUntil = 0;
export function readyHoldTake(ms: number): void { readyHoldUntil = Date.now() + Math.max(0, ms); }
export function readyHoldDrop(): void { readyHoldUntil = 0; }
export function readyHeld(): boolean { return Date.now() < readyHoldUntil; }

/**
 * Stop every run in the app, whoever started it and whichever session or
 * Prop owns it. `projectRuns` is the right hook and the only one: it holds
 * one abort per project ACROSS sessions (4.1p), so it reaches a Prop's
 * headless run and a run left behind by a page that has since been reloaded,
 * neither of which a socket's own tabRuns can see.
 *
 * Returns what it stopped, so the operator is told rather than left guessing
 * whether the button did anything.
 */
export function abortAllRuns(): string[] {
  const stopped: string[] = [];
  for (const run of projectRuns.values()) {
    // A restore is not a generation and cannot be aborted; saying it was
    // stopped would be a false claim on the one surface the operator presses
    // when they want everything to stop.
    if (run.restore) continue;
    stopped.push(run.name);
    try { run.abort(); } catch { /* already gone */ }
  }
  return stopped;
}

/** Which projects are generating right now. Named so a confirmation can say
 *  what it is about to interrupt instead of asking in the abstract. */
export function runningProjects(): string[] {
  return [...projectRuns.values()].filter((r) => !r.restore).map((r) => r.name);
}

/** The operator's own loops in flight (v12.69, B3): the only runs a closing socket leaves running
 *  (releaseSessionRuns), so the only ones a reconnecting page may still be showing as live. */
export function operatorLoopProjects(): string[] {
  return [...projectRuns.values()].filter((r) => r.opLoop && !r.restore).map((r) => r.name);
}
