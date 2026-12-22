// prompit_stream.ts
// The stream model (v11.63): makeStreamModel, the one function a run asks for a reply through, and the usage totals it feeds.
//
// Moved out of prompit_server.ts byte-for-byte (v11.63). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { type FinishBox, type Usage, type Delta, replyBudget, thinkingBudget, budgetNote, buildRequest, PARSERS, splitThinkTags, sseLines, effortCappedBudget, strataSpeedLine, type EngineTimings, vllmSpeedLine, vllmOwnSpeedLine, vllmRequestTimings, vllmUnsentNote, vllmBudgetRefusal, sseFirstData } from "./prompit_request.ts";
import { type ThinkMode } from "./prompit_looptypes.ts";
import { type SamplingPrefs, isEngineProvider, VLLM_PROVIDER } from "./prompit_state.ts";
import { SAMPLING, slots2Active, dropSlots2, noteReasoningObserved, noteEngineAnswered, llama, llamaPort, VLLM_BUDGET_REFUSED, dropVllmBudget, ENGINE_KIND_NAME, engineKindForProvider, engineUseBegin, engineUseEnd } from "./prompit_engine.ts";
import { type ChatMsg, CHARS_PER_TOKEN, usageFor, keptFiguresChars, keptUnappliedChars, keptLookedChars } from "./prompit_chats.ts";
import { thinkCapFor, samplingForMode } from "./prompit_loop.ts";
import { EngineError, CONNECT_TIMEOUT_LOCAL, CONNECT_TIMEOUT_REMOTE, READ_TIMEOUT } from "./prompit_config.ts";
import { broadcast } from "./prompit_wire.ts";
import { redactSecrets } from "./prompit_secrets.ts";

/** v12.69 (B32): what one attached image is counted as when the reply is sized, in tokens. The encoder turns an image
 *  into prompt tokens, and how many depends on the model and the picture; this is an allowance on the high side, so a
 *  reply is sized short rather than run off the end of the context. */
export const IMAGE_PROMPT_TOKENS = 1_536;

/** v12.100: Unbiased Strata's speed for one reply, in the shell pane beside its own lines ([strata]), from its own
 *  figures. llama.cpp is not touched: llama-server writes its own speed lines there. */
function strataSpeedNote(t: EngineTimings | undefined, cut: boolean, project = ""): void {
  const line = strataSpeedLine(t, cut);
  if (!line) return;
  try { broadcast({ event: "LLAMA_LOG", src: "strata", severity: "info", is_error: false, payload: line, ...(project ? { project } : {}) }); } catch { /* nobody listening */ }
}

/** Next version: vLLM's speed for one reply in the shell pane beside its own lines ([vllm]): vLLM's own figures when it
 *  sent them for a finished reply (vllmRequestTimings, the same source as SPEED), else PROMPIT's timing, each labelled. */
function vllmSpeedNote(box: FinishBox, cut: boolean, project = ""): void {
  const own = cut ? "" : vllmOwnSpeedLine(vllmRequestTimings(box, false).engine);
  const line = own || vllmSpeedLine(box.usage?.out, box.firstPieceAt, box.lastPieceAt, cut);
  if (!line) return;
  try { broadcast({ event: "LLAMA_LOG", src: "vllm", severity: "info", is_error: false, payload: line, ...(project ? { project } : {}) }); } catch { /* nobody listening */ }
}

/** Next version: said once a vLLM load when the thinking budget is refused and the request is sent again without it. */
export const VLLM_BUDGET_OFF_NOTE = "vLLM refused the thinking budget for this model (its reasoning parser gives vLLM no way to end the thinking), so PROMPIT sent the message again without it and sends none for the rest of this load. The budget is not enforced on this model.";

/** Next version: the engine generation a vLLM note about unsent settings was last said in, so it is said once a load. */
let vllmUnsentSaidGen = -1;

/** What one request may spend (next version): the reply cap, why it is that, the thinking cap and the note that tells the
 *  model, from the prompt as it stands. Moved out of makeStreamModel unchanged, so the loop can keep the same figures in
 *  the conversation (stepFigures) instead of a note sent and then dropped, which broke the engine's prompt cache. */
