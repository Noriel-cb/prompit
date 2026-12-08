// prompit_chats.ts
// Chat memory. One transcript per project beside the server, never inside a project: load (an unreadable one is moved aside, never silently replaced), normalizeTranscript (the single gate), the serialised atomic save, clear and its generation counter, the chats home and each chat's own work folder, saved sessions and their caps, the settings log, and usage totals.
//
// Moved out of prompit_server.ts byte-for-byte (v11.59). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { modelContextTokens, MIN_REPLY_TOKENS, CTX_SAFETY_TOKENS, STRATA_OWN_DECODING } from "./prompit_engine.ts";
import { joinPath, isFile, readTextCapped, SEP, exists, writeFileAtomic, isDir, normAbs } from "./prompit_core.ts";
import { CHAT_DIR, userProfileDir } from "./prompit_config.ts";
import { storeKeyFor, chatKey, state, mutateState, projectRoot, STRATA_PROVIDER, VLLM_PROVIDER, type KvChoice, KV_CHOICES, isKvChoice } from "./prompit_state.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { loopAudit } from "./prompit_record.ts";
import { loadProp } from "./prompit_propstate.ts";
import { projectRootRefusal, previewOriginFor } from "./prompit_preview.ts";
import { json } from "./prompit_wire.ts";
import { writeRefusedReason, safeTarget } from "./prompit_paths.ts";
import { cleanActOutcomes, recleanActOutcomes, type ActOutcome } from "./prompit_actions.ts";

// --- Engine request building ------------------------------------------------
export interface ChatImage { mime: string; b64: string }

export interface ChatMsg {
  /** "note" is PROMPIT's own voice made PERSISTENT: stored in the transcript
   *  and rendered in the export, but NEVER sent to the model (buildRequest
   *  filters it — a mid-transcript system-ish turn breaks Qwen's template and
   *  wastes context). Today it carries the loop-efficiency metrics line. */
  role: "user" | "assistant" | "note";
  content: string;
  /** Attached images, forwarded to whichever provider supports vision. */
  images?: ChatImage[];
  /** Wall-clock stamp, for the transcript only. */
  ts?: number;
  /** Where each REPLY begins in `content`, when one stored turn holds several
   *  (v11.99). A Pump run stores every step's reply as one assistant turn
   *  (normalizeTranscript merges them), while the server parsed each reply on
   *  its own. Without the offsets the chat read them as one text, so a block
   *  one step cut off swallowed every fence after it: test 1.9's chat showed
   *  everything after cycle 4 inside one "cut off" card. Display only: no
   *  request builder sends it (each maps role and content alone). */
  parts?: number[];
  /** The Prop task this turn belongs to (v12.64): its id and when it started, which together name one task record
   *  (an id alone repeats after a Prop is removed and made again). TRANSCRIPTS reads its time, tokens and outcome from
   *  that record instead of guessing the task from the clock. Display only, like `parts`. */
  task?: { id: number; started: number };
  /** Next version: what became of each action item of each reply in this turn (actRecorder), one list per reply, in the
   *  order of `parts` (one list when there are no parts). Display only, like `parts`: the chat draws each block's card from
   *  it after a reload as it did live. */
  acts?: ActOutcome[][];
  /** Next version, KEEP THINKING: a Pump step's reasoning, kept with its reply in the loop's own turns and sent back as
   *  `reasoning_content` (buildRequest). Set only where the switch is on and the template keeps earlier thinking; never
   *  stored on disk, never shown. */
  reasoning?: string;
  /** Next version: a Pep turn's budget figures, as stepFigures (prompit_request.ts) writes them, without brackets. Worked
   *  out once, before the turn's first request, and sent at the end of its text on that request and on every later one
   *  (buildRequest), so a follow-up starts byte for byte as the request before it and the engine's prompt cache matches.
   *  A user turn only. Stored with the turn, kept only in STEP_FIGURES_SHAPE wherever it is read back, never shown
   *  (chatForPage). */
  figures?: string;
  /** Next version, PEP COMPACT AT: on a note only, the summary the model wrote of the turns before it, how many turns it
   *  stands for and the files PROMPIT's record says were written in them (prompit_pep.ts, pepCompactPlan). The note's
   *  place in the chat marks the cut. Never sent as a turn; Pep's copy opens its first turn after it with it. */
  compact?: ChatCompact;
  /** Next version ("Pep: Patch, move, copy and delete"): on a user turn only, the line that tells the model what of its
   *  reply before did NOT land (prompit_pep.ts, pepUnappliedLine). Worked out once, when the turn is first sent, and sent
   *  at the start of its text on that request and every later one (withKeptFigures), as `figures` is. Names and fixed
   *  reasons only, kept only in PEP_UNAPPLIED_SHAPE wherever it is read back, never shown (chatForPage). */
  unapplied?: string;
  /** Next version ("Pep: Read, search, render and run tests"): the record of what a Pep message's looks showed the model,
   *  names and counts only (prompit_pep.ts, pepLookedLine). Kept on the message's last reply when it ends, and copied onto
   *  the next user turn when that turn is first sent, then sent at the start of its text after the not-applied line on
   *  every later request (withKeptFigures). Kept only in LOOKED_SHAPE wherever it is read back, never shown (chatForPage). */
  looked?: string;
}

/** Next version, PEP COMPACT AT: one compaction's record, kept on its note (ChatMsg.compact). */
export interface ChatCompact { summary: string; turns: number; files: string[] }
/** The longest summary a note keeps, in characters. */
export const CHAT_COMPACT_MAX_CHARS = 16_000;
/** The most file names a note keeps. */
export const CHAT_COMPACT_MAX_FILES = 1_000;
/** A stored compaction record, or undefined when it is not one (next version). Data read back from disk: a summary that
 *  is not empty and within its cap, a whole number of turns from 1, and a list of file names. */
export function cleanCompact(raw: unknown): ChatCompact | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const { summary, turns, files } = o;
  if (typeof summary !== "string" || !summary.trim() || summary.length > CHAT_COMPACT_MAX_CHARS) return undefined;
  if (typeof turns !== "number" || !Number.isSafeInteger(turns) || turns < 1) return undefined;
  if (!Array.isArray(files) || files.length > CHAT_COMPACT_MAX_FILES || !files.every((f) => typeof f === "string" && f.length > 0 && f.length <= 4096)) return undefined;
  return { summary, turns, files: files.slice() as string[] };
}
/** A message with its compaction record kept only when sound, and only on a note (next version). */
function withCleanCompact(m: ChatMsg): ChatMsg {
  if (m.compact === undefined) return m;
  const compact = m.role === "note" ? cleanCompact(m.compact) : undefined;
  const { compact: _drop, ...rest } = m;
  return compact ? { ...rest, compact } : rest;
}

/** Next version: exactly what stepFigures (prompit_request.ts) writes, and nothing else. Kept here, below the request
 *  module, so every reader of a stored turn can check it; a test holds every stepFigures output to it, so the two cannot
 *  drift. Anchored at both ends, no g flag. */
export const STEP_FIGURES_SHAPE = /^budget about (?:[0-9]{1,3}|[0-9]{1,7}\.[0-9]k) tokens for this reply(?:, no room to think|, thinking capped at (?:[0-9]{1,3}|[0-9]{1,7}\.[0-9]k))?$/;
/** Next version: the longest figures a turn may keep. */
export const STEP_FIGURES_MAX = 80;

/** A stored `figures` value, or undefined when it is not one (next version). Data read back from disk. */
export function cleanFigures(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length <= STEP_FIGURES_MAX && STEP_FIGURES_SHAPE.test(raw) ? raw : undefined;
}

/** The figures a message is sent with, or "" (next version): a user turn's, when they are sound. The one check every
 *  sender and counter uses (buildRequest, requestBudget, pepTranscript). */
export function keptFigures(m: ChatMsg): string {
  return m.role === "user" && typeof m.content === "string" && m.figures !== undefined ? cleanFigures(m.figures) ?? "" : "";
}

/** The characters a message's kept figures add to what is sent (next version): their length and the four that go
 *  around them ("\n\n[" and "]"), or 0. Where a prompt's size is counted (requestBudget, pepTranscript). */
export function keptFiguresChars(m: ChatMsg): number {
  const fig = keptFigures(m);
  return fig ? fig.length + 4 : 0;
}

/** A message with its `figures` kept only when sound, and only on a user turn (next version). */
function withCleanFigures(m: ChatMsg): ChatMsg {
  if (m.figures === undefined) return m;
  const figures = m.role === "user" ? cleanFigures(m.figures) : undefined;
  const { figures: _drop, ...rest } = m;
  return figures ? { ...rest, figures } : rest;
}

/** Next version: exactly the line pepUnappliedLine (prompit_pep.ts) writes: one line, PROMPIT's own opening, at most
 *  UNAPPLIED_MAX characters. Anchored at both ends, no g flag. */
