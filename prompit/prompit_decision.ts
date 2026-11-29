// prompit_decision.ts
// Decision models (v12.76): DCN in the engine settings. Which files are decision models (by their own header), the DCN
// setup and its sanitiser, the decision engine (a secondary llama-server, CPU by default, unloaded when idle), asking it
// questions through llama.cpp's /v1/systemone and checking every answer, and the routing question Pump and Prop ask
// before a prompt goes to the text model.
//
// Written for v12.76, not moved. Nothing here may import from prompit_server.ts: the layering only points DOWN, so
// module init can never meet a binding in its temporal dead zone.

/* ---- what a decision model is, and the walls around it ----
 *
 * A decision model answers questions about an input in one forward pass, with probabilities, and writes no text
 * (llama.cpp's "decision models", POST /v1/systemone: noul, choice and score questions). d1-Omni-2B is one; Kev-4B, lev,
 * Laya, OpenJev and the others llama.cpp serves the same way are too, and every one carries `<arch>.decision.type` in its
 * header, which is how PROMPIT knows them (isDecisionModel). The name of the file never decides it.
 *
 * Its server is a secondary engine (prompit_secondary.ts): keyed, 127.0.0.1 only, its own port, so loading it never
 * unloads the text model. The prompt it is asked about is the operator's or a task's own words. What comes back is
 * numbers, and every one is checked (checkAnswers): a missing key, an extra key, a value that is not a finite
 * probability, or a body that is too big is a failure, never a guess, and a failed question routes nothing. */

import { isFile, isDir, statSafe } from "./prompit_core.ts";
import { state, mutateState } from "./prompit_state.ts";
import { safeTarget, safeSegment, isInsideRoot, WIN_RESERVED_RE } from "./prompit_paths.ts";
import { modelsDir, llama, llamaBinary, llamaSearchNote, probeLlamaFlags, vramKind, queryFreeVramMib, invalidateVramCache } from "./prompit_engine.ts";
import { ggufInfoCached, isDecisionModel } from "./prompit_gguf.ts";
import { broadcast } from "./prompit_wire.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { startSecondaryEngine, type Secondary } from "./prompit_secondary.ts";
import { DECISION_PORT } from "./prompit_config.ts";

/* ---- the setup ---- */

/** The decision engine's port on 127.0.0.1, kept in prompit_config.ts beside the audio model's so ENGINE PORT can refuse
 *  it (llamaPortRefusal). Listed in the launch line's --allow-net (prompit.bat, prompit.sh, DESKTOP_CONTRACT.md). */
export { DECISION_PORT };
/** GPU layers. 0, the default, keeps the whole model on the CPU (the operator, 29 October 2026), so it never takes card
 *  memory from the text or image model. */
export const DECISION_NGL = { min: 0, max: 999, dflt: 0 };
/** Minutes without a question before it is unloaded; 0 never. */
export const DECISION_IDLE = { min: 0, max: 120, dflt: 10 };
/** How sure the model must be that a prompt only asks for a picture before Pump or Prop sends it straight to the image
 *  model (next version: or only asks a question, before it runs without the review passes). The operator's setting (29
 *  October 2026); below it, the prompt goes to the text model as it always did. */
export const DECISION_THRESHOLD = { min: 0.5, max: 0.99, dflt: 0.85 };
/** The context the server is started with, and the batch of a model that is read in one batch (decisionExtraArgs):
 *  the same size, as LiquidAI/d1-Omni-2B-GGUF's `-b 8192 -ub 8192`. */
export const DECISION_CTX = 8192;
/** One question's wall clock, the load not included. One forward pass; the first one on a CPU is the slowest. */
export const DECISION_ASK_MS = 30_000;
/** v12.81: after a load that failed, how long a question waits before loading the same model again. Each try can take
 *  the whole load wall clock (SECONDARY_LOAD_MS), so without it every Pump prompt and Prop task paid for it again.
 *  START under DCN, or a different model or GPU layer count, tries at once. */
export const DECISION_RETRY_MS = 10 * 60_000;
/** The most of an answer read. A real one is a few hundred bytes. */
export const DECISION_BODY_MAX = 64 * 1024;
/** A prompt longer than this is not asked about: the image model takes no more (IMAGE_PROMPT_MAX), so it goes to the
 *  text model whatever the answer would have been. */
export const DECISION_PROMPT_MAX = 2000;

