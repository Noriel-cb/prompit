// prompit_request.ts
// The model request path: buildRequest (the ONE door every request leaves through: the note role stripped, thinking budgeted, the tools offer, per-request sampling), the reply budget, the sampling sanitiser and payload, the SSE line reader, the think-tag splitter, and the stream parser with usage and the cache figure.
//
// Moved out of prompit_server.ts byte-for-byte (v11.60). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { type ChatMsg, CHARS_PER_TOKEN, keptFigures, keptUnapplied, keptLooked } from "./prompit_chats.ts";
import { MAX_TOKENS, EngineError, MAX_LOCAL_REPLY_TOKENS, HIGH_THINK_SHARE, HIGH_THINK_TOKENS, LOOP_MAX_REVIEW_ROUNDS, CRITICAL_PASSES_DEFAULT } from "./prompit_config.ts";
import { type SamplingPrefs, type ReasoningEffort, isReasoningEffort, roundTo1024, state, isEngineProvider, VLLM_PROVIDER, chatKey } from "./prompit_state.ts";
import { rememberSecret, redactSecrets } from "./prompit_secrets.ts";
import { SAMPLING, llama, type EffortTop, llamaBase, llamaManaged, LLAMA_KEY, slots2Active, MIN_REPLY_TOKENS, modelContextTokens, CTX_SAFETY_TOKENS, loadedModelSampling, engineKindOf, vllmBudgetSent, VLLM_BUDGET_REFUSED, type TextEngineKind, type EngineEffortLevel, effortForLevels } from "./prompit_engine.ts";
import type { ModelSampling } from "./prompit_gguf.ts";

export interface BuiltRequest { provider: "openai" | null; url: string; headers: Record<string, string>; payload: unknown; error: string | null; }

/**
 * Each provider wants images in a different shape. These three helpers are the
 * only place that difference lives.
 *
 * OpenAI-compatible (llama.cpp with --mmproj): a content
 * ARRAY of {type:"text"} / {type:"image_url", image_url:{url:"data:..."}}.
 * A plain string is still sent when there are no images, because some
 * OpenAI-compatible servers reject the array form.
 */
export function openAiContent(m: ChatMsg): unknown {
  if (!m.images || m.images.length === 0) return m.content;
  const parts: unknown[] = [];
  if (m.content) parts.push({ type: "text", text: m.content });
  for (const img of m.images) parts.push({ type: "image_url", image_url: { url: `data:${img.mime};base64,${img.b64}` } });
  return parts;
}

/** Share of the reply allowance held back from thinking, so an answer always
 *  fits. Larger in loop mode: a chat turn that thinks hard and answers briefly
 *  is fine, a loop step that thinks hard and writes no file is a wasted cycle. */
export const ANSWER_RESERVE_SHARE = 0.40;

export const ANSWER_RESERVE_SHARE_LOOP = 0.60;

/** Never reserve less than this. Below it there is no room for a whole file. */
export const ANSWER_RESERVE_MIN = 1024;

/**
 * How many tokens of thinking to allow, given the room this request actually
 * has. Zero is a legitimate answer, not a bug: when the allowance has shrunk to
 * the floor there is only room for the answer, and forcing the model straight
 * past thinking is better than an empty reply.
 */
export function thinkingBudget(replyCap: number, loop: boolean, reservePct = 0): number {
  if (!(replyCap > 0)) return -1;                       // unknown room: do not constrain
  // The operator's figure wins when they have set one; 0 keeps the automatic
  // split, which is what it was before the control existed.
  const share = reservePct > 0
    ? reservePct / 100
    : (loop ? ANSWER_RESERVE_SHARE_LOOP : ANSWER_RESERVE_SHARE);
  const reserve = Math.max(ANSWER_RESERVE_MIN, Math.floor(replyCap * share));
  return Math.max(0, replyCap - reserve);
}

/** Injected into the model's own thinking stream immediately before the forced
 *  end tag, so it reads as its own last thought rather than an interruption. */
export const BUDGET_FORCE_MESSAGE =
  "\n\nI have used the thinking budget for this reply. I must stop reasoning now and write the answer immediately, " +
  "starting with the most important part in case I am cut short.\n";

/**
 * One line telling the model what it has left. Appended to the LAST USER
 * MESSAGE at send time — never to the system prompt, for two reasons: llama.cpp
 * caches the common prefix of a request, so a figure that changes every turn
 * would invalidate that cache and make every request slower; and Qwen's
 * template raises outright on a system message that is not the first.
 * It is never stored in the transcript either.
 */
export function budgetNote(replyCap: number, think: number, loop: boolean): string {
  if (!(replyCap > 0)) return "";
  const approx = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const head = `[BUDGET: about ${approx(replyCap)} tokens for this whole reply, and your thinking is spent from it.`;
  if (think < 0) return `${head} Answer within it, anything past it is cut off mid-word and lost.]`;
  if (think === 0) {
    return `${head} There is only room for the answer, so thinking is turned off for this one. ` +
      `Write the answer directly.]`;
  }
  const write = replyCap - think;
  return `${head} Thinking is capped at ${approx(think)} and will be cut off there, leaving about ` +
    `${approx(write)} to write with${loop ? ", enough for a file, if you do not spend it thinking" : ""}. ` +
    `Plan briefly, then write.]`;
}

/** The same figures as budgetNote, short, for a Pump step (next version). They are KEPT in the conversation, at the end
 *  of the step's STATE line (or of its last message), where budgetNote was added to the request and then dropped: the
 *  next request re-sent that message without it, and the engine's prompt cache stopped matching just before the
 *  previous reply. Kept, every word costs on every later step, so this is the short form. Empty where budgetNote is.
 *  Next version: a Pep message keeps the same figures with its turn (ChatMsg.figures); STEP_FIGURES_SHAPE
 *  (prompit_chats.ts) is their exact shape, and a stored value in any other is dropped. */
export function stepFigures(replyCap: number, think: number): string {
  if (!(replyCap > 0)) return "";
  const approx = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const head = `budget about ${approx(replyCap)} tokens for this reply`;
  if (think < 0) return head;
  if (think === 0) return `${head}, no room to think`;
  return `${head}, thinking capped at ${approx(think)}`;
}

/** Did the engine ignore the budget we sent? Measured from what it actually
 *  produced, because a request field that is silently dropped is the single
 *  most expensive failure this control has had, twice. */
export function budgetIgnored(sentBudget: number, thinkChars: number): boolean {
  if (sentBudget < 0) return false;
  const thoughtTokens = Math.ceil(thinkChars / CHARS_PER_TOKEN);
  // Generous slack: the budget counts real tokens and this counts characters
  // over three. Only a gross overshoot means "not honoured".
  return thoughtTokens > sentBudget * 1.5 + 512;
}

/** Next version: what PROMPIT says when a cap it sent was not kept, by the engine that ran the request, with that
 *  engine's own fix. It said "update llama.cpp" whatever was running, which on Pro-Strata or vLLM sent the operator to
 *  a program that was not involved. `frontCap`: whether the Pro-Strata front end's --help says it keeps the cap
 *  (strataFrontCapIn); null where that is not known. Pure. */
export function budgetIgnoredNote(kind: TextEngineKind, sent: number, spent: number, frontCap: boolean | null = null): string {
  const head = `PROMPIT capped this model's thinking at ${sent} tokens for that request and it produced about ${spent}`;
  const lever = "THINKING (⚙) is the only lever, and a lower effort is the safer setting on a limited context.";
  if (kind === "strata") {
    return frontCap
      ? `${head}, although this Pro-Strata build keeps the cap. Its front end ends the thinking only where the model's template marks it, and its log says "no thinking tags" for a model whose template does not. On this model ${lever}`
      : `${head}, so this Pro-Strata build is not keeping the cap: its front end reads \`reasoning_budget_tokens\` and, before the build whose \`unbiased-strata --help\` lists "thinking cap", does nothing with it. ` +
        `Update Pro-Strata to get the guarantee that a reply always has room left to answer in. Until then, ${lever}`;
  }
  if (kind === "vllm") {
    return `${head}, so this vLLM did not keep \`thinking_token_budget\` for this model. vLLM ends the thinking through the reasoning parser set for the model (PROVIDER), and only when that parser gives it the tokens that close the thinking. ` +
      `Check that the parser matches the model. Until then, ${lever}`;
  }
  return `${head}, so this llama.cpp build is ignoring the cap. ` +
    `\`reasoning_budget_tokens\` as a request field is recent; an older build accepts it silently and does nothing. ` +
    `Update llama.cpp to get the guarantee that a reply always has room left to answer in. Until then, ${lever}`;
}

