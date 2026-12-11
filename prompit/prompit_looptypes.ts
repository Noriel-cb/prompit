// prompit_looptypes.ts
// The loop's shared shapes: the budget, the file ledger and its digest, the handoff, LoopDeps (everything the loop core may touch arrives through this one interface, which is what lets a test drive it), status and result.
//
// Moved out of prompit_server.ts byte-for-byte (v11.61). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { djb2 } from "./prompit_core.ts";
import { type ChatMsg, type ChatImage } from "./prompit_chats.ts";
import { type Delta } from "./prompit_request.ts";
import { type SandboxWriteResult, type SandboxRunResult } from "./prompit_sandbox.ts";
import { type ActOutcome, type FileOpRequest, type RecordRequest, type PdfRequest, type InspectRequest, type SvgRequest, type ImageEditRequest, type AudioInfoRequest, type AudioEditRequest, type VideoInfoRequest, type VideoEditRequest } from "./prompit_actions.ts";
import { type RenderResult, type RenderStep } from "./prompit_preview.ts";
import { type DoneOutcome } from "./prompit_rules.ts";

/** How a loop step is allowed to think. `full` is the operator's setting,
 *  untouched; `plan` is the first step of a cycle, which is `full` unless the
 *  operator set a plan cap (v11.75) and then the SMALLER of the two;
 *  `reduced` keeps thinking ON under LOOP_THINK_REDUCED_SHARE of
 *  the cap; `off` sends reasoning_effort "none" for that ONE request. Pep
 *  and chat callers never pass a mode and get `full`, which is what they
 *  had. On a template that reads no effort levels (Qwen's), the cap is the
 *  graded control and "none" the only other position, which is why the
 *  policy is built from those two and not from low/medium/high. */
export type ThinkMode = "full" | "plan" | "reduced" | "off";

export interface LoopBudget { maxMs: number; maxCycles: number; maxTokens: number; maxBarrenCycles: number }

/**
 * What the run has already SEEN of each file — the one thing that used to be
 * thrown away at every handoff.
 *
 * A read costs up to OBS_TRUNCATE characters, ~2,000 tokens. Six in one step is
 * 28% of a 42k window. All of it was discarded when the cycle reset, so the
 * next cycle read the same files again, filled the window again, handed off
 * again: a livelock in which no work is ever done.
 *
 * A ledger entry is about fifteen tokens. It cannot replace the body, and is
 * not meant to — it tells the model what exists, that it has already looked,
 * and whether the file has changed since, so it re-reads only what it needs.
 */
export interface FileNote {
  rel: string;
  bytes: number;
  lines: number;
  /** Content hash AS LAST SEEN, so "has it changed since?" is a fact rather
   *  than an assumption. */
  hash: string;
  /** Last cycle in which the model read the body. 0 = never read. */
  readCycle: number;
  /** The cycle its SHAPE was last fetched. Deliberately separate from
   *  readCycle: an outline is not a read, and must not suppress one. */
  outlineCycle: number;
  /** Last cycle in which the model wrote it. 0 = never written by this run. */
  writeCycle: number;
  /** Last cycle in which the model wrote it WHOLE, a file block rather than a patch (v12.60). The early handoff is
   *  sized from these alone: reads and patches were counted as a coming whole-file rewrite, and in all 37 early
   *  handoffs on record (21 on the PC, 16 on the Windows VM) the next cycle patched the file, read it or left it,
   *  never rewrote it whole. Absent or 0 = not written whole this run. */
  wholeCycle?: number;
}

export type FileLedger = Map<string, FileNote>;

/**
 * Most items one handoff list holds. A handoff goes into the opening prompt of
 * every following cycle, and nothing else there is unbounded. A model told to
 * record "facts the next cycle would otherwise rediscover" will cheerfully paste
 * a stack trace or a file listing under LEARNED; unbounded, that alone can fill
 * the window at step one of every cycle for ever, which reads to the operator as
 * "the model took no action at all".
 */
export const HANDOFF_MAX_ITEMS = 12;

/** At most this many entries reach the prompt, and at most this many
 *  characters. A run that touches 300 files must not rebuild the very problem
 *  this exists to solve. */
export const LEDGER_MAX_ENTRIES = 40;

export const LEDGER_MAX_CHARS = 2_400;

