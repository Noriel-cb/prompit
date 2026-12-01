// prompit_thinking.ts
// The thinking log (v11.62): reasoning kept for the OPERATOR beside the server, never in the transcript and never sent to a model; and the slicer TRANSCRIPTS reads it back with.
//
// Moved out of prompit_server.ts byte-for-byte (v11.62). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { loopAppend } from "./prompit_record.ts";
import { redactSecrets } from "./prompit_secrets.ts";

/**
 * THE THINKING LOG.
 *
 * A model's reasoning is never stored in the transcript and never sent back:
 * Qwen's own template strips prior thinking when building the next prompt,
 * and PROMPIT holds to the same rule, because a model fed its old reasoning
 * imitates it and pays context for the privilege. But that is a rule about
 * what the MODEL sees. The operator tracing how a six-hour run reached a bad
 * decision wants exactly this text, so it is written here instead: beside the
 * server, in the same protected neighbourhood as the audit log, where the
 * model can neither read it nor write it.
 *
 * Deliberately NOT the chat transcript. Reasoning routinely dwarfs the reply
 * it produced — one Blockfall step thought for 645 lines — and the transcript
 * is read back on every load and TRIMMED against the model's context. Putting
 * thinking there would push real conversation out of the window to make room
 * for text nobody sends.
 *
 * Buffered per step and flushed once, because a write per token would be a
 * syscall per token. Redacted like everything else that lands on disk:
 * reasoning quotes the files it just read.
 */
export const THINK_LOG_MAX_BYTES = 2_000_000;

export const THINK_LOG_FILE = "thinking.log";

/** The in-memory buffer flushes at the end of a step — but a step that never
 *  produces a reply never reaches that point, and a run can retry a dropped
 *  engine several times per step. Without this the buffer would grow for the
 *  whole run. Flushing early splits one step's reasoning across two headers,
 *  which is the cheap half of the trade. */
export const THINK_BUF_FLUSH_BYTES = 262_144;

export function appendThinking(project: string, cycle: number, step: number, text: string): void {
  const body = text.trim();
  if (!body) return;
  const head = `\n=== cycle ${cycle} · step ${step} · ${new Date().toISOString()} ===\n`;
  loopAppend(project, THINK_LOG_FILE, head + redactSecrets(body), THINK_LOG_MAX_BYTES);
}

/* ---- a task's reasoning, read back (v11.37) ----------------------------
 * The transcript never stores thinking (v11.11: it would push real
 * conversation out of the model's window), but thinking.log beside the
 * audit log holds it per step, stamped with the time. A task record carries
 * its start and finish, so the task's reasoning is the slice of the log
 * between them. Read on demand, never sent to the model, capped, and already
 * redacted at the write site. Props only: one task runs at a time, so a
 * time window IS the task. */
export const THINK_SLICE_MAX_CHARS = 400_000;

/** The slack either side of the record's times: the record is stamped
 *  around the run, the log inside it. */
export const THINK_SLICE_SLACK_MS = 15_000;

export const THINK_HEADER_RE = /^=== cycle (\d+) · step (\d+) · (\S+) ===$/;

/** Pure: the steps of `text` (one or more thinking.log generations, oldest
 *  first) whose header time falls inside [fromMs, toMs]. `before` says
 *  whether the log holds anything OLDER than the window, which is how a
 *  caller tells "this task never thought" from "its reasoning rotated
 *  away". Bounded: once the total passes the cap the rest is dropped and
 *  said. */
export function sliceThinkingLog(text: string, fromMs: number, toMs: number): { steps: { cycle: number; step: number; ts: number; text: string }[]; before: boolean; after: boolean; truncated: boolean } {
  const steps: { cycle: number; step: number; ts: number; text: string }[] = [];
  let before = false, after = false, truncated = false, total = 0;
  for (const s of thinkingSteps(text)) {
    if (s.ts < fromMs) before = true;
    else if (s.ts > toMs) after = true;
    else if (total + s.text.length > THINK_SLICE_MAX_CHARS) truncated = true;
    else { total += s.text.length; steps.push(s); }
  }
  return { steps, before, after, truncated };
}