/**
 * Copy of `messages` with the budget line appended to the last USER message.
 *
 * A copy, because the original is the saved transcript: a per-request figure
 * written into it would be replayed as history for ever, and would be wrong by
 * the next turn.
 */
export function withBudgetNote(messages: ChatMsg[], note: string): ChatMsg[] {
  if (!note) return messages;
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role !== "user") continue;
    const m = out[i];
    if (typeof m.content !== "string") return out;   // an image turn: leave it alone
    out[i] = { ...m, content: `${m.content}\n\n${note}` };
    return out;
  }
  return out;
}

/** Next version: copy of `messages` with each user turn's kept budget figures (ChatMsg.figures, a Pep turn's) at the end
 *  of its text, as `[figures]` on a line of their own. EVERY such turn, old or new, every time: the figures were sent with
 *  the turn the first time, so they are sent with it again, and the request starts as the one before it did. A turn
 *  without them, and every request with none (Pump's, a Prop's), goes out exactly as before. PURE. */
export function withKeptFigures(messages: ChatMsg[]): ChatMsg[] {
  if (!messages.some((m) => keptFigures(m) || keptUnapplied(m) || keptLooked(m))) return messages;
  return messages.map((m) => {
    const fig = keptFigures(m);
    // Next version, Pep's edits: a turn's kept not-applied line (ChatMsg.unapplied) at the START of its text, the same way
    // every time, for the same reason.
    const line = keptUnapplied(m);
    // Next version, Pep's looks: its looks record after it, each in its own brackets.
    const looked = keptLooked(m);
    if (!fig && !line && !looked) return m;
    return { ...m, content: `${line ? line + "\n\n" : ""}${looked ? looked + "\n\n" : ""}${m.content}${fig ? `\n\n[${fig}]` : ""}` };
  });
}

export function buildRequest(
  provider: string, modelId: string, messages: ChatMsg[], systemContent: string,
  maxTokens = MAX_TOKENS,
  /** Thinking allowance for THIS request, and whether to tell the model. -1
   *  leaves the engine unconstrained, which is what every non-local provider
   *  gets. */
  think: { budget: number; note: string } | null = null,
  /** Sampling for THIS request. Defaults to the operator's global settings;
   *  a Prop task under an engine profile passes the profile's (v11.19), so
   *  a concurrent operator run keeps its own values. */
  sampling: SamplingPrefs = SAMPLING,
  /** Native tool schemas (v11.20). Sent as `tools` with `tool_choice: auto`
   *  on the LOCAL provider only, and only when the caller decided the loaded
   *  template can use them. Absent = fences only, exactly as before. */
  tools?: unknown[],
  /** Next version: the folder this request is for ("" for none), for vLLM's prefix-cache salt (vllmCacheSalt). */
  project = "",
): BuiltRequest {
  // A "note" turn is PROMPIT talking to the OPERATOR (the loop metrics line).
  // It lives in the stored transcript and the export; the model never sees it.
  // Filtered here, the one door every request leaves through, rather than at
  // each call site (§4.2 #17: one function owns a rule).
  messages = messages.filter((m) => m.role !== "note");
  // vLLM (next version): the same engine port and key, its own request (vllmPayload).
  if (provider === VLLM_PROVIDER) {
    if (messages.some((m) => m.images && m.images.length)) {
      return { provider: null, url: "", headers: {}, payload: null, error: VLLM_TEXT_ONLY };
    }
    return {
      provider: "openai", url: `${llamaBase()}/v1/chat/completions`,
      headers: llamaManaged()
        ? { "Content-Type": "application/json", "Authorization": `Bearer ${LLAMA_KEY}` }
        : { "Content-Type": "application/json" },
      payload: vllmPayload(messages, systemContent, maxTokens, think, sampling, tools, project),
      error: null,
    };
  }
  // llama.cpp and Unbiased Strata: the one engine PROMPIT started on its port, asked the same way.
  if (isEngineProvider(provider)) {
    return {
      provider: "openai", url: `${llamaBase()}/v1/chat/completions`,
      // Only sent to 127.0.0.1:8080, and only meaningful to a server PROMPIT
      // started with the matching --api-key.
      headers: llamaManaged()
        ? { "Content-Type": "application/json", "Authorization": `Bearer ${LLAMA_KEY}` }
        : { "Content-Type": "application/json" },
      payload: {
        model: modelId || "local-model",
        // Next version: an assistant turn's kept reasoning goes back as `reasoning_content` (KEEP THINKING), the field
        // llama.cpp hands the template; the template then renders the reply as the engine generated it.
        messages: [{ role: "system", content: systemContent }, ...withBudgetNote(withKeptFigures(messages), think?.note ?? "").map((m) => ({
          role: m.role, content: openAiContent(m), ...(m.role === "assistant" && m.reasoning ? { reasoning_content: m.reasoning } : {}),
        }))],
        stream: true,
        // Newer llama.cpp follows the OpenAI spec and reports usage only when
        // asked; older builds send it regardless and ignore this field. Either
        // way PROMPIT ends up with the engine's real numbers instead of a guess.
        stream_options: { include_usage: true },
        max_tokens: maxTokens,
        // With the 2-slot SUBAGENTS layout the conversation is pinned to slot
        // 0 so a digest on slot 1 can never evict its prompt cache. Sent only
        // when the running engine actually has the slots.
        ...(slots2Active() ? { id_slot: 0 } : {}),
        // v12.55: THINKING's top step goes out under the name the LOADED model's template gives it.
        ...samplingPayload(true, sampling, llama.effortTop, loadedModelSampling(), llama.effortLevels),
        // Offered to every local engine whose loaded template declares tools under --jinja (engineHoldsToolCalls),
        // read off the running engine on each request.
        ...(tools && tools.length && engineHoldsToolCalls(engineKindOf(llama.opts)) ? { tools, tool_choice: "auto" } : {}),
        // v12.100: Unbiased Strata only, its own timings on every streamed chunk, for its live speed (strataTimingsAsked).
        // llama.cpp's request is unchanged: its speed is in llama-server's own log lines.
        ...(strataTimingsAsked() ? { timings_per_token: true } : {}),
        // Enforced by the engine: when this runs out, llama.cpp forces the
        // model's own end-of-thinking tokens, so the reply cannot be all
        // reasoning and no answer. A no-op on a model whose template has no
        // thinking tags, which is correct.
        ...(think && think.budget >= 0
          ? { reasoning_budget_tokens: think.budget, reasoning_budget_message: BUDGET_FORCE_MESSAGE }
          : {}),
      },
      error: null,
    };
  }
  return { provider: null, url: "", headers: {}, payload: null, error: `Provider '${provider}' is not recognized by this backend.` };
}

/** Said instead of sending a picture to vLLM: PROMPIT runs it for text only (next version). */
export const VLLM_TEXT_ONLY = "vLLM runs text only in PROMPIT: this conversation holds a picture, so nothing was sent. Start a new chat without it, or pick llama.cpp under PROVIDER for pictures.";

/** PROMPIT's sampling under vLLM's own names (next version), from vLLM 0.33.0's chat request
 *  (vllm/entrypoints/openai/chat_completion/protocol.py:240-289): temperature, top_p, top_k, min_p and presence_penalty
 *  keep their names; THINKING goes as reasoning_effort (267), which vLLM hands the template. DRY has no vLLM
 *  counterpart and is not sent (VLLM_UNSENT). Nothing llama.cpp-only is ever in it. Pure. */
export function vllmSamplingPayload(s: SamplingPrefs, rec: ModelSampling | null): Record<string, unknown> {
  const e = effectiveSampling(s, rec);
  const out: Record<string, unknown> = { temperature: e.temperature, top_p: e.top_p };
  if (e.top_k > 0 || (rec?.top_k === 0 && s.sampling_auto !== false)) out.top_k = e.top_k;
  if (e.min_p !== undefined) out.min_p = e.min_p;
  if ((s.presence_penalty ?? 0) > 0) out.presence_penalty = s.presence_penalty;
  // Its template cannot be read, so the top step is "high", llama.cpp's cannot-be-shown case.
  out.reasoning_effort = effortWord(s.reasoning_effort, "high");
  return out;
}