export const UNAPPLIED_SHAPE = /^\[PROMPIT: from your last reply, NOT applied: [^\r\n]+\.\]$/;
/** The longest such line a turn may keep. */
export const UNAPPLIED_MAX = 600;

/** Next version: exactly the line pepLookedLine (prompit_pep.ts) writes: one line, PROMPIT's own opening and close, at
 *  most LOOKED_MAX characters. Anchored at both ends, no g flag. */
export const LOOKED_SHAPE = /^\[PROMPIT: in your last turn you were shown: [^\r\n]+\. Their text is not kept here: look again if you need it\.\]$/;
/** The longest such line a turn may keep. */
export const LOOKED_MAX = 600;
/** A stored `looked` value, or undefined when it is not one (next version). Data read back from disk. */
export function cleanLooked(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length <= LOOKED_MAX && LOOKED_SHAPE.test(raw) ? raw : undefined;
}
/** The looks record a message is sent with, or "" (next version): a user turn's, when it is sound. */
export function keptLooked(m: ChatMsg): string {
  return m.role === "user" && typeof m.content === "string" && m.looked !== undefined ? cleanLooked(m.looked) ?? "" : "";
}
/** The characters a message's kept looks record adds to what is sent (next version): its length and the two that follow
 *  it ("\n\n"), or 0. Where a prompt's size is counted, beside keptUnappliedChars. */
export function keptLookedChars(m: ChatMsg): number {
  const line = keptLooked(m);
  return line ? line.length + 2 : 0;
}
/** A message with its `looked` kept only when sound, on a user turn or a reply (next version). */
function withCleanLooked(m: ChatMsg): ChatMsg {
  if (m.looked === undefined) return m;
  const looked = m.role === "user" || m.role === "assistant" ? cleanLooked(m.looked) : undefined;
  const { looked: _drop, ...rest } = m;
  return looked ? { ...rest, looked } : rest;
}

/** A stored `unapplied` value, or undefined when it is not one (next version). Data read back from disk. */
export function cleanUnapplied(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length <= UNAPPLIED_MAX && UNAPPLIED_SHAPE.test(raw) ? raw : undefined;
}

/** The not-applied line a message is sent with, or "" (next version): a user turn's, when it is sound. */
export function keptUnapplied(m: ChatMsg): string {
  return m.role === "user" && typeof m.content === "string" && m.unapplied !== undefined ? cleanUnapplied(m.unapplied) ?? "" : "";
}

/** The characters a message's kept not-applied line adds to what is sent (next version): its length and the two that
 *  follow it ("\n\n"), or 0. Where a prompt's size is counted, beside keptFiguresChars. */
export function keptUnappliedChars(m: ChatMsg): number {
  const line = keptUnapplied(m);
  return line ? line.length + 2 : 0;
}

/** A message with its `unapplied` kept only when sound, and only on a user turn (next version). */
function withCleanUnapplied(m: ChatMsg): ChatMsg {
  if (m.unapplied === undefined) return m;
  const unapplied = m.role === "user" ? cleanUnapplied(m.unapplied) : undefined;
  const { unapplied: _drop, ...rest } = m;
  return unapplied ? { ...rest, unapplied } : rest;
}

/** A chat as it goes to the page (next version): the same turns, without the kept budget figures and not-applied lines,
 *  which are for the model alone. Used wherever a chat's messages leave the server for the page. */
export function chatForPage(msgs: ChatMsg[]): ChatMsg[] {
  return msgs.map((m) => {
    if (m.figures === undefined && m.unapplied === undefined && m.looked === undefined) return m;
    const { figures: _drop, unapplied: _line, looked: _looked, ...rest } = m;
    return rest;
  });
}

/** A stored `task` stamp, or undefined when it is not one (v12.64): two positive whole numbers, read back from disk as
 *  data. */
export function cleanTaskStamp(raw: unknown): { id: number; started: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const id = o.id, started = o.started;
  if (typeof id !== "number" || typeof started !== "number" || !Number.isSafeInteger(id) || !Number.isSafeInteger(started) || id < 1 || started < 1) return undefined;
  return { id, started };
}

/** A stored `parts` list, or undefined when it is not one (v11.99). A value
 *  read back from disk is data: strictly increasing whole numbers from 0,
 *  inside the text, at most one per stored message. */
export function cleanParts(parts: unknown, len: number): number[] | undefined {
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > CHAT_MAX_MESSAGES) return undefined;
  if (parts[0] !== 0) return undefined;
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (!Number.isInteger(p) || p <= parts[i - 1] || p > len) return undefined;
  }
  return parts.slice() as number[];
}

/** A stored `acts` list for a turn of `pieces` replies, or undefined when it is not one or says nothing (next version).
 *  Data read back from disk: one sound list per reply, or none at all. */
export function cleanActs(acts: unknown, pieces: number): ActOutcome[][] | undefined {
  if (!Array.isArray(acts) || acts.length !== pieces) return undefined;
  const out: ActOutcome[][] = [];
  for (const a of acts) {
    const c = cleanActOutcomes(a);
    if (!c) return undefined;
    out.push(c);
  }
  return out.some((a) => a.length) ? out : undefined;
}
/** A message with its `acts` kept only when sound for its replies (next version). */
function withCleanActs(m: ChatMsg): ChatMsg {
  if (m.acts === undefined) return m;
  const acts = cleanActs(m.acts, cleanParts(m.parts, m.content.length)?.length ?? 1);
  const { acts: _drop, ...rest } = m;
  return acts ? { ...rest, acts } : rest;
}

/** Absolute ceilings on a stored transcript. The real limit is usually the
 *  model's context (see chatBudgetChars): with --no-context-shift a transcript
 *  larger than the context makes every further request fail, permanently. Old
 *  turns are dropped from the FRONT, and the UI is told, so "the model forgot"
 *  is never silent. */
export const CHAT_MAX_CHARS = 600_000;

export const CHAT_MAX_MESSAGES = 400;

/** v12.112 (review of PR #83): the most a stored transcript's outcomes (`acts`) may take, as compact JSON. They are not
 *  in the content budget normalizeTranscript keeps, and a transcript file over its read cap (CHAT_MAX_CHARS * 4) is set
 *  aside as unreadable and the chat starts empty, so a run whose replies were refused hundreds of times could have
 *  lost the whole conversation. Over this, the OLDEST turns' outcomes go first, a turn's all at once. Display only: a
 *  turn without them draws as it did before outcomes were kept. */
export const CHAT_ACTS_MAX_CHARS = 600_000;
export function capStoredActs(msgs: ChatMsg[], max = CHAT_ACTS_MAX_CHARS): ChatMsg[] {
  const size = (m: ChatMsg) => (m.acts ? JSON.stringify(m.acts).length : 0);
  const sizes = msgs.map(size);
  let total = sizes.reduce((n, s) => n + s, 0);
  if (total <= max) return msgs;
  const out = msgs.slice();
  // Next version, LINE COUNTS: first the red and green views (ActDiff rows), oldest turns first, a turn's all at once.
  // Their counts stay, and the view says it was cut.
  for (let i = 0; i < out.length && total > max; i++) {
    const acts = out[i].acts;
    if (!acts || !acts.some((l) => l.some((o) => o.d?.rows))) continue;
    out[i] = { ...out[i], acts: acts.map((l) => l.map((o) => o.d?.rows ? { ...o, d: { add: o.d.add, ...(o.d.del !== undefined ? { del: o.d.del } : {}), cut: true as const } } : o)) };
    const now = size(out[i]);
    total -= sizes[i] - now;
    sizes[i] = now;
  }
  for (let i = 0; i < out.length && total > max; i++) {
    if (!sizes[i]) continue;
    const { acts: _drop, ...rest } = out[i];
    out[i] = rest;
    total -= sizes[i];
  }
  return out;
}

/** Rough bytes-per-token; deliberately pessimistic (code tokenises worse than
 *  prose) so the trim errs on the side of leaving headroom. */
export const CHARS_PER_TOKEN = 3;

/** Never trim history below this, even on a tiny context — at that point the
 *  operator needs to be told the window is too small, not silently given a
 *  conversation with no memory. */
export const MIN_HISTORY_CHARS = 2000;

/**
 * How many characters of HISTORY the running model can actually take, once the
 * system prompt and the reply have been accounted for.
 *
 * The system prompt is not free: it carries the whole of PROMPIT.md plus the
 * protocol block, which on this very repo is ~7,500 tokens. Sizing history
 * against the raw context and ignoring that put the request over the limit
 * before the model wrote a single token.
 */