export interface DecisionSetup {
  /** The model file, in the models folder; "" none chosen. */
  model: string;
  ngl: number;
  idleMin: number;
  /** Pump asks before a prompt goes to the text model. Off until the operator ticks it. (Before 3 November 2026 this
   *  tick was Pump's and Prop's both.) */
  route: boolean;
  /** Prop asks before a task goes to the text model. ON by default (the operator, 3 November 2026: "Prop on, Pump
   *  unchanged"), so a Prop routes once a decision model is chosen; only an explicit untick turns it off. */
  routeProp: boolean;
  threshold: number;
}

const clampInt = (v: unknown, r: { min: number; max: number; dflt: number }): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return r.dflt;
  return Math.min(r.max, Math.max(r.min, Math.round(n)));
};

/** A decision model's file name as stored: ONE plain segment in the models folder, ending .gguf, or "". Judged by the
 *  Windows rules on every system (a drive, a stream, a reserved device name, a trailing dot or space), since a state file
 *  moves between them; refused rather than repaired. */
export function decisionModelName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const name = raw.trim();
  if (!name || name.length > 160 || /[\\/]/.test(name) || !/\.gguf$/i.test(name)) return "";
  // deno-lint-ignore no-control-regex
  if (!safeSegment(name) || /[\x00-\x1f\x7f:*?"<>|%]/.test(name) || /[. ]$/.test(name) || WIN_RESERVED_RE.test(name)) return "";
  return name;
}

/** The DCN setup from untrusted input, every field held to its range. */
export function sanitizeDecisionSetup(raw: unknown): DecisionSetup {
  const o = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  const t = Number(o.threshold);
  return {
    model: decisionModelName(o.model),
    ngl: clampInt(o.ngl, DECISION_NGL),
    idleMin: clampInt(o.idleMin, DECISION_IDLE),
    route: o.route === true,
    routeProp: o.routeProp === undefined ? true : o.routeProp === true,
    threshold: Number.isFinite(t) ? Math.min(DECISION_THRESHOLD.max, Math.max(DECISION_THRESHOLD.min, Math.round(t * 100) / 100)) : DECISION_THRESHOLD.dflt,
  };
}

/** The setup as stored, sanitised at every read. */
export function decisionSetup(): DecisionSetup {
  return sanitizeDecisionSetup(state().decision_setup);
}

/** Inside a registered project, by its own path or the one it really resolves to: a model can write there. */
function insideAProject(p: string): boolean {
  let real = p;
  try { real = Deno.realPathSync(p); } catch { /* the lexical path is still checked */ }
  return Object.values(state().projects ?? {}).some((root) => isInsideRoot(root, p) || isInsideRoot(root, real));
}

/** Where a decision model file is, or why it cannot be used: in the models folder (safeTarget), a file, not inside a
 *  project, and a decision model by its own header. */
export function decisionModelPath(name: string): { abs: string } | { error: string } {
  const clean = decisionModelName(name);
  if (!clean) return { error: `"${String(name).slice(0, 80)}" is not a model file name` };
  const dir = modelsDir();
  const abs = isDir(dir) ? safeTarget(dir, clean) : null;
  if (!abs || !isFile(abs)) return { error: `${clean} is not in the models folder (${dir})` };
  if (insideAProject(abs)) return { error: `${clean} is inside a project folder, where a model can write; PROMPIT will not hand it to llama-server` };
  if (!isDecisionModel(ggufInfoCached(abs))) return { error: `${clean} is not a decision model: its header carries no decision type` };
  return { abs };
}

/** The decision models in the models folder, by their headers: what the DCN picker offers. A model's "can't route" note is
 *  judged against `routeOptions`, the options the routing question has with the media set up now (routeOptionCount). */
export function listDecisionModels(routeOptions = ROUTE_OPTIONS_MAX): { name: string; size: number; type: string; note: string }[] {
  const dir = modelsDir();
  if (!isDir(dir)) return [];
  const out: { name: string; size: number; type: string; note: string }[] = [];
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !decisionModelName(e.name)) continue;
      // Only the first shard of a split file carries the header.
      const part = e.name.toLowerCase().match(/-(\d{5})-of-(\d{5})\.gguf$/);
      if (part && part[1] !== "00001") continue;
      const abs = safeTarget(dir, e.name);
      if (!abs) continue;
      const info = ggufInfoCached(abs);
      if (!info || !isDecisionModel(info)) continue;
      out.push({ name: e.name, size: statSafe(abs)?.size ?? 0, type: info.decisionType ?? "", note: decisionRouteNote(info, routeOptions) ?? "" });
    }
  } catch { return []; }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Why DCN cannot answer now, or null when it can: a model chosen and found, and llama-server found. */