/** PROMPIT's settings vLLM has no counterpart for, as the note that says they were not sent; "" when none is on. Pure. */
export function vllmUnsentNote(s: SamplingPrefs): string {
  return (s.dry_multiplier ?? 0) > 0 ? "DRY is not sent to vLLM: it has no such sampler. It stays set for llama.cpp's folders." : "";
}

/** Next version: vLLM's prefix-cache salt per folder (the operator, 14 November 2026). vLLM reuses cached prompt blocks only
 *  between requests with the same `cache_salt` (vllm/v1/core/kv_cache_utils.py:659-669, v0.33.0), so a folder's cached
 *  prompt is never shared with another folder's, and the time a request takes cannot tell one folder about another's
 *  opening. One salt per folder, keyed by its registered path (chatKey: a pair's two names on one folder share it), made
 *  the first time that folder asks vLLM; requests with no folder share ONE salt of their own, which no folder's key can
 *  reach. In memory only: vLLM's cache dies with it, and a new launch makes new salts. 32 random bytes as 64 lowercase
 *  hex characters, which vLLM's rules take (vllm/entrypoints/generate/base/protocol.py:38-58: non-empty, at most 128,
 *  no '@', '/', backslash or NUL). Each is a secret: registered with rememberSecret before it is first used, so
 *  redactSecrets cuts it from anything shown, logged or stored. */
const VLLM_SALTS = new Map<string, string>();
let vllmNoFolderSalt = "";
function newVllmSalt(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  const salt = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  rememberSecret(salt);
  return salt;
}
export function vllmCacheSalt(project: string): string {
  if (!project) return vllmNoFolderSalt ||= newVllmSalt();
  const key = chatKey(project);
  let salt = VLLM_SALTS.get(key);
  if (!salt) { salt = newVllmSalt(); VLLM_SALTS.set(key, salt); }
  return salt;
}

/** Next version: what names a request to vLLM and keeps its folder's cache apart, for every request PROMPIT sends it
 *  (vllmPayload and the attachment digest, prompit_attachments.ts): the served model's name, which vLLM 0.33.0 checks
 *  before it reads the prompt (_check_model, vllm/entrypoints/serve/engine/serving.py:49-82: any other name is a 404), and
 *  the folder's cache salt. Only while the running engine is vLLM; {} otherwise, so llama.cpp's and Pro-Strata's requests
 *  are as they were. */
export function vllmRequestIdentity(project: string): { model?: string; cache_salt?: string } {
  if (engineKindOf(llama.opts) !== "vllm") return {};
  const served = llama.opts?.model ?? "";
  return { ...(served ? { model: served } : {}), cache_salt: vllmCacheSalt(project) };
}

/** vLLM's chat request (next version). The same messages, the stream with its usage, the reply cap, the tools when the
 *  start chose a tool parser (the caller decides, from caps.tools), the sampling above, and the thinking budget only
 *  where vllmBudgetSent says the running vLLM takes it. Never id_slot, timings_per_token, reasoning_budget_tokens,
 *  reasoning_budget_message or cache_prompt. A kept reasoning goes back as `reasoning`, vLLM's name (protocol.py:598);
 *  none is kept under vLLM today (KEEP THINKING: its template cannot be shown to use it). */
export function vllmPayload(
  messages: ChatMsg[], systemContent: string, maxTokens: number, think: { budget: number; note: string } | null,
  sampling: SamplingPrefs, tools?: unknown[], project = "",
): Record<string, unknown> {
  return {
    // The served name, and this folder's prefix-cache salt (vllmCacheSalt), only while the running engine is vLLM.
    ...vllmRequestIdentity(project),
    messages: [{ role: "system", content: systemContent }, ...withBudgetNote(withKeptFigures(messages), think?.note ?? "").map((m) => ({
      role: m.role, content: m.content, ...(m.role === "assistant" && m.reasoning ? { reasoning: m.reasoning } : {}),
    }))],
    stream: true,
    // Next version: a running token count on every chunk (continuous_usage_stats, vllm/entrypoints/serve/utils/
    // api_utils.py:273-285), for the live speed only: the request's usage is still the final usage chunk's (parseOpenAI).
    stream_options: { include_usage: true, continuous_usage_stats: true },
    max_tokens: maxTokens,
    ...vllmSamplingPayload(sampling, loadedModelSampling()),
    ...(tools && tools.length ? { tools, tool_choice: "auto" } : {}),
    ...(think && think.budget >= 0 && vllmBudgetSent() ? { thinking_token_budget: think.budget } : {}),
  };
}

/** PROMPIT's own timing of a vLLM reply (next version): the tokens vLLM counted (usage), over the time from the first
 *  piece to the last, as PROMPIT saw them arrive. Labelled as PROMPIT's: the backup when vLLM sent no figures of its own
 *  (vllmOwnSpeedLine), and always for a cut reply. "" when there is nothing to time. Pure. */
export function vllmSpeedLine(outTokens: number | undefined, firstAt: number | undefined, lastAt: number | undefined, cut: boolean): string {
  const n = Number(outTokens), ms = Number(lastAt) - Number(firstAt);
  if (!(n > 1) || !(ms > 0)) return "";
  return `${cut ? "speed so far, timed by PROMPIT (the reply was cut)" : "speed timed by PROMPIT"}: ${n.toLocaleString("en-US")} tokens, first to last in ${(ms / 1000).toFixed(1)} s (${((n - 1) * 1000 / ms).toFixed(1)} tokens/s)`;
}

/** vLLM's own timing of one request (vllm/entrypoints/generate/base/serving.py:45-80, v0.33.0): first token to last
 *  (`generation_time_ms`) and scheduled to first token (`time_to_first_token_ms`), in milliseconds. */
export interface VllmMetrics { genMs?: number; ttftMs?: number }

/** Next version: a vLLM `metrics` object, checked as readTimings checks llama.cpp's: a time is finite and not negative,
 *  anything else is ignored. Null when neither time is usable. Pure. */
export function readVllmMetrics(m: unknown): VllmMetrics | null {
  if (!m || typeof m !== "object") return null;
  const r = m as Record<string, unknown>;
  const ms = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const genMs = ms(r.generation_time_ms), ttftMs = ms(r.time_to_first_token_ms);
  if (genMs === undefined && ttftMs === undefined) return null;
  return { ...(genMs !== undefined ? { genMs } : {}), ...(ttftMs !== undefined ? { ttftMs } : {}) };
}

/** PROMPIT's timing of one vLLM request, for SPEED: the same count as the [vllm] line (vllmSpeedLine), the tokens vLLM
 *  counted after the first over the time from the first piece to the last. */
export interface PrompitTiming { n: number; steps: number; ms: number }

/** Next version: what one finished vLLM request adds to SPEED, the ONE place that decides it (the operator chose "vLLM's own,
 *  PROMPIT's as backup"). `engine` is vLLM's own figures: generation, the reply's tokens after the first over
 *  `generation_time_ms`, and prompt reading, the prompt tokens vLLM did not take from its cache over
 *  `time_to_first_token_ms`. When vLLM sent no usable generation time, `prompit` is PROMPIT's own timing (the same count
 *  as the [vllm] line). At most one is set, and they are never added into one figure (TaskSpeed keeps them apart). A cut
 *  request adds nothing timed, only its count, as for llama.cpp. Pure. */
export function vllmRequestTimings(box: FinishBox, cut: boolean): { engine?: EngineTimings; prompit?: PrompitTiming } {
  if (cut) return {};
  const n = Number(box.usage?.out);
  if (!(n > 1)) return {};
  const m = box.vllmMetrics;
  if (m?.genMs !== undefined && m.genMs > 0) {
    const fresh = Number(box.usage?.in) - Number(box.usage?.cached ?? 0);
    return { engine: {
      gen: { n, steps: n - 1, ms: m.genMs },
      ...(m.ttftMs !== undefined && m.ttftMs > 0 && fresh > 0 ? { prompt: { n: fresh, ms: m.ttftMs } } : {}),
    } };
  }
  const ms = Number(box.lastPieceAt) - Number(box.firstPieceAt);
  return ms > 0 ? { prompit: { n, steps: n - 1, ms } } : {};
}