export function requestBudget(
  systemContent: string, messages: ChatMsg[], isLocal: boolean, loopMode: boolean, samp: SamplingPrefs, mode: ThinkMode,
  /** Next version, PEP COMPACT AT: a lower cap for this one reply, in tokens (the summary's, pepSummaryCap); 0, and every
   *  caller that passes none, is the cap as before. Never raises the cap, and a reply that has no room ("floor") keeps
   *  its verdict. */
  capAt = 0,
): { promptChars: number; budget: ReturnType<typeof replyBudget>; thinkBudget: number; think: { budget: number; note: string } | null } {
  // Ask for a reply that actually FITS. Requesting a flat 8192 tokens on a
  // 16k context with a large system prompt made llama.cpp clip the answer
  // mid-sentence and return finish_reason "length" — which reached the
  // operator as a half-written file and a run that had apparently done
  // nothing. Sizing the request to the space left is the fix.
  // Images too (v12.69, B32): they were not counted, so a message with pictures was sized as if they took no room,
  // and on a full context the reply had less than it was promised.
  const images = messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
  // Next version: kept reasoning (KEEP THINKING) is sent, so it is counted. So are a Pep turn's kept budget figures, with
  // the four characters that go around them (withKeptFigures); a request with none is counted as before.
  const promptChars = systemContent.length + messages.reduce((n, m) => n + m.content.length + (m.reasoning?.length ?? 0) + keptFiguresChars(m) + keptUnappliedChars(m) + keptLookedChars(m), 0) + images * IMAGE_PROMPT_TOKENS * CHARS_PER_TOKEN;
  const sized = replyBudget(promptChars, isLocal);
  const budget = capAt > 0 && sized.limitedBy !== "floor" && sized.cap > capAt ? { ...sized, cap: capAt } : sized;
  const replyCap = budget.cap;
  // Thinking is capped so that an answer always fits, and the model is TOLD
  // what it has. Local only: a cloud provider has its own reasoning controls
  // and would reject an unknown field outright.
  const thinkBase = isLocal ? thinkingBudget(replyCap, loopMode, samp.write_reserve ?? 0) : -1;
  // PER-PHASE THINKING (v11.25). A work step keeps a third of the cap; a
  // step after a cut gets none. The operator's setting is READ here and
  // never written, and `full` (every chat request) is exactly
  // the arithmetic above. OFF on a cloud provider is a no-op: those carry
  // no reasoning_effort field, and their own controls are their own.
  // HIGH on a model with nothing between medium and xhigh (v12.58): xhigh, held lower. Before the note, so the
  // model is told the number the engine enforces.
  const modeBudget = thinkCapFor(mode, thinkBase, samp.plan_think_cap ?? 0);
  const thinkBudget = isLocal && mode !== "off" ? effortCappedBudget(modeBudget, samp.reasoning_effort, llama.effortTop, llama.effortLevels) : modeBudget;
  const think = isLocal && mode !== "off"
    ? { budget: thinkBudget, note: budgetNote(replyCap, thinkBudget, loopMode) }
    : null;
  return { promptChars, budget, thinkBudget, think };
}

