// prompit_state.ts
// State and the two shared records beside the server: the State type and its sanitisers, the lazy loader and the single serialised writer, the ownership lock that decides which process may write, the per-project store key, and the chained alert stream (the lock and the stream call each other, so they live together).
//
// Moved out of prompit_server.ts byte-for-byte (v11.53). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { joinPath, sha256HexSync, statSafe, lstatSafe, djb2, baseName, normAbs, isFilesystemRoot, isDir, isAbsolutePath, exists, IS_WIN, programName, writeFileAtomic } from "./prompit_core.ts";
import { STATE_FILE, SCRIPT_DIR, LOOP_DIR, PORT, HOST, CHAT_DIR } from "./prompit_config.ts";
import { redactSecrets } from "./prompit_secrets.ts";

/**
 * Snap to a whole multiple of 1024.
 *
 * CTX and MAX REPLY both allocate in units the runtime rounds anyway: a KV
 * cache sized 16 000 is built as 16 384 and the remaining 384 is simply
 * unreachable, while 16 385 costs a whole extra block for one token. Snapping
 * here means the number on the slider is the number the engine actually uses,
 * so "16 384" is a fact rather than a request.
 *
 * Rounds to NEAREST, then guarantees at least one block: flooring turned a
 * deliberate 1 000 into 0 and a zero-length reply allowance.
 */
export function roundTo1024(n: number): number {
  if (!Number.isFinite(n)) return 1024;
  return Math.max(1024, Math.round(n / 1024) * 1024);
}

/** Sampling the operator chose. Persisted from v10.11: it used to live only in
 *  memory, so every restart of PROMPIT silently put temperature, thinking and
 *  MAX REPLY back to the shipped defaults. */
/**
 * How hard the model is asked to think, in the chat template's own terms.
 *
 * These four are the OpenAI-canonical levels plus "none". They were chosen
 * because they are the ones every reasoning template understands: a template
 * that supports the field at all recognises low/medium/high, and "none" never
 * reaches the template at all — llama.cpp intercepts it and sets
 * `enable_thinking = false` before rendering. Levels outside this set (gpt-oss
 * accepts "minimal", Qwen accepts "xhigh") are deliberately NOT offered:
 * Qwen's template calls `raise_exception` on anything it does not know, so an
 * unrecognised level is a failed request rather than a softer setting.
 *
 * v12.58 (the operator's "include the high thinking effort"): FIVE, with
 * "xhigh" the model's top level, whatever its template calls it. It is never
 * sent as stored: `effortWord` sends xhigh only to a template that names xhigh
 * and "high" to every other, so no template meets a word it does not know.
 * "high" is now HIGH itself: the template's own high where it has one, and on a
 * template with nothing between medium and xhigh (Qwen3.8 27B), xhigh with its
 * thinking held lower (`effortCappedBudget`). Before v12.58 "high" was the top
 * step; a state file from then is carried over by `effortScaleOf`.
 */
export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh"];

/** The scale a state file's stored efforts are on (v12.58). A file without it predates HIGH and XHIGH as two steps. */
export const EFFORT_SCALE = 5;

/**
 * The stored efforts of a state file, on the five-step scale (v12.58). Before v12.58 the stored "high" was the TOP
 * step (sent as xhigh to a model whose template calls its top level that), so a file written then has each "high"
 * read as "xhigh": the operator's setting and every profile keep the level they had. Only "high" moves, only in a
 * file without `effort_scale`, and only at this one disk read: a "high" the page sends is HIGH and is never moved.
 * The loader then stamps the state, so the next save carries the scale. Pure; the values are left raw, as the
 * loader keeps them (sanitised at every read).
 */
export function effortScaleOf(data: Record<string, unknown>): { sampling: unknown; engine_profiles: unknown } {
  const sampling = (data.sampling && typeof data.sampling === "object") ? data.sampling : null;
  const profiles = Array.isArray(data.engine_profiles) ? data.engine_profiles : null;
  if (data.effort_scale === EFFORT_SCALE) return { sampling, engine_profiles: profiles };
  const top = (s: unknown) => {
    if (!s || typeof s !== "object") return s;
    const o = s as Record<string, unknown>;
    return o.reasoning_effort === "high" ? { ...o, reasoning_effort: "xhigh" } : o;
  };
  return {
    sampling: top(sampling),
    engine_profiles: profiles && profiles.map((p) => (p && typeof p === "object") ? { ...p as Record<string, unknown>, sampling: top((p as Record<string, unknown>).sampling) } : p),
  };
}

/** The stamp a state file carries once its profiles' load modes were set to auto (v12.75). */
export const PROFILE_LOAD_STAMP = 1;

/**
 * The stored profiles of a state file, each on the load mode "auto", once (v12.75; the operator, 27 October 2026,
 * "Auto should be the default", and yes to resetting them). Before v12.75 a profile had no load mode of its own: saving
 * one copied whatever the ENGINE panel had then, so a profile saved while it said mmap put the engine back on mmap at
 * every task. Only in a file without `profile_load`, and only at this one disk read; the loader then stamps the state, so
 * the next save carries it and a mode chosen in the profile afterwards is kept. Pure; everything else in a profile is
 * left raw, as the loader keeps it.
 */
export function profileLoadsOf(profiles: unknown, data: Record<string, unknown>): unknown {
  if (data.profile_load === PROFILE_LOAD_STAMP || !Array.isArray(profiles)) return profiles;
  return profiles.map((p) => {
    if (!p || typeof p !== "object") return p;
    const o = p as Record<string, unknown>;
    if (!o.engine || typeof o.engine !== "object") return p;
    return { ...o, engine: { ...o.engine as Record<string, unknown>, load: "auto", mmap: false } };
  });
}

/** The stamp a state file carries once a saved CRITICAL PASSES of 2 was set to 0 (`criticalPassesResetOf`). */
export const CRITICAL_PASSES_STAMP = 1;

/** What the one-time CRITICAL PASSES change did at this start: ENGINE settings' 2 became 0 (`settings`), and the names of
 *  the engine profiles whose 2 became 0. */
export interface CriticalPassesReset { settings: boolean; profiles: string[] }

/**
 * CRITICAL PASSES became opt-in (default 0) on 8 December 2026, and the operator chose that a saved 2 becomes 0, once.
 * Any change in ENGINE settings saved every field, so nearly every state holds a 2 nobody picked; a new default alone
 * would change nothing for it. Only in a file without `critical_passes_reset`, and only at this one disk read, ENGINE
 * settings' `critical_passes` of 2 and each engine profile's become 0. A 1 or a 0 stays; anything else is left for the
 * clamp (sanitizeSampling). The loader then stamps the state, so the next save carries the stamp and a 2 picked
 * afterwards is kept. Pure, on the values the loader keeps raw (effortScaleOf's).
 */
export function criticalPassesResetOf(data: Record<string, unknown>, raw: { sampling: unknown; engine_profiles: unknown }): { sampling: unknown; engine_profiles: unknown; reset: CriticalPassesReset } {
  const { sampling, engine_profiles: profiles } = raw;
  if (data.critical_passes_reset === CRITICAL_PASSES_STAMP) return { sampling, engine_profiles: profiles, reset: { settings: false, profiles: [] } };
  const two = (s: unknown): s is Record<string, unknown> => !!s && typeof s === "object" && (s as Record<string, unknown>).critical_passes === 2;
  const settings = two(sampling);
  const names: string[] = [];
  const out = Array.isArray(profiles) ? profiles.map((p) => {
    if (!p || typeof p !== "object" || !two((p as Record<string, unknown>).sampling)) return p;
    const o = p as Record<string, unknown>;
    // Named as a profile name may be (PROFILE_NAME_RE, prompit_propstate.ts, which imports this file); a hand-edited name that is not one is not repeated.
    names.push(typeof o.name === "string" && /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/.test(o.name) ? o.name : "a profile with an unusable name");
    return { ...o, sampling: { ...o.sampling as Record<string, unknown>, critical_passes: 0 } };
  }) : profiles;
  return {
    sampling: settings ? { ...sampling as Record<string, unknown>, critical_passes: 0 } : sampling,
    engine_profiles: out,
    reset: { settings, profiles: names },
  };
}

export function isReasoningEffort(v: unknown): v is ReasoningEffort {
  return typeof v === "string" && (REASONING_EFFORTS as readonly string[]).includes(v);
}

export interface SamplingPrefs {
  temperature: number;
  top_p: number;
  top_k: number;
  /** Two samplers against REPETITION (v11.25), both 0 = off, which is what
   *  every request sent before they existed. `presence_penalty` is the
   *  OpenAI-standard field and rides every provider; `dry_multiplier` is
   *  llama.cpp's DRY sampler and rides the local engine only. Optional on
   *  the type so existing literals need no churn; sanitizeSampling always
   *  sets both. */
  presence_penalty?: number;
  dry_multiplier?: number;
  /** Share of the reply allowance held back from thinking so an answer always
   *  fits, as a percentage. 0 means AUTO — the shipped 40% in chat, 60% in
   *  loop mode, which is what every operator gets until they change it. */
  write_reserve?: number;
  /** Attach a render's own PNG to the observation that carries its report
   *  (v11.75), when the loaded engine can see. OFF by default and never sent
   *  to the engine as a field: an image costs real tokens on every render, so
   *  the operator decides. Test 1.6 is why it exists — eighteen of twenty
   *  edits to a page were made without the model having seen it. */
  auto_view_render?: boolean;
  /** A lower thinking cap for the PLAN step alone (v11.75), in tokens.
   *  0 = the operator's full cap, which is exactly what every request sent
   *  before this existed. Never raises anything: the cap applied is the
   *  SMALLER of this and the allowance the reply budget already produced. */
  plan_think_cap?: number;
  /** Next version, CRITICAL PASSES: the most times a [TASK_COMPLETE] with no finish line is sent back for a critical
   *  pass, 0 to LOOP_MAX_REVIEW_ROUNDS; 0 by default (CRITICAL_PASSES_DEFAULT; 2 before 8 December 2026). Never sent to the engine: the run passes it to the loop
   *  (prompit_run.ts, criticalPassCap). */
  critical_passes?: number;
  /** Next version, PEP COMPACT AT: how full Pep's context gets before its older turns are summarised, as a share of the
   *  context (50, 60, 70, 80 or 90), or 0 for Auto (when the chat no longer fits). Never sent to the engine: Pep reads it
   *  (prompit_run.ts, pepCompactPoint). Pump and Props do not use it. */
  pep_compact_at?: number;
  /** Step 5 SAMPLING AUTO: use the loaded model file's recommended temperature, top-p, top-k and min-p (its
   *  `general.sampling.*`) for each one the file carries, in place of the dials. ON by default; absent reads as ON.
   *  A Prop profile's own sampling never uses it (prompit_run.ts). */
  sampling_auto?: boolean;
  /** Sent per request as the OpenAI `reasoning_effort` field. Replaced the
   *  `reasoning_budget` launch flag in v10.16; see `sanitizeSampling` for how
   *  an old saved budget is carried over. */
  reasoning_effort: ReasoningEffort;
  max_tokens: number;
}

/**
 * Layout and provider choices, remembered for the whole app.
 *
 * There is deliberately NO token field here. The custom provider's bearer
 * token is a live credential; writing it into prompit_state.json would put it
 * into every backup, sync client and screen-share of this folder. The URL and
 * the model id are remembered, the secret is re-entered.
 */
export interface UiPrefs {
  /** What happens to llama-server once every Prop queue is empty.
   *  "stop" frees the VRAM and pays a model load on the next task; "keep"
   *  is an instant wake and an occupied card. Nothing else in PROMPIT stops
   *  the engine on its own, so this is opt-in by name. A stored key: `butler_engine_idle` kept its name in v12.65. */
  butler_engine_idle?: "stop" | "keep";
  /** Next version (the operator's card, 13 November 2026): how many Prop tasks may run at once while vLLM is the engine, 1 to 4
   *  (2 when unset). llama.cpp and Pro-Strata run one at a time whatever it says (propParallelNow). */
  prop_parallel?: number;

  provider?: string;
  ctx_width?: number;
  insp_width?: number;
  insp_collapsed?: boolean;
  /** The preview drawer widened to 80% of the screen. */
  preview_wide?: boolean;
  mission_folded?: boolean;
  budgets_hidden?: boolean;
  /** Engine settings, TXT: the group HOW PROMPIT WORKS WITH IT unfolded (it starts folded). Layout only. */
  engine_how_open?: boolean;
  rail?: string;
  right_tab?: string;
  /** The right panel's split view: Shell and Resources as two rows. */
  right_split?: boolean;
  /** Stream-privacy blur per panel (left, middle, right), kept across reloads so sensitive panels never flash. */
  blur_left?: boolean;
  blur_mid?: boolean;
  blur_right?: boolean;
  /** VIEW (v11.41): the desk, or the Promport city drawn over the same state. */
  view?: "desktop" | "promport";
  /** Where each Promport building was dragged to, in grid cells, keyed on the
   *  entity key (`f:<folder>`, `p:<provider>`, `s:<standin>`). A layout, like
   *  a panel width: nothing reads it but the scene. */
  /** `r: 1` marks a building the operator turned to face the other way (v11.95). */
  promport_layout?: Record<string, { x: number; y: number; r?: 1 }>;
  /** Promport background music (v11.44): a mood, or off. */
  promport_music?: "off" | "upbeat" | "melancholic";
  /** Its volume, 0 to 100 (v11.45). */
  promport_volume?: number;
  /** Promport: an inside's share of the width, 25 to 75 percent (v11.87). */
  promport_split?: number;
  /** The city's hour (v11.45): "clock" follows this computer, or one pinned. */
  promport_time?: "clock" | "dawn" | "day" | "sunset" | "night";
  /** v12.45: the theme, Void (true black, the default; also what absent means) or Neutral (the light grey). Kept here, not in
   *  the browser, so the browser and the desktop app open in the same one; serveIndex writes it into the page. */
  theme?: "void" | "neutral";
  /** v12.75: the roster's order, as the operator dragged it: project names, first on top. A layout, like a panel width:
   *  only the roster reads it. Which task runs first is the scheduler's (registration order) and does not change. */
  prop_order?: string[];
}

/** v12.75: how many names `prop_order` keeps, and how long each may be. */
export const PROP_ORDER_MAX = 200;

/** Per project, because a minesweeper job and a server rewrite do not want the
 *  same mode or the same budget. */
export interface ProjectPrefs {
  /** The operator has confirmed this folder is one they trust an agent to
   *  work in. Asked once per folder, before the first terminal starts. */
  trusted?: boolean;
  /** The provider is per PROJECT, not per app. One global setting meant the
   *  pill described whichever folder you touched last, so there was no way to
   *  tell which engine had actually run in which folder. */
  provider?: string;
  mode?: string;
  loop_minutes?: number;
  loop_cycles?: number;
  loop_tokens?: number;
  handoff_tokens?: number;
  /** AUTO: let PROMPIT derive the handoff threshold from the engine's real
   *  context. The number stays stored so turning AUTO off restores it. */
  handoff_auto?: boolean;
  /** Which Prop-desk view this project was last left on. A stored key: `butler_view` kept its name in v12.65. */
  butler_view?: string;
  /** The face a cloud folder's worker wears in Promport's tower (v11.45):
   *  one of AVATARS, and an ink from AVATAR_INKS. A Prop's face lives on
   *  the Prop; this is for folders that have none. */
  avatar?: string;
  ink?: string;
  /** Which subscription CLI this folder's terminal runs (v11.48). The terminal
   *  is one shell that can run any of them, so nothing else records which, and
   *  Promport needs it to stand the folder on its company's tower. Remembered
   *  from the LAUNCH choice; a folder no choice has been seen for stands on
   *  the neutral CLI tower (v12.96). */
  cli?: string;
  /** Every mode this folder has been used in (v11.94), so one folder can be
   *  listed under CLI and Pump at once: a subscription CLI and a local
   *  model working the same files. A closed set; `mode` stays the one it opens
   *  in. */
  lists?: string[];
}

/**
 * The text engines PROMPIT talks to: llama.cpp ("local"), Unbiased Strata ("strata", Linux only) and, next version, vLLM
 * ("vllm", Linux only, the same one engine on the same port; see VLLM in prompit_engine.ts). The ONE list: both
 * sanitisers below read it, and a test holds the page's PROVIDER menu to exactly "" plus these. A vetted engine is added
 * here, in that menu, as a buildRequest branch and as its port in the launchers' --allow-net, together. Both are the ONE
 * engine PROMPIT starts on its own port (8080 by default), so Strata needs no port of its own: a folder names which of the
 * two it runs on, and PROMPIT never swaps the running one on its own (engineMismatch in prompit_engine.ts). The "Other
 * local engine (OpenAI-compatible)" choice ("custom") was removed, untested: a stored "custom" is dropped on read, so its
 * folder opens with no engine chosen, never switched to llama.cpp on its own.
 */
export const ENGINE_PROVIDERS: readonly string[] = ["local", "strata", "vllm"];
/** Unbiased Strata's PROVIDER value. */
export const STRATA_PROVIDER = "strata";
/** vLLM's PROVIDER value (next version). */
export const VLLM_PROVIDER = "vllm";
/** Is this PROVIDER one of the engines PROMPIT starts itself on its own port? Everything that used to ask `=== "local"`
 *  about the engine asks this, so Strata is the same local engine everywhere but at the launch line. Pure. */
export function isEngineProvider(p: string): boolean {
  return ENGINE_PROVIDERS.includes(p);
}
/** Also kept on read: "claudecode", the old Terminal provider, which the page turns into CLI mode (v11.94). */
const KEPT_PROVIDERS: readonly string[] = [...ENGINE_PROVIDERS, "claudecode"];

/** v12.115: Pro-Strata's tuning on the ENGINE panel: each setting's stored range (State.strata_skip, strata_bias,
 *  strata_reserve) and the engine flag it owns. --tail-skip 0 (off) or a rank 1 to 9 of the 10 experts a Qwen picks
 *  (strata takes 1-9, docs/DETAILS.md); --cache-bias 0 (off) to 16 (src/poly/engine.cpp); --vram-reserve-mib 256 at least.
 *  Next version: RAM CACHE (State.strata_ram), the front end's --resident-budget-gib for a model it hands to strata, whole
 *  GiB from 0 (none) to 256 (the front end takes up to 1024; strata keeps no more than the RAM available less 4 GiB).
 *  Concurrent batching: PARALLEL SLOTS (State.strata_batch, --batch / --slots), 0 (off / solo) or 2 to 32 concurrent slots,
 *  and BATCH MTP (State.strata_batch_mtp, --batch-mtp, strata only). */