export function decisionSetupProblem(d: DecisionSetup = decisionSetup()): string | null {
  if (!d.model) return "choose the decision model";
  const p = decisionModelPath(d.model);
  if ("error" in p) return p.error;
  if (!llamaBinary()) return `llama-server was not found. ${llamaSearchNote()}`;
  return null;
}

/* ---- the engine ---- */

export type DecisionStage = "stopped" | "loading" | "ready" | "failed";

/** The one decision engine. `inFlight` counts questions being asked, so the idle unload never ends one. */
export const dcn: {
  engine: Secondary | null;
  starting: Promise<string | null> | null;
  stage: DecisionStage;
  error: string | null;
  model: string | null;
  ngl: number | null;
  lastUsed: number;
  inFlight: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Bumped by every stop, so a start that finishes after one is thrown away. */
  gen: number;
  abort: AbortController | null;
  /** v12.81: the last load that failed: when, for which model and GPU layers, and why. Cleared by a load that works. */
  failed: { at: number; key: string; why: string } | null;
  /** v12.94: the engine going away, while it still holds its port: a start waits for it. */
  stopping: Promise<void> | null;
} = { engine: null, starting: null, stage: "stopped", error: null, model: null, ngl: null, lastUsed: 0, inFlight: 0, idleTimer: null, gen: 0, abort: null, failed: null, stopping: null };

function setupKey(d: DecisionSetup): string {
  return JSON.stringify([d.model, d.ngl]);
}

/** v12.81, PURE: why a question does not load the model now, or null. Only the same model and GPU layers, within
 *  DECISION_RETRY_MS of their failed load. */
export function decisionRetryWait(failed: { at: number; key: string; why: string } | null, key: string, now: number): string | null {
  if (!failed || failed.key !== key) return null;
  const left = failed.at + DECISION_RETRY_MS - now;
  if (left <= 0) return null;
  return `it failed to load ${Math.max(0, Math.round((now - failed.at) / 60_000))} min ago (${failed.why}); PROMPIT tries again in ${Math.ceil(left / 60_000)} min, or now with START under DCN`;
}

/** What DCN shows. It only reads (GET /api/decision/status is in READ_ONLY_GETS): an engine that exited on its own is
 *  shown as failed with its last lines, and forgotten by the next start or question (noteExit), not here. */
export function decisionStatus(): Record<string, unknown> {
  const dead = !!dcn.engine && !dcn.engine.alive();
  return {
    stage: dead ? "failed" : dcn.stage, error: dead ? exitWords(dcn.engine!) : dcn.error, model: dcn.model, ngl: dcn.ngl, port: DECISION_PORT,
    last_used: dcn.lastUsed || null, idle_min: decisionSetup().idleMin,
  };
}

function broadcastDecision(): void {
  broadcast({ event: "DECISION_STATUS", payload: decisionStatus() });
}

/** The decision types llama-server reads in batches like any causal model, so its own batch sizes do (llama.cpp
 *  tools/server/README.md, /v1/systemone, and server-decision.cpp, read 3 November 2026). Every other type, and one this
 *  list does not know yet, is read in ONE batch: laya, clef, vllm-d3 and lfm2-d1-omni whole, vllm-decision2 the options
 *  and the end, lfm3-d1 and lfm3-d1-omni both ways. */
const DECISION_SPLIT_TYPES = new Set(["openjev", "lev", "kev", "nimble", "pplx-decider", "lfm2-d1", "granite-switch", "h2o-lightning", "openbmb-minicpm-ocr-jev"]);

/** The flags after the fixed ones (secondaryArgs sets the context, the threads and one slot), PURE. A model read in one
 *  batch gets both batch sizes at the context (d1-Omni-2B's model card: -b 8192 -ub 8192); one read in batches gets
 *  llama-server's own, so a 4B or 27B model does not hold a buffer that big for nothing. A header that says the model
 *  reads both ways (attention.causal false) is read in one batch, whatever its type; no header, one batch. */
export function decisionExtraArgs(info: { decisionType: string | null; causalAttn?: boolean | null } | null = null): string[] {
  const type = (info?.decisionType ?? "").toLowerCase();
  if (DECISION_SPLIT_TYPES.has(type) && info?.causalAttn !== false) return [];
  const n = String(DECISION_CTX);
  return ["--batch-size", n, "--ubatch-size", n];
}