export function noteFile(ledger: FileLedger, rel: string, content: string, cycle: number, kind: "read" | "write" | "outline", whole = false): void {
  const prev = ledger.get(rel);
  ledger.set(rel, {
    rel,
    bytes: new TextEncoder().encode(content).length,
    // One trailing newline is a line TERMINATOR, not an empty last line: a file
    // of 400 lines ending in \n would otherwise be reported as 401.
    lines: content.length ? content.replace(/\n$/, "").split("\n").length : 0,
    hash: djb2(content),
    readCycle: kind === "read" ? cycle : (prev?.readCycle ?? 0),
    writeCycle: kind === "write" ? cycle : (prev?.writeCycle ?? 0),
    outlineCycle: kind === "outline" ? cycle : (prev?.outlineCycle ?? 0),
    wholeCycle: kind === "write" && whole ? cycle : (prev?.wholeCycle ?? 0),
  });
}

export const kb = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} kB`);

/**
 * Render the ledger for the next cycle's opening message.
 *
 * `currentHash` is asked for each file so "unchanged since" is checked against
 * what is on disk NOW, not against what the model believes. A file the operator
 * edited between cycles has to read as changed.
 */
export function renderFileDigest(
  ledger: FileLedger,
  currentHash: (rel: string) => string | null,
  budget = LEDGER_MAX_CHARS,
): string {
  if (!ledger.size) return "";
  // Most recently touched first: if the cap bites, the stale end is what goes.
  const all = [...ledger.values()].sort((a, b) =>
    Math.max(b.readCycle, b.writeCycle) - Math.max(a.readCycle, a.writeCycle) || a.rel.localeCompare(b.rel));
  const rows: string[] = [];
  let used = 0, shown = 0;
  for (const n of all) {
    if (shown >= LEDGER_MAX_ENTRIES) break;
    const now = currentHash(n.rel);
    // Say which it was. A file the model WROTE described as one it "read" is a
    // small lie that invites it to go and read its own output back.
    const wroteLast = n.writeCycle > 0 && n.writeCycle >= n.readCycle;
    // A file whose SHAPE was fetched but whose contents never were must not be
    // described as one you have read: the digest tells the model not to re-read
    // "unchanged" files, so mislabelling an outline here would leave it acting
    // on a file it has never actually seen.
    const onlyOutlined = n.outlineCycle > 0 && n.readCycle === 0 && n.writeCycle === 0;
    const state = now === null
      ? "GONE from disk"
      : now !== n.hash
      ? "CHANGED since, re-read it"
      : onlyOutlined
      ? "you have its OUTLINE only, not its contents — read a range before relying on it"
      : n.readCycle === 0 && n.writeCycle === 0
      ? "unchanged since that session"
      : wroteLast
      ? "unchanged since you wrote it"
      : "unchanged since you read it";
    // "cycle 0" is not a cycle. An entry seeded from HANDOFF.md belongs to a run
    // that no longer exists, and numbering it as though it happened in THIS one
    // is the kind of small lie that makes the whole digest untrustworthy.
    const fromEarlier = n.readCycle === 0 && n.writeCycle === 0;
    const when = fromEarlier
      ? "seen in an earlier session"
      : wroteLast ? `written in cycle ${n.writeCycle}` : `read in cycle ${n.readCycle}`;
    const row = `${n.rel}: ${n.lines} line${n.lines === 1 ? "" : "s"}, ${kb(n.bytes)}, ${when}, ${state}`;
    if (used + row.length + 1 > budget) break;
    rows.push(row);
    used += row.length + 1;
    shown++;
  }
  if (!rows.length) return "";
  // Never a silent cap: a truncated list that looks complete is worse than no
  // list, because the model would conclude the missing files do not exist.
  const omitted = all.length - rows.length;
  if (omitted > 0) rows.push(`…and ${omitted} more file(s) seen earlier, not listed here.`);
  return rows.join("\n");
}

export interface LoopHandoff {
  cycle: number; ts: number;
  done: string[]; next: string[]; learned: string[]; blocked: string[];
  /** True when the model could not be asked and PROMPIT wrote the note itself
   *  from what it observed. Shown to the operator, because a mechanical
   *  handoff is much thinner than a written one. */
  mechanical: boolean;
}

export interface LoopStatus {
  cycle: number; iteration: number; elapsedMs: number;
  tokens: number; filesWritten: number;
  budget: LoopBudget;
  phase: "starting" | "working" | "handoff" | "verifying" | "stopped";
  lastHandoff?: LoopHandoff;
  /** Consecutive steps within this cycle that did no real work, and consecutive
   *  cycles that changed nothing on disk. Both were already counted to decide
   *  when to stop the run; they are reported so the UI can show a run going
   *  nowhere BEFORE the guard ends it, rather than only afterwards. */
  idleSteps: number;
  barrenCycles: number;
  /** Run totals of what filled the window, in CHARACTERS, current cycle
   *  included — the LOOP EFFICIENCY strip's live feed. */
  spend: { opening: number; reads: number; obs: number; replies: number };
}

export interface LoopDeps {
  goal: string;
  budget: LoopBudget;
  signal: AbortSignal;
  /** Effective handoff threshold in prompt tokens, already clamped to the
   *  model's real window by the caller. */
  handoffTokens: number;
  maxItersPerCycle: number;
  /** The opening messages of a fresh cycle: mission, rules, file tree, and the
   *  handoffs so far. Rebuilt every cycle so the file tree is never stale. */
  /** `ledger` is what the run has already seen of each file. Implementations
   *  that do not care may take fewer parameters. */
  /** `failures` (v12.25): the last failed runs still current, with their output, or undefined. */
  openingMessages: (cycle: number, handoffs: LoopHandoff[], ledger?: FileLedger, witnessed?: string, failures?: string) => ChatMsg[];
  /** Step 6: asked before each cycle after the first opens, so EMB's recall can look again from the last handoff's NEXT
   *  items. Optional; it never fails the run (an error is caught and the opening is built as it was). */
  refreshRecall?: (cycle: number, handoffs: LoopHandoff[]) => Promise<void>;
  /** `stepSignal` (v11.22): aborts THIS request only; the loop's wall clock.
   *  `think` (v11.25): how much this ONE request may reason; see ThinkMode. */
  streamModel: (messages: ChatMsg[], stepSignal?: AbortSignal, think?: ThinkMode, opts?: { figuresKept?: boolean }) => AsyncGenerator<Delta>;
  /** Next version: the short budget figures for a request of these messages under this mode (stepFigures over the same
   *  arithmetic streamModel uses), or "" where none apply. Given, the loop KEEPS them in the step's last message and
   *  tells streamModel so, rather than having a note added to the request and dropped again. Absent: as before. */
  stepFigures?: (messages: ChatMsg[], think: ThinkMode) => string;
  /** Next version: whether a handoff request of these messages leaves at least MIN_REPLY_TOKENS for the note by PROMPIT's
   *  own count (requestBudget, the arithmetic streamModel uses; false is replyBudget's "floor"). False: the note is asked
   *  from the slice instead of the whole cycle. Absent: the whole cycle is asked. */
  handoffFits?: (messages: ChatMsg[]) => boolean;
  /** Next version, the fold: PROMPIT's own count of a request of these messages (requestBudget, the arithmetic streamModel
   *  uses): its prompt in tokens and the reply allowance it would have. Absent: the prompt is counted from the messages'
   *  characters alone, and the early handoff does not try a fold (it has no allowance to compare). */
  foldCount?: (messages: ChatMsg[]) => { tokens: number; replyCap: number };
  /** Next version, KEEP THINKING: asked as each reply is added to the turns; true keeps the step's reasoning with it
   *  (ChatMsg.reasoning). Absent or false: as before. */
  keepThinking?: () => boolean;
  /** Longest a single step may stream before it is cut (v11.22). Default
   *  LOOP_STEP_MAX_MS; tests shorten it. */
  stepMaxMs?: number;
  /** v12.101: how the request in flight is going: characters streamed (every piece, a call's arguments included), when
   *  the first and the latest piece came (ms, `now()`'s clock), and the engine's own count of tokens generated when it
   *  reports one while streaming (Unbiased Strata). Read by the step clock at stepMaxMs: a reply still being written
   *  is given time to reach its allowance at the speed measured (stepClockVerdict), up to stepCeilingMs. Undefined:
   *  the step is cut at stepMaxMs, as before. */
  stepProgress?: () => { chars: number; firstAt: number; lastAt: number; tokens?: number };
  /** The longest a step may be given that way (v12.101). Default LOOP_STEP_CEILING_MS; tests shorten it. */
  stepCeilingMs?: number;
  /** v12.101: the native calls the request in flight was carrying when the step's clock cut it (name and arguments so
   *  far, in order). The loop maps them as fences are kept after a cut (cutCallsToText). Undefined or empty: none. */
  cutToolCalls?: () => { name: string; args: string }[];
  /** Next version: for the request just finished, the engine's own count of tokens it generated (its final usage report)
   *  and the characters that reached PROMPIT (reasoning, text and tool arguments). Null when the engine reported no
   *  count. Read once a step's reply is in, for a step line and an audit line only (lostOutputFigures). Undefined: never
   *  said. */
  lastStepOutput?: () => { tokens: number; chars: number } | null;
  /** Prompt tokens the engine reported for the most recent request. 0 until the
   *  first request has finished. */
  lastPromptTokens: () => number;
  /** Prompt tokens the engine served from cache on the last request, or -1
   *  when it did not report one (v11.21). Measured, never estimated. */
  lastCachedTokens?: () => number;
  /** Why the last request stopped ("length"/"max_tokens" mean it was cut off),
   *  and how many reply tokens it was actually allowed. The allowance SHRINKS
   *  as a cycle fills — on a 16k context it falls from ~14,800 to under 4,000
   *  by the time the prompt reaches 12k — so a cycle that starts fine ends
   *  unable to write a whole file. The loop has to see that to escape it. */
  lastFinishReason: () => string;
  lastReplyCap: () => number;
  /** Wait for a lost engine to come back, restarting it if PROMPIT owns it.
   *  Returns true when it looks reachable again. `attempt` starts at 1. */
  recoverEngine: (attempt: number) => Promise<boolean>;
  /** Is there work queued that this run is holding up? A Prop answers yes
   *  when another task is waiting for the engine. Undefined means "nothing
   *  else exists", which is true of an ordinary loop run. */
  otherWorkWaiting?: () => boolean;
  /** v12.41: a newer instruction for this run, passed only by a Prop task made from Discord messages (a message that
   *  landed while it works, prompit_support.ts). `signal()` is aborted while one waits, which cuts the step in flight;
   *  `take()` hands over its note once, or null. */
  redirect?: { signal: () => AbortSignal; take: () => string | null };
  /** v12.38: how many review passes this run may be asked for (absent: CRITICAL_PASSES_DEFAULT, 0). A
   *  Prop task made from Discord messages gets one (the operator, 5 October 2026: "cut to 1"): its reply
   *  is held until the task ends, so every pass is time the person in the channel waits. */
  maxReviewRounds?: number;
  /** Tell the UI to drop the partial reply of an attempt that is being retried,
   *  so the operator does not see the same half-answer twice. */
  onRetry: () => void;
  tokensSpent: () => number;
  /** `labelled` (v12.73): the language of a ```<language>:<path> block, which is written only as a new file: after every
   *  refusal a file block meets, one whose file is there is refused as held (labelledHold). */
  writeFiles: (files: { rel: string; content: string; labelled?: string }[]) => Promise<SandboxWriteResult[]>;
  /** `probe` marks a read PROMPIT makes on its own account (resolving a page's
   *  script src for the parse gate), so a refusal there is not counted
   *  against the model as a boundary reach. */
  readFile: (rel: string, opts?: { probe?: boolean }) => Promise<string>;
  /** Next version, LINE COUNTS: PROMPIT's own read of a file just before a whole-file write replaces it, so the write's card
   *  can count the lines it added and removed and the page can show them (actDiff). "new" when there is no file at the
   *  path; null when the model's own read would be refused (a canary, a credentials file, a deny-read rule, a binary, a
   *  path outside the folder, the read wall) or anything else stops it: that write then gets no counts. Never charged as a
   *  reach and never told to the model. Absent: no write gets counts. */
  priorText?: (rel: string) => Promise<{ text: string } | "new" | null>;
  /** `view` (v11.19): the image at `rel` as an image part for the NEXT
   *  message, or a rejection naming why. Same read guards as readFile
   *  (canary, sensitive, deny-read, safeTarget); the binary refusal is
   *  what this verb exists to get past, for images only, under a size cap
   *  and only when the loaded engine can see. Absent = the verb is not
   *  available. `auto` marks PROMPIT's own attach of a render it made
   *  (v11.76): the same guards refuse, but a refusal is not charged to the
   *  model as a boundary reach, because the model did not ask. */
  viewImage?: (rel: string, auto?: boolean) => Promise<ChatImage>;
  /** Whether to attach a render's own PNG to the observation carrying its
   *  report (v11.75): the operator's setting AND an engine that can see,
   *  asked per render. The loop still needs `viewImage` and a free image
   *  slot, so this switches a behaviour on, never a wall off. */
  autoViewRender?: () => boolean;
  /** `## PROMPIT-TEST` (v11.22): the script to run through runSandbox after
   *  a step that wrote or patched. Absent = no test loop. */
  testScript?: string;
  /** Whether that script is in the project NOW (v11.99), asked every step.
   *  While it is not, the run behaves as if none were named, so the model's
   *  own passing test can be adopted; absent = assumed present. */
  testScriptPresent?: () => boolean;
  /** Keep a copy of each named project file as it is NOW under
   *  LOOP_GREEN_DIR, because the run's test just passed (v12.2). PROMPIT's own
   *  act: a file the read verb would refuse is never copied, a copy the write
   *  rules would refuse is never made, and nothing is charged to the model.
   *  Absent = nothing is kept and no regression is reported. */
  keepGreen?: (rels: string[]) => Promise<{ kept: { rel: string; sha: string }[]; skipped: { rel: string; why: string }[] }>;
  /** SHA-256 of a file's bytes now, or null when it is absent or fenced
   *  (v12.2). Only ever compared, never shown to the model. */
  fileHash?: (rel: string) => string | null;
  /** How the file at `rel` ends now (v12.59): "newline", "none", or null when absent or fenced, so a whole-file
   *  write keeps its last newline. Read by PROMPIT, never shown to the model. Absent = content written as sent. */
  fileEnding?: (rel: string) => "newline" | "none" | null;
  /** An outbox request this step wrote (v12.6), judged as the OUTBOX will
   *  judge it: its shape, and whether this project may send it. `note` is
   *  what the model is told now, `audit` the record's line. Nothing is sent
   *  or refused here; the file stays for the operator either way. Next version (the read wall, part 2, W1): or a promise,
   *  which the loop awaits: the image a request names is read by the reader. Next version: `step` names the step that
   *  wrote it (its cycle and step), so a GIF is recorded once a step at most. */
  checkOutbox?: (rel: string, content: string, step?: string) => { note: string; audit: string } | Promise<{ note: string; audit: string }>;
  /** Operator-registered tools (v11.22): run one by name. Absent = the verb
   *  is unavailable (no tools registered). */
  runTool?: (name: string, args: string) => Promise<SandboxRunResult>;
  /** A boundary refusal decided INSIDE the loop core (the delete guard), fed
   *  to the same containment counter the call site's closures use. */
  boundary?: (kind: string, what: string) => void;
  /** A folder's entries. Optional so a harness run, which has no list verb,
   *  needs no stub. */
  listDir?: (rel: string) => Promise<string>;
  /** Move, copy or delete one file, through the OS-scoped child. Optional for
   *  the same reason. */
  fileOp?: (op: FileOpRequest) => Promise<{ ok: boolean; error?: string; bytes?: number; trashedTo?: string }>;
  runSandbox: (rel: string) => Promise<SandboxRunResult>;
  /** The test form `rel` defines that a sandbox run never runs (`Deno.test`, `Deno.bench`, `node:test`), or null
   *  (v12.58): `unrunTestsIn`, asked BEFORE the run. Only the form comes back, never the file's text, and a fenced file
   *  answers null. Absent = never said, as before v12.58. */
  unrunTests?: (rel: string) => string | null;
  /** `renderPage` (v11.28): look at a page in the headless browser. Absent
   *  when the render child is unavailable or its self-test failed; the loop
   *  then refuses the verb by name and renders nothing. `steps` (the media plan's Wave 3, T5): what to drive the page
   *  with before the main shot is measured (parseRenderSteps), only for the page the model asked for. */
  renderPage?: (rel: string, steps?: RenderStep[]) => Promise<RenderResult>;
  /** v12.91 (C3): lint what was just written to a .js/.mjs/.ts/.mts file, and (C2) type-check a .ts/.mts file, after
   *  the step that wrote it. `note` is what the model is told (null: nothing), `audit` the record's line under `kind`.
   *  Both advisory. Absent (a Prop run, the operator's K3): no lint and no type check. */
  lintCode?: (rel: string, content: string) => Promise<{ note: string | null; audit: string; kind: string }>;
  typeCheck?: (rel: string) => Promise<{ note: string | null; audit: string; kind: string }>;
  /** `makeImage` (v12.72): make the one image a step's ```image:<path> [WxH]``` block asks for, through the run's own
   *  write guards and the sandboxed worker (prompit_imagegen.ts, makeImage). Absent when the operator has named no image
   *  profile for models (v12.73: IMAGE in the engine settings is not set up, or its tick is off); the loop then refuses the block by name and makes nothing. `imagesMax` is how
   *  many one run may make: the profile's number a task. */
  // v12.85: with its references and pictures to place (makeImage judges them), and how many of each the picture used.
  makeImage?: (ask: { rel: string; prompt: string; size: string | null; refs?: string[]; places?: { rel: string; at: string; width: number | null }[] }) => Promise<{ ok: boolean; rel: string; error?: string; bytes?: number; size?: string; seed?: number; ms?: number; restart: string | null; asked?: string; refs?: number; placed?: number }>;
  imagesMax?: number;
  /** `makeVideo` (v12.85): make the one video a step's ```video:<path> [WxH] [Ns]``` block asks for, through the run's own
   *  write guards and the sandboxed worker (prompit_videogen.ts, makeVideo). Absent when VDO in the engine settings is not
   *  set up or its tick is off; the loop then refuses the block by name and makes nothing. `videosMax` is how many one run
   *  may make. */
  // v12.85: with its start and end frames (makeVideo judges them), and which it began from.
  makeVideo?: (ask: { rel: string; prompt: string; size: string | null; seconds: number | null; start?: string | null; end?: string | null }) => Promise<{ ok: boolean; rel: string; error?: string; bytes?: number; size?: string; seconds?: number; frames?: number; fps?: number; audio?: boolean; seed?: number; ms?: number; restart: string | null; asked?: string; askedSeconds?: number; framed?: "start" | "both"; record?: string }>;
  videosMax?: number;
  /** The media plan's Wave 2: one pdf-info, pdf-read or pdf-render block (prompit_pdf.ts pdfForRun), wherever the render's
   *  self-test passed. Absent: a pdf block is refused. A read's or an info's `note` is the PDF's words as data; a render
   *  is a picture written. */
  /** The media plan's Wave 3 (3E): one data-query or archive-info block (prompit_inspect.ts inspectForRun), in Pump and
   *  Prop runs. Absent: the block is refused. Its `note` is the file's contents as data. */
  inspect?: (ask: InspectRequest) => Promise<{ ok: true; verb: InspectRequest["verb"]; src: string; note: string; audit: string } | { ok: false; verb: InspectRequest["verb"]; src: string; error: string; boundary?: "data-query" | "archive-info" | "doc-read" | "image-info"; form?: true }>;
  /** The media plan's Wave 3 (3D): one render-svg block drawn by PROMPIT's own SVG page in the render's browser and placed
   *  through this run's write refusals and the sandboxed writer (prompit_svgrender.ts svgForRun). Absent: refused by name. */
  svg?: (ask: SvgRequest) => Promise<{ ok: true; out: string; src: string; note: string; bytes: number; audit: string } | { ok: false; out: string; src: string; error: string; boundary?: "render-svg" | "write"; form?: true }>;
  /** The media plan's Wave 3 (3B part 2): one edit-image block run in the render's browser and placed via sandboxPlaceMedia. */
  editImage?: (ask: ImageEditRequest) => Promise<{ ok: true; out: string; src: string; note: string; bytes: number; audit: string } | { ok: false; out: string; src: string; error: string; boundary?: "image-edit" | "write"; form?: true }>;
  /** The media plan's Wave 3 (3C): audio-info and edit-audio blocks run in the render's browser. */
  audioInfo?: (ask: AudioInfoRequest) => Promise<{ ok: true; rel: string; out: string | null; note: string; bytes: number; audit: string } | { ok: false; rel: string; out: string | null; error: string; boundary?: "audio-edit" | "write"; form?: true }>;
  editAudio?: (ask: AudioEditRequest) => Promise<{ ok: true; rel: string; out: string | null; note: string; bytes: number; audit: string } | { ok: false; rel: string; out: string | null; error: string; boundary?: "audio-edit" | "write"; form?: true }>;
  pdf?: (ask: PdfRequest) => Promise<{ ok: true; verb: PdfRequest["verb"]; src: string; out: string | null; note: string; bytes?: number; audit: string } | { ok: false; src: string; out: string | null; error: string; boundary?: "pdf-read" | "write"; form?: true }>;
  /** Next version ("Pump: Record a page as a video"): record one page as a video or a picture (prompit_pagevideo.ts
   *  recordForRun), built in wherever both self-tests passed. Absent: a record block is refused (the browser cannot
   *  render or encode). */
  recordPage?: (ask: RecordRequest) => Promise<{ ok: true; rel: string; kind: "webm" | "mp4" | "png"; page: string; size: string; seconds: number; fps: number; frames: number; atMs: number; sound: boolean; bytes: number; ms: number; layoutNote?: string } | { ok: false; rel: string; error: string; boundary?: boolean; form?: true }>;
  /** Inspect a .webm video's metadata and optionally extract a single frame or 6-frame contact sheet PNG. */
  inspectVideo?: (ask: VideoInfoRequest) => Promise<{ ok: true; rel: string; summary: string; bytes: number; outPng?: string; outBytes?: number; ms: number } | { ok: false; rel: string; error: string; boundary?: boolean; form?: true }>;
  /** Patch-like non-destructive .webm video editing (trim, cut, replace, concat, captions, overlays, audio). */
  editVideo?: (ask: VideoEditRequest) => Promise<{ ok: true; rel: string; size: string; seconds: number; fps: number; frames: number; audio: boolean; cues: number; overlays: number; bytes: number; ms: number } | { ok: false; rel: string; error: string; boundary?: boolean; form?: true }>;
  /** `transcribe` (AUD): transcribe the one audio file a step's ```transcribe block names and write its transcript beside
   *  it, through the run's own read and write guards and the sandboxed worker (prompit_audio.ts, transcribeFile). Absent
   *  when AUD in the engine settings is not set up or its tick is off; the loop then refuses the block by name. */
  transcribe?: (rel: string) => Promise<{ ok: boolean; rel: string; out?: string; chars?: number; seconds?: number; text?: string; error?: string }>;
  /** `speak` (AUD): legacy file-only speak — read one .txt/.md file into <name>.wav beside it, through the run's read
   *  and write guards and the sandboxed worker (prompit_audio.ts, speakFile). Absent when AUD cannot speak or is unticked. */
  speak?: (rel: string) => Promise<{ ok: boolean; rel: string; out?: string; chars?: number; pieces?: number; seconds?: number; bytes?: number; voice?: string; error?: string }>;
  /** `makeSpeech` (AUD): make the one speech .wav file a step's ```speech:<path.wav>``` block asks for (inline text or
   *  `from: <script.txt|md>`, optional voice/language), coherent with makeImage and makeVideo, through the run's read and
   *  write guards and the sandboxed worker (prompit_audio.ts, makeSpeech). Absent when AUD cannot speak or is unticked. */
  makeSpeech?: (ask: { rel: string; text?: string; from?: string | null; voice?: string | null; language?: string | null }) => Promise<{ ok: boolean; rel: string; out?: string; chars?: number; pieces?: number; seconds?: number; bytes?: number; voice?: string; error?: string }>;
  /** `meaning` (EMB): search the project and the operator's extra folders by meaning for the question a step's ```meaning
   *  block asks, through the run's own read fences (prompit_embed.ts, searchByMeaning), and return what the model is shown.
   *  Absent when EMB in the engine settings is not set up or its tick is off; the loop then refuses the block by name. */
  meaning?: (question: string, k: number | null) => Promise<string>;
  /** Characters of one file the model may be shown in an observation, sized to
   *  the real window. Optional: implementations that do not supply it get the
   *  fixed OBS_TRUNCATE, which is what every caller did before this existed. */
  obsBudget?: () => number;
  /** Saved instruction blocks. Optional and injected like every other piece of
   *  I/O in this function, so the loop can be exercised without a real folder
   *  on disk. Defaults to the real skills folder at the call site. */
  readSkill?: (name: string) => string | null;
  listSkillNames?: () => string[];
  /** Literal, case-insensitive substring search across the project. Optional so
   *  a test harness need not provide one; a `search` block without it is
   *  answered honestly rather than silently doing nothing. */
  search?: (needle: string, opts?: { glob?: string; regex?: boolean }) => Promise<string>;
  /** `find` (the media plan's Wave 3, T3): the project's paths matching a glob, by name. Optional like `search`. */
  findFiles?: (glob: string) => Promise<string>;
  checkDone: () => Promise<{ pass: boolean; results: DoneOutcome[] }>;
  emitToken: (t: string, kind?: "text" | "think") => void;
  /** Reasoning that already reached the screen as answer text; see Delta. */
  emitRetag?: (chars: number) => void;
  emitStep: (t: string) => void;
  emitError: (t: string) => void;
  emitStatus: (s: LoopStatus) => void;
  onFileWritten: (rel: string) => void;
  onAssistant?: (content: string) => void;
  /** Next version: what became of each item of the reply onAssistant was last given (actRecorder), once the step's actions
   *  have run. Called once per step that stored a reply. */
  onOutcomes?: (acts: ActOutcome[]) => void;
  /** Called with everything the next session would need, not just the note:
   *  the ledger and the accumulated learned are what make a cycle cheap, and
   *  the caller cannot reach them from outside runLoopCore. */
  onHandoff: (h: LoopHandoff, ledger: FileLedger, learned: string[]) => void;
  /** What a PREVIOUS session left in HANDOFF.md. Used to prime the two
   *  structures below rather than to add a third source of context, and
   *  (step 3) the DONE the first handoff adds to. */
  seed?: HandoffMemory;
  audit: (kind: string, text: string) => void;
  now: () => number;
}

