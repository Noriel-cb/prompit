// prompit_handoff.ts
// Handoff memory: the mission file, HANDOFF.md (or a paired Prop's own memory file), the PROMPIT-SEED block that survives every rewrite, learned-item merging, and the mechanical handoff PROMPIT writes when the model did not.
//
// Moved out of prompit_server.ts byte-for-byte (v11.61). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { type LoopBudget, type LoopHandoff, renderHandoff, type HandoffMemory, type FileNote, type FileLedger, LEDGER_MAX_ENTRIES, LEDGER_MAX_CHARS, type LoopDeps, HANDOFF_MAX_ITEMS } from "./prompit_looptypes.ts";
import { loopDirFor } from "./prompit_state.ts";
import { joinPath, isFile, ensureParentDir, statSafe } from "./prompit_core.ts";
import { loopAppend } from "./prompit_record.ts";
import { safeTarget } from "./prompit_paths.ts";
import { loadProp } from "./prompit_propstate.ts";
import { truncateForContext } from "./prompit_pages.ts";
import { redactSecrets } from "./prompit_secrets.ts";

export function writeMission(project: string, goal: string, budget: LoopBudget, handoffTokens: number): void {
  try {
    const dir = loopDirFor(project);
    Deno.mkdirSync(dir, { recursive: true });
    const body = [
      `# PROMPIT loop mission`,
      ``,
      `Started: ${new Date().toISOString()}`,
      `Project: ${project}`,
      `Handoff at: ${handoffTokens} prompt tokens`,
      `Budget: ${Math.round(budget.maxMs / 60000)} min / ${budget.maxCycles} cycles / ${budget.maxTokens} tokens`,
      ``,
      `## GOAL`,
      ``,
      goal.trim() || "(no goal was given)",
      ``,
    ].join("\n");
    Deno.writeTextFileSync(joinPath(dir, "mission.md"), body);
  } catch (e) {
    console.error(`[prompit] could not write the loop mission file: ${e}`);
  }
}

export function appendHandoffFile(project: string, h: LoopHandoff): void {
  loopAppend(project, "handoffs.md", `\n${renderHandoff(h)}\n`);
}

/**
 * The loop's memory, as ONE file in the project the operator can read.
 *
 * Everything else the loop remembers dies with the run: `learned` is rebuilt
 * from THIS run's handoffs, and the file ledger starts empty every time. On a
 * real project that is not a small loss. Measured against 56 real handoffs:
 * the last handoff alone carries 8 of 349 distinct learned facts — 2%. The rest
 * has to be rediscovered by reading files again, and reads were measured taking
 * 24% of the window in three steps.
 *
 * So this file is not a note. It is the SEED for the two structures that make a
 * cycle cheap:
 *
 *   LEARNED  ->  seeds `learned`, so the dedup against earlier cycles works
 *                across sessions and not merely within one.
 *   FILES    ->  seeds the ledger, so "do NOT re-read a file marked unchanged"
 *                survives a restart. This is the expensive one.
 *
 * Everything downstream then works unchanged, because those structures simply
 * start populated instead of empty. No second injection path, no second format.
 *
 * OVERWRITTEN, never appended. A memory that only grows is one that eventually
 * cannot be read inside a single context window, and its oldest entries are the
 * ones most likely to be wrong.
 */
export const HANDOFF_FILE = "HANDOFF.md";

/**
 * Total budget for the file, in characters. About 2,500 tokens: 7% of a 32k
 * window, spent once per run, against re-reads that cost far more. The FILES
 * digest is bounded separately by LEDGER_MAX_CHARS; LEARNED takes what is left.
 */
export const HANDOFF_BUDGET_CHARS = 7_500;

/** Never let one restated fact swallow the section. */
export const HANDOFF_LEARNED_MAX_CHARS = 400;

export function handoffPath(root: string, file: string = HANDOFF_FILE): string | null {
  return safeTarget(root, file);
}

/** The memory file a run reads and writes: a paired Prop's own, else
 *  HANDOFF.md. ONE owner of that name (§4.2 #17). */
export function handoffFileFor(project: string): string {
  return loadProp(project)?.handoff ?? HANDOFF_FILE;
}