/** v12.94: GPU LAYERS 0 means the CPU, so no device either, as AUD and EMB do on the CPU; only when this build lists the
 *  flag. Without it a Vulkan build still put the model in device memory with no layer on the card: on the operator's
 *  Steam Deck d1-Omni-2B held 3,243 MiB of shared memory (GTT) at -ngl 0 with 124 MiB resident, and the picture it had
 *  just routed was then refused for lack of that memory. PURE but for the build's flag list. */
export function decisionDeviceArgs(ngl: number, has: (f: string) => boolean = (f) => llama.flags.has(f)): string[] {
  return ngl === 0 && has("--device") ? ["--device", "none"] : [];
}

/** Why a decision model cannot answer PROMPIT's routing question, or null when it can, PURE (the DCN picker says it).
 *  openbmb-minicpm-ocr-jev answers one fixed question and refuses any other; h2o-lightning answers no more options than
 *  its header has labels (llama.cpp tools/server/README.md and server-decision.cpp, read 3 November 2026), so a file with
 *  fewer labels than `options`, the routing question's, cannot answer it. */
export function decisionRouteNote(info: { decisionType: string | null; decisionLabels?: number | null } | null, options = ROUTE_OPTIONS_MAX): string | null {
  const type = (info?.decisionType ?? "").toLowerCase();
  if (type === "openbmb-minicpm-ocr-jev") return "it answers one fixed question (does an OCR text match its image), not the routing question";
  if (type === "h2o-lightning") {
    const n = info?.decisionLabels ?? 0;
    if (n < options) return `its file has ${n} answer label${n === 1 ? "" : "s"}, and the routing question has ${options} options`;
  }
  return null;
}

/** CPU threads: not a setting. The machine's cores, at most 8, as the audio model's default (AUDIO_THREADS). */
export const DECISION_THREADS = Math.max(1, Math.min(8, Number(globalThis.navigator?.hardwareConcurrency) || 4));

function exitWords(e: Secondary): string {
  const t = e.tail();
  return `the decision model's server exited${t.length ? `: ${t.slice(-4).join(" | ")}` : ""}`;
}

/** A load that failed, in words, PURE: llama-server's own line when it does not know the model's decision type yet
 *  ("unsupported decision model type", server-decision.cpp, read 3 November 2026) gets what to do first. */
export function decisionLoadWords(error: string, type: string | null): string {
  if (!/unsupported decision model type/i.test(error)) return error;
  return `this llama.cpp does not know the ${type ? `"${type}" ` : ""}decision type yet, so update llama.cpp (${error})`;
}

/** The engine exited without being asked to: said, with its last lines, and forgotten, so the next question starts it
 *  again. Looked at whenever the engine is about to be used (the helper has no exit callback). */
function noteExit(): void {
  const e = dcn.engine;
  if (!e || e.alive()) return;
  dcn.engine = null;
  dcn.stage = "failed";
  dcn.error = exitWords(e);
  clearIdle();
  broadcastDecision();
}

/** Starts the decision engine, or joins the start in flight. Null when it is ready; otherwise why not. A question
 *  (`now` false) does not load a model whose load failed within DECISION_RETRY_MS; START (`now` true) always tries. */
export function startDecision(now = false): Promise<string | null> {
  noteExit();
  if (dcn.engine && dcn.stage === "ready") { armIdle(); return Promise.resolve(null); }
  if (dcn.starting) return dcn.starting;
  const d = decisionSetup();
  const problem = decisionSetupProblem(d);
  if (problem) { dcn.stage = "failed"; dcn.error = problem; broadcastDecision(); return Promise.resolve(problem); }
  const key = setupKey(d);
  const wait = now ? null : decisionRetryWait(dcn.failed, key, Date.now());
  if (wait) return Promise.resolve(wait);
  const p = decisionModelPath(d.model) as { abs: string };
  const gen = ++dcn.gen;
  const abort = new AbortController();
  dcn.abort = abort;
  dcn.stage = "loading"; dcn.error = null; dcn.model = d.model; dcn.ngl = d.ngl;
  broadcastDecision();
  dcn.starting = (async () => {
    const info = ggufInfoCached(p.abs);
    // v12.94: a question arriving while the last engine is still going away waits for its port. It used to read the port
    // as another program's, and that "failed load" sent later questions to the text model for the retry wait.
    await dcn.stopping;
    // v12.94: the build's flags read before the device is chosen from them, as AUD does: the first load after a start
    // would otherwise go without --device none, the probe not having run yet.
    await probeLlamaFlags();
    const r = await startSecondaryEngine({ label: "decision model", port: DECISION_PORT, model: p.abs, ctx: DECISION_CTX, ngl: d.ngl, threads: DECISION_THREADS, extraArgs: [...decisionExtraArgs(info), ...decisionDeviceArgs(d.ngl)], signal: abort.signal })
      .then((x) => x.ok ? x : { ok: false as const, error: decisionLoadWords(x.error, info?.decisionType ?? null) })
      .catch((e) => ({ ok: false as const, error: redactSecrets(String(e)) }));
    if (gen !== dcn.gen) {
      if (r.ok) await r.engine.stop().catch(() => {});
      return "stopped while it loaded";
    }
    if (!r.ok) { dcn.stage = "failed"; dcn.error = r.error; dcn.failed = { at: Date.now(), key, why: r.error.slice(0, 200) }; broadcastDecision(); return r.error; }
    dcn.failed = null;
    dcn.engine = r.engine;
    dcn.stage = "ready";
    dcn.lastUsed = Date.now();
    armIdle();
    broadcastDecision();
    return null;
  })().finally(() => { if (dcn.gen === gen) dcn.starting = null; });
  return dcn.starting;
}