export function chatBudgetChars(systemChars = 0): number {
  const nCtx = modelContextTokens();
  if (!nCtx || nCtx <= 0) return CHAT_MAX_CHARS;
  const totalChars = nCtx * CHARS_PER_TOKEN;
  const reserved = (MIN_REPLY_TOKENS + CTX_SAFETY_TOKENS) * CHARS_PER_TOKEN + systemChars;
  return Math.min(CHAT_MAX_CHARS, Math.max(MIN_HISTORY_CHARS, Math.floor(totalChars - reserved)));
}

export function chatFile(project: string): string {
  return joinPath(CHAT_DIR, storeKeyFor(project) + ".json");
}

/** Bumped whenever a transcript is cleared, so a run that started before the
 *  clear cannot resurrect it when it finishes. */
export const chatGen = new Map<string, number>();

export function chatGeneration(project: string): number {
  return chatGen.get(chatKey(project)) ?? 0;
}

/* --- what the run was actually configured with ------------------------------
 *
 * A transcript recorded the words and nothing about the conditions: not the
 * model, not the context size, not the temperature. So "which settings produced
 * this result" was unanswerable the moment anything was changed, which is most
 * of what an export is for.
 *
 * Kept in its OWN array, never in `messages`: that array is replayed to the
 * model, and a settings entry in it would become something the model reads as
 * conversation. Appended only when a value actually differs from the last
 * entry, so a fifty-turn chat at one setting stores one row, and a chat where
 * the temperature was changed twice stores three.
 */
export interface SettingsSnapshot {
  ts: number;
  provider: string;
  model: string;
  ctx: number | null;
  maxReply: number;
  temperature: number;
  topP: number;
  topK: number;
  /** Step 5: present only when SAMPLING AUTO put the model file's own values in place of the dials (temperature, topP and
   *  topK above are then the values sent), with min-p when the file gives one. Absent from older snapshots. */
  samplingAuto?: true;
  minP?: number;
  effort: string;
  writeReserve: number;
  gpuLayers: number | null;
  threads: number | null;
  flashAttn: boolean | null;
  decoding: string | null;
  kvQuant: boolean;
  /** Next version: which of KV QUANT's choices the cache was (KV_CHOICES). Absent from snapshots taken before it existed,
   *  which say only q8_0 or f16 (kvQuant). */
  kvCache?: KvChoice;
  /** How the model was loaded (v12.19): "auto", "up front", "mmap" or "direct I/O", read
   *  off the engine's launch line. Absent from snapshots taken before it existed. */
  load?: string | null;
  /** DFlash: the draft was a DFlash drafter, read off the launch line; `decoding` stays "draft" so the bench compares. */
  drafter?: "dflash" | null;
  mode: string;
}

/** The cache a snapshot's run went out with, in the words every record uses (KV_CHOICES): its choice when it says one,
 *  otherwise q8_0 or f16 from before the choices. Pure. */
export function snapshotKvWords(s: Pick<SettingsSnapshot, "kvQuant" | "kvCache">): string {
  return isKvChoice(s.kvCache) ? KV_CHOICES[s.kvCache].words : s.kvQuant ? "q8_0" : "f16";
}

/** The ENGINE line printed under LOOP METRICS and kept in the audit log (v12.19): the model
 *  and the settings a run went out on, from the same snapshot the chat's settings log keeps,
 *  so the two can never disagree. Names no endpoint and no key: the other-engine route is
 *  "custom endpoint" and its model name. Pure. */
export function engineLine(s: SettingsSnapshot): string {
  const size = (n: number | null) => (!n ? "?" : n % 1024 === 0 ? `${n / 1024}k` : n.toLocaleString("en-US"));
  const parts: string[] = [];
  if (s.provider === STRATA_PROVIDER) {
    // llama.cpp's GPU layers, flash attention and load are not Strata's: its engine places the model itself. v12.103: KV
    // QUANT and DECODING are, as its launch passed them (strataPlan); an engine PROMPIT passes neither to names neither.
    parts.push("Pro-Strata", (s.model || "(no model)").replace(/\.gguf$/i, ""), `context ${size(s.ctx)}`);
    if (s.decoding && s.decoding !== STRATA_OWN_DECODING) {
      parts.push(`KV ${snapshotKvWords(s)}`);
      if (s.decoding !== "plain") parts.push(`decoding ${s.decoding}`);
    }
  } else if (s.provider === VLLM_PROVIDER) {
    // Next version: vLLM places the model itself; PROMPIT passed it the model folder and the context only.
    parts.push("vLLM", s.model || "(no model)", `context ${size(s.ctx)}`);
  } else if (s.provider === "local") {
    parts.push("llama.cpp", (s.model || "(no model)").replace(/\.gguf$/i, ""), `context ${size(s.ctx)}`);
    if (s.gpuLayers !== null) parts.push(`GPU layers ${s.gpuLayers}`);
    if (s.flashAttn !== null) parts.push(`flash attention ${s.flashAttn ? "on" : "off"}`);
    parts.push(`KV ${snapshotKvWords(s)}`);
    if (s.load) parts.push(`load ${s.load}`);
    if (s.decoding && s.decoding !== "plain") parts.push(`decoding ${s.decoding}${s.decoding === "draft" && s.drafter === "dflash" ? " (DFlash)" : ""}`);
  } else {
    parts.push(s.provider === "custom" ? "custom endpoint" : s.provider, s.model || "(model not named)");
  }
  parts.push(`thinking ${s.effort}`, `temp ${s.temperature}`, `top-p ${s.topP}`, `top-k ${s.topK}`);
  if (s.minP !== undefined) parts.push(`min-p ${s.minP}`);
  if (s.samplingAuto) parts.push("sampling from the model file (AUTO)");
  parts.push(`write reserve ${s.writeReserve ? s.writeReserve + "%" : "auto"}`, `max reply ${size(s.maxReply)}`);
  return "ENGINE: " + parts.join(" · ");
}

export const settingsLog = new Map<string, SettingsSnapshot[]>();

export const SETTINGS_LOG_MAX = 200;

/** Everything except the timestamp, so an unchanged configuration is not
 *  recorded again every turn. */
export function sameSettings(a: SettingsSnapshot, b: SettingsSnapshot): boolean {
  const strip = (s: SettingsSnapshot) => JSON.stringify({ ...s, ts: 0 });
  return strip(a) === strip(b);
}

export function noteSettings(project: string, snap: SettingsSnapshot): void {
  if (!project) return;
  const key = chatKey(project);
  const log = settingsLog.get(key) ?? loadSettingsLog(project);
  const last = log[log.length - 1];
  if (last && sameSettings(last, snap)) return;
  log.push(snap);
  // A bound, because this is written to disk on every save. Oldest first: the
  // recent configuration is the one an export is usually asked about.
  if (log.length > SETTINGS_LOG_MAX) log.splice(0, log.length - SETTINGS_LOG_MAX);
  settingsLog.set(key, log);
}

export function loadSettingsLog(project: string): SettingsSnapshot[] {
  const key = chatKey(project);
  const cached = settingsLog.get(key);
  if (cached) return cached;
  let out: SettingsSnapshot[] = [];
  try {
    const f = chatFile(project);
    if (isFile(f)) {
      const data = JSON.parse(readTextCapped(f, CHAT_MAX_CHARS * 4));
      if (Array.isArray(data?.settings)) out = data.settings.filter((s: unknown) => s && typeof s === "object");
    }
  } catch { /* a transcript without a settings block is the normal old case */ }
  settingsLog.set(key, out);
  return out;
}

/* --- when a conversation began, and when it last actually changed ----------
 *
 * The chat list sorts by `updated`, and archiving used to stamp `created` and
 * `updated` with Date.now(). So merely SWITCHING chats rewrote the timestamp
 * of the one being put away and threw it to the top of the list — the chat you
 * had just left was never where you left it. Reported as "I click one chat then
 * switch and I can no longer find it".
 *
 * A conversation now carries its own two dates wherever it goes: into the
 * archive, back out again, and across a restart. `updated` moves when a MESSAGE
 * is added and at no other time, so opening, reading and closing a chat leave
 * the order exactly as it was.
 */
export interface ChatOrigin { created: number; updated: number }

export const chatOrigins = new Map<string, ChatOrigin>();

/** A title the operator chose for the LIVE conversation, by project key. Empty
 *  or absent means "derive it from the first message", which is the default and
 *  what every chat had before. */
export const chatTitles = new Map<string, string>();

/** v12.75 (review g1 S7): the keys whose title has been looked for on disk. A title the operator chose lived in memory
 *  alone, so a restart put the derived one back. It is stored with the transcript now, and read back once per key. A key
 *  that was looked for and found nothing is NOT looked for again: clearing a title deletes the map entry, and a loader that
 *  reloaded whenever the entry was missing would read the old name back off the file and write it again. */
const chatTitlesRead = new Set<string>();