export function makeStreamModel(
  provider: string,
  modelId: string,
  systemContent: string,
  runSignal: AbortSignal,
  isLocal: boolean,
  /** THIS run's finish-reason box; each request resets it and the parser fills it. */
  box: FinishBox = { reason: "" },
  /** Called once per request with what the engine says it charged. A request that ended abnormally (cut, aborted,
   *  timed out) is reported too, as an estimate with `cut` set (v12.69, B19). */
  onUsage?: (u: Usage, measured: boolean, cut?: boolean) => void,
  /** Pump mode holds back a bigger share of the allowance for the answer: a
   *  chat turn that thinks hard and answers briefly is fine, a loop step that
   *  thinks hard and writes no file is a wasted cycle. */
  loopMode = false,
  /** Called once per request with the allowance just computed, BEFORE the
   *  request goes out. The UI needs the thinking cap WHILE the reply is still
   *  arriving, to show how close the model is to running out of room; onUsage
   *  lands far too late, because it fires after the reply is finished. The
   *  alternative was to re-derive thinkingBudget() in the browser, which would
   *  put one formula in two places and let them drift. */
  onBudget?: (reply: number, think: number, mode?: ThinkMode) => void,
  /** Sampling for this run (v11.19): the operator's global settings, or a
   *  Prop profile's. Read here, never from the global, so a concurrent
   *  operator run cannot inherit a Prop's values. */
  samp: SamplingPrefs = SAMPLING,
  /** Native tool schemas for this run (v11.20), loop mode on a template that
   *  declares tools; undefined = fences only. */
  tools?: unknown[],
  /** Next version: the folder this run is for ("" for none), so a vLLM request carries that folder's cache salt. */
  project = "",
) {
  return async function* (messages: ChatMsg[], stepSignal?: AbortSignal, mode: ThinkMode = "full", opts?: { figuresKept?: boolean; replyCapAt?: number }): AsyncGenerator<Delta> {
    box.reason = "";
    box.usage = undefined;
    box.timings = undefined;
    box.thinkChars = 0;
    // v12.101: this request's own progress and calls in flight, read by the step clock and after a cut.
    box.streamedChars = 0;
    box.toolArgChars = 0;
    box.firstPieceAt = 0;
    box.lastPieceAt = 0;
    box.callsSoFar = undefined;
    // Next version: vLLM's running count, for the live speed only (FinishBox.usageRunning).
    box.usageRunning = false;
    box.liveOut = undefined; box.liveOutAt = undefined; box.liveFirst = undefined;
    box.vllmMetrics = undefined;
    const { promptChars, budget, thinkBudget, think: sized } = requestBudget(systemContent, messages, isLocal, loopMode, samp, mode, opts?.replyCapAt ?? 0);
    const replyCap = budget.cap;
    box.replyCap = replyCap;
    box.replyLimit = budget.limitedBy;
    box.replyRequested = budget.requested;
    box.replyCtx = budget.nCtx;
    // Next version: a step whose figures the loop already keeps in the conversation (stepFigures) is not sent the note
    // as well. The cap still goes to the engine.
    const think = sized && opts?.figuresKept ? { ...sized, note: "" } : sized;
    const reqSamp = samplingForMode(mode, samp);
    box.thinkBudget = -1;
    try { onBudget?.(replyCap, thinkBudget, mode); } catch { /* a UI hint must never break a request */ }
    const built = buildRequest(provider, modelId, messages, systemContent, replyCap, think, reqSamp, tools, project);
    if (built.error) throw new EngineError(built.error);
    // Next version: the cap this request really CARRIES, read off its own body, so what came back is checked only
    // against a cap that went out (FinishBox.thinkBudget: -1 means none was sent). It was the figure PROMPIT worked
    // out, sent or not, so a vLLM without a reasoning parser (vllmBudgetSent) was reported as ignoring a cap it
    // was never given.
    {
      const pl = built.payload as Record<string, unknown>;
      const carried = pl.reasoning_budget_tokens ?? pl.thinking_token_budget;
      box.thinkBudget = typeof carried === "number" && carried >= 0 ? carried : -1;
    }
    const parser = PARSERS[built.provider as keyof typeof PARSERS];
    // v12.100: whether THIS request asked Unbiased Strata for its timings (buildRequest decides, off the running engine).
    const strataAsked = (built.payload as Record<string, unknown>).timings_per_token === true;
    // Next version: a request to vLLM, timed by PROMPIT; a setting vLLM has no counterpart for is said once a load.
    const vllmAsked = provider === VLLM_PROVIDER;
    // Next version: its request asked for the running count (vllmPayload), so the parser keeps it apart from the usage.
    box.usageRunning = vllmAsked && ((built.payload as Record<string, unknown>).stream_options as Record<string, unknown> | undefined)?.continuous_usage_stats === true;
    if (vllmAsked && vllmUnsentSaidGen !== llama.gen) {
      const note = vllmUnsentNote(reqSamp);
      if (note) { vllmUnsentSaidGen = llama.gen; broadcast({ event: "NOTICE", payload: note }); }
    }

    // Per-REQUEST controller. v3 shared the run's controller, so one slow
    // response aborted the whole run and poisoned every later iteration.
    const reqCtl = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onRunAbort = () => reqCtl.abort();
    // A per-STEP signal (v11.22): the loop's wall clock cuts one request
    // without ending the run. Same abort, different owner.
    if (stepSignal) { if (stepSignal.aborted) reqCtl.abort(); else stepSignal.addEventListener("abort", onRunAbort, { once: true }); }
    if (runSignal.aborted) reqCtl.abort();
    else runSignal.addEventListener("abort", onRunAbort, { once: true });

    const arm = (ms: number) => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; reqCtl.abort(); }, ms);
    };
    const disarm = () => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      runSignal.removeEventListener("abort", onRunAbort);
    };

    // Hoisted (v12.69, B19) so the finally below can count a request that never reached its own report.
    let outChars = 0, sent = false, reported = false;
    // Next version: in use until the finally below, however this request ends (the Prop idle stop reads it).
    let inUse = isLocal;
    if (inUse) engineUseBegin();
    try {
      arm(isLocal ? CONNECT_TIMEOUT_LOCAL : CONNECT_TIMEOUT_REMOTE);
      let resp = await fetch(built.url, { method: "POST", headers: built.headers, body: JSON.stringify(built.payload), signal: reqCtl.signal });
      // Next version, vLLM: a reasoning parser without the strings that end the thinking makes vLLM refuse every request
      // that carries a budget (vllm/v1/engine/input_processor.py:203). Its own refusal, and only it, stops the budget for
      // this load, says so once, and sends the same request again without it, once (Planning, 13 November 2026). vLLM
      // 0.33.0 says it inside the stream (vllmBudgetRefusal, read below); a 400 is read here in case a build checks first.
      let budgetOut = vllmAsked && (built.payload as Record<string, unknown>).thinking_token_budget !== undefined;
      const againWithoutBudget = async () => {
        budgetOut = false;
        box.thinkBudget = -1;   // the request that runs carries none
        dropVllmBudget();
        broadcast({ event: "NOTICE", payload: VLLM_BUDGET_OFF_NOTE });
        const retry = { ...(built.payload as Record<string, unknown>) };
        delete retry.thinking_token_budget;
        arm(CONNECT_TIMEOUT_LOCAL);
        return await fetch(built.url, { method: "POST", headers: built.headers, body: JSON.stringify(retry), signal: reqCtl.signal });
      };
      if (resp.status === 400 && budgetOut) {
        const refused = await resp.text().catch(() => "");
        if (!VLLM_BUDGET_REFUSED.test(refused)) throw new EngineError(`HTTP 400: ${redactSecrets(refused).slice(0, 600)}`);
        resp = await againWithoutBudget();
      }
      // `id_slot` is how a SUBAGENTS digest is kept off the conversation's own
      // slot. Current llama.cpp accepts it in the OpenAI body, but PROMPIT
      // cannot know every build the operator might run, and a build that
      // refuses unknown fields would otherwise 400 EVERY message the moment
      // SUBAGENTS was switched on. One retry without it, once, and the engine
      // is marked as not taking slot ids for the rest of its life — the digest
      // path still works, it simply shares the slot.
      if (resp.status === 400 && isLocal && slots2Active()) {
        // v12.75 (review g2 E8): three things were wrong here. (1) ANY 400 dropped slot 2 for the engine's life, though a
        // full context or a bad field is a 400 too; slot ids are dropped only once the request WITHOUT one has been
        // answered, which is the proof that they were what it refused. (2) The refused answer's body was never read or
        // cancelled, and held its connection open. (3) The connect timer was armed once for both requests, so the retry got
        // whatever the first had left; it has a window of its own.
        const retry = { ...(built.payload as Record<string, unknown>) };
        delete retry.id_slot;
        await resp.body?.cancel().catch(() => {});
        arm(isLocal ? CONNECT_TIMEOUT_LOCAL : CONNECT_TIMEOUT_REMOTE);
        resp = await fetch(built.url, { method: "POST", headers: built.headers, body: JSON.stringify(retry), signal: reqCtl.signal });
        if (resp.ok) {
          dropSlots2();
          broadcast({
            event: "NOTICE",
            payload: "This llama.cpp build refuses per-request slot ids, so PROMPIT has stopped sending them. Digests still work; they share the conversation's slot, which costs some prompt-cache re-processing when a digest runs.",
          });
        }
      }
      // Next version: redacted whole, then cut, so a secret across the cut leaves no part of itself (vLLM leftovers).
      const httpRefusal = async (r: Response) => new EngineError(`HTTP ${r.status}: ${redactSecrets(await r.text()).slice(0, 600)}`);
      if (!resp.ok) throw await httpRefusal(resp);
      arm(READ_TIMEOUT);
      sent = true;
      let lines = sseLines(resp, () => arm(READ_TIMEOUT));
      // vLLM's refusal of the budget, as 0.33.0 sends it: the stream's first data line, before any of the reply.
      if (budgetOut) {
        const head = await sseFirstData(lines);
        if (vllmBudgetRefusal(head.first)) {
          await lines.return(undefined);
          resp = await againWithoutBudget();
          if (!resp.ok) throw await httpRefusal(resp);
          arm(READ_TIMEOUT);
          lines = sseLines(resp, () => arm(READ_TIMEOUT));
        } else lines = head.lines;
      }
      for await (const delta of splitThinkTags(parser(lines, box))) {
        // outChars counts reasoning TOO. Every provider except Gemini bills
        // reasoning as output tokens, so excluding it here would make the
        // fallback estimate under-report exactly the runs that overran.
        // v12.101: a native call's arguments are counted apart (box.toolArgChars, by the parser as they arrive) and added
        // where the estimate is made: they are never yielded until the stream ends, so a call cut off was charged nothing.
        outChars += delta.d.length;
        if (delta.kind === "think") {
          box.thinkChars = (box.thinkChars ?? 0) + delta.d.length;
          // The model just demonstrated that it thinks. Tell the UI, so the
          // thinking control stops being greyed out on the strength of a
          // template that said otherwise.
          if (isLocal) noteReasoningObserved();
        }
        yield delta;
      }
      // It answered, so a request-time fatal reason seen earlier was not one (v12.24). A finish
      // reason is the engine's own "done"; a stream that merely stopped is not an answer.
      if (isLocal && box.reason) noteEngineAnswered();
      // Prefer what the engine says it charged. Fall back to the character
      // estimate ONLY when the provider reported nothing — and say which it is,
      // so a guess is never shown as though it were a measurement.
      reported = true;
      if (box.usage) onUsage?.(box.usage, true);
      else onUsage?.({ in: Math.ceil(promptChars / CHARS_PER_TOKEN), out: Math.ceil((outChars + (box.toolArgChars ?? 0)) / CHARS_PER_TOKEN) }, false);
      if (strataAsked) strataSpeedNote(box.timings, false, project);
      if (vllmAsked) vllmSpeedNote(box, false, project);
    } catch (err) {
      // This branch was unreachable in v3: the abort guard matched first and
      // the user just saw DONE with no explanation.
      if (timedOut) throw new EngineError("The inference engine timed out (no data within the read window).");
      if (runSignal.aborted) throw err; // genuine user abort — propagate untouched
      if (err instanceof EngineError) throw err;
      if (err instanceof TypeError) {
        throw new EngineError(isEngineProvider(provider)
          ? `Could not connect to the inference engine. Confirm ${ENGINE_KIND_NAME[engineKindForProvider(provider)]} is running on port ${llamaPort()}.`
          : `Could not connect to the inference engine: ${redactSecrets(String((err as Error).message ?? err))}`);
      }
      throw err;
    } finally {
      if (inUse) { inUse = false; engineUseEnd(); }
      disarm();
      // A CUT OR ABORTED REQUEST COST TOKENS TOO (v12.69, B19). The report above runs only when the stream ends on its
      // own, so a step the clock cut, a run that was stopped and a read timeout charged nothing: a Prop's daily
      // ceiling and the run's token budget left out exactly the steps that ran away. Counted as the same character
      // estimate as above and marked as one, once the engine had accepted the request.
      if (sent && !reported) {
        reported = true;
        try { onUsage?.({ in: Math.ceil(promptChars / CHARS_PER_TOKEN), out: Math.ceil((outChars + (box.toolArgChars ?? 0)) / CHARS_PER_TOKEN) }, false, true); }
        catch { /* the figure must never hide why the request ended */ }
        if (strataAsked) strataSpeedNote(box.timings, true, project);
        if (vllmAsked) vllmSpeedNote(box, true, project);
      }
    }
  };
}

export function addUsage(project: string, d: { in: number; out: number; think: number }): { in: number; out: number; think: number } {
  const u = usageFor(project);
  u.in += d.in; u.out += d.out; u.think += d.think;
  return u;
}