/** Stops it. `why` says whose stop it was, for the status line. */
export async function stopDecision(why: "operator" | "idle" | "setup" | "stop all" | "picture" = "operator"): Promise<boolean> {
  dcn.gen++;
  clearIdle();
  try { dcn.abort?.abort(); } catch { /* aborted */ }
  dcn.abort = null;
  dcn.starting = null;
  const e = dcn.engine;
  dcn.engine = null;
  const was = !!e || dcn.stage === "loading";
  dcn.stage = "stopped";
  dcn.error = why === "idle" ? `unloaded after ${decisionSetup().idleMin} idle minute(s); the next question loads it again` : null;
  if (e) {
    const gone = e.stop().then(() => {}, () => {});
    dcn.stopping = gone;
    await gone;
    if (dcn.stopping === gone) dcn.stopping = null;
  }
  broadcastDecision();
  return was;
}

/** v12.94: on shared memory, a picture takes the whole machine for minutes and a loaded decision model is only waiting
 *  for its next question, which loads it again in seconds. At GPU LAYERS above 0 it would hold the shared memory the
 *  picture is judged against; at 0 it holds system RAM, which the shared part comes out of. Stopped before the picture
 *  is judged, unless a question is being asked now (that one's answer is not thrown away; the judgement then reads what
 *  is really free). A later read measures again. Nothing is stopped off shared memory. True when it stopped one. */
export async function makeRoomForPicture(read: () => Promise<unknown> = queryFreeVramMib): Promise<boolean> {
  await read().catch(() => null);
  if (vramKind !== "amd-shared" || dcn.inFlight > 0 || (!dcn.engine && !dcn.starting)) return false;
  await stopDecision("picture");
  invalidateVramCache();
  return true;
}

/** PROMPIT's exit, which cannot wait. */
export function killDecisionNow(): void {
  dcn.gen++;
  clearIdle();
  const e = dcn.engine;
  dcn.engine = null;
  e?.killNow();
}

function clearIdle(): void {
  if (dcn.idleTimer !== null) { clearTimeout(dcn.idleTimer); dcn.idleTimer = null; }
}

/** The idle unload, from the last question (or the load). Off at 0 minutes. A question being asked holds it off. */
export function armIdle(): void {
  clearIdle();
  const min = decisionSetup().idleMin;
  if (!min || !dcn.engine) return;
  const ms = min * 60_000;
  const t = setTimeout(() => {
    dcn.idleTimer = null;
    if (!dcn.engine) return;
    if (dcn.inFlight > 0 || Date.now() - dcn.lastUsed < ms) { armIdle(); return; }
    stopDecision("idle").catch(() => {});
  }, ms);
  // A timer must not keep PROMPIT alive, or hold a test open.
  try { Deno.unrefTimer(t as unknown as number); } catch { /* unsupported */ }
  dcn.idleTimer = t;
}

/* ---- questions ---- */

export type DecisionQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] }
  | { type: "noul"; instructions: string };

export type DecisionAnswer =
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number | null }
  | { type: "score"; score: number; probabilities: Record<string, number>; confidence: number | null }
  | { type: "noul"; noul: number };

const prob = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