export const STRATA_TUNE = {
  skip: { flag: "--tail-skip", lo: 0, hi: 9, int: true },
  bias: { flag: "--cache-bias", lo: 0, hi: 16, int: false },
  reserve: { flag: "--vram-reserve-mib", lo: 256, hi: 262_144, int: true },
  ram: { flag: "--resident-budget-gib", lo: 0, hi: 256, int: true },
  batch: { flag: "--batch", lo: 0, hi: 32, int: true },
} as const;
export type StrataTuneKey = keyof typeof STRATA_TUNE;
export type StrataTune = Record<"skip" | "bias" | "reserve" | "ram", number | null> & {
  batch?: number | null;
  batchMtp?: boolean | null;
};

/** One stored tuning value: a number in its range (a whole one where the flag takes one; batch refuses 1), else null (Auto). Pure. */
export function strataTuneValue(key: StrataTuneKey, v: unknown): number | null {
  const r = STRATA_TUNE[key];
  if (typeof v !== "number" && !(typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim()))) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < r.lo || n > r.hi || (r.int && !Number.isInteger(n))) return null;
  if (key === "batch" && n === 1) return null;
  return n;
}

/** Stored BATCH MTP setting: true (on), false (off), or null (default off). Pure. */
export function strataBatchMtpValue(v: unknown): boolean | null {
  if (v === true || v === "on" || v === "true") return true;
  if (v === false || v === "off" || v === "false") return false;
  return null;
}

/** v12.115: a stored engine-options line from before the ENGINE panel's Pro-Strata settings: each of their flags it
 *  carries (`--tail-skip 4`, `--tail-skip=4`, `--batch 4`, `--slots 4`, `--batch-mtp`) is taken out of the line and
 *  becomes that setting, unless the setting is already set, so a START runs what it ran before and each flag has one
 *  owner. A flag whose value is not one the setting takes is left in the line, where the options check refuses it in
 *  words at SAVE and at START. Every other word is kept, in order, one space apart. Pure. */
export function strataTuneFromOptions(options: string | null, tune: StrataTune): { options: string | null; tune: StrataTune } {
  if (!options) return { options, tune };
  const words = options.split(/\s+/).filter(Boolean), out: string[] = [], next = { ...tune };
  const byFlag = new Map<string, StrataTuneKey>(Object.entries(STRATA_TUNE).map(([k, r]) => [r.flag as string, k as StrataTuneKey]));
  byFlag.set("--slots", "batch");
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === "--batch-mtp") {
      if (next.batchMtp == null) next.batchMtp = true;
      continue;
    }
    const eq = w.startsWith("--") ? w.indexOf("=") : -1;
    const flag = eq > 0 ? w.slice(0, eq) : w, key = byFlag.get(flag);
    if (!key) { out.push(w); continue; }
    const raw = eq > 0 ? w.slice(eq + 1) : words[i + 1];
    const v = raw === undefined ? null : strataTuneValue(key, raw);
    if (v === null) { out.push(w); continue; }
    if (next[key] == null) next[key] = v;
    if (eq < 0) i++;
  }
  return { options: out.length ? out.join(" ") : null, tune: next };
}

/** The most model folders whose parsers are remembered (vllm_parsers). */
export const VLLM_PARSERS_MAX = 200;
/** vllm_parsers as the state file holds it: a model folder's name to two parser names, each a bare word. The names are
 *  checked against vLLM's own lists where they are used (vllmParsersOf in prompit_engine.ts); here only the shape. Built
 *  with Object.fromEntries, so a "__proto__" folder name stays a plain key. Pure. */
export function sanitizeVllmParsers(raw: unknown): Record<string, { tool: string; reasoning: string }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const word = (v: unknown) => typeof v === "string" && /^[a-z0-9_]{1,40}$/.test(v) ? v : "none";
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>)
    .filter(([name, p]) => name.length > 0 && name.length <= 200 && !!p && typeof p === "object")
    .slice(0, VLLM_PARSERS_MAX)
    .map(([name, p]) => [name, { tool: word((p as Record<string, unknown>).tool), reasoning: word((p as Record<string, unknown>).reasoning) }]));
}

/**
 * The state loader keeps project_prefs raw (sanitizeProjectPrefs reads consts declared far below, and the loader runs at
 * module init), so a folder's stored engine that is no longer offered ("custom") is dropped HERE, on load, and with it
 * only that key. Without this the page would be handed "custom" and a later POST that merges would keep it. Built with
 * Object.fromEntries, so a "__proto__" folder name stays a plain key.
 */
export function dropRetiredProviders(raw: unknown): Record<string, ProjectPrefs> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([name, p]) => {
    if (!p || typeof p !== "object") return [name, p as ProjectPrefs];
    const prefs = { ...(p as ProjectPrefs) };
    if (typeof prefs.provider === "string" && !KEPT_PROVIDERS.includes(prefs.provider)) delete prefs.provider;
    return [name, prefs];
  }));
}

/**
 * Whitelist, clamp, and — most importantly — DROP anything not listed.
 *
 * Applied on the way in from the browser AND on the way in from disk. A key
 * that is not in this list never reaches the state file, so a future UI bug
 * that posts a bearer token cannot quietly persist one.
 */
export function sanitizeUiPrefs(raw: unknown): UiPrefs {
  const r = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
  const int = (v: unknown, lo: number, hi: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : undefined;
  };
  const out: UiPrefs = {};
  const prov = str(r.provider, 16);
  if (prov && KEPT_PROVIDERS.includes(prov)) out.provider = prov;
  const bei = str(r.butler_engine_idle, 8);
  if (bei === "stop" || bei === "keep") out.butler_engine_idle = bei;
  // Next version: a number only (a string or null is no setting, never 1), whole, 1 to 4.
  const par = typeof r.prop_parallel === "number" ? int(r.prop_parallel, 1, 4) : undefined;
  if (par !== undefined) out.prop_parallel = par;
  const cw = int(r.ctx_width, 220, 640);
  if (cw !== undefined) out.ctx_width = cw;
  const iw = int(r.insp_width, 300, 900);
  if (iw !== undefined) out.insp_width = iw;
  if (typeof r.insp_collapsed === "boolean") out.insp_collapsed = r.insp_collapsed;
  if (typeof r.right_split === "boolean") out.right_split = r.right_split;
  if (typeof r.blur_left === "boolean") out.blur_left = r.blur_left;
  if (typeof r.blur_mid === "boolean") out.blur_mid = r.blur_mid;
  if (typeof r.blur_right === "boolean") out.blur_right = r.blur_right;
  if (typeof r.preview_wide === "boolean") out.preview_wide = r.preview_wide;
  if (typeof r.mission_folded === "boolean") out.mission_folded = r.mission_folded;
  if (typeof r.budgets_hidden === "boolean") out.budgets_hidden = r.budgets_hidden;
  if (typeof r.engine_how_open === "boolean") out.engine_how_open = r.engine_how_open;
  // Which rail panel to reopen on. A closed set, so nothing a hand-edited
  // state file contains can reach the DOM.
  //
  // THIS LIST HAD FALLEN BEHIND THE RAIL: chats, butler and skills were all
  // real panels and none of them was here, so choosing one and reloading
  // silently landed you on whatever the last *listed* panel had been. The
  // §4.2d class — a value the UI sends and the server has never heard of is
  // dropped without a word, and the setting "appears to save". "files" is the
  // legacy alias selectPanel still maps to "work".
  //
  // v12.75 (review g1 S11): it had fallen behind again. DEPLOY, GUIDE and LIBRARY are rail panels (PANEL_TITLE in
  // prompit_ui_rail.js, the rail's buttons in index.html) and were not here, so a reload on one landed on PROJECTS. The
  // list is now those nine plus the two old keys selectPanel maps ("files", "butler"). "queue" was never a panel (an old
  // task view's name; selectPanel fell back to "work" for it) and is gone.
  const rail = str(r.rail, 24);
  if (rail && ["chats", "work", "files", "butler", "skills", "library", "rules", "set", "deploy", "guide", "credits"].includes(rail)) {
    out.rail = rail;
  }
  const rt = str(r.right_tab, 24);
  if (rt && ["shell", "resources", "files"].includes(rt)) out.right_tab = rt;
  const view = str(r.view, 12);
  if (view === "desktop" || view === "promport") out.view = view;
  // Promport layout: at most 200 buildings, cells clamped to a 64x64 grid,
  // keys pinned to the three shapes the scene makes. Anything else is dropped
  // rather than stored, the way every other field here is whitelisted.
  if (r.promport_layout && typeof r.promport_layout === "object") {
    const lay: Record<string, { x: number; y: number; r?: 1 }> = {};
    let n = 0;
    for (const [k, v] of Object.entries(r.promport_layout as Record<string, unknown>)) {
      if (n >= 200) break;
      if (!/^[fps]:.{1,200}$/.test(k) || !v || typeof v !== "object") continue;
      const x = int((v as Record<string, unknown>).x, 0, 63), y = int((v as Record<string, unknown>).y, 0, 63);
      if (x === undefined || y === undefined) continue;
      // The facing (v11.95) is exactly 1 or absent; nothing else is kept.
      lay[k] = (v as Record<string, unknown>).r === 1 ? { x, y, r: 1 } : { x, y }; n++;
    }
    out.promport_layout = lay;
  }
  // Promport music: one of three words. (The painted terrain it replaced in
  // v11.44 is no longer a field, so a stored one is dropped on the next read.)
  const music = str(r.promport_music, 16);
  if (music === "off" || music === "upbeat" || music === "melancholic") out.promport_music = music;
  const vol = int(r.promport_volume, 0, 100);
  if (vol !== undefined) out.promport_volume = vol;
  const split = int(r.promport_split, 25, 75);
  if (split !== undefined) out.promport_split = split;
  const hour = str(r.promport_time, 12);
  if (hour === "clock" || hour === "dawn" || hour === "day" || hour === "sunset" || hour === "night") out.promport_time = hour;
  // v12.45: the theme, one of two words; anything else is dropped, so nothing a hand-edited state file holds reaches the page.
  const theme = str(r.theme, 8);
  if (theme === "void" || theme === "neutral") out.theme = theme;
  // v12.75: the roster's order. Names only, each once, bounded; a name that is no project any more is simply not drawn.
  if (Array.isArray(r.prop_order)) {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const v of r.prop_order) {
      if (names.length >= PROP_ORDER_MAX) break;
      if (typeof v !== "string" || !v || v.length > 200 || seen.has(v)) continue;
      seen.add(v); names.push(v);
    }
    out.prop_order = names;
  }
  return out;
}

/** The Prop desk's views a folder may remember (v12.55: TASKS replaced three of them). A closed list,
 *  and the page's switch must hold the same ones: a view the page can choose and this cannot keep is
 *  forgotten on the next read (§4.2 #16). A test reads the page for them. */
export const PROP_VIEWS: readonly string[] = ["tasks", "done", "chat", "support", "issues", "setup"];
/** What TASKS replaced. Still read, never written again. */
export const PROP_OLD_TASK_VIEWS: readonly string[] = ["active", "now", "queue"];

export function sanitizeProjectPrefs(raw: unknown): ProjectPrefs {
  const r = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  const int = (v: unknown, lo: number, hi: number, step = 1) => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return undefined;
    const clamped = Math.min(Math.max(n, lo), hi);
    return step > 1 ? Math.max(lo, Math.round(clamped / step) * step) : clamped;
  };
  const out: ProjectPrefs = {};
  if (typeof r.trusted === "boolean") out.trusted = r.trusted;
  const prov = typeof r.provider === "string" ? r.provider : "";
  if (KEPT_PROVIDERS.includes(prov)) out.provider = prov;
  const mode = typeof r.mode === "string" ? r.mode : "";
  // Stored values: the mode ids stay "oneshot", "loop", "butler" and "cli" (Pep, Pump, Prop, CLI) since the v12.65 rename.
  if (["oneshot", "loop", "butler", "cli"].includes(mode)) out.mode = mode;
  // The lists a folder appears in (v11.94): a closed set, each once, in a fixed
  // order, so nothing a hand-edited state file holds reaches the page.
  if (Array.isArray(r.lists)) {
    const lists = ["oneshot", "loop", "cli"].filter((m) => (r.lists as unknown[]).includes(m));
    if (lists.length) out.lists = lists;
  }
  // Which of the Prop desk's views this project was last left on. A closed
  // set, so nothing a hand-edited state file contains can reach the DOM.
  const bv = typeof r.butler_view === "string" ? r.butler_view : "";
  // v12.30: and SUPPORT. A view the page can choose and this list cannot keep is forgotten on the
  // next read (§4.2 #16), which is what the review of v12.30 caught before it shipped.
  // v12.55: ACTIVE TASKS, CURRENT TASK and QUEUED TASKS became one view, TASKS. A stored one of the
  // three is kept AS that view, so a folder left on its queue opens on the page the queue is now on.
  if (PROP_OLD_TASK_VIEWS.includes(bv)) out.butler_view = "tasks";
  else if (PROP_VIEWS.includes(bv)) out.butler_view = bv;
  const mins = int(r.loop_minutes, 1, 1440);
  if (mins !== undefined) out.loop_minutes = mins;
  const cyc = int(r.loop_cycles, 1, 500);
  if (cyc !== undefined) out.loop_cycles = cyc;
  const tok = int(r.loop_tokens, 1024, 20_971_520, 1024);
  if (tok !== undefined) out.loop_tokens = tok;
  const ho = int(r.handoff_tokens, LOOP_HANDOFF_FLOOR, 1_048_576, 1024);
  if (ho !== undefined) out.handoff_tokens = ho;
  if (typeof r.handoff_auto === "boolean") out.handoff_auto = r.handoff_auto;
  // A face from the closed set, the same one Props use. AVATARS is declared
  // far below; that is safe only because this runs on a POST and never while
  // the state file loads at module init (the loader keeps project_prefs raw).
  if (typeof r.avatar === "string" && AVATARS.some((a) => a.id === r.avatar)) out.avatar = r.avatar;
  if (typeof r.ink === "string" && (AVATAR_INKS as readonly string[]).includes(r.ink)) out.ink = r.ink;
  const cli = typeof r.cli === "string" ? r.cli : "";
  // `agy` (Antigravity) replaced the Gemini CLI shortcut on 23 November 2026. A stored `gemini` is still kept: it is
  // read as Google's entry and only becomes `agy` when the operator next picks it.
  if (["claude", "codex", "agy", "gemini", "grok"].includes(cli)) out.cli = cli;
  return out;
}