/** Next version: the [vllm] line for a reply vLLM timed itself, said as vLLM's own. "" when it did not. Pure. */
export function vllmOwnSpeedLine(t: EngineTimings | undefined): string {
  if (!t?.gen) return "";
  const secs = (ms: number) => (ms / 1000).toFixed(1) + " s";
  const parts = [`generation ${t.gen.n.toLocaleString("en-US")} tokens in ${secs(t.gen.ms)} (${(t.gen.steps * 1000 / t.gen.ms).toFixed(1)} tokens/s)`];
  if (t.prompt) parts.push(`prompt ${t.prompt.n.toLocaleString("en-US")} tokens not from its cache in ${secs(t.prompt.ms)} (${(t.prompt.n * 1000 / t.prompt.ms).toFixed(1)} tokens/s)`);
  return "speed, vLLM's own: " + parts.join(" · ");
}

/** Next version: a vLLM reply's speed so far, timed by PROMPIT from vLLM's running count (FinishBox.liveOut): the tokens
 *  since the first over the time since then. Null until LIVE_SPEED_MIN_STEPS tokens have come since the first, as for
 *  Pro-Strata's live figure. Pure. */
export function vllmLiveSpeed(box: FinishBox): number | null {
  const first = box.liveFirst;
  if (!first || box.liveOut === undefined || box.liveOutAt === undefined) return null;
  const steps = box.liveOut - first.n, ms = box.liveOutAt - first.at;
  return steps >= LIVE_SPEED_MIN_STEPS && ms > 0 ? steps * 1000 / ms : null;
}

/** Next version: is this stream line vLLM's refusal of the thinking budget? vLLM 0.33.0 answers a streamed request 200
 *  before it checks it (vllm/entrypoints/generate/base/serving.py:169-171), so the refusal
 *  (vllm/v1/engine/input_processor.py:203) arrives as the stream's first data line, {"error": {"message": ...}}, then
 *  [DONE] (vllm/entrypoints/openai/chat_completion/serving.py:501-507 and 950-953), not as a 400. Pure. */
export function vllmBudgetRefusal(line: string): boolean {
  if (!line.startsWith("data:")) return false;
  try {
    const e = (JSON.parse(line.slice(5).trim()) as { error?: { message?: unknown } } | null)?.error;
    return !!e && typeof e.message === "string" && VLLM_BUDGET_REFUSED.test(e.message);
  } catch { return false; }
}

// --- SSE line reader + provider parsers ------------------------------------
export async function* sseLines(resp: Response, onBytes?: () => void): AsyncGenerator<string> {
  if (!resp.body) return;
  const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      // The read watchdog is fed HERE, on bytes arriving from the engine — not
      // on deltas the parser chose to emit. A model that thinks for ten minutes
      // sends plenty of traffic the parser may ignore (keep-alives, role-only
      // frames), and feeding the watchdog downstream killed healthy runs.
      onBytes?.();
      buf += value;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) { yield buf.slice(0, idx).replace(/\r$/, ""); buf = buf.slice(idx + 1); }
    }
    if (buf) yield buf;
  } finally {
    try { await reader.cancel(); } catch { /* already closed */ }
  }
}

/** Next version: `lines` read up to its first data line, which is returned ("" when the stream ended before one), with the
 *  stream to read on from its start, the lines already read first. Closing that closes `lines`. */
export async function sseFirstData(lines: AsyncGenerator<string>): Promise<{ first: string; lines: AsyncGenerator<string> }> {
  const seen: string[] = [];
  let first = "";
  for (let n = await lines.next(); !n.done; n = await lines.next()) {
    seen.push(n.value);
    if (n.value.startsWith("data:")) { first = n.value; break; }
  }
  return { first, lines: (async function* () { try { yield* seen; yield* lines; } finally { await lines.return(undefined); } })() };
}

/** A piece of the reply. `think` is the model's private reasoning: it is shown
 *  to the operator but never parsed for actions and never stored in history. */
export interface Delta {
  /** "tool" (v11.20): one complete NATIVE tool call from the engine, `d` the
   *  function name and `args` its JSON arguments as streamed. Yielded once
   *  the stream ends, since arguments arrive in fragments. */
  kind: "text" | "think" | "retag" | "tool";
  d: string;
  /** retag only: how many characters of THIS request's text were reasoning. */
  n?: number;
  args?: string;
}

export const TEXT = (d: string): Delta => ({ kind: "text", d });

export const THINK = (d: string): Delta => ({ kind: "think", d });

export const RETAG = (n: number): Delta => ({ kind: "retag", d: "", n });

export const TOOL = (name: string, args: string): Delta => ({ kind: "tool", d: name, args });

/**
 * Re-tag `<think>…</think>` that arrives inside ordinary content as reasoning.
 *
 * Only some llama.cpp builds and chat templates emit a separate
 * `reasoning_content` field; plenty stream the chain of thought inline, wrapped
 * in tags. Left alone that reasoning is shown as the answer, stored as the
 * answer, and fed back as the answer — and worst of all `parseActions` reads
 * it, so a model musing "I could just run rm -rf" is proposing a command.
 *
 * A tag can be split across two deltas, so a short tail is held back until it
 * is known not to be the start of one.
 */
export const THINK_OPEN = /<(think|thinking|reasoning)>/i;

export const THINK_CLOSE = /<\/(think|thinking|reasoning)>/i;

export const MAX_TAG_TAIL = 12;

export const countFences = (s: string): number => (s.match(/```/g) ?? []).length;

/** Fences in `s` when it follows text that ended in `run` backticks, and the run at its end. Three in a row are one
 *  fence and the run starts over, so pieces walked in turn give the same count as countFences over their join, even
 *  when a fence falls across two pieces. */
export const countFencesFrom = (s: string, run: number): { fences: number; run: number } => {
  let fences = 0;
  for (const c of s) {
    if (c !== "`") { run = 0; continue; }
    if (++run === 3) { fences++; run = 0; }
  }
  return { fences, run };
};

export async function* splitThinkTags(
  src: AsyncIterable<Delta>,
): AsyncGenerator<Delta> {
  let buf = "";
  let inside = false;
  // Whether ANY think tag has been seen yet in this reply, how much ordinary
  // text has gone out, and whether that text holds an unclosed code fence.
  // All three exist only for the unmatched-close case below. The fence count
  // is carried across pieces with the run of backticks the sent text ended in,
  // so a fence that falls across two pieces is still counted.
  let sawTag = false;
  let textOut = 0;
  let fences = 0;
  let tickRun = 0;
  const sent = (s: string) => {
    textOut += s.length;
    const c = countFencesFrom(s, tickRun);
    fences += c.fences;
    tickRun = c.run;
  };

  for await (const d of src) {
    if (d.kind === "think") { sawTag = true; yield d; continue; }   // the engine already tagged it
    if (d.kind === "tool") { yield d; continue; }                   // not text: nothing to scan (v11.20)
    buf += d.d;
    for (;;) {
      if (inside) {
        const m = THINK_CLOSE.exec(buf);
        if (!m) break;
        const head = buf.slice(0, m.index);
        if (head) yield THINK(head);
        buf = buf.slice(m.index + m[0].length);
        inside = false;
        continue;
      }
      const open = THINK_OPEN.exec(buf);
      // A CLOSING tag with no opener means the chat template opened the block
      // in the PROMPT -- Qwen3 and friends end the prompt with an opening
      // think tag -- so the model streams its reasoning without one of its own
      // and only closes it. Untreated, that reasoning is shown as the answer,
      // the literal tag lands in the chat, and it is stored as the answer.
      const close = !sawTag ? THINK_CLOSE.exec(buf) : null;
      if (close && (!open || close.index < open.index)) {
        sawTag = true;      // the first tag has decided this, either way
        const head = buf.slice(0, close.index);
        // NEVER inside a code fence. A reply that quotes a closing tag in a
        // code block is answer text, and retagging it would move real work
        // into the reasoning card, where the loop cannot act on it.
        // head follows the sent text, so it is counted from the carried run (not committed: nothing is sent yet).
        if ((fences + countFencesFrom(head, tickRun).fences) % 2 === 0) {
          // Everything already sent as text was reasoning. Every consumer
          // resets its accumulator; the client moves this many characters out
          // of the visible answer and into the thinking card. The retag goes
          // FIRST: that text came before head, and the client appends what it
          // moves to the card, so head after it keeps the card in reading order.
          if (textOut) yield RETAG(textOut);
          if (head) yield THINK(head);
          buf = buf.slice(close.index + close[0].length);
          continue;
        }
      }
      if (!open) break;
      const head = buf.slice(0, open.index);
      if (head) { sent(head); yield TEXT(head); }
      buf = buf.slice(open.index + open[0].length);
      sawTag = true;
      inside = true;
    }
    // Hold back anything that could still turn out to be a partial tag.
    const lt = buf.lastIndexOf("<");
    const safe = (lt >= 0 && buf.length - lt <= MAX_TAG_TAIL) ? buf.slice(0, lt) : buf;
    if (safe) {
      if (inside) yield THINK(safe); else { sent(safe); yield TEXT(safe); }
      buf = buf.slice(safe.length);
    }
  }
  if (buf) { if (inside) yield THINK(buf); else { sent(buf); yield TEXT(buf); } }
}