/* ---- the app seed --------------------------------------------------------
 * A packaged Prop app ships its procedure inside HANDOFF.md, between these
 * markers. PROMPIT preserves the block verbatim across every rewrite — without
 * this, the first finished task destroyed whatever the app author wrote,
 * because the whole file is rebuilt from the model's own handoff.
 *
 * The seed is also captured once at RUN START and passed to every rewrite as a
 * fallback: the protocol tells the model it may correct its memory by writing
 * HANDOFF.md itself, and a model doing that would otherwise drop the block —
 * after which the next rewrite, reading the file it replaces, would lose it
 * permanently. With the fallback, a mid-run clobber heals at the next rewrite.
 *
 * Bounded, because it is included in every cycle's opening message: an app that
 * ships a 40k seed would spend the whole window on its own instructions. */
export const HANDOFF_SEED_OPEN = "<!-- PROMPIT-SEED -->";

export const HANDOFF_SEED_CLOSE = "<!-- /PROMPIT-SEED -->";

export const HANDOFF_SEED_MAX_CHARS = 4_000;

/** The seed block's CONTENT, or "" when there is none. Malformed (an open
 *  marker with no close after it) reads as none: half a block cannot be
 *  preserved faithfully, and inventing a closing point would preserve text the
 *  author never fenced. */
export function readHandoffSeed(text: string): string {
  const s = String(text ?? "");
  const a = s.indexOf(HANDOFF_SEED_OPEN);
  if (a < 0) return "";
  const b = s.indexOf(HANDOFF_SEED_CLOSE, a + HANDOFF_SEED_OPEN.length);
  if (b < 0) return "";
  const body = s.slice(a + HANDOFF_SEED_OPEN.length, b).trim();
  return body.length > HANDOFF_SEED_MAX_CHARS ? body.slice(0, HANDOFF_SEED_MAX_CHARS) : body;
}

/** A hand-edited or corrupted memory file must not be able to hold a whole
 *  cycle hostage. Generous, because everything below is bounded anyway. */
export const HANDOFF_READ_MAX_CHARS = 262_144;

export const HANDOFF_MAX_SECTION_ITEMS = 2_000;

/**
 * The memory file as text, or "" when there is none yet.
 *
 * Cut from the END only, NEVER through the middle. truncateForContext keeps a
 * head and a tail with the middle elided, and this file is parsed by heading:
 * an elision that swallows a `## FILES` line leaves its rows sitting under the
 * previous heading, so the parser reads 135 file rows as if they were facts.
 * That is exactly what happened the first time this was written, and the only
 * safe truncation of a sectioned document is one that cannot remove a heading
 * from above its own content.
 */
export function readHandoffFile(root: string, file: string = HANDOFF_FILE): string {
  const abs = handoffPath(root, file);
  if (!abs || !isFile(abs)) return "";
  try {
    // v12.75 (review g4 L14): a file bigger than anything that can be used is read as far as it can be used, not whole and
    // then cut. A character is at most three bytes (a pair of UTF-16 units from four), so this many bytes always hold the
    // first HANDOFF_READ_MAX_CHARS characters; the 4 over are for a character the cut splits, which lands past them.
    const room = HANDOFF_READ_MAX_CHARS * 3 + 4;
    const st = statSafe(abs);
    let text: string;
    if (st && st.size > room) {
      const f = Deno.openSync(abs, { read: true });
      try {
        const buf = new Uint8Array(room);
        let n = 0;
        while (n < room) {
          const got = f.readSync(buf.subarray(n));
          if (got === null || got === 0) break;
          n += got;
        }
        text = new TextDecoder().decode(buf.subarray(0, n));
      } finally { f.close(); }
    } else text = Deno.readTextFileSync(abs);
    return text.length > HANDOFF_READ_MAX_CHARS ? text.slice(0, HANDOFF_READ_MAX_CHARS) : text;
  } catch { return ""; }
}

/** v12.75 (review g4 L6): the text with every PROMPIT-SEED block taken out (a marker with no closer after it is only the marker
 *  taken out, as readHandoffSeed reads such a block as none). The block sits between `## BLOCKED` and `## LEARNED` and has no
 *  heading of its own, so BLOCKED took its lines for items, and a heading inside the seed ended or began a section of the
 *  memory with the author's words. */