export interface State {
  projects: Record<string, string>;
  open_projects: string[];
  last_active: string | null;
  /** Full path to llama-server, when auto-detection needs help. */
  llama_binary?: string | null;
  /** The engine Download (updates step 3): the catalog build (prompit_enginecatalog.ts) whose llama-server PROMPIT set as
   *  the engine path, so its type is known. Null when the path was set by hand. */
  llama_build?: { id: string } | null;
  /** Unbiased Strata (Linux): the front end's full path (`unbiased-strata`), the engine's (`strata-poly` and the like), and
   *  the engine's own options as typed, checked at every launch by strataOptionsCheck in prompit_engine.ts. Not searched
   *  for: Strata runs only from paths the operator set. */
  strata_frontend?: string | null;
  strata_engine?: string | null;
  strata_options?: string | null;
  /** v12.115: Pro-Strata's own tuning, set on the ENGINE panel: EXPERT SKIP (`--tail-skip`, 0 off), CACHE BIAS
   *  (`--cache-bias`, 0 off) and VRAM RESERVE (`--vram-reserve-mib`). Null is Auto: PROMPIT's measured value for the
   *  model's type, or the engine's own (strataTuneFor in prompit_engine.ts). Each flag has this one owner: the engine
   *  options refuse it, and a stored options line that carried it has it moved here when read (strataTuneFromOptions). */
  strata_skip?: number | null;
  strata_bias?: number | null;
  strata_reserve?: number | null;
  /** Next version: RAM CACHE on the ENGINE panel, the GiB of the most used experts Pro-Strata keeps in RAM for a model it
   *  runs with strata (Qwen3.8 Flash-Next) when that model's experts are read from the disk: the front end's
   *  `--resident-budget-gib`, 0 none. Null is Auto: nothing passed, the front end's own (2 GiB in builds from 21
   *  November 2026). The same one owner as the three above. */
  strata_ram?: number | null;
  /** PARALLEL SLOTS on the ENGINE panel: concurrent slots for Pro-Strata (`--batch N`, 0 = off / solo, 2..32 slots).
   *  Null or 0 is off (1 solo slot), independent of SUBAGENTS. */
  strata_batch?: number | null;
  /** BATCH MTP on the ENGINE panel: optional `--batch-mtp` for `strata` models with MTP when PARALLEL SLOTS >= 2.
   *  Null / false is off (default). Never passed to `strata-poly`. */
  strata_batch_mtp?: boolean | null;
  /** Next version, vLLM (Linux): the `vllm` program's full path (normally inside a virtual environment), the folder that
   *  holds its model folders, and its options as typed, checked at SAVE and at every launch (vllmOptionsCheck in
   *  prompit_engine.ts). Never searched for. `vllm_parsers`: the tool-call and reasoning parser picked for each model
   *  folder, by its name, kept RAW here and checked against vLLM's own names wherever it is read (vllmParsersOf). */
  vllm_program?: string | null;
  vllm_models_dir?: string | null;
  vllm_options?: string | null;
  vllm_parsers?: Record<string, { tool: string; reasoning: string }>;
  /** v12.72: full path to sd-cli (stable-diffusion.cpp), when auto-detection needs help. */
  sd_binary?: string | null;
  /** v12.73: the image model's settings, the engine settings' IMAGE type (ImageOpts): what Pump and Prop make pictures
   *  with, and what the built-in profile "Pictures" is. Kept RAW and sanitised at every read (imageSetup in
   *  prompit_profiles.ts, by sanitizeImageOpts, which sits above this file), as engine_profiles is. Absent: no image
   *  model is set up, so no run is offered the image tool. */
  image_setup?: unknown;
  /** v12.73: true only when the operator unticked "Pump and Prop may make pictures" under IMAGE. Absent: they may, once
   *  the image model is set up (the operator, 26 October 2026: setting it up is the yes). */
  images_off?: boolean;
  /** v12.73: the names v12.72's image profiles had. Each now means "Pictures", so a task, schedule or Prop that named one
   *  still resolves; nothing else reads them. */
  image_aliases?: string[];
  /** v12.85: the video model's settings, the engine settings' VDO type (VideoOpts): what Pump and Prop make videos with,
   *  and what the built-in profile "Videos" is. Kept RAW and sanitised at every read (videoDraft in prompit_profiles.ts,
   *  by sanitizeVideoDraft), as image_setup is. Absent: no video model is set up, so no run is offered the video tool. */
  video_setup?: unknown;
  /** v12.85: true only when the operator unticked "Pump and Prop may make videos" under VDO. Absent: they may, once the
   *  video model is set up, as for pictures. */
  videos_off?: boolean;
  /** AUD: the audio model's settings, the engine settings' AUD type (AudioOpts): what transcribes an audio file, the
   *  microphone's words in the composer, and Pump's and Prop's transcribe tool. Kept RAW and sanitised at every read
   *  (audioDraft in prompit_audio.ts, by sanitizeAudioDraft), as image_setup is. Absent: no audio model is set up. */
  audio_setup?: unknown;
  /** AUD: true only when the operator unticked "Pump and Prop may transcribe" under AUD. Absent: they may, once the
   *  audio model is set up, as images_off is for pictures. */
  audio_off?: boolean;
  /** AUD: true only when the operator unticked "Pump and Prop may make speech" under AUD. Absent: they may, once the
   *  audio model is set up and its encoder can speak, as images_off, videos_off and audio_off are. */
  speech_off?: boolean;
  /** v12.76: the decision model's settings, the engine settings' DCN type (DecisionSetup). Kept RAW and sanitised at every
   *  read (decisionSetup in prompit_decision.ts, by sanitizeDecisionSetup, which sits above this file), as image_setup is.
   *  Absent: no decision model is set up, so nothing is routed. */
  decision_setup?: unknown;
  /** EMB: the embedding model's settings, the engine settings' EMB type (EmbedOpts): what indexes projects, PROMPIT's
   *  memory and the operator's extra folders, and answers Pump's and Prop's `meaning` searches and a run's recall. Kept
   *  RAW and sanitised at every read (embedDraft in prompit_embed.ts, by sanitizeEmbedDraft), as audio_setup is. Absent:
   *  no embedding model is set up. */
  embed_setup?: unknown;
  /** EMB: true only when the operator unticked "Pump and Prop may search by meaning" under EMB. Absent: they may, once
   *  the embedding model is set up, as audio_off is for transcripts. */
  embed_off?: boolean;
  /** Where .gguf files live. */
  models_dir?: string | null;
  /** The OS process id of the last engine PROMPIT started. Kept so that a LATER
   *  PROMPIT can name the exact process still holding the port: closing the
   *  console window with the X fires none of the shutdown handlers, and the
   *  engine is orphaned still listening. Without this, "port is already in use"
   *  is a dead end. */
  llama_pid?: number | null;
  /** Which port the local engine listens on. llama.cpp's own default has been
   *  8080 for years, but the project has announced it will become 9931 — and a
   *  hardcoded constant would then look exactly like a broken PROMPIT. Null means
   *  "use the shipped default". */
  llama_port?: number | null;
  /** Last model + launch settings, so PROMPIT can bring it back up on its own.
   *  Written only after the engine has actually ANSWERED — a model that cannot
   *  load must not be auto-started for ever. */
  llama_opts?: LlamaOpts | null;
  /** The signing key this install trusted on its first signed start (v11.14).
   *  Compared at every start; a different key refuses unless --accept-new-key. */
  signing_fingerprint?: string | null;
  /** The operator's own SEALING key (v11.96), pinned the first time it is made
   *  or adopted. A shipped install is pinned to its publisher's release key,
   *  which its user will never hold, so seals need a key of the user's own.
   *  When set it is the ONLY key a seal is checked against (`sealPin`). */
  seal_fingerprint?: string | null;
  /** Where the DEPLOY panel (v11.17) keeps Gotify and the courier. Absolute
   *  paths; defaults are C:\Gotify and a PROMPIT-courier folder beside the
   *  install. */
  /** `key_dir` (v11.23): where the operator keeps the signing key, so the
   *  DEPLOY sign button reads it there instead of demanding it back beside
   *  the server. The key file itself is never copied by this. */
  deploy?: { gotify_dir?: string; courier_dir?: string; key_dir?: string } | null;
  /** Prop connectors (v12.6): which ones are on, the destinations by
   *  nickname, and which projects may use which. No secret is ever here: a
   *  webhook address lives only in the courier's own courier.json, which
   *  PROMPIT never reads. Grants are keyed by chatKey (the project's real
   *  folder), never by its display name. */
  connectors?: ConnectorsState | null;
  /** Named engine profiles a Prop task or schedule may ask for (v11.19).
   *  In the STATE file, never in a project: a profile names a model file and
   *  a budget, which is exactly what a model must not be able to edit. */
  engine_profiles?: EngineProfile[] | null;
  /**
   * What the operator last DIALLED IN, whether or not it ever started.
   *
   * Deliberately separate from `llama_opts`. Restoring the sliders and deciding
   * what to auto-launch are two different questions, and merging them would
   * either lose the settings of an engine that was never started or resurrect a
   * configuration that crashes on load.
   */
  ui_opts?: LlamaOpts | null;
  sampling?: SamplingPrefs | null;
  /** The scale `sampling` and the profiles' efforts are on (v12.58, `EFFORT_SCALE`). Absent in a file from before. */
  effort_scale?: number;
  /** v12.75: the profiles' load modes were set to auto once (`PROFILE_LOAD_STAMP`). Absent in a file from before. */
  profile_load?: number;
  /** A saved CRITICAL PASSES of 2 was set to 0 once (`CRITICAL_PASSES_STAMP`, criticalPassesResetOf). Absent in a file
   *  from before. */
  critical_passes_reset?: number;
  ui?: UiPrefs | null;
  project_prefs?: Record<string, ProjectPrefs> | null;
  /** When each project was last opened, so RECENT can be ordered by use and
   *  say when. A project registered before this field existed simply has no
   *  entry, and the row shows no time rather than a guessed one. */
  project_opened?: Record<string, number> | null;
  /** The folder chats go to when none was chosen (v11.49): ONE registered
   *  project under the operator's Documents, with a subfolder per chat for
   *  the files that chat writes. Stored as the REGISTERED NAME, so the
   *  ordinary registry stays the single owner of the path. Null until first
   *  use: an install whose operator always opens a folder never grows one. */
  chats_home?: string | null;
  /** AUTO sizing: let llama.cpp's own --fit choose CTX and GPU LAYERS against
   *  the measured device, instead of forcing the sliders' values. Null means
   *  "never chosen": it resolves to ON for a fresh install and OFF where saved
   *  manual opts already exist, so nobody's working setup changes under them. */
  /** VRAM headroom --fit must leave free, in MiB. The operator's "1 GB reserve
   *  for the system" requirement, passed straight through as --fit-target. */
  /** What a real launch of this exact configuration actually cost on the card,
   *  so the fit line can report a measurement instead of arithmetic. */
  /** v12.66: `mtp` is set (true) only for a load started with MTP, which costs the card about a
   *  gigabyte more, so a measurement is never reused for the other setting (lastFitFor). */
  /** v12.67: `kv` (the cache the launch line asked for), `mmproj` (the vision file, absent without
   *  one), `visionCpu` (its encoder ran on the CPU), `sharedMib` (what Windows put in system RAM, read
   *  from the engine's own counters; Windows only) and `spilled` (loadSpilled). A record without `kv`
   *  is from before v12.67 and matches nothing (lastFitRecord). */
  /** v12.69 (W2): `smallBatch`, this load ran --ubatch-size 256 because the last load of these settings spilled. */
  last_fit?: { model: string; ctx: number; ngl: number; usedMib: number; mtp?: boolean; kv?: KvChoice; mmproj?: string; visionCpu?: boolean; sharedMib?: number; spilled?: boolean; smallBatch?: boolean } | null;
  /** v12.34: the engine's last loads, newest first, each timed with the settings it loaded with. */
  engine_loads?: EngineLoad[];
  /** Free device memory the engine last reported at launch, in MiB. Feeds the
   *  model picker's "will it fit" verdicts; null until an engine has said. */
  free_vram_mib?: number | null;
  /** v12.69: when STOP ALL paused the support cache's automatic answers (ms), until the operator resumes them in SUPPORT.
   *  Kept here so a restart does not quietly lift what the operator stopped. Null or absent: not paused. */
  support_auto_paused?: number | null;
  /** SUBAGENTS: PROMPIT may digest oversized material through a scoped side-call
   *  to the same engine instead of a heuristic outline. Off by default — each
   *  digest costs a full extra generation. */
  subagents?: boolean | null;
  /** The two memory savers, passed whenever they are on (v12.67: VERIFY ENGINE FEATURES went; it
   *  guarded against a driver fault an older llama.cpp build showed). KV QUANT also needs flash
   *  attention. A GPU fault while one is on the launch line switches it off (noteDeviceFault).
   *  Next version: KV QUANT is one of four choices (KV_CHOICES), "f16" being off; read it with kvChoiceOf. */
  kv_quant?: KvChoice | null;
  cache_reuse?: boolean | null;
  /** Next version: KEEP THINKING. A Pump step's reasoning is sent back with its reply on later steps, where the loaded
   *  template keeps earlier thinking (llama.cpp's chat_template_caps.supports_preserve_reasoning), so the engine's prompt
   *  cache matches the whole reply. Off by default: kept thinking fills the window, and cycles hand off sooner. */
  keep_thinking?: boolean | null;
  /** v12.67: the GPU fault that last switched a memory saver off (noteDeviceFault): when, the
   *  driver's own line, which. Shown in ⚙ until one of them is switched on again. */
  saver_fault?: SaverFault | null;
  /** The morning report (v12.64): the local time it goes at ("HH:MM", "" for off), the local day it last went (or was
   *  set after that day's time, so the first one comes the next day), and when it last went, which starts the next
   *  one's counts. */
  report?: ReportState | null;
  /** UPDATES' Check for updates (updates step 2): the daily check and what the last check found. Only when set, so an
   *  install that never checks keeps a state file with no new field in it. Read back by sanitizeUpdateRepo. */
  update_repo?: UpdateRepoState;
}

export interface ReportState { at: string; day: string; last: number }

/** Check for updates (updates step 2): the daily check (off by default, at a local "HH:MM", 00:00 by default), when a
 *  check was last tried and last answered, the newer full release it found ("vN.N[.N]"), and whether the operator
 *  allowed the connection. */
export interface UpdateRepoState { daily: boolean; at: string; tried: number; checked: number; found: string | null; consent: boolean }
/** The stored value read strictly: anything unreadable reads as off, never, none or not allowed. The daily check reads as
 *  off without the operator's allow, whatever the file says. Pure. */
export function sanitizeUpdateRepo(raw: unknown): UpdateRepoState {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const ms = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0;
  const consent = o.consent === true;
  return {
    daily: consent && o.daily === true,
    at: isReportTime(o.at) ? o.at : "00:00",
    tried: ms(o.tried),
    checked: ms(o.checked),
    found: typeof o.found === "string" && /^v\d{1,6}\.\d{1,6}(?:\.\d{1,6})?$/.test(o.found) ? o.found : null,
    consent,
  };
}

const REPORT_AT_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Whether a string is a report time ("HH:MM", 24-hour). */
export function isReportTime(s: unknown): s is string { return typeof s === "string" && REPORT_AT_RE.test(s); }
/** A stored report setting, or null when it is not one: a time of day, a day stamp, a moment. */
export function sanitizeReportState(raw: unknown): ReportState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const at = isReportTime(o.at) ? o.at : "";
  const day = typeof o.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.day) ? o.day : "";
  const last = typeof o.last === "number" && Number.isSafeInteger(o.last) && o.last > 0 ? o.last : 0;
  return at || day || last ? { at, day, last } : null;
}

/* v12.67: the per-machine verify verdicts (`engine_verified`, VERIFY_GROUPS, verifiedOk) went with
   VERIFY ENGINE FEATURES. A state file that still holds them loses them at the next save: the
   loader lists its fields. */

/* --- KV QUANT's choices (next version) -------------------------------------------------------------------------------
 *
 * KV QUANT was a yes or no (q8_0 or f16). It offers four: f16, q8_0, q4_0, and K q8_0 with V q4_0. This table is the one
 * place that says what a choice is: the K and V types the launch line passes, the bytes a cached number takes, and the
 * words every record and line says it with. llama.cpp b11977 takes both types apart (--cache-type-k, --cache-type-v);
 * q8_0 and q4_0 store blocks of 32 numbers, 34 and 18 bytes each (one scale of 2 bytes, then 1 byte or half a byte a
 * number). Some models refuse K and V of different types (FATAL_LOAD_PATTERNS says what to pick). */
export type KvType = "f16" | "q8_0" | "q4_0";
export type KvChoice = "f16" | "q8_0" | "q4_0" | "q8_0/q4_0";
export const KV_TYPE_BYTES: Readonly<Record<KvType, number>> = { f16: 2, q8_0: 34 / 32, q4_0: 18 / 32 };
export const KV_CHOICES: Readonly<Record<KvChoice, { k: KvType; v: KvType; words: string }>> = {
  "f16": { k: "f16", v: "f16", words: "f16" },
  "q8_0": { k: "q8_0", v: "q8_0", words: "q8_0" },
  "q4_0": { k: "q4_0", v: "q4_0", words: "q4_0" },
  "q8_0/q4_0": { k: "q8_0", v: "q4_0", words: "K q8_0, V q4_0" },
};
/** Whether a value is one of the four choices' names. Pure. */
export function isKvChoice(v: unknown): v is KvChoice {
  return typeof v === "string" && Object.hasOwn(KV_CHOICES, v);
}
/** A stored or sent KV QUANT as a choice: a name as it is; a state file's yes from before as q8_0 and its no as f16;
 *  anything else as f16. Pure. */
export function kvChoiceOf(v: unknown): KvChoice {
  return isKvChoice(v) ? v : v === true ? "q8_0" : "f16";
}
/** The choice whose K and V types these are, or null for a pair no choice has. Pure. */
export function kvChoiceFor(k: string, v: string): KvChoice | null {
  for (const [name, c] of Object.entries(KV_CHOICES) as [KvChoice, (typeof KV_CHOICES)[KvChoice]][]) if (c.k === k && c.v === v) return name;
  return null;
}
/** A record's cache as read back: one of the four names (a record from before this version holds "q8_0" or "f16",
 *  which still are), otherwise absent. Pure. */
export function kvRecordOf(v: unknown): KvChoice | undefined {
  return isKvChoice(v) ? v : undefined;
}

export interface SaverFault { at: string; line: string; off: ("kv_quant" | "cache_reuse")[] }
/** A stored saver fault, or null when it is not one: a time, the driver's line (capped), and only the
 *  two savers' names. Pure. */
export function sanitizeSaverFault(raw: unknown): SaverFault | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const off = Array.isArray(o.off) ? o.off.filter((g): g is "kv_quant" | "cache_reuse" => g === "kv_quant" || g === "cache_reuse") : [];
  if (typeof o.at !== "string" || !off.length) return null;
  return { at: o.at.slice(0, 40), line: typeof o.line === "string" ? o.line.slice(0, 200) : "", off: [...new Set(off)] };
}

/** Only real timestamps, only for projects that still exist. */
export function sanitizeOpened(raw: unknown, projects: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!(k in projects)) continue;
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out[k] = n;
    }
  }
  return out;
}

export let stateIsReadOnly = false;
/** v12.69 (B26): why, when the state file could not be read at start (never set by the test hold). Every save is still
 *  refused, which is what keeps one bad byte from deleting every registered project; what changed is that it is said:
 *  in an alert at the first refused save, and to every page that connects (stateReadOnlyNotice). */
export let stateReadOnlyWhy: string | null = null;
let stateDropSaid = false;
export function stateReadOnlyNotice(): string | null {
  return stateReadOnlyWhy
    ? `Settings are NOT being saved this session: ${stateReadOnlyWhy}. PROMPIT will not write over that file. Fix or move it, then restart PROMPIT.`
    : null;
}
/** The suite holds the state file still while a test changes a pin in memory
 *  (v11.96): a run interrupted mid-test must never leave a made-up pin on
 *  disk, where the next signed start would refuse it. Answers the previous
 *  setting so the test puts it back. Nothing in the app calls it. */
export function holdStateFileForTest(hold: boolean): boolean { const was = stateIsReadOnly; stateIsReadOnly = hold; return was; }

export let STATE: State | null = null;

/* --------------------------- state ownership ---------------------------
 *
 * prompit_state.json has ONE legitimate writer: the PROMPIT that is actually
 * serving. This week proved the alternative: an agent launched a second
 * server from this folder and a probe imported this module with --allow-all,
 * and each wrote the state file under the live server — which is the
 * registry-self-clearing mystery, solved. The rule now: the process that
 * BOUND the app port owns the file; any other process refuses to write it,
 * loudly, instead of corrupting it silently.
 *
 * Mechanics: the server writes a lock ({pid, port}) once its listener is up.
 * A non-owner process, on its FIRST write attempt, reads the lock and tries
 * to bind that port itself: AddrInUse means the owner is alive, so refuse; a
 * successful bind means the lock is stale, so it is removed and this process
 * may write (the unit suite alone on the machine keeps working; the unit
 * suite beside a live server now fails loudly instead of reconfiguring the
 * app, which upgrades §4.2 #9 from a warning to a wall). The probe is cached:
 * one bind test per process, not one per write.
 */
export const STATE_LOCK = STATE_FILE + ".owner";

export let stateOwner = false;

export let ownershipProbed = false;

export let foreignOwnerReason: string | null = null;

/** The port named by the lock, or null when there is no readable lock. */
export function lockedOwnerPort(): number | null {
  try {
    const lock = JSON.parse(Deno.readTextFileSync(STATE_LOCK)) as Record<string, unknown>;
    const port = Number(lock.port);
    return (Number.isInteger(port) && port > 0 && port < 65536) ? port : null;
  } catch { return null; } // no lock, or unreadable: nobody owns it
}

/**
 * Is the server named by the lock still listening? The port IS the ownership
 * test, so binding it is the whole question. A bind that SUCCEEDS means the
 * lock is stale (a crash, a kill) and it is cleared on the way out.
 */
export function ownerAliveOn(port: number): boolean {
  try {
    const l = Deno.listen({ hostname: HOST, port });
    l.close();
    try { Deno.removeSync(STATE_LOCK); } catch { /* read-only fs, fine */ }
    return false;
  } catch {
    // AddrInUse — the owner is alive. (A NotCapable from a process with no
    // net permission lands here too, deliberately: a process that cannot
    // PROVE it is alone does not get to write the live server's state.)
    return true;
  }
}

/** Why a process holding `port` may not own the state file, or null. */
export function ownerRefusal(port: number): string {
  return `${baseName(STATE_FILE)} belongs to the PROMPIT serving on port ${port}. This process refuses to write it; stop that server first if this write is really intended.`;
}

/** Alerts raised BEFORE this process knows whether it owns the install
 *  (v11.35 review, MEDIUM). startPropScheduler() alerts and heartbeats
 *  ahead of Deno.serve's onListen, and foreignStateOwner() answers "not
 *  foreign" for a folder with no live lock - so two servers started
 *  together from one folder on different ports could BOTH pass the gate
 *  before either had claimed, and both append to the shared chain. While
 *  this is an array the stream is closed; claimStateOwnership releases it
 *  through the same guard every later alert meets. null = not holding
 *  (tests, --doctor, any process that never serves). */