/** The title the operator chose for the live conversation of `project`, or "" when it has none (the derived one applies).
 *  The one place that reads `chatTitles`, so the first read after a start brings the stored title in. */
export function liveChatTitle(project: string): string {
  const key = chatKey(project);
  if (!chatTitlesRead.has(key)) {
    chatTitlesRead.add(key);
    if (!chatTitles.has(key)) {
      try {
        const f = chatFile(project);
        if (isFile(f)) {
          const t = JSON.parse(readTextCapped(f, CHAT_MAX_CHARS * 4))?.title;
          if (typeof t === "string" && t.trim()) chatTitles.set(key, cleanSessionTitle(t));
        }
      } catch { /* no file, or one without a title: the derived title applies, as it always did */ }
    }
  }
  return chatTitles.get(key) ?? "";
}

export function chatOriginFor(project: string): ChatOrigin {
  const key = chatKey(project);
  let o = chatOrigins.get(key);
  if (o) return o;
  o = { created: Date.now(), updated: Date.now() };
  try {
    const f = chatFile(project);
    if (isFile(f)) {
      const data = JSON.parse(readTextCapped(f, CHAT_MAX_CHARS * 4));
      const c = Number(data?.origin?.created), u = Number(data?.origin?.updated);
      if (Number.isFinite(c) && c > 0) o.created = c;
      // Falls back to the file's own `updated` for transcripts written before
      // this existed, which is the closest true answer available.
      const fallback = Number(data?.updated);
      o.updated = Number.isFinite(u) && u > 0 ? u : (Number.isFinite(fallback) && fallback > 0 ? fallback : o.created);
    }
  } catch { /* no file, or one without an origin: the defaults above stand */ }
  chatOrigins.set(key, o);
  return o;
}

export function loadChat(project: string): ChatMsg[] {
  const f = chatFile(project);
  if (!isFile(f)) return [];
  // UNREADABLE IS NOT EMPTY (v11.34). This returned [] for a corrupt, torn,
  // locked or oversize transcript exactly as it did for a project with no
  // history - and the very next save then OVERWROTE the file, atomically
  // and for good, with just the new turn. The conversation was gone with
  // nothing said anywhere. Transcripts live outside every project root, so
  // rollback never covered them either: this file-aside is the only
  // recovery there is. A rename that itself fails (a live lock) is reported
  // but cannot be prevented from being overwritten - said here rather than
  // implied away.
  const unreadable = (why: string): ChatMsg[] => {
    let aside = "(could not be moved aside)";
    try { const to = f + ".corrupt-" + Date.now().toString(36); Deno.renameSync(f, to); aside = to.slice(to.lastIndexOf(SEP) + 1); }
    catch (e) { aside += ": " + redactSecrets(String(e)); }
    console.error(`[prompit] the transcript for ${project} could not be read (${why}); kept as ${aside}`);
    loopAudit(project, "chat-unreadable", `${why}; the file was kept as ${aside} and the conversation starts empty`);
    return [];
  };
  try {
    // Capped read: a transcript that somehow grew past the cap must not be able
    // to pull its whole size into memory on every single turn.
    const data = JSON.parse(readTextCapped(f, CHAT_MAX_CHARS * 4));
    if (!Array.isArray(data?.messages)) return unreadable("no messages array");
    return data.messages.filter((m: ChatMsg) =>
      m && (m.role === "user" || m.role === "assistant" || m.role === "note") &&
      typeof m.content === "string" && m.content.length > 0)
      // Reply offsets are kept only when they are sound (v11.99); anything else
      // is dropped and the turn renders as one text, as it always did.
      .map((m: ChatMsg) => {
        if (m.parts === undefined) return m;
        const parts = cleanParts(m.parts, m.content.length);
        const { parts: _drop, ...rest } = m;
        return parts ? { ...rest, parts } : rest;
      })
      // A task stamp is kept only when it is sound (v12.64), as `parts` is.
      .map((m: ChatMsg) => {
        if (m.task === undefined) return m;
        const task = cleanTaskStamp(m.task);
        const { task: _drop, ...rest } = m;
        return task ? { ...rest, task } : rest;
      })
      // And the outcomes, against the reply offsets just kept (next version).
      .map(withCleanActs)
      // And a turn's budget figures, only in the shape PROMPIT writes, only on a user turn (next version).
      .map(withCleanFigures)
      // And a turn's not-applied line, likewise (next version, Pep's edits).
      .map(withCleanUnapplied)
      // And a turn's looks record, likewise (next version, Pep's looks).
      .map(withCleanLooked)
      // And a note's compaction record, only when sound (next version, PEP COMPACT AT).
      .map(withCleanCompact);
  } catch (e) { return unreadable(redactSecrets(String(e)).slice(0, 160)); }
}

/** Drop what would break the next request, then trim to what the model can hold.
 *  Used both on the way out to the model and on the way into storage. */
export function normalizeTranscript(messages: ChatMsg[], budget = chatBudgetChars()): ChatMsg[] {
  // An empty assistant turn is rejected outright by Anthropic and Gemini, and
  // once stored it would break every subsequent request in the project.
  // Next version: a turn's budget figures only in the shape PROMPIT writes, only on a user turn (withCleanFigures).
  // Next version, Pep's edits: and its not-applied line likewise (withCleanUnapplied).
  let msgs = messages.filter((m) => m && typeof m.content === "string" && m.content.trim().length > 0).map(withCleanFigures).map(withCleanUnapplied).map(withCleanLooked);
  // Two user turns in a row (an aborted run) break strict role alternation.
  const merged: ChatMsg[] = [];
  // v12.75 (review g1 S8): the turn to compare with is the last one the MODEL gets, which a note is not. buildRequest drops
  // notes, so a note between two user turns (a run that ended with no reply leaves `user, note`, and the next prompt
  // follows) kept them apart here and put them together on the wire, which a strict template refuses with a 400 on every
  // request until New Chat. A note stays where it is, after the merged turn; nothing is dropped.
  let lastTurn = -1;
  for (const m of msgs) {
    if (m.role === "note") { merged.push({ ...m }); continue; }
    const prev = lastTurn >= 0 ? merged[lastTurn] : undefined;
    // v12.75 at the merge (S8 follow-up): a prompt that a note follows and another prompt follows after it was ABANDONED: its
    // run ended with no reply, and the note says how. It is dropped, not glued to the next one, for the reason the run's own
    // save drops a prompt with no reply (prompit_run.ts): glued, the model is asked both, and an abandoned request is carried
    // out after all. The note stays where it is.
    if (prev && prev.role === "user" && m.role === "user" && lastTurn < merged.length - 1) {
      merged.splice(lastTurn, 1);
      merged.push({ ...m }); lastTurn = merged.length - 1;
      continue;
    }
    if (prev && prev.role === m.role) {
      // Two assistant replies merged into one turn: remember where the second
      // begins, so the chat can read each as the server did (v11.99).
      if (m.role === "assistant") {
        const at = prev.content.length + 2;
        const mine = cleanParts(prev.parts, prev.content.length) ?? [0];
        const theirs = cleanParts(m.parts, m.content.length) ?? [0];
        // Next version: each reply's outcomes stay with that reply, an empty list for one that has none.
        const acts = [...(cleanActs(prev.acts, mine.length) ?? mine.map(() => [])), ...(cleanActs(m.acts, theirs.length) ?? theirs.map(() => []))];
        prev.parts = [...mine, ...theirs.map((p) => p + at)];
        if (acts.some((a) => a.length)) prev.acts = acts; else delete prev.acts;
        // Next version, Pep's looks: a message's record is on its last reply, so the later reply's stands.
        if (m.looked !== undefined) prev.looked = m.looked;
      }
      // Next version: two user turns merged keep the later one's figures, or none: the figures always describe the request
      // the merged turn was last sent in, so they are the ones it is sent with again.
      if (m.role === "user") {
        if (m.figures !== undefined) prev.figures = m.figures; else delete prev.figures;
        // Next version, Pep's edits: the not-applied line is about the reply before the FIRST of them, so the first one's
        // stays; the later one's only when the first had none.
        if (prev.unapplied === undefined && m.unapplied !== undefined) prev.unapplied = m.unapplied;
        // Next version, Pep's looks: the looks record likewise.
        if (prev.looked === undefined && m.looked !== undefined) prev.looked = m.looked;
      }
      prev.content += "\n\n" + m.content;
    } else { merged.push({ ...m }); lastTurn = merged.length - 1; }
  }
  msgs = merged;
  // Never start on an assistant turn. (A trailing USER turn is kept — an
  // aborted reply must not cost the operator their own message — and the merge
  // above is what stops it becoming two user turns in a row next time.)
  // v12.75 (review g1 S8): the first turn the model gets, so notes in front of it do not hide an assistant turn.
  const dropLeadingAssistant = () => {
    for (;;) {
      const at = msgs.findIndex((m) => m.role !== "note");
      if (at < 0 || msgs[at].role !== "assistant") return;
      msgs.splice(at, 1);
    }
  };
  dropLeadingAssistant();

  msgs = msgs.slice(-CHAT_MAX_MESSAGES);
  let total = msgs.reduce((n, m) => n + m.content.length, 0);
  while (msgs.length > 2 && total > budget) {
    total -= msgs[0].content.length;
    msgs = msgs.slice(1);
  }
  dropLeadingAssistant();
  return msgs;
}