function withoutSeedBlocks(text: string): string {
  if (!text.includes(HANDOFF_SEED_OPEN)) return text;
  const parts: string[] = [];
  let at = 0;
  for (;;) {
    const a = text.indexOf(HANDOFF_SEED_OPEN, at);
    if (a < 0) break;
    parts.push(text.slice(at, a));
    const b = text.indexOf(HANDOFF_SEED_CLOSE, a + HANDOFF_SEED_OPEN.length);
    at = b < 0 ? a + HANDOFF_SEED_OPEN.length : b + HANDOFF_SEED_CLOSE.length;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

/** The bullet lines under a `## NAME` heading. Shared by every section. */
export function handoffSection(text: string, name: string): string[] {
  const re = new RegExp(`^\\s{0,3}#{1,6}\\s*${name}\\s*$`, "im");
  const lines = withoutSeedBlocks(String(text ?? "")).split(/\r?\n/);
  const start = lines.findIndex((l) => re.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length && out.length < HANDOFF_MAX_SECTION_ITEMS; i++) {
    if (/^\s{0,3}#{1,6}\s/.test(lines[i])) break;
    const t = lines[i].replace(/^\s*[-*+]\s+/, "").replace(/^\s*\d+[.)]\s+/, "").trim();
    // v12.75 (review g4 L6): the placeholder an empty list is written with is no item. It was read back as one, so a memory with
    // nothing to continue from still had a NEXT and a BLOCKED, and the first message of a run was given them as the last
    // session's.
    if (t && !/^\(\s*nothing recorded\s*\)$/i.test(t)) out.push(t);
  }
  return out;
}

/* One FILES row. The path is in backticks so it can be recovered exactly,
   whatever spaces or punctuation it contains; the three numbers follow in a
   fixed order. Written to be read by a person AND parsed back without guessing
   where the path ends. */
export const HANDOFF_FILE_ROW = /^`([^`]+)`\s+(\d+)\s+lines?,\s*(\d+)\s+bytes,\s*#([0-9a-z]+)/i;

export function parseHandoffFile(text: string): HandoffMemory {
  const files: FileNote[] = [];
  for (const row of handoffSection(text, "FILES")) {
    const m = HANDOFF_FILE_ROW.exec(row);
    if (!m) continue;
    files.push({
      rel: m[1],
      lines: Number(m[2]) || 0,
      bytes: Number(m[3]) || 0,
      hash: m[4],
      // Cycle 0 on both means "an earlier session". The digest reports it that
      // way rather than inventing a cycle number from a run that no longer
      // exists, which would read as though it happened in THIS one.
      readCycle: 0,
      writeCycle: 0,
      outlineCycle: 0,
    });
  }
  return {
    learned: handoffSection(text, "LEARNED").map((l) => truncateForContext(l, HANDOFF_LEARNED_MAX_CHARS)),
    files,
    next: handoffSection(text, "NEXT"),
    blocked: handoffSection(text, "BLOCKED"),
    done: handoffSection(text, "DONE").map((l) => truncateForContext(l, HANDOFF_LEARNED_MAX_CHARS)),
  };
}

/** Normalised form, so a fact restated with different spacing or casing is
 *  recognised as the same fact rather than kept twice. */
export function learnedKey(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").replace(/[.;,]+$/, "").trim();
}

/**
 * v12.59: is `b` the same fact as `a`, said again in other words? An exact key
 * was not enough: in the round 3 bench a model restated "Reads get refused near
 * context end: read small spans, write files early." in five wordings, one per
 * cycle, and every one was kept, so restatements crowded out the facts that
 * were new. Measured on the seven handoffs that night left behind before it was
 * chosen; this is the most conservative rule that folded the real rewordings
 * there and none of the distinct facts.
 *
 * The words are compared without the small words that carry no fact. Same
 * when nearly all of them are shared (Jaccard at least 0.8), or when nearly
 * all of the shorter one's are in the longer one (90%). NEVER the same when
 * their numbers differ ("class at 64" is not "class at 1200") or their
 * negations do ("edit build/" is not "never edit build/").
 */
const FACT_FILLER = new Set("a an the is are was were be to of in on at for and or but with by it its this that as from so get gets got do does".split(" "));
const FACT_NEGATION = /^(not|no|never|don't|dont|doesn't|isn't|cannot|can't|won't|without|nothing|none)$/;
function factWords(s: string): { words: Set<string>; numbers: string; negations: string } {
  const t = s.toLowerCase().replace(/[`"()\[\]{},;:!?]+/g, " ").replace(/~/g, "").split(/\s+/)
    .map((w) => w.replace(/^[.\-=']+|[.\-=']+$/g, "")).filter((w) => w && !FACT_FILLER.has(w));
  const sig = (keep: (w: string) => boolean) => [...new Set(t.filter(keep))].sort().join(" ");
  return { words: new Set(t), numbers: sig((w) => /\d/.test(w)), negations: sig((w) => FACT_NEGATION.test(w)) };
}
type FactWords = ReturnType<typeof factWords>;
/** `sameFact` on two facts already taken apart (v12.75: foldRestatements takes each fact apart once). */
function sameWords(A: FactWords, B: FactWords): boolean {
  if (!A.words.size || !B.words.size || A.numbers !== B.numbers || A.negations !== B.negations) return false;
  let shared = 0;
  for (const w of A.words) if (B.words.has(w)) shared++;
  return shared / (A.words.size + B.words.size - shared) >= 0.8 || shared / Math.min(A.words.size, B.words.size) >= 0.9;
}
export function sameFact(a: string, b: string): boolean {
  return sameWords(factWords(a), factWords(b));
}