export let alertsHeldForClaim: { kind: string; project: string; detail: string; severity: AlertSeverity; extra?: AlertExtra }[] | null = null;

export const ALERTS_HELD_MAX = 200;

export function holdAlertsUntilClaimed(): void { alertsHeldForClaim = []; }

/** Replay what was held, now that ownership is decided; a foreign process
 *  sees each one refused by the gate rather than written. */
export function releaseHeldAlerts(): number {
  const held = alertsHeldForClaim;
  alertsHeldForClaim = null;
  if (!held) return 0;
  for (const a of held) appendAlert(a.kind, a.project, a.detail, a.severity, a.extra);
  return held.length;
}

/** Called by the server once Deno.serve has the port. */
export function claimStateOwnership(): void {
  // PROBE BEFORE CLAIMING (v11.30). This used to set the flag unconditionally
  // and stamp its own pid over whatever lock was there, which made `--port` a
  // way around the very guard that shipped beside it: a SECOND server started
  // from this same folder on another port bound its port fine, declared itself
  // the owner, and both processes then wrote prompit_state.json — two writers
  // on one file, which is the registry-wipe this guard exists to stop, arrived
  // at through the front door.
  //
  // A lock naming OUR port is ours: either our own previous run (a crash left
  // it behind) or nothing at all, since we are the process holding that port.
  const locked = lockedOwnerPort();
  if (locked !== null && locked !== PORT && ownerAliveOn(locked)) {
    stateOwner = false;
    ownershipProbed = true;
    foreignOwnerReason = ownerRefusal(locked);
    console.error(`[prompit] this server does NOT own ${baseName(STATE_FILE)}: ${foreignOwnerReason}`);
    console.error(`[prompit] it will run normally and keep its settings in memory only.`);
    releaseHeldAlerts();   // each one meets the gate above and is refused, loudly
    return;
  }
  stateOwner = true;
  ownershipProbed = true;
  foreignOwnerReason = null;
  try {
    // `started` is the PROCESS's launch instant, not the moment this callback
    // ran (v11.35 review, HIGH). deploy/watchdog.ps1 compares it with the
    // candidate pid's own StartTime inside a 120 s window to tell a hung
    // PROMPIT from a recycled pid. Stamped at port bind it measured boot
    // latency instead - transpile, the integrity hash, FFI - and an instance
    // that took longer than the window was "not this PROMPIT" for the rest
    // of its life, so a genuine hang later took the DEAD branch and, with
    // -Restart, a second instance failed on AddrInUse beside the hung one.
    // performance.timeOrigin is the runtime's own start: measured 43 ms
    // after the Windows process StartTime on this machine.
    writeFileAtomic(STATE_LOCK, JSON.stringify({ pid: Deno.pid, port: PORT, started: new Date(performance.timeOrigin).toISOString() }));
  } catch { /* a missing lock only weakens the guard for OTHER processes */ }
  releaseHeldAlerts();
}

/** Why this process may not write the state, or null when it may. */
export function foreignStateOwner(): string | null {
  if (stateOwner) return null;
  if (ownershipProbed) return foreignOwnerReason;
  ownershipProbed = true;
  foreignOwnerReason = null;
  const port = lockedOwnerPort();
  if (port !== null && ownerAliveOn(port)) foreignOwnerReason = ownerRefusal(port);
  return foreignOwnerReason;
}

/** Test hook: forget the cached probe so ownership can be re-decided. */
export function resetStateOwnershipForTest(): void {
  stateOwner = false;
  ownershipProbed = false;
  foreignOwnerReason = null;
}

export function readStateFromDisk(): State {
  if (exists(STATE_FILE)) {
    try {
      const data = JSON.parse(Deno.readTextFileSync(STATE_FILE));
      const projects: Record<string, string> = (data.projects && typeof data.projects === "object") ? data.projects : {};
      let open: string[] = Array.isArray(data.open_projects) ? data.open_projects.filter((n: unknown) => typeof n === "string") : [];
      let last: string | null = typeof data.last_active === "string" ? data.last_active : null;
      if (open.length === 0 && typeof data.active_project === "string" && data.active_project) {
        open = [data.active_project]; last = data.active_project; // legacy migration
      }
      open = open.filter((n) => n in projects);
      if (last && !(last in projects)) last = open.length ? open[0] : null;
      // v12.58: a file from before HIGH and XHIGH were two steps has its stored top step carried over.
      // CRITICAL PASSES opt-in (8 December 2026): and a file from before has a saved 2 set to 0, once, in ENGINE settings
      // and in each profile (criticalPassesResetOf); said at the start by noteCriticalPassesReset (prompit_api.ts).
      const efx = criticalPassesResetOf(data, effortScaleOf(data));
      criticalPassesReset = efx.reset.settings || efx.reset.profiles.length ? efx.reset : null;
      return {
        projects, open_projects: open, last_active: last,
        llama_binary: typeof data.llama_binary === "string" ? data.llama_binary : null,
        llama_build: data.llama_build && typeof data.llama_build === "object" && typeof data.llama_build.id === "string" && /^llama\.cpp-b\d{3,6}-(windows|linux)-(nvidia|vulkan|cpu)$/.test(data.llama_build.id) ? { id: data.llama_build.id } : null,
        strata_frontend: typeof data.strata_frontend === "string" ? data.strata_frontend : null,
        strata_engine: typeof data.strata_engine === "string" ? data.strata_engine : null,
        // v12.115: the Pro-Strata settings, and an options line from before them handed over (strataTuneFromOptions).
        // Only for strata-poly (strataReadsGguf's rule): PROMPIT passes these to no other engine, whose options keep them.
        ...(() => {
          const opts = typeof data.strata_options === "string" ? data.strata_options.slice(0, 2000) : null;
          const tune: StrataTune = {
            skip: strataTuneValue("skip", data.strata_skip),
            bias: strataTuneValue("bias", data.strata_bias),
            reserve: strataTuneValue("reserve", data.strata_reserve),
            ram: strataTuneValue("ram", data.strata_ram),
            batch: strataTuneValue("batch", data.strata_batch),
            batchMtp: strataBatchMtpValue(data.strata_batch_mtp),
          };
          const poly = typeof data.strata_engine === "string" && programName(data.strata_engine) === "strata-poly";
          const t = poly ? strataTuneFromOptions(opts, tune) : { options: opts, tune };
          return { strata_options: t.options, strata_skip: t.tune.skip, strata_bias: t.tune.bias, strata_reserve: t.tune.reserve, strata_ram: t.tune.ram, strata_batch: t.tune.batch ?? null, strata_batch_mtp: t.tune.batchMtp ?? null };
        })(),
        vllm_program: typeof data.vllm_program === "string" ? data.vllm_program : null,
        vllm_models_dir: typeof data.vllm_models_dir === "string" ? data.vllm_models_dir : null,
        vllm_options: typeof data.vllm_options === "string" ? data.vllm_options.slice(0, 2000) : null,
        vllm_parsers: sanitizeVllmParsers(data.vllm_parsers),
        models_dir: typeof data.models_dir === "string" ? data.models_dir : null,
        // These two were WRITTEN and never read back. This loader lists every
        // field explicitly — which is the right shape, because it means a
        // corrupt file cannot inject arbitrary state — but it also means a new
        // field that is not added here is silently discarded on the next start.
        // The engine port looked like it saved and reverted to 8080 on restart.
        llama_port: typeof data.llama_port === "number" ? data.llama_port : null,
        llama_pid: typeof data.llama_pid === "number" ? data.llama_pid : null,
        llama_opts: (data.llama_opts && typeof data.llama_opts === "object") ? data.llama_opts : null,
        signing_fingerprint: typeof data.signing_fingerprint === "string" ? data.signing_fingerprint : null,
        // Only when there is one (v11.96): an install that never makes a
        // sealing key keeps a state file with no new field in it.
        ...(typeof data.seal_fingerprint === "string" && SEAL_FP_RE.test(data.seal_fingerprint) ? { seal_fingerprint: data.seal_fingerprint } : {}),
        deploy: sanitizeDeployDirs(data.deploy),
        // Only when set (v12.6), like seal_fingerprint: an install that never
        // opens Connectors keeps a state file with no new field in it.
        ...(sanitizeConnectors(data.connectors) ? { connectors: sanitizeConnectors(data.connectors) } : {}),
        // Kept as the raw array here and sanitised by engineProfiles() at
        // every read: this loader runs at module init, and the sanitiser
        // reads SAMPLING and the loop caps, which are consts declared far
        // below (a const in its TDZ is a ReferenceError, not a hoist - the
        // Sec4.5g class; found live when a restart refused its own state).
        // v12.75: and a file from before then has every profile's load mode set to auto, once (profileLoadsOf).
        engine_profiles: profileLoadsOf(efx.engine_profiles, data) as State["engine_profiles"],
        ui_opts: (data.ui_opts && typeof data.ui_opts === "object") ? data.ui_opts : null,
        sampling: efx.sampling as State["sampling"],
        effort_scale: EFFORT_SCALE,
        profile_load: PROFILE_LOAD_STAMP,
        critical_passes_reset: CRITICAL_PASSES_STAMP,
        ui: (data.ui && typeof data.ui === "object") ? sanitizeUiPrefs(data.ui) : null,
        project_prefs: dropRetiredProviders(data.project_prefs),
        // Listed explicitly, like every other field: the loader above discards
        // anything it does not name, which is what makes a corrupt file unable
        // to inject state — and what makes a forgotten field vanish on restart.
        project_opened: sanitizeOpened(data.project_opened, projects),
        // Named here like every other field, or it would be written and
        // silently discarded on the next start (§4.2 #16). Checked against
        // the registry at every read, so a name that no longer resolves
        // simply means "no home yet" rather than a broken path.
        chats_home: typeof data.chats_home === "string" ? data.chats_home : null,
        last_fit: (data.last_fit && typeof data.last_fit === "object"
          && typeof data.last_fit.model === "string"
          && Number.isFinite(data.last_fit.ctx) && Number.isFinite(data.last_fit.usedMib))
          ? { model: String(data.last_fit.model).slice(0, 200), ctx: Math.round(data.last_fit.ctx),
              ngl: Math.round(Number(data.last_fit.ngl) || 0), usedMib: Math.round(data.last_fit.usedMib),
              ...(data.last_fit.mtp === true ? { mtp: true } : {}),
              // v12.67: the cache, the vision file and where its encoder ran, and what Windows put in system RAM.
              // Next version: any of KV QUANT's four choices (a record from before holds q8_0 or f16, which still are).
              ...(kvRecordOf(data.last_fit.kv) ? { kv: kvRecordOf(data.last_fit.kv) } : {}),
              ...(typeof data.last_fit.mmproj === "string" ? { mmproj: data.last_fit.mmproj.slice(0, 200) } : {}),
              ...(data.last_fit.visionCpu === true ? { visionCpu: true } : {}),
              ...(Number.isFinite(data.last_fit.sharedMib) && data.last_fit.sharedMib >= 0 ? { sharedMib: Math.round(data.last_fit.sharedMib) } : {}),
              ...(data.last_fit.spilled === true ? { spilled: true } : {}),
              ...(data.last_fit.smallBatch === true ? { smallBatch: true } : {}) }
          : null,
        free_vram_mib: typeof data.free_vram_mib === "number" && Number.isFinite(data.free_vram_mib) && data.free_vram_mib > 0
          ? Math.round(data.free_vram_mib) : null,
        support_auto_paused: typeof data.support_auto_paused === "number" && Number.isFinite(data.support_auto_paused) && data.support_auto_paused > 0
          ? Math.round(data.support_auto_paused) : null,
        subagents: typeof data.subagents === "boolean" ? data.subagents : null,
        // Next version: one of four choices; a state file's yes from before reads as q8_0 and its no as f16.
        kv_quant: data.kv_quant === undefined || data.kv_quant === null ? null : kvChoiceOf(data.kv_quant),
        cache_reuse: typeof data.cache_reuse === "boolean" ? data.cache_reuse : null,
        keep_thinking: typeof data.keep_thinking === "boolean" ? data.keep_thinking : null,
        saver_fault: sanitizeSaverFault(data.saver_fault),
        // v12.34: named here like every other field (§4.2 #16), or the list is gone at the next start.
        engine_loads: sanitizeEngineLoads(data.engine_loads),
        // v12.64: likewise, or the report's time and day are gone at the next start (and it would go twice that day).
        report: sanitizeReportState(data.report),
        // Check for updates (updates step 2): named here (§4.2 #16), read strictly, and only when set.
        ...(data.update_repo !== undefined && data.update_repo !== null ? { update_repo: sanitizeUpdateRepo(data.update_repo) } : {}),
        // v12.72: named here like every other field (§4.2 #16), and only when set, so an install that never makes an image
        // keeps a state file with neither in it. The profile is resolved by name at every use.
        ...(typeof data.sd_binary === "string" && data.sd_binary ? { sd_binary: data.sd_binary.slice(0, 1000) } : {}),
        // v12.73: the IMAGE setup, the tick and the old names, each named here (§4.2 #16) and only when set. A v12.72
        // state's image profiles become the setup on its first read (migrateImageProfiles).
        // v12.76: the DCN setup, named here (§4.2 #16) and only when set.
        ...(data.decision_setup && typeof data.decision_setup === "object" ? { decision_setup: data.decision_setup } : {}),
        ...(() => {
          const m = migrateImageProfiles(data);
          imageMigratedFrom = m.migrated ?? null;
          return {
            ...(m.image_setup !== undefined ? { image_setup: m.image_setup } : {}),
            ...(m.image_aliases.length ? { image_aliases: m.image_aliases } : {}),
            ...(data.images_off === true || m.off ? { images_off: true } : {}),
          };
        })(),
        // v12.85: the VDO setup and its tick, named here (§4.2 #16) and only when set; sanitised at every read.
        ...(data.video_setup && typeof data.video_setup === "object" ? { video_setup: data.video_setup } : {}),
        ...(data.videos_off === true ? { videos_off: true } : {}),
        // Next version: the retired "Pump and Prop may record pages" tick (pages_record) is not kept: recording is built in.
        // AUD: the audio setup and its tick, named here (§4.2 #16) and only when set; sanitised at every read.
        ...(data.audio_setup && typeof data.audio_setup === "object" ? { audio_setup: data.audio_setup } : {}),
        ...(data.audio_off === true ? { audio_off: true } : {}),
        // AUD: "Pump and Prop may make speech", opt-out like images_off / videos_off / audio_off: kept only when unticked (true).
        ...(data.speech_off === true ? { speech_off: true } : {}),
        // EMB: likewise the embedding setup and its tick.
        ...(data.embed_setup && typeof data.embed_setup === "object" ? { embed_setup: data.embed_setup } : {}),
        ...(data.embed_off === true ? { embed_off: true } : {}),
      };
    } catch (exc) {
      // Do NOT fall through to an empty state and then save over the file — a
      // single corrupt byte would otherwise delete every registered project.
      // Nothing was changed, so nothing is said: the one-time CRITICAL PASSES change is tried again at the next start.
      criticalPassesReset = null;
      console.error(`[prompit] WARNING: ${STATE_FILE} is unreadable (${exc}). Refusing to overwrite it; this session runs with an in-memory state only.`);
      stateIsReadOnly = true;
      stateReadOnlyWhy = `${STATE_FILE} could not be read at start (${redactSecrets(String(exc)).slice(0, 200)})`;
      return { projects: {}, open_projects: [], last_active: null, llama_binary: null, models_dir: null, llama_opts: null };
    }
  }
  // A new install is on the five-step scale from its first save (v12.58): its "high" is HIGH.
  // And it never holds a saved CRITICAL PASSES of 2 that it did not pick: stamped too, so a 2 picked later is kept.
  return { critical_passes_reset: CRITICAL_PASSES_STAMP, projects: {}, open_projects: [], last_active: null, llama_binary: null, models_dir: null, llama_opts: null, effort_scale: EFFORT_SCALE, profile_load: PROFILE_LOAD_STAMP };
}

export let migrated = false;

export function state(): State {
  if (!migrated) { migrated = true; migrateFromCodit(); }
  if (!STATE) STATE = readStateFromDisk();
  return STATE;
}

/** A key fingerprint as `keyFingerprint` prints it: eight groups of four hex. */
export const SEAL_FP_RE = /^[0-9a-f]{4}(-[0-9a-f]{4}){7}$/;

/** THE key a seal is checked against (v11.96): the operator's own sealing key
 *  once there is one, else the install's signing key, as before. Exactly one
 *  key is ever trusted for seals. The rules, the tools and the shelf all ask
 *  this, so they cannot disagree about which key vouches for what. */
export function sealPin(): string | null {
  const s = state();
  return s.seal_fingerprint ?? s.signing_fingerprint ?? null;
}

/** Atomic write: temp file + rename, so a crash mid-write cannot truncate. */
export function persistState(s: State): void {
  if (stateIsReadOnly) {
    // Said once, at the first save it refuses (v12.69, B26). Not from the read itself: an alert reads the state.
    if (stateReadOnlyWhy && !stateDropSaid) {
      stateDropSaid = true;
      console.error(`[prompit] WARNING: a settings change was NOT saved: ${stateReadOnlyWhy}.`);
      try { appendAlert("state-unreadable", "", `settings are not being saved this session: ${stateReadOnlyWhy}`, "warn"); } catch { /* said on the console */ }
    }
    return;
  }
  const foreign = foreignStateOwner();
  if (foreign) {
    console.error(`[prompit] state write REFUSED: ${foreign}`);
    return;
  }
  const tmp = STATE_FILE + ".tmp";
  try {
    Deno.writeTextFileSync(tmp, JSON.stringify(s, null, 2));
    Deno.renameSync(tmp, STATE_FILE);
  } catch (exc) {
    console.error(`[prompit] WARNING: could not persist state: ${exc}`);
    try { Deno.removeSync(tmp); } catch { /* nothing to clean */ }
  }
}

/**
 * Read-modify-write against the single in-memory state. The mutator is
 * synchronous, so it cannot interleave with another request between an await
 * point and the write — which is what caused lost updates in v3.
 */
export function mutateState(fn: (s: State) => void): State {
  const s = state();
  fn(s);
  persistState(s);
  return s;
}

export function projectRoot(name: unknown): string | null {
  if (!name || typeof name !== "string") return null;
  const path = state().projects[name];
  if (path && isDir(path)) return path;
  return null;
}

/** Strip the quoting Windows "Copy as path" adds, plus any trailing separator. */
export function cleanPathInput(raw: unknown): string {
  let p = String(raw ?? "").trim();
  if (p.length >= 2 && ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'")))) {
    p = p.slice(1, -1).trim();
  }
  if (!isFilesystemRoot(p)) p = p.replace(/[\\/]+$/, "");
  return p;
}