/** v12.75 (review g1 S15): a message with its secrets redacted AND its reply offsets (`parts`) moved with the text. The
 *  offsets were carried through unchanged while the redaction shortened the text under them, so a reply began somewhere
 *  other than where its offset said (or the offsets fell past the end and were dropped at the next read). The content is
 *  redacted exactly as before, whole; only the offsets are re-derived, from the redacted length of each reply. When the
 *  pieces do not add up to the redacted whole (a secret that straddles two replies, caught by the whole and not by the
 *  pieces) the offsets are dropped and the turn reads as one text, never aimed wrong. */
export function redactedMessage(m: ChatMsg): ChatMsg {
  // v12.112 (review of PR #83): the outcomes kept are redacted again too, as the content is, on every save.
  const r = redactedContentOf(m);
  const a0 = r.acts ? { ...r, acts: r.acts.map((l) => recleanActOutcomes(l, redactSecrets)) } : r;
  // Next version, Pep's edits: a turn's not-applied line too (it holds only names, but a name can be a secret).
  const a1 = a0.unapplied === undefined ? a0 : withCleanUnapplied({ ...a0, unapplied: redactSecrets(a0.unapplied) });
  // Next version, Pep's looks: its looks record too (names only, but a name can be a secret).
  const a = a1.looked === undefined ? a1 : withCleanLooked({ ...a1, looked: redactSecrets(a1.looked) });
  // Next version, PEP COMPACT AT: a note's summary and file names are redacted again too, on every save.
  if (a.compact === undefined) return a;
  const c = withCleanCompact(a);
  return c.compact ? { ...c, compact: { ...c.compact, summary: redactSecrets(c.compact.summary), files: c.compact.files.map((f) => redactSecrets(f)) } } : c;
}
function redactedContentOf(m: ChatMsg): ChatMsg {
  const content = redactSecrets(m.content);
  if (m.parts === undefined) return { ...m, content };
  const { parts: stored, acts: storedActs, ...rest } = m;
  if (content === m.content) return { ...m, content };
  // Next version: with its offsets gone the turn is read as one reply, so only a single reply's outcomes stay.
  const oneReply = (): ChatMsg => (storedActs && storedActs.length === 1 ? { ...rest, content, acts: storedActs } : { ...rest, content });
  const cut = cleanParts(stored, m.content.length);
  if (!cut) return oneReply();
  const pieces = cut.map((p, i) => redactSecrets(m.content.slice(p, cut[i + 1] ?? m.content.length)));
  if (pieces.join("") !== content) return oneReply();
  let at = 0;
  return { ...rest, content, parts: pieces.map((s) => { const p = at; at += s.length; return p; }), ...(storedActs ? { acts: storedActs } : {}) };
}

/** One writer per project file at a time: a fixed ".tmp" name meant two
 *  concurrent saves could rename each other's half-written file into place. */
export const chatLocks = new Map<string, Promise<void>>();

/** Resolves true when the transcript is on disk, or when there was nothing to write (a New Chat meanwhile); false
 *  when the write failed (v12.69, B27: it was printed on the console and nowhere else, and the run ended as if saved). */
export function saveChat(project: string, messages: ChatMsg[], gen?: number, touch = true): Promise<boolean> {
  // A clear that happened while this run was streaming wins.
  if (gen !== undefined && gen !== chatGeneration(project)) return Promise.resolve(true);
  // Storage is trimmed to the ABSOLUTE ceiling only, never to the local model's
  // context. The context-sized trim belongs to the outgoing request in
  // runGeneration: trimming it here would have silently and permanently
  // destroyed a Claude conversation just because a small local model happened
  // to be loaded, or the ctx slider had been pulled down.
  // v12.112: and the outcomes kept within their own ceiling (capStoredActs), so the file stays one its reader takes.
  const msgs = capStoredActs(normalizeTranscript(messages.map(redactedMessage), CHAT_MAX_CHARS));
  const key = chatKey(project);
  const prev = chatLocks.get(key) ?? Promise.resolve();
  let saved = true;
  const next = prev.then(() => {
    if (gen !== undefined && gen !== chatGeneration(project)) return;
    try {
      if (!exists(CHAT_DIR)) Deno.mkdirSync(CHAT_DIR, { recursive: true });
      const origin = chatOriginFor(project);
      // Only a real message moves the conversation up the list.
      if (touch) origin.updated = Date.now();
      // v12.75 (review g1 S7): the name the operator gave this chat goes with its transcript (read through liveChatTitle,
      // so the first save after a start brings the stored one in before it is written over).
      const title = liveChatTitle(project);
      writeFileAtomic(chatFile(project), JSON.stringify({
        // Redacted like everything else stored here: the operator may have typed it.
        updated: Date.now(), origin, chat: chatMetaFor(project), ...(title ? { title: redactSecrets(title) } : {}), usage: usageFor(project),
        settings: loadSettingsLog(project), messages: msgs,
      }, null, 1));
    } catch (exc) {
      saved = false;
      console.error(`[prompit] could not save transcript for ${project}: ${exc}`);
    }
  }).catch(() => { saved = false; });
  chatLocks.set(key, next);
  next.then(() => { if (chatLocks.get(key) === next) chatLocks.delete(key); });
  return next.then(() => saved);
}

export function clearChat(project: string): void {
  const key = chatKey(project);
  chatGen.set(key, chatGeneration(project) + 1);
  usageTotals.set(key, { in: 0, out: 0, think: 0 });
  // The settings log belongs to the conversation, not the project: leaving it
  // would make the next chat claim a configuration it never ran under.
  settingsLog.set(key, []);
  // A new conversation genuinely begins now; this is the one place a fresh
  // date is correct.
  chatOrigins.set(key, { created: Date.now(), updated: Date.now() });
  // A NEW conversation is not the old one under a new name: the chosen title
  // goes with it, or every chat after a rename would inherit that name.
  chatTitles.delete(key);
  // v12.75 (review g1 S7): and the file's copy of it is never read back, should the file below not be removable.
  chatTitlesRead.add(key);
  // And it is not the old one's files either: the next write makes its own
  // folder rather than adding to the chat that just ended (v11.49).
  chatMetas.delete(key);
  try { const f = chatFile(project); if (isFile(f)) Deno.removeSync(f); } catch { /* already gone */ }
}

/** The name the home is registered under, unless the operator already has a
 *  project by that name pointing somewhere else. */
export const CHATS_HOME_NAME = "PROMPIT Chats";

/** A reading list stops being a memory past about fifteen (SESSIONS_MAX), and
 *  that is the right number for ONE project's history. The home holds every
 *  chat that named no folder, so it is the one place that number is wrong. */
export const SESSIONS_MAX_HOME = 50;

/** Pure, so the fallback is testable without a profile to stand in. Documents
 *  is where a person looks for their own files; a profile that has no
 *  Documents folder — redirected, or simply not Windows — gets the home
 *  directly rather than PROMPIT inventing a Documents for them. */
export function chatsHomeDir(profile: string, docsExists: boolean): string {
  const p = String(profile ?? "").trim();
  if (!p) return "";
  return docsExists ? joinPath(joinPath(p, "Documents"), CHATS_HOME_NAME) : joinPath(p, CHATS_HOME_NAME);
}

/** Where the home would be made. The profile is read through userProfileDir,
 *  never directly: the launch grants no env access to USERPROFILE, a direct
 *  read threw NotCapable under prompit.bat, and from v11.49 to v11.97 the
 *  first chat with no folder open failed there with a bare 500 (v11.98). */
export async function chatsHomeCandidate(): Promise<string> {
  const profile = await userProfileDir();
  if (!profile) return "";
  return chatsHomeDir(profile, isDir(joinPath(profile, "Documents")));
}

/** The home, when one is registered and on disk. */
function knownChatsHome(): { name: string; path: string } | null {
  const st = state();
  const known = st.chats_home;
  return known && st.projects[known] && isDir(st.projects[known]) ? { name: known, path: st.projects[known] } : null;
}

/** Is this project the chats home? Read out of the registry every time rather
 *  than cached: one owner of the fact, and a home the operator has forgotten
 *  reads as "no" instead of as a path that is not there. */
export function isChatsHome(project: string): boolean {
  const st = state();
  return !!project && st.chats_home === project && !!st.projects[project];
}