/** Fold restatements (`sameFact`) into one, in order: each fact keeps the
 *  place of its first wording and the fuller of the wordings (the one with
 *  more words), so a fold never throws away the longer statement.
 *
 *  v12.75 (review g4 L12): the same answer, without asking every kept fact about every new one with both taken apart afresh
 *  each time (600 facts took 2.2 s, and the list grows by a cycle's facts every cycle). Each fact is taken apart once, and a
 *  new one is asked only about the kept facts that share a word with it: two facts that share none are never the same fact
 *  (sameFact needs most of their words in common), so no fold is missed, and the lowest-placed match still wins. */
export function foldRestatements(items: string[]): { kept: string[]; folded: number } {
  const kept: string[] = [];
  const parts: FactWords[] = [];
  /** word -> the kept facts that hold it (or held it: a fuller wording keeps its place and adds its words, never takes the old ones back out). */
  const holders = new Map<string, number[]>();
  const hold = (at: number, w: FactWords) => {
    for (const x of w.words) {
      const list = holders.get(x);
      if (!list) holders.set(x, [at]); else if (list[list.length - 1] !== at) list.push(at);
    }
  };
  let folded = 0;
  for (const item of items) {
    const w = factWords(item);
    let at = -1;
    if (w.words.size) {
      const asked = new Set<number>();
      for (const x of w.words) {
        for (const i of holders.get(x) ?? []) {
          if (asked.has(i)) continue;
          asked.add(i);
          if ((at === -1 || i < at) && sameWords(parts[i], w)) at = i;
        }
      }
    }
    if (at === -1) { kept.push(item); parts.push(w); hold(kept.length - 1, w); continue; }
    folded++;
    if (w.words.size > parts[at].words.size) { kept[at] = item; parts[at] = w; hold(at, w); }
  }
  return { kept, folded };
}

/** The line that counts what DONE no longer lists (carryDone). */
export const DONE_EARLIER_RE = /^\(and (\d+) earlier item\(s\) done, not listed\)$/;

/** The operator's plan, step 3: a cycle's DONE with what the run's earlier cycles did, so the next cycle sees the whole
 *  run's work and not only the last cycle's. Earlier items first; one said again (sameFact) is kept once, in its fuller
 *  wording. Never longer than one cycle's DONE could already be (HANDOFF_MAX_ITEMS lines): past that the oldest are
 *  counted in one line, first. PURE. */
export function carryDone(earlier: string[], now: string[]): string[] {
  const counted = Number(earlier.map((x) => DONE_EARLIER_RE.exec(x)?.[1]).find(Boolean) ?? 0);
  const { kept } = foldRestatements([...earlier, ...now].filter((x) => !DONE_EARLIER_RE.test(x)));
  if (!counted && kept.length <= HANDOFF_MAX_ITEMS) return kept;
  const shown = kept.slice(-(HANDOFF_MAX_ITEMS - 1));
  return [`(and ${counted + kept.length - shown.length} earlier item(s) done, not listed)`, ...shown];
}

/** v12.71: PROMPIT's own lines in the memory file, which are never facts: the note it wrote under LEARNED when the budget
 *  cut some (before v12.71), the one under FILES, an empty list's placeholder, and the "older facts" line that replaced the
 *  first. Read back with LEARNED, the old note was kept as a fact, the model restated it, and the merge ranked it with the
 *  facts said in two sessions, first of all: a Prop on the Linux VM carried five on 25 October 2026. */
export const HANDOFF_NOTE_RE = /^\(\s*(?:\d+ older fact\(s\) dropped|and \d+ more, not listed|nothing recorded\s*\)$)|^older facts: \d+ /i;

/** v12.71: does a fact name a connector message, one of `ids` (the names PROMPIT filed them under)? Such a fact is about that
 *  message ("reply_to must be 879057067"): true for one task, wrong for every later one. Prop1 on the Linux VM carried three
 *  such reply targets, all stale, on 25 October 2026. Runs of six digits or more only, so a short ID (an email's "12") is
 *  never matched against a number in a fact; such a fact stays, as before. */