/**
 * Where a parser reports why generation stopped.
 *
 * This is a per-request BOX, not a module-level string. With a shared string,
 * two tabs generating at once would trade finish reasons, and a request that
 * failed before streaming inherited the previous run's — so a clean answer got
 * a "your reply was cut off" warning and a truncated one got none.
 */
export interface FinishBox {
  reason: string;
  /** The reply allowance actually requested for the last request of this run,
   *  recorded so the truncation warning can quote a real number. */
  replyCap?: number;
  /** Thinking allowance sent with this request, so what came back can be
   *  checked against it. -1 means none was sent. */
  thinkBudget?: number;
  /** WHICH limit produced replyCap, so the advice can name the right control. */
  replyLimit?: ReplyLimit;
  replyRequested?: number;
  replyCtx?: number;
  /** Token counts as reported BY THE ENGINE for the request just finished.
   *  Absent when the provider reports none — in which case the UI must label
   *  what it shows as an estimate rather than pass a guess off as a fact. */
  usage?: Usage;
  /** Characters of reasoning in THIS request, reset with every request.
   *
   *  The truncation advice used to divide the RUN's total reasoning by three
   *  and compare it against ONE request's allowance. Across a multi-step
   *  loop run that produced arithmetic that cannot be true —
   *  "spent about 19239 of its 8192-token reply allowance thinking" — which
   *  correctly destroyed the operator's confidence in the whole message.
   *  Per request, both halves describe the same request. */
  thinkChars?: number;
  /** llama-server's own timings for the request just finished (SPEED). Absent when the engine sent none, which a cut
   *  or halted request never does; never estimated. v12.100: Unbiased Strata is asked for them on every chunk
   *  (`timings_per_token`), so while one of its replies streams this holds the figures so far; the last chunk's are the
   *  final ones. llama.cpp is not asked, and sends them on its last chunk only, as before. */
  timings?: EngineTimings;
  /** v12.100: called as each piece of a native tool call arrives, with the call's index, its name and its arguments SO
   *  FAR. DISPLAY ONLY: the call is still yielded, and acted on, only whole, when the stream ends, so nothing half
   *  written is ever run. Unset (every caller but a run), nothing is called. */
  onToolDraft?: (index: number, name: string, args: string) => void;
  /** Called whenever a streamed chunk carries engine timings (Pro-Strata `timings_per_token`), including timings-only
   *  heartbeat chunks emitted while the engine's tool-call parser is still buffering. DISPLAY ONLY. */
  onTimings?: () => void;
  /** v12.101: how much of THIS request has streamed, every piece counted (reasoning, answer, and native tool-call
   *  arguments, which are never yielded until the stream ends), and when the first and the latest piece arrived
   *  (Date.now()). The loop's step clock reads them to tell a reply that is still being written from one that
   *  stalled. Reset with every request; 0 until a piece arrives. */
  streamedChars?: number;
  toolArgChars?: number;
  firstPieceAt?: number;
  lastPieceAt?: number;
  /** v12.101: the native tool calls of THIS request as they arrive, by index, arguments SO FAR. Emptied when the stream
   *  ends and they are yielded whole; what is left after a request was cut is what it was carrying when it stopped
   *  (cutCallsToText reads it). Reset with every request. */
  callsSoFar?: Map<number, { name: string; args: string }>;
  /** Next version, vLLM: this request asked for a running token count on every chunk (continuous_usage_stats). Then a
   *  usage on a chunk that carries choices is that running count, kept in `liveOut` (with when it came, `liveOutAt`, and
   *  the first count of one token or more, `liveFirst`) and NEVER taken as `usage`: the request's usage is the final
   *  usage chunk's (choices: []), as without it, so budgets, the ceiling and a cut request are read as before. For the
   *  live speed only (vllmLiveSpeed). Reset with every request. */
  usageRunning?: boolean;
  /** Next version, vLLM: its own timing of THIS request, from the final usage chunk's `metrics` (readVllmMetrics), when
   *  vLLM was started with --enable-per-request-metrics. Reset with every request. */
  vllmMetrics?: VllmMetrics;
  liveOut?: number;
  liveOutAt?: number;
  liveFirst?: { n: number; at: number };
}

/** What the engine says a request cost. `think` is only ever set by providers
 *  that break reasoning out separately (Gemini); elsewhere it is folded into
 *  `out`, exactly as the engine bills it. */
/** `cached` (v11.21): prompt tokens the engine served from its KV cache
 *  rather than re-evaluating. Absent when the engine did not say; never
 *  guessed, because the whole point of the figure is to be measured. */
export interface Usage { in: number; out: number; think?: number; cached?: number }

export function readUsage(u: Record<string, any> | undefined | null): Usage | null {
  if (!u || typeof u !== "object") return null;
  // OpenAI-compatible (llama.cpp included).
  const i = Number(u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount ?? 0) || 0;
  const o = Number(u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount ?? 0) || 0;
  if (i <= 0 && o <= 0) return null;
  const t = Number(u.thoughts_token_count ?? u.thoughtsTokenCount ?? 0) || 0;
  const c = u.prompt_tokens_details && typeof u.prompt_tokens_details === "object" ? Number(u.prompt_tokens_details.cached_tokens) : NaN;
  return { in: i, out: o, ...(t > 0 ? { think: t } : {}), ...(Number.isFinite(c) && c >= 0 ? { cached: c } : {}) };
}

/** What llama-server measured for one request, from the `timings` block on its last streamed chunk. Each half is
 *  present only when the engine reported it and the numbers make sense; a half that is missing is not guessed.
 *  `gen.steps` is the engine's own divisor: llama-server times generation from the end of the prompt, and the first
 *  token comes from the prompt's last batch, so its `predicted_per_second` is (predicted_n - 1) / predicted_ms
 *  (server_slot_stats::n_gen_tps, b11945 and b11977). The task average uses the same rule. */
export interface EngineTimings {
  prompt?: { n: number; ms: number };
  gen?: { n: number; steps: number; ms: number };
}

export function readTimings(t: Record<string, any> | undefined | null): EngineTimings | null {
  if (!t || typeof t !== "object") return null;
  // A count is a whole number of 0 or more; a time is finite and not negative, and above 0 whenever work was timed.
  const half = (nRaw: unknown, msRaw: unknown, work: (n: number) => number) => {
    if (typeof nRaw !== "number" || typeof msRaw !== "number") return null;
    if (!Number.isSafeInteger(nRaw) || nRaw < 0 || !Number.isFinite(msRaw) || msRaw < 0) return null;
    if (work(nRaw) > 0 && msRaw <= 0) return null;
    return { n: nRaw, ms: msRaw };
  };
  const p = half(t.prompt_n, t.prompt_ms, (n) => n);
  const g = half(t.predicted_n, t.predicted_ms, (n) => Math.max(0, n - 1));
  if (!p && !g) return null;
  return { ...(p ? { prompt: p } : {}), ...(g ? { gen: { n: g.n, steps: Math.max(0, g.n - 1), ms: g.ms } } : {}) };
}

/** Whether an engine may be offered tool schemas. llama.cpp constrains tool calls with a grammar, vLLM uses its
 *  configured tool parser, and Pro-Strata latches Text Mode on parser drift and sends timings heartbeats while
 *  decoding so tokens are never silently lost. Pure. */
export function engineHoldsToolCalls(kind: TextEngineKind): boolean {
  return kind === "llama" || kind === "strata" || kind === "vllm";
}

/** v12.100: whether a request goes to Unbiased Strata, PROMPIT's own child on the engine port: the one engine asked for
 *  its timings on every chunk. Read off the RUNNING engine, never a folder's choice, so llama.cpp is never asked. */