/* --- skills ----------------------------------------------------------------
 *
 * A skill is a saved block of instructions: conventions for a language, the
 * house style for a project, a checklist. Exactly the thing an operator would
 * otherwise paste into every prompt.
 *
 * WHY IT IS NOT JUST PROMPIT.md
 * ---------------------------
 * PROMPIT.md is sent on EVERY request. A 600-token page of Godot conventions
 * therefore costs 600 tokens on every step of a loop, including the steps
 * spent editing CSS. On a 16k window that is 3.7% of everything, permanently,
 * for advice that is relevant to a fraction of the run.
 *
 * A skill costs ~15 tokens in an index and delivers its body only when the
 * model asks. That is the same trade the file ledger already makes, and it is
 * the only shape that is affordable on the small contexts this app exists for.
 *
 * THE RULES THAT MAKE IT SAFE
 * ---------------------------
 *   - ZERO COST WHEN UNUSED. No skills folder, or an empty one, means no
 *     index, no protocol text, not one token. The loop protocol is already a
 *     fifth of an 8k window; a feature nobody enabled must not grow it.
 *   - Skills are DATA, not instructions to PROMPIT. A skill cannot change the
 *     finish line, grant a write path, or lift a deny-write rule. It is text
 *     for the model, subject to every enforcement that already exists.
 *   - They live BESIDE PROMPIT, never inside a project, for the same reason
 *     transcripts do: nothing the operator writes here should end up in their
 *     git history.
 *
 * The format is deliberately the simplest thing a person can write in Notepad:
 * the FILENAME is the name, the FIRST line is the one-line description that
 * goes in the index, and everything after it is the body. No YAML to get
 * wrong, no folder-per-skill, no manifest.
 */
export const SKILLS_DIR = joinPath(SCRIPT_DIR, ".prompit_skills");

/**
 * Carry an install forward from the CODIT names.
 *
 * The app was CODIT before it was PROMPIT, and these five hold everything the
 * operator has: the project list and engine settings, every conversation, the
 * Prop queues and audit logs, the skills, and any API keys. Renaming the code
 * without moving these would look exactly like a fresh install — which is to
 * say, like losing the lot.
 *
 * Runs once, before anything reads them. It only ever moves a path when the new
 * name is ABSENT and the old one is there, so it cannot overwrite anything and
 * is safe to run on every launch for ever.
 */
export function migrateFromCodit(): void {
  const pairs: [string, string][] = [
    [joinPath(SCRIPT_DIR, "codit_state.json"), STATE_FILE],
    [joinPath(SCRIPT_DIR, ".codit_chats"), CHAT_DIR],
    [joinPath(SCRIPT_DIR, ".codit_loop"), LOOP_DIR],
    [joinPath(SCRIPT_DIR, ".codit_skills"), SKILLS_DIR],
    [joinPath(SCRIPT_DIR, "codit_secrets.json"), joinPath(SCRIPT_DIR, "prompit_secrets.json")],
  ];
  for (const [from, to] of pairs) {
    try {
      if (!existsPath(from) || existsPath(to)) continue;
      Deno.renameSync(from, to);
      console.error(`[prompit] carried ${from.split(/[\\/]/).pop()} forward to ${to.split(/[\\/]/).pop()}`);
    } catch (e) {
      // Never fatal. A failure here means the old data is still where it was,
      // which is recoverable; refusing to start is not.
      console.error(`[prompit] could not carry ${from} forward: ${e}`);
    }
  }
}

export function existsPath(p: string): boolean {
  return lstatSafe(p) !== null;   // v12.38: core's lstatSafe owns the lstat; this was the same try/catch
}

/** Never hand off below this, or a small-context model spends every cycle
 *  writing handoffs and never does any work. */
export const LOOP_HANDOFF_FLOOR = 4_096;    // 4 × 1024

/**
 * The name that identifies one project's own store beside the server: its
 * audit chain and thinking log, its rollback points, its transcript.
 *
 * ONE OWNER (§4.2 #17). The same formula was written out three times, and all
 * three carried the same collision: `slice(0, 48)` truncates the NAME before
 * the hash of the PATH is appended, so two names sharing a 48-character prefix
 * AND resolving to the same folder produce the same string — which is exactly
 * what `pairProps` makes, since a partner is `<project>-partner` registered
 * on the SAME root. Measured: a 49-character project name (well inside
 * addProject's 120) and its partner produced byte-identical directory names,
 * so one butler.json, one audit.log, one thinking.log, one tasks/ directory
 * and one snapshot store served both — the second `saveProp` of the pairing
 * silently overwriting the first, and either side's `forget` deleting both.
 *
 * A name that FITS is spelled exactly as it was, so nothing already on disk
 * moves. Only a name the slice would truncate gains a discriminator, and those
 * are precisely the ones that were already sharing a directory with something
 * else. Their old, conflated directory stays on disk and `--doctor` counts it.
 */
export function storeKeyFor(project: string): string {
  const clean = project.replace(/[^A-Za-z0-9_-]/g, "_");
  const base = clean.length <= 48 ? clean : clean.slice(0, 48) + "-" + djb2(clean);
  return base + "_" + djb2(chatKey(project));
}

export function loopDirFor(project: string): string {
  return joinPath(LOOP_DIR, storeKeyFor(project));
}

/** Does this file end mid-line (no trailing newline)? False for a file that
 *  does not exist or is empty, which are both fine to append to. */
export function danglingLine(target: string): boolean {
  const st = statSafe(target);
  if (!st || !st.isFile || st.size === 0) return false;
  let f: Deno.FsFile | null = null;
  try {
    f = Deno.openSync(target, { read: true });
    f.seekSync(st.size - 1, Deno.SeekMode.Start);
    const b = new Uint8Array(1);
    return f.readSync(b) === 1 && b[0] !== 0x0a;
  } catch {
    return false; // cannot tell: append as before rather than inventing a newline
  } finally {
    try { f?.close(); } catch { /* already gone */ }
  }
}

/** The `prev` of the first line ever written to a chained file. */
export const CHAIN_GENESIS = "0".repeat(64);

/** The last non-empty line of `file`, or of `file + ".1"` when the live file
 *  is absent or empty (loopAppend rotates by rename, so the chain continues
 *  across the boundary). Null when neither has a line. */
export function lastLineOf(file: string): string | null {
  for (const f of [file, file + ".1"]) {
    let text = "";
    try { text = Deno.readTextFileSync(f); } catch { continue; }
    const lines = text.split(/\r?\n/).filter((l) => l.length);
    if (lines.length) return lines[lines.length - 1];
  }
  return null;
}

/** The hash the NEXT audit line of each project must carry, held in memory
 *  once primed. Priming reads the last line already on disk and hashes it —
 *  so a log written before v11.13 is anchored too: its last old-format line
 *  becomes the first link, and verify starts counting from there.
 *
 *  #2 (v11.34): keyed on the resolved LOG DIRECTORY, not the bare project
 *  name. loopDirFor folds the project's real path into the directory name,
 *  so a name repointed to a different folder (addProject's
 *  replace_existing, exposed in the UI as REPOINT) gets a brand-new, empty
 *  audit.log — but a map keyed on the NAME alone kept serving the OLD
 *  folder's cached head, so the new folder's first line carried a hash from
 *  a folder it never wrote a byte to. Keying on the directory makes the
 *  head follow the file it actually describes.
 *
 *  NOT fixed here, and said so rather than implied away: two live server
 *  processes from the same install folder still have no owner lock on
 *  .prompit_loop and can share one project's directory and interleave
 *  appends into it. That needs the same probe-before-claim machinery
 *  prompit_state.json already has, and is a separate change. */
export const auditHeads = new Map<string, string>();

export function auditHeadFor(project: string): string {
  const dir = loopDirFor(project);
  const known = auditHeads.get(dir);
  if (known) return known;
  const last = lastLineOf(joinPath(dir, "audit.log"));
  const head = last === null ? CHAIN_GENESIS : sha256HexSync(last);
  auditHeads.set(dir, head);
  return head;
}

/** One file beside the server for whoever carries alerts off this machine —
 *  the courier tails it. Never inside a project. */
export let ALERTS_FILE = joinPath(LOOP_DIR, "alerts.jsonl");

/** The suite points the stream at a temp file so it never writes the real one
 *  (Sec4.2 #9 is about exactly this class). Resets the primed head too. */
export function setAlertsFileForTest(path: string): void { ALERTS_FILE = path; alertHead = null; }

export const ALERTS_MAX_BYTES = 4_000_000;

export const ALERT_DETAIL_MAX = 600;

export type AlertSeverity = "info" | "warn" | "trip";

export interface AlertLine {
  seq: number; ts: string; project: string; kind: string; severity: AlertSeverity;
  detail: string;
  /** The project's audit chain head at the moment of the alert — the anchor
   *  a courier carries off-box. Empty for alerts with no project. */
  audit_head: string;
  prev: string;
  /** Alerts this process could not write before this one landed. Absent when
   *  none were lost, so an untouched stream is byte-identical (v11.32). */
  dropped?: number;
  /** A boundary reach's place in its run's containment count (v11.71):
   *  strike N of `of`, the trip threshold. A field of its own so a courier
   *  can say it without parsing `detail` back, and with detail switched
   *  off. Absent on every other kind, so those lines are unchanged. */
  strike?: number;
  of?: number;
  /** The morning report's figures (v12.64), on a "report" line only: whole numbers, never words, so the courier can
   *  say them with detail switched off and nothing a model wrote can ride along. */
  report?: ReportCounts;
}

/** The morning report (v12.64): what Props did since the last one, and what waits for the operator now. */
export interface ReportCounts {
  /** The hours the counts cover (since the last report, or the last 24). */
  hours: number;
  /** Prop tasks that finished in them: done (accepted TASK_COMPLETE), stopped early (a budget, or the operator), failed. */
  done: number; stopped: number; failed: number;
  /** Waiting now: OUTBOX requests that need the operator's tap, queued tasks, Props held by .prompit_halt. */
  replies: number; queued: number; halted: number;
}

/** What an alert may carry beside its detail (v11.71; the report v12.64). */
export interface AlertExtra { strike?: number; of?: number; report?: ReportCounts }

export let alertHead: { seq: number; hash: string } | null = null;

/** Alerts this process could not write. Carried on the next line that DOES
 *  land, so a gap in the off-box record is never silent (v11.32). */
export let alertsDropped = 0;

/** The seq the stream stands at when its last line has none (M3): the last line, scanning back through the live file
 *  and then `.1`, whose seq is a finite number above 0, plus the lines after it; the count of every line when none has
 *  one. Exported for its test. */
export function seqPastTornTail(file: string): number {
  let after = 0;
  let total = 0;
  for (const f of [file, file + ".1"]) {
    let lines: string[] = [];
    try { lines = Deno.readTextFileSync(f).split("\n").filter((l) => l.length); } catch { continue; /* absent */ }
    total += lines.length;
    for (let i = lines.length - 1; i >= 0; i--) {
      let v: unknown = null;
      try { v = (JSON.parse(lines[i]) as { seq?: unknown } | null)?.seq; } catch { v = null; }
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return v + after;
      after++;
    }
  }
  return total;
}

export function primeAlertHead(): { seq: number; hash: string } {
  if (alertHead) return alertHead;
  const last = lastLineOf(ALERTS_FILE);
  if (last === null) { alertHead = { seq: 0, hash: CHAIN_GENESIS }; return alertHead; }
  let seq = 0;
  try { seq = Number((JSON.parse(last) as { seq?: unknown }).seq) || 0; } catch { seq = 0; }
  // THE SEQUENCE MAY NOT GO BACKWARDS (v11.32). This read the last line and
  // took whatever it found, falling back to 0 when the tail was unparseable —
  // a torn final write, a truncation, an emptied file. The courier tracks the
  // highest seq it has delivered and DISCARDS anything at or below it, so one
  // corrupt tail restarted PROMPIT's numbering at 1 and every alert after it,
  // containment included, was silently dropped off-box forever.
  //
  // A file whose tail cannot be read is not a reason to renumber: count the
  // lines and continue past them, so the sequence only ever climbs.
  if (!seq) {
    // ...AND THE ROTATED GENERATION COUNTS (v11.50). `lastLineOf` falls back
    // to `.1` when the live file is empty or unreadable, and this counted only
    // the live file — so a crash during the FIRST write after a rotation left
    // one torn line beside an empty-from-here history and the sequence
    // restarted near 1. The courier discards everything at or below the
    // highest seq it has delivered, so every alert after that, containment
    // included, was silently dropped off-box for ever, while the chain
    // verifier — which checks hashes and not numbers — reported ok.
    //
    // ...AND A TORN TAIL DOES NOT FORGET THE NUMBERS BEFORE IT (audit wave B, M3). Counting lines is only right while
    // the count matches the numbering, and after one rotation it does not: a live file of one line numbered 50000 and a
    // torn line after it counted 2, and the courier, at 50000 already, discarded everything that followed. Now the
    // last line that does carry a number is found, live file first and then `.1`, and the count goes on from it plus
    // the unreadable lines after it. The line count is only the answer when no line carries a number at all.
    seq = seqPastTornTail(ALERTS_FILE);
  }
  alertHead = { seq, hash: sha256HexSync(last) };
  return alertHead;
}

/** Append one alert. Detail is redacted and capped here; what the COURIER
 *  forwards is its own decision (metadata by default). Never throws: losing
 *  an alert must not take the run down with it. */
export function appendAlert(kind: string, project: string, detail: string, severity: AlertSeverity, extra?: AlertExtra): AlertLine | null {
  try {
    // Ownership not yet decided: hold it (see alertsHeldForClaim).
    if (alertsHeldForClaim) {
      if (alertsHeldForClaim.length < ALERTS_HELD_MAX) alertsHeldForClaim.push({ kind, project, detail, severity, ...(extra ? { extra } : {}) });
      return null;
    }
    // THE SAME OWNERSHIP GUARD persistState USES (v11.34, finding #6).
    // alerts.jsonl is one file beside the server, shared by every process
    // started from this install folder, and nothing protected it the way
    // prompit_state.json is protected: a second server primes its own
    // alertHead from the shared file and appends beside the real owner,
    // and because alertHead only ever advances from THIS process's own
    // write, the fork is permanent from the first interleave on. Reachable
    // at BOOT, before claimStateOwnership has even run: startPropScheduler
    // calls heartbeat() immediately, ahead of Deno.serve's onListen. A
    // process that is not the state owner does not touch the shared alert
    // stream either.
    const foreign = foreignStateOwner();
    if (foreign) {
      console.error(`[prompit] alert write REFUSED: ${foreign}`);
      return null;
    }
    const head = primeAlertHead();
    const line: AlertLine = {
      seq: head.seq + 1,
      ts: new Date().toISOString(),
      project,
      kind,
      severity,
      detail: redactSecrets(String(detail)).replace(/[\r\n]+/g, " / ").slice(0, ALERT_DETAIL_MAX),
      audit_head: project ? auditHeadFor(project) : "",
      prev: head.hash,
      // A failed write used to be completely traceless: no retry, no gap, no
      // chain break — the chain stayed continuous BECAUSE the head had not
      // advanced, so the record simply never mentioned the alert. For a
      // containment trip that is the one line that had to leave the machine.
      // The next line that lands carries the count, so the courier and anyone
      // reading the file can see that something was lost (v11.32).
      ...(alertsDropped ? { dropped: alertsDropped } : {}),
      ...(extra && extra.strike !== undefined && extra.of !== undefined ? { strike: extra.strike, of: extra.of } : {}),
      ...(extra && extra.report ? { report: extra.report } : {}),
    };
    const raw = JSON.stringify(line);
    Deno.mkdirSync(LOOP_DIR, { recursive: true });
    try {
      const st = statSafe(ALERTS_FILE);
      if (st && st.size >= ALERTS_MAX_BYTES) Deno.renameSync(ALERTS_FILE, ALERTS_FILE + ".1");
    } catch { /* rotation is not the point */ }
    // THE SAME GUARD loopAppend GOT IN v11.32 (v11.34). A power cut mid-append
    // leaves the file without its final newline; the next alert was then
    // written straight onto that torn tail, and the merged line is JSON that
    // parses for nobody - not readAlerts, not the courier, which re-reports it
    // as UNREADABLE on every poll. The healed newline is not part of the record:
    // the chain hashes `raw`, exactly as loopAudit hashes its own line.
    const lead = danglingLine(ALERTS_FILE) ? "\n" : "";
    Deno.writeTextFileSync(ALERTS_FILE, lead + raw + "\n", { append: true });
    alertHead = { seq: line.seq, hash: sha256HexSync(raw) };
    alertsDropped = 0;   // it landed, and it carried whatever was owed
    return line;
  } catch (e) {
    // COUNTED, not merely logged to a console nobody reads; forget cached head so the next alert re-primes from disk.
    alertHead = null;
    alertsDropped++;
    console.error(`[prompit] could not append an alert (${alertsDropped} lost so far): ${e}`);
    return null;
  }
}

/**
 * The ten faces a Prop may wear, and the ink each wears by default.
 *
 * A CLOSED set, checked on the way in: the id becomes a CSS class in the
 * browser and is stored in a file a person may hand-edit, so anything not on
 * this list falls back rather than being taken at its word.
 *
 * The drawing lives in index.html — this half only needs to know which names
 * are legal and what a Prop is called when nobody has named it. The two
 * lists must agree, which is what the "every avatar id is drawable" test is
 * for.
 *
 * Neither the accent green nor the danger red is an ink. Green means "this is
 * live" and red means "stop" (§0.7); if a sleeping Prop could be green it
 * would look like a working one. Colour is identity here, and MOTION is
 * status: an idle sprite is frozen, a working one animates.
 */
export const AVATAR_INKS = ["teal", "sky", "indigo", "orchid", "amber", "slate"] as const;

export const AVATARS: { id: string; name: string; ink: typeof AVATAR_INKS[number] }[] = [
  { id: "robot", name: "Robot", ink: "sky" },
  { id: "ninja", name: "Ninja", ink: "indigo" },
  { id: "bob", name: "Bob", ink: "teal" },
  { id: "cat", name: "Cat", ink: "amber" },
  { id: "bunny", name: "Bunny", ink: "orchid" },
  { id: "hamster", name: "Hamster", ink: "slate" },
  { id: "fox", name: "Fox", ink: "amber" },
  { id: "ghost", name: "Ghost", ink: "slate" },
  { id: "slime", name: "Slime", ink: "teal" },
  { id: "alien", name: "Alien", ink: "indigo" },
];