export function sessionsMaxFor(project: string): number {
  return isChatsHome(project) ? SESSIONS_MAX_HOME : SESSIONS_MAX;
}

/**
 * Make sure the home exists on disk and is registered, and return it.
 *
 * Every refusal an operator-chosen folder meets applies here unchanged
 * (`projectRootRefusal`), which is why this returns an error string rather
 * than throwing: a profile path containing a comma cannot be sandboxed at
 * all (§2), and the honest answer is to say so and let the operator pick a
 * folder themselves rather than to register something unusable.
 */
/** Why an ALREADY-REGISTERED project may not become the chats home. Split out
 *  so it can be driven: ensureChatsHome creates a folder under the operator's
 *  own profile, so no test calls it. An empty name means nothing was adopted,
 *  and there is nothing to refuse. */
export function chatsHomeAdoptionRefusal(name: string, path: string): string | null {
  if (!name) return null;
  const b = loadProp(name);
  if (b) {
    return `${path} already has a Prop ("${b.name}"), so PROMPIT will not make it the home for chats that named no folder: an unattended model would get write and delete over every one of them. Remove that Prop, or move the folder aside.`;
  }
  return null;
}

export async function ensureChatsHome(): Promise<{ name: string; path: string } | { error: string }> {
  const already = knownChatsHome();
  if (already) return already;
  let path = await chatsHomeCandidate();
  // The lookup waited on a child, so a second request may have made the home
  // meanwhile. Everything below is synchronous, so this is the last look.
  const meanwhile = knownChatsHome();
  if (meanwhile) return meanwhile;
  if (!path) {
    return { error: "PROMPIT could not find your home folder, so it has nowhere to keep chats. Open a folder and chat in that instead." };
  }
  try {
    Deno.mkdirSync(path, { recursive: true });
    path = Deno.realPathSync(path);
  } catch (exc) {
    return { error: `could not create ${path}: ${redactSecrets(String(exc))}` };
  }
  // On the RESOLVED path, like every other registration (v11.34).
  const why = projectRootRefusal(path);
  if (why) return { error: why };

  const st = state();
  let name = "";
  // A folder that is already registered keeps the name it has: this adopts
  // the operator's own entry rather than making a second one for one folder.
  for (const [n, p] of Object.entries(st.projects)) {
    if (normAbs(p) === normAbs(path)) { name = n; break; }
  }
  // ...unless an unattended model already lives there (v11.50). propRootRefusal
  // stops a Prop being made ON the home; this is the same wall from the other
  // side, because the home is decided here and the Prop may predate it.
  {
    const why = chatsHomeAdoptionRefusal(name, path);
    if (why) return { error: why };
  }
  if (!name) {
    name = CHATS_HOME_NAME;
    // The name is taken by a DIFFERENT folder: suffix it the way a colliding
    // project name has been suffixed since v10.88.
    for (let i = 2; st.projects[name]; i++) name = CHATS_HOME_NAME + " " + i;
  }
  const finalName = name;
  mutateState((s) => {
    s.projects[finalName] = path;
    if (!s.open_projects.includes(finalName)) s.open_projects.push(finalName);
    (s.project_opened ??= {})[finalName] = Date.now();
    s.chats_home = finalName;
  });
  return { name: finalName, path };
}

export async function chatsHomeEndpoint(): Promise<Response> {
  let r: { name: string; path: string } | { error: string };
  // A throw here reached the router as a bare 500 the page could only show as
  // a number (v11.98); it is said in words now.
  try { r = await ensureChatsHome(); }
  catch (exc) { return json({ error: `PROMPIT could not set up its chats folder: ${redactSecrets(String(exc))}` }, 500); }
  if ("error" in r) return json({ error: r.error }, 400);
  return json({ ok: true, name: r.name, path: r.path, preview_origin: previewOriginFor(r.name) });
}

/** The id and the folder of the LIVE conversation. The id exists from the
 *  chat's birth rather than from the moment it is archived, because the folder
 *  has to be named before any archive exists — and because a chat and its
 *  files lining up in HISTORY is the whole point of the subfolder. */
export interface ChatMeta { id: string; dir: string }

export const chatMetas = new Map<string, ChatMeta>();

/**
 * A stored folder name, judged before it is believed. ONE owner, used by both
 * places that read one back (the live transcript, and an archived chat being
 * reopened), because this string becomes the PREFIX of every path that chat
 * writes — a bigger blast radius than the id beside it, which was already
 * shape-checked while this was taken on trust.
 *
 * Not reachable by a model: transcripts live outside every project root (§2)
 * and nothing in a project can write one. It is checked anyway, because a
 * value read back off disk is data and not a promise (§4.6a), and because a
 * torn or hand-edited file must not be able to aim a write out of the folder.
 */
export function safeChatDir(project: string, dir: unknown): string {
  if (typeof dir !== "string" || !dir) return "";
  const root = projectRoot(project);
  if (!root) return "";
  if (writeRefusedReason(dir)) return "";
  return safeTarget(root, dir) ? dir : "";
}

export function chatMetaFor(project: string): ChatMeta {
  const key = chatKey(project);
  let m = chatMetas.get(key);
  if (m) return m;
  m = { id: newSessionId(), dir: "" };
  try {
    const f = chatFile(project);
    if (isFile(f)) {
      const data = JSON.parse(readTextCapped(f, CHAT_MAX_CHARS * 4));
      const c = data?.chat;
      // Shape-checked, because this is data read back off disk: an id becomes
      // a FILENAME in the archive, and a filename that was not generated here
      // is a path traversal waiting to happen (the newSessionId rule).
      if (c && typeof c.id === "string" && /^[0-9a-f]{16}$/.test(c.id)) m.id = c.id;
      m.dir = safeChatDir(project, c?.dir);
    }
  } catch { /* no file, or one written before this existed: a fresh id is right */ }
  chatMetas.set(key, m);
  return m;
}

/**
 * The folder name for one chat: its date, and a slug of its title.
 *
 * Pure and exported, because what it has to survive is a TITLE — the first
 * thing a person typed, or a model's own words. It is never trusted to BE a
 * safe filename: the caller puts the result through `safeTarget`, which is
 * what actually knows about reserved device names, trailing dots and spaces
 * and alternate data streams, and falls back to the bare id when it says no.
 *
 * Filtered character by character rather than by a control-character regex,
 * so the rule reads as what it is and `deno lint` has nothing to flag.
 */