/** The answers, checked against the questions that were asked, or why they are refused. Pure. Every question answered,
 *  nothing else; each answer of the asked type; every probability a finite number from 0 to 1, keyed by exactly the
 *  options asked (a score's levels by their index); a choice one of them. Nothing a server says beyond that is kept. */
export function checkAnswers(raw: unknown, questions: Record<string, DecisionQuestion>): { answers: Record<string, DecisionAnswer> } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "the answer is not an object" };
  const a = (raw as Record<string, unknown>).answers;
  if (!a || typeof a !== "object" || Array.isArray(a)) return { error: "the answer has no answers" };
  const got = a as Record<string, unknown>;
  const asked = Object.keys(questions);
  const keys = Object.keys(got);
  if (keys.length !== asked.length || !asked.every((k) => Object.hasOwn(got, k))) return { error: "the answers do not match the questions asked" };
  const out: Record<string, DecisionAnswer> = {};
  for (const id of asked) {
    const q = questions[id];
    const x = got[id];
    if (!x || typeof x !== "object" || Array.isArray(x)) return { error: `${id}: not an answer` };
    const r = x as Record<string, unknown>;
    if (r.type !== q.type) return { error: `${id}: answered as ${String(r.type).slice(0, 20)}, asked as ${q.type}` };
    if (q.type === "noul") {
      if (!prob(r.noul)) return { error: `${id}: not a probability` };
      out[id] = { type: "noul", noul: r.noul };
      continue;
    }
    const want = q.type === "choice" ? Object.keys(q.criteria) : q.criteria.map((_, i) => String(i));
    const p = r.probabilities;
    if (!p || typeof p !== "object" || Array.isArray(p)) return { error: `${id}: no probabilities` };
    const pk = Object.keys(p);
    if (pk.length !== want.length || !want.every((k) => Object.hasOwn(p, k))) return { error: `${id}: the probabilities do not match the options asked` };
    const probs: Record<string, number> = {};
    for (const k of want) {
      const v = (p as Record<string, unknown>)[k];
      if (!prob(v)) return { error: `${id}: ${k.slice(0, 40)} is not a probability` };
      probs[k] = v;
    }
    const sum = Object.values(probs).reduce((s, v) => s + v, 0);
    if (Math.abs(sum - 1) > 0.02) return { error: `${id}: the probabilities do not add up to one` };
    const confidence = prob(r.confidence) ? r.confidence : null;
    if (q.type === "choice") {
      if (typeof r.choice !== "string" || !want.includes(r.choice)) return { error: `${id}: the choice is not one of the options asked` };
      out[id] = { type: "choice", choice: r.choice, probabilities: probs, confidence };
    } else {
      if (typeof r.score !== "number" || !Number.isFinite(r.score) || r.score < 0 || r.score > want.length - 1) return { error: `${id}: the score is out of range` };
      out[id] = { type: "score", score: r.score, probabilities: probs, confidence };
    }
  }
  return { answers: out };
}

/** A body read up to `max` bytes; longer is refused. */
async function readCapped(r: Response, max: number): Promise<string | null> {
  if (!r.body) return "";
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { await reader.cancel().catch(() => {}); return null; }
      parts.push(value);
    }
  } catch { return null; }
  const all = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { all.set(p, off); off += p.length; }
  return new TextDecoder().decode(all);
}

/** The start's answer, or "cancelled" as soon as the signal aborts. */
function untilAborted(start: Promise<string | null>, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return Promise.resolve("cancelled");
  let off = () => {};
  const stopped = new Promise<string>((res) => {
    const on = () => res("cancelled");
    signal.addEventListener("abort", on, { once: true });
    off = () => signal.removeEventListener("abort", on);
  });
  return Promise.race([start, stopped]).finally(off);
}