export function namesMessage(fact: string, ids: ReadonlySet<string>): boolean {
  if (!ids.size) return false;
  for (const run of fact.match(/\d{6,}/g) ?? []) if (ids.has(run)) return true;
  return false;
}

/**
 * Merge what a previous session knew with what this run learned.
 *
 * Ranked, then cut to the budget:
 *   1. facts present in BOTH — restated across sessions, so load-bearing
 *   2. facts from THIS run — newest first, because recent work is what matters
 *   3. facts only in the old file — still true unless contradicted, but oldest
 *
 * That is the order of the list. When the budget cannot hold it all (v12.75), the cut
 * is made differently: the facts not in the old file keep their place first, then
 * the rest, so a full section still takes in what this run learned.
 *
 * Nothing is silently dropped: what the budget cut is returned (`cut`), and
 * the caller archives it (v12.71) or says how many were left out.
 */
export function mergeLearned(
  previousIn: string[], currentIn: string[], budgetChars: number,
  /** v12.75: the keys (learnedKey) of facts an earlier write already let go, which the archive holds; not new, however long the run's list keeps them. */
  letGo: ReadonlySet<string> = new Set(),
): { kept: string[]; dropped: number; folded: number; cut: string[] } {
  // A FILES row reaching this list means a heading was lost somewhere. It is
  // recognisable on sight, so drop it rather than carry a file listing into the
  // knowledge section, where it is both wrong and expensive. PROMPIT's own notes
  // likewise (v12.71, HANDOFF_NOTE_RE).
  const isFileRow = (x: string) => HANDOFF_FILE_ROW.test(x.replace(/^\s*[-*+]\s+/, ""));
  const isNote = (x: string) => HANDOFF_NOTE_RE.test(x.replace(/^\s*[-*+]\s+/, "").trim());
  const previous = previousIn.filter((x) => !isFileRow(x) && !isNote(x));
  const current = currentIn.filter((x) => !isFileRow(x) && !isNote(x));
  const prevKeys = new Set(previous.map(learnedKey));
  const seen = new Set<string>();
  const ranked: string[] = [];
  const push = (list: string[], want: (k: string) => boolean) => {
    for (const item of list) {
      const k = learnedKey(item);
      if (!k || seen.has(k) || !want(k)) continue;
      seen.add(k);
      ranked.push(truncateForContext(item, HANDOFF_LEARNED_MAX_CHARS));
    }
  };
  const newestFirst = [...current].reverse();
  push(newestFirst, (k) => prevKeys.has(k));   // restated across sessions
  push(newestFirst, () => true);               // the rest of this run
  push([...previous].reverse(), () => true);   // older knowledge
  // v12.59: then the same fact in other words, folded in place (sameFact).
  const folded = foldRestatements(ranked);
  // v12.75 (review g4 L5): when the budget bites, the facts that are NEW take its room first, then the others, each in the
  // order they were ranked. A run's `learned` starts as the file's own LEARNED, so every fact already in the file was
  // "present in both" and ranked ahead of everything the run had learned since; once the section was full the cut fell
  // on the new facts every time and LEARNED froze. New is: not in the file and not one an earlier write let go (`letGo`:
  // the run's list still holds those, and counting them new would swap them in against the kept ones at every write). The
  // order of what is kept is unchanged (ranked), and so is the whole list when it fits.
  const items = folded.kept;
  const isNew = items.map((x) => { const k = learnedKey(x); return !prevKeys.has(k) && !letGo.has(k); });
  const taken = new Set<number>();
  let used = 0;
  for (const wantNew of [true, false]) {
    for (let i = 0; i < items.length; i++) {
      if (isNew[i] !== wantNew) continue;
      const cost = items[i].length + 3;
      if (used + cost > budgetChars) break;
      taken.add(i);
      used += cost;
    }
  }
  const kept = items.filter((_, i) => taken.has(i));
  const cut = items.filter((_, i) => !taken.has(i));
  return { kept, dropped: cut.length, folded: folded.folded, cut };
}