export function chatDirName(title: string, date: string, id: string): string {
  const BAD = '<>:"/\\|?*,';
  const slug = Array.from(String(title ?? ""))
    .map((ch) => (ch < " " || ch === "" || BAD.includes(ch) ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .slice(0, 48)
    .replace(/[.\s]+$/, "");
  return slug ? date + " " + slug : date + " chat " + id.slice(0, 6);
}

/**
 * Where this chat's files go, relative to the home folder — or "" for every
 * other project, which writes into its own root exactly as it always did.
 *
 * Decided ONCE and stored with the conversation, so a chat keeps its folder
 * when its title is edited and nothing under the operator's Documents is ever
 * renamed behind their back.
 *
 * `hint` is this turn's prompt, used only when the transcript has not been
 * saved yet — which is the usual case for the very first reply of a chat, the
 * one that names the folder.
 */
export function chatWriteScope(project: string, hint = ""): string {
  if (!isChatsHome(project)) return "";
  const root = projectRoot(project);
  if (!root) return "";
  const meta = chatMetaFor(project);
  if (meta.dir) return meta.dir;

  const msgs = loadChat(project);
  const title = liveChatTitle(project)
    || (msgs.some((m) => m.role === "user") ? sessionTitleFrom(msgs) : "")
    || (hint ? sessionTitleFrom([{ role: "user", content: hint }]) : "");
  const date = new Date().toISOString().slice(0, 10);
  const bare = date + " chat " + meta.id.slice(0, 6);
  const usable = (n: string) => !!n && !writeRefusedReason(n) && !!safeTarget(root, n);

  let name = chatDirName(title, date, meta.id);
  if (!usable(name)) name = bare;
  // Two chats on one day under one title: the id settles it. Asked once per
  // chat, because the answer is stored with the conversation.
  if (name !== bare && exists(joinPath(root, name))) {
    const alt = name + " " + meta.id.slice(0, 4);
    name = usable(alt) ? alt : bare;
  }
  if (!usable(name)) return "";
  try {
    const abs = safeTarget(root, name);
    if (!abs) return "";
    if (!isDir(abs)) Deno.mkdirSync(abs, { recursive: true });
  } catch { return ""; }
  meta.dir = name;
  // Persisted with the transcript's next save. A crash before that costs the
  // NAME, never a file: the write below lands either way.
  return name;
}

/** Per project, and low on purpose: this is a list you read, not a database.
 *  Past about fifteen the panel stops being a memory and becomes a haystack. */
export const SESSIONS_MAX = 15;

/** A title is a label, not a document. */
export const SESSION_TITLE_MAX = 80;

export interface SessionRow {
  id: string;
  title: string;
  created: number;
  updated: number;
  msgs: number;
  chars: number;
  /** The engine's own totals if it reported any, else null. Never estimated
   *  here: the client marks an estimate with a ~, and it can only do that
   *  honestly if it knows which it was given. */
  tokens: number | null;
}

export interface SessionFile extends SessionRow {
  usage: { in: number; out: number; think: number };
  /** Optional: transcripts archived before v10.38 have none, and an export of
   *  one honestly says the settings were not recorded rather than guessing. */
  settings?: SettingsSnapshot[];
  /** The folder this chat's files went to, relative to the chats home
   *  (v11.49). Empty for a chat in an ordinary project, and for one archived
   *  before this existed. Carried so that reopening a chat writes back into
   *  its own folder rather than starting a second one. */
  dir?: string;
  messages: ChatMsg[];
}

export function sessionsDir(project: string): string {
  return chatFile(project).replace(/\.json$/, "") + ".sessions";
}

/** Generated here and nowhere else, so it can be checked with an exact shape.
 *  Everything that takes an id from the network runs it through this first —
 *  an id becomes a filename, and a filename that came off the wire is a path
 *  traversal waiting to happen. */
export function newSessionId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

export function validSessionId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{16}$/.test(id);
}

export function sessionFile(project: string, id: string): string | null {
  if (!validSessionId(id)) return null;
  return joinPath(sessionsDir(project), id + ".json");
}

/** The first thing the operator actually said, which is what they will
 *  recognise the conversation by. Never the model's reply: that is the answer
 *  to the question, and the question is the better label. */
export function sessionTitleFrom(messages: ChatMsg[]): string {
  const first = messages.find((m) => m.role === "user");
  const raw = String(first?.content ?? "")
    // Attached context is machinery, not what they typed.
    .split("\n\n=== ATTACHED CONTEXT")[0]
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return "untitled chat";
  return raw.length > SESSION_TITLE_MAX ? raw.slice(0, SESSION_TITLE_MAX - 1).trimEnd() + "…" : raw;
}

export function cleanSessionTitle(t: unknown): string {
  const s = String(t ?? "").replace(/\s+/g, " ").trim().slice(0, SESSION_TITLE_MAX);
  return s || "untitled chat";
}

export function rowFromFile(data: unknown, id: string): SessionRow | null {
  const d = data as Record<string, unknown> | null;
  if (!d || !Array.isArray(d.messages)) return null;
  const messages = d.messages as ChatMsg[];
  const chars = messages.reduce((n, m) => n + String(m?.content ?? "").length, 0);
  const u = d.usage as Record<string, unknown> | undefined;
  const tok = u ? (Number(u.in) || 0) + (Number(u.out) || 0) : 0;
  return {
    id,
    title: cleanSessionTitle(d.title ?? sessionTitleFrom(messages)),
    created: Number(d.created) || Number(d.updated) || 0,
    updated: Number(d.updated) || Number(d.created) || 0,
    msgs: messages.length,
    chars,
    tokens: tok > 0 ? tok : null,
  };
}

/** Every `<id>.json` actually on disk. The files are the truth; index.json is
 *  a cache of their headers so that listing does not have to parse fifteen
 *  transcripts on every keystroke. */
export function sessionIdsOnDisk(project: string): string[] {
  const dir = sessionsDir(project);
  if (!isDir(dir)) return [];
  const ids: string[] = [];
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile) continue;
      const m = /^([0-9a-f]{16})\.json$/.exec(e.name);
      if (m) ids.push(m[1]);
    }
  } catch { /* unreadable directory — treat as empty */ }
  return ids;
}

export function readSessionRaw(project: string, id: string): SessionFile | null {
  const f = sessionFile(project, id);
  if (!f || !isFile(f)) return null;
  try {
    const data = JSON.parse(readTextCapped(f, CHAT_MAX_CHARS * 4));
    if (!Array.isArray(data?.messages)) return null;
    const messages = (data.messages as ChatMsg[]).filter((m) =>
      m && (m.role === "user" || m.role === "assistant") &&
      typeof m.content === "string" && m.content.length > 0)
      // Next version: the outcomes only when sound for the reply offsets beside them (the page checks the offsets).
      .map(withCleanActs)
      // And a turn's budget figures, as loadChat keeps them (next version).
      .map(withCleanFigures)
      // And its not-applied line (next version, Pep's edits).
      .map(withCleanUnapplied)
      // And its looks record (next version, Pep's looks).
      .map(withCleanLooked);
    const row = rowFromFile({ ...data, messages }, id);
    if (!row) return null;
    const u = data.usage ?? {};
    return {
      ...row,
      usage: { in: Number(u.in) || 0, out: Number(u.out) || 0, think: Number(u.think) || 0 },
      // v12.75 (review): the settings log and the folder too. Dropped here, a reopened chat lost both (openSession reads
      // them from this) and a renamed one had them taken off the disk.
      ...(Array.isArray(data.settings) ? { settings: data.settings as SettingsSnapshot[] } : {}),
      ...(typeof data.dir === "string" ? { dir: data.dir } : {}),
      messages,
    };
  } catch { return null; }
}

export function writeSessionIndex(project: string, rows: SessionRow[]): void {
  const dir = sessionsDir(project);
  try {
    if (!exists(dir)) Deno.mkdirSync(dir, { recursive: true });
    writeFileAtomic(joinPath(dir, "index.json"), JSON.stringify({ sessions: rows }, null, 1));
  } catch (exc) {
    console.error(`[prompit] could not write the chat index for ${project}: ${exc}`);
  }
}

/** Rebuild the listing by parsing the files themselves. Slow — which is why it
 *  is not the normal path — but it is what makes a lost or corrupt index.json
 *  a delay rather than a lost archive. */
export function rebuildSessionIndex(project: string): SessionRow[] {
  const rows: SessionRow[] = [];
  for (const id of sessionIdsOnDisk(project)) {
    const s = readSessionRaw(project, id);
    if (s) rows.push({ id: s.id, title: s.title, created: s.created, updated: s.updated, msgs: s.msgs, chars: s.chars, tokens: s.tokens });
  }
  rows.sort((a, b) => b.updated - a.updated);
  writeSessionIndex(project, rows);
  return rows;
}

/** Newest first. Repairs itself when the index and the directory disagree —
 *  a file deleted by hand, an index that never got written because the disk
 *  was full, rather than reporting whichever of the two happened to be read. */
export function listSessions(project: string): SessionRow[] {
  const dir = sessionsDir(project);
  if (!isDir(dir)) return [];
  const onDisk = sessionIdsOnDisk(project).sort();
  const f = joinPath(dir, "index.json");
  let rows: SessionRow[] | null = null;
  if (isFile(f)) {
    try {
      const data = JSON.parse(readTextCapped(f, 400_000));
      if (Array.isArray(data?.sessions)) {
        rows = (data.sessions as Record<string, unknown>[])
          .filter((r) => validSessionId(r?.id))
          .map((r) => ({
            id: String(r.id),
            title: cleanSessionTitle(r.title),
            created: Number(r.created) || 0,
            updated: Number(r.updated) || 0,
            msgs: Number(r.msgs) || 0,
            chars: Number(r.chars) || 0,
            tokens: r.tokens === null || r.tokens === undefined ? null : (Number(r.tokens) || null),
          }));
      }
    } catch { rows = null; }
  }
  // The files are the truth. If the index describes a different set, it is
  // stale and gets rebuilt from what is actually there.
  if (!rows) return rebuildSessionIndex(project);
  const listed = rows.map((r) => r.id).sort();
  if (listed.length !== onDisk.length || listed.some((id, i) => id !== onDisk[i])) {
    return rebuildSessionIndex(project);
  }
  return rows.sort((a, b) => b.updated - a.updated);
}

export function deleteSessionFile(project: string, id: string): boolean {
  const f = sessionFile(project, id);
  if (!f) return false;
  try { if (isFile(f)) Deno.removeSync(f); } catch { return false; }
  return true;
}

/** Keep the archive at SESSIONS_MAX by dropping the OLDEST, and say which ones
 *  went. A cap that silently eats the conversation you were about to look for
 *  is worse than no cap at all. */
export function pruneSessions(project: string, rows: SessionRow[]): { kept: SessionRow[]; pruned: string[] } {
  const max = sessionsMaxFor(project);
  const sorted = rows.slice().sort((a, b) => b.updated - a.updated);
  if (sorted.length <= max) return { kept: sorted, pruned: [] };
  const kept = sorted.slice(0, max);
  const drop = sorted.slice(max);
  const pruned: string[] = [];
  for (const d of drop) { if (deleteSessionFile(project, d.id)) pruned.push(d.title); }
  return { kept, pruned };
}