/** Asks the decision engine, starting it first when it is not loaded. The answers, checked, or why there are none. */
export async function askDecision(input: string, questions: Record<string, DecisionQuestion>, signal?: AbortSignal): Promise<{ answers: Record<string, DecisionAnswer> } | { error: string }> {
  dcn.inFlight++;
  try {
    // v12.81: a run stopped while the model loads stops waiting for it; the load goes on for the next question.
    const why = await (signal ? untilAborted(startDecision(), signal) : startDecision());
    if (signal?.aborted) return { error: "cancelled" };
    if (why) return { error: why };
    const e = dcn.engine;
    if (!e) return { error: "the decision model is not loaded" };
    if (signal?.aborted) return { error: "cancelled" };
    dcn.lastUsed = Date.now();
    const timeout = AbortSignal.timeout(DECISION_ASK_MS);
    const r = await fetch(`${e.base}/v1/systemone`, {
      method: "POST",
      headers: { ...e.headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ state: input, questions }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch((err) => err instanceof Error ? err : new Error(String(err)));
    if (r instanceof Error) noteExit();
    if (r instanceof Error) return { error: timeout.aborted ? `no answer within ${DECISION_ASK_MS / 1000} s` : signal?.aborted ? "cancelled" : `the decision model did not answer: ${redactSecrets(r.message)}` };
    const text = await readCapped(r, DECISION_BODY_MAX);
    if (text === null) return { error: "the answer was too large" };
    if (r.status === 404) return { error: "this llama-server has no /v1/systemone: it is older than decision-model support, so update llama.cpp" };
    if (!r.ok) {
      let msg = "";
      try { const j = JSON.parse(text); msg = String(j?.error?.message ?? ""); } catch { /* not JSON */ }
      return { error: `the decision model refused the question (HTTP ${r.status})${msg ? `: ${redactSecrets(msg).slice(0, 300)}` : ""}` };
    }
    let body: unknown;
    try { body = JSON.parse(text); } catch { return { error: "the answer is not JSON" }; }
    return checkAnswers(body, questions);
  } finally {
    dcn.inFlight--;
    dcn.lastUsed = Date.now();
    armIdle();
  }
}

/* ---- routing (Pump and Prop) ---- */

/** The picture criterion of v12.76's question, which routeQuestion asks when the image model alone is set up. */
const PICTURE_ONLY = "Only asks for one or more images to be generated (a drawing, photo, illustration, icon or logo) and nothing else";

/** v12.76's question: two options, picture or work. routeQuestion asks it with a third option, "answer", since the next
 *  version; this form stays as the plain two-option question the answer checks are tested on. */
export const ROUTE_QUESTION: Record<string, DecisionQuestion> = {
  route: {
    type: "choice",
    instructions: "Does this request ask only for a picture to be generated, with nothing else to do?",
    criteria: {
      picture: PICTURE_ONLY,
      work: "Asks for anything besides generating an image: an answer, text, code, files, changes to a project, or an image together with other work",
    },
  },
};

/** Next version (the operator's plan, 1 November 2026: "DCN sorts each task"): the "answer" option. A task the decision
 *  model is sure only asks a question runs on the text model as any other, without the forced review passes. */
const ANSWER_ONLY = "Only asks a question that can be answered in words, with nothing to write, change or run";

/** The routing question, with the media there is a model for (v12.85: "can decision models route it for image and video
 *  so there's no need to keep switch-loading", 31 October 2026) and, since the next version, always the "answer" option.
 *  Only the media that are set up are offered, so the decision model's certainty is never split with a choice nothing
 *  could act on. The words say that media or a question asked WITH other work is work, so a mixed ask gets the full run.
 *  PURE. */
export function routeQuestion(media: { picture: boolean; video: boolean }): Record<string, DecisionQuestion> {
  const criteria: Record<string, string> = {};
  if (media.picture) criteria.picture = media.video ? "Only asks for one or more still images to be generated (a drawing, photo, illustration, icon or logo) and nothing else" : PICTURE_ONLY;
  if (media.video) criteria.video = "Only asks for one or more videos, clips or animations (moving pictures, with or without sound) to be generated, and nothing else";
  criteria.answer = ANSWER_ONLY;
  const made = media.picture && media.video ? "media" : media.picture ? "an image" : media.video ? "a video" : "";
  criteria.work = made
    ? `Asks for anything besides generating ${made} or answering a question in words: text, code or files to be written, changes to a project, something to be run, or ${made} together with other work`
    : "Asks for anything besides answering a question in words: text, code or files to be written, changes to a project, or something to be run";
  const asked = media.picture && media.video ? "only for a picture, or only for a video, to be generated, or only for a question to be answered in words"
    : made ? `only for ${media.picture ? "a picture" : "a video"} to be generated, or only for a question to be answered in words`
    : "only for a question to be answered in words";
  return { route: { type: "choice", instructions: `Does this request ask ${asked}, with nothing else to do?`, criteria } };
}

/** How many options the routing question has with these media set up, PURE. */
export function routeOptionCount(media: { picture: boolean; video: boolean }): number {
  const q = routeQuestion(media).route;
  return q.type === "choice" ? Object.keys(q.criteria).length : 0;
}

/** The most options the routing question can have: every medium set up. */
export const ROUTE_OPTIONS_MAX = routeOptionCount({ picture: true, video: true });

export interface RouteVerdict {
  /** "picture": straight to the image model. "video" (v12.85): straight to the video model. "answer" (next version): the
   *  text model, without the review passes. "text": the text model, as before. */
  to: "picture" | "video" | "answer" | "text";
  /** How sure the model was that it only asks for the medium it was sent to (for "text", the likelier medium), or null
   *  when it was not asked or did not answer. */
  p: number | null;
  /** Why, in words, for the audit and the run's own lines. */
  why: string;
}

/** The rule, PURE: a route only when the answer was checked and that route's probability reaches the threshold. */
export function routeRule(answer: { answers: Record<string, DecisionAnswer> } | { error: string }, threshold: number): RouteVerdict {
  if ("error" in answer) return { to: "text", p: null, why: `the decision model gave no answer (${answer.error}), so it goes to the text model` };
  const a = answer.answers.route;
  if (!a || a.type !== "choice") return { to: "text", p: null, why: "the decision model's answer was not a choice, so it goes to the text model" };
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const prob = (k: string) => typeof a.probabilities[k] === "number" ? a.probabilities[k] : null;
  // The threshold is at least 0.5 and the probabilities sum to one, so at most one route can reach it. Checked in this
  // order; below the threshold, the likeliest one is named (picture first on a tie, as before).
  const routes = [
    { to: "picture" as const, p: prob("picture"), what: "only asks for a picture", then: "sends it straight to the image model" },
    { to: "video" as const, p: prob("video"), what: "only asks for a video", then: "sends it straight to the video model" },
    { to: "answer" as const, p: prob("answer"), what: "only asks a question to be answered in words", then: "runs it without the review passes" },
  ].filter((r): r is { to: "picture" | "video" | "answer"; p: number; what: string; then: string } => r.p !== null);
  const sure = routes.find((r) => r.p >= threshold);
  if (sure) {
    return { to: sure.to, p: sure.p, why: `the decision model is ${pct(sure.p)} sure it ${sure.what} (at least ${pct(threshold)} ${sure.then})` };
  }
  if (!routes.length) return { to: "text", p: null, why: "the decision model's answer named no medium, so it goes to the text model" };
  const best = routes.reduce((m, r) => r.p > m.p ? r : m);
  return { to: "text", p: best.p, why: `the decision model is ${pct(best.p)} sure it ${best.what}, under the ${pct(threshold)} that ${best.then}` };
}

/** Whether routing is asked at all, PURE: the tick on (Pump's, or with `prop` Prop's), DCN set up, and a prompt of words only (no attachment, not too
 *  long). Next version: asked with no image or video model too, since a question can always be routed. Null when it is;
 *  otherwise why not, for the audit. */
export function routeSkip(f: { setup: DecisionSetup; dcnProblem: string | null; prompt: string; attachments: number; prop?: boolean }): string | null {
  if (f.prop ? !f.setup.routeProp : !f.setup.route) return f.prop ? "Prop routing is off" : "routing is off";
  if (f.dcnProblem) return `DCN is not set up (${f.dcnProblem})`;
  // The operator, 1 November 2026: a task with attachments is not sorted; it always gets the full run.
  if (f.attachments > 0) return "the prompt carries attachments";
  const t = f.prompt.trim();
  if (!t) return "the prompt is empty";
  if (t.length > DECISION_PROMPT_MAX) return "the prompt is longer than the decision model is asked about";
  return null;
}

/** Asks the routing question about one prompt. Never throws; a failure is a "text" verdict that says why. */
export async function routePrompt(prompt: string, signal?: AbortSignal, media: { picture: boolean; video: boolean } = { picture: true, video: false }): Promise<RouteVerdict> {
  const answer = await askDecision(prompt.trim(), routeQuestion(media), signal).catch((e) => ({ error: redactSecrets(String(e)) }));
  return routeRule(answer, decisionSetup().threshold);
}

/* ---- the setup's writes ---- */

/** Keeps a new setup. A model, a GPU layer count or nothing loaded any more stops the engine, so the next question loads
 *  what is set; the idle minutes re-arm the unload. */
export async function saveDecisionSetup(next: DecisionSetup): Promise<void> {
  const was = decisionSetup();
  mutateState((s) => { s.decision_setup = next; });
  if (dcn.engine || dcn.stage === "loading") {
    if (was.model !== next.model || was.ngl !== next.ngl || !next.model) await stopDecision("setup");
    else armIdle();
  }
  broadcastDecision();
}