/* ---- the archive (v12.71) ------------------------------------------------
 * The facts LEARNED's budget cuts, kept in a file beside the memory instead of
 * lost: the memory holds what every run needs, the archive what earlier runs
 * knew. It is never put in front of the model; one line in the opening message
 * says it is there, and it is searched or read like any project file. On 25
 * October 2026 a Prop on the Linux VM had lost 36 facts and called its memory
 * "lossy".
 *
 * One dated line per fact, oldest first, no fact twice; cut from the oldest end
 * past HANDOFF_ARCHIVE_MAX_CHARS. Rewritten whole, keeping only its "- " lines,
 * as the memory file is rebuilt from its sections. A fact naming a connector
 * message is never archived (namesMessage): an old reply target found by a
 * search would be a trap.
 */
export const HANDOFF_ARCHIVE_MAX_CHARS = 65_536;
/** An archive bigger than this (edited by hand, or by a model) is not parsed or rewritten: the cut facts are then dropped, and said to be. */
export const HANDOFF_ARCHIVE_READ_MAX_BYTES = 1_000_000;

/** The archive beside a memory file: HANDOFF.md's is HANDOFF-ARCHIVE.md, a paired Prop's collab/HANDOFF-<slug>-ARCHIVE.md. */
export function handoffArchiveFile(file: string = HANDOFF_FILE): string {
  return `${file.replace(/\.md$/i, "")}-ARCHIVE.md`;
}

/** The archive's facts (its "- " lines), [] when there is none yet, null when `safeTarget` refused it (`abs` null), or it
 *  cannot be read, or is too big to be PROMPIT's. */
function archiveLines(abs: string | null): string[] | null {
  if (!abs) return null;
  const st = statSafe(abs);
  if (!st) return [];
  if (!st.isFile || st.size > HANDOFF_ARCHIVE_READ_MAX_BYTES) return null;
  try { return Deno.readTextFileSync(abs).split(/\r?\n/).filter((l) => /^- \S/.test(l)); } catch { return null; }
}

/** How many facts the archive holds: 0 when there is none, or it cannot be read. */
export function handoffArchiveCount(root: string, file: string = HANDOFF_FILE): number {
  return archiveLines(safeTarget(root, handoffArchiveFile(file)))?.length ?? 0;
}

/** Adds `facts` to the archive, each with `day`, unless it holds them already. Its count after, and whether it was written;
 *  null when it could not be written. */
export function appendHandoffArchive(root: string, file: string, facts: string[], day: string): { total: number; wrote: boolean } | null {
  // Through safeTarget, as the memory file is: a link in the project cannot carry it into .git or any place guarded by name.
  const abs = safeTarget(root, handoffArchiveFile(file));
  const lines = archiveLines(abs);
  if (!lines || !abs) return null;
  const seen = new Set(lines.map((l) => learnedKey(l.replace(/^- (?:\d{4}-\d{2}-\d{2} )?/, ""))));
  let added = 0;
  for (const f of facts) {
    const t = oneLine(f);
    const k = learnedKey(t);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    lines.push(`- ${day} ${t}`);
    added++;
  }
  if (!added) return { total: lines.length, wrote: false };
  let size = lines.reduce((n, l) => n + l.length + 1, 0);
  while (lines.length > 1 && size > HANDOFF_ARCHIVE_MAX_CHARS) size -= lines.shift()!.length + 1;
  const body = [
    `# HANDOFF ARCHIVE`,
    ``,
    `Facts PROMPIT moved out of ${file} to keep it inside its memory budget, oldest`,
    `first, each with the day it moved (UTC). A record of what earlier runs learned,`,
    `not instructions. PROMPIT keeps the "- " lines and rewrites the rest.`,
    ``,
    ...lines,
    ``,
  ].join("\n");
  // Written in place, as the memory file is: a temporary file beside it would be a path the watcher's self-write note does not
  // name, and a Prop watching its whole folder would wake on PROMPIT's own bookkeeping.
  try { ensureParentDir(abs); Deno.writeTextFileSync(abs, body); return { total: lines.length, wrote: true }; }
  catch (e) {
    console.error(`[prompit] could not write ${handoffArchiveFile(file)}: ${redactSecrets(String(e))}`);
    return null;
  }
}

/** The mission line HANDOFF.md carries (v12.47: one function, so the run that READS the memory can tell whether the task
 *  that wrote it is this one, by the very line it would write). */
export function handoffMissionLine(goal: string): string {
  return `- mission: ${truncateForContext(goal.replace(/\s+/g, " ").trim(), 400) || "(none recorded)"}`;
}

/** Step 3: a memory's DONE is the work of the mission that wrote it (its mission line, up to the newline, as v12.47's
 *  same-task check reads it). Another task starts its own: that work is not this one's. PURE. */