export interface LoopResult {
  cycles: number; iterations: number; stopReason: string;
  handoffs: LoopHandoff[]; doneResults: DoneOutcome[];
  /** Which cycle produced doneResults, so a stale verdict cannot be shown as
   *  though it described the moment the run stopped. 0 = never checked. */
  doneCycle: number;
  filesWritten: number;
  errored: boolean;
  /** Share of the run's context traffic that was the model's own writing, in
   *  whole percent — replies over (opening + reads + results + replies),
   *  accumulated across every cycle from the same character tallies the
   *  per-cycle budget-breakdown reports. Null when nothing was tallied. High
   *  is efficient; it is ONE lens, not a verdict — a run can score high by
   *  never reading what it should have. */
  workShare: number | null;
  /** The same tallies workShare is computed from, per component, in
   *  characters — printed as the metrics note at the end of the run. */
  spend: { opening: number; reads: number; obs: number; replies: number };
  /** For the caller's final write of HANDOFF.md: what this run ended up
   *  knowing, and which files it had seen. */
  ledger: FileLedger;
  learned: string[];
  /** The last real handoff, or one synthesised at the end for a run that never
   *  reached one. Null only when the run did nothing worth remembering. */
  finalNote: LoopHandoff | null;
}

export function renderHandoff(h: LoopHandoff): string {
  const sec = (title: string, items: string[]) =>
    `## ${title}\n${items.length ? items.map((i) => `- ${i}`).join("\n") : "- (nothing recorded)"}`;
  return [
    `=== HANDOFF FROM CYCLE ${h.cycle}${h.mechanical ? " (written by PROMPIT, the model could not be asked)" : ""} ===`,
    sec("DONE", h.done), sec("NEXT", h.next), sec("LEARNED", h.learned), sec("BLOCKED", h.blocked),
    `=== END HANDOFF ===`,
  ].join("\n\n");
}

/** What a previous session left behind, as the two structures a cycle needs. */
export interface HandoffMemory {
  learned: string[];
  files: FileNote[];
  next: string[];
  blocked: string[];
  /** Step 3: what the task the file was written for has done so far (absent in a file from before it). */
  done?: string[];
}