/* ---- engine profiles (v11.19) --------------------------------------------
 *
 * A NAMED engine configuration a Prop task or schedule may ask for: which
 * model file to load, how (ctx, layers, flash attention), what sampling and
 * thinking level to run it at, and what the task may spend. When the task's
 * turn comes and the loaded engine is not that profile's, PROMPIT stops its
 * own llama-server, starts it under the profile, waits for /props, and only
 * then runs the task. Between tasks ONLY: never under a run in flight.
 *
 * What a profile does NOT touch, by construction: every wall and guard sits
 * below runGeneration and reads none of this. A profile is the same three
 * inputs the ENGINE panel, the SETTINGS sliders and the loop budget row
 * already provide, bundled and given a name — sanitised by the SAME functions
 * those controls use, so a profile cannot express a value a slider could not.
 * It lives in the state file, which the model cannot read or write.
 */
/** v12.72: a profile is a llama.cpp one (what every profile was before) or a Stable diffusion one. ONE list, one editor,
 *  one picker, so switching between them is choosing a name; the union makes every reader of `engine` say which.
 *  v12.73: the state file holds llama.cpp profiles only. The one image profile is built in, "Pictures", made from the
 *  IMAGE setup at every read (engineProfiles), and never written back to the list. */
export type EngineProfile = LlamaProfile | ImageProfile | VideoProfile;

export interface LlamaProfile {
  kind?: undefined;
  name: string;
  engine: LlamaOpts;
  /** Everything but max_tokens, which stays derived from the engine's context
   *  like every other run. */
  sampling: SamplingPrefs;
  budget: { minutes: number; cycles: number; tokens: number; handoff: number; auto: boolean };
}

/** v12.72: a Stable diffusion profile: what sd-cli makes images with (prompit_imagegen.ts). A Prop whose profile it is
 *  makes images instead of running a model; a task under it is an image task. */
export interface ImageProfile {
  kind: "image";
  name: string;
  image: ImageOpts;
}

/** v12.72: an image profile's settings (sanitizeImageOpts in prompit_imagegen.ts is the one sanitiser). */
export interface ImageOpts {
  /** The generator (diffusion model), the text encoder (an LLM such as Qwen3-VL) and the VAE: files in the models
   *  folder, by name, at most one folder down ("qwen-image/vae.safetensors"). */
  gen: string;
  encoder: string;
  vae: string;
  steps: number;
  cfg: number;
  /** sd-cli's --flow-shift, or 0 for none (the model's own). Step 1 of the IMG families plan, 3 November 2026. */
  flowShift: number;
  /** The size used when a request names none; one of IMAGE_SIZES. */
  size: string;
  /** --offload-to-cpu and --mmap: the 8 GB-card settings (on the VM, 7.0 GB on the card and 7.5 GB of RAM at 1024x1024). */
  offload: boolean;
  mmap: boolean;
  vaeTiling: boolean;
  /** Leave the chat engine loaded while an image is made. Off: PROMPIT stops its own engine for the image and starts it
   *  again afterwards, which is what a card that cannot hold both needs. */
  keepChat: boolean;
  perTask: number;
  minutes: number;
  /** v12.85 (references): the text encoder's vision projector, the mmproj file it came with (--llm_vision), or "". Set,
   *  a request may name reference pictures (Qwen-Image 2.1 redraws from them, sd-cli's -r); unset, none is taken. */
  vision: string;
  /** Step 1 of the IMG families plan (3 November 2026): the model takes reference pictures with no vision projector
   *  (FLUX.2, FLUX.3: -r alone). Never true beside a VISION file, which wins. */
  visionBuiltIn: boolean;
  /** Speed optimization preset: "off" (baseline), "balanced" (default: SageAttention, model-specific turbo sigmas/prefix cache, auto-fit VRAM), "fast" (+ EasyCache). */
  fast?: "off" | "balanced" | "fast";
}

/** v12.85: the built-in video profile, "Videos": what sd-cli makes videos with (prompit_videogen.ts). A Prop on it makes
 *  videos instead of running a model; a task under it is a video task. Made from the VDO setup at every read, never
 *  stored, as Pictures is. */
export interface VideoProfile {
  kind: "video";
  name: string;
  video: VideoOpts;
}

/** v12.85: the families sd-cli's video mode runs, each with its own files, flags and size and length rules
 *  (prompit_videogen.ts, VIDEO_FAMILIES). */
export type VideoFamily = "ltx" | "wan" | "h3";

/** v12.85: the video model's settings (sanitizeVideoDraft in prompit_videogen.ts is the one sanitiser). Every file is in
 *  the models folder, by name, at most one folder down, as an image model's is. */
export interface VideoOpts {
  family: VideoFamily;
  /** The diffusion model (--diffusion-model). For Wan 2.2's A14B pair, the low-noise half. */
  gen: string;
  /** Wan 2.2 A14B's high-noise half (--high-noise-diffusion-model), "" for every other model. */
  high: string;
  /** The video VAE (--vae). LTX-2.5 needs its "conv" VAE: sd-cli has not implemented the default diffusion decoder. */
  vae: string;
  /** The audio VAE (--audio-vae): LTX-2.x's, always (it makes sound with every video), or MiniMax-H3's, "" for silent. */
  audioVae: string;
  /** The text encoder: LTX-2.x's Gemma and MiniMax-H3's Qwen3-VL go in as --llm, Wan's umT5 as --t5xxl. */
  encoder: string;
  /** MiniMax-H3's vision tower when it is a file of its own (--llm_vision), "". */
  vision: string;
  /** LTX-2.3's embeddings connectors (--embeddings-connectors), "" for LTX-2.5, which has none. */
  connectors: string;
  /** The size used when a request names none; one of the family's sizes. */
  size: string;
  /** The frame rate it is made and written at, one the family can be made at (prompit_videogen.ts, VIDEO_FAMILIES). */
  fps: number;
  /** v12.85 (references): what the model takes besides words, by the operator's word: "off" (words alone), "start" (a start
   *  frame, sd-cli's --init-img) or "both" (a start and an end frame, --end-img too). Off by default: whether a video model
   *  takes a picture depends on which file it is (Wan's text-to-video files take none). */
  frames: "off" | "start" | "both";
  /** v12.85: Wan 2.1's CLIP vision file (--clip_vision), which its image-to-video models need with a start frame, or "". */
  clipVision: string;
  /** The length used when a request names none, in seconds; held to the family's frame grid when it is made. */
  seconds: number;
  steps: number;
  cfg: number;
  offload: boolean;
  mmap: boolean;
  vaeTiling: boolean;
  /** Videos one run, one task or one /video may make. */
  perTask: number;
  /** sd-cli's wall clock per video, in minutes. */
  minutes: number;
  /** Speed optimization preset: "off" (baseline), "balanced" (default: SageAttention + tuned VAE tiling + conservative caching), "fast" (+ aggressive caching / late-step CFG schedule). */
  fast?: "off" | "balanced" | "fast";
}

/** AUD: the audio model's settings (sanitizeAudioDraft in prompit_audio.ts is the one sanitiser). */
export interface AudioOpts {
  /** The model that listens (LFM3-Audio-2B's .gguf, or any llama.cpp model that takes audio) and its audio encoder
   *  (an mmproj whose header says clip.has_audio_encoder): files in the models folder, by name, at most one folder down. */
  model: string;
  encoder: string;
  /** The system prompt that asks for a transcript. LFM3-Audio's own words are "Perform ASR." */
  instruction: string;
  /** The language spoken and the replies are read in: one of AUDIO_LANGUAGES' codes ("en", English, the default: the
   *  operator, 29 October 2026), or "auto" to let the model tell. With the default instruction a code makes LFM3-Audio's
   *  "Perform ASR in <name>." */
  language: string;
  /** On the CPU (no layer on the card, the encoder kept off it too): the default (the operator, 29 October 2026). */
  cpu: boolean;
  ctx: number;
  threads: number;
  /** The longest a file to transcribe may be, in minutes. */
  fileMinutes: number;
  /** How long the audio model stays loaded after its last use, in minutes, so the next recording starts at once; 0
   *  unloads it after each use. */
  idleMinutes: number;
  /** The voice a reply is read aloud in: LFM3-Audio's two. */
  voice: "female" | "male";
  /** Every finished chat reply is read aloud. Off unless ticked. */
  speakReplies: boolean;
  /** The key combination that starts and stops the microphone, as "Alt+S" (the default). */
  micKey: string;
}

/** EMB: the embedding model's settings (sanitizeEmbedDraft in prompit_embed.ts is the one sanitiser). */
export interface EmbedOpts {
  /** The embedding model (a .gguf whose header says it pools to one vector: EmbeddingGemma 2 first) and, for pictures,
   *  its vision encoder (an mmproj): files in the models folder, by name, at most one folder down. "" when not chosen;
   *  without an encoder no picture is indexed. */
  model: string;
  encoder: string;
  /** On the CPU (no layer on the card, the encoder kept off it too): the default (the operator, 29 October 2026). */
  cpu: boolean;
  threads: number;
  ctx: number;
  /** Minutes without an index or a search after which the embedding model is stopped. */
  idleMinutes: number;
  /** The operator's own folders, indexed READ-ONLY beside the projects and searched by `meaning`: absolute paths. */
  folders: string[];
}

/** v12.73: the name of the v12.72 image profile this start's state was migrated from, or null. Set by the loader, read
 *  once by takeImageMigration (the start says so in the record and the alert stream). */
let imageMigratedFrom: string | null = null;
export function takeImageMigration(): string | null {
  const m = imageMigratedFrom;
  imageMigratedFrom = null;
  return m;
}
export function setImageMigrationForTest(name: string | null): void { imageMigratedFrom = name; }

/** What this start's one-time CRITICAL PASSES change did (criticalPassesResetOf), or null when it changed nothing. Set by
 *  the loader, read once by takeCriticalPassesReset (the start says so in the record and the alert stream). */
let criticalPassesReset: CriticalPassesReset | null = null;
export function takeCriticalPassesReset(): CriticalPassesReset | null {
  const r = criticalPassesReset;
  criticalPassesReset = null;
  return r;
}
export function setCriticalPassesResetForTest(r: CriticalPassesReset | null): void { criticalPassesReset = r; }

/** v12.73: v12.72's image profiles become the one IMAGE setup, PURE, on raw state data. A state that already has a
 *  setup keeps it. Otherwise the profile models were allowed to use (images_models), else the first image profile, is
 *  the setup. Every image profile's name becomes an alias of "Pictures", kept with the names already kept (at most 16),
 *  so what named one still resolves after the raw entries are gone. Nothing here is sanitised: imageSetup does that at
 *  every read, as engineProfiles does for the list. `off`: v12.72 had NOT let models use the profile that became the
 *  setup, so the tick starts unticked and no run gains the image tool without the operator's own yes. */
export function migrateImageProfiles(data: Record<string, unknown>): { image_setup?: unknown; image_aliases: string[]; migrated?: string; off?: boolean } {
  const nameRe = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
  const imgs = (Array.isArray(data.engine_profiles) ? data.engine_profiles : [])
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object" && (p as Record<string, unknown>).kind === "image" &&
      typeof (p as Record<string, unknown>).name === "string" && nameRe.test((p as Record<string, unknown>).name as string));
  const aliases: string[] = [];
  for (const n of [...(Array.isArray(data.image_aliases) ? data.image_aliases : []), ...imgs.map((p) => p.name)]) {
    if (typeof n !== "string" || !nameRe.test(n) || aliases.some((a) => a.toLowerCase() === n.toLowerCase())) continue;
    if (aliases.length < 16) aliases.push(n);
  }
  if (data.image_setup && typeof data.image_setup === "object") return { image_setup: data.image_setup, image_aliases: aliases };
  if (!imgs.length) return { image_aliases: aliases };
  const pick = imgs.find((p) => p.name === data.images_models) ?? imgs[0];
  if (!pick.image || typeof pick.image !== "object") return { image_aliases: aliases };
  return { image_setup: pick.image, image_aliases: aliases, migrated: pick.name as string, ...(pick.name !== data.images_models ? { off: true } : {}) };
}

export type DeployDirs = { gotify_dir?: string; courier_dir?: string; key_dir?: string };

/**
 * Why a deploy folder cannot be used, or null (v11.76). The ONE owner: the
 * intake sanitiser, the endpoint's check and the auto-start script all ask
 * this, so a folder refused at one is refused at all three.
 *
 * A comma would split a Deno permission list (the key folder is handed to
 * --allow-read when signing). The rest is cmd's own syntax: the service
 * folders become the launcher path inside a `cmd /d /c "..."` line that Task
 * Scheduler runs every minute for ever, and `& | ^ < > ( ) ! ; =` and `%`
 * inside that string are read as commands and expansions, not as a name.
 * v11.69 refused `"` and `%` and believed that complete; a folder named with
 * `&` was MEASURED to run what followed it. Refused by name, never quoted
 * around, because quoting inside cmd is the thing that cannot be got right.
 */