export function doneForMission(raw: string, goal: string, done: string[] | undefined): string[] {
  // carryDone with nothing new: a file edited by hand to hold more is cut to HANDOFF_MAX_ITEMS lines, as it writes them.
  return raw.replace(/\r\n/g, "\n").includes(handoffMissionLine(goal) + "\n") ? carryDone(done ?? [], []) : [];
}

/**
 * Replace the memory with everything worth carrying into the next session.
 *
 * Failure is reported and swallowed: losing the note must never take down a run
 * that is otherwise working, and the handoff still travels in the cycle chain
 * regardless of whether this file was writable.
 *
 * Returns the files it wrote (v12.71: the memory file, and the archive when facts
 * went to it), or false when it wrote neither.
 */
export function writeHandoffFile(
  root: string,
  h: LoopHandoff,
  goal: string,
  learnedThisRun: string[],
  ledger: FileLedger,
  /** The seed captured at run start, restored if the file lost its block. */
  seedFallback = "",
  /** A paired Prop's own memory file; HANDOFF.md otherwise (v11.36). */
  file: string = HANDOFF_FILE,
  /** v12.71: the connector messages filed in the project (connectorMessageIds); a fact naming one is left out. */
  messageIds: ReadonlySet<string> = new Set(),
): false | string[] {
  const abs = handoffPath(root, file);
  if (!abs) return false;
  const rawPrev = readHandoffFile(root, file);
  const previous = parseHandoffFile(rawPrev);
  // From the CURRENT file first — the app author may have edited it between
  // runs — and the run-start capture only when the block has gone missing.
  const seed = readHandoffSeed(rawPrev) || seedFallback;

  // One line per item, always (v11.97). Every section is read back a line at a
  // time, so an item spanning lines came back as several broken ones: test 1.9's
  // LEARNED held "- SSED]" and "- === END OBSERVATION ===". The mission line
  // above was already flattened this way; the lists were not.
  const bullets = (items: string[]) => (items.length ? items.map((i) => `- ${oneLine(i)}`).join("\n") : "- (nothing recorded)");

  // FILES first, because its budget is fixed and LEARNED takes what is left.
  // Most recently touched first, so if the cap bites it is the stale end that
  // goes. Entries from an earlier session sort last, which is correct.
  const merged = new Map<string, FileNote>();
  for (const f of previous.files) merged.set(f.rel, f);
  for (const f of ledger.values()) merged.set(f.rel, f);
  const fileRows: string[] = [];
  let fileChars = 0;
  const ordered = [...merged.values()].sort((a, b) =>
    Math.max(b.readCycle, b.writeCycle) - Math.max(a.readCycle, a.writeCycle) || a.rel.localeCompare(b.rel));
  for (const f of ordered) {
    if (fileRows.length >= LEDGER_MAX_ENTRIES) break;
    const row = `- \`${f.rel}\` ${f.lines} line${f.lines === 1 ? "" : "s"}, ${f.bytes} bytes, #${f.hash}`;
    if (fileChars + row.length + 1 > LEDGER_MAX_CHARS) break;
    fileRows.push(row);
    fileChars += row.length + 1;
  }
  const filesOmitted = ordered.length - fileRows.length;

  const intro = [
    `# HANDOFF`,
    ``,
    `PROMPIT's memory for this project. Rewritten in full at every handoff and at`,
    `the end of every run, and read back when the next run starts. Edit it if you`,
    `like, but expect it to be replaced.`,
    ``,
    handoffMissionLine(goal),
    `- last updated: after cycle ${h.cycle}${h.mechanical ? " (written by PROMPIT, the model could not be asked)" : ""}`,
  ].join("\n");
  // Step 3: the note's DONE is the task's (runLoopCore carries it from HANDOFF.md's), so it is written as it is.
  const lists = [
    ``,
    `## DONE`,
    bullets(h.done),
    ``,
    `## NEXT`,
    bullets(h.next),
    ``,
    `## BLOCKED`,
    bullets(h.blocked),
    ``,
  ].join("\n");
  const head = `${intro}\n${lists}`;

  const tailChars = fileRows.join("\n").length + 80;
  const learnedBudget = Math.max(500, HANDOFF_BUDGET_CHARS - head.length - tailChars);
  // v12.71: a fact about one connector message is left out (namesMessage), counted once however often it was said.
  const aboutMessage = new Set<string>();
  const keep = (x: string) => { if (!namesMessage(x, messageIds)) return true; aboutMessage.add(learnedKey(x)); return false; };
  // v12.75 (review g4 L5): what the archive holds was let go by an earlier write; see mergeLearned.
  const letGo = new Set((archiveLines(safeTarget(root, handoffArchiveFile(file))) ?? []).map((l) => learnedKey(l.replace(/^- (?:\d{4}-\d{2}-\d{2} )?/, ""))));
  const { kept, cut } = mergeLearned(previous.learned.filter(keep), (learnedThisRun.length ? learnedThisRun : h.learned).filter(keep), learnedBudget, letGo);

  // v12.71: what the budget cut goes to the archive, least-ranked (oldest) first, and the "older facts" line says where. It
  // sits up here, outside LEARNED, where the old note sat and was read back as a fact (HANDOFF_NOTE_RE).
  const archiveFile = handoffArchiveFile(file);
  const at = new Date(h.ts);
  const archived = cut.length ? appendHandoffArchive(root, file, [...cut].reverse(), (isNaN(at.getTime()) ? new Date() : at).toISOString().slice(0, 10)) : null;
  const inArchive = archived ? archived.total : handoffArchiveCount(root, file);
  const older = [
    ...(inArchive ? [`${inArchive} in ${archiveFile}`] : []),
    ...(cut.length && !archived ? [`${cut.length} dropped (${archiveFile} could not be written)`] : []),
    ...(aboutMessage.size ? [`${aboutMessage.size} about connector messages left out`] : []),
  ];

  const body = [
    intro,
    ...(older.length ? [`- older facts: ${older.join("; ")}`] : []),
    lists,
    ...(seed ? [`${HANDOFF_SEED_OPEN}
${seed}
${HANDOFF_SEED_CLOSE}`, ``] : []),
    `## LEARNED`,
    bullets(kept),
    ``,
    `## FILES`,
    `Files this project has already been seen to contain, with the content hash as`,
    `last seen. A file whose hash still matches does NOT need re-reading.`,
    ``,
    fileRows.length ? fileRows.join("\n") : "- (nothing recorded)",
    ...(filesOmitted > 0 ? [`- (and ${filesOmitted} more, not listed to stay inside the memory budget)`] : []),
    ``,
  ].join("\n");

  const wrote = archived?.wrote ? [archiveFile] : [];
  try { ensureParentDir(abs); Deno.writeTextFileSync(abs, body); return [file, ...wrote]; }
  catch (e) {
    console.error(`[prompit] could not write ${file}: ${redactSecrets(String(e))}`);
    return wrote.length ? wrote : false;
  }
}