/** Move the live transcript into the archive. Returns null when there is
 *  nothing to archive, which is the ordinary case for + NEW CHAT pressed on an
 *  empty conversation, nothing happens, and nothing is claimed to have. */
export function archiveCurrentChat(project: string, title?: string): { id: string; title: string; pruned: string[] } | null {
  const messages = loadChat(project);
  if (!messages.length) return null;
  // Read BEFORE the new file lands: listSessions repairs itself when the index
  // and the directory disagree, and a file this function has just written but
  // not yet indexed is exactly that disagreement — asking afterwards would
  // re-parse every archived transcript to rebuild an index we are about to
  // overwrite anyway.
  const existing = listSessions(project);
  // The id the conversation has had since it was born, so the chat in HISTORY
  // and the folder its files are in are the same chat (v11.49).
  const meta = chatMetaFor(project);
  const id = meta.id;
  const usage = usageFor(project);
  // The conversation keeps its OWN dates. Stamping Date.now() here is what
  // made switching chats reorder the list and lose the one you left.
  const origin = chatOriginFor(project);
  const rec: SessionFile = {
    id,
    title: title
      ? cleanSessionTitle(title)
      : (liveChatTitle(project) || sessionTitleFrom(messages)),
    created: origin.created,
    updated: origin.updated,
    msgs: messages.length,
    chars: messages.reduce((n, m) => n + m.content.length, 0),
    tokens: usage.in + usage.out > 0 ? usage.in + usage.out : null,
    usage: { ...usage },
    // Carried with the conversation, so an archived chat can still say what it
    // was run with. Copied, not referenced: the live log keeps changing.
    settings: loadSettingsLog(project).map((x) => ({ ...x })),
    dir: meta.dir,
    messages,
  };
  const dir = sessionsDir(project);
  try {
    if (!exists(dir)) Deno.mkdirSync(dir, { recursive: true });
    writeFileAtomic(joinPath(dir, id + ".json"), JSON.stringify(rec, null, 1));
  } catch (exc) {
    console.error(`[prompit] could not archive the transcript for ${project}: ${exc}`);
    return null;
  }
  const { kept, pruned } = pruneSessions(project, [
    { id: rec.id, title: rec.title, created: rec.created, updated: rec.updated, msgs: rec.msgs, chars: rec.chars, tokens: rec.tokens },
    ...existing.filter((r) => r.id !== id),
  ]);
  writeSessionIndex(project, kept);
  return { id, title: rec.title, pruned };
}

/** v12.75 (review): the live chat archived before it is cleared, or why it could not be. archiveCurrentChat answers null
 *  both for "nothing to archive" and for an archive that could not be written, and both callers cleared the chat after
 *  it, so a saved-chats folder that could not be written lost the live conversation for good. */
export function archiveBeforeClear(project: string): { ok: true; archived: ReturnType<typeof archiveCurrentChat> } | { ok: false; error: string } {
  const had = loadChat(project).length > 0;
  const archived = archiveCurrentChat(project);
  return had && !archived
    ? { ok: false, error: "The chat could not be saved to HISTORY (the console says why), so it was left as it is: nothing was cleared." }
    : { ok: true, archived };
}

/** Bring an archived chat back as the live transcript. The live one it replaces
 *  is archived first, so nothing is lost by looking at something else. */
export async function openSession(project: string, id: string): Promise<
  { ok: true; opened: SessionFile; archived: { id: string; title: string; pruned: string[] } | null } | { ok: false; error: string; gone?: true }
> {
  const s = readSessionRaw(project, id);
  if (!s) return { ok: false, error: "that chat is no longer there", gone: true };
  const kept = archiveBeforeClear(project);
  if (!kept.ok) return kept;
  const archived = kept.archived;
  // Same reason as above: read the listing while it still matches the directory.
  const after = listSessions(project).filter((r) => r.id !== id);
  // Bumps the generation, which discards any save still in flight from a run
  // that has only just stopped, and zeroes the counters before they are set
  // from the chat being opened.
  clearChat(project);
  usageTotals.set(chatKey(project), { ...s.usage });
  // Restored alongside the counters, and AFTER clearChat has emptied it, so a
  // reopened chat carries the settings it actually ran under rather than the
  // ones that happened to be live a moment ago.
  settingsLog.set(chatKey(project), (s.settings ?? []).map((x) => ({ ...x })));
  // Restored with the dates it had, and saved WITHOUT touching them: merely
  // opening a chat is not activity, so the list does not reshuffle.
  chatOrigins.set(chatKey(project), { created: s.created, updated: s.updated });
  // An archived chat carries its name back with it: it was renamed once and
  // opening it must not undo that.
  chatTitles.set(chatKey(project), s.title);
  // Its own id and its own folder come back with it, so anything it writes
  // from here lands where the rest of that chat's work already is (v11.49).
  chatMetas.set(chatKey(project), { id: s.id, dir: safeChatDir(project, s.dir) });
  // v12.75 (review): a save that failed leaves the saved file as the only copy, so it stays, and the chat's id and folder
  // are taken back off the live slot (clearChat): a chat started next under that id would be archived over it.
  if (!await saveChat(project, s.messages, undefined, false)) {
    clearChat(project);
    return { ok: false, error: "that chat could not be opened: its transcript could not be written (the console says why). It is still in HISTORY." };
  }
  // Only now: until the live file exists, this file is the only copy.
  deleteSessionFile(project, id);
  writeSessionIndex(project, after);
  return { ok: true, opened: s, archived };
}

export function renameSession(project: string, id: string, title: string): boolean {
  const s = readSessionRaw(project, id);
  if (!s) return false;
  const f = sessionFile(project, id);
  if (!f) return false;
  const next = cleanSessionTitle(title);
  try {
    // v12.75 (review): the file as it is, its title changed and nothing else. Written from readSessionRaw's copy, which
    // keeps only the turns a chat is opened with, a rename took the notes off the disk.
    const whole = JSON.parse(readTextCapped(f, CHAT_MAX_CHARS * 4)) as Record<string, unknown>;
    writeFileAtomic(f, JSON.stringify({ ...whole, title: next }, null, 1));
  } catch (exc) {
    console.error(`[prompit] could not rename a saved chat for ${project}: ${exc}`);
    return false;
  }
  writeSessionIndex(project, listSessions(project).map((r) => r.id === id ? { ...r, title: next } : r));
  return true;
}

export function deleteSession(project: string, id: string): boolean {
  if (!readSessionRaw(project, id)) return false;
  const after = listSessions(project).filter((r) => r.id !== id);
  if (!deleteSessionFile(project, id)) return false;
  writeSessionIndex(project, after);
  return true;
}

/** A saved chat rendered for the model to READ. Plainly labelled as a record of
 *  a past conversation, so it cannot be mistaken for the turn in progress. */
export function sessionAsContext(s: SessionFile): string {
  const body = s.messages
    .map((m) => (m.role === "user" ? "YOU: " : "PROMPIT: ") + m.content)
    .join("\n\n");
  return `--- SAVED CHAT (read-only record of an earlier conversation): ${s.title} ---\n${body}\n--- END SAVED CHAT ---`;
}

/** Delete a project's whole archive. Only ever called when the project itself
 *  is being forgotten. */
export function removeSessions(project: string): void {
  const dir = sessionsDir(project);
  try { if (isDir(dir)) Deno.removeSync(dir, { recursive: true }); } catch { /* already gone */ }
}

/** Strip images before storing: base64 payloads would bloat the file enormously
 *  and are of no use once the turn is over. The text note stays. */
export function stripImages(messages: ChatMsg[]): ChatMsg[] {
  return messages.map((m) => m.images && m.images.length
    ? { ...m, images: undefined, content: m.content + `\n[${m.images.length} image(s) attached]` }
    : m);
}

/** Cumulative tokens for a project, kept beside its transcript so "how much
 *  have I used" survives a reload and a restart. Reset by New Chat. */
export const usageTotals = new Map<string, { in: number; out: number; think: number }>();

export function usageFor(project: string): { in: number; out: number; think: number } {
  const key = chatKey(project);
  let u = usageTotals.get(key);
  if (!u) {
    u = { in: 0, out: 0, think: 0 };
    // Recover from disk on first use after a restart.
    try {
      const f = chatFile(project);
      if (isFile(f)) {
        const data = JSON.parse(readTextCapped(f, CHAT_MAX_CHARS * 4));
        if (data?.usage && typeof data.usage === "object") {
          u = {
            in: Number(data.usage.in) || 0,
            out: Number(data.usage.out) || 0,
            think: Number(data.usage.think) || 0,
          };
        }
      }
    } catch { /* no stored total yet */ }
    usageTotals.set(key, u);
  }
  return u;
}