export function strataTimingsAsked(): boolean {
  return !!llama.child && engineKindOf(llama.opts) === "strata";
}

/** v12.100: a reply's speed from the engine's own figures, in tokens a second, by llama-server's rule (generation is
 *  steps over time, SPEED's rule too). Generation only once `minSteps` steps are timed: the first few of a live reply
 *  are noise. Prompt reading only once the engine has COUNTED the prompt: Unbiased Strata counts it when the reply ends
 *  and reports 0 tokens with a real time until then, which would read as 0 tokens a second. Null when neither half. */
export const LIVE_SPEED_MIN_STEPS = 8;
export function engineSpeed(t: EngineTimings | undefined, minSteps = LIVE_SPEED_MIN_STEPS): { gen?: number; prompt?: number } | null {
  if (!t) return null;
  const out: { gen?: number; prompt?: number } = {};
  if (t.gen && t.gen.steps >= Math.max(1, minSteps) && t.gen.ms > 0) out.gen = t.gen.steps * 1000 / t.gen.ms;
  if (t.prompt && t.prompt.n > 0 && t.prompt.ms > 0) out.prompt = t.prompt.n * 1000 / t.prompt.ms;
  return out.gen === undefined && out.prompt === undefined ? null : out;
}

/** v12.100: the line PROMPIT writes in the shell pane after each Unbiased Strata reply, from Strata's own figures, as
 *  llama-server's own lines give llama.cpp's there. A cut reply says so and gives what was timed before the cut. "" when
 *  Strata timed nothing. */
export function strataSpeedLine(t: EngineTimings | undefined, cut: boolean): string {
  const s = engineSpeed(t, 1);
  if (!s || !t) return "";
  const secs = (ms: number) => (ms / 1000).toFixed(1) + " s";
  const parts: string[] = [];
  if (s.prompt !== undefined && t.prompt) parts.push(`prompt ${t.prompt.n.toLocaleString("en-US")} tokens in ${secs(t.prompt.ms)} (${s.prompt.toFixed(1)} tokens/s)`);
  if (s.gen !== undefined && t.gen) parts.push(`generation ${t.gen.n.toLocaleString("en-US")} tokens in ${secs(t.gen.ms)} (${s.gen.toFixed(1)} tokens/s)`);
  if (cut && s.prompt === undefined) parts.push("prompt not counted (Strata counts it when a reply ends)");
  return (cut ? "speed so far, the reply was cut: " : "speed: ") + parts.join(" · ");
}

/** v12.100: what a native tool call in progress acts on, for the live action line: the first of path, from, name,
 *  question or text whose string has fully arrived, as a key of the arguments object (a key inside the file's own
 *  content is escaped there, so it is not taken). Only the first TOOL_TARGET_SCAN characters are read: the key comes
 *  first in practice, and the content after it can be megabytes. "" until one has arrived. Model text: the page shows
 *  it with textContent only. */