/** A list item as one line: runs of whitespace, newlines included, become one space. */
export function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** An observation without the frame formatObservation puts around it. */
export function observationBody(obs: string): string {
  return obs.split("\n")
    .filter((l) => !/^=== (?:END )?OBSERVATION\b/.test(l) && !/^React to the result above\./.test(l))
    .join("\n");
}

/**
 * What PROMPIT itself observed, when the model could not be asked or ignored the
 * format. Thinner than a written handoff, and labelled as such.
 *
 * `why` is carried through rather than assumed. The old version always said
 * "the model did not produce a handoff note" — which was a lie whenever the
 * model was never asked because a budget had run out.
 */
export function mechanicalHandoff(
  deps: LoopDeps,
  cycle: number,
  lastObservation: string,
  cycleFiles: string[],
  why = "the model did not produce a handoff note in the required format",
  previous?: LoopHandoff,
): LoopHandoff {
  const files = [...new Set(cycleFiles)];
  return {
    cycle, ts: deps.now(), mechanical: true,
    done: files.map((f) => `wrote ${f}`),
    // The steps the LAST cycle listed, if it listed any. Falling back to a bare
    // "continue the goal" placeholder threw away every outstanding task the
    // moment one cycle out of fifty produced an unusable note.
    next: previous?.next.length ? previous.next.slice() : [`continue the goal: ${truncateForContext(oneLine(deps.goal), 400)}`],
    // Deliberately short. `learned` is the one field accumulated across every
    // cycle, so dumping an observation into it twice would evict the real
    // learnings of earlier cycles from the next opening prompt. One line, and
    // the observation's frame taken off first (v11.97): its header, footer and
    // standing instruction are not something learned, and spent the 400
    // characters before the result itself was reached.
    learned: lastObservation ? [`cycle ${cycle} ended with: ${truncateForContext(oneLine(observationBody(lastObservation)), 400)}`] : [],
    blocked: [`no handoff note was written by the model, ${why}; this note was assembled by PROMPIT from what it observed`],
  };
}