/** Pure: every step of `text` (one or more thinking.log generations, oldest first), in the order written, each body
 *  trimmed. The one reader of appendThinking's header (sliceThinkingLog, thinkingForChat). */
export function thinkingSteps(text: string): { cycle: number; step: number; ts: number; text: string }[] {
  const out: { cycle: number; step: number; ts: number; text: string }[] = [];
  let cur: { cycle: number; step: number; ts: number; lines: string[] } | null = null;
  const flush = () => {
    if (cur) out.push({ cycle: cur.cycle, step: cur.step, ts: cur.ts, text: cur.lines.join("\n").trim() });
    cur = null;
  };
  for (const line of text.split(/\r?\n/)) {
    const m = THINK_HEADER_RE.exec(line);
    if (m) {
      flush();
      const ts = Date.parse(m[3]);
      cur = { cycle: Number(m[1]), step: Number(m[2]), ts: Number.isFinite(ts) ? ts : 0, lines: [] };
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  flush();
  return out;
}

/* ---- a saved chat's reasoning, read back (next version) ------------------
 * The chat file never holds reasoning (above), so a reload used to take every THINKING card off the page. Pump and Prop
 * write each step's reasoning here with its time, and each of their user turns is stamped, so a reply's reasoning is the
 * steps written after the user turn before it and before the next user turn (or now). For the PAGE only: the caller
 * adds it to the messages it sends to the page, and nothing stores it, sends it to a model, exports it or audits it.
 * Pep replies are never written here, so they find nothing in their window and get nothing. */
export const THINK_CHAT_CAP_LINE = "[… the rest of this reply's reasoning is over the display cap]";

/** Pure: the reasoning of each assistant turn of `msgs`, by index, from the thinking.log text `text` (generations
 *  oldest first). A step is in a reply's window when its header time is at or after the user turn before the reply and
 *  before the next user turn, or at or before `now` when there is none. A window whose start or end has no stamp is
 *  left out rather than guessed. Steps are joined as TRANSCRIPTS joins a task's (prompit_ui_propdesk.js). Bounded:
 *  THINK_SLICE_MAX_CHARS for the whole chat, the newest reply first; the reply the cap cuts ends with
 *  THINK_CHAT_CAP_LINE, and an older one past the cap gets that line alone. */
export function thinkingForChat(text: string, msgs: readonly { role: string; ts?: number }[], now: number): Map<number, string> {
  const out = new Map<number, string>();
  const stamp = (m: { ts?: number } | undefined) => m && typeof m.ts === "number" && Number.isFinite(m.ts) && m.ts > 0 ? m.ts : null;
  // Each assistant turn with the user turn before it and after it. Notes sit between and are skipped.
  const windows: { at: number; from: number; to: number }[] = [];
  // One reply per window: normalizeTranscript merges a run's replies, so a second one is not expected; the first keeps
  // the window rather than both showing the same steps.
  const taken = new Set<number>();
  let lastUser = -1;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "user") { lastUser = i; continue; }
    if (m.role !== "assistant" || lastUser < 0 || taken.has(lastUser)) continue;
    taken.add(lastUser);
    let next = -1;
    for (let j = i + 1; j < msgs.length; j++) if (msgs[j].role === "user") { next = j; break; }
    const from = stamp(msgs[lastUser]);
    const to = next < 0 ? now + 1 : stamp(msgs[next]);
    if (from !== null && to !== null && to > from) windows.push({ at: i, from, to });
  }
  if (!windows.length || !text) return out;
  const steps = thinkingSteps(text).filter((s) => s.text);
  let left = THINK_SLICE_MAX_CHARS;
  for (let k = windows.length - 1; k >= 0; k--) {
    const w = windows[k];
    const joined = steps.filter((s) => s.ts >= w.from && s.ts < w.to).map((s) => "[cycle " + s.cycle + " · step " + s.step + "]\n" + s.text).join("\n\n");
    if (!joined) continue;
    if (joined.length <= left) { out.set(w.at, joined); left -= joined.length; continue; }
    let cut = joined.slice(0, left);
    // Never end on half of a surrogate pair.
    if (cut && /[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    out.set(w.at, (cut ? cut + "\n\n" : "") + THINK_CHAT_CAP_LINE);
    left = 0;
  }
  return out;
}