export const TOOL_TARGET_SCAN = 2_000;
const TOOL_TARGET_KEYS = ["path", "from", "name", "question", "text"];
export function toolDraftTarget(args: string): string {
  const head = args.slice(0, TOOL_TARGET_SCAN);
  for (const k of TOOL_TARGET_KEYS) {
    const m = new RegExp(`(?:^|[{,])\\s*"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(head);
    if (!m) continue;
    let v = m[1];
    try { v = String(JSON.parse(`"${m[1]}"`)); } catch { /* shown as it came */ }
    return v.replace(/[\r\n\t]+/g, " ").slice(0, 200);
  }
  return "";
}

export async function* parseOpenAI(lines: AsyncIterable<string>, box: FinishBox = { reason: "" }): AsyncGenerator<Delta> {
  // Native tool calls arrive as fragments keyed by index (the name once,
  // the JSON arguments in pieces); each is yielded whole when the stream
  // ends, so a consumer never sees half an argument list.
  const calls = new Map<number, { name: string; args: string }>();
  // v12.101: the same map, so a request cut before the stream ended still says what calls it was carrying.
  box.callsSoFar = calls;
  // v12.101: every piece counts as progress (streamedChars, firstPieceAt, lastPieceAt), a call's arguments included.
  const piece = (n: number) => {
    if (n <= 0) return;
    const t = Date.now();
    box.streamedChars = (box.streamedChars ?? 0) + n;
    if (!box.firstPieceAt) box.firstPieceAt = t;
    box.lastPieceAt = t;
  };
  const flush = function* (): Generator<Delta> {
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) yield TOOL(c.name, c.args);
    calls.clear();
  };
  for await (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { yield* flush(); break; }
    let chunk: Record<string, any>;
    try { chunk = JSON.parse(data); } catch { continue; }
    // Next version: redacted like an HTTP refusal (prompit_stream.ts), so nothing secret it echoes (a vLLM cache salt) is shown.
    if (chunk?.error) throw new EngineError(redactSecrets(String(chunk.error.message ?? chunk.error)));
    // llama.cpp puts a usage block on the final chunk (it did so even before
    // stream_options existed). Real numbers beat the length/4 guess the UI
    // used to show, so take them whenever they appear.
    const u = readUsage(chunk.usage);
    // Next version, vLLM: a running count rides on every chunk with choices; only the final usage chunk is the usage.
    if (u && box.usageRunning && Array.isArray(chunk.choices) && chunk.choices.length) {
      const at = Date.now();
      box.liveOut = u.out; box.liveOutAt = at;
      if (!box.liveFirst && u.out >= 1) box.liveFirst = { n: u.out, at };
    } else if (u) box.usage = u;
    // llama.cpp reports its own timings on the final chunk; `cache_n` is the
    // number of prompt tokens it reused from the KV cache. Taken when
    // present, over the OpenAI-shaped figure, because it is the engine's own.
    const cacheN = Number(chunk.timings?.cache_n);
    if (box.usage && Number.isFinite(cacheN) && cacheN >= 0) box.usage.cached = cacheN;
    // The same block carries the engine's speed figures (SPEED): taken as reported, checked, never estimated.
    const timed = readTimings(chunk.timings);
    if (timed) {
      const prevGenN = box.timings?.gen?.n ?? 0;
      if (timed.gen && timed.gen.n > prevGenN) {
        const now = Date.now();
        if (!box.firstPieceAt) box.firstPieceAt = now;
        box.lastPieceAt = now;
      }
      box.timings = timed;
      if (box.onTimings) { try { box.onTimings(); } catch { /* a display hint never breaks a reply */ } }
    }
    // Next version, vLLM: its own timing rides on the final usage chunk (--enable-per-request-metrics).
    const vm = readVllmMetrics(chunk.metrics);
    if (vm) box.vllmMetrics = vm;
    const choices = chunk.choices ?? [];
    if (choices.length) {
      const c = choices[0];
      if (c.finish_reason) box.reason = String(c.finish_reason);
      // llama.cpp (and every OpenAI-compatible thinking model) streams the
      // chain of thought in its OWN field. Reading only `content` meant a
      // thinking model produced tokens for minutes with a blank screen.
      const think = c.delta?.reasoning_content ?? c.delta?.reasoning ?? "";
      if (think) { piece(String(think).length); yield THINK(String(think)); }
      const text = c.delta?.content ?? c.text ?? "";
      if (text) { piece(String(text).length); yield TEXT(String(text)); }
      for (const tc of Array.isArray(c.delta?.tool_calls) ? c.delta.tool_calls : []) {
        const idx = Number.isInteger(tc?.index) ? tc.index as number : calls.size;
        const cur = calls.get(idx) ?? { name: "", args: "" };
        if (typeof tc?.function?.name === "string" && tc.function.name) cur.name = tc.function.name;
        if (typeof tc?.function?.arguments === "string") {
          cur.args += tc.function.arguments;
          piece(tc.function.arguments.length);
          box.toolArgChars = (box.toolArgChars ?? 0) + tc.function.arguments.length;
        }
        calls.set(idx, cur);
        // v12.100: the call so far, for the page's live action line. A call streams its whole file as these pieces,
        // and nothing else of it reaches the screen until the reply ends: the panel looked hung while a file was written.
        if (box.onToolDraft) { try { box.onToolDraft(idx, cur.name, cur.args); } catch { /* a display hint never breaks a reply */ } }
      }
      continue;
    }
    if (typeof chunk.content === "string" && chunk.content) { piece(chunk.content.length); yield TEXT(chunk.content); }
  }
  yield* flush();                       // a stream that ended without [DONE]
}

/* One shape now: the OpenAI streaming format, which is what llama.cpp and
   every other local engine speak. The Anthropic and Gemini parsers went with
   their providers. */
export const PARSERS = { openai: parseOpenAI };

/**
 * The effort level, from either the current field or a state file written
 * before v10.16.
 *
 * The migration preserves OBSERVED behaviour rather than the label. The old
 * `reasoning_budget` was a sampler cutoff that never touched the chat
 * template, and Qwen's template defaults to its maximum when nothing is passed
 * — so an operator sitting on the old default of -1 was, in fact, running at
 * full effort every request. Mapping -1 to "high" says out loud what was
 * already happening; mapping it to something gentler would quietly change the
 * model's behaviour under an operator who had changed nothing.
 *
 *   0   "off"          -> "none"     (and this one now actually works)
 *   -1  "unrestricted" -> "xhigh"    (the top step; "high" until v12.58, when HIGH became a step below it)
 *   N>0 "a budget"     -> "medium"   (they wanted less thinking, not none)
 */
export function readEffort(r: Record<string, unknown>, dflt: ReasoningEffort): ReasoningEffort {
  if (isReasoningEffort(r.reasoning_effort)) return r.reasoning_effort;
  // Anything present but unrecognised is refused rather than coerced: a
  // hand-edited "max" or "minimal" would raise inside Qwen's template on every request.
  if (r.reasoning_effort !== undefined && !("reasoning_budget" in r)) return dflt;
  if ("reasoning_budget" in r) {
    const n = Number(r.reasoning_budget);
    if (Number.isFinite(n)) {
      if (n === 0) return "none";
      if (n < 0) return "xhigh";
      return "medium";
    }
  }
  return dflt;
}

/** CRITICAL PASSES as stored: a whole number from 0 to LOOP_MAX_REVIEW_ROUNDS, or null for anything else. */
function wholePasses(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= LOOP_MAX_REVIEW_ROUNDS ? v : null;
}

/** Next version, PEP COMPACT AT as stored: 50, 60, 70, 80 or 90 (a share of the context), else 0 (Auto). The same list
 *  as prompit_pep.ts's PEP_COMPACT_SHARES; a test holds the two equal. */
function compactShare(v: unknown): number {
  return typeof v === "number" && [50, 60, 70, 80, 90].includes(v) ? v : 0;
}

/**
 * One clamp, used by the endpoint AND by the restore-from-disk path.
 *
 * Two copies of these bounds would eventually disagree, and the disk copy is
 * the dangerous one: a hand-edited state file could otherwise put a value into
 * SAMPLING that the endpoint would have refused.
 */
export function sanitizeSampling(raw: unknown, base: SamplingPrefs): SamplingPrefs {
  const r = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  const num = (v: unknown, lo: number, hi: number, dflt: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : dflt;
  };
  return {
    temperature: num(r.temperature, 0, 2, base.temperature),
    top_p: num(r.top_p, 0, 1, base.top_p),
    top_k: num(r.top_k, 0, 200, base.top_k),
    // Both default to 0 (off) when the saved state predates them, so an old
    // state file cannot switch a sampler on. The ceilings are llama.cpp's own
    // useful ranges: presence above 2 wrecks language, DRY above 5 is noise.
    presence_penalty: num(r.presence_penalty, 0, 2, base.presence_penalty ?? 0),
    dry_multiplier: num(r.dry_multiplier, 0, 5, base.dry_multiplier ?? 0),
    // 0 = AUTO. Clamped hard: below 10% there is no room for a file, above 90%
    // there is no room to think, and either extreme defeats the control.
    write_reserve: (() => {
      const n = Number(r.write_reserve);
      if (!Number.isFinite(n) || n === 0) return 0;
      return Math.min(90, Math.max(10, Math.round(n)));
    })(),
    // Neither of these two is ever put in a request body; samplingPayload
    // does not name them. They shape what PROMPIT does, not what the engine
    // is told, and they ride SamplingPrefs because that is the object a
    // Prop profile already threads per run (v11.19).
    auto_view_render: typeof r.auto_view_render === "boolean" ? r.auto_view_render : (base.auto_view_render ?? false),
    // Step 5: ON unless switched off; a state saved before it existed, or a value that is not a boolean, reads as the base.
    sampling_auto: typeof r.sampling_auto === "boolean" ? r.sampling_auto : (base.sampling_auto ?? true),
    // 0 = the full cap. Only the ceiling is clamped here; the FLOOR belongs to
    // thinkCapFor, which owns LOOP_THINK_REDUCED_FLOOR — two copies of that
    // number in two files is exactly the drift §4.2 #17 is about.
    plan_think_cap: (() => {
      const n = Number(r.plan_think_cap);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.min(MAX_LOCAL_REPLY_TOKENS, Math.round(n));
    })(),
    // Next version, CRITICAL PASSES: like auto_view_render and plan_think_cap, never put in a request body. Only a whole 0 to
    // LOOP_MAX_REVIEW_ROUNDS is taken; anything else (absent, out of range, a fraction, a string, null, a boolean) reads
    // as the base's value, and CRITICAL_PASSES_DEFAULT (0) when the base has none, so no value can raise the count.
    critical_passes: wholePasses(r.critical_passes) ?? wholePasses(base.critical_passes) ?? CRITICAL_PASSES_DEFAULT,
    // Next version, PEP COMPACT AT: never put in a request body either; Pep reads it (prompit_run.ts). Only 0, 50, 60, 70, 80
    // and 90 are taken; anything else reads as 0, Auto.
    pep_compact_at: compactShare(r.pep_compact_at),
    reasoning_effort: readEffort(r, base.reasoning_effort),
    // Clamped to the same ceiling the UI offers, then snapped to a whole 1024
    // block — the allocation the engine makes anyway.
    max_tokens: roundTo1024(num(r.max_tokens, 1024, MAX_LOCAL_REPLY_TOKENS, base.max_tokens)),
  };
}

/** Bring back what the operator last chose. Without this every restart of PROMPIT
 *  put temperature, THINKING and MAX REPLY back to the shipped defaults, and
 *  the operator had to re-dial them from memory. */
export function restoreSampling(): void {
  const saved = state().sampling;
  if (!saved) return;
  Object.assign(SAMPLING, sanitizeSampling(saved, SAMPLING));
}

/** The word SENT for a stored effort level (v12.55; five steps since v12.58). XHIGH is the model's
 *  top level, sent under the name its template gives it (`templateTopEffort`): xhigh where the
 *  template names xhigh, high everywhere else, so no template meets a word it does not know. HIGH
 *  is "high" where the template has one; on a template with nothing between medium and xhigh it is
 *  xhigh too, with its thinking held lower (`effortCappedBudget`). OFF, LOW and MEDIUM go out as
 *  stored. Next version: where llama.cpp lists the model's own levels (`levels`, templateEffortLevels), the word is
 *  always one of them, or "none" (`effortForLevels`); with no list, all of the above, unchanged. Pure. */
export function effortWord(level: ReasoningEffort, top: EffortTop, levels: readonly EngineEffortLevel[] | null = null): ReasoningEffort | EngineEffortLevel {
  return effortSend(level, top, levels).word;
}

/** How a stored step goes out (next version): the word, whether its thinking is held to HIGH's share, and whether it is
 *  the model's top level with nothing held back. With no list, v12.58's rules exactly. Pure. */
export function effortSend(level: ReasoningEffort, top: EffortTop, levels: readonly EngineEffortLevel[] | null = null): { word: ReasoningEffort | EngineEffortLevel; capped: boolean; top: boolean } {
  if (levels && levels.length) return effortForLevels(level, levels);
  const word = level === "high" || level === "xhigh" ? top : level;
  const capped = level === "high" && top === "xhigh";
  return { word, capped, top: word === top && !capped };
}

/** The thinking budget a request carries under THINKING's step (v12.58). `base` is the budget the reply room and the
 *  mode give (`thinkCapFor`; -1 = none set). HIGH on a model whose top level is xhigh is xhigh held to HIGH_THINK_SHARE
 *  of that budget and never more than HIGH_THINK_TOKENS, which is also the limit when the room is not known; every
 *  other step keeps `base`. Applied before the budget note, so the model is told the number the engine enforces. Pure. */
export function effortCappedBudget(base: number, level: ReasoningEffort, top: EffortTop, levels: readonly EngineEffortLevel[] | null = null): number {
  if (!effortSend(level, top, levels).capped) return base;
  return base >= 0 ? Math.min(HIGH_THINK_TOKENS, Math.floor(base * HIGH_THINK_SHARE)) : HIGH_THINK_TOKENS;
}

/** The effort as the run's records carry it (v12.58): the word sent, and for HIGH on a model whose top level is xhigh,
 *  that it is HIGH (the same word as XHIGH, held lower), so the record tells the two apart. Pure. */
export function effortRecord(level: ReasoningEffort, top: EffortTop, levels: readonly EngineEffortLevel[] | null = null): string {
  const { word: sent, capped } = effortSend(level, top, levels);
  return capped ? `${sent} (HIGH: thinking held to ${Math.round(HIGH_THINK_SHARE * 100)}% of XHIGH's, at most ${HIGH_THINK_TOKENS})` : sent;
}

/** Step 5: the sampling a request uses with SAMPLING AUTO: the dials, with each value the model file recommends (`rec`) in
 *  place of its dial while AUTO is on. min_p only when the file carries it, as it has no dial. Pure. */
export function effectiveSampling(s: SamplingPrefs, rec: ModelSampling | null): SamplingPrefs & { min_p?: number } {
  if (s.sampling_auto === false || !rec) return s;
  return {
    ...s,
    ...(rec.temperature !== undefined ? { temperature: rec.temperature } : {}),
    ...(rec.top_p !== undefined ? { top_p: rec.top_p } : {}),
    ...(rec.top_k !== undefined ? { top_k: rec.top_k } : {}),
    ...(rec.min_p !== undefined ? { min_p: rec.min_p } : {}),
  };
}

export function samplingPayload(llamaOnly: boolean, s: SamplingPrefs = SAMPLING, top: EffortTop = "high", rec: ModelSampling | null = null, levels: readonly EngineEffortLevel[] | null = null): Record<string, unknown> {
  const e = effectiveSampling(s, rec);
  const out: Record<string, unknown> = { temperature: e.temperature, top_p: e.top_p };
  // Sent ONLY when switched on, so a request from an operator who never
  // touched the control is byte-identical to what PROMPIT sent before the
  // field existed. presence_penalty is a first-class OpenAI field, so it may
  // ride any provider.
  if ((s.presence_penalty ?? 0) > 0) out.presence_penalty = s.presence_penalty;
  // top_k and reasoning_budget_tokens are llama.cpp extensions. A strict
  // OpenAI-compatible server rejects unknown body fields outright, so an engine
  // other than llama.cpp (none today) would be sent only the fields above.
  if (!llamaOnly) return out;
  // A dial at 0 sends nothing, as before; a model file's own 0 is sent, since llama.cpp reads it as "top-k off".
  if (e.top_k > 0 || (rec?.top_k === 0 && s.sampling_auto !== false)) out.top_k = e.top_k;
  if (e.min_p !== undefined) out.min_p = e.min_p;
  // DRY (Don't Repeat Yourself) is llama.cpp's sampler against exactly the
  // attractor the step clock exists for: a line of reasoning repeated until
  // the wall clock ends it. Its sub-parameters (base, allowed length, last-n)
  // stay at the engine's defaults; one knob is enough to switch it on.
  if ((s.dry_multiplier ?? 0) > 0) out.dry_multiplier = s.dry_multiplier;
  // `reasoning_effort` IS sent, and this is the third name tried here. The
  // history is worth keeping because it is the reason for the rule:
  //
  //   1. `reasoning_budget_tokens` in the body — a name that appears nowhere in
  //      llama.cpp. Unknown body fields are ignored, so the control looked
  //      wired up and did nothing for months.
  //   2. `--reasoning-budget N` at launch — real, but a SAMPLER cutoff. It
  //      never reaches the chat template, and Qwen's template defaults to its
  //      highest effort when nothing is passed. So the prompt asked for maximum
  //      reasoning while the sampler was told to stop, and the operator saw a
  //      model that "ignored" the setting.
  //   3. This. `reasoning_effort` is a first-class OpenAI field that llama.cpp
  //      reads in `server-common.cpp`: launch kwargs form the base, the
  //      request's `chat_template_kwargs` override them, and this top-level
  //      field overrides those. "none" is special-cased BEFORE the template —
  //      it sets enable_thinking = false and erases the kwarg — which is why
  //      OFF works on a model whose template has no other off switch.
  //
  // The rule that came out of 1 and 2: confirm the field against llama.cpp's
  // own source, and prove it with a test that asserts on what the ENGINE
  // receives. Never on what the page displays.
  //
  //   4. (v12.55) The LEVEL names are the template's too. Qwen3.8's top level is
  //      `xhigh`; a template of that family without Qwen's own high-to-xhigh
  //      rewrite answers HTTP 500 to `high` on every request (measured on the
  //      engine). `top` is what the loaded template calls its highest level, and
  //      the stored top step goes out under that name (v12.58: XHIGH, and HIGH
  //      where the template has no high of its own; see `effortWord`).
  //   5. (next version) Where llama.cpp lists the model's own levels (`levels`), only those go out (`effortForLevels`).
  out.reasoning_effort = effortWord(s.reasoning_effort, top, levels);
  return out;
}

/** Room left for the reply, in tokens, given everything already in the prompt. */
/**
 * How many tokens the model may spend on one reply.
 *
 * This used to be a flat MAX_TOKENS regardless of the context, which made the
 * CTX slider look broken: raising the window to 32k changed nothing, because
 * the reply was still capped at 8192. On a THINKING model that cap is the
 * binding constraint — reasoning is spent from the same allowance, so a 6k
 * think left ~2k for the answer and long files were cut off mid-write.
 *
 * The operator sets the ceiling with the MAX REPLY slider. PROMPIT only ever
 * lowers it, never raises it, and never past what is actually left in the
 * window. Cloud providers keep the conservative constant: their APIs reject an
 * oversized max_tokens outright rather than clamping it.
 */
/**
 * WHAT limited the reply, not just by how much.
 *
 * The number alone was not enough. The operator set MAX REPLY to 37,888, the
 * request went out with 7,390 because the context was full, and the truncation
 * advice then told them to "raise MAX REPLY" — the one control that could not
 * possibly help. They raised it twice, on PROMPIT's own advice, and watched the
 * allowance go DOWN as the conversation grew.
 *
 *   "setting" — your MAX REPLY is the binding limit. Raising it works.
 *   "context" — the prompt has filled the window and this is the room left.
 *               Raising MAX REPLY changes nothing; CTX, + NEW or a shorter
 *               PROMPIT.md is the lever.
 *   "floor"   — even the minimum did not fit; the context is the problem and
 *               it is acute.
 */
export type ReplyLimit = "setting" | "context" | "floor";

export interface ReplyBudget {
  cap: number;
  limitedBy: ReplyLimit;
  nCtx: number;
  promptTokens: number;
  /** What the operator asked for, before the window had its say. */
  requested: number;
}

export function replyBudget(promptChars: number, isLocal = false): ReplyBudget {
  const requested = isLocal ? Math.max(MIN_REPLY_TOKENS, SAMPLING.max_tokens) : MAX_TOKENS;
  const nCtx = modelContextTokens();
  const promptTokens = Math.ceil(promptChars / CHARS_PER_TOKEN);
  // With no known context, trust the ceiling that applies to this provider —
  // the local one is the operator's own setting, not a guess.
  if (!nCtx) {
    return { cap: isLocal ? requested : Math.min(requested, MAX_TOKENS), limitedBy: "setting", nCtx: 0, promptTokens, requested };
  }
  const left = nCtx - promptTokens - CTX_SAFETY_TOKENS;
  if (left < MIN_REPLY_TOKENS) {
    return { cap: MIN_REPLY_TOKENS, limitedBy: "floor", nCtx, promptTokens, requested };
  }
  if (left < requested) {
    return { cap: left, limitedBy: "context", nCtx, promptTokens, requested };
  }
  return { cap: requested, limitedBy: "setting", nCtx, promptTokens, requested };
}

export function replyTokenBudget(promptChars: number, isLocal = false): number {
  return replyBudget(promptChars, isLocal).cap;
}