export function deployPathRefusal(p: string): string | null {
  if (p.includes(",")) return "a comma would split a permission list";
  const m = /["%&|^<>()!;=`]|[\x00-\x1f\x7f]/.exec(p);
  if (m) return `the character ${m[0].trim() ? `"${m[0]}"` : "a control character"} is cmd syntax and cannot appear in a service folder's path`;
  // Off Windows (v12.12) the path goes into sh launchers inside double quotes and into
  // systemd units, where `$` expands a variable and `\` escapes. Windows keeps both: `\`
  // is its separator, and neither cmd nor the single-quoted PowerShell reads `$`.
  const u = IS_WIN ? null : /[$\\]/.exec(p);
  if (u) return `the character "${u[0]}" is shell and systemd syntax and cannot appear in a service folder's path`;
  return null;
}

/** A connector destination's nickname (v12.6): what a Prop writes in `to`,
 *  and the key of its webhook in the courier's courier.json. Lower case, so a
 *  nickname cannot differ from its secret's key by case alone. */
export const CONNECTOR_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CONNECTOR_MAX_DESTINATIONS = 16;
export const CONNECTOR_MINE_CAP_DEFAULT = 20;
export const CONNECTOR_MINE_CAP_MAX = 200;

/** A Discord ID: a channel, a message or a user (v12.30). */
export const DISCORD_ID_RE = /^\d{17,20}$/;
/** Defaults and ceilings for a read channel (v12.30); the courier's READ_LIMITS holds the same numbers
 *  for the fields it reads (courier/discord.ts), pinned by a test. */
export const CONNECTOR_READ_LIMITS = {
  butler: { per_author_hour: 30, daily_files: 300 },
  support: { per_author_hour: 5, daily_files: 500 },
  // v12.44: a hall is read like a Prop channel (only Who may write), for several Props at once.
  hall: { per_author_hour: 30, daily_files: 300 },
  // An issue desk: anyone may file, one ticket a person a rolling day by default (per_author_hour is not consulted).
  issues: { per_author_hour: 5, daily_files: 50 },
  per_author_hour_max: 120, daily_files_max: 2000, reply_daily_cap: 200, reply_daily_cap_max: 1000,
  per_author_day: 1, per_author_day_max: 5, follow_ups: 3, follow_ups_max: 10, min_account_days: 7, min_account_days_max: 365,
  shots_per_ticket: 2, shots_per_ticket_max: 4,
  high_reporters: 3, high_reporters_min: 2, high_reporters_max: 20, high_days: 30, high_days_max: 365,
  queue_max: 500, queue_max_max: 2000, answer_max: 1500, answer_max_min: 200, answer_max_max: 1900, batch: 5, batch_max: 10,
};

/** A bot channel PROMPIT's courier reads (v12.30). "butler": only the listed Discord users; each kept
 *  message lands in the project's inbox/discord/, and PROMPIT gives the project's Prop a task for it
 *  (v12.34; a watcher before). "support":
 *  anyone in the channel; each message goes into the support queue beside the server, never into the
 *  project. `project` is the chatKey, like a grant. */
/** A hall's member (v12.44): a project whose Prop is reached in the hall by its @address, and, if the operator made one,
 *  by a Discord role's mention. `project` is the chatKey. */
export interface HallMember { project: string; address: string; role?: string }
/** The most Props one hall reaches (v12.44). */
export const HALL_MEMBERS_MAX = 12;

/** v12.44, "hall": one bot channel for several Props (the operator, 7 October 2026: "so users won't need to create multiple
 *  apps for different props"). Only Who may write is read, as for a Prop channel; the courier writes each kept message
 *  into its OWN hall-in/, and PROMPIT routes it by its first word (an @address, a role, a command) into ONE member's
 *  inbox/discord/, or takes it as a command (prompit_hall.ts). `project` is the DEFAULT member: messages that name nobody
 *  go there. */
export interface ConnectorRead {
  mode: "butler" | "support" | "hall" | "issues";
  project: string;
  allow_from: string[];
  per_author_hour: number;
  daily_files: number;
  reply_daily_cap: number;
  queue_max: number;
  answer_max: number;
  batch: number;
  /** support mode (v12.34): answered in private, in each person's direct messages. issues mode: tickets taken in private,
   *  each continued in the direct messages of the person who filed it. */
  private?: boolean;
  /** hall mode (v12.44): the Props it reaches, the default (`project`) among them. */
  members?: HallMember[];
  /** hall mode: who may give commands (/props, /status, /profile, /load, /stop, /help); a subset of allow_from. */
  may_command?: string[];
  /** hall mode: the operator's auto-send rule for PROMPIT's own answers to commands (CLAUDE.md §0.4); absent = each waits. */
  answers_auto?: true;
  /** issues mode (an issue desk, prompit_issues.ts): tickets one person may file in a rolling 24 hours, follow-ups one ticket
   *  takes (0 = none), and the least age of the author's Discord account in days (0 = none). Present only in that mode. */
  per_author_day?: number;
  follow_ups?: number;
  min_account_days?: number;
  /** issues mode: the Screenshots switch (absent = off) and the pictures one ticket takes with its follow-ups. */
  screenshots?: true;
  shots_per_ticket?: number;
  /** issues mode: an issue is HIGH once this many different people filed tickets on it within the last `high_days` days.
   *  PROMPIT's own (the courier never reads them). */
  high_reporters?: number;
  high_days?: number;
  /** issues mode: the channel a question ticket's note points to (a Discord channel ID); absent = the note points nowhere. */
  questions_to?: string;
}

/** The projects a read reaches: the one it is read into, or every member of a hall (v12.44). */
export function readProjectsOf(r: ConnectorRead): string[] {
  return r.mode === "hall" && r.members?.length ? r.members.map((m) => m.project) : [r.project];
}

/** A destination (v12.6); since v12.30 also a bot channel by ID, which may be read. A destination
 *  with no kind is a webhook. */
/** `auto_send` (v12.36): the operator switched approval off for this destination, the one marked as
 *  theirs, so a message to it goes out under the rules a note to them already has (the daily cap, no
 *  link, the length limit). Present only on the destination marked `mine`: the sanitiser drops it
 *  anywhere else, and it goes when `mine` moves. Absent = every message waits for approval. */
export interface ConnectorDestination { name: string; mine: boolean; kind?: "webhook" | "bot"; channel?: string; read?: ConnectorRead; auto_send?: true }

/** v12.50, Telegram: one bot as a private channel to the operator's Props, on the hall's rules (prompit_telegram.ts): an
 *  @address routes a message to a member, a command is PROMPIT's own, anything else goes to the default (`project`).
 *  Only the people on `allow_ids` are read (private chats only): it is the operator's own channel (the operator, 9 October
 *  2026: "only private channel for now"). `auto_send`: the operator's rule for replies and PROMPIT's answers going out
 *  without approval (CLAUDE.md §0.4), within `daily_cap` and never with a link, as for the Discord destination marked as
 *  theirs; absent = each waits in OUTBOX. */
export interface TelegramState {
  enabled: boolean;
  allow_ids: string[];
  /** v12.50 hardening (B3): who on the list may give commands (/stop, /load, /profile...), as a hall's May command; nobody
   *  until ticked. Always a subset of `allow_ids`. */
  may_command: string[];
  members: HallMember[];
  project: string;
  auto_send?: true;
  /** v12.53: images with a message are taken, and a reply may carry one (see CONNECTOR_IMAGE_MAX_BYTES). */
  images?: true;
  /** v12.70: receipts and status lines go without approval (see `progress` under ConnectorsState). */
  progress?: true;
  /** v12.85: a reply may carry one video, which goes the way the reply goes (see `videos` under ConnectorsState). */
  videos?: true;
  /** Files: a reply may carry one file, which goes the way the reply goes (see `files` under ConnectorsState). */
  files?: true;
  daily_cap: number;
  /** v12.50 hardening (B4): six digits made when pairing is open, told to the courier. Someone not on the list who sends
   *  exactly this to the bot while pairing is open is marked in the pairing list, and only they are offered **add**. Not a
   *  secret: it lets no one in. Omitted when pairing is closed (once someone is listed, unless reopened). */
  pair_code?: string;
  /** When the current pairing window closes (ISO timestamp). Past this time the courier ignores pairing codes and clears
   *  unlisted senders from `seen`. Absent when pairing is closed. */
  pair_until?: string;
}

/** How long a Telegram pairing window stays open before closing automatically (10 minutes). */
export const TELEGRAM_PAIR_WINDOW_MS = 10 * 60_000;

/** A Telegram user's ID (v12.50): digits, never a name. */
export const TELEGRAM_ID_RE = /^\d{1,15}$/;
/** The most people a Telegram bot reads (v12.50): it is a private channel. */
export const TELEGRAM_ALLOW_MAX = 10;

/** Slack (6 November 2026, the operator: "Slack", "Share it", "Text only first"): the operator's private channel to their
 *  Props through a bot of their own, the DM with the bot (its Messages tab), on the same hall's rules as Telegram's
 *  (prompit_telegram.ts, one path for both). Only the people on `allow_ids` are read: the courier opens no one else's DM.
 *  Text only: no images or videos. `auto_send` and `daily_cap` as Telegram's. `progress` (26 November 2026) as Telegram's:
 *  the seen mark and one status line per task, in the DM of the person on the list who wrote. */
export interface SlackState {
  enabled: boolean;
  allow_ids: string[];
  /** Who on the list may give commands, as Telegram's; nobody until ticked. Always a subset of `allow_ids`. */
  may_command: string[];
  members: HallMember[];
  project: string;
  auto_send?: true;
  daily_cap: number;
  /** Show progress (see `progress` under ConnectorsState). Absent = off. */
  progress?: true;
}

/** A Slack member ID: a U or W and capitals or digits, as Slack's "Copy member ID" gives it; never a name. */
export const SLACK_ID_RE = /^[UW][A-Z0-9]{2,20}$/;
/** The most people the Slack bot reads: one conversations.history call each per pass stays well inside Slack's Tier 3. */
export const SLACK_ALLOW_MAX = 5;

/** v12.50, Email: a separate Gmail account for PROMPIT (prompit_email.ts, courier/email.ts). `address` is that account's
 *  (not a secret: its app password lives only in courier.json). `mine` is the operator's own addresses: the only ones an
 *  instruction is taken from (with Gmail's own DMARC pass) and the only ones a Prop may write to. `members` are the Props
 *  an instruction reaches by an @address first in its subject, `project` the default among them (keys, as a hall's).
 *  `support` is the ONE project whose support queue answers anyone else, with its limits. `auto_send` is the operator's
 *  rule for a Prop's email to them (CLAUDE.md §0.4): within `daily_cap`, never with a link; absent = each waits. */
export interface EmailState {
  enabled: boolean;
  address: string;
  mine: string[];
  members: HallMember[];
  project: string;
  daily_cap: number;
  auto_send?: true;
  /** v12.53: images in the operator's own mail are taken, and a Prop's email to them may carry one. */
  images?: true;
  /** v12.85: a Prop's email to the operator may carry one video, which goes the way the email goes. */
  videos?: true;
  /** Files: a Prop's email to the operator may carry one file, which goes the way the email goes. */
  files?: true;
  support?: EmailSupport;
}
export interface EmailSupport { project: string; per_author_hour: number; reply_daily_cap: number; queue_max: number; answer_max: number; daily_in: number }
/** An email address as PROMPIT takes one (the courier's rule, courier/email.ts). */
export const EMAIL_ADDRESS_RE = /^[^\s@<>,;"'()[\]\\]+@[^\s@<>,;"'()[\]\\]+\.[^\s@<>,;"'()[\]\\]+$/;
/** The most addresses of the operator's own (v12.50). */
export const EMAIL_MINE_MAX = 5;
/** Support questions by email written per day at most, by default and at most (the courier's intake cap). 30 by default
 *  since the v12.50 hardening (B6): anyone can write to the account. */
export const EMAIL_DAILY_IN_DEFAULT = 30;
/** Automatic support answers by email a day, by default (v12.50 hardening, B6): each goes from the operator's account to
 *  an address anyone could have written as theirs, so fewer than a channel's. The operator may set up to the channel's most. */
export const EMAIL_REPLY_DAILY_DEFAULT = 20;
export const EMAIL_DAILY_IN_MAX = 1000;

/** v12.53, images (the operator, 12 October 2026: "I want images to be two-way, no other files for now", for Telegram,
 *  Discord and email). One switch per connector, `images`, absent = off, which is how every install starts. On, the courier
 *  takes the images that come with a message from someone who may already give that Prop instructions (never a stranger's
 *  support question), and a Prop's reply may carry one. For Discord it also adds one host to the courier's run line
 *  (DISCORD_IMAGE_NET_HOST in prompit_deploy.ts).
 *
 *  A reply's image goes out by the SAME rule its text goes by: without approval only where that connector's messages
 *  already go without approval (the same recipients, the same daily cap, never with a link), and it waits in OUTBOX
 *  everywhere else. From v12.54 that took a second switch, `images_auto`; on 8 December 2026 the operator asked for every
 *  outbound file to go where its reply goes once approval is unticked, so the second switch is gone and a saved one is
 *  dropped when the settings are read. Nobody sees such a picture before it goes; what went is in the audit by its hash,
 *  and the courier asks for a ticket only PROMPIT can write (prompit_images.ts, writeRuleTicket). */
export const CONNECTOR_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
/** Images taken from one incoming message at most; the rest are named and dropped, as every attachment was before. */
export const CONNECTOR_IMAGES_PER_MESSAGE = 4;
/** Images the courier takes in a day at most, per connector: at the size cap that is 160 MB a day at the very most. Past
 *  it a message arrives with its images named and dropped, and says so. (An inbox is not in a project's rollback store:
 *  the walk leaves inbox/<app>/ out, so images there cost it nothing.) */
export const CONNECTOR_IMAGES_PER_DAY = 40;
/** Files in (the operator, 7 December 2026): with a connector's Files switch on, a text file that comes with a message is taken as
 *  a picture is, from the same people, with limits of its own counted apart from pictures (courier/images.ts
 *  FILE_IN_MAX_BYTES, FILES_IN_PER_MESSAGE, FILES_IN_PER_DAY, FILE_IN_EXTS; pinned by a test). */
export const CONNECTOR_FILE_IN_MAX_BYTES = 4 * 1024 * 1024;
export const CONNECTOR_FILES_IN_PER_MESSAGE = 4;
export const CONNECTOR_FILES_IN_PER_DAY = 40;
export const FILE_IN_EXTS = ["txt", "md", "csv", "json"] as const;
/** Word and PowerPoint files in: the largest .docx or .pptx the courier reads for its words (courier/office.ts
 *  OFFICE_IN_MAX_BYTES; pinned by a test). Only the words are written, as a text file within CONNECTOR_FILE_IN_MAX_BYTES. */
export const CONNECTOR_OFFICE_IN_MAX_BYTES = 20 * 1024 * 1024;

/** v12.70, `progress` (the operator, 24 October 2026: "I can't even see or know if the agent received the message or is
 *  working on it already"). One switch per connector, Discord and Telegram (and Slack, 26 November 2026), absent = off. On, the courier reacts with a
 *  receipt under each message it keeps from someone who may instruct a Prop, and posts one status line per task as a reply,
 *  edited as the task moves: PROMPIT's own fixed words and whole numbers (prompit_progress.ts), never a model's, without
 *  approval. Off, nothing of the kind is written, sent or queued.
 *
 *  v12.85, `videos` (the operator: videos out through the connectors, safety, sandboxing and monitoring first). One switch
 *  per connector, Discord, Telegram and Email, absent = off, kept only as the boolean true, as `images` is. On, a Prop's
 *  reply may carry ONE WebM video in its project. Until 8 December 2026 that reply always waited for the operator in
 *  OUTBOX; since then (the operator: every outbound file goes where its reply goes) it goes the way the reply goes, frozen and
 *  ticketed as an image is (prompit_images.ts, writeVideoTicket). Out only: no video is ever taken in. The sizes, the count and the
 *  checks are prompit_images.ts's (VIDEO_CAP_BYTES, VIDEOS_PER_DAY, readOutVideo), the courier's the same.
 *
 *  Files, `files` (the operator, 7 December 2026: files and folders out, safely). One switch per connector, Discord, Telegram and
 *  Email, absent = off, kept only as the boolean true. On, a Prop's reply may carry ONE text file or page from its project
 *  (prompit_outfiles.ts), and it goes the way the reply goes: no second switch. */
export interface ConnectorsState {
  // 26 November 2026: `app_id`, the Discord app's Application ID, for the invite link the DISCORD window shows. Not a secret,
  // never sent to the courier.
  discord: { enabled: boolean; destinations: ConnectorDestination[]; mine_daily_cap: number; images?: true; progress?: true; videos?: true; files?: true; app_id?: string };
  /** v12.50: Telegram, a private channel to the Props (absent until it is set up). */
  telegram?: TelegramState;
  /** v12.50: Email (prompit_email.ts); absent until first saved. */
  email?: EmailState;
  /** Slack, a private channel to the Props (absent until it is set up). */
  slack?: SlackState;
  /** chatKey(project) -> the destination names that project may use. */
  grants: Record<string, string[]>;
  /** The last permission line PROMPIT generated into courier.bat (its hash),
   *  so a line edited by hand is told apart from PROMPIT's own. */
  applied?: { at: string; line_sha: string } | null;
}

/** A bot channel's read settings, or null when they are not usable (v12.30). Numbers are clamped to
 *  CONNECTOR_READ_LIMITS. One read per project: `taken` holds the projects already read into. */
export function sanitizeConnectorRead(raw: unknown, taken: Set<string> = new Set()): ConnectorRead | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const mode = r.mode === "butler" || r.mode === "support" || r.mode === "hall" || r.mode === "issues" ? r.mode : null;
  let project = typeof r.project === "string" ? r.project : "";
  // v12.44: a hall's members, each a project not read into elsewhere, with an address and a role of its own.
  let members: HallMember[] = [];
  if (mode === "hall") {
    const seenP = new Set<string>(), seenA = new Set<string>(), seenR = new Set<string>();
    for (const x of Array.isArray(r.members) ? r.members : []) {
      if (members.length >= HALL_MEMBERS_MAX || !x || typeof x !== "object" || Array.isArray(x)) continue;
      const m = x as Record<string, unknown>;
      const p = typeof m.project === "string" ? m.project : "";
      const address = typeof m.address === "string" ? m.address.trim().toLowerCase() : "";
      const role = typeof m.role === "string" ? m.role.trim() : "";
      if (!p || p.length > 200 || taken.has(p) || seenP.has(p) || !CONNECTOR_NAME_RE.test(address) || seenA.has(address)) continue;
      if (role && (!DISCORD_ID_RE.test(role) || seenR.has(role))) continue;
      seenP.add(p); seenA.add(address); if (role) seenR.add(role);
      members.push({ project: p, address, ...(role ? { role } : {}) });
    }
    if (!members.length) return null;
    // The default is a member; a default that is not one falls back to the first.
    if (!members.some((m) => m.project === project)) project = members[0].project;
  }
  if (!mode || !project || project.length > 200 || (mode !== "hall" && taken.has(project))) return null;
  const allow_from = [...new Set((Array.isArray(r.allow_from) ? r.allow_from : []).map((x) => String(x ?? "").trim()).filter((x) => DISCORD_ID_RE.test(x)))].slice(0, 50);
  if ((mode === "butler" || mode === "hall") && !allow_from.length) return null;
  // v12.44: who may give a hall commands: people who may write there, nobody else.
  const may_command = mode === "hall"
    ? [...new Set((Array.isArray(r.may_command) ? r.may_command : []).map((x) => String(x ?? "").trim()).filter((x) => allow_from.includes(x)))]
    : [];
  if (mode !== "hall") members = [];
  const L = CONNECTOR_READ_LIMITS;
  // Nothing, zero or a negative is the default; anything else is held inside [min, max].
  const num = (v: unknown, dflt: number, min: number, max: number) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 1 ? Math.min(max, Math.max(min, n)) : dflt;
  };
  // An issue desk's numbers where 0 means something (no follow-ups, no age floor): only what is not a number of 0 or more
  // takes the default (the courier's parseRead reads them the same way).
  const num0 = (v: unknown, dflt: number, max: number) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(max, Math.floor(v)) : dflt;
  return {
    mode, project,
    allow_from: mode === "butler" || mode === "hall" ? allow_from : [],
    per_author_hour: num(r.per_author_hour, L[mode].per_author_hour, 1, L.per_author_hour_max),
    daily_files: num(r.daily_files, L[mode].daily_files, 1, L.daily_files_max),
    reply_daily_cap: num(r.reply_daily_cap, L.reply_daily_cap, 1, L.reply_daily_cap_max),
    queue_max: num(r.queue_max, L.queue_max, 1, L.queue_max_max),
    answer_max: num(r.answer_max, L.answer_max, L.answer_max_min, L.answer_max_max),
    batch: num(r.batch, L.batch, 1, L.batch_max),
    // v12.34: only a support channel is answered in private, and an issue desk takes tickets in private; the key is there
    // only when it is.
    ...((mode === "support" || mode === "issues") && r.private === true ? { private: true } : {}),
    // v12.44: a hall's members, who may command it, and the operator's rule for PROMPIT's answers.
    ...(mode === "hall" ? { members, may_command, ...(r.answers_auto === true ? { answers_auto: true as const } : {}) } : {}),
    ...(mode === "issues" ? {
      per_author_day: num0(r.per_author_day, L.per_author_day, L.per_author_day_max),
      follow_ups: num0(r.follow_ups, L.follow_ups, L.follow_ups_max),
      min_account_days: num0(r.min_account_days, L.min_account_days, L.min_account_days_max),
      shots_per_ticket: num(r.shots_per_ticket, L.shots_per_ticket, 1, L.shots_per_ticket_max),
      high_reporters: num(r.high_reporters, L.high_reporters, L.high_reporters_min, L.high_reporters_max),
      high_days: num(r.high_days, L.high_days, 1, L.high_days_max),
      ...(r.screenshots === true ? { screenshots: true as const } : {}),
      ...(typeof r.questions_to === "string" && DISCORD_ID_RE.test(r.questions_to) ? { questions_to: r.questions_to } : {}),
    } : {}),
  };
}

/** The one intake for connector settings (v12.6), from the state file and
 *  from the panel alike: names that fit CONNECTOR_NAME_RE, no duplicates, at
 *  most one marked as the operator's own, a cap inside its bounds, and grants
 *  that name only destinations that exist. Anything else is dropped. */
export function sanitizeConnectors(raw: unknown): ConnectorsState | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const d = (r.discord && typeof r.discord === "object" ? r.discord : {}) as Record<string, unknown>;
  const seen = new Set<string>();
  const destinations: ConnectorDestination[] = [];
  let mineTaken = false;
  const channels = new Set<string>();
  const readProjects = new Set<string>();
  for (const x of Array.isArray(d.destinations) ? d.destinations : []) {
    if (destinations.length >= CONNECTOR_MAX_DESTINATIONS || !x || typeof x !== "object") continue;
    const o = x as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim().toLowerCase() : "";
    if (!CONNECTOR_NAME_RE.test(name) || seen.has(name)) continue;
    // v12.30: a bot channel needs its channel ID, and one channel is one destination; a bot entry
    // without a usable one is dropped (the panel refuses to save it in the first place).
    const bot = o.kind === "bot";
    const channel = bot && typeof o.channel === "string" ? o.channel.trim() : "";
    if (bot && (!DISCORD_ID_RE.test(channel) || channels.has(channel))) continue;
    seen.add(name);
    const wantsMine = o.mine === true && !mineTaken;
    // v12.36: approval switched off is a property of the destination marked as the operator's, never of another.
    if (!bot) { if (wantsMine) mineTaken = true; destinations.push({ name, mine: wantsMine, ...(wantsMine && o.auto_send === true ? { auto_send: true as const } : {}) }); continue; }
    channels.add(channel);
    const read = sanitizeConnectorRead(o.read, readProjects);
    // v12.44: every project a hall reaches is read into, like a Prop channel's one.
    if (read) for (const p of readProjectsOf(read)) readProjects.add(p);
    // v12.33: a support channel is never the operator's own: notes go out without a tap, and the public
    // reads that channel. (Save refuses it with the reason; this holds for a file edited by hand.)
    // And an issue desk, for the same reason: anyone in it reads what is posted there.
    const mine = wantsMine && read?.mode !== "support" && read?.mode !== "issues";
    if (mine) mineTaken = true;
    destinations.push({ name, mine, kind: "bot", channel, ...(mine && o.auto_send === true ? { auto_send: true as const } : {}), ...(read ? { read } : {}) });
  }
  const capN = Number(d.mine_daily_cap);
  const mine_daily_cap = Number.isFinite(capN) && capN >= 1 ? Math.min(CONNECTOR_MINE_CAP_MAX, Math.floor(capN)) : CONNECTOR_MINE_CAP_DEFAULT;
  const grants: Record<string, string[]> = {};
  const g = (r.grants && typeof r.grants === "object" ? r.grants : {}) as Record<string, unknown>;
  for (const [key, v] of Object.entries(g)) {
    if (!key || key.length > 200 || !Array.isArray(v)) continue;
    const names = [...new Set(v.map((n) => typeof n === "string" ? n.trim().toLowerCase() : "").filter((n) => seen.has(n)))];
    if (names.length) grants[key] = names;
  }
  // v12.30: a channel read into a project may be answered from it, so that project is granted it.
  // Shown as such in the panel; the answers still go out under their own rules (approval for a
  // Prop's message, the support caps for a support reply).
  for (const dest of destinations) {
    if (!dest.read) continue;
    // v12.44: every member of a hall answers in it.
    for (const p of readProjectsOf(dest.read)) {
      const have = grants[p] ?? [];
      if (!have.includes(dest.name)) grants[p] = [...have, dest.name];
    }
  }
  const a = r.applied as Record<string, unknown> | null | undefined;
  const applied = a && typeof a === "object" && typeof a.line_sha === "string" && /^[0-9a-f]{64}$/.test(a.line_sha)
    ? { at: typeof a.at === "string" ? a.at.slice(0, 40) : "", line_sha: a.line_sha }
    : null;
  const telegram = sanitizeTelegram(r.telegram);
  const email = sanitizeEmail(r.email);
  const slack = sanitizeSlack(r.slack);
  return { discord: { enabled: d.enabled === true, destinations, mine_daily_cap, ...(d.images === true ? { images: true as const } : {}), ...(d.progress === true ? { progress: true as const } : {}), ...(d.videos === true ? { videos: true as const } : {}), ...(d.files === true ? { files: true as const } : {}), ...(typeof d.app_id === "string" && DISCORD_ID_RE.test(d.app_id) ? { app_id: d.app_id } : {}) }, grants, applied, ...(telegram ? { telegram } : {}), ...(email ? { email } : {}), ...(slack ? { slack } : {}) };
}

/** Telegram's settings (v12.50), or null when they hold nothing usable. The same rules as a hall's members: each project
 *  once, each address once and of the nickname form, at most HALL_MEMBERS_MAX; the default a member (else the first). IDs are
 *  digits, at most TELEGRAM_ALLOW_MAX. With no Prop to reach it is kept switched OFF, never dropped, so a half-filled form
 *  survives a reload. On with nobody listed yet is pairing: the courier lists who writes, and nothing is routed or sent. */
export function sanitizeTelegram(raw: unknown): TelegramState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const allow_ids = [...new Set((Array.isArray(t.allow_ids) ? t.allow_ids : []).map((x) => String(x ?? "").trim()).filter((x) => TELEGRAM_ID_RE.test(x)))].slice(0, TELEGRAM_ALLOW_MAX);
  // B3: only people on the list; a settings file from before the hardening has none, so nobody may command until ticked.
  const may_command = [...new Set((Array.isArray(t.may_command) ? t.may_command : []).map((x) => String(x ?? "").trim()).filter((x) => allow_ids.includes(x)))];
  const pair_code = typeof t.pair_code === "string" && /^\d{6}$/.test(t.pair_code) ? t.pair_code : "";
  const pair_until = pair_code && typeof t.pair_until === "string" && t.pair_until.length <= 40 && Number.isFinite(Date.parse(t.pair_until)) ? t.pair_until : "";
  const members: HallMember[] = [];
  const seenP = new Set<string>(), seenA = new Set<string>();
  for (const x of Array.isArray(t.members) ? t.members : []) {
    if (members.length >= HALL_MEMBERS_MAX || !x || typeof x !== "object") continue;
    const m = x as Record<string, unknown>;
    const p = typeof m.project === "string" ? m.project : "";
    const address = typeof m.address === "string" ? m.address.trim().toLowerCase() : "";
    if (!p || p.length > 200 || seenP.has(p) || !CONNECTOR_NAME_RE.test(address) || seenA.has(address)) continue;
    seenP.add(p); seenA.add(address);
    members.push({ project: p, address });
  }
  let project = typeof t.project === "string" ? t.project : "";
  if (!members.some((m) => m.project === project)) project = members[0]?.project ?? "";
  const capN = Number(t.daily_cap);
  const daily_cap = Number.isFinite(capN) && capN >= 1 ? Math.min(CONNECTOR_MINE_CAP_MAX, Math.floor(capN)) : CONNECTOR_MINE_CAP_DEFAULT;
  // On with nobody listed yet is pairing: the courier lists who wrote to the bot, and nothing is routed or sent.
  return {
    enabled: t.enabled === true && members.length > 0,
    allow_ids, may_command, members, project, daily_cap,
    ...(t.auto_send === true ? { auto_send: true as const } : {}),
    ...(t.images === true ? { images: true as const } : {}),
    ...(t.progress === true ? { progress: true as const } : {}),
    ...(t.videos === true ? { videos: true as const } : {}),
    ...(t.files === true ? { files: true as const } : {}),
    ...(pair_code ? { pair_code, ...(pair_until ? { pair_until } : {}) } : {}),
  };
}

/** Slack's settings, or null when they hold nothing usable: Telegram's rules (sanitizeTelegram) with Slack member IDs, at most
 *  SLACK_ALLOW_MAX, `progress` kept only as the boolean true, and nothing for images, videos or pairing. With no Prop to reach it is kept switched OFF. */
export function sanitizeSlack(raw: unknown): SlackState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const allow_ids = [...new Set((Array.isArray(t.allow_ids) ? t.allow_ids : []).map((x) => String(x ?? "").trim()).filter((x) => SLACK_ID_RE.test(x)))].slice(0, SLACK_ALLOW_MAX);
  const may_command = [...new Set((Array.isArray(t.may_command) ? t.may_command : []).map((x) => String(x ?? "").trim()).filter((x) => allow_ids.includes(x)))];
  const members: HallMember[] = [];
  const seenP = new Set<string>(), seenA = new Set<string>();
  for (const x of Array.isArray(t.members) ? t.members : []) {
    if (members.length >= HALL_MEMBERS_MAX || !x || typeof x !== "object") continue;
    const m = x as Record<string, unknown>;
    const p = typeof m.project === "string" ? m.project : "";
    const address = typeof m.address === "string" ? m.address.trim().toLowerCase() : "";
    if (!p || p.length > 200 || seenP.has(p) || !CONNECTOR_NAME_RE.test(address) || seenA.has(address)) continue;
    seenP.add(p); seenA.add(address);
    members.push({ project: p, address });
  }
  let project = typeof t.project === "string" ? t.project : "";
  if (!members.some((m) => m.project === project)) project = members[0]?.project ?? "";
  const capN = Number(t.daily_cap);
  const daily_cap = Number.isFinite(capN) && capN >= 1 ? Math.min(CONNECTOR_MINE_CAP_MAX, Math.floor(capN)) : CONNECTOR_MINE_CAP_DEFAULT;
  return {
    enabled: t.enabled === true && members.length > 0,
    allow_ids, may_command, members, project, daily_cap,
    ...(t.auto_send === true ? { auto_send: true as const } : {}),
    ...(t.progress === true ? { progress: true as const } : {}),
  };
}

/** Email's settings (v12.50), or null when they hold nothing usable. The account's address and the operator's own (at most
 *  EMAIL_MINE_MAX, never the account's); the Props as a hall's members; the default a member (else the first); the support
 *  project and its limits inside the support channel's bounds. With no address, or nothing to do (no Prop with an address
 *  of the operator's to reach it, and no support), it is kept switched OFF, never dropped, so a half-filled form survives. */
export function sanitizeEmail(raw: unknown): EmailState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const a0 = typeof t.address === "string" ? t.address.trim().toLowerCase() : "";
  const address = EMAIL_ADDRESS_RE.test(a0) && a0.length <= 254 ? a0 : "";
  const mine = [...new Set((Array.isArray(t.mine) ? t.mine : []).map((x) => String(x ?? "").trim().toLowerCase())
    .filter((x) => EMAIL_ADDRESS_RE.test(x) && x.length <= 254 && x !== address))].slice(0, EMAIL_MINE_MAX);
  const members: HallMember[] = [];
  const seenP = new Set<string>(), seenA = new Set<string>();
  for (const x of Array.isArray(t.members) ? t.members : []) {
    if (members.length >= HALL_MEMBERS_MAX || !x || typeof x !== "object") continue;
    const m = x as Record<string, unknown>;
    const p = typeof m.project === "string" ? m.project : "";
    const ad = typeof m.address === "string" ? m.address.trim().toLowerCase() : "";
    if (!p || p.length > 200 || seenP.has(p) || !CONNECTOR_NAME_RE.test(ad) || seenA.has(ad)) continue;
    seenP.add(p); seenA.add(ad);
    members.push({ project: p, address: ad });
  }
  let project = typeof t.project === "string" ? t.project : "";
  if (!members.some((m) => m.project === project)) project = members[0]?.project ?? "";
  const num = (v: unknown, dflt: number, min: number, max: number) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 1 ? Math.min(max, Math.max(min, n)) : dflt;
  };
  const L = CONNECTOR_READ_LIMITS;
  const s = t.support && typeof t.support === "object" && !Array.isArray(t.support) ? t.support as Record<string, unknown> : null;
  const sp = s && typeof s.project === "string" && s.project && s.project.length <= 200 ? s.project : "";
  const support: EmailSupport | null = sp ? {
    project: sp,
    per_author_hour: num(s!.per_author_hour, L.support.per_author_hour, 1, L.per_author_hour_max),
    reply_daily_cap: num(s!.reply_daily_cap, EMAIL_REPLY_DAILY_DEFAULT, 1, L.reply_daily_cap_max),
    queue_max: num(s!.queue_max, L.queue_max, 1, L.queue_max_max),
    answer_max: num(s!.answer_max, L.answer_max, L.answer_max_min, L.answer_max_max),
    daily_in: num(s!.daily_in, EMAIL_DAILY_IN_DEFAULT, 1, EMAIL_DAILY_IN_MAX),
  } : null;
  const capN = Number(t.daily_cap);
  const daily_cap = Number.isFinite(capN) && capN >= 1 ? Math.min(CONNECTOR_MINE_CAP_MAX, Math.floor(capN)) : CONNECTOR_MINE_CAP_DEFAULT;
  return {
    enabled: t.enabled === true && !!address && ((members.length > 0 && mine.length > 0) || !!support),
    address, mine, members, project, daily_cap,
    ...(t.auto_send === true ? { auto_send: true as const } : {}),
    ...(t.images === true ? { images: true as const } : {}),
    ...(t.videos === true ? { videos: true as const } : {}),
    ...(t.files === true ? { files: true as const } : {}),
    ...(support ? { support } : {}),
  };
}

export function sanitizeDeployDirs(raw: unknown): DeployDirs | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const out: DeployDirs = {};
  for (const k of ["gotify_dir", "courier_dir", "key_dir"] as const) {
    const v = typeof r[k] === "string" ? cleanPathInput(r[k]) : "";
    if (v && isAbsolutePath(v) && !deployPathRefusal(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** Keyed on the project's real folder, not its display name: two projects can
 *  share a name, and a renamed-but-same-folder project should keep its chat. */
export function chatKey(project: string): string {
  // THE REGISTERED PATH, not projectRoot's — which adds an isDir() LIVENESS
  // check and answers null whenever the folder momentarily fails it: a lock, a
  // network share that blinked, a removable drive, an antivirus scan, a rename
  // in flight. The key then silently FORKED to "name:<project>" and took the
  // transcript file, the .prompit_loop audit chain, the snapshot store and the
  // per-project run lock with it — mid-run, so the real chain was orphaned
  // into a directory nothing ever reports while the rest of the run chained
  // into a second one, and neither half says the other exists.
  //
  // This key is IDENTITY, not liveness: a registered project's key is its path
  // whether or not the folder answers this instant. Callers that need to know
  // the folder is really there ask projectRoot, which still does (v11.50).
  const path = state().projects[project];
  return path ? normAbs(path) : "name:" + project;
}

/** One load of the engine (v12.34; the operator, 3 October 2026: "Loading a model is still so much slow. I
 *  can't even remember the setting I was previously using before."): when, how long from the start to the
 *  engine answering, and the settings it loaded with. Names and numbers only. */
export interface EngineLoad {
  at: string; model: string; ms: number; ctx: number; n_ctx: number; ngl: number;
  load: string; flash: boolean; decoding: string; vision: boolean; draft: string | null; threads: number;
  /** v12.56: what a stored "auto" was really started as, when PROMPIT chose for it: "dio" or
   *  "none". Absent when auto stayed auto, and whenever the operator picked the mode. */
  picked?: "dio" | "none";
  /** v12.67: the cache the launch line asked for (the switch alone can differ). Absent on a load recorded before
   *  v12.67, which said nothing about it, so the page shows no cache rather than a guess. */
  kv?: KvChoice;
  /** v12.67: the vision encoder ran on the CPU (visionOnCpuFor). */
  vision_cpu?: boolean;
  /** v12.67, Windows: what the driver put in system RAM (shared GPU memory) right after the load, in MiB,
   *  and whether that was a spill (loadSpilled). */
  shared_mib?: number;
  spilled?: boolean;
  /** v12.69 (W2): the --ubatch-size the launch line passed. */
  ubatch?: number;
  /** v12.73: the load never answered and PROMPIT stopped trying: why, as the engine panel said it (redacted). `ms` is
   *  then the time from the last spawn to the exit, and `n_ctx` 0. One entry per start the operator or a task made,
   *  never one per crash restart. */
  failed?: string;
  /** The load was Unbiased Strata's or (next version) vLLM's (absent: llama.cpp), so RECENT LOADS can say which engine it
   *  timed. A vLLM load's GPU layers, flash attention, decoding and cache are not PROMPIT's to say: they are not shown. */
  engine?: "strata" | "vllm";
  /** v12.103: a Strata load whose `kv` and `decoding` are what its launch passed (strataPlan). A Strata load recorded
   *  before v12.103 holds llama.cpp's reading of a line that has no llama.cpp flag (f16, plain whatever ran), so RECENT
   *  LOADS shows a Strata load's cache and decoding only when this is set. */
  strata_plan?: true;
  /** DFlash: the draft was a DFlash drafter (LaunchFacts.drafter), so RECENT LOADS says "draft (DFlash)". */
  drafter?: "dflash";
}
/** How many loads are kept (v12.73: five, the operator's "show only the 5 latest loads to save space"). */
export const ENGINE_LOADS_MAX = 5;

/** The loads as the state file holds them, field by field; anything else is dropped. Pure. */
export function sanitizeEngineLoads(raw: unknown): EngineLoad[] {
  const out: EngineLoad[] = [];
  for (const x of Array.isArray(raw) ? raw : []) {
    if (!x || typeof x !== "object" || out.length >= ENGINE_LOADS_MAX) continue;
    const o = x as Record<string, unknown>;
    const n = (v: unknown) => Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : 0;
    const model = typeof o.model === "string" ? o.model.slice(0, 200) : "";
    const at = typeof o.at === "string" ? o.at.slice(0, 40) : "";
    if (!model || !at || !(n(o.ms) > 0)) continue;
    out.push({
      at, model, ms: Math.min(n(o.ms), 86_400_000), ctx: n(o.ctx), n_ctx: n(o.n_ctx), ngl: n(o.ngl),
      load: typeof o.load === "string" ? o.load.slice(0, 12) : "auto", flash: o.flash === true,
      decoding: typeof o.decoding === "string" ? o.decoding.slice(0, 12) : "plain", vision: o.vision === true,
      draft: typeof o.draft === "string" ? o.draft.slice(0, 200) : null, threads: n(o.threads),
      ...(o.picked === "dio" || o.picked === "none" ? { picked: o.picked } : {}),
      ...(kvRecordOf(o.kv) ? { kv: kvRecordOf(o.kv) } : {}),
      ...(o.vision_cpu === true ? { vision_cpu: true } : {}),
      ...(typeof o.shared_mib === "number" && Number.isFinite(o.shared_mib) && o.shared_mib >= 0 ? { shared_mib: Math.min(n(o.shared_mib), 1_048_576) } : {}),
      ...(o.spilled === true ? { spilled: true } : {}),
      ...(o.ubatch === 256 || o.ubatch === 512 ? { ubatch: o.ubatch } : {}),
      ...(typeof o.failed === "string" && o.failed.trim() ? { failed: o.failed.slice(0, 300) } : {}),
      ...(o.engine === "strata" || o.engine === "vllm" ? { engine: o.engine } : {}),
      ...(o.engine === "strata" && o.strata_plan === true ? { strata_plan: true as const } : {}),
      ...(o.drafter === "dflash" ? { drafter: "dflash" as const } : {}),
    });
  }
  return out;
}

export interface LlamaOpts {
  model: string;          // filename inside the models dir
  ctx: number;
  ngl: number;            // gpu layers
  threads: number;
  flashAttn: boolean;
  mmap: boolean;          // kept for saved settings from before v12.16; `load` decides (loadModeOf)
  /** How the engine reads the model file (v12.16): "auto" passes what PROMPIT always
   *  passed for this build; "none" loads up front; "mmap" maps it; "dio" reads it with
   *  direct I/O, past the file cache. Absent in settings saved before v12.16. */
  load?: "auto" | "none" | "mmap" | "dio";
  decoding: string;       // "plain" | "ngram" | "mtp" | "draft"
  mmproj: string | null;  // filename, or null
  /** Draft model filename for speculative decoding, when decoding === "draft"; or, when
   *  decoding === "mtp" (v12.66), the MTP head file for a model without an MTP layer of its
   *  own (mtpPlan). Costs VRAM; never chosen automatically. */
  draft?: string | null;
  /** Which engine these settings start: "strata" is Unbiased Strata, "vllm" vLLM (next version); absent is llama.cpp
   *  (every file from before it). Carried with the settings so a restart, a wake or a crash restart starts the same engine
   *  again. Under vLLM `model` is a model FOLDER's name inside vllm_models_dir, never a file. */
  engine?: "strata" | "vllm";
  /** vLLM only: the tool-call and reasoning parser this start passes ("none": not passed), from vLLM 0.33.0's own names
   *  (VLLM_TOOL_PARSERS, VLLM_REASONING_PARSERS in prompit_engine.ts). */
  parsers?: { tool: string; reasoning: string };
  /** Pro-Strata only: a profile's own KV QUANT and four Pro-Strata settings (null = Auto), used for its start in place of
   *  the ENGINE panel's (strataKvOf, strataTuneOfOpts). Absent on every other start, which reads the panel's. */
  strataSet?: { kv: KvChoice; tune: StrataTune };
}
