// prompit_engine.ts
// The engine: PROMPIT's own llama-server child. Port, flag probing, launch arguments, start, supervise, crash back-off, stop, the Job Object around it, the model fingerprint, capability probes, VRAM fit, and the endpoints that write the engine's own state. One server, the generation counter, and the starting guard are all here.
//
// Moved out of prompit_server.ts byte-for-byte (v11.58). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { HOST, DEFAULT_LOCAL_REPLY_TOKENS, PORT, AUDIO_PORT, AUDIO_FALLBACK_PORT, DECISION_PORT, EMBED_PORT, PREVIEW_PORT_BASE, PREVIEW_PORT_COUNT, SCRIPT_DIR, HIGH_THINK_SHARE, HIGH_THINK_TOKENS, CRITICAL_PASSES_DEFAULT } from "./prompit_config.ts";
import { loadPty, systemRoot, unixWallDetect } from "./prompit_sandbox.ts";
import { statSafe, sha256HexBytes, IS_WIN, joinPath, isFile, isDir, programName } from "./prompit_core.ts";
import { isInsideRoot } from "./prompit_paths.ts";
import { state, LOOP_HANDOFF_FLOOR, type SamplingPrefs, type LlamaOpts, mutateState, SKILLS_DIR, appendAlert, roundTo1024, cleanPathInput, ENGINE_LOADS_MAX, type EngineLoad, type SaverFault, type State, type KvChoice, KV_CHOICES, KV_TYPE_BYTES, kvChoiceOf, kvChoiceFor, isKvChoice, STRATA_PROVIDER, VLLM_PROVIDER, VLLM_PARSERS_MAX, STRATA_TUNE, type StrataTune, type StrataTuneKey, strataTuneValue, strataBatchMtpValue, type ReasoningEffort, REASONING_EFFORTS } from "./prompit_state.ts";
import { type GgufInfo, type ModelSampling, ggufInfoCached, hasOwnMtp, isMtpHead, mtpHeadFits, mtpHeadMisfit, isDflashDrafter, isVisionEncoder, isImageModel, isAudioOnlyEncoder, isDecisionModel, isEmbeddingModel } from "./prompit_gguf.ts";
import { json, broadcast } from "./prompit_wire.ts";
import { redactSecrets, rememberSecret, secretHoldBack, windowsTool, WINDOWS_PROGRAMS, nvidiaSmiProgram } from "./prompit_secrets.ts";
import { listSkills } from "./prompit_skills.ts";

/**
 * Where the local engine lives. A FUNCTION, not a constant, because the port is
 * now the operator's to set: llama.cpp has announced its default moves from
 * 8080 to 9931, and a hardcoded constant would present that as a broken PROMPIT
 * ("llama-server did not answer") with nothing the operator could do about it.
 */
export function llamaBase(): string { return `http://${HOST}:${llamaPort()}`; }

/**
 * A per-launch key for the llama-server PROMPIT starts itself.
 *
 * llama.cpp has no authentication of its own, so an unkeyed server on 8080 is
 * usable by ANY process on the machine — it will happily answer another
 * program's prompts using your GPU, and that program can watch nothing while
 * doing it. Passing --api-key means only PROMPIT can drive the engine it started.
 *
 * Be clear about what this does NOT do: it cannot stop a hostile process that
 * squats 8080 BEFORE PROMPIT starts from impersonating the engine. That is why
 * llamaManaged() exists and why the UI says so.
 */
export const LLAMA_KEY = crypto.randomUUID().replace(/-/g, "");
// v12.69 (S15): known to redactSecrets, which masks llama-server's own output before it is shown, logged or written to
// llama-crashes.log. It is on that child's argv (`--api-key`), and nothing had registered it, so a build that echoes its
// arguments printed the key wherever its log went.
rememberSecret(LLAMA_KEY);

/** True only for a server this process spawned and is supervising. */
export function llamaManaged(): boolean { return llama.child !== null && llama.keyed; }

export function llamaAuthHeaders(): Record<string, string> {
  return llamaManaged() ? { "Authorization": `Bearer ${LLAMA_KEY}` } : {};
}

/** Blanked in the engine's environment. `clearEnv` is deliberately NOT used:
 *  PATH and the CUDA variables are how the engine finds its libraries. */
export const ENGINE_ENV_BLANKS: Record<string, string> = {
  ANTHROPIC_API_KEY: "", GEMINI_API_KEY: "", OPENAI_API_KEY: "", HF_TOKEN: "", HUGGINGFACE_HUB_TOKEN: "",
  GITHUB_TOKEN: "", GH_TOKEN: "", AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "", AZURE_OPENAI_API_KEY: "",
  // v12.69 (S16): it was shorter than the terminal's strip list; now a superset of it, held by a test.
  ANTHROPIC_AUTH_TOKEN: "", XAI_API_KEY: "", GOOGLE_API_KEY: "",
  // 23 November 2026: the terminal strips AGY_ADC_AUTH (Antigravity's switch to billed Google Cloud credentials), so the
  // engine blanks it too and stays a superset; blank is not "true", so it switches nothing on.
  AGY_ADC_AUTH: "",
  // v12.76: llama.cpp's peer-to-peer tunnel (--connect, b11977 common/arg.cpp) also switches on from this variable when it
  // is on, enabled, true or 1, which would open every engine PROMPIT starts to another machine. Blank, it is none of
  // those. LLAMA_ARG_CONNECT_CODE stays out: blank, it fails llama.cpp's 40-character check and the engine would not
  // start, and it does nothing without the tunnel.
  LLAMA_ARG_CONNECT: "",
  // v12.76 (security): more of llama.cpp's own settings, each only where blank is a no-op there (b11977 common/arg.cpp,
  // common/log.cpp). LLAMA_API_KEY: keys add up, so one inherited from outside would open the engine alongside PROMPIT's;
  // blank adds none, and engineSpawnEnv still puts PROMPIT's own key here where the build reads it. LLAMA_ARG_LOG_FILE:
  // blank opens no file, and closes one a config file opened (the prompts would be in it). LLAMA_ARG_REUSE_PORT: another
  // program sharing the engine's port. LLAMA_ARG_STATIC_PATH: files served from any folder; blank is its default.
  // NOT here: the yes/no and number settings, and LLAMA_ARG_RPC, LLAMA_ARG_API_KEY_FILE and LLAMA_ARG_SLOT_SAVE_PATH.
  // Blank, each of those fails llama.cpp's own check and the engine would not start.
  LLAMA_API_KEY: "", LLAMA_ARG_LOG_FILE: "", LLAMA_ARG_REUSE_PORT: "", LLAMA_ARG_STATIC_PATH: "",
  // 25 November 2026 (security): three one-way switches llama.cpp gained after b11977 (b12611 common/arg.cpp), each run
  // from the environment only when it is on, enabled, true or 1, so blank switches nothing on. They let tools, MCP or the
  // MCP proxy run off loopback without a key, let a request's image or audio URL reach this machine or the LAN, and let
  // the MCP proxy reach them. LLAMA_ARG_UI_MCP_PROXY stays out: a yes/no, blank stops the engine ("invalid boolean
  // value"); --no-ui-mcp-proxy in engineSafetyArgs keeps the proxy off instead.
  LLAMA_ARG_ALLOW_UNAUTHENTICATED_TOOLS: "", LLAMA_ARG_MEDIA_ALLOW_PRIVATE_URLS: "", LLAMA_ARG_UI_MCP_PROXY_ALLOW_PRIVATE_URLS: "",
};

/** v12.76 (security): llama.cpp reads config.ini BEFORE its environment and command line (b11977 common/arg.cpp,
 *  common_params_apply_system_config): %PROGRAMDATA%\llama.cpp and %APPDATA%\llama.cpp on Windows, and on Linux
 *  $XDG_CONFIG_HOME/llama.cpp (else ~/.config/llama.cpp) and /etc/llama.cpp, which needs root. A file there can switch on
 *  what nothing later switches off: --connect, --rpc, a second API key. On Windows another account can usually create
 *  the ProgramData one. The engine's lookups point at this folder of PROMPIT's instead, which holds no config.ini. */
export const ENGINE_CONFIG_DIR = joinPath(SCRIPT_DIR, ".prompit_engine_config");

/** The variables that aim llama.cpp's config lookup at ENGINE_CONFIG_DIR. PURE. On Windows the engine's other readers of
 *  these (NVIDIA's shader cache under %APPDATA%) write into that folder instead. */
export function engineConfigEnv(win: boolean = IS_WIN): Record<string, string> {
  return win ? { APPDATA: ENGINE_CONFIG_DIR, PROGRAMDATA: ENGINE_CONFIG_DIR } : { XDG_CONFIG_HOME: ENGINE_CONFIG_DIR };
}

/** ENGINE_CONFIG_DIR made, so what else reads those variables has a real folder. Best effort: missing, there is still
 *  no config.ini in it. */
export function ensureEngineConfigDir(): void {
  try { Deno.mkdirSync(ENGINE_CONFIG_DIR, { recursive: true }); } catch { /* best effort */ }
}

/** v12.76 (security): llama.cpp settings with no safe blank, settled on the command line instead. It reads a config
 *  file, then its environment, then the command line, and the last one wins (b11977 common/arg.cpp). Empty is "unused"
 *  for each of these: no download replaces PROMPIT's --model (--docker-repo rewrites the model path even before the
 *  offline check), no tool runtime (docker, podman, ssh), no MCP servers, and the model's own chat template. */
export const ENGINE_UNSET_FLAGS = [
  "--model-url", "--hf-repo", "--hf-file", "--docker-repo", "--mmproj-url", "--spec-draft-hf",
  "--tools-runtime", "--mcp-servers-config", "--mcp-servers-json", "--chat-template",
] as const;

/** The safety flags every llama-server PROMPIT starts ends with, each only where this build's --help lists it. PURE.
 *  --offline: no download at all. --no-agent: no built-in tools (exec_shell_command, write_file, ...) and no MCP proxy,
 *  from wherever they were switched on; `--tools ""` would instead stop the engine ("unknown tool").
 *  --no-ui-mcp-proxy (25 November 2026): the MCP proxy off by its own name too, where LLAMA_ARG_UI_MCP_PROXY or a config
 *  file turned it on (b12611; --no-agent also turns it off there, this does not rely on that).
 *  --mirostat 0 (security, 3 November 2026): a model file's `general.sampling.mirostat` is otherwise the engine's default
 *  (b11977 common/common.cpp), and PROMPIT's requests never name it, so a file could switch on a sampler with an unfixed
 *  crash (CVE-2026-116467). On the command line it marks Mirostat alone as set, so the file's other sampling still
 *  applies. PROMPIT has no Mirostat setting. */
export function engineSafetyArgs(has: (f: string) => boolean): string[] {
  const a: string[] = [];
  if (has("--offline")) a.push("--offline");
  for (const f of ENGINE_UNSET_FLAGS) if (has(f)) a.push(f, "");
  if (has("--no-agent")) a.push("--no-agent");
  if (has("--no-ui-mcp-proxy")) a.push("--no-ui-mcp-proxy");
  if (has("--mirostat")) a.push("--mirostat", "0");
  return a;
}

/** v12.75 (review): does this --help say `--api-key` is read from LLAMA_API_KEY too? Pure. */
export function helpKeyEnv(help: string): boolean {
  return /\(env:\s*LLAMA_API_KEY\)/.test(help);
}

/** The engine's environment: the blanks, the key where the build reads it from there (llama.keyEnv), and llama.cpp's
 *  config lookup aimed at PROMPIT's empty folder (engineConfigEnv). */
export function engineSpawnEnv(): Record<string, string> {
  const blanks = llama.keyEnv ? { ...ENGINE_ENV_BLANKS, LLAMA_API_KEY: LLAMA_KEY } : ENGINE_ENV_BLANKS;
  return { ...blanks, ...engineConfigEnv() };
}

/** v12.69 (B21): the build's --help gets a wall clock. Without one a hung probe held every Start behind it for good,
 *  since each one joins the probe in flight. Generous, because a first launch on Windows waits for the scanner; a
 *  probe that runs out is not cached and is asked again at the next Start. */
export const LLAMA_HELP_TIMEOUT_MS = 60_000;

export async function confineEngine(pid: number, processes = 1): Promise<{ release: () => void } | null> {
  const mod = await loadPty();
  if (!mod) return null;
  // memoryBytes 0: no ceiling. A 27B model is meant to be big.
  const lease = mod.confineProcess(pid, { memoryBytes: 0, activeProcesses: processes }, systemRoot());
  return lease.ok ? lease : null;
}

/**
 * v12.126: how many processes a text engine's job allows at once. One for llama-server and vLLM: the engine can start
 * nothing. Two for Pro-Strata, the operator's word (21 November 2026): its front end starts its engine (and, before it,
 * one waited-for strata-pack or strata-mtp at a time), so at one the engine is refused ("Not enough quota", measured on an
 * 20 GB NVIDIA card with Qwen3.6-35B-A3B) and at two it runs; the engine itself still can start nothing while the front end lives.
 * Pure.
 */
export function engineJobProcesses(kind: TextEngineKind): number {
  return kind === "strata" ? 2 : 1;
}

export function releaseEngineJob(): void {
  const lease = llama.jobLease;
  llama.jobLease = null;
  try { lease?.release(); } catch { /* the handle is all we hold */ }
}

/** v12.75 (review g2 E2): the engine whose process number this is has exited or been stopped, so the record of it goes.
 *  The number is written at the spawn so that a PROMPIT that dies without running its shutdown handler can still name
 *  the orphan; it was never taken out again, so after any ordinary exit it sat in the state file until END ORPHANED ENGINE
 *  could be pressed against whatever the system had numbered that way since. Only the engine's OWN record is cleared:
 *  a newer engine's number is not the older one's to remove. */
export function forgetEnginePid(pid: number): void {
  if (state().llama_pid !== pid) return;
  try { mutateState((st) => { st.llama_pid = null; }); } catch { /* state is best-effort here, as at the spawn */ }
}

/**
 * v12.75 (review g2 E7): put the engine just spawned for generation `gen` in its job object, and keep the lease only if
 * that generation is still current once the (slow, first-time) module load and confinement have returned. `llama.child` is
 * already the new child at that point, so a Stop in the meantime kills it and clears everything; a lease stored after that
 * belonged to a dead child nobody holds, and the rest of the start (the pid record, the log pump, `stopping = false`) ran
 * over the Stop's own state. False = superseded: the lease is released, nothing is stored, the caller returns. The
 * confinement itself is `confine` (confineEngine), unchanged.
 */
export async function confineSpawned(child: Deno.ChildProcess, gen: number, confine: (pid: number) => Promise<{ release: () => void } | null> = confineEngine): Promise<boolean> {
  const lease = await confine(child.pid);
  if (llama.gen !== gen) {
    try { lease?.release(); } catch { /* the handle is all we hold */ }
    return false;
  }
  llama.jobLease = lease;
  return true;
}

/**
 * A fingerprint of a model file: SHA-256 over its first and last 4 MB plus
 * its size and mtime, first 16 hex chars. NOT a full hash, and said so — a
 * full SHA-256 of a 15 GB GGUF is minutes of CPU on the server's one thread,
 * and WebCrypto cannot stream. What this catches is a SWAPPED file (another
 * model has another header, another metadata block, another size); what it
 * does not catch is a targeted edit of bytes in the middle, which is pinned
 * by a test so the register cannot drift into claiming otherwise.
 */
export const MODEL_FP_WINDOW = 4 * 1024 * 1024;

export const modelFpCache = new Map<string, string>();

/** v12.75 (review g2 E13): the most fingerprints kept. The key carries the file's size and mtime, so a model rewritten in
 *  place made a new entry and the old one stayed for the life of the process; oldest out now. */
export const MODEL_FP_CACHE_MAX = 64;

export function modelFingerprint(abs: string): string | null {
  const st = statSafe(abs);
  if (!st || !st.isFile) return null;
  const key = `${abs}|${st.size}|${st.mtime?.getTime() ?? 0}`;
  const hit = modelFpCache.get(key);
  if (hit) return hit;
  try {
    const f = Deno.openSync(abs, { read: true });
    try {
      const readFull = (buf: Uint8Array) => {
        let off = 0;
        while (off < buf.length) { const n = f.readSync(buf.subarray(off)); if (n === null) break; off += n; }
        return buf.subarray(0, off);
      };
      const head = readFull(new Uint8Array(Math.min(MODEL_FP_WINDOW, st.size)));
      let tail: Uint8Array = new Uint8Array(0);
      if (st.size > MODEL_FP_WINDOW) {
        f.seekSync(st.size - MODEL_FP_WINDOW, Deno.SeekMode.Start);
        tail = readFull(new Uint8Array(MODEL_FP_WINDOW));
      }
      const meta = new TextEncoder().encode(`|${st.size}|${st.mtime?.getTime() ?? 0}|`);
      const all = new Uint8Array(head.length + tail.length + meta.length);
      all.set(head, 0); all.set(tail, head.length); all.set(meta, head.length + tail.length);
      const fp = sha256HexBytes(all).slice(0, 16);
      while (modelFpCache.size >= MODEL_FP_CACHE_MAX) modelFpCache.delete(modelFpCache.keys().next().value!);
      modelFpCache.set(key, fp);
      return fp;
    } finally { f.close(); }
  } catch { return null; }
}

/** Trust-on-first-use for the signing key (v11.14). The manifest carries its
 *  own public key, so a tamperer who can write the folder can re-sign under
 *  a new key; what they cannot change without ALSO editing the state file is
 *  the fingerprint this install pinned the first time it started signed.
 *  Two files to alter instead of one, and the state file has an owner lock.
 *  Layering, not a wall — said in the message. */
export function fingerprintPinVerdict(pinned: string | null, fp: string, acceptNew: boolean): { ok: boolean; pin?: string; note?: string; why?: string } {
  if (!pinned) return { ok: true, pin: fp, note: "key pinned on this first signed start" };
  if (pinned === fp) return { ok: true };
  if (acceptNew) return { ok: true, pin: fp, note: `key re-pinned (was ${pinned})` };
  return {
    ok: false,
    why: `the manifest is signed by a DIFFERENT key from the one this install trusted (pinned ${pinned}, now ${fp}). ` +
      `If you re-keyed on purpose, start once with --accept-new-key. If you did not, do not start this copy.`,
  };
}

/** True when the RUNNING engine was launched with the 2-slot unified-KV
 *  layout. Recorded at spawn — flipping the setting later must not make PROMPIT
 *  address a slot the live process does not have. */
export let llamaSlots2 = false;

/** The request path drops the second slot when the engine refuses it. A setter for the same
 *  reason as clearPortRestoreWarning (v11.58). */
export function dropSlots2(): void { llamaSlots2 = false; }

/** v12.75 (review g2 E8): the 2-slot layout is set only when an engine spawns, and a test has none; this is its door (as
 *  setMachineRamMibForTest is for the RAM figure). */
export function setSlots2ForTest(v: boolean): void { llamaSlots2 = v; }

/** Live concurrent slot count on the running Pro-Strata instance (1 when solo or stopped; 2..32 when launched with
 *  `--batch N`, updated from `/props.total_slots` once ready). Pro-Strata schedules slots itself without `id_slot`, so
 *  `llamaSlots2` stays false for Strata. */
export let strataBatchSlots = 1;
export function strataBatchSlotsActive(): number {
  return !!llama.child && engineKindOf(llama.opts) === "strata" ? strataBatchSlots : 1;
}
export function setStrataBatchSlotsForTest(n: number): void {
  strataBatchSlots = Number.isInteger(n) && n >= 1 && n <= 32 ? n : 1;
}

export function wantSlots2(): boolean {
  return !!state().subagents && hasFlag("--parallel") && hasFlag("--kv-unified");
}

export const LOOP_WORK_RESERVE_TARGET = 8_192;   // room for a substantial file in one reply

export const LOOP_WORK_RESERVE_MIN = 2_048;      // ...but a small window still gets a usable cycle

/** Never reserve more than this share of the window, or the cycle itself is
 *  too short to get anything done between handoffs. */
export const LOOP_WORK_RESERVE_MAX_SHARE = 0.30;

/**
 * Where the handoff should fire so that every step of the cycle still has room
 * to write something.
 *
 * Returns 0 when the context is unknown — the caller then falls back to the
 * operator's own number, because guessing a threshold against an unknown window
 * is worse than honouring what was asked for.
 */
export function autoHandoffTokens(nCtx: number, maxReply: number): number {
  if (!(nCtx > 0)) return 0;
  const want = Math.min(Math.max(maxReply, 0) || LOOP_WORK_RESERVE_TARGET, LOOP_WORK_RESERVE_TARGET);
  const reserve = Math.min(
    Math.max(want, LOOP_WORK_RESERVE_MIN),
    Math.max(LOOP_WORK_RESERVE_MIN, Math.floor(nCtx * LOOP_WORK_RESERVE_MAX_SHARE)),
  );
  const at = nCtx - reserve - CTX_SAFETY_TOKENS;
  // Round DOWN here, unlike everywhere else: rounding up would hand back some
  // of the reserve this function exists to protect.
  const snapped = Math.floor(at / 1024) * 1024;
  // The floor must never be allowed above what the window can reach. On a very
  // small context LOOP_HANDOFF_FLOOR alone would equal or exceed the whole
  // window, and a threshold the prompt can never reach means the handoff never
  // fires — the request just overflows instead.
  const hardCeiling = Math.max(1024, nCtx - MIN_REPLY_TOKENS - CTX_SAFETY_TOKENS);
  return Math.min(Math.max(LOOP_HANDOFF_FLOOR, snapped), hardCeiling);
}

// --- Sampling (sent per request, so it applies without restarting) ----------
// llama.cpp lets a request override the server's own sampling defaults, so
// setting these at launch AND per request would be two sources of truth. PROMPIT
// keeps exactly one: here.
/** v12.75 (review g2 E4): what PROMPIT ships, frozen. SAMPLING below starts as a copy of it and is what the operator's dials
 *  change; a profile's missing field reads THIS (prompit_profiles.ts), never the live dials. */
export const SAMPLING_DEFAULTS: Readonly<SamplingPrefs> = Object.freeze({
  // v12.58: "xhigh", the model's top level, which is what the shipped "high" was until HIGH became a step of its own.
  temperature: 0.30, top_p: 0.95, top_k: 20, reasoning_effort: "xhigh", write_reserve: 0,
  presence_penalty: 0, dry_multiplier: 0,
  // Step 5: ON, the operator's choice (1 November 2026): a model whose file recommends its sampling gets it.
  sampling_auto: true,
  // CRITICAL PASSES: 0, opt-in (the operator, 8 December 2026; CRITICAL_PASSES_DEFAULT). It was 2 before.
  critical_passes: CRITICAL_PASSES_DEFAULT,
  // Next version: PEP COMPACT AT, Auto.
  pep_compact_at: 0,
  max_tokens: DEFAULT_LOCAL_REPLY_TOKENS,
} as SamplingPrefs);

export const SAMPLING: SamplingPrefs = { ...SAMPLING_DEFAULTS };

/** Step 5: the sampling the LOADED main model's file recommends (`general.sampling.*`, prompit_gguf.ts), or null.
 *  Only for an engine PROMPIT started, the one engine whose model file PROMPIT knows; one it did not start says nothing. */
export function loadedModelSampling(): ModelSampling | null {
  if (!llama.child || !llama.opts?.model) return null;
  // vLLM: its model is a folder with no GGUF header; PROMPIT's dials are what is sent (--generation-config vllm).
  if (engineKindOf(llama.opts) === "vllm") return null;
  return ggufInfoCached(joinPath(modelsDir(), llama.opts.model))?.sampling ?? null;
}

/** Always keep at least this much of the window for the answer itself. */
export const MIN_REPLY_TOKENS = 1024;

/** Slack for template tokens, image tokens and tokeniser error. */
export const CTX_SAFETY_TOKENS = 512;

/** The context window in tokens. Prefers what the running server reported, and
 *  falls back to what the operator set on the slider — a server PROMPIT did not
 *  start reports nothing, and treating "unknown" as "unlimited" meant no trim
 *  at all on a 16k model, which is how a run walks off the end of its context. */
export function modelContextTokens(): number {
  if (llama.caps.nCtx > 0) return llama.caps.nCtx;
  const o = llama.opts ?? state().llama_opts;
  return o && o.ctx > 0 ? o.ctx : 0;
}

/** llama.cpp's default for years. The project has announced it becomes 9931;
 *  when that lands, the operator changes one field instead of waiting for us. */
export const LLAMA_PORT_DEFAULT = 8080;

export let llamaPortActive = LLAMA_PORT_DEFAULT;

export function llamaPort(): number { return llamaPortActive; }

/**
 * Why this port cannot be used, or null if it can.
 *
 * The collisions matter more than the range: PROMPIT itself is on PORT, and each
 * open project gets a preview server in the block above it. Pointing the engine
 * at one of those would not fail cleanly — PROMPIT would bind the port first and
 * llama-server would die with an address-in-use the operator has no way to
 * connect to the port box they just edited.
 */
export function llamaPortRefusal(n: number): string | null {
  if (!Number.isInteger(n)) return "the port must be a whole number.";
  if (n < 1024 || n > 65535) return "the port must be between 1024 and 65535. Below 1024 needs administrator rights on most systems.";
  if (n === PORT) return `port ${n} is PROMPIT's own web interface. Pick a different one.`;
  if (n >= PREVIEW_PORT_BASE && n < PREVIEW_PORT_BASE + PREVIEW_PORT_COUNT) {
    return `port ${n} is reserved for project previews (${PREVIEW_PORT_BASE}-${PREVIEW_PORT_BASE + PREVIEW_PORT_COUNT - 1}). Pick one outside that block.`;
  }
  // AUD: the audio model's own port. An engine there would take it from the audio model, or the audio model from it.
  if (n === AUDIO_PORT) return `port ${n} is the audio model's (AUD in the engine settings). Pick a different one.`;
  // Steam Deck part 4: and its second port, used when another program holds 8081.
  if (n === AUDIO_FALLBACK_PORT) return `port ${n} is the audio model's second port (AUD uses it when another program holds ${AUDIO_PORT}). Pick a different one.`;
  // v12.76: and the decision model's, for the same reason.
  if (n === DECISION_PORT) return `port ${n} is the decision model's (DCN in the engine settings). Pick a different one.`;
  // EMB: likewise the embedding model's.
  if (n === EMBED_PORT) return `port ${n} is the embedding model's (EMB in the engine settings). Pick a different one.`;
  const denied = netPermissionRefusal(n);
  if (denied) return denied;
  return null;
}

/**
 * Whether this process is even ALLOWED to open a connection to that port.
 *
 * prompit.bat launches with `--allow-net=` an explicit host:port list, which is
 * the strongest boundary PROMPIT has — the server cannot reach anything that is
 * not spelled out there. The list names 8080 for the engine, so the moment the
 * engine port became configurable it became possible to choose a port the
 * sandbox forbids. Deno then refuses the connection with `NotCapable`, which
 * reaches the operator as "the engine is not responding": true, unhelpful, and
 * pointing at entirely the wrong thing.
 *
 * Asked of the permission system rather than discovered by failing. querySync
 * never prompts (and --no-prompt is set anyway), so this costs nothing and
 * happens before the port is accepted rather than after the engine is launched
 * into a port PROMPIT can never talk to.
 *
 * Returns null when the runtime does not scope network access at all — running
 * under --allow-net with no list, or a runtime without the concept. Guessing
 * "denied" there would refuse ports that work perfectly well.
 */
export function netPermissionRefusal(n: number): string | null {
  let state: string;
  try {
    state = Deno.permissions.querySync({ name: "net", host: `${HOST}:${n}` }).state;
  } catch {
    return null;                       // no permission system to consult
  }
  if (state === "granted") return null;
  return `PROMPIT is not permitted to open connections to port ${n}. It is launched with an ` +
    `explicit list of addresses it may reach, and ${HOST}:${n} is not on it, so the engine ` +
    `would start and then be unreachable. To use this port, add ${HOST}:${n} to the ` +
    `--allow-net= list in prompit.bat, then restart PROMPIT.`;
}

/** Bring back the operator's port. Refuses a bad saved value rather than
 *  carrying it forward: a hand-edited state file must not be able to point the
 *  engine at PROMPIT's own port. */
export function restoreLlamaPort(): void {
  const saved = state().llama_port;
  if (typeof saved !== "number") return;
  const why = llamaPortRefusal(saved);
  if (why) {
    // Loudly. The operator chose this port in a previous session; reverting to
    // 8080 without a word looks like the setting was never saved, and the most
    // likely reason is a --allow-net list that does not name it.
    if (saved !== LLAMA_PORT_DEFAULT) {
      console.error(`[prompit] engine port ${saved} was saved but cannot be used, so ${LLAMA_PORT_DEFAULT} is in effect: ${why}`);
      portRestoreWarning = `The engine port was set to ${saved}, but ${why} PROMPIT has fallen back to ${LLAMA_PORT_DEFAULT}.`;
    }
    return;
  }
  llamaPortActive = saved;
}

/** Held until a client connects: nothing is listening at module-load time. */
export let portRestoreWarning: string | null = null;

/** The socket shows the notice once and then clears it. A setter because the socket is
 *  another module's business and an exported `let` cannot be assigned from outside (v11.58). */
export function clearPortRestoreWarning(): void { portRestoreWarning = null; }

export const LLAMA_DEFAULT_DIR = IS_WIN ? "C:\\llama.cpp" : "/usr/local/bin";

export const MODELS_DEFAULT_DIR = IS_WIN ? "C:\\Models" : joinPath(SCRIPT_DIR, "models");

export let LLAMA_CRASH_LOG = joinPath(SCRIPT_DIR, "llama-crashes.log");
/** The suite's own crash log (v12.57), as setAlertsFileForTest gives it its own alert stream: a test that drives the
 *  supervisor through a crash must not add a stand-in's entry to the real one. */
export function setCrashLogForTest(path: string): void { LLAMA_CRASH_LOG = path; }

/** The one append-only file beside the server that had no cap (v11.34). A
 *  watchdog restart loop over a long-lived install grew it without bound. One
 *  generation kept, like the rest. */
export const LLAMA_CRASH_LOG_MAX_BYTES = 1_000_000;

/** Rotate `path` to `path.1` when it has reached `max` bytes. Returns whether
 *  it rotated. The same one-generation rule loopAppend and appendAlert use. */
export function rotateLogIfOver(path: string, max: number): boolean {
  const st = statSafe(path);
  if (!st || !st.isFile || st.size < max) return false;
  try { Deno.renameSync(path, path + ".1"); return true; } catch { return false; }
}

/**
 * The engine's own last words, kept in a ring so they can be written NEXT TO
 * the crash entry.
 *
 * Twenty unexpected deaths were recorded in the operator's crash log, every one
 * of them a bare exit code with no cause — `0xC0000409` says only "something
 * called abort()". The lines that say WHY (a CUDA assert, an out-of-memory, a
 * failed tensor load) were broadcast to the UI and then dropped on the floor,
 * so by the time anyone looked at the log they were gone.
 *
 * Bounded and in memory only: this is diagnostic breadcrumbs, not a second log
 * file to manage.
 */
export const LLAMA_TAIL_KEEP = 40;

export const llamaTail: string[] = [];

/** Auth-refusal lines the explainer swallowed since this window was cleared.
 *
 *  They are deliberately kept OUT of the ring. In a real crash here, 24 of the
 *  40 retained lines were "Invalid API Key" from some other program polling the
 *  port — noise PROMPIT had already decided not to show, occupying most of the
 *  space meant for the engine's last words. Only the count survives, because a
 *  storm of them is still evidence even though no individual line is. */
export let llamaTailSuppressed = 0;

export function rememberLlamaLine(line: string): void {
  llamaTail.push(line);
  if (llamaTail.length > LLAMA_TAIL_KEEP) llamaTail.shift();
}

export const LLAMA_RESTART_DELAY_MS = 3000;

/** A model that cannot load crashes instantly and forever. Give up after this
 *  many consecutive automatic restarts and say so, instead of spinning. */
export const LLAMA_MAX_RESTARTS = 5;

/**
 * What follows a crash: whether PROMPIT will try again, and how long it waits.
 *
 * A function rather than two lines inside the supervisor because the ANSWER has
 * to be sent to the browser, and the browser used to work it out for itself —
 * carrying its own `3 * 2^(n-1)` and its own copy of the cap. Either constant
 * moving here would have made the message on screen quietly wrong. One decision,
 * made once, sent as numbers.
 *
 * Back off: 3s, 6s, 12s, 24s, 48s.
 */
export function crashPlan(restarts: number): { willRestart: boolean; delayMs: number } {
  const willRestart = restarts <= LLAMA_MAX_RESTARTS;
  return {
    willRestart,
    delayMs: willRestart ? LLAMA_RESTART_DELAY_MS * Math.pow(2, Math.max(0, restarts - 1)) : 0,
  };
}

/** A process that stayed up this long counts as healthy: the crash streak is
 *  reset, so an overnight session is not capped by crashes hours apart. */
export const LLAMA_HEALTHY_MS = 60_000;

export interface LlamaStatus {
  available: boolean;      // binary found
  binary: string | null;
  modelsDir: string;
  running: boolean;
  starting: boolean;
  /** v12.74: stopped for a picture by a Prop on Pictures and not started since (engineParked). */
  parked: boolean;
  model: string | null;
  /** Step 5: what the loaded model's file recommends for sampling (loadedModelSampling), null when it says nothing. */
  modelSampling: ModelSampling | null;
  port: number;
  opts: LlamaOpts | null;
  lastExit: number | null;
  lastError: string | null;
  restarts: number;
  gaveUp: boolean;
  /** True only when this process started AND keyed the engine. */
  managed: boolean;
  /** The engine PROMPIT last started, if it is still alive and still holding the
   *  port. Non-null ONLY in that situation, so the UI can offer to end it. */
  orphanPid: number | null;
  /** Fingerprint of the loaded model file (v11.14), null when unknown. */
  modelFp: string | null;
  /** Whether the running engine sits in its own Job Object. */
  jobbed: boolean;
  /** This engine's chat template reads `reasoning_effort`, so the THINKING
   *  control has something to act on. Unlike the flag probe it replaced, this
   *  is a property of the MODEL, not of the binary — two models under one
   *  llama-server build can differ. */
  hasReasoningEffort: boolean;
  /** Next version: this engine's chat template renders earlier turns' thinking when it is sent (llama.cpp's
   *  chat_template_caps.supports_preserve_reasoning, read from /props), so KEEP THINKING has something to act on.
   *  Like hasReasoningEffort, a property of the MODEL. */
  keepsThinking: boolean;
  /** The highest effort level this model's template NAMES (v12.55): "xhigh"
   *  where the template spells its top level that way (Qwen3.8; on some
   *  templates the only top level accepted), else "high". THINKING's top step
   *  is STORED as "xhigh" (as "high" until v12.58) either way; this decides the
   *  word SENT for it and what the page says. Back to "high" when another model
   *  is started, until its own template has been read. */
  effortTop: EffortTop;
  /** Next version: what each THINKING step is sent as on this model, and whether the menu offers it (effortSteps), from
   *  the levels llama.cpp lists for its template (templateEffortLevels). Null when the engine gives no list: then
   *  everything goes by effortTop, as before. */
  effortSteps: Record<ReasoningEffort, { word: "none" | EngineEffortLevel; shown: boolean }> | null;
  /** HIGH's limits where the model has nothing between medium and xhigh (v12.58): the share of XHIGH's thinking and
   *  the most it may use. The server's numbers, so the page's words cannot drift from what is enforced. */
  highThink: { share: number; tokens: number };
  /** What AUTO would choose for the loop's HANDOFF AT, given this engine's real
   *  context and the current MAX REPLY. 0 when the context is not known yet. */
  loopHandoffAuto: number;
  freeVramMib: number | null;
  /** Said when the driver reports an NVIDIA card and this llama-server lists no
   *  GPU device, so it would run on the CPU (v12.15); null otherwise. */
  gpuWarning: string | null;
  /** The limit on llama-server's host prompt cache in MiB, when this machine gets one
   *  (v12.16); null = llama.cpp's own default. */
  cacheRamMib: number | null;
  /** v12.34: the engine's last loads, newest first, each timed with the settings it loaded with. */
  loads: EngineLoad[];
  /** Installed skill names, and where they live, so SETTINGS can say. */
  skills: string[];
  skillsDir: string;
  subagents: boolean;
  /** Next version: KV QUANT's choice (KV_CHOICES), "f16" being off. */
  kvQuant: KvChoice;
  /** Next version: what each choice is, from the one table, so the page says a choice as the records do. */
  kvChoices: typeof KV_CHOICES;
  cacheReuse: boolean;
  /** Next version: the KEEP THINKING switch (keepsThinking above says whether the loaded template can use it). */
  keepThinking: boolean;
  /** v12.67: what the RUNNING engine was launched with (null with none), which can differ from the switches. */
  runningKvQuant: boolean | null;
  /** Next version: the RUNNING engine's cache as one of KV QUANT's choices (null with none, or a cache not known). */
  runningKv: KvChoice | null;
  /** Next version: why the RUNNING engine dropped CACHE REUSE at load (cacheReuseOffNow), or null. */
  cacheReuseOff: CacheReuseOff | null;
  /** v12.67: the GPU fault that last switched a saver off, until it is switched on again. */
  saverFault: SaverFault | null;
  /** v12.85 (UI review #1): where llama-server was looked for, while it is not found (""
   *  when found), for the engine chip's hover. The same words as every other not-found message. */
  searchNote: string;
  /** Which engine the settings in `opts` start (running, starting, or last started). */
  engine: TextEngineKind;
  /** Unbiased Strata's paths and options as set, and whether it can run here. `available`: both binaries set and
   *  runnable, outside every project, on a system it runs on. `problem`: what stops it, in words, or "". */
  strata: { frontend: string; engine: string; options: string; supported: boolean; available: boolean; problem: string; tune: StrataTune; batchSlots: number };
  /** Next version, vLLM's: its program, models folder and options as set, whether it can run here (`available`: Linux,
   *  bubblewrap, program and folder set and checked), what stops it in words, the parsers picked per model folder, and
   *  whether the running vLLM is sent the thinking budget. */
  vllm: { program: string; modelsDir: string; options: string; supported: boolean; available: boolean; problem: string;
    parsers: Record<string, { tool: string; reasoning: string }>; budget: boolean };
  caps: {
    vision: boolean;
    /** Whether a thinking control is worth offering at all. Set from the chat
     *  template when the engine reports one, and — decisively — from reasoning
     *  actually arriving. */
    thinking: boolean;
    /** Reasoning has genuinely streamed from this engine. This is EVIDENCE, not
     *  inference, and it overrules the template. Without it PROMPIT locked the
     *  thinking control on a model that was, at that moment, sending it 43,000
     *  tokens of reasoning — because the template happened not to contain the
     *  word. */
    thinkingSeen: boolean;
    nCtx: number;
    /** The loaded chat template declares a `tools` variable AND the build
     *  was launched with --jinja, so native tool calls will be rendered and
     *  parsed by the engine (v11.20). Off = fences only. */
    tools: boolean;
  };
  flags: string[];         // flags this build accepts
}

export const DEFAULT_LLAMA_OPTS: LlamaOpts = {
  model: "", ctx: 16384, ngl: 99, threads: 8,
  flashAttn: true, mmap: false, decoding: "plain", mmproj: null,
};

export const llama = {
  child: null as Deno.ChildProcess | null,
  /** The engine's Job Object (v11.14): the tree dies with the lease, and the
   *  engine cannot start a process. No memory ceiling — a model is meant to
   *  be big. Null when FFI is off; said in the status rather than assumed. */
  jobLease: null as { release: () => void } | null,
  /** Fingerprint of the model file the running engine was started on. */
  modelFp: null as string | null,
  opts: null as LlamaOpts | null,
  /** What the running engine was actually launched with (v12.19), read off its own
   *  argument list at spawn: see launchFacts. */
  launch: null as LaunchFacts | null,
  starting: false,
  stopping: false,
  lastExit: null as number | null,
  lastError: null as string | null,
  restarts: 0,
  /** Pending auto-restart timer, so Stop can cancel it. */
  restartTimer: null as ReturnType<typeof setTimeout> | null,
  restartWake: null as (() => void) | null,
  /** True while the load under way is the supervisor's own reload after a crash (startLlama's `how.auto`), so STOP ALL
   *  ends it whatever its "Stop the engine too?" answer. Read only with `starting`; any other start and every stop clear
   *  it. In memory only. */
  autoReload: false,
  /** True when the child was started with --api-key, i.e. it is OURS. */
  keyed: false,
  /** Generation counter: bumped by every start/stop, so a supervisor or caps
   *  probe belonging to a superseded process can tell it is stale. */
  gen: 0,
  gaveUp: false,
  flags: new Set<string>(),
  flagsProbed: false,
  flagsProbe: null as Promise<void> | null,
  /** The values this build's own --help lists under `--load-mode` (v12.56), read by the same probe
   *  as the flags; null until that probe has run. A VALUE is not a flag: `dio` handed to a build
   *  that does not list it would be refused at start, so "auto" never passes one unseen. */
  loadModes: null as Set<string> | null,
  /** The values this build's --help lists under `--spec-type` (v12.66), read by the same probe;
   *  null until it has run, empty when the help words it some other way. MTP is refused only
   *  when this list is KNOWN and lacks `draft-mtp` (mtpPlan). */
  specTypes: null as Set<string> | null,
  /** v12.75 (review): this build's --help says `--api-key` is also read from LLAMA_API_KEY, so the key goes to the engine in
   *  its environment and not on its command line. Read by the same probe; false until it has run, and for a build that
   *  does not say so, which keeps the flag. */
  keyEnv: false,
  /** What a stored "auto" was started as, when PROMPIT chose for it (v12.56, autoLoadMode); null
   *  when auto stayed auto or the operator picked a mode. Set at each spawn. */
  autoLoad: null as "dio" | "none" | null,
  /** Why the running engine's working buffer is what it is (v12.69, W2, ubatchPick): "spill" when it was halved
   *  because the last load of these settings spilled, the one case its record keeps. Set at each spawn. */
  ubatchWhy: null as "spill" | "card" | null,
  caps: { vision: false, thinking: false, thinkingSeen: false, nCtx: 0, tools: false },
  hasReasoningEffort: false,
  keepsThinking: false,
  effortTop: "high" as EffortTop,
  /** The effort levels this model's template has, lowest to highest, from llama.cpp (next version, templateEffortLevels);
   *  null when the engine gives no list. Back to null with effortTop. */
  effortLevels: null as EngineEffortLevel[] | null,
  orphanPid: null as number | null,
  /** v12.15: see gpuWarningText. Refreshed at each start and fit check. */
  gpuWarning: null as string | null,
  /** True when the last stop was the OPERATOR pressing STOP, rather than a
   *  crash. Loop and Prop runs restart an engine that went away (4.1r), and
   *  before this they could not tell the two apart: pressing STOP mid-run
   *  killed llama-server, the run's next request failed, waitForEngine started
   *  it again, and the work carried on. The operator watched the app undo the
   *  thing they had just asked for. Cleared by any start. */
  stoppedByOperator: false,
};

/**
 * Called the first time reasoning arrives from the local engine. A template
 * scan is a guess; this is the model demonstrating what it does. Evidence wins,
 * and it is sticky for the life of this engine — a step that happens not to
 * think must not switch the control off again.
 */
export function noteReasoningObserved(): void {
  if (llama.caps.thinkingSeen && llama.caps.thinking) return;
  llama.caps = { ...llama.caps, thinking: true, thinkingSeen: true };
  broadcastLlama();
}

export function llamaBinary(): string | null {
  const configured = state().llama_binary;
  const candidates: string[] = [];
  if (configured) candidates.push(configured);
  const exe = IS_WIN ? "llama-server.exe" : "llama-server";
  const oldExe = IS_WIN ? "server.exe" : "server";
  for (const dir of [LLAMA_DEFAULT_DIR, joinPath(LLAMA_DEFAULT_DIR, "build"), joinPath(joinPath(LLAMA_DEFAULT_DIR, "build"), "bin"), SCRIPT_DIR]) {
    candidates.push(joinPath(dir, exe));
    candidates.push(joinPath(dir, oldExe));
  }
  for (const c of candidates) if (isFile(c)) return c;
  return foundLlamaServer();
}

export function modelsDir(): string {
  return state().models_dir || foundModelsDir();
}

/* ---------------------- FINDING WHAT THE OPERATOR DOWNLOADED ----------------------
 *
 * v12.10. On the first Linux run the model bar said "no .gguf files" and "llama-server was
 * not found" with both on disk: the model in ~/Models, and llama-server two folders down in
 * ~/llama.cpp, where its release archive unpacks
 * (llama-b11205-bin-ubuntu-cuda-12.8-x64/llama-b11205/llama-server). PROMPIT looked only in
 * its own models folder and /usr/local/bin, and the not-found message said it had looked on
 * PATH, which it never did.
 *
 * Used only when the operator has set no path: a set path always wins, and SAVE in Engine
 * paths makes whatever was found explicit. Never a binary inside a registered project: a
 * model can write there, and llama-server runs outside every sandbox. Windows keeps its two
 * defaults and gains only the look inside C:\llama.cpp; HOME and PATH are read off Windows
 * only, where prompit.sh grants them (prompit.bat grants neither). */

/** A search that found nothing is repeated at most this often, so a download finished while
 *  PROMPIT runs is seen without a restart. A hit is kept while its file is still there. */
const FIND_RECHECK_MS = 10_000;
/** How far below a llama.cpp folder the binary is looked for: the Linux archive puts it two down. */
export const LLAMA_FIND_DEPTH = 3;
/** Entries read per llama.cpp folder: a source checkout holds thousands. */
const LLAMA_FIND_BUDGET = 5_000;

function homeDir(): string | null {
  try { const h = Deno.env.get("HOME"); return h && h.startsWith("/") ? h : null; } catch { return null; }
}

/** The folders a llama.cpp download is unpacked into, each searched LLAMA_FIND_DEPTH deep. */
export function llamaHomes(): string[] {
  if (IS_WIN) return [LLAMA_DEFAULT_DIR];
  const home = homeDir();
  return [...(home ? [joinPath(home, "llama.cpp")] : []), "/opt/llama.cpp"];
}

/** PATH's absolute folders, off Windows. A relative entry would mean the server's own folder. */
function pathDirs(): string[] {
  if (IS_WIN) return [];
  let p = "";
  try { p = Deno.env.get("PATH") ?? ""; } catch { return []; }
  return p.split(":").filter((d) => d.startsWith("/"));
}

/** Where a models folder nobody set is looked for, in order: the first holding a .gguf wins. */
export function modelsPlaces(): string[] {
  if (IS_WIN) return [MODELS_DEFAULT_DIR];
  const home = homeDir();
  return [MODELS_DEFAULT_DIR, ...(home ? [joinPath(home, "Models"), joinPath(home, "models")] : [])];
}

function runnable(p: string): boolean {
  const s = statSafe(p);
  return !!s && s.isFile && (IS_WIN || ((s.mode ?? 0) & 0o111) !== 0);
}

/** Inside a registered project, by its own path or the path it really resolves to. */
function insideAProject(p: string): boolean {
  let real = p;
  try { real = Deno.realPathSync(p); } catch { /* the lexical path is still checked */ }
  return Object.values(state().projects ?? {}).some((root) => isInsideRoot(root, p) || isInsideRoot(root, real));
}

/** The newest build number a release folder's name carries (`llama-b11205-bin-…`), or -1. */
export function llamaBuildOf(rel: string): number {
  let best = -1;
  for (const m of rel.matchAll(/(?:^|[^a-z0-9])b(\d{3,6})(?![0-9])/gi)) best = Math.max(best, Number(m[1]));
  return best;
}

/** Every runnable llama-server under `home`, at most LLAMA_FIND_DEPTH folders down. Links to
 *  folders and hidden folders are not entered. */
export function llamaServersUnder(home: string): string[] {
  const exe = IS_WIN ? "llama-server.exe" : "llama-server";
  const out: string[] = [];
  let left = LLAMA_FIND_BUDGET;
  const walk = (dir: string, depth: number) => {
    const subs: string[] = [];
    try {
      for (const e of Deno.readDirSync(dir)) {
        if (left-- <= 0) break;
        const p = joinPath(dir, e.name);
        if (IS_WIN ? e.name.toLowerCase() === exe : e.name === exe) { if (runnable(p)) out.push(p); }
        else if (e.isDirectory && !e.isSymlink && depth < LLAMA_FIND_DEPTH && !e.name.startsWith(".")) subs.push(p);
      }
    } catch { /* unreadable: nothing here */ }
    for (const s of subs) walk(s, depth + 1);
  };
  walk(home, 0);
  return out;
}

/** The search itself, pure of the cache: each llama.cpp folder in turn (the newest build in the
 *  first folder that has one), then PATH. Nothing inside a project is ever returned. */
export function searchLlamaServer(homes: string[], path: string[]): string | null {
  for (const home of homes) {
    const ranked = llamaServersUnder(home).filter((p) => !insideAProject(p))
      .map((p) => ({ p, b: llamaBuildOf(p.slice(home.length)), t: statSafe(p)?.mtime?.getTime() ?? 0 }))
      .sort((x, y) => y.b - x.b || y.t - x.t || (x.p < y.p ? -1 : x.p > y.p ? 1 : 0));
    if (ranked.length) return ranked[0].p;
  }
  const exe = IS_WIN ? "llama-server.exe" : "llama-server";
  for (const d of path) { const p = joinPath(d, exe); if (runnable(p) && !insideAProject(p)) return p; }
  return null;
}

let llamaFind: { at: number; path: string | null } | null = null;
let modelsFind: { at: number; dir: string; found: boolean } | null = null;

/** Search again on the next ask. SAVE in Engine paths calls it, so clearing a path looks anew. */
export function forgetFound(): void { llamaFind = null; modelsFind = null; }

function foundLlamaServer(): string | null {
  const c = llamaFind;
  if (c && (c.path ? runnable(c.path) && !insideAProject(c.path) : Date.now() - c.at < FIND_RECHECK_MS)) return c.path;
  llamaFind = { at: Date.now(), path: searchLlamaServer(llamaHomes(), pathDirs()) };
  return llamaFind.path;
}

function holdsGguf(dir: string): boolean {
  let n = 0;
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (++n > 2_000) return false;
      if (/\.gguf$/i.test(e.name) && (e.isFile || e.isSymlink)) return true;
    }
  } catch { /* no such folder */ }
  return false;
}

function foundModelsDir(): string {
  const c = modelsFind;
  if (c && (c.found ? isDir(c.dir) : Date.now() - c.at < FIND_RECHECK_MS)) return c.dir;
  const places = modelsPlaces();
  const hit = places.find(holdsGguf);
  modelsFind = { at: Date.now(), dir: hit ?? places[0], found: !!hit };
  return modelsFind.dir;
}

/** Where the search looked, for every not-found message: said, never claimed. */
export function llamaSearchNote(): string {
  return IS_WIN
    ? `Looked in ${LLAMA_DEFAULT_DIR} (and up to ${LLAMA_FIND_DEPTH} folders inside it) and beside PROMPIT.`
    : `Looked in ${LLAMA_DEFAULT_DIR}, beside PROMPIT, in ${llamaHomes().join(" and ")} (up to ${LLAMA_FIND_DEPTH} folders inside each), and on PATH.`;
}

/**
 * Ask the installed build which flags it accepts, once. llama.cpp renames flags
 * between builds (the operator's own notes record --spec-type mtp becoming
 * draft-mtp), so guessing would produce a server that refuses to start.
 */
export async function probeLlamaFlags(): Promise<void> {
  // Already done, or already running: join the in-flight probe rather than
  // spawning a second `--help` (two callers used to race, and the loser used to
  // proceed with an empty flag set).
  if (llama.flagsProbed) return;
  if (llama.flagsProbe) return await llama.flagsProbe;
  const bin = llamaBinary();
  if (!bin) return;
  let settle: () => void = () => {};
  // Assigned BEFORE the work starts, so a synchronous throw inside cannot run
  // the finally below (clearing flagsProbe) before this line and leave every
  // later caller awaiting a settled, failed probe forever.
  const gate = new Promise<void>((r) => { settle = r; });
  llama.flagsProbe = gate;
  (async () => {
    try {
      // v12.69: the engine's own blanked environment (the operator's pick: the probe passed none), and a wall clock (B21).
      const out = await new Deno.Command(bin, { args: ["--help"], stdout: "piped", stderr: "piped", stdin: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(LLAMA_HELP_TIMEOUT_MS) }).output();
      const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
      const found = new Set<string>();
      for (const m of text.matchAll(/(--[a-z0-9][a-z0-9-]*)/gi)) found.add(m[1]);
      if (found.size === 0) throw new Error("--help produced no recognisable flags");
      // The operator may have pointed PROMPIT at a different binary while this
      // was running. Committing then would cache the OLD build's flag set
      // permanently against the NEW binary.
      if (llamaBinary() !== bin) return;
      llama.flags = found;
      llama.loadModes = helpLoadModes(text);
      llama.specTypes = helpSpecTypes(text);
      llama.keyEnv = helpKeyEnv(text);
      // THINKING is no longer probed here. It used to be `found.has(
      // "--reasoning-budget")` — a property of the BINARY — but the control now
      // rides on the request body and depends on the MODEL's chat template, so
      // it is read from /props in probeLlamaCaps() instead. One llama-server
      // build serves models that differ on this.
      llama.flagsProbed = true;
    } catch (exc) {
      console.error(`[prompit] could not probe llama-server flags: ${exc}`);
    } finally {
      // Only retire the handle if it is still THIS probe's. A settings change
      // that starts a newer probe must not have its handle cleared by an older
      // one finishing late.
      if (llama.flagsProbe === gate) llama.flagsProbe = null;
      settle();
    }
  })();
  await gate;
}

export function hasFlag(f: string): boolean {
  // If the probe failed we assume the flag exists rather than silently dropping
  // it — a wrong flag fails loudly, a missing one fails mysteriously.
  return llama.flags.size === 0 ? true : llama.flags.has(f);
}

/** One selectable model, and what the folder's vision encoders mean for it
 *  (v12.7). `mmproj_fit[name].fits` is true or false only when BOTH widths are
 *  read from the files' headers, and null when either is unknown. */
export interface ModelListing {
  name: string;
  size: number;
  n_embd: number | null;
  mmproj: string | null;
  mmprojs: string[];
  mmproj_fit: Record<string, { dim: number | null; fits: boolean | null }>;
}

/** GGUF files that are selectable targets: no vision encoders, no small draft heads.
 *
 *  A vision encoder is known by its HEADER (v12.7): general.type "mmproj" or
 *  the "clip" architecture, whatever the file is called. Models from different
 *  makers ship their encoders under the same name (`mmproj-BF16.gguf`), so an
 *  operator keeping several renames them, and `Gemma26b-mmproj-BF16.gguf` used
 *  to be listed as a MODEL with the VISION list saying "no mmproj found". The
 *  name rule stays for a header that cannot be read, and for a file named
 *  mmproj* whose header does not say it is a model. */
export function listModels(): ModelListing[] {
  const dir = modelsDir();
  if (!isDir(dir)) return [];
  const all: { name: string; size: number; nEmbd: number | null }[] = [];
  const encoders: { name: string; dim: number | null }[] = [];
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !e.name.toLowerCase().endsWith(".gguf")) continue;
      const path = joinPath(dir, e.name);
      const st = statSafe(path);
      const size = st ? st.size : 0;
      const lower = e.name.toLowerCase();
      // Multi-part GGUFs: only the first shard is passed to llama.cpp, and only
      // it carries the full header.
      const part = lower.match(/-(\d{5})-of-(\d{5})\.gguf$/);
      if (part && part[1] !== "00001") continue;
      const info = ggufInfoCached(path);
      const encoder = info ? isVisionEncoder(info) || (lower.startsWith("mmproj") && info.type !== "model") : lower.startsWith("mmproj");
      // AUD: an encoder that hears and does not see is the audio model's (engine settings, AUD), never the text
      // model's vision file: llama.cpp would load it as one and the model would see nothing.
      if (encoder && isAudioOnlyEncoder(info)) continue;
      if (encoder) { encoders.push({ name: e.name, dim: info?.projectionDim ?? null }); continue; }
      // A draft head has "mtp" in the name AND is small; a big self-contained
      // MTP model is a legitimate target and must stay selectable. v12.66: a head
      // is also known by its header (mtpHeads), whatever it is called, and a small
      // file whose header says it is a model with its own MTP layer is a model.
      if (lower.includes("mtp") && size < 1_000_000_000 && !(info && hasOwnMtp(info))) continue;
      if (info && isMtpHead(info)) continue;
      // DFlash: a drafter (its own header's architecture) drafts for another model and is the draft picker's (dflashDrafters).
      if (isDflashDrafter(info)) continue;
      // v12.73: an image model (a header read, no tokenizer) is the IMAGE type's to pick, never llama-server's.
      if (isImageModel(info)) continue;
      // v12.76: a decision model (its header's own decision type) is DCN's to pick: it writes no text to chat with.
      if (isDecisionModel(info)) continue;
      // EMB: nor an embedding model (its header says it pools to one vector): it makes no text, so it is EMB's to pick.
      if (isEmbeddingModel(info)) continue;
      all.push({ name: e.name, size, nEmbd: info?.embeddingLength ?? null });
    }
  } catch { return []; }
  all.sort((a, b) => a.name.localeCompare(b.name));
  encoders.sort((a, b) => a.name.localeCompare(b.name));
  const mmprojs = encoders.map((x) => x.name);
  // `mmproj` is a SUGGESTION and is often null; `mmprojs` is every encoder in
  // the folder, so the operator can choose the right one themselves.
  return all.map((m) => {
    const mmproj_fit: ModelListing["mmproj_fit"] = {};
    for (const x of encoders) mmproj_fit[x.name] = { dim: x.dim, fits: x.dim && m.nEmbd ? x.dim === m.nEmbd : null };
    return { name: m.name, size: m.size, n_embd: m.nEmbd, mmproj: suggestMmproj(m.name, mmproj_fit), mmprojs: mmprojs.slice(), mmproj_fit };
  });
}

/** MTP head files in the models folder (v12.66), known by their headers alone, whatever they are
 *  called: what the MTP head picker offers. */
export function mtpHeads(): string[] {
  const dir = modelsDir();
  if (!isDir(dir)) return [];
  const out: string[] = [];
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !e.name.toLowerCase().endsWith(".gguf")) continue;
      const info = ggufInfoCached(joinPath(dir, e.name));
      if (info && isMtpHead(info)) out.push(e.name);
    }
  } catch { return []; }
  return out.sort((a, b) => a.localeCompare(b));
}

/** DFlash drafter files in the models folder, known by their headers alone, whatever they are called: offered by the
 *  draft picker beside the models, never as a model to load. */
export function dflashDrafters(): string[] {
  const dir = modelsDir();
  if (!isDir(dir)) return [];
  const out: string[] = [];
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (!e.isFile || !e.name.toLowerCase().endsWith(".gguf")) continue;
      if (isDflashDrafter(ggufInfoCached(joinPath(dir, e.name)))) out.push(e.name);
    }
  } catch { return []; }
  return out.sort((a, b) => a.localeCompare(b));
}

/** Does this build do MTP (v12.66): false when its flags or its --spec-type list are KNOWN and
 *  lack it, true when the list has draft-mtp, null when not known (taken as yes, like hasFlag). */
export function mtpBuildSupport(): boolean | null {
  if (!hasFlag("--spec-type")) return false;
  const listed = llama.specTypes;
  return listed && listed.size > 0 ? listed.has("draft-mtp") : null;
}

/** The one encoder to point at for a model (v12.7), or null: never one whose
 *  width is KNOWN not to fit. One that fits by the headers' numbers comes
 *  first (the name breaks a tie between two that fit); only when no width is
 *  known on either side does the filename guess below get a say, among the
 *  unknowns. It stays a suggestion: VISION starts at off. */
export function suggestMmproj(model: string, fit: ModelListing["mmproj_fit"]): string | null {
  const names = Object.keys(fit);
  const fitting = names.filter((n) => fit[n].fits === true);
  if (fitting.length === 1) return fitting[0];
  if (fitting.length > 1) return pickMmproj(model, fitting);
  return pickMmproj(model, names.filter((n) => fit[n].fits === null));
}

/**
 * Suggest a vision encoder for a model — and NEVER guess.
 *
 * The old version fell back to `mmprojs[0]` when nothing matched by name. With
 * one mmproj in the folder that meant every model was paired with it, the UI
 * switched vision on by default, and llama-server aborted at load with
 * "mismatch between text model (n_embd = 5120) and mmproj (n_embd = 2816)" —
 * over and over, because the supervisor kept restarting it.
 *
 * A wrong mmproj is fatal. No mmproj is merely no vision. And filenames cannot
 * settle it: a correct pair frequently shares no tokens at all (`mmproj-BF16`
 * next to `gemma-4-26B-...`). So this only ever returns a name when the
 * filename genuinely says so, and the operator picks otherwise.
 */
export function pickMmproj(model: string, mmprojs: string[]): string | null {
  if (mmprojs.length === 0) return null;
  const stem = model.toLowerCase().replace(/\.gguf$/, "").split(/[-_.]/).filter((x) => x.length > 2);
  let best: { name: string; score: number } | null = null;
  for (const mp of mmprojs) {
    const l = mp.toLowerCase();
    const score = stem.reduce((n, tok) => n + (l.includes(tok) ? 1 : 0), 0);
    if (!best || score > best.score) best = { name: mp, score };
  }
  return best && best.score > 0 ? best.name : null;
}

/** Free device memory in MiB, asked of the driver.
 *
 *  llama.cpp only reveals this in its own log AFTER a launch, which is no use
 *  for deciding what to launch with — `free_vram_mib` sits at null until an
 *  engine has already started once. nvidia-smi ships with every NVIDIA driver
 *  and answers in milliseconds.
 *
 *  Never fatal: no NVIDIA card, no nvidia-smi, or a machine that has neither
 *  returns null, and the caller falls back to the manual sliders and says so.
 *
 *  Steam Deck part 1: on Linux, when nvidia-smi gives nothing, an AMD card's own
 *  counters in /sys are read instead (readAmdFree). Intel and anything else still
 *  return null.
 */
/* A short cache, and one in-flight query at a time.
 *
 * The fit line asks for this whenever a slider moves. The browser debounces,
 * but a debounce on the client is not a limit on the server: every call spawned
 * a process, so a stuck driver plus a held-down arrow key was a pile of
 * nvidia-smi processes waiting on a 3-second timeout each. Free VRAM does not
 * change meaningfully inside two seconds, so serving a cached figure costs
 * nothing and bounds the spawning. */
export const VRAM_CACHE_MS = 2000;

export let vramCache: { at: number; value: number | null } | null = null;

export let vramInFlight: Promise<number | null> | null = null;

export function queryFreeVramMib(): Promise<number | null> {
  const now = Date.now();
  if (vramCache && now - vramCache.at < VRAM_CACHE_MS) return Promise.resolve(vramCache.value);
  // Callers arriving while a query is running join it rather than starting a
  // second one — the same shared-in-flight rule probeLlamaFlags already uses.
  if (vramInFlight) return vramInFlight;
  vramInFlight = queryFreeVramUncached()
    .then((v) => { vramCache = { at: Date.now(), value: v }; return v; })
    .finally(() => { vramInFlight = null; });
  return vramInFlight;
}

/** Forget the cached figure, so the next read measures rather than remembers.
 *  Used around a launch, where the whole point is the change it caused. */
export function invalidateVramCache(): void { vramCache = null; }

/** Tests only (next version): a card reading in place of nvidia-smi and /sys, so a start on shared memory can be run where
 *  there is none. Null (the default) reads the machine. */
let vramReadForTest: { mib: number | null; kind: VramKind; sharedPartMib: number | null } | null = null;
export function setVramReadForTest(r: typeof vramReadForTest): void { vramReadForTest = r; vramCache = null; }

export async function queryFreeVramUncached(): Promise<number | null> {
  if (vramReadForTest) { vramKind = vramReadForTest.kind; vramSharedPartFreeMib = vramReadForTest.sharedPartMib; return vramReadForTest.mib; }
  const nv = await readNvidiaFree();
  const amd = nv === null && Deno.build.os === "linux" ? await readAmdFree() : null;
  const best = nv ?? amd?.freeMib ?? null;
  vramKind = nv !== null ? "nvidia" : amd ? (amd.shared ? "amd-shared" : "amd") : null;
  vramSharedPartFreeMib = amd?.shared ? amd.gttFreeMib : null;
  if (best === null) return null;
  // Recorded as the card a MODEL sees (v12.15): the model picker reads this figure,
  // and one taken while PROMPIT's engine ran used to leave out the engine itself.
  // The raw figure is still what is returned, for the before/after measurement.
  // Written only when it moved (v12.69, B28): every query rewrote prompit_state.json, a status poll included.
  try { const v = forModels(best); if (state().free_vram_mib !== v) mutateState((st) => { st.free_vram_mib = v; }); } catch { /* best effort */ }
  return best;
}

async function readNvidiaFree(): Promise<number | null> {
  try {
    // A wedged driver must not hang the event loop the way §4.2c's synchronous
    // reads did. Three seconds is generous for a query that normally answers
    // in tens of milliseconds. v12.69 (B28): a signal, so the process is KILLED at three seconds; the race this
    // replaced stopped waiting and left a hung nvidia-smi behind on every query. And the engine's blanked
    // environment (S16): it was passed none.
    const cmd = new Deno.Command(nvidiaSmiProgram(), {
      args: ["--query-gpu=memory.free", "--format=csv,noheader,nounits"],
      stdout: "piped", stderr: "null", stdin: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(3000),
    });
    const out = await cmd.output();
    if (!out.success) return null;
    // Multi-GPU prints one line per device. PROMPIT runs one engine on one
    // device, so the largest is the one worth fitting to.
    const vals = new TextDecoder().decode(out.stdout).split(/[\r\n]+/)
      .map((l) => Number(l.trim())).filter((n) => Number.isFinite(n) && n > 0);
    return vals.length ? Math.max(...vals) : null;
  } catch { return null; }
}

/* --- an AMD card's memory (Steam Deck part 1) ---------------------------------------
 *
 * amdgpu publishes its counters, in bytes, as /sys/class/drm/card<N>/device/mem_info_{vram,gtt}_{total,used}.
 * Deno refuses /sys under plain --allow-read (measured on a Steam Deck), so they are read by cat, as
 * /proc/meminfo is (readMachineRamMib): its absolute path, the blanked environment, a clock, stdin "null".
 * One cat per card, with the four files in a fixed order: it succeeds only when all four exist, so a figure is
 * never matched to the wrong file. Measured on a 16 GB Steam Deck: VRAM total 1,073,741,824, GTT total
 * 8,589,934,592, and Vulkan reports one device of 9,216 MiB, which is the two together. */

/** Which reading the last free figure came from. "amd-shared": a chip whose VRAM is only a small carve-out of system
 *  RAM (the Deck), counted as VRAM plus GTT. */
export type VramKind = "nvidia" | "amd" | "amd-shared" | null;
export let vramKind: VramKind = null;
/** The shared part (GTT) alone, free at the last reading of a shared chip, capped by the kernel's TTM limit; null for any
 *  other reading. A picture is judged against this (Steam Deck part 3): the hang came when GTT neared that limit. */
export let vramSharedPartFreeMib: number | null = null;
export function setVramKindForTest(kind: VramKind, sharedPartFreeMib: number | null = null): void { vramKind = kind; vramSharedPartFreeMib = sharedPartFreeMib; }

/* --- WSL (next version) -------------------------------------------------------------------
 *
 * Measured on a test PC (WSL2 Ubuntu 26.04, a 20 GB NVIDIA card that also drives the Windows display, 32 GB RAM, WSL
 * capped at 16 GB, llama.cpp b12359): a llama.cpp load needing about 55.3 GB with every layer on a card with 18.4 GB free
 * was started, and for about 20 s, until llama.cpp's own allocation failed, Windows' available memory fell from about
 * 18 GB to 919 MB. Under WSL the GPU driver backs device memory it cannot place with Windows' own RAM. nvidia-smi answers
 * there, so the card reads as "nvidia"; this says the machine is WSL. The kernel's release name holds "microsoft"
 * (WSL2: 6.6.87.2-microsoft-standard-WSL2; WSL1: 4.4.0-19041-Microsoft). A custom kernel whose name holds neither word
 * is not detected and is treated as before. */

/** Pure: whether a kernel release name (/proc/sys/kernel/osrelease) is WSL's. */
export function wslRelease(release: string): boolean { return /microsoft|wsl/i.test(release); }
/** Whether this machine is WSL, once read (null: not read yet). Read once per process; a read that fails is false. */
export let wslSeen: boolean | null = null;
let wslReading: Promise<boolean> | null = null;
/** Tests only: what isWsl answers (true, false, or null to read the machine again). The suite sets false at its start. */
export function setWslForTest(v: boolean | null): void { wslSeen = v; wslReading = null; }

/** Whether PROMPIT runs under WSL. Only Linux is read; Deno refuses /proc to anything short of --allow-all, so it is read
 *  by cat (readProc), as /proc/meminfo is (readMachineRamMib). */
export function isWsl(): Promise<boolean> {
  if (wslSeen !== null) return Promise.resolve(wslSeen);
  if (Deno.build.os !== "linux") { wslSeen = false; return Promise.resolve(false); }
  if (!wslReading) {
    const reading: Promise<boolean> = readProc("/proc/sys/kernel/osrelease")
      .then((r) => r !== null && wslRelease(r), () => false)
      .then((v) => { if (wslReading === reading) wslSeen = v; return v; });
    wslReading = reading;
  }
  return wslReading;
}

/** A VRAM total at or below this is a carve-out of system RAM, not a card's own memory. The Deck's is exactly 1 GiB.
 *  Set at the one measured value on purpose: a chip with a larger carve-out is counted by its VRAM alone, which
 *  understates what it has (more warnings), never overstates it (a load that freezes the desktop). */
export const SHARED_VRAM_MAX_BYTES = 1024 * 1024 * 1024;
/** card0 to card3: room for a display-only device ahead of the GPU, as with simpledrm. */
export const DRM_CARDS_READ = 4;
const DRM_MEM_FILES = ["mem_info_vram_total", "mem_info_vram_used", "mem_info_gtt_total", "mem_info_gtt_used"];

export interface DrmMemInfo { vramTotal: number; vramUsed: number; gttTotal: number; gttUsed: number }

/** Pure: cat's output for the four files, in DRM_MEM_FILES order, or null unless it is exactly four whole numbers. */
export function parseDrmMemInfo(text: string): DrmMemInfo | null {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  if (lines.length !== 4 || !lines.every((l) => /^\d+$/.test(l))) return null;
  const [vramTotal, vramUsed, gttTotal, gttUsed] = lines.map(Number);
  if (![vramTotal, vramUsed, gttTotal, gttUsed].every(Number.isSafeInteger) || vramTotal <= 0) return null;
  return { vramTotal, vramUsed, gttTotal, gttUsed };
}

/* The kernel's own limit on what TTM (the memory manager under amdgpu) will hand out, in pages: on the Deck
 * /sys/module/ttm/parameters/pages_limit is 2,097,152, which is 8,192 MiB. The second 1024x1024 picture hung in
 * ttm_global_swapout with GTT at 7,732 MiB of that, as the 64k load had: so on that machine the limit that matters is
 * probably this one, not the 9,216 MiB Vulkan reports (likely, not proven). Read by cat like the counters. */
export const TTM_PAGES_LIMIT_FILE = "/sys/module/ttm/parameters/pages_limit";
/** x86-64's page size, the Deck's. A machine with larger pages would read a smaller cap: on the safe side. */
export const TTM_PAGE_BYTES = 4096;

/** Pure: the TTM limit in bytes from cat's output of pages_limit, or null unless it is one whole number above 0. */
export function parseTtmPagesLimit(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const bytes = Number(t) * TTM_PAGE_BYTES;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

export interface DrmUsable { freeMib: number; totalMib: number; shared: boolean; gttFreeMib: number }

/** Pure: what a model can use on one card, in MiB. A shared chip counts VRAM plus GTT, less what is used of both; the
 *  GTT side is capped by the TTM limit when that is lower (`ttmLimitBytes`, null when unread). `gttFreeMib` is the
 *  shared part alone, under the same cap. A discrete card counts its VRAM alone (that path is not verified on any
 *  machine here). Never below zero: a full pool is a reading of 0, not a missing one, so the warning still has a figure
 *  when it matters most. */
export function drmUsableMib(m: DrmMemInfo, ttmLimitBytes: number | null = null): DrmUsable {
  const MiB = 1024 * 1024;
  const shared = m.vramTotal <= SHARED_VRAM_MAX_BYTES;
  const gttCap = ttmLimitBytes !== null ? Math.min(m.gttTotal, ttmLimitBytes) : m.gttTotal;
  const total = shared ? m.vramTotal + gttCap : m.vramTotal;
  const used = shared ? m.vramUsed + m.gttUsed : m.vramUsed;
  return {
    freeMib: Math.max(0, Math.floor((total - used) / MiB)), totalMib: Math.floor(total / MiB), shared,
    gttFreeMib: Math.max(0, Math.floor((gttCap - m.gttUsed) / MiB)),
  };
}

/** Pure: of the cards read, the one with the most room, as the NVIDIA reading takes the largest. */
export function bestDrmCard(cards: (DrmMemInfo | null)[], ttmLimitBytes: number | null = null): DrmUsable | null {
  let best: DrmUsable | null = null;
  for (const c of cards) {
    if (!c) continue;
    const u = drmUsableMib(c, ttmLimitBytes);
    if (!best || u.freeMib > best.freeMib) best = u;
  }
  return best;
}

/** v12.94: Pure: a card's `vendor` file names NVIDIA. */
export function isNvidiaVendor(text: string | null): boolean {
  return text !== null && /^0x10de\s*$/i.test(text);
}

/** v12.94: whether an NVIDIA card is in this machine, read once. Its tool failing must not make a small AMD iGPU beside
 *  it the machine's "card": that read as shared memory and asked questions about a load going to the NVIDIA card. */
let nvidiaCardSeen: boolean | null = null;

async function readAmdFree(): Promise<DrmUsable | null> {
  const cat = ["/usr/bin/cat", "/bin/cat"].find((p) => isFile(p));
  if (!cat) return null;
  const read = async (args: string[]): Promise<string | null> => {
    try {
      const out = await new Deno.Command(cat, { args, stdin: "null", stdout: "piped", stderr: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(3000) }).output();
      // A few numbers are well under a hundred bytes; anything longer is not these files.
      return out.success && out.stdout.length <= 1024 ? new TextDecoder().decode(out.stdout) : null;
    } catch { return null; }
  };
  if (nvidiaCardSeen === null) {
    const vendors = await Promise.all(Array.from({ length: DRM_CARDS_READ }, (_, n) => read([`/sys/class/drm/card${n}/device/vendor`])));
    nvidiaCardSeen = vendors.some(isNvidiaVendor);
  }
  if (nvidiaCardSeen) return null;
  const one = async (n: number): Promise<DrmMemInfo | null> => {
    const text = await read(DRM_MEM_FILES.map((f) => `/sys/class/drm/card${n}/device/${f}`));
    return text === null ? null : parseDrmMemInfo(text);
  };
  const [ttm, ...cards] = await Promise.all([read([TTM_PAGES_LIMIT_FILE]), ...Array.from({ length: DRM_CARDS_READ }, (_, n) => one(n))]);
  return bestDrmCard(cards, ttm === null ? null : parseTtmPagesLimit(ttm));
}

/** Bytes of KV cache one token costs, from the model's own metadata.
 *  null when the file does not declare enough to know — a fitted context
 *  computed from a guessed KV size would be worse than no fitting at all.
 *  Next version: `kv` is the cache the launch passes (kvCacheFor); K and V are counted apart, each at its own type's
 *  bytes per number (KV_TYPE_BYTES), so a mix of two types is sized as it is stored. */
export function kvBytesPerToken(info: GgufInfo | null, kv: KvChoice): number | null {
  if (!info || !info.blockCount) return null;
  const kvHeads = info.headCountKv ?? info.headCount;
  if (!kvHeads) return null;
  // key_length/value_length when stated; otherwise the classic head_dim.
  let kLen = info.keyLength;
  let vLen = info.valueLength;
  if (!kLen || !vLen) {
    if (!info.embeddingLength || !info.headCount) return null;
    const headDim = info.embeddingLength / info.headCount;
    if (!Number.isFinite(headDim) || headDim <= 0) return null;
    kLen = kLen || headDim;
    vLen = vLen || headDim;
  }
  // q8_0 is 1 byte per number plus a 2-byte scale per block of 32; q4_0 half a byte plus the same scale; f16 is 2.
  const c = KV_CHOICES[kv];
  return info.blockCount * (kLen * KV_TYPE_BYTES[c.k] + vLen * KV_TYPE_BYTES[c.v]) * kvHeads;
}

/* --- will these settings fit? -----------------------------------------------
 *
 * A READ-ONLY estimate. It changes nothing, starts nothing and decides nothing:
 * it answers the one question the operator actually had — "can the context and
 * layers I have chosen live on this card" — and leaves the sliders alone.
 *
 * Two things it deliberately does NOT do, both learned the hard way:
 *   - it does not refuse a configuration. Spilling layers to system RAM is a
 *     legitimate trade (slower, but it runs), and a 32k context that spills is
 *     exactly what the operator was already running happily when PROMPIT was
 *     proposing 4k.
 *   - it does not claim precision it has not got. Models with sliding-window
 *     attention do not keep full-length cache on every layer, so the arithmetic
 *     OVERSTATES for them; and llama.cpp allocates lazily, so early readings
 *     understate. It is labelled an estimate until a real launch has been
 *     measured, and then it reports the measurement instead.
 */
export const FIT_COMPUTE_OVERHEAD_MIB = 900;

export interface FitEstimate {
  ok: boolean;
  reason: string;
  freeMib: number | null;
  weightsMib: number | null;
  kvMib: number | null;
  overheadMib: number;
  needMib: number | null;
  spillMib: number;
  /** Largest context that would sit entirely on the card at these layers. */
  maxCtxOnGpu: number | null;
  /** From a real launch of this exact model and context, if there was one. */
  measuredMib: number | null;
  /** v12.15: whose figures these are. "llama.cpp" = the installed build's own
   *  llama-fit-params; "arithmetic" = the per-layer sum below, an upper bound. */
  source: "llama.cpp" | "arithmetic";
  /** What stays in system RAM: llama.cpp's Host row (model, context and compute), or, from the arithmetic (v12.99), the
   *  weights' share left to the CPU by GPU LAYERS. Null when neither could say. */
  hostMib: number | null;
  /** v12.24, set by the fit endpoint: the verdict the page words, whether every layer is on the
   *  card, and the margin the system keeps (Windows). */
  verdict?: LoadVerdict;
  allOnCard?: boolean;
  reserveMib?: number;
  /** v12.66: MTP's share of needMib, present only when the launch would pass MTP (mtpPlan). */
  mtpMib?: number;
  /** v12.67: KV QUANT switched on and not on this launch line, in words (kvQuantNote); absent otherwise. */
  kvNote?: string;
  /** v12.67: the vision encoder would run on the CPU (visionOnCpuFor), so the figures leave it out;
   *  withEncoderMib is what the load needed with it on the card. */
  visionCpu?: boolean;
  withEncoderMib?: number;
  /** v12.67, Windows: what the matching measured load had in system RAM, and whether it spilled. */
  measuredSharedMib?: number;
  measuredSpilled?: boolean;
  /** v12.69 (W3, W4), set by the fit endpoint (fitFixes) only for a load too tight for the card or measured spilling:
   *  the largest CTX at which these figures leave the system's margin (fitCtxFor), when it is below the one asked for;
   *  and what llama.cpp's figures say with KV QUANT on and CTX kept, when that switch is not on this launch and would
   *  make it fit. `flash`: FLASH ATTN has to go on with it, or the cache stays f16. Offered, never applied. */
  fitCtx?: number;
  kvFix?: { needMib: number; verdict: LoadVerdict; flash: boolean };
  /** Steam Deck part 2: set by judgeFit only on a shared-memory chip (vramKind "amd-shared"). `freezeRisk` when
   *  the load leaves less than the margins below: the fit line warns, and a start asks for a yes first. */
  shared?: boolean;
  freezeRisk?: FreezeRisk;
  /** Next version, shared memory only, from llama.cpp's own fit tool: what its device rows (model, context, compute) and a
   *  vision encoder on the card add up to, before PROMPIT's MTP share, its correction and the host part. `overFree` when
   *  that alone is more than the free figure: a start refuses the load, yes or no (sharedOverFreeText). */
  llamaNeedMib?: number;
  overFree?: true;
  /** Next version, set by fitFixes on shared memory: the largest GPU LAYERS below the one asked that sharedClearNgl found
   *  to clear the question by llama.cpp's figures. Offered, never applied. */
  fitNgl?: number;
}

/** What Windows keeps of the card (v12.24), measured on a Windows VM (a 20 GB NVIDIA card, driver
 *  617.14, 1 October 2026): a load needing 18,367 MiB of 20,065 free (1,698 to spare) was refused
 *  its last allocation; one needing 17,482 (2,583 to spare) loaded and ran. Below this margin the
 *  estimate says "tight", never "fits". A warning, not a refusal: one card is not every card. */
export const WINDOWS_GPU_RESERVE_MIB = 2048;

export type LoadVerdict = "fits" | "tight" | "spills" | "wont_load" | "unknown";

/* --- shared memory that can freeze the desktop (Steam Deck part 2) ----------------------
 *
 * Measured on ONE machine, the operator's 16 GB Steam Deck (llama.cpp b11977, Vulkan, 9,216 MiB device): loads up to
 * 8,950 MiB ran (Qwen3.5-9B Q6_K at 32k, for 90 minutes); one at 9,175 MiB froze the desktop for minutes, and Gemma 4
 * 12B at 64k filled the shared part and froze it until a forced restart (llama-server stuck in ttm_global_swapout,
 * kill -9 no use). A watcher after the load did not help, so the warning comes before it. The line is not sharp:
 * "tight" above 8,700 of the 9,216 and "too much" above 9,000, kept here as what is left of the free memory. */
export const SHARED_TIGHT_MARGIN_MIB = 9216 - 8700;
export const SHARED_FREEZE_MARGIN_MIB = 9216 - 9000;

export type FreezeRisk = "tight" | "too_much";

/** Pure: how close a load comes to filling shared memory, or null when it leaves room (or a figure is missing). */
export function sharedFreezeRisk(freeMib: number | null, needMib: number | null): FreezeRisk | null {
  if (freeMib === null || needMib === null) return null;
  const left = freeMib - needMib;
  return left < SHARED_FREEZE_MARGIN_MIB ? "too_much" : left < SHARED_TIGHT_MARGIN_MIB ? "tight" : null;
}

/* v12.94: a TEXT model's estimate on shared memory, calibrated. The margins above came from what was MEASURED of a load,
 * desktop included, and were compared with llama.cpp's estimate, which runs lower and leaves the desktop out: Gemma 4 12B
 * with its Q8 MTP head at 16k read 8,257 of 8,861 MiB, "fits", and froze the Deck. Real loads on that Deck, 4 November 2026
 * (Vulkan b11977, with one short reply; real = what VRAM + GTT rose by), estimate -> real:
 *   Qwen3.5-9B Q5_K_M  16k 6,656 -> 6,982   32k 7,184 -> 7,609    built-in MTP 16k 7,808 -> 7,575
 *   Gemma 4 12B        16k 7,685 -> 7,941   32k 7,957 -> 8,152 and rising when it was stopped at GTT 8,073
 * and from the earlier runs, less their desktop: Q8 MTP head at 16k about 8,803 (froze), 64k about 9,228 (froze until a
 * forced restart), Qwen Q6_K at 32k about 8,700 (ran 90 minutes). So: plain runs up to 425 over; the built-in layer takes
 * about 600, not the 1,152 the estimate adds; a head file takes its size and about 414, not 128. Two models on one machine:
 * only the question depends on these, and a yes loads anyway. The picture's judgement has its own measured figures and
 * keeps sharedFreezeRisk. */
export const SHARED_TEXT_UNDER_MIB = 430;
export const SHARED_MTP_BUILTIN_REAL_MIB = 600;
export const SHARED_MTP_HEAD_REAL_EXTRA_MIB = 414;
/** What the froze and ran loads above leave between them, in MiB left of the free figure once corrected. */
export const SHARED_TEXT_TIGHT_LEFT_MIB = 350;
export const SHARED_TEXT_TOO_MUCH_LEFT_MIB = 100;

/** Pure: what a text load is likely to really take on shared memory, from the estimate (which holds the MTP share
 *  mtpExtraMib added). */
export function sharedTextRealMib(needMib: number, mtp: "none" | "builtin" | "head"): number {
  const swap = mtp === "builtin" ? SHARED_MTP_BUILTIN_REAL_MIB - MTP_BUILTIN_EXTRA_MIB : mtp === "head" ? SHARED_MTP_HEAD_REAL_EXTRA_MIB - MTP_HEAD_EXTRA_MIB : 0;
  return needMib + SHARED_TEXT_UNDER_MIB + swap;
}

/** Pure: how close that comes to filling shared memory, or null when it leaves room (or a figure is missing). */
export function sharedTextRisk(freeMib: number | null, realMib: number | null): FreezeRisk | null {
  if (freeMib === null || realMib === null) return null;
  const left = freeMib - realMib;
  return left < SHARED_TEXT_TOO_MUCH_LEFT_MIB ? "too_much" : left < SHARED_TEXT_TIGHT_LEFT_MIB ? "tight" : null;
}

/* v12.99: the CPU's part of a load, kept out of shared graphics memory. Without a flag, llama.cpp puts the weights it
 * leaves to the CPU in the GPU's pinned host buffer, and on a shared-memory chip that buffer IS the shared graphics
 * memory (GTT) the freeze comes from; the warning above counted only the GPU's rows. Measured on the Steam Deck
 * (Vulkan b11977, Qwen3.5-9B Q5_K_M at 16k, 6 November 2026, VRAM + GTT once loaded, one run each):
 *   20 of 33 layers   6,790 MiB as PROMPIT started it (judged 4,763: under by 2,027)   4,027 with these flags
 *   every layer       6,985 MiB                       (judged 7,086)                   6,316 with these flags
 * What left GTT was llama.cpp's own Host model row each time (2,763 for 2,759; 669 for 666; a 2B model at 8 layers,
 * 1,318 for 1,317). Answers ran at the same speed, and so did reading a 1,865-token prompt with every layer on the card
 * (94.0 and 93.8 tok/s); with 13 layers on the CPU it read at 79.9 instead of 90.4 (pageable copies, not pinned ones).
 * BOTH flags or neither: --no-host alone turns on llama.cpp's repacked CPU buffers, which copied Gemma 4 26B's experts
 * into RAM and left under 700 MiB of it available. The one owner of the decision: llamaArgs, fitMemoryArgs and the
 * judgement (sharedTextFigures) all ask it. A build whose flags were never read answers yes to both (hasFlag), so the fit
 * line before any probe leaves the CPU's part out; a start probes first. */
export function sharedHostArgs(has: (f: string) => boolean): string[] {
  return vramKind === "amd-shared" && has("--no-host") && has("--no-repack") ? ["--no-host", "--no-repack"] : [];
}

/** Pure (v12.24). "spills" holds only when some layers are left to the CPU: with every layer on
 *  the card (GPU LAYERS at or above the model's), llama.cpp does not spill, it fails, and the page
 *  used to call that "slower, still works". */
export function loadVerdict(e: Pick<FitEstimate, "ok" | "freeMib" | "needMib" | "spillMib">, allOnCard: boolean, reserveMib: number): LoadVerdict {
  if (!e.ok || e.freeMib === null || e.needMib === null) return "unknown";
  if (e.spillMib > 0) return allOnCard ? "wont_load" : "spills";
  return e.freeMib - e.needMib < reserveMib ? "tight" : "fits";
}

export function estimateFit(o: LlamaOpts, freeMib: number | null): FitEstimate {
  const none = (reason: string): FitEstimate => ({
    ok: false, reason, freeMib, weightsMib: null, kvMib: null,
    overheadMib: FIT_COMPUTE_OVERHEAD_MIB, needMib: null, spillMib: 0,
    maxCtxOnGpu: null, measuredMib: null, source: "arithmetic", hostMib: null,
  });
  if (!o.model) return none("Pick a model to see whether it fits.");
  if (freeMib === null) return none("PROMPIT could not read this card's free memory, so it cannot estimate.");
  const dir = modelsDir();
  const path = joinPath(dir, o.model);
  if (!isFile(path)) return none("That model file is not in the models folder.");
  const info = ggufInfoCached(path);
  const perToken = kvBytesPerToken(info, kvCacheFor(o));
  if (!perToken) return none("This model does not declare the attention shape needed to size its cache.");
  let weightsMib: number;
  try { weightsMib = Deno.statSync(path).size / (1024 * 1024); } catch { return none("The model file could not be measured."); }
  if (o.mmproj) {
    try { weightsMib += Deno.statSync(joinPath(dir, o.mmproj)).size / (1024 * 1024); } catch { /* absent */ }
  }
  // Layers below the model's total mean part of the weights sit in system RAM.
  const layers = info?.blockCount ?? 0;
  const onGpuShare = layers > 0 && o.ngl < layers ? Math.max(0, o.ngl) / layers : 1;
  const weightsOnGpu = weightsMib * onGpuShare;
  const kvMib = (perToken * o.ctx) / (1024 * 1024);
  // v12.66: MTP's share, when this launch would pass it (mtpPlan).
  const plan = mtpPlan(o, dir);
  const mtpMib = mtpExtraMib(plan);
  const needMib = weightsOnGpu + kvMib + FIT_COMPUTE_OVERHEAD_MIB + mtpMib;
  const usableForKv = freeMib - weightsOnGpu - FIT_COMPUTE_OVERHEAD_MIB - mtpMib;
  const maxCtxOnGpu = usableForKv > 0
    ? Math.floor(Math.floor((usableForKv * 1024 * 1024) / perToken) / 1024) * 1024
    : 0;
  // v12.67: the arithmetic never moves the encoder (its figures overstate), so the match is with it on the card.
  const m = lastFitRecord(o, plan.kind !== "none", false);
  const measuredMib = m?.usedMib ?? null;
  return {
    ok: true, reason: "", freeMib,
    weightsMib: Math.round(weightsOnGpu), kvMib: Math.round(kvMib),
    overheadMib: FIT_COMPUTE_OVERHEAD_MIB, needMib: Math.round(needMib),
    spillMib: Math.max(0, Math.round(needMib - freeMib)),
    maxCtxOnGpu: Math.min(maxCtxOnGpu, info?.ctxTrain ?? maxCtxOnGpu),
    measuredMib, source: "arithmetic", hostMib: Math.round(weightsMib - weightsOnGpu),
    ...(mtpMib > 0 ? { mtpMib: Math.round(mtpMib) } : {}),
    ...(m?.sharedMib !== undefined ? { measuredSharedMib: m.sharedMib } : {}),
    ...(m?.spilled ? { measuredSpilled: true } : {}),
  };
}

/* --- what llama.cpp itself says a configuration needs (v12.15) -----------------
 *
 * The arithmetic above counts every layer at the full context. Measured on the
 * operator's models it was wrong by 4x to 50x: Qwen 3.5 / 3.6 / 3.8 keep a KV cache
 * on one layer in four (`full_attention_interval = 4`; the rest are recurrent), and
 * Gemma 4 declares its KV heads per layer, an array the header reader skips, with a
 * 1024-token sliding window on most layers. Gemma 4 12B at 32k: arithmetic 49,152 MiB
 * of cache, llama.cpp 992 MiB, and the card measured 7,784 MiB for the whole engine.
 *
 * llama.cpp ships `llama-fit-params` beside llama-server. With `--fit off --fit-print
 * on` it prints what the given arguments need on each device, without loading the
 * weights: 0.7 to 1.5 s, measured on both platforms. That is the engine's own
 * accounting, so it holds for every architecture the build can load. The fit line
 * asks it first, and the arithmetic stays as the fallback for a build without it.
 */
export const FIT_TOOL_TIMEOUT_MS = 20_000;

/** llama-fit-params beside the engine, or null. */
export function fitParamsBinary(): string | null {
  const bin = llamaBinary();
  if (!bin) return null;
  const p = joinPath(bin.replace(/[\\/][^\\/]+$/, ""), IS_WIN ? "llama-fit-params.exe" : "llama-fit-params");
  return isFile(p) ? p : null;
}

/** A tool's own flag set, asked once per build (path and mtime) through --help, as
 *  llama-server's is. A probe that fails is retried next time, never cached. */
const toolFlagsCache = new Map<string, Set<string>>();
async function toolFlags(bin: string): Promise<Set<string> | null> {
  const key = `${bin}|${statSafe(bin)?.mtime?.getTime() ?? 0}`;
  const had = toolFlagsCache.get(key);
  if (had) return had;
  try {
    const out = await new Deno.Command(bin, {
      args: ["--help"], stdout: "piped", stderr: "piped", stdin: "null", env: ENGINE_ENV_BLANKS,
      signal: AbortSignal.timeout(FIT_TOOL_TIMEOUT_MS),
    }).output();
    const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
    const found = new Set<string>();
    for (const m of text.matchAll(/(--[a-z0-9][a-z0-9-]*)/gi)) found.add(m[1]);
    if (!found.size) return null;
    if (toolFlagsCache.size > 16) toolFlagsCache.clear();
    toolFlagsCache.set(key, found);
    return found;
  } catch { return null; }
}

/** The arguments that decide memory, as llamaArgs passes them (a test holds the two
 *  together), limited to the flags the tool knows. No key and no port: the tool
 *  loads nothing and serves nothing. */
export function fitMemoryArgs(o: LlamaOpts, has: (f: string) => boolean, kv?: KvChoice): string[] {
  const a = ["--ctx-size", String(o.ctx), "--n-gpu-layers", String(o.ngl)];
  if (wantSlots2()) {
    if (has("--parallel") && has("--kv-unified")) a.push("--parallel", "2", "--kv-unified");
  } else if (has("--parallel")) a.push("--parallel", "1");
  if (has("--batch-size")) a.push("--batch-size", "2048");
  if (has("--ubatch-size")) a.push("--ubatch-size", String(ubatchPick(o, kv).size));
  if (has("--flash-attn")) a.push("--flash-attn", o.flashAttn ? "on" : "off");
  a.push(...kvArgs(kvCacheFor(o, has, kv)));
  a.push(...sharedHostArgs(has));
  return a;
}

/** The working buffer a launch passes (llama.cpp --ubatch-size), and why: the one owner, asked by the launch line
 *  and by the fit tool's arguments alike. Compute buffers scale with it, and that memory comes out of the same pool
 *  as the cache. 256 when the last load of these settings spilled into system RAM, or ran 256 because one had
 *  (v12.69, W2; kept, or the next start would go back to 512 and spill again), or when the card the driver last
 *  reported is small; 512 otherwise. `kv` asks as if KV QUANT were switched that way (fitFixes).
 *
 *  Measured on the Windows VM (a 20 GB NVIDIA card, build 11146), Qwen3.8 27B MTP Q4_K_M, 23 October 2026, one start
 *  each, figures right after the load (shared = what the driver put in system RAM):
 *                          shared   card free   text tok/s   long prompt (20,718 tokens)
 *    f16 32k, ubatch 512   1,224      266         43          148 tok/s, then 31 tok/s   spilled
 *    f16 32k, ubatch 256   1,044      282         55          607 tok/s, then 36 tok/s   spilled
 *    f16 28k, ubatch 512     960      290         55          -
 *    f16 28k, ubatch 256     818      336         59          -
 *    q8 40k,  ubatch 512     890      438         58          973 tok/s, then 53 tok/s   fits
 *    q8 40k,  ubatch 256     830      568         58          902 tok/s, then 51 tok/s   fits
 *  So on a load that spills, 256 reads a long prompt four times as fast and writes faster; on one that fits it
 *  costs about 7% of the reading speed. The scope expected reading to get slower in every case. Only a measured
 *  spill moves it, never the estimate: the estimate is made WITH these arguments. */
export function ubatchPick(o: LlamaOpts, kv?: KvChoice): { size: 256 | 512; why: "spill" | "card" | null } {
  const mtp = mtpPlan(o, modelsDir()).kind !== "none";
  const rec = lastFitRecord(o, mtp, false, kv) ?? lastFitRecord(o, mtp, true, kv);
  if (rec && (rec.spilled === true || rec.smallBatch === true)) return { size: 256, why: "spill" };
  const free = state().free_vram_mib;
  if (typeof free === "number" && free > 0 && free < 8192) return { size: 256, why: "card" };
  return { size: 512, why: null };
}

/** The start's line when the working buffer is halved because of a spill (v12.69, W2). */
export function ubatchNote(): string {
  return "[prompit] Smaller working buffer for this load (llama.cpp --ubatch-size 256): the last load with these settings spilled into system RAM. " +
    "Measured on Windows, a spilled load read a long prompt four times as fast with it and wrote faster; it stays until a setting that sizes the load changes.";
}

export interface FitPrint {
  devices: { name: string; model: number; context: number; compute: number }[];
  host: { model: number; context: number; compute: number } | null;
}

/** `--fit-print on`'s stdout: one line per device, "<name> <model> <context>
 *  <compute>" in MiB ("CUDA0 6390 992 527", "Host 540 0 48"). Anything else is
 *  ignored; nothing read means null, never zeros. Pure. */
export function parseFitPrint(text: string): FitPrint | null {
  const devices: FitPrint["devices"] = [];
  let host: FitPrint["host"] = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z][A-Za-z0-9_.-]*)\s+(\d+)\s+(\d+)\s+(\d+)$/.exec(line.trim());
    if (!m) continue;
    const row = { model: Number(m[2]), context: Number(m[3]), compute: Number(m[4]) };
    if (m[1] === "Host") host = row;
    else devices.push({ name: m[1], ...row });
  }
  return devices.length || host ? { devices, host } : null;
}

/** The fit line from llama.cpp's figures. `extraMib` is a vision encoder's file, which
 *  the tool does not load; `mtpMib` is MTP's share (v12.66), which it cannot count. The
 *  context that would still fit is extrapolated from the cache's size at this context,
 *  which overstates the cache of a sliding-window model, so "up to" stays on the safe
 *  side. Pure. */
export function fitFromLlamaCpp(p: FitPrint, freeMib: number | null, o: LlamaOpts, ctxTrain: number | null, extraMib: number, measuredMib: number | null, mtpMib = 0): FitEstimate {
  const sum = (k: "model" | "context" | "compute") => p.devices.reduce((s, d) => s + d[k], 0);
  const hostMib = p.host ? p.host.model + p.host.context + p.host.compute : null;
  if (!p.devices.length) {
    return {
      ok: false, reason: "llama.cpp sees no GPU on this machine, so this configuration would run on the CPU.",
      freeMib, weightsMib: null, kvMib: null, overheadMib: 0, needMib: null, spillMib: 0,
      maxCtxOnGpu: null, measuredMib, source: "llama.cpp", hostMib,
    };
  }
  const weightsMib = sum("model") + extraMib;
  const kvMib = sum("context");
  const overheadMib = sum("compute");
  const needMib = weightsMib + kvMib + overheadMib + mtpMib;
  let maxCtxOnGpu: number | null = null;
  if (freeMib !== null) {
    const room = freeMib - weightsMib - overheadMib - mtpMib;
    const perToken = o.ctx > 0 ? kvMib / o.ctx : 0;
    const raw = perToken > 0 ? Math.floor(Math.max(0, room) / perToken / 1024) * 1024 : (room > 0 ? (ctxTrain ?? o.ctx) : 0);
    maxCtxOnGpu = ctxTrain ? Math.min(raw, ctxTrain) : raw;
  }
  return {
    ok: true, reason: "", freeMib,
    weightsMib: Math.round(weightsMib), kvMib: Math.round(kvMib), overheadMib: Math.round(overheadMib),
    needMib: Math.round(needMib),
    spillMib: freeMib === null ? 0 : Math.max(0, Math.round(needMib - freeMib)),
    maxCtxOnGpu, measuredMib, source: "llama.cpp", hostMib,
    ...(mtpMib > 0 ? { mtpMib: Math.round(mtpMib) } : {}),
  };
}

/* One tool run at a time: a dragged slider must not stack CUDA contexts. Results are
 * kept per build, model file and arguments; a failure is not kept. */
const fitPrintCache = new Map<string, FitPrint>();
let fitChain: Promise<unknown> = Promise.resolve();

export async function llamaCppFitPrint(o: LlamaOpts, kv?: KvChoice): Promise<FitPrint | null> {
  const bin = fitParamsBinary();
  if (!bin || !o.model) return null;
  const flags = await toolFlags(bin);
  if (!flags || !flags.has("--fit-print") || !flags.has("--fit")) return null;
  // v12.69 (W3): a question asked as if KV QUANT were on is answered only by a tool that takes the cache flags; an
  // f16 figure handed back under that name would make the press look better or worse than it is.
  if (kv !== undefined && kv !== "f16" && !kvQuantPassed(o, (f) => flags.has(f), kv)) return null;
  const model = joinPath(modelsDir(), o.model);
  const ms = statSafe(model);
  if (!ms || !ms.isFile) return null;
  const args = ["--model", model, ...fitMemoryArgs(o, (f) => flags.has(f), kv), "--fit", "off", "--fit-print", "on"];
  const key = [bin, statSafe(bin)?.mtime?.getTime() ?? 0, ms.size, ms.mtime?.getTime() ?? 0, ...args].join("|");
  const had = fitPrintCache.get(key);
  if (had) return had;
  const run = fitChain.then(async () => {
    try {
      const out = await new Deno.Command(bin, {
        args, stdout: "piped", stderr: "piped", stdin: "null", env: ENGINE_ENV_BLANKS,
        signal: AbortSignal.timeout(FIT_TOOL_TIMEOUT_MS),
      }).output();
      if (!out.success) return null;
      return parseFitPrint(new TextDecoder().decode(out.stdout.subarray(0, 64 * 1024)));
    } catch { return null; }
  });
  fitChain = run.catch(() => null);
  const r = await run;
  if (r) {
    if (fitPrintCache.size > 64) fitPrintCache.clear();
    fitPrintCache.set(key, r);
  }
  return r;
}

/* --- the card as a MODEL sees it (v12.15) ----------------------------------------
 *
 * "Free" from nvidia-smi leaves out what PROMPIT's own engine already holds. So with
 * a model loaded, the fit line judged the next configuration against the card minus
 * the engine it would replace, and the model picker, which reads the last figure
 * recorded, called models that run fully on the card "won't fit". While PROMPIT's
 * engine runs, the free memory for a model is what was free just before it started
 * (or more, if something else has let go since).
 */
export let engineFreeAtStart: { gen: number; mib: number; sharedPartMib: number | null } | null = null;

/** Pure: the free memory a model can count on. */
export function modelBasisFree(raw: number, engineRunning: boolean, freeAtStart: number | null): number {
  return engineRunning && freeAtStart !== null ? Math.max(raw, freeAtStart) : raw;
}

export function forModels(raw: number): number {
  const s = engineFreeAtStart;
  return modelBasisFree(raw, !!llama.child && s !== null && s.gen === llama.gen, s ? s.mib : null);
}

/** Steam Deck part 3 (review): the shared part (GTT) a picture can count on once PROMPIT's engine is stopped for it, as
 *  forModels does for the whole pool: what was free of that part just before the engine started, or more. Counting the
 *  engine's whole footprint back instead (forModels(raw) - raw) added its share of the VRAM as well, so a picture read up
 *  to that much more room than stopping the engine gives. No reading of the part at the start: the part now. */
export function sharedPartForModels(part: number): number {
  const s = engineFreeAtStart;
  return modelBasisFree(part, !!llama.child && s !== null && s.gen === llama.gen, s ? s.sharedPartMib : null);
}

export async function vramForModelsMib(): Promise<number | null> {
  const raw = await queryFreeVramMib();
  return raw === null ? null : forModels(raw);
}

/* --- a GPU the engine cannot see (v12.15) -----------------------------------------
 *
 * Measured: the Linux CUDA build of llama.cpp needs libcudart.so.12 and
 * libcublas.so.12, which llama.cpp publishes as a separate cudart download. Without
 * them its CUDA backend does not load, `--list-devices` prints "(none)", and the engine
 * runs on the CPU: 7.5 GB of a 10 GB machine's RAM, and PROMPIT said nothing.
 */
const deviceCache = new Map<string, string[] | null>();

/** This build listed at least one device at its last `--list-devices` (v12.56). False when it
 *  listed none, when it does not print the list, and before the first check: "auto" reads a
 *  model with direct I/O only where a card was seen (autoLoadMode). */
export let engineCardSeen = false;
export function setEngineCardSeenForTest(v: boolean): void { engineCardSeen = v; }

/** `--list-devices`: the devices after "Available devices:", [] for "(none)", null
 *  when the build does not print the list. Pure. */
export function parseDeviceList(text: string): string[] | null {
  const at = text.indexOf("Available devices:");
  if (at < 0) return null;
  const out: string[] = [];
  for (const line of text.slice(at).split(/\r?\n/).slice(1)) {
    const t = line.trim();
    if (!t) continue;
    const m = /^([A-Za-z][A-Za-z0-9_]*):\s+(.+)$/.exec(t);
    if (!m) break;
    out.push(`${m[1]}: ${m[2]}`);
  }
  return out;
}

/** Library names `ldd` reports as "not found". Pure. */
export function missingFromLdd(text: string): string[] {
  return [...text.matchAll(/^\s*(\S+)\s+=>\s+not found/gm)].map((m) => m[1]);
}

/** What the text says, from what was measured. Null unless the driver reports an
 *  NVIDIA card AND the engine listed no device at all. Pure. */
export function gpuWarningText(devices: string[] | null, nvidiaCard: boolean, backend: { cuda: boolean; missing: string[] } | null): string | null {
  if (!nvidiaCard || devices === null || devices.length > 0) return null;
  const head = "The NVIDIA driver reports a card, but this llama-server lists no GPU device, so it would run on the CPU, slowly and in system RAM.";
  if (backend && !backend.cuda) return `${head} This llama.cpp build has no CUDA backend beside it; use llama.cpp's CUDA build.`;
  if (backend && backend.missing.length) {
    return `${head} Its CUDA backend cannot load: ${backend.missing.join(", ")} ${backend.missing.length === 1 ? "is" : "are"} missing. ` +
      "llama.cpp publishes these as a separate cudart download for each CUDA build; they go in the same folder as llama-server.";
  }
  return `${head} Its CUDA backend did not load; the engine's log says why.`;
}

async function cudaBackendState(bin: string): Promise<{ cuda: boolean; missing: string[] } | null> {
  const dir = bin.replace(/[\\/][^\\/]+$/, "");
  if (IS_WIN) {
    if (!isFile(joinPath(dir, "ggml-cuda.dll"))) return { cuda: false, missing: [] };
    let names: string[] = [];
    try { names = [...Deno.readDirSync(dir)].map((e) => e.name.toLowerCase()); } catch { return null; }
    const need: [RegExp, string][] = [[/^cudart64_\d+\.dll$/, "cudart64_*.dll"], [/^cublas64_\d+\.dll$/, "cublas64_*.dll"]];
    return { cuda: true, missing: need.filter(([re]) => !names.some((n) => re.test(n))).map(([, label]) => label) };
  }
  if (Deno.build.os !== "linux") return null;
  const lib = joinPath(dir, "libggml-cuda.so");
  if (!isFile(lib)) return { cuda: false, missing: [] };
  try {
    // ldd reads what the operator's own engine build links against; PROMPIT already
    // runs that build, so this adds no trust it did not already extend.
    const out = await new Deno.Command("/usr/bin/ldd", { args: [lib], stdout: "piped", stderr: "null", stdin: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(10_000) }).output();
    return { cuda: true, missing: missingFromLdd(new TextDecoder().decode(out.stdout)) };
  } catch { return null; }
}

/** What the build prints for `--list-devices`, both streams. */
async function listDevicesText(bin: string): Promise<string> {
  const out = await new Deno.Command(bin, {
    args: ["--list-devices"], stdout: "piped", stderr: "piped", stdin: "null", env: ENGINE_ENV_BLANKS,
    signal: AbortSignal.timeout(FIT_TOOL_TIMEOUT_MS),
  }).output();
  return new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
}

/** Ask the build which devices it sees (once per build), and set llama.gpuWarning.
 *  `fresh` asks the build again whatever is remembered (v12.56): the list is kept per build for
 *  as long as PROMPIT runs, and a card can stop answering in that time (a resume from sleep, a
 *  driver update, a passed-through card dropping out). A start that is about to rest a choice
 *  on the card does not take it from memory. `ask` is the build's own answer; a parameter so a
 *  test can be the build. */
export async function refreshGpuWarning(fresh = false, ask: (bin: string) => Promise<string> = listDevicesText): Promise<string | null> {
  const bin = llamaBinary();
  if (!bin) { llama.gpuWarning = null; return null; }
  const key = `${bin}|${statSafe(bin)?.mtime?.getTime() ?? 0}`;
  let devices = fresh ? undefined : deviceCache.get(key);
  if (devices === undefined) {
    try {
      devices = parseDeviceList(await ask(bin));
      if (deviceCache.size > 16) deviceCache.clear();
      deviceCache.set(key, devices);
    } catch {
      // Not remembered, and what was remembered goes with it: the next check asks again.
      deviceCache.delete(key);
      devices = null;
    }
  }
  engineCardSeen = Array.isArray(devices) && devices.length > 0;
  // Steam Deck part 1: an AMD reading is not an NVIDIA driver, and must not draw CUDA advice.
  const nvidia = (await queryFreeVramMib()) !== null && vramKind === "nvidia";
  const backend = devices !== null && devices.length === 0 && nvidia ? await cudaBackendState(bin) : null;
  llama.gpuWarning = gpuWarningText(devices ?? null, nvidia, backend);
  return llama.gpuWarning;
}

/* --- how the model file is read (v12.16) ------------------------------------------
 *
 * Measured on both platforms' current builds (b11146 Windows, b11205 Linux):
 * `--no-mmap` is gone, replaced by `--load-mode auto|none|mmap|mlock|mmap+mlock|dio`.
 * PROMPIT passed `--no-mmap` only when the build had it, so on these builds its "off"
 * default silently became llama.cpp's own (mmap) while the control still said off.
 *
 * In a 10 GB VM, loading a 15 GB model through the file cache pushed the browser to
 * swap (swap-in 8 MB/s, 28% iowait) until it stalled and lost tabs. `dio` reads the file
 * past that cache. "auto" is the default and passes exactly what PROMPIT passed before
 * this: nothing on a build with --load-mode, `--no-mmap` on one without it. So nothing
 * changes for anyone who does not choose.
 */
export const LOAD_MODES = ["auto", "none", "mmap", "dio"] as const;
export type LoadMode = typeof LOAD_MODES[number];

/** The one owner of an options record's load mode. Settings saved before v12.16 carry
 *  only `mmap`: on becomes "mmap", off becomes "auto" (what off actually did). Pure. */
export function loadModeOf(o: Pick<LlamaOpts, "mmap" | "load">): LoadMode {
  if (o.load && (LOAD_MODES as readonly string[]).includes(o.load)) return o.load;
  return o.mmap ? "mmap" : "auto";
}

/** What a launch line actually asks of llama-server (v12.19), for the loop's ENGINE line and
 *  the settings kept with the chat. Read off the arguments themselves, so it says what the
 *  engine was STARTED with, not what the settings say now: KV quantisation is passed only with
 *  flash attention on and a build that has the flags (kvQuantPassed), and a load mode depends
 *  on the build too. Keeps no path, and never the list itself, which carries the engine's key.
 *  Pure. */
export interface LaunchFacts { kvQuant: boolean;
  /** Next version: the cache the line passed, as one of KV QUANT's choices (launchKv); "f16" when it passed none. */
  kv: KvChoice; load: string; decoding: string; cacheReuse: boolean; visionCpu: boolean; ubatch?: number;
  /** v12.103: a Strata engine PROMPIT passes no KV format to: its cache is not known, and no record names one. */
  kvUnknown?: true;
  /** DFlash: the draft is a DFlash drafter (`--spec-type draft-dflash`); decoding stays "draft", so the records compare. */
  drafter?: "dflash" }
export function launchFacts(args: readonly string[]): LaunchFacts {
  const at = args.indexOf("--load-mode");
  const mode = at >= 0 ? String(args[at + 1] ?? "") : "";
  const load = mode === "none" ? "up front" : mode === "dio" ? "direct I/O" : mode ? mode
    : args.includes("--no-mmap") ? "up front" : "auto";
  // v12.67: cacheReuse too, so the fault watch names exactly what the running engine was given.
  // v12.69 (W2): the working buffer, so the records say what ran.
  const ub = args.indexOf("--ubatch-size");
  const ubatch = ub >= 0 ? Number(args[ub + 1]) : NaN;
  return { kvQuant: args.includes("--cache-type-k"), kv: launchKv(args), load, decoding: launchDecoding(args), cacheReuse: args.includes("--cache-reuse"), visionCpu: args.includes("--no-mmproj-offload"), ...(Number.isInteger(ubatch) && ubatch > 0 ? { ubatch } : {}), ...(launchDrafter(args) ? { drafter: "dflash" as const } : {}) };
}

/** Next version: the cache a launch line passes, read off its two flags, as one of KV QUANT's choices. PROMPIT alone writes
 *  them (kvArgs; no engine option can), so a pair no choice has is not expected: it reads as f16, the cache the line did
 *  not pass by any name PROMPIT knows. Pure. */
export function launchKv(args: readonly string[]): KvChoice {
  const at = (f: string) => { const i = args.indexOf(f); return i >= 0 ? String(args[i + 1] ?? "") : "f16"; };
  return kvChoiceFor(at("--cache-type-k"), at("--cache-type-v")) ?? "f16";
}

/** Next version: the launch line's flags for a cache (KV_CHOICES): none for f16, both types otherwise. Pure. */
export function kvArgs(kv: KvChoice): string[] {
  const c = KV_CHOICES[kv];
  return kv === "f16" ? [] : ["--cache-type-k", c.k, "--cache-type-v", c.v];
}

/** DFlash: whether a launch line drafts with a DFlash drafter. Pure. */
export function launchDrafter(args: readonly string[]): boolean {
  const at = args.indexOf("--spec-type");
  return at >= 0 && args[at + 1] === "draft-dflash" && (args.includes("--model-draft") || args.includes("--spec-draft-model"));
}

/** The decoding a launch line asks for (v12.66), named as the DECODING setting names it: MTP
 *  set where it cannot run (no layer, no head, a build without it) is started plain, and the
 *  records say what ran. Pure. */
export function launchDecoding(args: readonly string[]): string {
  const at = args.indexOf("--spec-type");
  const spec = at >= 0 ? String(args[at + 1] ?? "") : "";
  if (spec === "draft-mtp") return "mtp";
  if (spec.startsWith("ngram-")) return "ngram";
  if (args.includes("--model-draft") || args.includes("--spec-draft-model")) return "draft";
  return "plain";
}

/** The flags for a load mode on this build. Pure. */
export function loadModeArgs(mode: LoadMode, has: (f: string) => boolean): string[] {
  // A build whose flags are unknown answers yes to every flag (hasFlag), and "auto"
  // then passes nothing: no flag the build might refuse.
  if (has("--load-mode")) return mode === "auto" ? [] : ["--load-mode", mode];
  // A build from before --load-mode: what PROMPIT always passed there. It loads up front
  // for "auto" and "none", and for "dio", whose nearest it is; "mmap" is that build's default.
  return mode !== "mmap" && has("--no-mmap") ? ["--no-mmap"] : [];
}

/* --- "auto", when the model cannot fit in RAM (v12.56) ------------------------------
 *
 * The operator, 13 October 2026: "70-80s on the Windows VM will hurt its real-world agentic
 * deployment ... I don't want to break or lower anything, just an optimization that won't hurt
 * those above the baseline."
 *
 * Measured that day with the engine alone, Qwen3.8 27B Q4_K_M and its vision file (17.4 GB) on
 * two machines with 12 GB of RAM, every layer on the card:
 *   Windows VM  auto 89-131 s, available memory down to 21-290 MiB, a 4 GB stand-in program
 *               pushed out of memory whole; direct I/O 69-77 s and up front 75-82 s, the
 *               stand-in untouched.
 *   Linux VM    auto 71-103 s with up to 2.7 GB of the stand-in pushed to swap; direct I/O
 *               45-49 s, nothing pushed out; up front 45-56 s, 0.5 GB pushed out once.
 * And a model that FITS (6.4 GB on 11.4 GB, Ubuntu): auto and up front load again in 2 s from
 * the system's file cache, where direct I/O takes its 18-20 s every time. So direct I/O is
 * right only where that cache could never hold the file.
 *
 * "auto" therefore starts the engine with direct I/O when ALL of these hold, and is what it
 * was in every other case:
 *   - the model and its vision file together are larger than this machine's RAM;
 *   - every layer goes to the card, and this build lists a card. A layer left to the CPU is
 *     ordinary memory under direct I/O where a mapped file can be paged, so a model that is
 *     partly on the CPU is left alone (that case was not measured);
 *   - this build's own --help lists the value: `dio`, or `none` (up front) on a build that
 *     lists that one and not `dio`.
 * A mode the operator picked is never changed. Anything not known (the RAM, a file's size,
 * the build's values, its devices) leaves auto as it was. A model split into several files is
 * measured by its first file only, which errs the same way.
 */
export interface AutoLoadFacts {
  ramMib: number | null;
  /** The model and its vision file, as the launch line names them; null when the model's size is not known. */
  filesMib: number | null;
  allOnCard: boolean;
  cardSeen: boolean;
  /** The values the build lists under --load-mode; null before its --help has been read. */
  modes: ReadonlySet<string> | null;
}

/** The mode the engine is started with, for a stored one. Pure. */
export function autoLoadMode(stored: LoadMode, f: AutoLoadFacts): LoadMode {
  if (stored !== "auto") return stored;
  if (!f.ramMib || f.ramMib <= 0 || !f.filesMib || f.filesMib <= f.ramMib) return "auto";
  if (!f.allOnCard || !f.cardSeen || !f.modes) return "auto";
  return f.modes.has("dio") ? "dio" : f.modes.has("none") ? "none" : "auto";
}

/** The values `--load-mode` lists in a build's --help (v12.56). b11146 and b11433 print one
 *  "- name: ..." line per value under the flag, up to the next flag's own line. Empty for a
 *  build without the flag, or one that words its help another way. Pure. */
export function helpLoadModes(help: string): Set<string> {
  const out = new Set<string>();
  const lines = help.split(/\r?\n/);
  const at = lines.findIndex((l) => /(?:^|\s)--load-mode(?:\s|$)/.test(l));
  if (at < 0) return out;
  for (const line of lines.slice(at + 1)) {
    const m = /^\s+-\s+([a-z][a-z0-9+]*):/.exec(line);
    if (m) { out.add(m[1]); continue; }
    // The next flag's line ends the entry; a wrapped description, a blank line or "(env: ...)" does not.
    if (/^\s*-{1,2}[A-Za-z]/.test(line)) break;
  }
  return out;
}

/** The values `--spec-type` lists in a build's --help (v12.66). b11146 prints them on the flag's
 *  own line, comma-separated ("--spec-type none,draft-simple,draft-eagle3,draft-mtp,..."); a
 *  bracketed "[a|b]" list is read too. Empty for a build without the flag, or one that words its
 *  help another way, which mtpPlan treats as not known. Pure. */
export function helpSpecTypes(help: string): Set<string> {
  const out = new Set<string>();
  // The flag's own line (after any aliases), never a description that mentions it.
  const m = /^[ \t]*(?:-[A-Za-z0-9-]+,[ \t]*)*--spec-type[ \t]+([A-Za-z0-9*_,|[\]-]+)/m.exec(help);
  if (!m) return out;
  for (const v of m[1].replace(/[[\]]/g, "").split(/[,|]/)) if (v) out.add(v);
  return out;
}

/** What autoLoadMode is asked with, for these options on this machine. */
export function autoLoadFacts(o: LlamaOpts, dir: string): AutoLoadFacts {
  const mib = (name: string): number | null => {
    const st = statSafe(joinPath(dir, name));
    return st && st.isFile ? st.size / (1024 * 1024) : null;
  };
  let filesMib = o.model ? mib(o.model) : null;
  if (filesMib !== null && o.mmproj && hasFlag("--mmproj")) filesMib += mib(o.mmproj) ?? 0;
  const layers = filesMib !== null ? (ggufInfoCached(joinPath(dir, o.model))?.blockCount ?? 0) : 0;
  return {
    ramMib: machineRamMib, filesMib,
    allOnCard: layers > 0 ? o.ngl >= layers : o.ngl >= 99,
    cardSeen: engineCardSeen, modes: llama.loadModes,
  };
}

/** A stored auto would be started another way than auto IF this build lists a card: the one
 *  case where a start asks the build for its devices again (refreshGpuWarning's `fresh`). */
export function autoLoadNeedsCard(o: LlamaOpts, dir: string): boolean {
  const stored = loadModeOf(o);
  return autoLoadMode(stored, { ...autoLoadFacts(o, dir), cardSeen: true }) !== stored;
}

/** What the rule chose for a stored "auto", read off the launch line itself: on a build with
 *  --load-mode "auto" passes nothing, so a value there under a stored auto is the rule's. Pure. */
export function autoLoadPicked(stored: LoadMode, args: readonly string[]): "dio" | "none" | null {
  if (stored !== "auto") return null;
  const at = args.indexOf("--load-mode");
  const v = at >= 0 ? args[at + 1] : "";
  return v === "dio" || v === "none" ? v : null;
}

/** The line said in the engine's log when the rule chose, with the two figures it compared. */
export function autoLoadNote(picked: "dio" | "none", f: Pick<AutoLoadFacts, "ramMib" | "filesMib">): string {
  const gb = (mib: number | null) => ((mib ?? 0) / 1024).toFixed(1) + " GB";
  return `[prompit] LOAD MODE auto: this model's files (${gb(f.filesMib)}) are larger than this machine's RAM (${gb(f.ramMib)}) ` +
    `and every layer goes to the card, so the engine is started with ${picked === "dio" ? "direct I/O (--load-mode dio)" : "up front (--load-mode none)"}. ` +
    `Mapping a file that cannot fit in RAM loads slower and pushes other programs out of memory. A mode you pick under MMAP is never changed.`;
}

/* --- llama-server's host prompt cache (v12.16) ---------------------------------------
 *
 * Both current builds keep already-processed prompts in system RAM, up to 8,192 MiB by
 * default (`--cache-ram`). PROMPIT passed nothing. Measured in a 10 GB VM on Qwen3.8
 * 27B: every new 15.7k-token prompt added a 1,582 MiB entry, the engine's RAM climbed
 * 0.66, 2.2, 3.8, 5.4, 6.0 to 6.4 GB, available RAM fell from 7.9 to 1.4 GB and free swap
 * from 3.1 to 1.0 GB. Earlier the kernel OOM-killed the engine at 5.9 GB. No checkpoint
 * lines appeared, so --ctx-checkpoints is left alone.
 *
 * A quarter of the machine's RAM goes to that cache, and a limit is passed only when that
 * quarter is below llama.cpp's own default: a machine with 32 GB or more is untouched.
 * The cache only spares re-processing when switching between conversations; the running
 * conversation's own cache lives in the slot, on the card.
 */
export const CACHE_RAM_SHARE = 0.25;
/** A machine sold as 32 GB reports a little less (for example 32,000 MiB, where a
 *  quarter would have been 7,936 against llama.cpp's 8,192). From this much up, nothing is
 *  passed and llama.cpp's own default stands. */
export const CACHE_RAM_UNTOUCHED_FROM_MIB = 30 * 1024;

/** The limit for a machine with this much RAM, or null to leave llama.cpp's default. Pure. */
export function cacheRamMib(totalMib: number | null): number | null {
  if (!totalMib || totalMib <= 0 || totalMib >= CACHE_RAM_UNTOUCHED_FROM_MIB) return null;
  return Math.floor((totalMib * CACHE_RAM_SHARE) / 256) * 256;
}

/* --- llama.cpp's context checkpoints (v12.57) -------------------------------------------
 *
 * llama-server keeps a snapshot of a conversation's state with each request, in the engine's own memory, up to 32 per
 * slot by default (`--ctx-checkpoints`). PROMPIT passed nothing. MEASURED on the Windows VM, 14 October 2026 (build
 * 11146, Qwen3.8 27B, 32k, vision, the bench's flags; scratchpad memexp.ts, 16 requests shaped like a Pump step's):
 * every request added about 300 MiB and kept it, prompt cache on or off; with `--ctx-checkpoints 0` the growth was
 * gone. Up to 32 of them is some 9.6 GB, and Windows counts that against RAM plus the page file, where the model on the
 * card already takes most of the limit (20.2 GB of 32 GiB there, about 6.5 GB left): two bench runs died of "bad
 * allocation" at 15 and 24 minutes. Without them, a request that kept the whole earlier prompt and added to it re-read
 * only what it added, as with them; a request cut deep into the prompt re-read more (12,000 tokens against 4,016).
 * Four is the cap: about 1.2 GB there. What it costs a real run is measured on the bench, not assumed.
 */
export const LLAMA_CTX_CHECKPOINTS = 4;

/** This machine's RAM, read once per process at the first engine start. */
export let machineRamMib: number | null = null;
export function setMachineRamMibForTest(v: number | null): void { machineRamMib = v; }

export async function readMachineRamMib(): Promise<number | null> {
  if (machineRamMib !== null) return machineRamMib;
  try {
    if (Deno.build.os === "linux") {
      // Deno refuses /proc/meminfo to anything short of --allow-all ("Requires all access",
      // measured under prompit.sh's own flags), so it is read by cat, which the server may run.
      const cat = ["/usr/bin/cat", "/bin/cat"].find((p) => isFile(p));
      if (cat) {
        const out = await new Deno.Command(cat, { args: ["/proc/meminfo"], stdin: "null", stdout: "piped", stderr: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(5_000) }).output();
        const m = /^MemTotal:\s+(\d+)\s+kB/m.exec(new TextDecoder().decode(out.stdout));
        machineRamMib = m ? Math.floor(Number(m[1]) / 1024) : null;
      }
    } else if (IS_WIN) {
      const mod = await loadPty();
      machineRamMib = mod ? mod.totalPhysicalMib(systemRoot()) : null;
    }
  } catch { machineRamMib = null; }
  return machineRamMib;
}

/** The video fix map (F14): this machine's RAM plus page file on Windows (commitLimitMib), read once per process; null
 *  elsewhere, or when it cannot be read. */
export let machineCommitMib: number | null = null;

export async function readMachineCommitMib(): Promise<number | null> {
  if (machineCommitMib !== null || !IS_WIN) return machineCommitMib;
  try {
    const mod = await loadPty();
    machineCommitMib = mod ? mod.commitLimitMib(systemRoot()) : null;
  } catch { machineCommitMib = null; }
  return machineCommitMib;
}

/* --- the vision file, kept in the file cache while the model loads (v12.56, Windows) ---
 *
 * Measured on the operator's Windows VM, 13 October 2026 (12 GB of RAM; b11146 and b11433;
 * every load mode): about 26 s of every load was the 0.9 GB vision file. llama.cpp reads it
 * through a C++ stream, about 4,090 bytes a call, and by the time the main model is ready the
 * file is no longer in the system's file cache, even when it was read whole just before the
 * load: the disk then served 811-854 MB in about 70,000 small requests. The same calls against
 * a cached file cost 0.7 s. WHY Windows drops the file during the load was not established.
 *
 * Reading the file whole again every 3, 5 or 20 s while the engine loaded kept it cached: that
 * phase fell to under 1 s, and the engine answered at 49.2-49.6 s in place of 74-77 (direct I/O
 * and up front alike). A pass from the cache took 0.13-0.24 s. With the MODEL mapped on a
 * machine it does not fit, the passes came from the disk (1.5-3.2 s each) and that one load was
 * a little slower (137 s against 126-131), so a pass from the disk after the opening one ends
 * the loop.
 *
 * It is a loop inside one engine start, never a service. It ends when the engine says the
 * vision file is loaded, when it answers, exits or is stopped, at a slow pass, or at the load
 * time limit. The bytes are read into one buffer and thrown away. Windows only: on Linux the
 * same 17.4 GB loaded at the disk's own rate, which leaves no room for the penalty (its vision
 * phase alone was not timed).
 */
export const VISION_WARM_EVERY_MS = 5_000;
/** A pass after the first that takes longer than this came from the disk: the cache is not
 *  holding the file (measured: 0.13-0.24 s from the cache, 1.5-3.2 s from the disk). */
export const VISION_WARM_SLOW_MS = 1_000;
/** Only a vision file this small against the machine's RAM is kept warm (measured: 0.9 GB on
 *  12 GB). A larger one would cost the cache more than the load gains. */
export const VISION_WARM_MAX_SHARE = 0.125;
/** How often the loop looks up from its wait, so it ends with the load and not seconds after. */
export const VISION_WARM_LOOK_MS = 250;

/** The file a start keeps warm: the very path its launch line names, or null. Pure. */
export function visionWarmPath(args: readonly string[], windows: boolean, ramMib: number | null, sizeMib: (path: string) => number | null): string | null {
  if (!windows || !ramMib || ramMib <= 0) return null;
  const at = args.indexOf("--mmproj");
  const path = at >= 0 ? String(args[at + 1] ?? "") : "";
  if (!path) return null;
  const mib = sizeMib(path);
  return mib !== null && mib > 0 && mib <= ramMib * VISION_WARM_MAX_SHARE ? path : null;
}

export type WarmEnd = "loaded" | "gone" | "slow" | "limit" | "unreadable";

/** The loop, with its reads, its clock and its reason to end handed in, so it can be driven
 *  without a disk or an engine. `pass` reads the file once and resolves to the time that took
 *  in ms. Never throws. */
export async function warmLoop(d: {
  pass: () => Promise<number>; done: () => WarmEnd | null; sleep: (ms: number) => Promise<void>;
  everyMs?: number; slowMs?: number; lookMs?: number;
}): Promise<{ passes: number; end: WarmEnd }> {
  const every = d.everyMs ?? VISION_WARM_EVERY_MS, slow = d.slowMs ?? VISION_WARM_SLOW_MS, look = Math.max(1, d.lookMs ?? VISION_WARM_LOOK_MS);
  let passes = 0;
  for (;;) {
    const end = d.done();
    if (end) return { passes, end };
    let ms: number;
    try { ms = await d.pass(); } catch { return { passes, end: "unreadable" }; }
    passes++;
    // The opening pass may come from the disk (a file not read since the machine started). A
    // later one that does means the cache is not holding the file: reading it again would only
    // compete with the engine for the disk.
    if (passes > 1 && ms > slow) return { passes, end: "slow" };
    for (let waited = 0; waited < every && !d.done(); waited += look) await d.sleep(look);
  }
}

/** One read of a whole file through the system's cache, 1 MiB at a time into a buffer that is
 *  thrown away. Resolves to the ms it took. `stop` ends a pass early. `open` is Deno's own, and a
 *  parameter only so a test can count that every file opened is closed: Deno 2.9.7's test runner
 *  does not report a file left open (measured, three shapes). */
export async function readWholeOnce(path: string, buf: Uint8Array, stop: () => boolean, open: typeof Deno.open = Deno.open): Promise<number> {
  const t0 = performance.now();
  const f = await open(path, { read: true });
  try {
    for (let n = 1; (await f.read(buf)) !== null; n++) {
      if (n % 64 === 0 && stop()) break;
    }
  } finally { try { f.close(); } catch { /* already closed */ } }
  return performance.now() - t0;
}

/** Why a start's loop is over, or null while its engine is still loading: the start no longer
 *  owns the engine or the engine is gone; the engine has the file (its own line, or it answers);
 *  the load time limit. Pure. */
export function warmDone(s: { owns: boolean; child: boolean; loaded: boolean; starting: boolean; sinceMs: number; limitMs: number }): WarmEnd | null {
  if (!s.owns || !s.child) return "gone";
  if (s.loaded || !s.starting) return "loaded";
  return s.sinceMs > s.limitMs ? "limit" : null;
}

/** The generation whose engine has said its vision file is loaded. */
let visionLoadedGen = -1;
/** Called with each line of the running engine's log. */
export function noteVisionLoaded(line: string): void {
  if (/loaded multimodal model/i.test(line)) visionLoadedGen = llama.gen;
}

/** Next version: why the running engine dropped --cache-reuse, if it said so. llama.cpp switches it off at load, with a
 *  warning and no error, when a vision file is loaded ("not supported by multimodal") or when the model's memory cannot
 *  be shifted, as on hybrid and recurrent models ("not supported by this context"); server-context.cpp, b11945 and
 *  b11977. CACHE REUSE then read ON while it did nothing. Keyed to the engine generation, like visionLoadedGen. */
export type CacheReuseOff = "vision" | "model";
let cacheReuseOff: { gen: number; why: CacheReuseOff } | null = null;

/** Which of the two warnings this log line is, or null. Pure. */
export function cacheReuseOffIn(line: string): CacheReuseOff | null {
  if (/cache_reuse is not supported by multimodal/i.test(line)) return "vision";
  if (/cache_reuse is not supported by this context/i.test(line)) return "model";
  return null;
}

/** Called with each line of the running engine's log. */
export function noteCacheReuseOff(line: string): void {
  const why = cacheReuseOffIn(line);
  if (why) cacheReuseOff = { gen: llama.gen, why };
}

/** Why the RUNNING engine dropped CACHE REUSE, or null: none running, not passed, or nothing said. */
export function cacheReuseOffNow(): CacheReuseOff | null {
  return llama.child && llama.launch?.cacheReuse && cacheReuseOff && cacheReuseOff.gen === llama.gen ? cacheReuseOff.why : null;
}

/** What the loop says in the engine's log when it ends. No path: the launch line above it has it. */
export function visionWarmNote(r: { passes: number; end: WarmEnd }): string {
  const why = r.end === "loaded" ? "the engine has loaded it"
    : r.end === "slow" ? "a read came from the disk, so the cache is not holding the file (memory is short); the engine reads it from the disk, as it did before v12.56"
    : r.end === "limit" ? "the load time limit passed"
    : r.end === "unreadable" ? "the file could not be read"
    : "the engine stopped";
  return `[prompit] the vision file was kept in the system's file cache while the model loaded: ${r.passes} read${r.passes === 1 ? "" : "s"}, ended because ${why}.`;
}

/** Started beside the engine, for the start that owns `gen`. Returns at once: null when this
 *  start keeps nothing warm, else the loop's own end, which nothing in PROMPIT waits for. */
export function startVisionWarm(args: readonly string[], gen: number): Promise<{ passes: number; end: WarmEnd }> | null {
  const path = visionWarmPath(args, IS_WIN, machineRamMib, (p) => {
    const st = statSafe(p);
    return st && st.isFile ? st.size / (1024 * 1024) : null;
  });
  if (!path) return null;
  const buf = new Uint8Array(1024 * 1024);
  const t0 = Date.now();
  const done = (): WarmEnd | null => warmDone({
    owns: llama.gen === gen, child: !!llama.child, loaded: visionLoadedGen === gen, starting: llama.starting,
    sinceMs: Date.now() - t0, limitMs: LLAMA_LOAD_TIMEOUT_MS,
  });
  return warmLoop({ pass: () => readWholeOnce(path, buf, () => done() !== null), done, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) })
    .then((r) => {
      // Said only to the start it belongs to: a newer one has its own loop and its own line.
      try { if (llama.gen === gen) broadcast({ event: "LLAMA_LOG", severity: "info", is_error: false, payload: visionWarmNote(r) }); } catch { /* nobody listening */ }
      return r;
    });
}

/* --- MTP, multi-token prediction (v12.66) --------------------------------------------
 *
 * The operator, 21 October 2026: "I thought MTP support is already built since it's a speed
 * bump. Go ahead and build it". It was not: DECODING accepted "mtp" and passed nothing, so an
 * MTP model ran plain.
 *
 * llama.cpp drafts a few tokens with the model's own MTP layer (`--spec-type draft-mtp`), or
 * with an MTP head file loaded beside a model that has none (Gemma 4's "assistant" files), and
 * the main model checks them in one pass. It never turns this on by itself. Measured on the
 * Windows VM (a 20 GB NVIDIA card, build 11146), PROMPIT's own requests, thinking capped:
 *   Qwen3.8 27B MTP Q4_K_M  plain 32-33 tok/s; MTP 51-63 on code, 38-45 on prose (16k f16 or
 *                           32k q8_0 cache, vision on or off, one or two slots). At 32k f16
 *                           with vision the model already did not fit the card, and MTP made
 *                           it worse: prompt reading 1,040 -> 187 tok/s.
 *   Gemma 4 26B A4B + head  plain ~133 tok/s; MTP 139-170.
 * The thinking cap held under MTP on both (the forced message came at the budget), and a second
 * request on the same prefix re-read only its new tokens, as plain does.
 *
 * What it costs the card, measured as the drop in free memory: Qwen +1,034 MiB (16k, f16 cache)
 * and +1,140 MiB (32k, q8_0); Gemma the head file (816 MiB) + 80. llama-fit-params refuses
 * --spec-type, so the fit line adds these itself. The two Qwen points hold about the same cache
 * bytes, so how the share grows with context was NOT measured: it stays an estimate, and a
 * measured load (last_fit, kept apart for MTP) replaces it.
 */
export const MTP_BUILTIN_EXTRA_MIB = 1152;
export const MTP_HEAD_EXTRA_MIB = 128;

export interface MtpPlan {
  /** "builtin": the model's own MTP layer; "head": a head file beside it; "none": not used. */
  kind: "builtin" | "head" | "none";
  /** The head file's path, for "head". */
  head: string | null;
  /** With MTP set and not usable: why, in words for the log and the page. Empty otherwise. */
  why: string;
}

/** The one owner of the MTP decision (v12.66): the launch line, the fit line, the start's note
 *  and the record all ask this. Read from the headers and this build's own --help. */
export function mtpPlan(o: LlamaOpts, dir: string): MtpPlan {
  const none = (why: string): MtpPlan => ({ kind: "none", head: null, why });
  if (o.decoding !== "mtp") return none("");
  // A build whose list is not known is taken to have it, as hasFlag takes a flag: a value the
  // build refuses stops the start in llama.cpp's own words, where a dropped one says nothing.
  if (mtpBuildSupport() === false) {
    return none("this llama.cpp build has no MTP decoding (draft-mtp is not among its --spec-type values)");
  }
  const main = o.model ? ggufInfoCached(joinPath(dir, o.model)) : null;
  if (main && hasOwnMtp(main)) return { kind: "builtin", head: null, why: "" };
  if (o.draft) {
    const path = joinPath(dir, o.draft);
    const head = isFile(path) ? ggufInfoCached(path) : null;
    if (!head || !isMtpHead(head)) return none(`${o.draft} is not an MTP head file by its own header`);
    // v12.115: a head cut out of another model reads that model's last hidden state; for this one it would draft noise.
    if (main && mtpHeadFits(head, main) === false) return none(mtpHeadMisfit(o.draft, head, main));
    if (!hasFlag("--model-draft") && !hasFlag("--spec-draft-model")) return none("this llama.cpp build cannot load a head file");
    return { kind: "head", head: path, why: "" };
  }
  return none(main
    ? "this model has no MTP layer of its own, and no MTP head file is chosen"
    : "this model's header could not be read, and no MTP head file is chosen");
}

/** What MTP adds on the card for a plan, in MiB (v12.66); 0 when it is not used. */
export function mtpExtraMib(plan: MtpPlan): number {
  if (plan.kind === "builtin") return MTP_BUILTIN_EXTRA_MIB;
  if (plan.kind === "head" && plan.head) {
    const st = statSafe(plan.head);
    return MTP_HEAD_EXTRA_MIB + (st && st.isFile ? st.size / (1024 * 1024) : 0);
  }
  return 0;
}

/** The start's line about MTP (v12.66), or null when MTP is not set. Names a file, never a path. */
export function mtpStartNote(o: LlamaOpts, plan: MtpPlan): string | null {
  if (o.decoding !== "mtp") return null;
  if (plan.kind === "builtin") return "MTP on: the model drafts with its own MTP layer (llama.cpp --spec-type draft-mtp). It takes about 1 GB more of the card.";
  if (plan.kind === "head") return `MTP on: drafting with the head file ${o.draft} (llama.cpp --spec-type draft-mtp).`;
  return `MTP is set, but this load runs Plain: ${plan.why}.`;
}

/* --- DFlash drafters (8 November 2026) -------------------------------------------------
 *
 * The operator wants NVIDIA Nemotron 3.5 Bolt E4B (arch gemma4) benched on the Steam Deck with its DFlash drafter
 * (dflash-NVIDIA-Nemotron-3.5-Bolt-E4B-Q8_0.gguf, 399 MB). The model card's line: --spec-draft-model <dflash file>
 * --spec-type draft-dflash --spec-draft-n-max 7 --spec-draft-ngl 999. Before this, "Draft model" passed the file with no
 * --spec-type, and llama.cpp b11945 and b11977 then pick the type from the file themselves (common_speculative_types_from_gguf:
 * draft-dflash, or draft-dspark when the file has DSpark's Markov head). PROMPIT now names DFlash, checks the build and the
 * fit, and records it; a DSpark drafter is passed as before (isDflashDrafter, the operator's card). Its header, read on the Deck:
 * general.architecture dflash, dflash.block_count 5, dflash.embedding_length 2560, dflash.target_layers [6,12,18,24,36],
 * tokenizer gemma4. b11977's --help lists draft-dflash among --spec-type. PROMPIT keeps its own draft length (8) until
 * the operator's measurements say otherwise. Not run against a real llama.cpp here.
 */

/** The draft model's GPU-layers flag, by spelling, first found wins (the model card's first). */
export const DRAFT_NGL_FLAGS: readonly string[] = ["--spec-draft-ngl", "--gpu-layers-draft", "--n-gpu-layers-draft"];

export interface DraftPlan {
  /** "simple": a draft model, passed as before; "dflash": a DFlash drafter; "none": nothing passed. */
  kind: "none" | "simple" | "dflash";
  /** With a DFlash drafter this build or this model cannot take: why, in words for the START refusal. Null otherwise. */
  refuse: string | null;
}

/** Does this build do DFlash: false when its flags or its --spec-type list are KNOWN and lack it, true when the list has
 *  draft-dflash, null when not known (taken as yes, as mtpBuildSupport takes it: a value the build refuses stops the start
 *  in llama.cpp's own words, never as a plain draft). */
export function dflashBuildSupport(): boolean | null {
  if (!hasFlag("--spec-type")) return false;
  if (!hasFlag("--model-draft") && !hasFlag("--spec-draft-model")) return false;
  const listed = llama.specTypes;
  return listed && listed.size > 0 ? listed.has("draft-dflash") : null;
}

/** Why a DFlash drafter cannot belong to a main model, from the two headers, or null. Only what both headers SAY is
 *  compared: an unread main header, or a field either leaves out, refuses nothing. Pure. */
export function dflashMismatch(drafter: GgufInfo, main: GgufInfo | null, draftName: string, modelName: string): string | null {
  if (!main) return null;
  if (drafter.embeddingLength !== null && main.embeddingLength !== null && drafter.embeddingLength !== main.embeddingLength) {
    return `${draftName} is a DFlash drafter for a model ${drafter.embeddingLength} wide, and ${modelName} is ${main.embeddingLength} wide: it was made for another model. Pick the drafter made for ${modelName}, or another DECODING.`;
  }
  const over = (drafter.targetLayers ?? []).find((n) => main.blockCount !== null && n >= main.blockCount);
  if (over !== undefined) {
    return `${draftName} is a DFlash drafter that reads layer ${over} of its model, and ${modelName} has ${main.blockCount} layers (0-${(main.blockCount as number) - 1}): it was made for another model. Pick the drafter made for ${modelName}, or another DECODING.`;
  }
  return null;
}

/** The one owner of the draft decision: the launch line passes what it says, and START refuses what it refuses. A file
 *  that is not a DFlash drafter by its own header is passed exactly as before. Reads the headers and this build's --help. */
export function draftPlan(o: LlamaOpts, dir: string): DraftPlan {
  if (o.decoding !== "draft" || !o.draft) return { kind: "none", refuse: null };
  const path = joinPath(dir, o.draft);
  if (!isFile(path) || !isDflashDrafter(ggufInfoCached(path))) return { kind: "simple", refuse: null };
  if (dflashBuildSupport() === false) {
    return { kind: "none", refuse: `${o.draft} is a DFlash drafter, and this llama.cpp build is too old for DFlash (draft-dflash is not among its --spec-type values). Update llama.cpp, or pick another DECODING. It is never run as a plain draft model.` };
  }
  const why = dflashMismatch(ggufInfoCached(path) as GgufInfo, o.model ? ggufInfoCached(joinPath(dir, o.model)) : null, o.draft, o.model);
  return why ? { kind: "none", refuse: why } : { kind: "dflash", refuse: null };
}

/** The last load's measurement when it matches these settings, or null: the one owner of the match,
 *  for both fit lines and the start. v12.66: MTP on or off has to match too, since it moves the
 *  figure by a gigabyte. v12.67: and the cache, the vision file and where its encoder ran, which
 *  move it as much; a record from before v12.67 says none of them and matches nothing. */
export function lastFitRecord(o: LlamaOpts, mtp: boolean, visionCpu: boolean, kv?: KvChoice): NonNullable<State["last_fit"]> | null {
  const last = state().last_fit;
  return last && last.model === o.model && last.ctx === o.ctx && last.ngl === o.ngl && !!last.mtp === mtp
    && last.kv !== undefined && last.kv === kvCacheFor(o, hasFlag, kv)
    && (last.mmproj ?? null) === (o.mmproj ?? null) && !!last.visionCpu === visionCpu
    ? last : null;
}

/** The card's measured share for these settings, or null (lastFitRecord). */
export function lastFitFor(o: LlamaOpts, mtp: boolean, visionCpu = false): number | null {
  return lastFitRecord(o, mtp, visionCpu)?.usedMib ?? null;
}

/** Whether the last load of these settings, with the encoder on the card, was measured spilling. */
export function lastFitSpilled(o: LlamaOpts, mtp: boolean, kv?: KvChoice): boolean {
  return lastFitRecord(o, mtp, false, kv)?.spilled === true;
}

/** The cache a launch with these settings passes (v12.67; next version, one of KV QUANT's four choices): the one owner,
 *  asked by the launch line, both fit lines, the memory estimate and the record. The choice, with flash attention on
 *  (without it most backends refuse a compressed V cache, and passing K alone would be a setting nobody chose) and a build
 *  that has both flags; f16 otherwise. `has` is the flag set being asked about (the fit tool's own). `kv` asks as if KV
 *  QUANT were set that way (v12.69, W3: the fit line's KV QUANT press, before it is pressed). */
export function kvCacheFor(o: Pick<LlamaOpts, "flashAttn">, has: (f: string) => boolean = hasFlag, kv: KvChoice = kvChoiceOf(state().kv_quant)): KvChoice {
  return kv !== "f16" && !!o.flashAttn && has("--cache-type-k") && has("--cache-type-v") ? kv : "f16";
}

/** Whether a launch with these settings passes a compressed cache, of any choice (kvCacheFor). */
export function kvQuantPassed(o: Pick<LlamaOpts, "flashAttn">, has: (f: string) => boolean = hasFlag, kv: KvChoice = kvChoiceOf(state().kv_quant)): boolean {
  return kvCacheFor(o, has, kv) !== "f16";
}

/** How KV QUANT's choice is said in a line that begins "KV QUANT is on": q8_0, the one choice before this version, as it
 *  always was; any other with its words. */
function kvOnWords(kv: KvChoice): string {
  return kv === "q8_0" ? "KV QUANT is on" : `KV QUANT is on (${KV_CHOICES[kv].words})`;
}

/** Whether a launch passes --cache-reuse (v12.67): CACHE REUSE on, and a build that has it. */
export function cacheReusePassed(): boolean {
  return !!state().cache_reuse && hasFlag("--cache-reuse");
}

/** The start's line when KV QUANT is on and this load keeps an f16 cache (v12.67), or null. Said,
 *  never refused: the operator saw the switch on and a card that did not fit. */
export function kvQuantNote(o: Pick<LlamaOpts, "flashAttn">): string | null {
  const kv = kvChoiceOf(state().kv_quant);
  if (kv === "f16" || kvQuantPassed(o)) return null;
  return !o.flashAttn
    ? `${kvOnWords(kv)}, but this load keeps an f16 cache: it needs FLASH ATTN on.`
    : `${kvOnWords(kv)}, but this load keeps an f16 cache: this llama.cpp build has no --cache-type-k / --cache-type-v.`;
}

/* --- MTP and the vision encoder (v12.67) ---------------------------------------------
 *
 * The operator, 21 October 2026: "it doesn't make sense that I can fit a base model without mtp and
 * run it faster than an mtp model", then "implement the mtp optimization (item 1 and 2)". Item 1
 * keeps the vision encoder on the CPU when MTP and the encoder do not both fit; item 2 would have
 * compressed MTP's own draft cache. Measured on the Windows VM (a 20 GB NVIDIA card, build 11146), Qwen3.8
 * 27B MTP Q4_K_M at 32k, PROMPIT's own requests, 22 October 2026 (shared GPU memory after the load):
 *                                    shared GPU memory  text tok/s   prompt tok/s  two images
 *   Plain, f16, encoder on the card      884 MiB          33 / 33       981        27 s, 67 s
 *   MTP, f16, encoder on the card      1,994              53 / 39       782        32 s, 74 s
 *   MTP, f16, encoder on the CPU       1,108              54 / 42       770        59 s, 150 s
 *   MTP, q8_0, encoder on the card     1,162 (1,848 after) 56 / 44      926        29 s, 69 s
 *   MTP, q8_0, encoder on the CPU        822 (fits)        56 / 41      944        62 s, 149 s
 *   Plain, q8_0, encoder on the card     790 (fits)        33 / 33      998        4.5 s, 8.2 s
 * "Shared" is what Windows put in system RAM once the card was full (sysmem fallback): the card's own
 * figure stops at full and still read "fits". Text speed held on these short prompts; the operator's
 * own spilled MTP engine (2,342 MiB shared) ran under 20 tok/s on a long conversation. So the trade
 * is images 2x slower than on a spilled card for text that does not spill. Item 2 (-ctkd/-ctvd q8_0)
 * saved nothing: 2,052 vs 1,994 MiB shared with the encoder on the card, 1,166 vs 1,108 with it on
 * the CPU. In the spilled one, f16 with the encoder on the card, llama.cpp also died on the second
 * image (GGML_ASSERT(batch.slot_batched || batch.size() == 0), server-context.cpp:2846); the two with
 * the encoder on the CPU read both. Not passed: it saves nothing.
 */

/** Whether this load keeps the vision encoder on the CPU (v12.67): MTP on, a vision file, a build
 *  with --no-mmproj-offload, and either llama.cpp's own figures put the load with the encoder on the
 *  card at "tight" or "wont_load", or the last load of these settings was measured spilling. Pure. */
export function visionOnCpuFor(mtp: boolean, vision: boolean, buildHas: boolean, verdict: LoadVerdict | undefined, spilledBefore: boolean): boolean {
  return mtp && vision && buildHas && (verdict === "tight" || verdict === "wont_load" || spilledBefore);
}

/** An estimate with its verdict (v12.24): whether every layer is on the card decides between
 *  "spills" and "will not load", and on Windows the system's share decides "tight". */
/** v12.94: an estimate's figures on shared memory, corrected as one: the need, and the parts that add up to it, so what is
 *  worked out from the parts agrees with the need the warning judges. "Room for up to N ctx" and LOWER CTX's fix otherwise
 *  offered a context the same warning still called too much. The room is what leaves the warning clear. */
function sharedTextFigures(e: FitEstimate, o: LlamaOpts, reserveMib: number): FitEstimate {
  const need = e.needMib as number;
  // v12.99: the CPU's part, where this launch leaves it in shared memory (sharedHostArgs passes nothing), counted whole
  // and with the weights, so the room below treats it as fixed. That runs high: SHARED_TEXT_UNDER_MIB came from loads
  // that already held the Host row (Qwen3.5-9B above: 7,800 judged for 6,985 taken with every layer on the card, 7,785
  // for 6,790 at 20 layers). Only a build without the two flags takes this path, and a question too many costs a press,
  // a freeze a forced restart. With the flags the figure is v12.94's: 7,086 for the 6,316 that Qwen took, 4,763 for 4,027.
  const host = sharedHostArgs(hasFlag).length ? 0 : Math.max(0, Math.round(e.hostMib ?? 0));
  const real = sharedTextRealMib(need, mtpPlan(o, modelsDir()).kind) + host;
  const mtpMib = Math.round((e.mtpMib ?? 0) + real - host - need - SHARED_TEXT_UNDER_MIB);
  const fixed: FitEstimate = {
    ...e, needMib: real, overheadMib: e.overheadMib + SHARED_TEXT_UNDER_MIB, ...(mtpMib > 0 ? { mtpMib } : {}),
    ...(host > 0 && e.weightsMib !== null ? { weightsMib: e.weightsMib + host } : {}),
  };
  if (e.freeMib === null) return fixed;
  const ctxTrain = ggufInfoCached(joinPath(modelsDir(), o.model))?.ctxTrain ?? null;
  return { ...fixed, maxCtxOnGpu: fitCtxFor({ ...fixed, reserveMib }, o.ctx, ctxTrain) ?? 0 };
}

export function judgeFit(e: FitEstimate, o: LlamaOpts): FitEstimate {
  const layers = ggufInfoCached(joinPath(modelsDir(), o.model))?.blockCount ?? 0;
  const allOnCard = layers > 0 ? o.ngl >= layers : o.ngl >= 99;
  // Steam Deck part 2: on a shared-memory chip the "tight" margin is the measured one, so "tight" fires on Linux there.
  const shared = vramKind === "amd-shared";
  const reserveMib = shared ? SHARED_TEXT_TIGHT_LEFT_MIB : IS_WIN ? WINDOWS_GPU_RESERVE_MIB : 0;
  const kvNote = kvQuantNote(o);
  // v12.94: on shared memory the figure said, and judged, is the one corrected against real loads (sharedTextRealMib).
  const judged = shared && e.ok && e.needMib !== null ? sharedTextFigures(e, o, reserveMib) : e;
  const risk = shared && e.ok ? sharedTextRisk(judged.freeMib, judged.needMib) : null;
  // Next version: llama.cpp's own need, uncorrected, and whether it alone is over the free figure. Only from its fit tool:
  // PROMPIT's arithmetic, MTP's share, the +430 and the host part are estimates, and a refusal never rests on an estimate.
  const llamaNeed = shared && e.ok && e.source === "llama.cpp" && e.needMib !== null ? Math.round(e.needMib - (e.mtpMib ?? 0)) : null;
  const overFree = llamaNeed !== null && e.freeMib !== null && llamaNeed > e.freeMib;
  return {
    ...judged, allOnCard, reserveMib, verdict: loadVerdict(judged, allOnCard, reserveMib), ...(kvNote ? { kvNote } : {}),
    ...(shared ? { shared: true } : {}), ...(risk ? { freezeRisk: risk } : {}),
    ...(llamaNeed !== null ? { llamaNeedMib: llamaNeed } : {}), ...(overFree ? { overFree: true as const } : {}),
  };
}

/** Steam Deck part 2: the words a start says before a load that could freeze a shared-memory machine, or null.
 *  Pure. Plain on purpose: what it needs, what is free, and what happened on the one machine measured. */
export function freezeAskText(model: string, ctx: number, e: Pick<FitEstimate, "freeMib" | "needMib" | "freezeRisk"> & { source?: FitEstimate["source"] }): string | null {
  if (!e.freezeRisk || e.freeMib === null || e.needMib === null) return null;
  // Two decimals: on 9 GB of shared memory the whole question lies inside one tenth of a GB.
  const gb = (mib: number) => `${(mib / 1024).toFixed(2)} GB`;
  return `${model} at ${ctx.toLocaleString("en-US")} CTX needs about ${gb(e.needMib)} of the ${gb(e.freeMib)} free in this machine's shared graphics memory`
    + (e.freezeRisk === "too_much" ? ", which is too much." : ", which is tight.")
    // Next version: PROMPIT's arithmetic never refuses (sharedOverFreeText), so its question says whose figure it is.
    + (e.source === "arithmetic" ? " That figure is PROMPIT's own estimate: llama.cpp's fit tool did not answer." : "")
    + " On a Steam Deck, loads this close to full froze the whole desktop, once until a forced restart."
    + " Lower CTX, turn on KV QUANT, or pick a smaller model to stay clear of it.";
}

/** Next version: the words a start of a llama.cpp load says when it refuses one over the free shared graphics memory by
 *  llama.cpp's own figures (judgeFit's `overFree`), or null. No yes loads it: a load over the free memory can only fail or
 *  stall the whole machine. Pure; two decimals, as freezeAskText. */
export function sharedOverFreeText(model: string, ctx: number, ngl: number, e: Pick<FitEstimate, "freeMib" | "llamaNeedMib" | "overFree">): string | null {
  if (e.overFree !== true || e.freeMib === null || e.llamaNeedMib === undefined) return null;
  const gb = (mib: number) => `${(mib / 1024).toFixed(2)} GB`;
  return `${model} at ${ctx.toLocaleString("en-US")} CTX with ${ngl} GPU LAYERS needs about ${gb(e.llamaNeedMib)} by llama.cpp's own figures,`
    + ` more than the ${gb(e.freeMib)} free in this machine's shared graphics memory.`
    + " A load over the free memory can only fail or stall the whole machine, so it was not loaded."
    + " Lower GPU LAYERS or CTX, turn on KV QUANT, or pick a smaller model: the fit line on the ENGINE panel offers settings that fit.";
}

/** Under WSL (next version), how far beyond the free memory a load with some layers left to the CPU may go before a start
 *  asks. A judgement from ONE measurement (a load about 37 GB over took Windows to under 1 GB free), not a measured
 *  threshold: no smaller overshoot was tried. A load with every layer on the card ("wont_load") asks at any overshoot. */
export const WSL_SPILL_ASK_MIB = 1024;

/** Under WSL (next version): the words a llama.cpp start says before a load its estimate says cannot fit the card with the
 *  layers asked, or null. Pure. The caller asks it only under WSL, off shared memory, for llama.cpp. */
export function wslLoadAskText(model: string, ctx: number, ngl: number, e: Pick<FitEstimate, "ok" | "freeMib" | "needMib" | "spillMib" | "verdict">): string | null {
  if (!e.ok || e.freeMib === null || e.needMib === null) return null;
  if (e.verdict !== "wont_load" && !(e.spillMib > WSL_SPILL_ASK_MIB)) return null;
  const gb = (mib: number) => `${(mib / 1024).toFixed(1)} GB`;
  return `${model} at ${ctx.toLocaleString("en-US")} CTX with ${ngl} GPU layers needs about ${gb(e.needMib)} on the card, and ${gb(e.freeMib)} is free.`
    + " Under WSL, Windows lends its own memory to what does not fit before the load fails."
    + " A load this far over took Windows from about 18 GB free to under 1 GB on the one machine measured."
    + " Use fewer GPU layers, lower CTX, turn on KV QUANT, or use Pro-Strata for a model it runs.";
}

/** The settings an operator said yes to loading anyway (Steam Deck part 2), for this process only. A later automatic
 *  start (a run, a Prop, a restart after a crash) of the same settings needs no second yes; one of any other
 *  settings is refused with the reason. Bounded; forgotten when PROMPIT restarts. */
const freezeYes = new Set<string>();
const FREEZE_YES_MAX = 32;
export function forgetFreezeYesForTest(): void { freezeYes.clear(); }
/** Tests only: the yes START keeps when its question is answered (startLlama, how.freezeOk), for these settings. */
export function giveFreezeYesForTest(o: LlamaOpts, kv: KvChoice): void { freezeYes.add(freezeYesKey(o, kv)); }
/** Next version: keeps the operator's yes for these settings, bounded as the Deck's start keeps it. The WSL question's start uses it. */
function keepFreezeYes(key: string): void {
  if (freezeYes.size >= FREEZE_YES_MAX) freezeYes.clear();
  freezeYes.add(key);
}

/** Pure: every setting that changes what a load holds in memory. Next version: `kv` is the cache the start passes
 *  (kvCacheFor, kvPassedFor), one of four, so a yes given for one cache is not a yes for another. */
export function freezeYesKey(o: LlamaOpts, kv: KvChoice): string {
  // Next version: a vLLM load is the model folder at CTX (vllmArgs); GPU LAYERS and the GGUF settings are not on its line,
  // so a yes given on the ENGINE panel covers a vLLM profile of the same folder and CTX, whatever its hidden fields hold.
  if (engineKindOf(o) === "vllm") return JSON.stringify([o.model, o.ctx, "vllm"]);
  // The engine last: a yes to a llama.cpp load is not a yes to Strata's of the same file, nor the reverse.
  return JSON.stringify([o.model, o.ctx, o.ngl, o.flashAttn, o.load ?? null, o.mmap, o.decoding, o.mmproj ?? null, o.draft ?? null, kv, engineKindOf(o)]);
}

/** Next version: the shared-memory question a start of these vLLM settings asks (always, on shared memory, as PROMPIT has
 *  no figure for what vLLM takes), or null: not a vLLM load, not shared memory at the last card reading, or a yes already
 *  given for these settings. RESTART asks it, and a Prop's wake of vLLM reads it before its task leaves the queue. */
export function vllmFreezeAsk(o: LlamaOpts): string | null {
  if (engineKindOf(o) !== "vllm" || vramKind !== "amd-shared") return null;
  return freezeYes.has(freezeYesKey(o, "f16")) ? null : vllmFreezeAskText(o.model);
}

/** Next version: what a start of these settings would say before it loads. `refuse`: no yes loads it (a llama.cpp load
 *  over the free shared memory, sharedOverFreeText), so a caller never adds "answer yes" to it. Otherwise a question. */
export interface FreezeGate { text: string; refuse: boolean }

/** v12.94: RESTART's question, asked BEFORE it stops the running engine, on the free figure the fit line shows (what a
 *  model has once this engine is out of the way). Null when there is nothing to ask, or a yes was already given for these
 *  settings. CANCEL then leaves the engine running; it used to leave it stopped. Next version: a refusal comes back as one
 *  (`refuse`), whatever yes was given, as the start refuses it. */
export async function restartFreezeAsk(o: LlamaOpts): Promise<FreezeGate | null> {
  const ask = (text: string | null): FreezeGate | null => text ? { text, refuse: false } : null;
  // Strata: asked on shared memory unless the launch keeps a reserve of at least Auto's (strataSharedAsk), as the start asks.
  if (engineKindOf(o) === "strata") {
    if (vramKind !== "amd-shared") return null;
    const formats = await strataKvFormatsFor();   // v12.114: so the key is the cache the start will pass
    const mp = await strataModelPlanFor(o, state(), formats);  // next version: and Pro-Strata's own plan for the model, where the build gives one
    if (freezeYes.has(freezeYesKey(o, kvPassedFor(o)))) return null;
    const engine = state().strata_engine ?? "";
    const reserve = strataReserveOf(strataTunePlanOf(o, engine, formats, mp.plan), strataTuneOfOpts(o));
    return ask(strataSharedAsk(o.model, reserve, await vramForModelsMib().catch(() => null), strataReadsGguf(engine) ? kvPassedFor(o) : null).ask);
  }
  // vLLM likewise (next version).
  if (engineKindOf(o) === "vllm") return ask(vllmFreezeAsk(o));
  const free = await vramForModelsMib();
  // Next version: under WSL, a load its estimate says cannot fit the card is asked about too (wslLoadAskText), as the
  // start asks it. Shared memory keeps its own question and only it.
  const shared = vramKind === "amd-shared";
  if (free === null || !(shared || await isWsl())) return null;
  const est = (await llamaCppFitFor(o, free).catch(() => null)) ?? judgeFit(estimateFit(o, free), o);
  // Next version: over the free shared memory by llama.cpp's own figures: refused, whatever yes was given.
  const refuse = shared ? sharedOverFreeText(o.model, o.ctx, o.ngl, est) : null;
  if (refuse) return { text: refuse, refuse: true };
  const q = shared ? freezeAskText(o.model, o.ctx, est) : wslLoadAskText(o.model, o.ctx, o.ngl, est);
  return q && !freezeYes.has(freezeYesKey(o, kvCacheFor(o))) ? ask(q) : null;
}

/** llama.cpp's own figures for these settings, judged, with the vision rule applied (v12.67): the
 *  one owner for the fit line and the start. Null when the build has no fit tool. `free` is the card
 *  as a model sees it. With the encoder moved to the CPU, the figures are the ones without it. */
export async function llamaCppFitFor(o: LlamaOpts, free: number | null): Promise<FitEstimate | null> {
  const p = await llamaCppFitPrint(o).catch(() => null);
  return p ? fitFromPrint(p, free, o) : null;
}

/** The pure half of llamaCppFitFor (v12.67): llama.cpp's figures for these settings, judged, with
 *  the vision rule applied and the matching measurement attached. Reads only headers and sizes. */
export function fitFromPrint(p: FitPrint, free: number | null, o: LlamaOpts, kv?: KvChoice): FitEstimate {
  const dir = modelsDir();
  let encoder = 0;
  if (o.mmproj) { try { encoder = Deno.statSync(joinPath(dir, o.mmproj)).size / (1024 * 1024); } catch { /* absent */ } }
  // v12.66: the tool refuses --spec-type, so MTP's share is added here, as the launch would pass it.
  const plan = mtpPlan(o, dir);
  const mtp = plan.kind !== "none";
  const ctxTrain = ggufInfoCached(joinPath(dir, o.model))?.ctxTrain ?? null;
  const onCard = judgeFit(fitFromLlamaCpp(p, free, o, ctxTrain, encoder, null, mtpExtraMib(plan)), o);
  const cpu = p.devices.length > 0 && visionOnCpuFor(mtp, encoder > 0, hasFlag("--no-mmproj-offload"), onCard.verdict, lastFitSpilled(o, mtp, kv));
  const est = cpu
    ? { ...judgeFit(fitFromLlamaCpp(p, free, o, ctxTrain, 0, null, mtpExtraMib(plan)), o), visionCpu: true, withEncoderMib: onCard.needMib ?? undefined }
    : onCard;
  const m = lastFitRecord(o, mtp, cpu, kv);
  if (m) { est.measuredMib = m.usedMib; if (m.sharedMib !== undefined) est.measuredSharedMib = m.sharedMib; if (m.spilled) est.measuredSpilled = true; }
  return est;
}

/** The largest CTX, in whole 1024-token blocks, at which a load's figures leave the system's margin free on the card
 *  (v12.69, W3), or null when the figures cannot say or not even 1024 would. Extrapolated from the cache's own size at
 *  this CTX, as maxCtxOnGpu is (which leaves the margin out, so on Windows it named a CTX the same line then called
 *  tight), and capped at what the model was trained for. Pure. */
export function fitCtxFor(e: Pick<FitEstimate, "freeMib" | "weightsMib" | "kvMib" | "overheadMib" | "mtpMib" | "reserveMib">, ctx: number, ctxTrain: number | null): number | null {
  if (e.freeMib === null || e.weightsMib === null || e.kvMib === null || !(ctx > 0) || !(e.kvMib > 0)) return null;
  const room = e.freeMib - (e.reserveMib ?? 0) - e.weightsMib - e.overheadMib - (e.mtpMib ?? 0);
  const fit = Math.floor(Math.max(0, room) / (e.kvMib / ctx) / 1024) * 1024;
  const capped = ctxTrain ? Math.min(fit, ctxTrain) : fit;
  return capped >= 1024 ? capped : null;
}

/** The fit line's two presses (v12.69, W3 and W4; the audit of 23 October 2026, the operator's main wish: MTP on
 *  Windows ran at about 56 tok/s where the load fit and under 20 on a long conversation once it spilled). Only for a
 *  load the line calls tight or not loading, or one measured spilling: CTX to fitCtxFor's figure, and KV QUANT on with
 *  CTX kept, from a second run of llama.cpp's own tool asked with the q8_0 cache. KV QUANT is offered only where its
 *  figures say the load fits or is tight (measured on the VM: q8_0 at 40k read tight and loaded with room), never when
 *  this launch already passes it, when the build lacks the flags, or after a GPU fault switched it off (SETTINGS says
 *  why, and its switch is the operator's try again). Nothing here changes a setting: the page offers, the operator
 *  presses, and the engine keeps running until they restart it. `print` is llama.cpp's tool (a test hands in its figures). */
/** v12.94: LOWER CTX on shared memory, checked. fitCtxFor takes the context's memory as proportional, and llama.cpp's own
 *  figures do not shrink that fast (real, on the Deck: Gemma 12B at 64k offered 32,768, which still read tight). So the
 *  context offered is asked of llama.cpp again, and walked down along the line through its own figures, three tries at
 *  most. Undefined when none clears the warning; a fit tool that does not answer leaves the first figure, as elsewhere. */
export async function sharedClearCtx(est: FitEstimate, o: LlamaOpts, free: number | null, first: number, print: (o: LlamaOpts, kv?: KvChoice) => Promise<FitPrint | null>): Promise<number | undefined> {
  let ctx = first, atCtx = o.ctx, atNeed = est.needMib ?? 0;
  for (let i = 0; i < 3; i++) {
    const oc: LlamaOpts = { ...o, ctx };
    const p = await print(oc).catch(() => null);
    const q = p ? fitFromPrint(p, free, oc) : null;
    if (!q || !q.ok || q.needMib === null || q.freeMib === null) return ctx;
    if (!q.freezeRisk) return ctx;
    const perCtx = (atNeed - q.needMib) / (atCtx - ctx);
    if (!(perCtx > 0)) return undefined;
    const over = q.needMib - (q.freeMib - SHARED_TEXT_TIGHT_LEFT_MIB);
    const next = Math.floor((ctx - over / perCtx) / 1024) * 1024;
    if (next < 1024 || next >= ctx) return undefined;
    atCtx = ctx; atNeed = q.needMib; ctx = next;
  }
  return undefined;
}

/** Next version: GPU LAYERS on shared memory, the largest below the one asked at which llama.cpp's own figures clear the
 *  question (fitFromPrint gives no freezeRisk), or undefined. The first guess comes from llama.cpp's per-layer share (its
 *  device model row over the layers on the card); each guess is asked of the tool, and the next is worked out from the
 *  slope measured between the figures, three tool runs at most. Never 0, never at or above the layers asked, never for a
 *  model whose layer count could not be read. The figures at the layers asked are the fit line's own (a cached run). */
export async function sharedClearNgl(est: FitEstimate, o: LlamaOpts, free: number | null, print: (o: LlamaOpts, kv?: KvChoice) => Promise<FitPrint | null>): Promise<number | undefined> {
  const layers = o.model ? ggufInfoCached(joinPath(modelsDir(), o.model))?.blockCount ?? 0 : 0;
  const onCard = Math.min(o.ngl, layers);
  if (!(layers > 0) || onCard <= 1 || est.needMib === null || est.freeMib === null) return undefined;
  const p0 = await print(o).catch(() => null);
  const rowMib = p0 ? p0.devices.reduce((s, d) => s + d.model, 0) : 0;
  if (!(rowMib > 0)) return undefined;
  // What has to come off for the question to clear: the room the warning wants left (SHARED_TEXT_TIGHT_LEFT_MIB).
  const over = (need: number, freeMib: number) => need - (freeMib - SHARED_TEXT_TIGHT_LEFT_MIB);
  const drop = (need: number, freeMib: number, perLayer: number) => Math.max(1, Math.ceil(over(need, freeMib) / perLayer));
  const tried = new Set<number>();
  let best: number | undefined;
  let ngl = onCard - drop(est.needMib, est.freeMib, rowMib / onCard);
  let atNgl = onCard, atNeed = est.needMib;
  for (let i = 0; i < 3; i++) {
    if (ngl < 1 || ngl >= onCard || tried.has(ngl) || (best !== undefined && ngl <= best)) break;
    tried.add(ngl);
    const on: LlamaOpts = { ...o, ngl };
    const p = await print(on).catch(() => null);
    const q = p ? fitFromPrint(p, free, on) : null;
    if (!q || !q.ok || q.needMib === null || q.freeMib === null) break;
    const perLayer = (atNeed - q.needMib) / (atNgl - ngl);
    if (!q.freezeRisk) {
      best = ngl;
      // Cleared: one layer more may clear too. Asked only where the slope measured says it would.
      if (!(perLayer > 0) || over(q.needMib + perLayer, q.freeMib) > 0) break;
      atNgl = ngl; atNeed = q.needMib; ngl = Math.min(onCard - 1, ngl + Math.floor(-over(q.needMib, q.freeMib) / perLayer));
      continue;
    }
    if (!(perLayer > 0)) break;
    atNgl = ngl; atNeed = q.needMib; ngl = ngl - drop(q.needMib, q.freeMib, perLayer);
  }
  return best;
}

export async function fitFixes(est: FitEstimate, o: LlamaOpts, free: number | null, print: (o: LlamaOpts, kv?: KvChoice) => Promise<FitPrint | null> = llamaCppFitPrint): Promise<FitEstimate> {
  // Next version: on shared memory, a load the question or the refusal covers is offered its fixes whatever its verdict,
  // "spills" (some layers on the CPU) included.
  const sharedRisk = est.shared === true && (est.freezeRisk !== undefined || est.overFree === true);
  if (!est.ok || !(est.verdict === "tight" || est.verdict === "wont_load" || est.measuredSpilled === true || sharedRisk)) return est;
  const out: FitEstimate = { ...est };
  if (sharedRisk) {
    const ngl = await sharedClearNgl(est, o, free, print);
    if (ngl !== undefined) out.fitNgl = ngl;
  }
  const ctxTrain = o.model ? ggufInfoCached(joinPath(modelsDir(), o.model))?.ctxTrain ?? null : null;
  const ctx = fitCtxFor(est, o.ctx, ctxTrain);
  if (ctx !== null && ctx < o.ctx) out.fitCtx = est.shared ? await sharedClearCtx(est, o, free, ctx, print) : ctx;
  if (out.fitCtx === undefined) delete out.fitCtx;
  const faulted =(state().saver_fault?.off ?? []).includes("kv_quant");
  // Next version: the press sets q8_0, the choice it was measured with. It is offered as before (KV QUANT off, or q8_0 that
  // FLASH ATTN off keeps from passing), and never over q4_0 or the mix, which it would replace with q8_0.
  const choice = kvChoiceOf(state().kv_quant);
  if ((choice === "f16" || choice === "q8_0") && !kvQuantPassed(o) && !faulted && hasFlag("--cache-type-k") && hasFlag("--cache-type-v")) {
    const oq: LlamaOpts = { ...o, flashAttn: true };
    const p = await print(oq, "q8_0").catch(() => null);
    const q = p ? fitFromPrint(p, free, oq, "q8_0") : null;
    if (q && q.ok && q.needMib !== null && (q.verdict === "fits" || q.verdict === "tight")) {
      out.kvFix = { needMib: q.needMib, verdict: q.verdict, flash: !o.flashAttn };
    }
  }
  return out;
}

/** The start's line when the encoder goes to the CPU (v12.67). Said, never refused. */
export function visionCpuNote(e: FitEstimate, spilledBefore: boolean, kvPassed: boolean): string {
  const gb = (mib: number | null | undefined) => ((mib ?? 0) / 1024).toFixed(1) + " GB";
  const why = spilledBefore && !(e.withEncoderMib && e.freeMib !== null && e.withEncoderMib > e.freeMib - (e.reserveMib ?? 0))
    ? "the last load with these settings spilled into system RAM"
    : `with MTP, llama.cpp's figures put the model, its context and the image encoder at about ${gb(e.withEncoderMib)}, and the card has ${gb(e.freeMib)} free` + (e.reserveMib ? `, of which Windows keeps about ${gb(e.reserveMib)}` : "");
  // Measured on the VM: with KV QUANT on, the figures still said tight and the load fit. Never offer what is already on.
  const fix = kvPassed ? "a lower CTX" : "KV QUANT or a lower CTX";
  const still = e.verdict === "tight" || e.verdict === "wont_load"
    ? ` Even without it llama.cpp's figures call this load tight: ${fix} gives it room.`
    : ` ${fix[0].toUpperCase() + fix.slice(1)} would let the encoder stay on the card.`;
  return `Vision runs on the CPU for this load (llama.cpp --no-mmproj-offload): ${why}. Text speed was unchanged in the measurements (short prompts); reading an image takes much longer (measured: 1 to 2.5 minutes a picture).${still}`;
}

/* --- what Windows moved into system RAM (v12.67) ---------------------------------------
 *
 * On Windows a load that does not fit is not refused: the driver puts the rest in "shared GPU
 * memory", which is system RAM, and the engine slows down. nvidia-smi and the free-memory drop both
 * stop at a full card, so the measured fit read "fits". The engine's own counters say it: the
 * \GPU Process Memory counter set, read through PowerShell's Get-Counter for the engine's pid. A load
 * that fits still shows some shared memory, so a spill is named only when the card is full (under
 * SPILL_FREE_MIB left) AND the shared share is past SPILL_SHARED_MIB. Measured on the VM, 22 October
 * 2026, one model at 32k in eleven loads: every load that fit read 790 to 874 MiB, every one that
 * spilled 1,108 to 2,202. One card and one driver: other cards were not measured. */
export const SPILL_SHARED_MIB = 1024;
export const SPILL_FREE_MIB = 1024;
/** The counter read's cap: Get-Counter answered in about a second on the VM, and a cold PowerShell
 *  start can take a few. It sits between the engine answering and the records being written. */
export const GPU_COUNTERS_TIMEOUT_MS = 8_000;

/** Pure: whether a measured load spilled. */
export function loadSpilled(sharedMib: number | null, freeAfterMib: number | null): boolean {
  return sharedMib !== null && freeAfterMib !== null && sharedMib >= SPILL_SHARED_MIB && freeAfterMib < SPILL_FREE_MIB;
}

/** What a spilled load is told (v12.67): what spilled, what it costs, and what makes it fit, with the
 *  encoder move named when the next start of these settings would make it (lastFitSpilled). */
export function spillNote(sharedMib: number, o: LlamaOpts, launch: LaunchFacts | null): string {
  const gb = (sharedMib / 1024).toFixed(1);
  const fixes: string[] = [];
  if (!launch?.kvQuant) fixes.push(o.flashAttn ? "turn on KV QUANT" : "turn on FLASH ATTN and KV QUANT");
  fixes.push("lower CTX");
  if (o.mmproj && !launch?.visionCpu) fixes.push("turn VISION off");
  let encoderMib = 0;
  if (o.mmproj) { try { encoderMib = Deno.statSync(joinPath(modelsDir(), o.mmproj)).size / (1024 * 1024); } catch { /* absent */ } }
  const next = o.mmproj && !launch?.visionCpu && launch?.decoding === "mtp" && hasFlag("--no-mmproj-offload")
    ? ` The next start with these settings keeps the vision encoder on the CPU${encoderMib >= 100 ? `, which frees about ${(encoderMib / 1024).toFixed(1)} GB of the card` : ""}.`
    : "";
  return `This load spilled: the card is full and Windows holds ${gb} GB of the engine in system RAM (shared GPU memory), so it runs slower, most as the context fills. To fit it on the card: ${fixes.join(", ")}.${next}`;
}

/** Pure: Get-Counter's two sums ("<dedicated bytes>,<shared bytes>") in MiB, or null. No dedicated
 *  memory at all means the counters did not find the engine (a loaded model always has some). */
export function parseGpuProcessMemory(text: string): { dedicatedMib: number; sharedMib: number } | null {
  const m = /^\s*(\d+),(\d+)\s*$/.exec(text);
  if (!m || Number(m[1]) <= 0) return null;
  return { dedicatedMib: Math.round(Number(m[1]) / 1048576), sharedMib: Math.round(Number(m[2]) / 1048576) };
}

/** The engine's GPU memory from its own counters, Windows only; null anywhere else or on any failure.
 *  The pid is a number PROMPIT's own child carries, never a value from a request. */
export async function readGpuProcessMemory(pid: number): Promise<{ dedicatedMib: number; sharedMib: number } | null> {
  if (!IS_WIN || !Number.isInteger(pid) || pid <= 0) return null;
  const c = (k: string) => `'\\GPU Process Memory(pid_${pid}_*)\\${k}'`;
  const ps = `$s = (Get-Counter -Counter @(${c("Dedicated Usage")},${c("Shared Usage")}) -MaxSamples 1 -ErrorAction SilentlyContinue).CounterSamples; ` +
    `$d = ($s | Where-Object { $_.Path -like '*dedicated usage' } | Measure-Object CookedValue -Sum).Sum; ` +
    `$h = ($s | Where-Object { $_.Path -like '*shared usage' } | Measure-Object CookedValue -Sum).Sum; "$([int64]$d),$([int64]$h)"`;
  try {
    const out = await new Deno.Command(windowsTool(WINDOWS_PROGRAMS.powershell), {
      args: ["-NoProfile", "-NonInteractive", "-Command", ps], stdout: "piped", stderr: "null", stdin: "null",
      env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(GPU_COUNTERS_TIMEOUT_MS),
    }).output();
    return out.success ? parseGpuProcessMemory(new TextDecoder().decode(out.stdout.subarray(0, 4096))) : null;
  } catch { return null; }
}

/** Free VRAM the instant before the engine was spawned, so what it took can be
 *  measured once it has loaded. Null when nothing is starting. */
export let llamaFreeBeforeStart: number | null = null;

/** `place.visionCpu` (v12.67) is the start's own decision (visionOnCpuFor), made from llama.cpp's figures
 *  before the spawn; nothing else sets it. */
/* ------------------------------ UNBIASED STRATA ------------------------------
 *
 * The second text engine (the operator, 5 November 2026): robertkarl/UnbiasedStrata, a C++ front end built from
 * llama.cpp's own server code (`unbiased-strata`) that runs an engine binary (`strata-poly`, `strata`, `strata-dsv41`)
 * as its child and speaks to it over a line protocol. It answers the same /health, /props, /v1/models and
 * /v1/chat/completions PROMPIT asks llama-server, so everything after the launch line is the llama.cpp path unchanged:
 * the same port, key, log pump, supervisor, caps probe and requests. Linux, and since v12.126 Windows (its own Windows
 * front end: the engine in the front end's Job Object, so PROMPIT's job allows two processes, engineJobProcesses). Its
 * paths are the operator's, never searched for.
 *
 * Read from its source at main 22abfdb and its llama.cpp pin (robertkarl/llama.cpp a6de9af3), not from a running copy:
 * the front end's --help prints only its own usage and exits 2, so PROMPIT does not probe it. Every safety flag
 * engineSafetyArgs passes exists in that pin's common/arg.cpp, and it reads LLAMA_API_KEY from the environment, so
 * the key never goes on the command line.
 */
export type TextEngineKind = "llama" | "strata" | "vllm";
export const ENGINE_KIND_NAME: Readonly<Record<TextEngineKind, string>> = { llama: "llama.cpp", strata: "Pro-Strata", vllm: "vLLM" };

/** Which engine a set of settings starts. Anything but "strata" (absent in every file from before it) is llama.cpp. Pure. */
/** What a crash or a silence calls the engine: the program the operator would look for. Pure. */
export function engineProgramWord(o: Pick<LlamaOpts, "engine"> | null | undefined): string {
  const k = engineKindOf(o);
  return k === "strata" ? "Pro-Strata" : k === "vllm" ? "vLLM" : "llama-server";
}

export function engineKindOf(o: Pick<LlamaOpts, "engine"> | null | undefined): TextEngineKind {
  return o?.engine === "strata" ? "strata" : o?.engine === "vllm" ? "vllm" : "llama";
}

/** Which engine a folder's PROVIDER asks for. Pure. */
export function engineKindForProvider(provider: string): TextEngineKind {
  return provider === STRATA_PROVIDER ? "strata" : provider === VLLM_PROVIDER ? "vllm" : "llama";
}

/** Why Strata cannot run on this system, or null on Linux and, since v12.126, Windows (Pro-Strata's own Windows front
 *  end, built with MSVC 2022 and CUDA 12.9 and run on a 20 GB NVIDIA card, 21 November 2026). Pure. */
export function strataUnsupported(os: string = Deno.build.os): string | null {
  if (os === "linux" || os === "windows") return null;
  return `Pro-Strata runs on Linux and Windows, not on ${os}.`;
}

/**
 * PROMPIT never swaps the one engine on its own (the operator's choice of PROVIDER per folder, 5 November 2026): a run in
 * a folder whose PROVIDER names the other engine than the one running, starting, or last started (what a wake or a
 * crash restart would start again) is refused with what to press. Null when they agree, or when no engine has been
 * started since PROMPIT opened (the run then meets "could not connect", as it always did). Pure.
 */
export function engineMismatch(provider: string, opts: Pick<LlamaOpts, "engine"> | null, live: boolean): string | null {
  if (!opts) return null;
  const want = engineKindForProvider(provider), have = engineKindOf(opts);
  if (want === have) return null;
  return `This folder runs on ${ENGINE_KIND_NAME[want]} (PROVIDER), and the engine ${live ? "running is" : "last started was"} `
    + `${ENGINE_KIND_NAME[have]}. PROMPIT does not swap engines on its own: ${live ? "stop it on the ENGINE panel, then " : ""}`
    + `press START there to run ${ENGINE_KIND_NAME[want]}, or pick ${ENGINE_KIND_NAME[have]} under PROVIDER.`;
}

/** The engine options' longest accepted text and most words. */
export const STRATA_OPTIONS_MAX = 2000;
export const STRATA_OPTIONS_WORDS = 64;

/** The engine that reads the model's GGUF as it is (UnbiasedStrata README, "Run"): PROMPIT gives it the MODEL file and
 *  THREADS itself. The other two take their files in the options (packs, shards). Pure. */
export function strataReadsGguf(engine: string): boolean {
  // v12.126: by programName, so Windows' strata-poly.exe is strata-poly too (it was not: no model, no threads, no plan).
  return programName(engine) === "strata-poly";
}

/** What PROMPIT passes after `--` itself, refused in the operator's options so a launch never carries two. v12.103: and,
 *  to strata-poly, KV QUANT's and DECODING's own flags (strataPlan), so the switches are the one place they are set. Pure. */
export function strataOwnOptions(engine: string): string[] {
  return ["--serve", "--max-context", ...(strataReadsGguf(engine) ? ["--model", "--threads", ...STRATA_PLAN_FLAGS, ...STRATA_TUNE_FLAGS, ...STRATA_TUNE_ALIASES] : [])];
}

/** v12.103: the strata-poly flags KV QUANT and DECODING set (strataPlan), never the operator's options. */
export const STRATA_PLAN_FLAGS: readonly string[] = ["--kv", "--no-draft", "--draft-model"];

/** v12.115: the strata-poly flags the ENGINE panel's Pro-Strata settings set (strataTuneFor), never the operator's options. */
export const STRATA_TUNE_FLAGS: readonly string[] = [...Object.values(STRATA_TUNE).map((r) => r.flag), "--batch-mtp"];
/** Aliases of STRATA_TUNE_FLAGS refused in the operator's options so a launch never carries duplicates. */
const STRATA_TUNE_ALIASES: readonly string[] = ["--slots"];
/** The ENGINE panel's name for each of them. */
const STRATA_TUNE_NAMES: Readonly<Record<string, string>> = {
  "--tail-skip": "EXPERT SKIP",
  "--cache-bias": "CACHE BIAS",
  "--vram-reserve-mib": "VRAM RESERVE",
  "--resident-budget-gib": "RAM CACHE",
  "--batch": "PARALLEL SLOTS",
  "--slots": "PARALLEL SLOTS",
  "--batch-mtp": "BATCH MTP",
};

/** The refusal for one of PROMPIT's own flags in the engine options, naming the control that sets it. Pure. */
function strataOwnRefusal(flag: string): string {
  if (flag === "--serve") return "--serve is added by the front end; take it out of the engine options.";
  if (flag === "--kv") return "--kv is set by PROMPIT from KV QUANT in the ENGINE panel; take it out of the engine options.";
  if (flag === "--no-draft" || flag === "--draft-model") return `${flag} is set by PROMPIT from DECODING (and its MTP head file) on the engine panel; take it out of the engine options.`;
  if (STRATA_TUNE_NAMES[flag]) return `${flag} is set by PROMPIT from ${STRATA_TUNE_NAMES[flag]} on the engine panel (under Pro-Strata); take it out of the engine options.`;
  return `${flag} is set by PROMPIT (MODEL, CTX and THREADS on the engine panel); take it out of the engine options.`;
}

/* --- KV QUANT and DECODING on Unbiased Strata (v12.103) -------------------------------------------------------------
 *
 * The operator, 8 November 2026, on KV QUANT doing nothing on Strata: "that is misleading and pointless for that setting
 * to be there. Fix that. It should follow what PROMPIT runs on that setting", then the same for GPU layers, flash
 * attention and decoding. strata-poly's own help and source (engine-g33, read that day):
 *   --kv fmt         fp16 (default) or q8_0; q8_0 "is only supported for qwen35moe models in v1" (src/poly/engine.cpp),
 *                    and any other model with it refuses to start.
 *   --no-draft       the block that guesses ahead is not run (the model's own MTP block, or --draft-model's).
 *   --draft-model F  that block from another file, "for Gemma 4, its draft model".
 *   --lookup N       guessing from an earlier repeat (default 3, 0 = never).
 * So KV QUANT maps to --kv q8_0 where the engine takes it, and DECODING to the guessing: Plain none, ngram-mod the repeats
 * alone, MTP the model's block (or its head file) with the repeats beside it as Strata runs them. A separate draft model
 * Strata does not have: START refuses that, rather than run something the operator did not pick. GPU layers and flash
 * attention have no Strata flag: the page dims them, and nothing claims they were passed. Only strata-poly is given these:
 * PROMPIT does not know another engine's flags (it gives that one no model or threads either).
 */

/** The model types strata-poly keeps a q8_0 KV cache for (src/poly/engine.cpp: "qwen35moe" alone in v1). Next version: for
 *  an older build only, one without --plan; a build with it says per model (strataModelPlanFor). */
export const STRATA_Q8_KV_ARCHS: readonly string[] = ["qwen35moe"];

/* --- Pro-Strata's 4-bit caches (v12.114) ------------------------------------------------------------------------------
 *
 * The operator, 15 November 2026: "add q4 and q8-q4 kv quant support for Pro-Strata since it blocks its implementation in
 * prompit". Pro-Strata's builds from that day keep q4_0 and k8v4 (8-bit keys, 4-bit values, both after a 256-point
 * Hadamard rotation) and list the caches each program takes on one line of its --help:
 *   strata-poly:  `kv formats: fp16 q8_0 int8 int8k q4_0 k8v4`  (q4_0 and k8v4 for Qwen3.5/3.6 MoE, heads of 256 values)
 *   the front end: `kv formats for strata: fp16 q8_0 q4_0 k8v4`  (the models it hands to strata: Qwen3.8 Flash-Next)
 * PROMPIT asks each program once per build and passes a q4 choice only where its line names it. An older build lists
 * none and runs q8_0 for those choices, as before; a program that does not answer is asked again next time.
 * Flash-Next: the front end gives strata its int8 cache (one scale per 64 values) when no --kv is passed, so KV QUANT off
 * keeps passing nothing (that is what every Steam Deck load of it ran) and the records now say the 8-bit cache it keeps.
 */

/** The models the front end hands to `strata` rather than strata-poly (frontend/engine_route.hpp, strata_only_arch).
 *  Next version: for an older build only, one without --plan; a build with it names the program per model. */
export const STRATA_ROUTED_ARCHS: readonly string[] = ["qwen4exp"];

/** The --kv names a Pro-Strata build lists, per program: `poly` strata-poly's, `front` the front end's for strata. Null
 *  where the program was not asked or did not answer; an empty set where it answered without the line (an older build). */
export interface StrataKvFormats {
  poly: ReadonlySet<string> | null; front: ReadonlySet<string> | null;
  /** v12.115: every option strata-poly's --help lists, and the tuning flags the front end's `tuning for strata:` line
   *  says it passes on to strata. Absent or null where the program was not asked or did not answer. */
  polyFlags?: ReadonlySet<string> | null; frontTune?: ReadonlySet<string> | null;
  /** Next version: whether the front end's `thinking cap:` line says it keeps a request's reasoning_budget_tokens
   *  (strataFrontCapIn). Absent or null where it was not asked or did not answer. */
  frontCap?: boolean | null;
  /** Next version: whether the front end's --help lists `--plan` (strataModelPlanFor asks a build only when it does).
   *  Absent or null where it was not asked or did not answer. */
  frontPlan?: boolean | null;
}
export const STRATA_NO_FORMATS: StrataKvFormats = { poly: null, front: null };

/** How long a Pro-Strata program may take to print its --help (it prints and exits before it loads anything). */
export const STRATA_HELP_TIMEOUT_MS = 20_000;

/** The --kv names one program's --help lists on its own line: strata-poly's `kv formats:`, the front end's `kv formats for
 *  strata:` (neither pattern reads the other's line). Empty when the line is not there. Pure. */
export function strataKvFormatsIn(help: string, which: "poly" | "front"): Set<string> {
  const m = (which === "poly" ? /^[ \t]*kv formats:[ \t]*(.*)$/m : /^[ \t]*kv formats for strata:[ \t]*(.*)$/m).exec(help);
  return new Set(m ? m[1].split(/\s+/).filter((w) => /^[a-z0-9_]+$/.test(w)) : []);
}

/** v12.115: the options a --help text lists, one per line that starts with one (strata-poly's `  --tail-skip N  ...`).
 *  Pure. */
export function strataHelpFlags(help: string): Set<string> {
  return new Set([...String(help).matchAll(/^[ \t]{0,8}(--[a-z][a-z0-9-]{0,40})(?=[\s,=]|$)/gm)].map((m) => m[1]));
}

/** v12.115: the tuning flags the front end's own line says it passes on to strata for the models it hands it
 *  (`  tuning for strata: --tail-skip --cache-bias --vram-reserve-mib`). Empty when the line is not there. Pure. */
export function strataFrontTuneIn(help: string): Set<string> {
  const m = /^[ \t]*tuning for strata:[ \t]*(.*)$/m.exec(help);
  return new Set(m ? m[1].split(/\s+/).filter((w) => /^--[a-z][a-z0-9-]{0,40}$/.test(w)) : []);
}

/** Next version: whether the front end's own line says it keeps a request's thinking cap (`  thinking cap:
 *  reasoning_budget_tokens`, Pro-Strata's frontend/main.cpp). A front end from before it reads the field and does
 *  nothing with it: strata samples in its own process and was never handed the end of the thinking. Pure. */
export function strataFrontCapIn(help: string): boolean {
  return /^[ \t]*thinking cap:[^\n]*\breasoning_budget_tokens\b/m.test(String(help));
}

/** One program's answer, kept per build (path, size and time): asked once, as toolFlags asks a tool. v12.115: with the
 *  flags it lists (strata-poly: every option; the front end: its tuning line). Next version: and the front end's
 *  thinking cap line. */
interface StrataHelpAnswer { kv: Set<string>; flags: Set<string>; cap: boolean; plan: boolean }
const strataKvCache = new Map<string, StrataHelpAnswer>();
function strataKvKey(bin: string, which: "poly" | "front"): string {
  const st = statSafe(bin);
  return `${which}|${bin}|${st?.size ?? 0}|${st?.mtime?.getTime() ?? 0}`;
}

/** Ask one program for its line. Only for a path strataBinaries() passed: this runs the file. A run that fails, or prints
 *  no usage text, is not kept and is asked again next time; a usage text without the line is kept as an empty set. */
async function strataKvFormatsOf(bin: string, which: "poly" | "front"): Promise<StrataHelpAnswer | null> {
  const key = strataKvKey(bin, which);
  const had = strataKvCache.get(key);
  if (had) return had;
  try {
    const out = await new Deno.Command(bin, { args: ["--help"], stdout: "piped", stderr: "piped", stdin: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(STRATA_HELP_TIMEOUT_MS) }).output();
    const text = (new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr)).slice(0, 65_536);
    if (!/usage/i.test(text)) return null;
    const found = { kv: strataKvFormatsIn(text, which), flags: which === "poly" ? strataHelpFlags(text) : strataFrontTuneIn(text), cap: which === "front" && strataFrontCapIn(text), plan: strataHelpFlags(text).has("--plan") };
    if (strataKvCache.size > 16) strataKvCache.clear();
    strataKvCache.set(key, found);
    return found;
  } catch { return null; }
}

/** What the set programs list, asked where not yet known: the front end always, strata-poly when it is the engine. Nothing
 *  is run for a program strataBinaries() refuses, or off Linux. */
export async function strataKvFormatsFor(st: Pick<State, "strata_frontend" | "strata_engine"> = state()): Promise<StrataKvFormats> {
  if (strataUnsupported()) return STRATA_NO_FORMATS;
  const b = strataBinaries(st);
  if (b.error) return STRATA_NO_FORMATS;
  const [front, poly] = await Promise.all([strataKvFormatsOf(b.frontend, "front"), strataReadsGguf(b.engine) ? strataKvFormatsOf(b.engine, "poly") : Promise.resolve(null)]);
  return { front: front?.kv ?? null, poly: poly?.kv ?? null, frontTune: front?.flags ?? null, polyFlags: poly?.flags ?? null, frontCap: front ? front.cap : null, frontPlan: front ? front.plan : null };
}

/** What is known of the set programs now, without running anything (the sync readers: kvPassedFor). */
export function strataKvFormatsKnown(st: Pick<State, "strata_frontend" | "strata_engine"> = state()): StrataKvFormats {
  const front = st.strata_frontend ?? "", engine = st.strata_engine ?? "";
  const f = front ? strataKvCache.get(strataKvKey(front, "front")) ?? null : null;
  const p = engine && strataReadsGguf(engine) ? strataKvCache.get(strataKvKey(engine, "poly")) ?? null : null;
  return { front: f?.kv ?? null, poly: p?.kv ?? null, frontTune: f?.flags ?? null, polyFlags: p?.flags ?? null, frontCap: f ? f.cap : null, frontPlan: f ? f.plan : null };
}

/* --- Pro-Strata's own plan for a model (next version) -----------------------------------------------------------------
 *
 * The operator's rule, 20 November 2026: KV QUANT and CACHE BIAS behave for every model the way llama.cpp's cache setting
 * does: the choice runs wherever the engine can run it, and where it cannot, the nearest it can runs and PROMPIT says so
 * in one sentence; PROMPIT keeps no per-model lists of what Pro-Strata takes, it asks Pro-Strata. A build whose two
 * front end lists `--plan` on its --help answers, for the launch line it is given, with lines like
 *   plan: model qwen4exp strata      the model's type, and the program that would run it
 *   plan: kv fp16 int8 q4_0 k8v4     every --kv name it takes (q4_0 and k8v4 only for heads of 256 values)
 *   plan: kv8 int8                   its 8-bit cache; absent where it has none
 *   plan: cache-bias yes             whether it takes --cache-bias
 *   plan: draft dflash               the separate draft files it takes (--draft-model); absent where it takes none
 *                                    (next version: Inkling 2's DFlash/DSpark drafter; an older build never says it)
 *   plan: refuse <reason>            only where these options would be refused at load
 * reading only the GGUF header(s), and exits (0 for an answered plan, refuse line included; 2 when the model cannot be read
 * or an option is refused by strata-poly's own parser) before any device call. Anything but exit 0 is no plan. A key this version does not know is ignored. A build without `--plan` runs today's rules (STRATA_Q8_KV_ARCHS,
 * STRATA_ROUTED_ARCHS, STRATA_CACHE_BIAS_ARCHS), which are kept for older builds only.
 */

/** What Pro-Strata says of one model under `--plan`. */
export interface StrataModelPlan {
  /** The model's type (general.architecture), and the program that would run it: strata-poly or strata. */
  arch: string; engine: string;
  /** Every --kv name the model takes; its 8-bit cache's name, or null where it has none. */
  kv: string[]; kv8: string | null;
  cacheBias: boolean;
  /** Next version: the kinds of separate draft file it takes for this model ("dflash": a DFlash or DSpark drafter); absent
   *  where the plan names none, as every older build's does. */
  draft?: string[];
  /** Concurrent batching: max slots per GPU from `plan: batch N` (2..32); absent when unsupported. */
  batch?: number;
  /** Concurrent batching: `plan: batch-mtp yes` (`strata` only); absent when unsupported. */
  batchMtp?: boolean;
  /** The engine's own words where the given options would be refused at load; null otherwise. */
  refuse: string | null;
}

/** The longest refusal kept from a plan. */
export const STRATA_PLAN_REFUSE_MAX = 600;

/** A `--plan` answer read: the first line of each key, unknown keys ignored. Null when the model, kv or cache-bias line is
 *  missing or not as written. Pure. */
export function strataModelPlanIn(text: string): StrataModelPlan | null {
  const got = new Map<string, string>();
  for (const m of String(text).matchAll(/^plan: ([a-z0-9-]{1,40})(?:[ \t]+([^\r\n]*))?\r?$/gm)) {
    if (!got.has(m[1])) got.set(m[1], (m[2] ?? "").trim());
  }
  const name = /^[a-z0-9_]{1,40}$/;
  const model = /^([A-Za-z0-9_.-]{1,80})[ \t]+([a-z0-9_-]{1,40})$/.exec(got.get("model") ?? "");
  const kv = got.has("kv") ? (got.get("kv") ?? "").split(/\s+/).filter(Boolean) : null;
  const bias = got.get("cache-bias");
  if (!model || !kv || !kv.every((w) => name.test(w)) || (bias !== "yes" && bias !== "no")) return null;
  const kv8 = got.get("kv8") ?? "";
  if (kv8 && !name.test(kv8)) return null;
  const refuse = got.has("refuse") ? (got.get("refuse") || "no reason given").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, STRATA_PLAN_REFUSE_MAX) : null;
  // Next version: a draft line not as written names no draft file, so Draft model stays refused (never a guess that it works).
  const drafts = (got.get("draft") ?? "").split(/\s+/).filter(Boolean);
  const draft = drafts.length && drafts.every((w) => name.test(w)) ? { draft: drafts } : {};
  const batchRaw = Number(got.get("batch") ?? "");
  const batch = Number.isInteger(batchRaw) && batchRaw >= 2 && batchRaw <= 32 ? { batch: batchRaw } : {};
  const batchMtp = got.get("batch-mtp") === "yes" ? { batchMtp: true } : {};
  return { arch: model[1], engine: model[2], kv, kv8: kv8 || null, cacheBias: bias === "yes", ...draft, ...batch, ...batchMtp, refuse };
}

/** Whether a build is asked for its plan: strata-poly is the engine, and the front end's --help lists `--plan` (it is the
 *  one PROMPIT runs; it hands strata-poly its own --plan). Pure. */
export function strataPlanAsked(engine: string, formats: StrataKvFormats): boolean {
  return strataReadsGguf(engine) && formats.frontPlan === true;
}

/** Plans asked, per front-end build, engine build, model file (path, size and time) and launch line. An answered plan is
 *  kept, and so is "the model cannot be read" (exit 2, kept as null); a run that fails otherwise is asked again. */
const strataModelPlanCache = new Map<string, StrataModelPlan | null>();
function strataModelPlanKey(front: string, engine: string, model: string, args: readonly string[]): string {
  const st = statSafe(model);
  return [strataKvKey(front, "front"), strataKvKey(engine, "poly"), model, st?.size ?? 0, st?.mtime?.getTime() ?? 0, ...args].join("\u0000");
}

/** Ask the front end for its plan of one launch line. Only for paths strataBinaries() passed (this runs the file), with
 *  the engines' blanked environment, no stdin, a wall clock and the output capped, as its --help is asked. `undefined`:
 *  no answer (not kept). */
async function strataModelPlanOf(front: string, engine: string, model: string, args: readonly string[]): Promise<StrataModelPlan | null | undefined> {
  const key = strataModelPlanKey(front, engine, model, args);
  if (strataModelPlanCache.has(key)) return strataModelPlanCache.get(key);
  try {
    const out = await new Deno.Command(front, { args: ["--plan", ...args], stdout: "piped", stderr: "null", stdin: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(STRATA_HELP_TIMEOUT_MS) }).output();
    const plan = out.code === 0 ? strataModelPlanIn(new TextDecoder().decode(out.stdout.subarray(0, 65_536))) : null;
    if (out.code !== 2 && !plan) return undefined;
    if (strataModelPlanCache.size > 64) strataModelPlanCache.clear();
    strataModelPlanCache.set(key, plan);
    return plan;
  } catch { return undefined; }
}

/** One model's plan for a start of these settings, and whether the build was asked. `options`: what goes after `--`
 *  beyond the context, model and threads (none: the model's own plan, which the rules read; the whole launch: whether
 *  that line would be refused). Nothing is run off Linux, for a program strataBinaries() refuses, or for a build whose
 *  --help does not list --plan. */
export async function strataModelPlanFor(o: LlamaOpts, st: Pick<State, "strata_frontend" | "strata_engine"> = state(), formats?: StrataKvFormats, options: readonly string[] = []): Promise<{ plan: StrataModelPlan | null; asked: boolean }> {
  if (strataUnsupported() || !o.model) return { plan: null, asked: false };
  const b = strataBinaries(st);
  if (b.error || !strataPlanAsked(b.engine, formats ?? await strataKvFormatsFor(st))) return { plan: null, asked: false };
  const plan = await strataModelPlanOf(b.frontend, b.engine, joinPath(modelsDir(), o.model), strataArgs(o, b.engine, options));
  return { plan: plan ?? null, asked: true };
}

/** The model's own plan, if already asked, without running anything (the sync readers: kvPassedFor). */
export function strataModelPlanKnown(o: LlamaOpts, st: Pick<State, "strata_frontend" | "strata_engine"> = state()): StrataModelPlan | null {
  const front = st.strata_frontend ?? "", engine = st.strata_engine ?? "";
  if (!front || !o.model || !strataPlanAsked(engine, strataKvFormatsKnown(st))) return null;
  return strataModelPlanCache.get(strataModelPlanKey(front, engine, joinPath(modelsDir(), o.model), strataArgs(o, engine, []))) ?? null;
}

/** Plans for the models list, four asked at a time, each with the engine's last settings and that model. Empty where the
 *  build is not asked. */
async function strataModelPlans(names: readonly string[], formats: StrataKvFormats): Promise<Map<string, StrataModelPlan | null>> {
  const out = new Map<string, StrataModelPlan | null>();
  const st = state();
  if (strataUnsupported() || !strataPlanAsked(st.strata_engine ?? "", formats)) return out;
  const base = llama.opts ?? st.llama_opts ?? DEFAULT_LLAMA_OPTS;
  for (let i = 0; i < names.length; i += 4) {
    const part = names.slice(i, i + 4);
    const got = await Promise.all(part.map((name) => strataModelPlanFor({ ...base, model: name, mmproj: null, draft: "" }, st, formats).catch(() => ({ plan: null }))));
    part.forEach((name, k) => out.set(name, got[k].plan));
  }
  return out;
}

/** Said at a start whose build lists --plan and gave none for the model: today's rules run instead. */
export const STRATA_NO_PLAN_NOTE = "Pro-Strata gave no plan for this model (--plan), so PROMPIT used its own older rules for KV QUANT and CACHE BIAS.";

/** The --kv name as one of KV QUANT's choices, for the records: fp16 f16, q4_0, k8v4 the mix, any 8-bit cache q8_0. */
function strataKvChoiceOfName(name: string): KvChoice {
  return name === "fp16" ? "f16" : name === "q4_0" ? "q4_0" : name === "k8v4" ? "q8_0/q4_0" : "q8_0";
}

/** KV QUANT from Pro-Strata's plan: f16 passes `--kv fp16` always; q8_0 the model's 8-bit cache; q4_0 and the mix their
 *  names where listed. A choice the model does not take falls back to its 8-bit cache, then to fp16, with one sentence
 *  naming the model's type and what runs. Pure. */
export function strataKvFromPlan(kv: KvChoice, plan: StrataModelPlan): { flags: string[]; kv: KvChoice; note: string | null } {
  const run = (name: string, note: string | null = null) => ({ flags: ["--kv", name], kv: strataKvChoiceOfName(name), note });
  if (kv === "f16") return run("fp16");
  const want = kv === "q8_0" ? plan.kv8 : kv === "q4_0" ? "q4_0" : "k8v4";
  if (want && (kv === "q8_0" || plan.kv.includes(want))) return run(want);
  const wanted = kv === "q8_0" ? "8-bit" : kv === "q4_0" ? "q4_0" : "K q8_0, V q4_0 (k8v4)";
  const why = `Pro-Strata takes no ${wanted} cache for this ${plan.arch} model.`;
  if (kv !== "q8_0" && plan.kv8) return run(plan.kv8, `${kvOnWords(kv)}, but this load keeps an 8-bit cache (${plan.kv8}): ${why}`);
  return run("fp16", `${kvOnWords(kv)}, but this load keeps an f16 cache: ${why}`);
}

/** A model's head size for keys and for values, as its header states them; null where it does not. Never derived from the
 *  width over the query heads: Qwen3.6-35B-A3B's header states 256, and 2048 over its 16 heads is 128. Pure. */
export function strataHeads(main: GgufInfo | null): { k: number | null; v: number | null } {
  return { k: main?.keyLength ?? null, v: main?.valueLength ?? null };
}

/** KV QUANT on Pro-Strata (v12.103; its 4-bit caches v12.114): the --kv a start passes for a choice, the cache that then
 *  runs, and the one sentence said when that is not the choice. Next version: by Pro-Strata's own plan for the model
 *  where the build gives one (strataKvFromPlan); otherwise, for an older build, by the model's type and what it lists. Pure. */
export function strataKvFor(kv: KvChoice, main: GgufInfo | null, formats: StrataKvFormats = STRATA_NO_FORMATS, plan: StrataModelPlan | null = null): { flags: string[]; kv: KvChoice; note: string | null } {
  if (plan) return strataKvFromPlan(kv, plan);
  const arch = main?.arch ?? null;
  const q8 = (note: string | null) => ({ flags: ["--kv", "q8_0"], kv: "q8_0" as KvChoice, note });
  const want = kv === "q4_0" ? "q4_0" : "k8v4";
  if (arch && STRATA_ROUTED_ARCHS.includes(arch)) {
    // The front end hands this model to strata; with no --kv it gives strata its int8 cache (engine_route.hpp).
    if (kv === "f16") return { flags: [], kv: "q8_0", note: `KV QUANT is off, but this load keeps an 8-bit cache: Pro-Strata's front end gives strata its int8 cache for a ${arch} model unless told otherwise.` };
    if (kv === "q8_0") return q8(null);
    if (formats.front?.has(want)) return { flags: ["--kv", want], kv, note: null };
    return q8(`${kvOnWords(kv)}, but this load keeps a q8_0 cache: this Pro-Strata build has no q4 cache for a ${arch} model (its front end's --help lists none; builds from 15 November 2026 have one).`);
  }
  if (arch && STRATA_Q8_KV_ARCHS.includes(arch)) {
    if (kv === "f16") return { flags: [], kv: "f16", note: null };
    if (kv === "q8_0") return q8(null);
    if (!formats.poly?.has(want)) return q8(`${kvOnWords(kv)}, but this load keeps a q8_0 cache: this Pro-Strata build has no q4 cache (strata-poly's --help lists none; builds from 15 November 2026 have one).`);
    const h = strataHeads(main);
    if (h.k !== 256 || h.v !== 256) {
      const said = h.k === null || h.v === null ? "could not be read" : h.k === h.v ? `are ${h.k}` : `are ${h.k} (keys) and ${h.v} (values)`;
      return q8(`${kvOnWords(kv)}, but this load keeps a q8_0 cache: Pro-Strata's q4 cache needs heads of 256 values, and this model's ${said}.`);
    }
    return { flags: ["--kv", want], kv, note: null };
  }
  if (kv === "f16") return { flags: [], kv: "f16", note: null };
  return { flags: [], kv: "f16", note: arch
    ? `${kvOnWords(kv)}, but this load keeps an f16 cache: through PROMPIT, Pro-Strata keeps a quantized cache for Qwen3.5/3.6 MoE and Qwen3.8 Flash-Next models only, and this one is ${arch}.`
    : `${kvOnWords(kv)}, but this load keeps an f16 cache: the model's header could not be read, and through PROMPIT Pro-Strata keeps a quantized cache for Qwen3.5/3.6 MoE and Qwen3.8 Flash-Next models only.` };
}

/** v12.114: the cache a Pro-Strata engine says it keeps as it loads, as one of KV QUANT's choices: strata-poly's own line
 *  (`strata-poly: q4_0 KV cache: 288 bytes a row (rotated)`; it prints none for f16), and, for a model the front end
 *  hands to strata, the front end's line naming strata's --kv (`unbiased-strata: ... started as .../strata ... --kv int8
 *  ...`; strata's int8 is its 8-bit cache, q8_0 here). Null for any other line. Pure. */
export function strataKvSaid(line: string): KvChoice | null {
  const poly = /^strata-poly: (q8_0|q4_0|k8v4) KV cache: /.exec(line);
  if (poly) return poly[1] === "k8v4" ? "q8_0/q4_0" : poly[1] as KvChoice;
  const front = /^unbiased-strata: .*\bstarted as \S+ .*?(?:^|\s)--kv (fp16|int8|q4_0|k8v4)(?=\s|$)/.exec(line);
  if (!front) return null;
  return front[1] === "fp16" ? "f16" : front[1] === "int8" ? "q8_0" : front[1] === "k8v4" ? "q8_0/q4_0" : "q4_0";
}

/** v12.114: the running Strata engine's own word on its cache, against what its launch planned: the records take the
 *  engine's, and a difference is said. Read from the engine's log pump for its own child. */
export function noteStrataKv(line: string): void {
  const said = strataKvSaid(line);
  const l = llama.launch;
  if (!said || !l || l.kvUnknown || said === l.kv) return;
  broadcast({ event: "LLAMA_LOG", src: "strata", severity: "warn", is_error: false, payload: `Pro-Strata says it keeps a ${KV_CHOICES[said].words} cache, not the ${KV_CHOICES[l.kv].words} cache PROMPIT planned for this load; the records say ${KV_CHOICES[said].words}.` });
  llama.launch = { ...l, kv: said, kvQuant: said !== "f16" };
}

/* --- Pro-Strata's own tuning (v12.115) ---------------------------------------------------------------------------------
 *
 * The operator, 16 November 2026: "aren't there supposed to be some variance with Pro-Strata's so users can tweak? Of
 * course make sure the default is what's recommended." Three settings on the ENGINE panel under Pro-Strata, each the one
 * owner of its strata-poly flag (State.strata_skip, strata_bias, strata_reserve; null is Auto):
 *   EXPERT SKIP   --tail-skip N: an expert outside VRAM that every token of a window ranks at place N+1 or later is left
 *                 out (strata-poly's default 0; strata's 7 on CUDA). The front end hands it to strata as
 *                 STRATA_ROUTE_TAIL_SKIP. Off passes 0, so neither engine's own default applies.
 *   CACHE BIAS    --cache-bias F: an expert in VRAM gets F on its router score before a token picks; the weights stay the
 *                 router's (strata-poly: qwen35moe only, any other model refuses to start with it; strata: its
 *                 STRATA_ROUTE_PRIOR, through a front end whose tuning line lists it).
 *   VRAM RESERVE  --vram-reserve-mib N: VRAM left free beside the expert cache. Auto passes nothing: the engine's own.
 *   RAM CACHE     (next version; the operator, 23 November 2026: "so shouldn't Prompit have a lever for that for
 *                 Pro-Strata engine?") --resident-budget-gib N, for a model the front end hands to strata only (Qwen3.8
 *                 Flash-Next; strata-poly has no such flag and keeps the experts it does not cache in RAM itself): N GiB
 *                 of the most used experts kept in RAM when they are read from the disk, 0 none (the file cache's
 *                 reads). Auto passes nothing: the front end's own (2 GiB). Only through a front end whose tuning line
 *                 lists it; an older one would drop it.
 * Auto is the measured value for the model's type (STRATA_TUNE_AUTO) and nothing for any other. A flag the program's
 * --help does not list is not passed, and that is said; a program that did not answer is taken to have it, as hasFlag
 * takes a flag, so the engine refuses one it lacks in its own words.
 */

/** Auto's values by the model's type. EXPERT SKIP 4: Qwen3.6 on the Steam Deck, 7 November 2026 (0 and 6 slower than 4,
 *  the same answers' checks); Qwen3.8 Flash-Next on the Deck and the 20 GB NVIDIA VM, every measured line since 13 November.
 *  CACHE BIAS 0.5 for qwen35moe: Qwen3.6 on the Steam Deck, 16 November 2026, alternated three times with none: each run
 *  faster than every baseline (+11% over nine answers), 7 of 7 checks each time. CACHE BIAS 0.5 for qwen4exp: Qwen3.8
 *  Flash-Next with its MTP head, 16 November 2026, 20 checks a run: the 20 GB NVIDIA VM four runs at 6.4-7.1 tok/s against
 *  3.2-3.3 for four without (1 lost a check, 2 three), the Steam Deck two at 3.9-4.0 against 3.4; EXPERT SKIP 7 2.1 and
 *  0 1.1 tok/s against 4's 3.2 on the VM, every check right. EXPERT SKIP 4 for gemma4: Gemma 4 26B-A4B on the Steam Deck,
 *  16 November 2026, 20 checks a run: off 7.0-7.3 tok/s, 6 8.0, 4 9.8, 2 10.6, every run 20 of 20 (one machine, one
 *  sample each); only for a gemma4 model with experts (STRATA_TUNE_NEEDS_EXPERTS: E4B and 12B have none). */
export const STRATA_TUNE_AUTO: Readonly<Record<string, Readonly<{ skip?: number; bias?: number }>>> = {
  qwen35moe: { skip: 4, bias: 0.5 },
  qwen4exp: { skip: 4, bias: 0.5 },
  gemma4: { skip: 4 },
};

/** The model types whose Auto applies only to a model whose header names its experts (`expertCount`): the type covers
 *  dense models too. An unread header gets nothing. */
export const STRATA_TUNE_NEEDS_EXPERTS: readonly string[] = ["gemma4"];

/** VRAM RESERVE's Auto on shared graphics memory (vramKind "amd-shared": a Steam Deck), for a model strata-poly runs
 *  itself. strata-poly's own reserve there is a thirty-second of the card: Gemma 4 26B-A4B with it took GTT to 7,831 MiB
 *  in 8 s (16 November 2026, twice, stopped by the test's guard at 7,600), and at 2048 peaked at 6,349, every answer
 *  right; Qwen3.6 has run at 2048 on the Deck since 12 November. A model the front end hands to strata gets nothing:
 *  the front end's own 1,200 on an integrated GPU (Flash-Next with its head peaked at 7,240 with it, and was stopped at
 *  7,603 with 1536). */
export const STRATA_SHARED_RESERVE_MIB = 2048;

/** What Auto runs for one model's type: STRATA_TUNE_AUTO, gated on its experts where the type needs it. Pure. */
function strataTuneAutoOf(main: GgufInfo | null): Readonly<{ skip?: number; bias?: number }> {
  const arch = main?.arch ?? null;
  if (!arch) return {};
  if (STRATA_TUNE_NEEDS_EXPERTS.includes(arch) && !((main?.expertCount ?? 0) > 0)) return {};
  return STRATA_TUNE_AUTO[arch] ?? {};
}

/** The model types CACHE BIAS is passed for: strata-poly's qwen35moe, and the type the front end hands to strata. Next
 *  version: for an older build only, one without --plan; a build with it says per model (cache-bias yes or no). */
export const STRATA_CACHE_BIAS_ARCHS: readonly string[] = ["qwen35moe", ...STRATA_ROUTED_ARCHS];

/** What a start passes for the four settings: `flags` for the launch line after DECODING's, `said` one line for the
 *  engine log naming what each runs, `notes` for each setting not passed as set. */
export interface StrataTunePlan { flags: string[]; said: string; notes: string[] }

/** The front end's tuning flags PROMPIT passes for a model it hands to strata only where its `tuning for strata:` line
 *  names them: an older front end would drop them (`... strata-poly's option, not passed to strata`) while the start
 *  said they ran. The others it has passed on since 13 November 2026. */
const STRATA_FRONT_TUNE_LISTED: readonly string[] = ["--cache-bias", "--resident-budget-gib", "--batch", "--batch-mtp"];
/** The first front end whose tuning line names each of them, for the notice. --resident-budget-gib has none yet: every
 *  front end built until RAM CACHE's own change (23 November 2026, not yet in a release) leaves it out, so its notice
 *  names no date. */
const STRATA_FRONT_TUNE_SINCE: Readonly<Record<string, string>> = { "--cache-bias": "16 November 2026" };

/** The Pro-Strata settings for one start, by the model's type, what the build lists, whether the card is shared graphics
 *  memory (`shared`: vramKind "amd-shared"), and the model's `--plan`. Pure. */
export function strataTuneFor(main: GgufInfo | null, tune: StrataTune, formats: StrataKvFormats = STRATA_NO_FORMATS, shared = false, plan: StrataModelPlan | null = null): StrataTunePlan {
  const arch = main?.arch ?? null;
  const auto = strataTuneAutoOf(main);
  // Next version: where Pro-Strata gives a plan, it names the program that runs the model; the list is for older builds.
  const routed = plan ? plan.engine === "strata" : !!arch && STRATA_ROUTED_ARCHS.includes(arch);
  const flags: string[] = [], notes: string[] = [], said: string[] = [];
  // A model the front end hands to strata: it passes --tail-skip and --vram-reserve-mib on as it always has, and
  // --cache-bias, --resident-budget-gib, --batch and --batch-mtp only where its tuning line says so. Any other: what
  // strata-poly's --help lists, or anything unasked.
  const lists = (flag: string) => routed ? !STRATA_FRONT_TUNE_LISTED.includes(flag) || formats.frontTune?.has(flag) === true : formats.polyFlags?.has(flag) ?? true;
  const why = (k: StrataTuneKey) => (tune[k] ?? null) === null ? " (Auto)" : "";
  const notListed = (name: string, v: string, flag: string) => routed
    ? `${name} ${v} is not passed: this Pro-Strata front end does not pass ${flag} on to strata (its --help has no tuning line naming it${STRATA_FRONT_TUNE_SINCE[flag] ? `; builds from ${STRATA_FRONT_TUNE_SINCE[flag]} do` : ""}).`
    : `${name} ${v} is not passed: this strata-poly's --help does not list ${flag}.`;
  // A value the operator set and the build cannot take is a notice; Auto's own value is only named in the log line, so
  // an older build is not warned about at every start for a setting nobody chose.
  const notPassed = (k: StrataTuneKey, name: string, v: string, flag: string, off: string) => {
    if ((tune[k] ?? null) === null) said.push(`${off} (Auto's ${v} is not passed: this build does not take ${flag})`);
    else { notes.push(notListed(name, v, flag)); said.push(off); }
  };
  // EXPERT SKIP
  const skip = tune.skip ?? auto.skip ?? null;
  if (skip === null) said.push("expert skip the engine's own");
  else if (!lists("--tail-skip")) notPassed("skip", "EXPERT SKIP", String(skip), "--tail-skip", "expert skip the engine's own");
  else { flags.push("--tail-skip", String(skip)); said.push(skip === 0 ? "expert skip off" : `expert skip ${skip}${why("skip")}`); }
  // CACHE BIAS
  const bias = tune.bias ?? auto.bias ?? 0;
  if (bias === 0) said.push("cache bias off");
  else if (plan) {
    // Next version: Pro-Strata's plan says whether the model takes it, through whichever program runs it.
    if (plan.cacheBias) { flags.push("--cache-bias", String(bias)); said.push(`cache bias ${bias}${why("bias")}`); }
    else if (tune.bias === null) said.push(`cache bias off (Auto's ${bias} is not passed: Pro-Strata takes no cache bias for this ${plan.arch} model)`);
    else { notes.push(`CACHE BIAS ${bias} is not passed: Pro-Strata takes no cache bias for this ${plan.arch} model.`); said.push("cache bias off"); }
  } else if (!arch || !STRATA_CACHE_BIAS_ARCHS.includes(arch)) {
    notes.push(`CACHE BIAS ${bias} is not passed: Pro-Strata takes it for Qwen3.5/3.6 MoE and Qwen3.8 Flash-Next models only, and this one is ${arch ? arch : "a model whose header could not be read"}.`);
    said.push("cache bias off");
  } else if (!lists("--cache-bias")) notPassed("bias", "CACHE BIAS", String(bias), "--cache-bias", "cache bias off");
  else { flags.push("--cache-bias", String(bias)); said.push(`cache bias ${bias}${why("bias")}`); }
  // VRAM RESERVE: Auto is the engine's own, except on shared graphics memory for a model strata-poly runs itself.
  const reserve = tune.reserve ?? (shared && !routed ? STRATA_SHARED_RESERVE_MIB : null);
  if (reserve === null) said.push("VRAM reserve the engine's own");
  else if (!lists("--vram-reserve-mib")) notPassed("reserve", "VRAM RESERVE", `${reserve} MiB`, "--vram-reserve-mib", "VRAM reserve the engine's own");
  else { flags.push("--vram-reserve-mib", String(reserve)); said.push(`VRAM reserve ${reserve} MiB${tune.reserve === null ? " (Auto, shared memory)" : ""}`); }
  // RAM CACHE (next version): a model the front end hands to strata only, through a front end that lists it. Auto passes
  // nothing and says nothing for a model strata-poly runs, so its line is as before.
  const ram = tune.ram;
  const ramWords = ram === 0 ? "off" : `${ram} GiB`;
  if (ram === null) { if (routed) said.push("RAM cache the front end's own"); }
  else if (!routed) {
    notes.push(`RAM CACHE ${ramWords} is not passed: it is for a model Pro-Strata runs with strata (Qwen3.8 Flash-Next), and this one is ${arch ? `${arch}, which strata-poly runs and whose experts it keeps in RAM itself` : "a model whose header could not be read"}.`);
  } else if (!lists("--resident-budget-gib")) {
    notes.push(notListed("RAM CACHE", ramWords, "--resident-budget-gib"));
    said.push("RAM cache the front end's own");
  } else { flags.push("--resident-budget-gib", String(ram)); said.push(ram === 0 ? "RAM cache off" : `RAM cache ${ram} GiB`); }
  // PARALLEL SLOTS (`--batch N`): null or 0 is off (1 solo slot); explicit 2..32 values are clamped to `plan.batch`
  // (or 8 without a plan). Independent of SUBAGENTS. Older front ends without `--batch` in `tuning for strata:`
  // (or strata-poly without `--batch`) never receive the flag.
  const tuneBatch = tune.batch ?? null;
  let batch = tuneBatch !== null && tuneBatch >= 2 ? tuneBatch : 0;
  const maxSlots = plan?.batch ?? 8;
  if (batch >= 2 && batch > maxSlots) {
    notes.push(`PARALLEL SLOTS ${tuneBatch} exceeds ${plan?.batch !== undefined ? `this model's limit (${plan.batch})` : "the 8-slot per-GPU limit"}; clamped to ${maxSlots}.`);
    batch = maxSlots;
  }
  // Concurrent batching needs support in the front end (whose `tuning for strata:` line advertises `--batch`) AND, for
  // strata-poly models, `--batch` in strata-poly's own `--help`.
  const frontHasBatch = formats.frontTune === undefined || formats.frontTune === null ? !routed : formats.frontTune.has("--batch");
  const canBatch = routed ? lists("--batch") : lists("--batch") && frontHasBatch;
  let activeBatch = 0;
  if (batch === 0) {
    if (tuneBatch === 0) said.push("parallel slots off");
  } else if (!canBatch) {
    notes.push(!frontHasBatch && !routed
      ? `PARALLEL SLOTS ${batch} is not passed: this Pro-Strata front end does not support --batch (its --help tuning line does not list it).`
      : notListed("PARALLEL SLOTS", String(batch), "--batch"));
    said.push("parallel slots off");
  } else {
    flags.push("--batch", String(batch));
    said.push(`parallel slots ${batch}`);
    activeBatch = batch;
    if (shared && batch > 2) {
      notes.push(`PARALLEL SLOTS ${batch} on shared graphics memory reserves extra KV/state VRAM (~0.25-0.5 GiB per slot); 2 is recommended on shared-memory GPUs.`);
    }
  }
  // BATCH MTP (`--batch-mtp`): strata-only optional flag, only when activeBatch >= 2 and `plan: batch-mtp yes`.
  if (tune.batchMtp === true) {
    if (activeBatch < 2) {
      notes.push("BATCH MTP is not passed: it requires PARALLEL SLOTS of 2 or more.");
    } else if (!routed || !plan?.batchMtp) {
      notes.push(`BATCH MTP is not passed: Pro-Strata supports --batch-mtp only on strata models whose plan lists batch-mtp yes${plan ? ` (this model is ${plan.arch} on ${plan.engine})` : ""}.`);
    } else if (!lists("--batch-mtp")) {
      notes.push(notListed("BATCH MTP", "on", "--batch-mtp"));
    } else {
      flags.push("--batch-mtp");
      said.push("batch MTP on");
    }
  }
  return { flags, said: `Pro-Strata tuning: ${said.join(", ")}.`, notes };
}

/** The Pro-Strata tuning settings as stored. */
export function strataTuneOf(st: Pick<State, "strata_skip" | "strata_bias" | "strata_reserve" | "strata_ram" | "strata_batch" | "strata_batch_mtp"> = state()): StrataTune {
  return {
    skip: st.strata_skip ?? null,
    bias: st.strata_bias ?? null,
    reserve: st.strata_reserve ?? null,
    ram: st.strata_ram ?? null,
    batch: st.strata_batch ?? null,
    batchMtp: st.strata_batch_mtp ?? null,
  };
}

/** Part D: the KV QUANT choice a Pro-Strata start of these settings takes: a profile's own (strataSet), else the ENGINE
 *  panel's. Read through kvChoiceOf every time, as the settings may come from the state file as written. Pure but for
 *  the state. */
export function strataKvOf(o: Pick<LlamaOpts, "strataSet"> | null | undefined): KvChoice {
  const set = o?.strataSet;
  return set && typeof set === "object" ? kvChoiceOf(set.kv) : kvChoiceOf(state().kv_quant);
}

/** Part D: the Pro-Strata settings a start of these settings takes: a profile's own (strataSet, each held to its
 *  range, anything else Auto/off), else the ENGINE panel's (strataTuneOf). Pure but for the state. */
export function strataTuneOfOpts(o: Pick<LlamaOpts, "strataSet"> | null | undefined): StrataTune {
  const set = o?.strataSet;
  if (!set || typeof set !== "object") return strataTuneOf();
  const t = (set.tune && typeof set.tune === "object" ? set.tune : {}) as Record<string, unknown>;
  return {
    skip: strataTuneValue("skip", t.skip),
    bias: strataTuneValue("bias", t.bias),
    reserve: strataTuneValue("reserve", t.reserve),
    ram: strataTuneValue("ram", t.ram),
    batch: strataTuneValue("batch", t.batch),
    batchMtp: strataBatchMtpValue(t.batchMtp),
  };
}

/** The ENGINE panel's words for one model, from strataTuneFor itself so they cannot say what a START does not run: `auto`
 *  is what Auto passes through these programs (a value an older build does not take is left out, and the page then says
 *  "the engine's own" or "off"), `bias` whether a set CACHE BIAS would be passed (the page dims it, never disables it),
 *  `ram` the same for RAM CACHE, `batch` the max concurrent slots (0 if unsupported), and `batchMtp` whether `--batch-mtp`
 *  would be passed when batching is active. */
export function strataTuneListing(main: GgufInfo | null, formats: StrataKvFormats, shared = false, plan: StrataModelPlan | null = null): {
  auto: { skip?: number; bias?: number; reserve?: number };
  bias: boolean;
  ram: boolean;
  batch: number;
  batchMtp: boolean;
} {
  const at = (flags: string[], f: string) => { const i = flags.indexOf(f); return i >= 0 ? Number(flags[i + 1]) : undefined; };
  const a = strataTuneFor(main, { skip: null, bias: null, reserve: null, ram: null, batch: null, batchMtp: null }, formats, shared, plan).flags;
  const auto: { skip?: number; bias?: number; reserve?: number } = {};
  const skip = at(a, "--tail-skip"), bias = at(a, "--cache-bias"), reserve = at(a, "--vram-reserve-mib");
  if (skip !== undefined) auto.skip = skip;
  if (bias !== undefined) auto.bias = bias;
  if (reserve !== undefined) auto.reserve = reserve;
  const batchSupported = strataTuneFor(main, { skip: null, bias: null, reserve: null, ram: null, batch: 2, batchMtp: null }, formats, shared, plan).flags.includes("--batch");
  const batchMtpSupported = strataTuneFor(main, { skip: null, bias: null, reserve: null, ram: null, batch: 2, batchMtp: true }, formats, shared, plan).flags.includes("--batch-mtp");
  return {
    auto,
    bias: strataTuneFor(main, { skip: null, bias: 1, reserve: null, ram: null }, formats, shared, plan).flags.includes("--cache-bias"),
    ram: strataTuneFor(main, { skip: null, bias: null, reserve: null, ram: 4 }, formats, shared, plan).flags.includes("--resident-budget-gib"),
    batch: batchSupported ? (plan?.batch ?? 8) : 0,
    batchMtp: batchMtpSupported,
  };
}

/** The most of an expert-profile file PROMPIT reads to judge it (the Steam Deck's Qwen3.6 profile: 121 KB). */
export const STRATA_PROFILE_MAX_BYTES = 8 * 1024 * 1024;

/** v12.115: whether an expert-profile file (strata-poly's "layer expert count" lines) is plainly another model's: a layer
 *  or an expert this model does not have (a bigger model's), or every line within the first half of its experts (a
 *  smaller one's). strata-poly reads such a file without a word, keeps what fits, and writes this model's counts over it
 *  when it stops: on the Steam Deck, 16 November 2026, a copy of Qwen3.6's profile (10,477 lines, layers 0-40, 256
 *  experts) became Gemma 4 26B-A4B's 3,840 lines after one answer. Positive evidence only: no line read, or a header
 *  that does not give the layers or the experts, is no verdict. Not told apart: two models with as many experts and no
 *  more layers than this one. Returns why, or null. Pure. */
export function strataProfileMisfit(text: string, main: GgufInfo | null): string | null {
  const layers = main?.blockCount ?? null, experts = main?.expertCount ?? null;
  if (!layers || !experts) return null;
  let maxL = -1, maxE = -1;
  for (const m of String(text).matchAll(/^[ \t]*(\d{1,6})[ \t]+(\d{1,6})[ \t]+\d{1,19}[ \t]*\r?$/gm)) {
    maxL = Math.max(maxL, Number(m[1]));
    maxE = Math.max(maxE, Number(m[2]));
  }
  if (maxL < 0) return null;
  if (maxL >= layers || maxE >= experts) return `its counts go up to layer ${maxL + 1} and expert ${maxE + 1}, and this model has ${layers} layers of ${experts} experts`;
  if ((maxE + 1) * 2 <= experts) return `its counts cover ${maxE + 1} experts, and this model has ${experts}`;
  return null;
}

/** The engine options with each expert profile that belongs to another model taken out, for this start only, and why.
 *  A file that is missing, unreadable, larger than STRATA_PROFILE_MAX_BYTES or not judged stays: the engine makes or
 *  reads it as before. For a model strata-poly runs itself (the front end passes no profile to strata). */
export function strataProfileGuard(args: string[], main: GgufInfo | null): { args: string[]; notes: string[] } {
  const out: string[] = [], notes: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const eq = args[k].startsWith("--expert-profile=");
    const file = eq ? args[k].slice("--expert-profile=".length) : args[k] === "--expert-profile" && k + 1 < args.length ? args[k + 1] : null;
    const st = file ? statSafe(file) : null;
    let why: string | null = null;
    if (file && st?.isFile && st.size <= STRATA_PROFILE_MAX_BYTES) {
      try { why = strataProfileMisfit(Deno.readTextFileSync(file), main); } catch { why = null; }
    }
    if (!why || !file) { out.push(args[k]); continue; }
    notes.push(`The expert profile in the engine options (${file.replace(/^.*[\\/]/, "")}) is another model's: ${why}. It is not passed this time, so this model neither reads it nor writes its own counts over it.`);
    if (!eq) k++;
  }
  return { args: out, notes };
}

/** What a Strata start passes for KV QUANT and DECODING, and what it then runs, from one place: the launch line takes
 *  `flags`, and the load record, RECENT LOADS and the ENGINE line take `kv` and `decoding`, so none can disagree with
 *  the line. `kv` is null where PROMPIT passes nothing and does not know the engine's format (an engine not strata-poly).
 *  `refuse`: START stops with it. `notes`: said at the start. */
export interface StrataPlan { flags: string[]; kv: KvChoice | null; decoding: string; notes: string[]; refuse: string | null }

/** The decoding recorded for an engine PROMPIT passes no DECODING to. */
export const STRATA_OWN_DECODING = "engine's own";

/** KV QUANT and DECODING for a Strata start (see above). Reads only the two GGUF headers it is pointed at, and what the
 *  build's --help listed (`formats`, asked before; an unknown answer keeps q8_0 for a q4 choice). The plan's `kv` is what
 *  runs, never the choice: KV QUANT's cache by strataKvFor, said where it is not the choice. */
export function strataPlan(o: Pick<LlamaOpts, "model" | "decoding" | "draft">, engine: string, dir: string, kv: KvChoice,
  read: (path: string) => GgufInfo | null = (p) => (isFile(p) ? ggufInfoCached(p) : null), formats: StrataKvFormats = STRATA_NO_FORMATS,
  plan: StrataModelPlan | null = null): StrataPlan {
  const dec = String(o.decoding || "plain");
  const kvOn = kv !== "f16";
  if (!strataReadsGguf(engine)) {
    const notes = kvOn || dec !== "plain"
      ? ["PROMPIT passes KV QUANT and DECODING to strata-poly only; this Strata engine runs with its own settings (its options under Engine paths)."] : [];
    return { flags: [], kv: null, decoding: STRATA_OWN_DECODING, notes, refuse: null };
  }
  const main = o.model ? read(joinPath(dir, o.model)) : null;
  const flags: string[] = [], notes: string[] = [];
  const cache = strataKvFor(kv, main, formats, plan);
  flags.push(...cache.flags);
  const ran = cache.kv;
  if (cache.note) notes.push(cache.note);
  // Next version: Pro-Strata's own refusal of this model, in its words, before anything loads.
  if (plan?.refuse) return { flags: [], kv: ran, decoding: dec, notes, refuse: `Pro-Strata would refuse this load: ${plan.refuse}` };
  if (dec === "draft") {
    // Next version: a separate draft file only where Pro-Strata's plan says this model takes one (Inkling 2's DFlash or
    // DSpark drafter, `plan: draft dflash`), and only a file whose own header says it is one (general.architecture
    // "dflash"), as wide as the model. Every other case is refused, as before.
    if (!plan?.draft?.includes("dflash")) {
      return { flags: [], kv: ran, decoding: "draft", notes, refuse: "DECODING is Draft model, which Pro-Strata does not have: it guesses with the model's own MTP block (MTP; for Gemma 4, with its MTP head file), or from repeats (ngram-mod). Pick one of those, or Plain, then START." };
    }
    const path = o.draft ? joinPath(dir, o.draft) : "", drafter = path ? read(path) : null;
    if (!drafter || drafter.arch !== "dflash") {
      return { flags: [], kv: ran, decoding: "draft", notes, refuse: `DECODING is Draft model: on Pro-Strata this ${plan.arch} model drafts only with a DFlash or DSpark drafter made for it, and ${o.draft ? `${o.draft} is not one by its own header` : "no draft file is picked"}. Pick its drafter, or MTP, ngram-mod or Plain, then START.` };
    }
    // The width only. Not dflashMismatch's layer test: Inkling 2 runs its file's blocks in a loop, so its drafter reads
    // layers past the header's block_count (dspark-Inkling-2-Mini reads layer 48 of a 24-block file, and runs). strata-poly
    // checks the layers itself, against the layers as they run, and refuses a misfit at load.
    if (main?.embeddingLength && drafter.embeddingLength && main.embeddingLength !== drafter.embeddingLength) {
      return { flags: [], kv: ran, decoding: "draft", notes, refuse: `DECODING is Draft model, but ${o.draft} drafts for a model ${drafter.embeddingLength} wide and this one is ${main.embeddingLength} wide: pick the drafter made for this model, then START.` };
    }
    flags.push("--draft-model", path);
    return { flags, kv: ran, decoding: "draft", notes, refuse: null };
  }
  if (dec === "ngram") { flags.push("--no-draft"); return { flags, kv: ran, decoding: "ngram", notes, refuse: null }; }
  if (dec === "mtp") {
    if (main && hasOwnMtp(main)) return { flags, kv: ran, decoding: "mtp", notes, refuse: null };
    if (o.draft) {
      const path = joinPath(dir, o.draft), head = read(path);
      if (!head || !isMtpHead(head)) {
        notes.push(`MTP is set, but ${o.draft} is not an MTP head file by its own header: this load guesses from repeats only (ngram-mod).`);
      } else if (main && mtpHeadFits(head, main) === false) {
        // v12.115: a head cut out of another model reads that model's last hidden state; for this one it would draft noise.
        notes.push(`MTP is set, but ${mtpHeadMisfit(o.draft, head, main)}: this load guesses from repeats only (ngram-mod).`);
      } else { flags.push("--draft-model", path); return { flags, kv: ran, decoding: "mtp", notes, refuse: null }; }
    } else {
      notes.push(main
        ? "MTP is set, but this model has no MTP layer of its own and no MTP head file is chosen: this load guesses from repeats only (ngram-mod)."
        : "MTP is set, but this model's header could not be read and no MTP head file is chosen: this load guesses from repeats only (ngram-mod).");
    }
    // Said as it runs: no block, so the repeats alone, and --no-draft so a block the header did not show is not run either.
    flags.push("--no-draft");
    return { flags, kv: ran, decoding: "ngram", notes, refuse: null };
  }
  // Plain, and anything this version does not know: no guessing at all.
  flags.push("--no-draft", "--lookup", "0");
  return { flags, kv: ran, decoding: "plain", notes, refuse: null };
}

/** The operator's options against the plan (v12.103): with DECODING Plain, PROMPIT passes `--lookup 0`, and a --lookup of
 *  theirs would put guessing back. Null when they agree. Pure. */
export function strataPlanClash(plan: StrataPlan, options: readonly string[]): string | null {
  if (plan.decoding !== "plain" || !plan.flags.includes("--lookup")) return null;
  return options.some((a) => a === "--lookup" || a.startsWith("--lookup="))
    ? "DECODING is Plain, which turns Strata's guessing off (--lookup 0); take --lookup out of the engine options, or pick ngram-mod or MTP." : null;
}

/** A Strata launch's facts (v12.103): its line carries no llama.cpp flag to read the cache or the decoding off, so the
 *  plan the line was built from says them. An engine PROMPIT passes neither to records neither (kvUnknown). Pure. */
export function strataLaunchFacts(f: LaunchFacts, plan: StrataPlan): LaunchFacts {
  // v12.114: any cache but f16 is KV QUANT at work (q4_0 and the mix too), for the fault watch and the run records.
  return { ...f, kvQuant: plan.kv !== null && plan.kv !== "f16", kv: plan.kv ?? "f16", decoding: plan.decoding, ...(plan.kv === null ? { kvUnknown: true as const } : {}) };
}

/** The cache a start with these settings passes, on either engine (next version: one of KV QUANT's choices; f16 for
 *  none): the freeze question's key reads it, so a yes given for one cache is not a yes for another, and a switch that
 *  changes nothing changes no key. v12.114: on Strata, with what the build's --help is known to list (an async caller
 *  asks first: strataKvFormatsFor). */
export function kvPassedFor(o: LlamaOpts): KvChoice {
  // vLLM: KV QUANT is not passed to it (its cache type is the operator's --kv-cache-dtype, if any).
  if (engineKindOf(o) === "vllm") return "f16";
  return engineKindOf(o) === "strata"
    ? strataPlan(o, state().strata_engine ?? "", modelsDir(), strataKvOf(o), undefined, strataKvFormatsKnown(), strataModelPlanKnown(o)).kv ?? "f16"
    : kvCacheFor(o);
}

/** v12.114: per model, what each KV QUANT choice runs on Pro-Strata and the sentence said when that is not the choice, for
 *  the page's line under KV QUANT and its RESTART line (one function decides both, strataKvFor). Null for a model whose
 *  header could not be read. Pure. */
export function strataKvTable(info: GgufInfo | null, formats: StrataKvFormats, plan: StrataModelPlan | null = null): Record<KvChoice, { kv: KvChoice; note: string }> | null {
  if (!info && !plan) return null;
  const out = {} as Record<KvChoice, { kv: KvChoice; note: string }>;
  for (const c of Object.keys(KV_CHOICES) as KvChoice[]) { const r = strataKvFor(c, info, formats, plan); out[c] = { kv: r.kv, note: r.note ?? "" }; }
  return out;
}

/**
 * The engine options as typed (ENGINE OPTIONS, Engine paths), split on spaces: a path with a space in it cannot be
 * written. Refused: a flag PROMPIT sets (strataOwnOptions), a control character, a path that is not written in full,
 * and any path inside a project folder, where a model can write (strata-poly's --expert-profile is a file the engine
 * WRITES after each answer). Pure but for `inProject`.
 */
export function strataOptionsCheck(text: string, engine: string, inProject: (p: string) => boolean = insideAProject): { args: string[]; error: string | null } {
  const t = String(text ?? "");
  if (t.length > STRATA_OPTIONS_MAX) return { args: [], error: `The engine options are longer than ${STRATA_OPTIONS_MAX} characters.` };
  const args = t.split(/\s+/).filter(Boolean);
  if (args.length > STRATA_OPTIONS_WORDS) return { args: [], error: `The engine options have more than ${STRATA_OPTIONS_WORDS} words.` };
  const own = strataOwnOptions(engine);
  for (const a of args) {
    if (/[\u0000-\u001f\u007f]/.test(a)) return { args: [], error: "The engine options hold a control character." };
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (own.includes(flag)) return { args: [], error: strataOwnRefusal(flag) };
    const value = eq > 0 ? a.slice(eq + 1) : a;
    if (/[\\/]/.test(value)) {
      if (!/^(\/|[A-Za-z]:[\\/])/.test(value)) return { args: [], error: `${value} is not a full path; write it from the top (/...).` };
      if (inProject(value)) return { args: [], error: `${value} is inside a project folder, where a model can write; PROMPIT will not hand it to the engine.` };
    }
  }
  return { args, error: null };
}

/** The two binaries as set, each checked: set, a runnable file, outside every project folder. Pure but for the file
 *  checks. */
export function strataBinaries(st: Pick<State, "strata_frontend" | "strata_engine"> = state(), inProject: (p: string) => boolean = insideAProject, isRunnable: (p: string) => boolean = runnable): { frontend: string; engine: string; error: string | null } {
  const frontend = st.strata_frontend ?? "", engine = st.strata_engine ?? "";
  for (const [label, p] of [["front end (unbiased-strata)", frontend], ["engine (strata-poly or another)", engine]] as const) {
    if (!p) return { frontend, engine, error: `Pro-Strata's ${label} is not set. Set its full path under Engine paths.` };
    if (!isRunnable(p)) return { frontend, engine, error: `Pro-Strata's ${label} is not a program PROMPIT can run: ${p}` };
    if (inProject(p)) return { frontend, engine, error: `Pro-Strata's ${label} is inside a project folder, where a model can write; PROMPIT will not run it: ${p}` };
  }
  return { frontend, engine, error: null };
}

/**
 * The front end's launch line. Before `--`: the engine, the GGUF its vocabulary and chat template are read from, the
 * loopback address, the model's name, the encoder's threads and the vision file, then the same safety flags every
 * llama-server gets (its parser is llama.cpp's, and each of them is in its pin). No --api-key: the key rides in
 * LLAMA_API_KEY (strataSpawnEnv). After `--`, for the engine: the context, and for strata-poly the model and threads,
 * then the operator's options. PURE.
 */
export function strataArgs(o: LlamaOpts, engine: string, options: readonly string[], dir: string = modelsDir(), port: number = llamaPort()): string[] {
  const model = joinPath(dir, o.model);
  const a = ["--engine", engine, "--model", model, "--host", HOST, "--port", String(port),
    "--alias", o.model.replace(/\.gguf$/i, ""), "--threads", String(o.threads)];
  if (o.mmproj) a.push("--mmproj", joinPath(dir, o.mmproj));
  a.push(...engineSafetyArgs(() => true));
  a.push("--", "--max-context", String(o.ctx));
  if (strataReadsGguf(engine)) a.push("--model", model, "--threads", String(o.threads));
  a.push(...options);
  return a;
}

/**
 * What SAVE under Engine paths refuses of Strata's three settings, checked as a start would check them, or null. Each is
 * null when not sent, "" when cleared (always allowed). Nothing non-empty is stored off Linux. Pure but for the checks
 * passed in.
 */
export function strataSettingsRefusal(
  v: { frontend: string | null; engine: string | null; options: string | null }, storedEngine: string,
  deps: { os?: string; inProject?: (p: string) => boolean; isRunnable?: (p: string) => boolean } = {},
): string | null {
  const inProject = deps.inProject ?? insideAProject, isRunnable = deps.isRunnable ?? runnable;
  const no = strataUnsupported(deps.os ?? Deno.build.os);
  if ((v.frontend || v.engine || v.options) && no) return no;
  for (const [label, p] of [["front end", v.frontend], ["engine", v.engine]] as const) {
    if (!p) continue;
    if (!isRunnable(p)) return `Pro-Strata's ${label}: no program PROMPIT can run at ${p}`;
    if (inProject(p)) return `Pro-Strata's ${label} is inside a project folder, where a model can write; PROMPIT will not run it: ${p}`;
  }
  return v.options ? strataOptionsCheck(v.options, v.engine ?? storedEngine, inProject).error : null;
}

/** Strata's environment: llama-server's (the blanks and the config lookup aimed at PROMPIT's empty folder), with the key
 *  always in LLAMA_API_KEY, which the front end's parser reads.
 *
 *  v12.99: and AMD's HIP runtime told to fence every kernel at system scope (AMD_OPT_FLUSH=0). Measured on the Steam Deck
 *  (gfx1033, AMD ROCm 10.2.0a20260930, 6 November 2026): a kernel's output was LOST when the GPU sat idle 2 ms or more
 *  before anything fenced it (10 of 10 at every wait from 2 to 300 ms; kept with this setting), and strata-poly idles the
 *  GPU while the CPU's experts run, so every answer was noise; with it every answer was right, at llama.cpp's speed. Only
 *  AMD's runtime reads it, so it does nothing on NVIDIA. Always this value, never an inherited one: a wrong answer is
 *  worse than a slower one. */
export function strataSpawnEnv(): Record<string, string> {
  return { ...ENGINE_ENV_BLANKS, LLAMA_API_KEY: LLAMA_KEY, ...engineConfigEnv(), AMD_OPT_FLUSH: "0" };
}

/** Said before a Strata load on shared graphics memory (Steam Deck) that keeps no reserve of at least Auto's
 *  (strataSharedAsk). Next version: with `cache`, the sentence naming the cache that will run (strataCacheSaid); and the
 *  figures: the free shared memory (left out when it could not be read) and the reserve the launch passes, or the
 *  engine's own when it passes none. */
export function strataFreezeAskText(model: string, cache = "", freeMib: number | null = null, reserveMib: number | null = null): string {
  const gb = (mib: number) => `${(mib / 1024).toFixed(2)} GB`;
  return (freeMib !== null ? `${gb(freeMib)} is free in this machine's shared graphics memory, and` : "In this machine's shared graphics memory,")
    + ` Pro-Strata's load of ${model} keeps ${reserveMib !== null ? `a reserve of ${gb(reserveMib)}` : "the engine's own reserve"} free beside it,`
    + ` less than the ${gb(STRATA_SHARED_RESERVE_MIB)} that lets PROMPIT load it without asking.`
    + (cache ? " " + cache : "")
    + " On a Steam Deck, loads that came close to full froze the whole desktop, once until a forced restart."
    + " Close other programs before you load it.";
}

/** Next version: the VRAM reserve a Pro-Strata launch passes (`--vram-reserve-mib N` in its tuning flags) and whether it is
 *  Auto's, or null when it passes none (a build that does not list the flag, a model the front end hands to strata on
 *  Auto, an engine other than strata-poly: `plan` null). The one owner START and RESTART read. Pure. */
export function strataReserveOf(plan: Pick<StrataTunePlan, "flags"> | null, tune: Pick<StrataTune, "reserve">): { mib: number; auto: boolean } | null {
  if (!plan) return null;
  const at = plan.flags.lastIndexOf("--vram-reserve-mib");
  const mib = at >= 0 ? Number(plan.flags[at + 1]) : NaN;
  return Number.isFinite(mib) && mib >= 0 ? { mib, auto: tune.reserve === null } : null;
}

/** Next version: the Pro-Strata tuning a start of these settings passes, for strata-poly only (PROMPIT passes another
 *  engine nothing): one owner for START and RESTART. Pure but for the header cache and the last card reading. */
export function strataTunePlanOf(o: LlamaOpts, engine: string, formats: StrataKvFormats, plan: StrataModelPlan | null): StrataTunePlan | null {
  if (!strataReadsGguf(engine)) return null;
  const main = o.model ? ggufInfoCached(joinPath(modelsDir(), o.model)) : null;
  return strataTuneFor(main, strataTuneOfOpts(o), formats, vramKind === "amd-shared", plan);
}

/** Next version: on shared graphics memory, a Pro-Strata load is asked about only when it keeps no reserve of at least
 *  Auto's (STRATA_SHARED_RESERVE_MIB); otherwise `line` says what it keeps, for the engine log and the chat, and nothing
 *  is asked. The free figure is said where it was read; the rule does not depend on it. Pure. */
export function strataSharedAsk(model: string, reserve: { mib: number; auto: boolean } | null, freeMib: number | null, kv: KvChoice | null): { ask: string | null; line: string | null } {
  const cache = strataCacheSaid(kv);
  if (!reserve || reserve.mib < STRATA_SHARED_RESERVE_MIB) return { ask: strataFreezeAskText(model, cache, freeMib, reserve?.mib ?? null), line: null };
  const gb = (mib: number) => `${(mib / 1024).toFixed(2)} GB`;
  return {
    ask: null,
    line: `Pro-Strata on shared graphics memory: ${freeMib !== null ? `${gb(freeMib)} free, ` : ""}a reserve of ${gb(reserve.mib)} kept free (VRAM RESERVE, ${reserve.auto ? "Auto" : "set"}), so it loads without asking.`
      + (cache ? " " + cache : ""),
  };
}

/** Next version: the cache a Strata load will run, said in the Deck's question by its size against f16 (as KV QUANT's menu
 *  states it). Not in MiB: PROMPIT's header reader does not know which layers of a hybrid model (Qwen3.5/3.6 MoE,
 *  Flash-Next, Gemma 4) keep a cache, so a figure would overstate them. Empty for a cache PROMPIT did not pass. Pure. */
export function strataCacheSaid(kv: KvChoice | null): string {
  if (kv === "f16") return "This load keeps an f16 cache, about twice the memory of an 8-bit one.";
  if (kv === "q8_0") return "This load keeps an 8-bit cache, about half of f16's memory.";
  if (kv === "q4_0") return "This load keeps a q4_0 cache, about 28% of f16's memory.";
  if (kv === "q8_0/q4_0") return "This load keeps a K q8_0, V q4_0 cache, about 41% of f16's memory.";
  return "";
}

/** How long a Strata STOP waits before the kill that cannot be ignored. The front end, on SIGTERM, asks its engine to
 *  quit and waits up to 10 s before it kills it (frontend/engine.hpp); PROMPIT's 10 s for llama-server would cut that
 *  off and leave the engine running with the model in memory. */
export const STRATA_STOP_GRACE_MS = 20_000;

/** The process numbers a line of /proc/<pid>/task/<pid>/children holds. Pure. */
export function parseChildPids(text: string): number[] {
  return String(text).split(/\s+/).filter((w) => /^\d{1,10}$/.test(w)).map(Number).filter((n) => n > 1);
}

/** A file under /proc, read by cat as /proc always is here (Deno refuses /proc itself without --allow-all). Null when it
 *  cannot be read: gone, no cat, or not Linux. The sync form is for PROMPIT's shutdown, which exits in the same tick. */
function procCat(path: string, signal?: AbortSignal): Deno.Command | null {
  if (Deno.build.os !== "linux") return null;
  const cat = ["/usr/bin/cat", "/bin/cat"].find((p) => isFile(p));
  return cat ? new Deno.Command(cat, { args: [path], stdin: "null", stdout: "piped", stderr: "null", env: ENGINE_ENV_BLANKS, ...(signal ? { signal } : {}) }) : null;
}
async function readProc(path: string): Promise<string | null> {
  try {
    const out = await procCat(path, AbortSignal.timeout(5_000))?.output();
    return out && out.code === 0 ? new TextDecoder().decode(out.stdout) : null;
  } catch { return null; }
}
function readProcSync(path: string): string | null {
  try {
    const out = procCat(path)?.outputSync();
    return out && out.code === 0 ? new TextDecoder().decode(out.stdout) : null;
  } catch { return null; }
}

/** The front end's children now (its engine). Empty when the kernel keeps no such list, or on anything but Linux. */
export async function strataChildPids(pid: number): Promise<number[]> {
  return pid > 1 ? parseChildPids(await readProc(`/proc/${pid}/task/${pid}/children`) ?? "") : [];
}
export function strataChildPidsSync(pid: number): number[] {
  return pid > 1 ? parseChildPids(readProcSync(`/proc/${pid}/task/${pid}/children`) ?? "") : [];
}

/** Is this process name the engine binary set (and nothing else: no defaults)? The one rule both sweeps use. Pure. */
export function isStrataEngineName(name: string | null, engine: string): boolean {
  return !!name && !!engine && engineImageMatches(name, engine, []);
}

/**
 * After the front end is gone: its engine, if it outlived it (a front end killed outright cannot stop its child, which
 * then holds the model in memory until it next reads its pipe). Each number is asked what it is first, and only a live
 * process named as the engine binary set is ended; anything else is left alone. Returns what was ended.
 */
export async function endStrataLeftovers(
  pids: readonly number[], engine: string,
  deps: { comm?: (pid: number) => Promise<string | null>; kill?: (pid: number, signal: "SIGKILL") => void } = {},
): Promise<number[]> {
  const comm = deps.comm ?? ((pid: number) => readProc(`/proc/${pid}/comm`));
  const ended: number[] = [];
  for (const pid of pids) {
    const name = await comm(pid).catch(() => null);
    if (!isStrataEngineName(name, engine)) continue;
    try { (deps.kill ?? Deno.kill)(pid, "SIGKILL"); ended.push(pid); } catch { /* gone in between */ }
  }
  return ended;
}

/** The same, at shutdown: synchronous, as PROMPIT exits right after. */
export function endStrataLeftoversSync(
  pids: readonly number[], engine: string,
  deps: { comm?: (pid: number) => string | null; kill?: (pid: number, signal: "SIGKILL") => void } = {},
): number[] {
  const comm = deps.comm ?? ((pid: number) => readProcSync(`/proc/${pid}/comm`));
  const ended: number[] = [];
  for (const pid of pids) {
    if (!isStrataEngineName(comm(pid), engine)) continue;
    try { (deps.kill ?? Deno.kill)(pid, "SIGKILL"); ended.push(pid); } catch { /* gone in between */ }
  }
  return ended;
}

/** The engine binary the running (or last) Strata launch named, so a sweep looks for what was started, not for a path
 *  changed since. Null for llama.cpp. Set at the spawn. */
let strataLaunchedEngine: string | null = null;
export function setStrataLaunchedEngineForTest(engine: string | null): void { strataLaunchedEngine = engine; }
/** Which engine binary a Strata sweep looks for now. */
export function strataSweepEngine(): string {
  return strataLaunchedEngine ?? state().strata_engine ?? "";
}

/**
 * Closing PROMPIT (SIGINT, SIGTERM, unload): the engine is ended in the same tick. For Strata, its engine is read first
 * and ended after its front end: the front end only handles SIGTERM once its model has loaded, so one closed during a
 * load dies at once and cannot stop its child. Used by the server's shutdown in place of a bare kill.
 */
export function killEngineNow(): void {
  const child = llama.child;
  if (!child) return;
  // vLLM: its whole group, at once and for good, as PROMPIT is gone in the same tick and cannot follow a softer signal.
  if (engineKindOf(llama.opts) === "vllm") killEngineGroup(child.pid, "SIGKILL");
  const kids = engineKindOf(llama.opts) === "strata" ? strataChildPidsSync(child.pid) : [];
  try { child.kill(); } catch { /* gone */ }
  if (kids.length) endStrataLeftoversSync(kids, strataSweepEngine());
}

/* ------------------------------------ vLLM ------------------------------------
 *
 * Next version: the third text engine (the operator, 13 November 2026: "Linux only is fine, similar to how Pro-Strata
 * works"), chosen per folder under PROVIDER, started and stopped by PROMPIT on the same engine port, one engine at a time.
 * Its program and its models folder are the operator's, never searched for. Under it the MODEL list holds model FOLDERS
 * vLLM can load (config.json, safetensors weights, no pickle weights), never a GGUF (the operator: "only model weight
 * formats compatible to it should show and no GGUFs, so there's less confusion").
 *
 * Read from vLLM 0.33.0's own source (tag v0.33.0, 4ba787e), never from a running copy or from memory:
 *   - the key: VLLM_API_KEY is read when --api-key is not given (vllm/entrypoints/serve/middleware/register.py:33), and
 *     it guards ONLY /v1, /v2, /inference and /cohere (authenticate.py:11). /health, /metrics, /pause, /abort_requests and
 *     the rest answer without it. So vLLM starts only where the sandbox's second wall is bubblewrap, whose --unshare-net
 *     keeps a model's scripts off every port (vllmWallRefusal); other programs on this machine can still reach them.
 *   - the options: its parser takes `_` for `-`, abbreviations, --config files and dotted JSON keys
 *     (vllm/utils/argparse_utils.py:156), so the operator's options are an ALLOWLIST (VLLM_OPTIONS_ALLOWED).
 *   - ready: /health answers 200, and /v1/models (with the key) lists the served name with its max_model_len
 *     (vllm/entrypoints/openai/models/serving.py:66). vLLM has no /props: nothing here asks it.
 *   - its processes retitle themselves "VLLM::EngineCore" and the like (vllm/utils/system_utils.py:203), so they are not
 *     found by name: the program is started as the leader of a process group of its own (Deno's `detached`, a new
 *     session), and every stop signals that whole group (killEngineGroup).
 */

/** vLLM 0.33.0's tool-call parser names, exactly as it registers them (vllm/tool_parsers/__init__.py:24,
 *  _TOOL_PARSERS_TO_REGISTER). Never guessed from a model's name: the operator picks one per model. */
export const VLLM_TOOL_PARSERS: readonly string[] = [
  "dots", "deepseek_v3", "deepseek_v31", "deepseek_v32", "deepseek_v4", "deepseek_v41", "cohere_command3", "cohere_command4",
  "ernie45", "glm45", "glm47", "ling3", "granite", "granite4", "hermes", "hf", "beam", "poolside_v1", "hunyuan_a13b", "hy_v3",
  "hy_v4", "internlm", "jamba", "lfm2", "kimi_k2", "kimi_k3", "k2_horizon", "llama3_json", "llama4_json", "llama4_pythonic",
  "longcat", "mimo", "minimax_m2", "minimax_m3", "minicpm5", "mistral", "olmo3", "plamo3", "muse", "muse_glimmer",
  "musespark1x", "openai", "phi4_mini_json", "pythonic", "qwen3_coder", "qwen3_json", "qwen3_xml", "seed_oss", "step3",
  "step3p5", "step5", "inkling", "xlam", "gigachat3", "functiongemma", "gemma4", "apertus",
];
/** vLLM 0.33.0's reasoning parser names (vllm/reasoning/__init__.py, _REASONING_PARSERS_TO_REGISTER). */
export const VLLM_REASONING_PARSERS: readonly string[] = [
  "deepseek_r1", "deepseek_v3", "deepseek_v4", "deepseek_v41", "poolside_v1", "cohere_command3", "cohere_command4", "ernie45",
  "gemma4", "glm45", "glm47", "ling3", "openai_gptoss", "granite", "granite_thinking_parser", "hf", "beam", "holo2",
  "hunyuan_a13b", "hy_v3", "hy_v4", "kimi_k2", "kimi_k3", "k2_horizon", "mimo", "minicpmv", "minimax_m2",
  "minimax_m2_append_think", "minimax_m3", "mistral", "nemotron_v3", "olmo3", "plamo3", "muse", "muse_glimmer", "musespark1x",
  "qwen3", "seed_oss", "step3", "step3p5", "step5", "inkling",
];
/** No parser: nothing is passed for it. The default for every model. */
export const VLLM_NO_PARSER = "none";

/** A pair of parser names as read from anywhere (the page, the state file): each one of vLLM's own names, else "none". */
export function vllmParsersOf(raw: unknown): { tool: string; reasoning: string } {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const pick = (v: unknown, list: readonly string[]) => typeof v === "string" && list.includes(v) ? v : VLLM_NO_PARSER;
  return { tool: pick(r.tool, VLLM_TOOL_PARSERS), reasoning: pick(r.reasoning, VLLM_REASONING_PARSERS) };
}

/** Why vLLM cannot run on this system, or null on Linux. Pure. */
export function vllmUnsupported(os: string = Deno.build.os): string | null {
  if (os === "linux") return null;
  return os === "windows"
    ? "vLLM is not supported on Windows in PROMPIT. It runs on Linux."
    : `vLLM runs on Linux only in PROMPIT, not on ${os}.`;
}

/** Why vLLM may not start under this sandbox wall, or null when it is bubblewrap (see the block's head). Pure. */
export function vllmWallRefusal(wall: string | null | undefined): string | null {
  if (wall === "bwrap") return null;
  return "vLLM needs bubblewrap: its key does not guard every address it answers, and bubblewrap keeps a model's scripts "
    + "off the network. Install bubblewrap (the bwrap package of your distribution), restart PROMPIT, then press START.";
}

/** The operator's options PROMPIT passes, and nothing else: each by its full name. "flag" takes no value (vLLM's
 *  BooleanOptionalAction, vllm/engine/arg_utils.py:386); "value" takes one plain number or word. One list, so a change is
 *  one line (Planning, 13 November 2026). */
export const VLLM_OPTIONS_ALLOWED: Readonly<Record<string, "flag" | "value">> = {
  "--gpu-memory-utilization": "value", "--max-num-seqs": "value", "--max-num-batched-tokens": "value",
  "--tensor-parallel-size": "value", "--dtype": "value", "--kv-cache-dtype": "value", "--quantization": "value",
  "--enforce-eager": "flag", "--enable-prefix-caching": "flag", "--no-enable-prefix-caching": "flag", "--block-size": "value",
  "--cpu-offload-gb": "value", "--kv-cache-memory-bytes": "value", "--enable-chunked-prefill": "flag",
  "--no-enable-chunked-prefill": "flag", "--seed": "value",
};
/** The longest options text and most words, Strata's limits. */
export const VLLM_OPTIONS_MAX = 2000;
export const VLLM_OPTIONS_WORDS = 64;
/** A value: a plain number, or a word of letters, digits, `.`, `_` and `-` that does not start with `-`. No `/`, no JSON. */
const VLLM_OPTION_VALUE = /^(?:-?\d+(?:\.\d+)?|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

/**
 * The options as typed (vLLM options, Engine paths), checked against VLLM_OPTIONS_ALLOWED and given back in their full
 * written form, which is what is passed: `--flag value` or `--flag=value`, `_` read as `-` in the name. Refused: any
 * other name (an abbreviation, --config, a dotted key, a short flag), a word with no option before it (vLLM would read
 * it as the model), a value where none is taken or none where one is, and a value that is not a plain number or word.
 * Pure.
 */
export function vllmOptionsCheck(text: string): { args: string[]; error: string | null } {
  const t = String(text ?? "");
  if (t.length > VLLM_OPTIONS_MAX) return { args: [], error: `The vLLM options are longer than ${VLLM_OPTIONS_MAX} characters.` };
  // Tabs and line breaks separate words like spaces; any other control character is refused, in a name or a value alike.
  if (/[\u0000-\u0008\u000e-\u001f\u007f]/.test(t)) return { args: [], error: "The vLLM options hold a control character." };
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length > VLLM_OPTIONS_WORDS) return { args: [], error: `The vLLM options have more than ${VLLM_OPTIONS_WORDS} words.` };
  const args: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w.startsWith("--")) {
      return { args: [], error: `"${w.slice(0, 60)}" in the vLLM options has no option before it. PROMPIT passes only these options: ${Object.keys(VLLM_OPTIONS_ALLOWED).join(" ")}` };
    }
    const eq = w.indexOf("=");
    const name = "--" + (eq > 0 ? w.slice(2, eq) : w.slice(2)).replace(/_/g, "-");
    const kind = Object.hasOwn(VLLM_OPTIONS_ALLOWED, name) ? VLLM_OPTIONS_ALLOWED[name] : undefined;
    if (!kind) {
      return { args: [], error: `${w.slice(0, 60)} is not an option PROMPIT passes to vLLM. It passes only these, written in full: ${Object.keys(VLLM_OPTIONS_ALLOWED).join(" ")}` };
    }
    if (kind === "flag") {
      if (eq > 0) return { args: [], error: `${name} takes no value in the vLLM options.` };
      args.push(name);
      continue;
    }
    let value: string;
    if (eq > 0) value = w.slice(eq + 1);
    else {
      const next = words[i + 1];
      if (next === undefined || next.startsWith("--")) return { args: [], error: `${name} needs a value in the vLLM options.` };
      value = next; i++;
    }
    if (!VLLM_OPTION_VALUE.test(value)) {
      return { args: [], error: `The value of ${name} in the vLLM options is not a plain number or word: ${value.slice(0, 60)}` };
    }
    args.push(name, value);
  }
  return { args, error: null };
}

/** Pickle weight files: loading one runs code it carries. A model folder holding one is refused, by name. */
export const VLLM_PICKLE_EXTS: readonly string[] = [".bin", ".pt", ".pth", ".pkl", ".ckpt"];
/** How deep a model folder is looked through for pickle files, and how many entries at most. */
export const VLLM_SCAN_DEPTH = 3;
export const VLLM_SCAN_MAX = 5_000;

/** What a model folder holds, as far as vLLM is concerned: a config.json and .safetensors weights at its top (where vLLM
 *  reads them), the first pickle weight file anywhere down to VLLM_SCAN_DEPTH (its path inside the folder), and whether
 *  the look was cut short by VLLM_SCAN_MAX. Folders that are links are not entered; files that are links are named as
 *  they are. */
export interface VllmFolderScan { config: boolean; safetensors: number; pickle: string | null; cut: boolean }
export function scanVllmFolder(dir: string): VllmFolderScan {
  const out: VllmFolderScan = { config: false, safetensors: 0, pickle: null, cut: false };
  let seen = 0;
  const walk = (abs: string, rel: string, depth: number) => {
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(abs)]; } catch { return; }
    for (const e of entries) {
      if (out.pickle || out.cut) return;
      if (++seen > VLLM_SCAN_MAX) { out.cut = true; return; }
      const lower = e.name.toLowerCase();
      const relName = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory) {
        if (depth < VLLM_SCAN_DEPTH) walk(joinPath(abs, e.name), relName, depth + 1);
        continue;
      }
      if (VLLM_PICKLE_EXTS.some((x) => lower.endsWith(x))) { out.pickle = relName; return; }
      if (depth === 0 && (e.isFile || e.isSymlink) && isFile(joinPath(abs, e.name))) {
        if (lower === "config.json") out.config = true;
        else if (lower.endsWith(".safetensors")) out.safetensors++;
      }
    }
  };
  walk(dir, "", 0);
  return out;
}

/** Why vLLM may not load this folder, or null. Pure. */
export function vllmFolderRefusal(scan: VllmFolderScan, name: string): string | null {
  if (scan.pickle) return `${name} holds a pickle weight file (${scan.pickle}), which runs code when it is loaded. PROMPIT does not start vLLM on it: remove that file, or use a folder with .safetensors weights only.`;
  if (scan.cut) return `${name} holds more than ${VLLM_SCAN_MAX.toLocaleString("en-US")} files, too many for PROMPIT to check for pickle weight files. It does not start vLLM on it.`;
  if (!scan.config) return `${name} has no config.json, so vLLM cannot load it.`;
  if (scan.safetensors === 0) return `${name} has no .safetensors weights. vLLM loads a model folder with config.json and .safetensors files; PROMPIT does not load other weight files with it, nor a GGUF.`;
  return null;
}

/** The model folders vLLM can load in `dir`: each subfolder (by its own path or a link) that vllmFolderRefusal passes,
 *  by name, sorted. Never a file, so never a GGUF. Hidden folders are left out. */
export function listVllmModels(dir: string): string[] {
  if (!dir || !isDir(dir)) return [];
  const out: string[] = [];
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (e.name.startsWith(".") || !(e.isDirectory || e.isSymlink)) continue;
      const abs = joinPath(dir, e.name);
      if (!isDir(abs)) continue;
      if (!vllmFolderRefusal(scanVllmFolder(abs), e.name)) out.push(e.name);
    }
  } catch { /* unreadable: nothing listed */ }
  return out.sort((a, b) => a.localeCompare(b));
}

/** What an empty vLLM MODEL list says, in one line. Pure. */
export function vllmEmptyListNote(dir: string): string {
  return dir
    ? `No model folder vLLM can load in ${dir}: each needs a config.json and .safetensors weights, and no pickle weight files (.bin, .pt, .pth, .pkl, .ckpt).`
    : "Set vLLM's models folder under Engine paths: it holds one folder per model, each with a config.json and .safetensors weights.";
}

/** The program and the models folder as set, each checked: set, the program runnable, the folder there, neither inside a
 *  project. Pure but for the file checks. */
export function vllmSetup(
  st: Pick<State, "vllm_program" | "vllm_models_dir"> = state(), inProject: (p: string) => boolean = insideAProject,
  isRunnable: (p: string) => boolean = runnable, isFolder: (p: string) => boolean = isDir,
): { program: string; modelsDir: string; error: string | null } {
  const program = st.vllm_program ?? "", modelsDir = st.vllm_models_dir ?? "";
  const fail = (error: string) => ({ program, modelsDir, error });
  if (!program) return fail("vLLM's program is not set. Set the full path to vllm (normally inside its virtual environment) under Engine paths.");
  if (!isRunnable(program)) return fail(`vLLM's program is not a program PROMPIT can run: ${program}`);
  if (inProject(program)) return fail(`vLLM's program is inside a project folder, where a model can write; PROMPIT will not run it: ${program}`);
  if (!modelsDir) return fail("vLLM's models folder is not set. Set it under Engine paths.");
  if (!isFolder(modelsDir)) return fail(`vLLM's models folder is not there: ${modelsDir}`);
  if (inProject(modelsDir)) return fail(`vLLM's models folder is inside a project folder, where a model can write; PROMPIT will not load from it: ${modelsDir}`);
  return { program, modelsDir, error: null };
}

/**
 * What SAVE under Engine paths refuses of vLLM's three settings, checked as a start would check them, or null. Each is
 * null when not sent, "" when cleared (always allowed). Nothing non-empty is stored off Linux. Pure but for the checks.
 */
export function vllmSettingsRefusal(
  v: { program: string | null; modelsDir: string | null; options: string | null },
  deps: { os?: string; inProject?: (p: string) => boolean; isRunnable?: (p: string) => boolean; isFolder?: (p: string) => boolean } = {},
): string | null {
  const inProject = deps.inProject ?? insideAProject, isRunnable = deps.isRunnable ?? runnable, isFolder = deps.isFolder ?? isDir;
  const no = vllmUnsupported(deps.os ?? Deno.build.os);
  if ((v.program || v.modelsDir || v.options) && no) return no;
  if (v.program) {
    if (!isRunnable(v.program)) return `vLLM's program: no program PROMPIT can run at ${v.program}`;
    if (inProject(v.program)) return `vLLM's program is inside a project folder, where a model can write; PROMPIT will not run it: ${v.program}`;
  }
  if (v.modelsDir) {
    if (!isFolder(v.modelsDir)) return `vLLM's models folder: no folder at ${v.modelsDir}`;
    if (inProject(v.modelsDir)) return `vLLM's models folder is inside a project folder, where a model can write; PROMPIT will not load from it: ${v.modelsDir}`;
  }
  return v.options ? vllmOptionsCheck(v.options).error : null;
}

/**
 * vLLM's launch line. PURE. The model by its folder's full path, never a repository name; the loopback address and the
 * engine port; the folder's name as the served name; CTX as the longest context; the model folder's own sampling file
 * ignored (`--generation-config vllm`: PROMPIT's sampling is what is sent); the cached-token count in every answer's usage.
 * vLLM's own timings of each reply on its last usage chunk (`--enable-per-request-metrics`, vllm/entrypoints/common/
 * cli_args.py:158, off by default; it needs vLLM's statistics on, which they are unless --disable-log-stats is given,
 * 568-571 and vllm/engine/arg_utils.py:630, and the options allowlist has no such option), for SPEED.
 * A tool parser turns native tool calls on, a reasoning parser splits the thinking out; neither is passed as "none".
 * Then the operator's options, as vllmOptionsCheck gave them back. No --api-key: the key is VLLM_API_KEY (vllmSpawnEnv).
 */
export function vllmArgs(o: Pick<LlamaOpts, "model" | "ctx" | "parsers">, folder: string, options: readonly string[], port: number = llamaPort()): string[] {
  const p = vllmParsersOf(o.parsers);
  return [
    "serve", folder, "--host", HOST, "--port", String(port), "--served-model-name", o.model,
    "--max-model-len", String(o.ctx), "--generation-config", "vllm", "--enable-prompt-tokens-details", "--enable-per-request-metrics",
    ...(p.tool !== VLLM_NO_PARSER ? ["--enable-auto-tool-choice", "--tool-call-parser", p.tool] : []),
    ...(p.reasoning !== VLLM_NO_PARSER ? ["--reasoning-parser", p.reasoning] : []),
    ...options,
  ];
}

/** vLLM's own variables, always these values and never inherited (vllm/envs.py, v0.33.0): no usage report and no phoning
 *  home (842-846), nothing fetched from Hugging Face, the development routes off (1468), no redirect followed for a media
 *  address (993), no plugin loaded (1170: empty is none), no answer written to its log, its own logging set up from no
 *  file, no adapter loaded while it runs, nothing unpickled from a request, the Python front end it was read as, and no
 *  report address or host address taken from outside. */
export const VLLM_ENV_PINS: Readonly<Record<string, string>> = {
  VLLM_NO_USAGE_STATS: "1", VLLM_DO_NOT_TRACK: "1", DO_NOT_TRACK: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
  VLLM_SERVER_DEV_MODE: "0", VLLM_MEDIA_URL_ALLOW_REDIRECTS: "0", VLLM_PLUGINS: "", VLLM_DEBUG_LOG_API_SERVER_RESPONSE: "0",
  VLLM_CONFIGURE_LOGGING: "1", VLLM_LOGGING_CONFIG_PATH: "", VLLM_ALLOW_RUNTIME_LORA_UPDATING: "0",
  VLLM_ALLOW_INSECURE_SERIALIZATION: "0", VLLM_USE_RUST_FRONTEND: "0", VLLM_USAGE_STATS_SERVER: "", VLLM_HOST_IP: "",
};

/** vLLM's environment: every engine's blanks, the config lookup aimed at PROMPIT's empty folder, the pins above, and the
 *  key in VLLM_API_KEY, which vLLM reads when no --api-key is given. */
export function vllmSpawnEnv(): Record<string, string> {
  return { ...ENGINE_ENV_BLANKS, ...engineConfigEnv(), ...VLLM_ENV_PINS, VLLM_API_KEY: LLAMA_KEY };
}

/** vLLM's default share of the graphics card's memory (vllm/config/cache.py:215, gpu_memory_utilization = 0.92). */
export const VLLM_DEFAULT_GPU_SHARE = 0.92;

/** Said at every vLLM start: it takes a set share of the card, so a side engine may not fit beside it. Pure. */
export function vllmShareNote(options: readonly string[]): string {
  return options.includes("--gpu-memory-utilization")
    ? "vLLM takes the share of the graphics card's memory set by --gpu-memory-utilization in its options. An image, audio, embedding or decision model (IMG, AUD, EMB, DCN) may not fit beside it."
    : `vLLM takes ${Math.round(VLLM_DEFAULT_GPU_SHARE * 100)}% of the graphics card's memory by default, so an image, audio, embedding or decision model (IMG, AUD, EMB, DCN) may not fit beside it. --gpu-memory-utilization in vLLM's options under Engine paths lowers that share.`;
}

/** What a vLLM launch line passed, as RECENT LOADS and the fault watch read it: none of llama.cpp's flags, and a cache
 *  PROMPIT did not choose (kvUnknown), so nothing of llama.cpp's is recorded or said for it. Set after llama.cpp's own
 *  readings of the line, which find nothing on it: no --load-mode either (the options are an allowlist without it), so
 *  autoLoadPicked picks nothing for vLLM. */
export const VLLM_LAUNCH_FACTS: LaunchFacts = { kvQuant: false, kv: "f16", load: "", decoding: "", cacheReuse: false, visionCpu: false, kvUnknown: true };

/** Said before a vLLM load on shared graphics memory (Steam Deck), always: PROMPIT has no measure of what vLLM takes. */
export function vllmFreezeAskText(model: string): string {
  return `PROMPIT cannot tell how much of this machine's shared graphics memory vLLM will take for ${model}.`
    + ` vLLM takes ${Math.round(VLLM_DEFAULT_GPU_SHARE * 100)}% of it by default (--gpu-memory-utilization in its options lowers that), so a side engine may not fit beside it.`
    + " On a Steam Deck, loads that came close to full froze the whole desktop, once until a forced restart."
    + " Close other programs before you load it.";
}

/** vLLM's start: everything checked before anything is spawned, in this order: the system, the wall, the program and the
 *  models folder, the model folder, the options. The folder's real path is checked too, so a link cannot point it into a
 *  project. Pure but for the checks passed in. */
export function vllmStartPlan(
  o: Pick<LlamaOpts, "model">, st: Pick<State, "vllm_program" | "vllm_models_dir" | "vllm_options"> = state(),
  deps: { os?: string; wall?: string | null; inProject?: (p: string) => boolean; isRunnable?: (p: string) => boolean; isFolder?: (p: string) => boolean; scan?: (dir: string) => VllmFolderScan } = {},
): { program: string; folder: string; options: string[]; error: string | null } {
  const none = (error: string) => ({ program: "", folder: "", options: [], error });
  const no = vllmUnsupported(deps.os ?? Deno.build.os);
  if (no) return none(no);
  const wall = vllmWallRefusal(deps.wall !== undefined ? deps.wall : unixWallDetect());
  if (wall) return none(wall);
  const inProject = deps.inProject ?? insideAProject;
  const s = vllmSetup(st, inProject, deps.isRunnable ?? runnable, deps.isFolder ?? isDir);
  if (s.error) return none(s.error);
  if (!o.model || o.model === "." || o.model === ".." || /[\\/]/.test(o.model)) return none("no model selected");
  const named = joinPath(s.modelsDir, o.model);
  if (!(deps.isFolder ?? isDir)(named)) return none(`model folder not found in ${s.modelsDir}: ${o.model}`);
  // Passed by its full, real path: never a name vLLM could take for a repository to fetch, and a link is checked where it
  // leads (insideAProject checks both).
  let folder = named;
  try { folder = Deno.realPathSync(named); } catch { /* checked as named */ }
  if (inProject(named) || inProject(folder)) return none(`${o.model} is inside a project folder, where a model can write; PROMPIT will not load it.`);
  const refused = vllmFolderRefusal((deps.scan ?? scanVllmFolder)(folder), o.model);
  if (refused) return none(refused);
  const chk = vllmOptionsCheck(st.vllm_options ?? "");
  if (chk.error) return none(chk.error);
  return { program: s.program, folder, options: chk.args, error: null };
}

/** Signal the whole process group a vLLM program leads (it was spawned detached, so its group's number is its own).
 *  Never a number that could name every process (pid 1 or less). False when nothing was signalled (no such group). */
export function killEngineGroup(pid: number, signal: Deno.Signal, kill: (pid: number, signal: Deno.Signal) => void = Deno.kill): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { kill(-pid, signal); return true; } catch { return false; }
}

/** The process group a line of /proc/<pid>/stat names, or null. The name in it is in parentheses and may hold spaces, so
 *  the fields are read after its last ")". Pure. */
export function parseProcPgid(stat: string): number | null {
  const s = String(stat ?? "");
  const at = s.lastIndexOf(")");
  if (at < 0) return null;
  const f = s.slice(at + 2).split(" ");
  const pgid = Number(f[2]);
  return Number.isSafeInteger(pgid) && pgid > 0 ? pgid : null;
}

/** Does `pid` lead a process group of its own (what PROMPIT makes of a vLLM program)? False when it cannot be told. */
export async function leadsOwnGroup(pid: number): Promise<boolean> {
  return pid > 1 && parseProcPgid(await readProc(`/proc/${pid}/stat`) ?? "") === pid;
}

/** Whether thinking_token_budget goes to the running vLLM (Planning, 13 November 2026). Only with a reasoning parser, and
 *  not once vLLM has said the parser gives it no way to end the thinking: at load ("Auto-initialization of reasoning
 *  token IDs failed", vllm/config/vllm.py:2211) or by refusing a request for it (vllm/v1/engine/input_processor.py:203).
 *  Either ends it for that load (the engine generation it was seen in). */
let vllmBudgetOffGen = -1;
export const VLLM_BUDGET_OFF_LOG = /Auto-initialization of reasoning token IDs failed/;
export const VLLM_BUDGET_REFUSED = /thinking_token_budget is set but reasoning_config is not configured/;
export function vllmBudgetSent(): boolean {
  return !!llama.child && engineKindOf(llama.opts) === "vllm" && vllmParsersOf(llama.opts?.parsers).reasoning !== VLLM_NO_PARSER
    && vllmBudgetOffGen !== llama.gen;
}
/** The running vLLM takes no thinking budget: stop sending it for this load and repaint the THINKING panel. */
export function dropVllmBudget(): void {
  vllmBudgetOffGen = llama.gen;
  broadcastLlama();
}

/** vLLM's part of the status. `budget`: whether the running vLLM is sent the thinking budget (vllmBudgetSent). */
export function vllmStatus(): LlamaStatus["vllm"] {
  const st = state();
  const no = vllmUnsupported();
  const wall = no ? null : vllmWallRefusal(unixWallDetect());
  const s = no ? null : vllmSetup(st);
  return {
    program: st.vllm_program ?? "", modelsDir: st.vllm_models_dir ?? "", options: st.vllm_options ?? "",
    supported: !no, available: !no && !wall && !s?.error, problem: no ?? wall ?? s?.error ?? "",
    parsers: st.vllm_parsers ?? {}, budget: vllmBudgetSent(),
  };
}

/** Is this one of vLLM's own log lines, and how bad: "INFO 11-13 10:00:00 [file.py:1] …", also after a child's
 *  "(EngineCore pid=…)" tag. Null when the line does not start with its level (vllm/logger.py's format). Pure. */
export function vllmSeverity(line: string): "info" | "warn" | "error" | null {
  const m = /^\s*(?:\([^)]*\)\s+)?(DEBUG|INFO|WARNING|ERROR|CRITICAL)\b/.exec(line);
  if (!m) return null;
  return m[1] === "ERROR" || m[1] === "CRITICAL" ? "error" : m[1] === "WARNING" ? "warn" : "info";
}

export function llamaArgs(o: LlamaOpts, place: { visionCpu?: boolean } = {}): string[] {
  const dir = modelsDir();
  const a: string[] = [
    "--model", joinPath(dir, o.model),
    "--host", HOST,
    "--port", String(llamaPort()),
  ];
  // The operator's own numbers, always.
  //
  // PROMPIT briefly sized the context itself here, and before that asked
  // llama.cpp's --fit to. Neither worked: --fit changed nothing at all, and
  // PROMPIT's own arithmetic answered a stricter question than the operator was
  // asking ("every layer on the GPU"), so it proposed 4k where 32k runs fine
  // with some layers on the CPU. What replaced both is a read-only estimate
  // beside the sliders, so the decision stays where it always belonged.
  a.push("--ctx-size", String(o.ctx));
  a.push("--n-gpu-layers", String(o.ngl));
  a.push("--threads", String(o.threads));
  // Lock the engine to PROMPIT. Without this, any local process can use the model
  // PROMPIT launched — and impersonating PROMPIT to it is trivial.
  // v12.75 (review): in the environment instead, where the build reads it from there (llama.keyEnv): a command line is
  // world-readable on Linux (/proc/<pid>/cmdline), its environment only to its own user.
  if (!llama.keyEnv && hasFlag("--api-key")) a.push("--api-key", LLAMA_KEY);
  // Label responses with the file name so the chat can say which model answered.
  if (hasFlag("--alias")) a.push("--alias", o.model.replace(/\.gguf$/i, ""));
  // One conversation gets the whole context. llama.cpp divides n_ctx between
  // slots, so raising this would silently halve everyone's context — EXCEPT
  // with a unified KV buffer, where the pool is shared and a second slot costs
  // nothing until it is used. SUBAGENTS needs that second slot so a digest
  // side-call cannot evict the main conversation's prompt cache; without
  // --kv-unified on this build, it stays at 1 and digests share the slot
  // sequentially (correct, just slower on the return to the main chat).
  if (wantSlots2()) {
    a.push("--parallel", "2", "--kv-unified");
    // Next version: with unified KV, llama.cpp's default (--cache-idle-slots) copies every idle slot to RAM and EMPTIES
    // it whenever another slot starts a task (server-context.cpp, TAG_IDLE_SLOT_CLEAR, b11945 and b11977). So each digest
    // on slot 1 wiped the conversation from slot 0, the one thing the second slot is for. Off, an idle slot is emptied
    // only when the batch truly needs its room (try_clear_idle_slots), and the conversation stays on the card.
    if (hasFlag("--no-cache-idle-slots")) a.push("--no-cache-idle-slots");
  } else if (hasFlag("--parallel")) a.push("--parallel", "1");
  if (hasFlag("--batch-size")) a.push("--batch-size", "2048");
  // Compute buffers scale with ubatch, and that memory comes out of the same
  // pool as the cache. On a card the driver last reported as tight, half the
  // ubatch is a cheap trade; with no figure recorded yet the default stands.
  // v12.69 (W2): and after a measured spill of these settings (ubatchPick, the one owner).
  if (hasFlag("--ubatch-size")) a.push("--ubatch-size", String(ubatchPick(o).size));
  if (hasFlag("--cont-batching")) a.push("--cont-batching");
  // Correct chat templates from the GGUF itself.
  if (hasFlag("--jinja")) a.push("--jinja");
  // Critical for a chat agent: with context shift ON, llama.cpp silently drops
  // the oldest tokens when full, which reads as the model mysteriously
  // forgetting. PROMPIT would rather refuse and tell the operator.
  if (hasFlag("--no-context-shift")) a.push("--no-context-shift");
  // NOTHING about thinking is passed at launch any more.
  //
  // `--reasoning-budget N` used to go here. It is a real flag, but it caps the
  // SAMPLER — it never reaches the chat template. A template that defaults to
  // its highest effort when nothing is passed (Qwen3.8 does, literally
  // `reasoning_effort|default('xhigh')`) then builds a maximum-effort prompt on
  // every request while the sampler is told to stop. The operator sees a model
  // that ignores the setting, because in the one place that decides how hard it
  // thinks, the setting was never present.
  //
  // THINKING is now `reasoning_effort` in the request body — see
  // samplingPayload(). Keeping the launch flag as well would be a second source
  // of truth, and the two disagree in exactly the case that matters.
  if (hasFlag("--no-warmup")) a.push("--no-warmup");
  if (hasFlag("--metrics")) a.push("--metrics");
  // llama.cpp's own web page off, as on every secondary (prompit_secondary.ts). PROMPIT never uses it, and its assets are
  // public endpoints that skip the key (b11977 tools/server/server-http.cpp, get_public_endpoints), served with no Host
  // check against DNS rebinding before b12311.
  if (hasFlag("--no-webui")) a.push("--no-webui");
  // Windows only (v12.11). There a normal user may raise its own threads'
  // priority. On Linux an unprivileged process may not (RLIMIT_RTPRIO is 0,
  // measured in a Linux VM): every llama.cpp thread failed the
  // request on every batch, printed "failed to set thread priority 2", and ran
  // at normal priority anyway. Asking for what cannot be granted bought a log
  // flood and nothing else.
  if (IS_WIN && hasFlag("--prio")) a.push("--prio", "2");
  // v12.56: a stored "auto" is started with direct I/O where the files cannot fit in RAM and all
  // of the model goes to the card (autoLoadMode); every other case passes what it always did.
  a.push(...loadModeArgs(autoLoadMode(loadModeOf(o), autoLoadFacts(o, dir)), hasFlag));
  // v12.99: on shared memory, the CPU's part of the load stays out of the shared graphics memory (sharedHostArgs).
  a.push(...sharedHostArgs(hasFlag));
  // The host prompt cache, sized to this machine (v12.16); nothing on a machine of 32 GB or more.
  {
    const cr = cacheRamMib(machineRamMib);
    if (cr !== null && hasFlag("--cache-ram")) a.push("--cache-ram", String(cr));
  }
  // llama.cpp's context checkpoints, capped (v12.57; see LLAMA_CTX_CHECKPOINTS).
  if (hasFlag("--ctx-checkpoints")) a.push("--ctx-checkpoints", String(LLAMA_CTX_CHECKPOINTS));
  if (hasFlag("--flash-attn")) a.push("--flash-attn", o.flashAttn ? "on" : "off");
  if (o.mmproj && hasFlag("--mmproj")) {
    a.push("--mmproj", joinPath(dir, o.mmproj));
    // v12.67: the encoder on the CPU, where MTP and it do not both fit the card (visionOnCpuFor).
    if (place.visionCpu && hasFlag("--no-mmproj-offload")) a.push("--no-mmproj-offload");
  }
  if (o.decoding === "ngram" && hasFlag("--spec-type")) {
    a.push("--spec-type", "ngram-mod",
      "--spec-ngram-mod-n-match", "24", "--spec-ngram-mod-n-min", "48", "--spec-ngram-mod-n-max", "64");
  }
  // v12.66: MTP (mtpPlan). The model's own layer needs only the type; a head file is loaded
  // beside it. The draft length stays llama.cpp's own (3), the one measured.
  {
    const mtp = mtpPlan(o, dir);
    if (mtp.kind !== "none") {
      a.push("--spec-type", "draft-mtp");
      if (mtp.kind === "head" && mtp.head) a.push(hasFlag("--model-draft") ? "--model-draft" : "--spec-draft-model", mtp.head);
    }
  }
  // The two memory savers, passed whenever they are on (kvQuantPassed, cacheReusePassed). Until
  // v12.67 each waited for a VERIFY ENGINE FEATURES run on this machine, because an older build
  // faulted the operator's card with them; the switch read on while nothing was passed. A GPU fault
  // while one is on still switches it off (noteDeviceFault). --swa-full stays unpassed entirely.
  a.push(...kvArgs(kvCacheFor(o)));
  if (cacheReusePassed()) a.push("--cache-reuse", "256");
  // Speculative decoding against a real draft model. Never a default: the
  // draft costs VRAM, and only the operator knows whether this machine has it
  // to spend. Flag spelling differs between builds; probe both.
  if (o.decoding === "draft" && o.draft) {
    const draftFlag = hasFlag("--model-draft") ? "--model-draft"
      : hasFlag("--spec-draft-model") ? "--spec-draft-model" : null;
    // DFlash: a drafter by its own header goes in as one, with its layers on the card as the model's are (draftPlan);
    // one START refuses passes nothing here, never a plain draft. Any other file: exactly as before.
    const plan = draftPlan(o, dir).kind;
    if (draftFlag && isFile(joinPath(dir, o.draft)) && plan !== "none") {
      if (plan === "dflash") a.push("--spec-type", "draft-dflash");
      a.push(draftFlag, joinPath(dir, o.draft));
      if (hasFlag("--spec-draft-n-max")) a.push("--spec-draft-n-max", "8");
      const ngl = plan === "dflash" ? DRAFT_NGL_FLAGS.find((f) => hasFlag(f)) : undefined;
      if (ngl) a.push(ngl, String(o.ngl));
    }
  }
  // NOT passed, ever: --context-shift. Old builds shifted by default and PROMPIT
  // passes --no-context-shift above; current builds default to OFF, which is
  // what PROMPIT wants, and is achieved by simply not passing the flag.
  // v12.76 (security): last, so nothing from a config file or the environment outranks them.
  a.push(...engineSafetyArgs(hasFlag));
  return a;
}

/** v12.75 (review g2 E2): what a process number is on this machine now. "engine" = alive and a llama-server; "other" =
 *  alive and something else; "gone" = no such process; "unknown" = PROMPIT could not tell (no tool, no answer, a refusal). */
export type EngineProcessKind = "engine" | "other" | "gone" | "unknown";

/** Is this process image name the engine? PURE. The name PROMPIT launches ("llama-server"), or the binary the operator set,
 *  compared as a bare lower-case name without `.exe` (Linux's /proc/<pid>/comm keeps only the first 15 bytes of it). */
export function engineImageMatches(image: string, binary: string | null | readonly (string | null)[], defaults: readonly string[] = ["llama-server"]): boolean {
  const base = (s: string) => s.trim().replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();
  const got = base(image);
  if (!got) return false;
  // Strata: the front end set under Engine paths is the engine too (engineProcessKind), and its engine binary alone is
  // what endStrataLeftovers looks for (no defaults).
  const set = (Array.isArray(binary) ? binary : [binary]).filter((b): b is string => !!b);
  for (const want of [...defaults, ...set.map(base)]) {
    if (want && (got === want || (got.length === 15 && want.startsWith(got)))) return true;
  }
  return false;
}

/** v12.75 (review g2 E2): ask the system what process `pid` is. Windows: System32's own tasklist, by its full path, for
 *  that one pid. Linux: /proc/<pid>/comm, read by cat (Deno refuses /proc to anything short of --allow-all; the same door
 *  readMachineRamMib uses). macOS: ps (not verified there). A tool that cannot be run, times out or answers in a way this
 *  does not understand is "unknown", and then nothing is ended. */
export async function engineProcessKind(pid: number, seen?: { image: string }): Promise<EngineProcessKind> {
  const run = async (exe: string, args: string[]) => {
    const out = await new Deno.Command(exe, { args, stdin: "null", stdout: "piped", stderr: "null", env: ENGINE_ENV_BLANKS, signal: AbortSignal.timeout(5_000) }).output();
    return { code: out.code, text: new TextDecoder().decode(out.stdout) };
  };
  try {
    let image = "";
    if (IS_WIN) {
      const sr = systemRoot();
      if (!sr) return "unknown";
      const r = await run(joinPath(joinPath(sr, "System32"), "tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
      if (r.code !== 0) return "unknown";
      // A match is one CSV row whose first field is the image name; no match is a sentence (in the system's language).
      const row = r.text.split(/\r?\n/).find((l) => l.startsWith('"'));
      if (!row) return "gone";
      image = row.slice(1, Math.max(1, row.indexOf('"', 1)));
    } else if (Deno.build.os === "linux") {
      const cat = ["/usr/bin/cat", "/bin/cat"].find((p) => isFile(p));
      if (!cat) return "unknown";
      const r = await run(cat, [`/proc/${pid}/comm`]);
      if (r.code !== 0) return "gone";
      image = r.text;
    } else {
      const r = await run("/bin/ps", ["-p", String(pid), "-o", "comm="]);
      if (r.code !== 0 || !r.text.trim()) return "gone";
      image = r.text;
    }
    if (!image.trim()) return "unknown";
    if (seen) seen.image = image.trim();                  // so a refusal can name what the number is now
    return engineImageMatches(image, [llamaBinary(), state().strata_frontend ?? null, state().vllm_program ?? null]) ? "engine" : "other";
  } catch { return "unknown"; }
}

/**
 * End the engine PROMPIT started that outlived it.
 *
 * The pid comes from PROMPIT's OWN state, never from the request. An endpoint
 * that killed a caller-supplied pid would be a way to end any process on the
 * machine from a web page.
 *
 * Process ids are reused by the OS, so this is offered as a BUTTON the operator
 * presses having read which pid it is — not done automatically on startup.
 * v12.75 (review g2 E2): and it no longer leaves the reuse to the operator's luck. A number that was PROMPIT's engine
 * long ago can be any program now, and the button used to signal it all the same. Before anything is ended the number is
 * asked what it is (engineProcessKind): only a live llama-server (or the binary the operator set) is ended; a number that
 * is some other program, or one PROMPIT cannot check, is left alone and said in plain words. It still never ends more
 * than it did: the number is still PROMPIT's own record and still one process.
 */
export async function llamaFreePortEndpoint(
  deps: {
    kind?: (pid: number, seen?: { image: string }) => Promise<EngineProcessKind>; kill?: (pid: number, signal: "SIGKILL") => void;
    children?: (pid: number) => Promise<number[]>; comm?: (pid: number) => Promise<string | null>;
    leads?: (pid: number) => Promise<boolean>; killGroup?: (pid: number, signal: Deno.Signal) => void;
  } = {},
): Promise<Response> {
  const pid = state().llama_pid ?? null;
  if (!pid) return json({ error: "PROMPIT has no record of starting an engine, so there is no process it can offer to end." }, 400);
  const forget = () => { mutateState((st) => { st.llama_pid = null; }); llama.orphanPid = null; };
  // A number that cannot name a process (a hand-edited state file: -1 or 0 would reach a whole group on Linux) is not signalled.
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    forget();
    return json({ error: `PROMPIT's record of the engine's process number (${pid}) is not a number a process can have, so it ended nothing and dropped the record. If port ${llamaPort()} is busy, find what holds it: ${portKillHint(llamaPort(), Deno.build.os)}.` }, 409);
  }
  const seen = { image: "" };
  const kind = await (deps.kind ?? engineProcessKind)(pid, seen);
  if (kind === "gone") {
    forget();
    return json({ ok: true, note: `Process ${pid} is already gone. Whatever holds port ${llamaPort()} is something else, find it with the command in the message above.` });
  }
  if (kind === "other") {
    forget();
    const name = seen.image ? `"${seen.image.replace(/[^\x20-\x7e]/g, "?").slice(0, 60)}"` : "another program";
    return json({ error: `Process ${pid}, the number PROMPIT recorded for its engine, is ${name} now, not a llama-server (the number has since been given to another program), so PROMPIT ended nothing and dropped its out-of-date record. If port ${llamaPort()} is still busy, or ${name} is your engine under another name, end it yourself: ${portKillHint(llamaPort(), Deno.build.os)}.` }, 409);
  }
  if (kind === "unknown") {
    return json({ error: `PROMPIT could not check what process ${pid} is, so it ended nothing: the number may belong to another program by now. If it is the engine, end it yourself: ${portKillHint(llamaPort(), Deno.build.os)}.` }, 409);
  }
  // Unbiased Strata: the orphan may be its front end, whose engine is its child. Read before the kill (after it, the
  // engine belongs to init and is no longer listed under it); ended after, only when named as the engine binary set.
  const kids = await (deps.children ?? strataChildPids)(pid).catch(() => [] as number[]);
  // vLLM: the engine leads a process group of its own (PROMPIT starts only vLLM that way), so the whole group is ended:
  // the processes it started rename themselves and are not found by name. Asked of the process itself, never assumed.
  const group = await (deps.leads ?? leadsOwnGroup)(pid).catch(() => false);
  try {
    if (group) (deps.killGroup ?? Deno.kill)(-pid, "SIGKILL");
    else (deps.kill ?? Deno.kill)(pid, "SIGKILL");
  } catch (e) {
    const msg = String(e);
    if (/NotFound|ESRCH|No such process/i.test(msg)) {
      forget();
      return json({ ok: true, note: `Process ${pid} is already gone. Whatever holds port ${llamaPort()} is something else, find it with the command in the message above.` });
    }
    if (/Permission|EPERM|denied/i.test(msg)) {
      return json({ error: `PROMPIT is not allowed to end process ${pid}. Run the taskkill command yourself, or restart your machine.` }, 403);
    }
    return json({ error: `Could not end process ${pid}: ${redactSecrets(msg)}` }, 500);
  }
  const ended = kids.length ? await endStrataLeftovers(kids, strataSweepEngine(), { kill: deps.kill, comm: deps.comm }).catch(() => [] as number[]) : [];
  mutateState((st) => { st.llama_pid = null; });
  llama.orphanPid = null;
  llama.lastError = null;
  broadcastLlama();
  return json({ ok: true, note: `Ended process ${pid}${group ? " and every process it started (its process group)" : ""}${ended.length ? ` and Pro-Strata's engine under it (${ended.join(", ")})` : ""}. Press Start.` });
}

/* ---- parked for pictures (v12.74) ----
 * A Prop on Pictures stops PROMPIT's text engine for a picture when the card cannot hold both, and since v12.74 it does
 * not start it again afterwards: the next task that needs text does (a Prop's wake, a page run's start). "Parked" is
 * that state, held as the engine generation of the stop, so ANY later start or stop (each bumps llama.gen) ends it. */
let parkedGen = -1;

/** The image job that stopped the engine leaves it stopped. Called right after its stop. */
export function parkEngine(): void { parkedGen = llama.gen; }

/** Whether the engine is stopped for pictures and nothing has started or stopped it since: its settings start it again. */
export function engineParked(): boolean {
  return parkedGen === llama.gen && !llama.child && !llama.starting && !llama.stopping && !!llama.opts && !llama.stoppedByOperator && !llama.gaveUp;
}

export function llamaStatus(): LlamaStatus {
  const bin = llamaBinary();
  return {
    available: !!bin,
    binary: bin,
    modelsDir: modelsDir(),
    running: !!llama.child,
    starting: llama.starting,
    // v12.74: stopped for pictures (v12.85: or videos); the next task that needs text starts it again.
    parked: engineParked(),
    model: llama.opts?.model ?? null,
    modelSampling: loadedModelSampling(),
    port: llamaPort(),
    opts: llama.opts,
    lastExit: llama.lastExit,
    lastError: llama.lastError,
    restarts: llama.restarts,
    gaveUp: llama.gaveUp,
    managed: llamaManaged(),
    orphanPid: llama.orphanPid,
    modelFp: llama.modelFp,
    jobbed: !!llama.jobLease,
    hasReasoningEffort: llama.hasReasoningEffort,
    effortTop: llama.effortTop,
    // Next version: what each THINKING step is sent as on this model and whether the menu offers it; null with no list.
    effortSteps: llama.effortLevels ? effortSteps(llama.effortLevels) : null,
    // v12.58: HIGH's limits on a model with nothing between medium and xhigh, so THINKING's words can say them.
    highThink: { share: HIGH_THINK_SHARE, tokens: HIGH_THINK_TOKENS },
    caps: llama.caps,
    flags: [...llama.flags],
    /* What AUTO would choose for HANDOFF AT right now. Computed HERE, not in
       the browser: two implementations of one formula would eventually
       disagree, and the operator would have no way to tell which was real. */
    loopHandoffAuto: autoHandoffTokens(modelContextTokens(), SAMPLING.max_tokens),
    freeVramMib: state().free_vram_mib ?? null,
    gpuWarning: llama.gpuWarning,
    cacheRamMib: cacheRamMib(machineRamMib),
    // v12.34: the last loads, for the ENGINE popover.
    loads: state().engine_loads ?? [],
    skills: listSkills().map((x) => x.name),
    skillsDir: SKILLS_DIR,
    subagents: !!state().subagents,
    kvQuant: kvChoiceOf(state().kv_quant),
    kvChoices: KV_CHOICES,
    cacheReuse: !!state().cache_reuse,
    keepThinking: !!state().keep_thinking,
    keepsThinking: llama.keepsThinking,
    runningKvQuant: llama.child && llama.launch && !llama.launch.kvUnknown ? llama.launch.kvQuant : null,
    runningKv: llama.child && llama.launch && !llama.launch.kvUnknown ? llama.launch.kv : null,
    cacheReuseOff: cacheReuseOffNow(),
    saverFault: state().saver_fault ?? null,
    searchNote: bin ? "" : llamaSearchNote(),
    engine: engineKindOf(llama.opts),
    strata: strataStatus(),
    vllm: vllmStatus(),
  };
}

/** Strata's part of the status. */
export function strataStatus(): LlamaStatus["strata"] {
  const st = state();
  const no = strataUnsupported();
  const b = no ? null : strataBinaries(st);
  return {
    frontend: st.strata_frontend ?? "", engine: st.strata_engine ?? "", options: st.strata_options ?? "",
    supported: !no, available: !no && !b?.error, problem: no ?? b?.error ?? "",
    // v12.115: the ENGINE panel's Pro-Strata settings (null = Auto).
    tune: strataTuneOf(st),
    batchSlots: strataBatchSlotsActive(),
  };
}

/** v12.115: the ENGINE panel's Pro-Strata settings (including RAM CACHE, PARALLEL SLOTS and BATCH MTP). Each numeric
 *  setting is "auto" (stored null) or a number in its range (STRATA_TUNE); batchMtp is "on"/"off"/boolean/null; a key
 *  not sent is kept. Applies at the next START, as the panel says. */
export async function strataTuneEndpoint(req: Request): Promise<Response> {
  const raw = await req.json().catch(() => null);
  const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const next: Partial<StrataTune> = {};
  for (const k of Object.keys(STRATA_TUNE) as StrataTuneKey[]) {
    if (!Object.hasOwn(body, k)) continue;
    const v = body[k];
    if (v === "auto" || v === null) { next[k] = null; continue; }
    const n = strataTuneValue(k, v);
    const r = STRATA_TUNE[k];
    if (n === null) {
      return json({
        error: k === "batch"
          ? `${STRATA_TUNE_NAMES[r.flag]} takes Auto, 0 (off), or a whole number from 2 to ${r.hi}.`
          : `${STRATA_TUNE_NAMES[r.flag]} takes Auto or ${r.int ? "a whole number" : "a number"} from ${r.lo} to ${r.hi}.`,
      }, 400);
    }
    next[k] = n;
  }
  if (Object.hasOwn(body, "batchMtp")) {
    const v = body.batchMtp;
    if (v === "auto" || v === null) next.batchMtp = null;
    else {
      const b = strataBatchMtpValue(v);
      if (b === null) return json({ error: "BATCH MTP takes on or off." }, 400);
      next.batchMtp = b;
    }
  }
  mutateState((st) => {
    if (next.skip !== undefined) st.strata_skip = next.skip;
    if (next.bias !== undefined) st.strata_bias = next.bias;
    if (next.reserve !== undefined) st.strata_reserve = next.reserve;
    if (next.ram !== undefined) st.strata_ram = next.ram;
    if (next.batch !== undefined) st.strata_batch = next.batch;
    if (next.batchMtp !== undefined) st.strata_batch_mtp = next.batchMtp;
  });
  broadcastLlama();
  return json({ ok: true, status: llamaStatus() });
}

export function broadcastLlama(extra?: Record<string, unknown>): void {
  broadcast({ event: "LLAMA_STATUS", payload: { ...llamaStatus(), ...(extra ?? {}) } });
}

/**
 * Who is holding the engine port, in terms the operator can act on.
 *
 * By far the commonest cause is an engine PROMPIT started that outlived it:
 * closing the console window with the X runs none of the shutdown handlers, so
 * the child is orphaned and still listening. PROMPIT records the pid of every
 * engine it starts precisely so this message can name it.
 */
/** How to find and end what holds a port, in commands this system ships (v12.11).
 *  `lsof` is built into macOS but is not installed on Ubuntu by default; `ss` is
 *  part of iproute2 there and shows the owning process for your own processes. */
export function portKillHint(port: number, os: string): string {
  if (os === "windows") return `netstat -ano | findstr :${port}      then:  taskkill /PID <pid> /F`;
  if (os === "darwin") return `lsof -ti tcp:${port} | xargs kill`;
  return `ss -ltnp 'sport = :${port}'      then:  kill <pid>`;
}

export async function portBusyExplanation(kind: TextEngineKind = "llama"): Promise<string> {
  const port = llamaPort();
  const pid = state().llama_pid ?? null;
  const kill = portKillHint(port, Deno.build.os);

  // Ask what is there. A llama-server answers /props even without the key —
  // it returns 401, which is itself the answer: it IS a llama-server.
  let looksLikeEngine = false;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 1200);
    try {
      // vLLM has no /props: its /health answers without the key (next version).
      const r = await fetch(`${llamaBase()}${kind === "vllm" ? "/health" : "/props"}`, { signal: ctl.signal });
      await r.body?.cancel().catch(() => {});
      looksLikeEngine = r.status === 401 || r.status === 403 || r.ok;
    } finally { clearTimeout(t); }
  } catch { /* holds the port but does not speak HTTP */ }

  if (looksLikeEngine) {
    // Offered to the UI only in exactly this situation: the port is busy, the
    // thing on it answers like an engine, and PROMPIT remembers starting one.
    llama.orphanPid = pid ?? null;
    const mine = pid ? ` The last engine PROMPIT started was process ${pid}, almost certainly this one.` : "";
    return `${kind === "vllm" ? "A vLLM" : "An llama-server"} is ALREADY running on port ${port}, so PROMPIT cannot start another.${mine} ` +
      `This happens when PROMPIT is closed with the window's X or from Task Manager: none of its shutdown handlers run, ` +
      `and the engine it started keeps going and keeps the port. ` +
      `End that process and press Start: ${kill}. ` +
      `Or set ENGINE PORT (⚙) to a port nothing is using.`;
  }
  return `Port ${port} is already in use by something that is not an llama-server, so PROMPIT cannot start the engine there. ` +
    `Find it and stop it: ${kill}. Or set ENGINE PORT (⚙) to a free port.`;
}

/** v12.72: why the engine may not start now, or null. Set by prompit_imagegen.ts, which sits above this file: while an
 *  image job holds the card nothing starts the engine but the job's own restart, or a model would load into memory
 *  sd-cli is using. Only ever a refusal; the default refuses nothing. */
let startGate: () => string | null = () => null;
export function setEngineStartGate(fn: () => string | null): void { startGate = fn; }

export async function startLlama(o: LlamaOpts, how: { freezeOk?: boolean; by?: EngineStartBy | "keep"; auto?: boolean } = {}): Promise<{ ok: boolean; error?: string; needsYes?: string }> {
  // The guard has to be taken synchronously. There are awaits below (the flag
  // probe, and the caller's own await), and two clicks on Start used to get
  // past a `if (llama.child)` check together and spawn two servers, the second
  // of which was orphaned and unkillable from the UI.
  if (llama.child || llama.starting) return { ok: false, error: "already running" };
  {
    const gated = startGate();
    if (gated) return { ok: false, error: gated };
  }
  // A Stop that has issued the kill but is still waiting on the exit would
  // otherwise let this through, and the port probe below would report "8080 is
  // already in use" about PROMPIT's own dying process.
  if (llama.stopping) return { ok: false, error: "still stopping. Try again in a moment" };
  // Before spawning anything. Starting an engine on a port this process is not
  // permitted to reach produces the worst possible state: a healthy llama-server
  // visible in Task Manager, and a UI insisting nothing is there.
  {
    const denied = netPermissionRefusal(llamaPort());
    if (denied) return { ok: false, error: denied };
  }
  // Starting IS the operator changing their mind, whoever asked for it.
  // v12.75 (review g2 E11): said here, once nothing above has refused. It was said first, so a START that was refused
  // for "still stopping" had already undone the operator's STOP, and a run could then start the engine they had stopped.
  llama.stoppedByOperator = false;
  llama.starting = true;
  // Whether this load is the supervisor's reload after a crash (crashRestartHeld). It changes nothing else here.
  llama.autoReload = how.auto === true;
  // v12.55: the top level's name is the MODEL's. Until this start's own template has been
  // read, nothing may send the word the last model used.
  llama.effortTop = "high";
  llama.keepsThinking = false;   // next version: likewise, whether its template keeps earlier thinking
  llama.effortLevels = null;
  // A manual Start is by definition not part of an automatic crash loop.
  llama.gaveUp = false;
  llama.restarts = 0;
  forgetLoadFailure();
  const gen = ++llama.gen;
  const fail = (msg: string): { ok: boolean; error?: string } => {
    if (llama.gen === gen) { llama.starting = false; llama.lastError = msg; broadcastLlama(); }
    return { ok: false, error: msg };
  };

  // Unbiased Strata: its own two binaries and options, each checked before anything else happens.
  const strata = engineKindOf(o) === "strata";
  // vLLM (next version): its program, the model folder and its options, all checked by vllmStartPlan before anything else.
  const vllm = engineKindOf(o) === "vllm";
  let vplan: { folder: string; options: string[] } | null = null;
  let strataEngine = "", strataOptions: string[] = [];
  // v12.103: KV QUANT and DECODING on Strata, decided once here: the launch line takes its flags and the records its words.
  let splan: StrataPlan | null = null;
  let tplan: StrataTunePlan | null = null;
  let profileNotes: string[] = [];
  let bin: string | null;
  if (strata) {
    const no = strataUnsupported();
    if (no) return fail(no);
    const b = strataBinaries();
    if (b.error) return fail(b.error);
    const chk = strataOptionsCheck(state().strata_options ?? "", b.engine);
    if (chk.error) return fail(chk.error);
    // v12.114: what this build's two programs list for --kv, asked once per build before the plan reads it.
    const formats = await strataKvFormatsFor();
    // v12.115: VRAM RESERVE's Auto reads whether the card is shared graphics memory; the reading is cached, but a first
    // START of this process would otherwise find no reading at all and pass nothing (the 7,831 MiB case).
    await queryFreeVramMib();
    // Next version: Pro-Strata's own plan for the model (its caches, its 8-bit cache, CACHE BIAS, the program that runs
    // it), where the front end lists --plan; an older build runs today's rules.
    const mp = await strataModelPlanFor(o, state(), formats);
    if (llama.gen !== gen) return { ok: false, error: "cancelled" };
    // Part D: a profile's own KV QUANT and Pro-Strata settings when it names them (strataSet), else the panel's.
    splan = strataPlan(o, b.engine, modelsDir(), strataKvOf(o), undefined, formats, mp.plan);
    if (mp.asked && !mp.plan) splan.notes.unshift(STRATA_NO_PLAN_NOTE);
    if (splan.refuse) return fail(splan.refuse);
    const clash = strataPlanClash(splan, chk.args);
    if (clash) return fail(clash);
    // PROMPIT's own flags first, then the operator's options, as strataArgs adds them after the model and threads.
    // v12.115: the ENGINE panel's Pro-Strata settings, for strata-poly only (PROMPIT passes another engine nothing).
    const poly = strataReadsGguf(b.engine), main = o.model ? ggufInfoCached(joinPath(modelsDir(), o.model)) : null;
    tplan = strataTunePlanOf(o, b.engine, formats, mp.plan);
    // v12.115: an expert profile of another model is not handed to this one, which would write its counts over it.
    const routed = mp.plan ? mp.plan.engine === "strata" : !!main?.arch && STRATA_ROUTED_ARCHS.includes(main.arch);
    const pg = poly && !routed ? strataProfileGuard(chk.args, main) : { args: chk.args, notes: [] };
    profileNotes = pg.notes;
    bin = b.frontend; strataEngine = b.engine; strataOptions = [...splan.flags, ...(tplan?.flags ?? []), ...pg.args];
    // Next version: the whole launch line asked too, so a line Pro-Strata would refuse at load is refused here, in its words.
    if (mp.plan) {
      const whole = await strataModelPlanFor(o, state(), formats, strataOptions);
      if (llama.gen !== gen) return { ok: false, error: "cancelled" };
      if (whole.plan?.refuse) return fail(`Pro-Strata would refuse this load: ${whole.plan.refuse}`);
    }
  } else if (vllm) {
    const p = vllmStartPlan(o);
    if (p.error) return fail(p.error);
    bin = p.program; vplan = { folder: p.folder, options: p.options };
  } else {
    bin = llamaBinary();
    if (!bin) {
      return fail(`llama-server was not found. ${llamaSearchNote()} Set its full path under Engine paths.`);
    }
  }
  // The GGUF checks below are llama.cpp's and Strata's: a vLLM model is a folder, checked by vllmStartPlan above.
  if (!vllm) {
  if (!o.model) return fail("no model selected");
  if (!isFile(joinPath(modelsDir(), o.model))) return fail(`model file not found in ${modelsDir()}`);
  // v12.73: a file whose header was read and names no tokenizer is an image model; llama-server dies on it ("unknown
  // model architecture"). A header that could not be read starts as before.
  if (isImageModel(ggufInfoCached(joinPath(modelsDir(), o.model)))) {
    return fail(`${o.model} is an image model, not a text model: llama.cpp cannot load it. Choose it under IMAGE in the engine settings.`);
  }
  // v12.76: a decision model answers questions and writes no text; as the text model every chat would fail. DCN's.
  if (isDecisionModel(ggufInfoCached(joinPath(modelsDir(), o.model)))) {
    return fail(`${o.model} is a decision model, not a text model: it answers questions and writes no text. Choose it under DCN in the engine settings.`);
  }
  // EMB: an embedding model loads, and then answers no chat: a run on it would stall at its first reply.
  if (isEmbeddingModel(ggufInfoCached(joinPath(modelsDir(), o.model)))) {
    return fail(`${o.model} is an embedding model, not a text model: it turns text into numbers and writes nothing. Choose it under EMB in the engine settings.`);
  }
  }

  // The port is taken -> say WHO has it and how to end it, rather than leaving
  // llama.cpp to fail with a bind error the operator never sees, or handing
  // back advice that does not fit the situation.
  //
  // The old message said "if your llama.cpp now defaults to a different port,
  // set ENGINE PORT to match it" — which, to an operator who had just set
  // ENGINE PORT to that very port, is circular and a dead end. And PROMPIT knew
  // the process id of the engine it started and did not say it.
  try {
    const probe = Deno.listen({ hostname: HOST, port: llamaPort() });
    probe.close();
  } catch {
    return fail(await portBusyExplanation(engineKindOf(o)));
  }

  llama.lastError = null;
  const optsBefore = llama.opts;
  // Next version: who started it, kept beside the settings it describes, and put back with them below.
  const byBefore = engineStartedBy, ownBefore = operatorOpts[engineKindOf(o)];
  engineStartedBy = startByAfter(how.by ?? "keep", byBefore, optsBefore, o);
  if (engineStartedBy === "operator" && how.by === "operator") operatorOpts[engineKindOf(o)] = o;
  llama.opts = o;
  broadcastLlama();
  // Strata's front end has no --help to read (it prints its usage and exits): its line is fixed (strataArgs).
  if (!strata && !vllm) await probeLlamaFlags();
  // Stop may have been pressed while --help was running.
  if (llama.gen !== gen) return { ok: false, error: "cancelled" };
  // DFlash: a drafter this build or this model cannot take is refused before anything loads (draftPlan).
  if (!strata && !vllm) {
    const refused = draftPlan(o, modelsDir()).refuse;
    if (refused) return fail(refused);
  }
  // Read before the launch line is built: it sizes the host prompt cache (v12.16).
  // Since v12.56 before the card is asked for too: whether to ask again depends on it.
  await readMachineRamMib().catch(() => null);
  // v12.126: Windows' job module loaded now, so the engine is put in its job right after the spawn with no file to read
  // in between, even on a first start. A child started before the job is on escapes it (measured: confined 2 s late, at a
  // limit of one, Pro-Strata's engine ran), and its front end starts its engine about 60 ms in. In a rig whose module was
  // already loaded the job was in time with and without this line: it narrows the window, it was not seen to matter.
  if (IS_WIN) await loadPty();
  if (llama.gen !== gen) return { ok: false, error: "cancelled" };
  // A card the engine cannot see is said before it loads, not discovered in RAM
  // afterwards (v12.15). Said, never refused: a CPU run is slow, not wrong.
  {
    // v12.56: where a stored auto is about to be started with direct I/O on the strength of
    // the card, the build is asked again now and its remembered list is not used: with the
    // card gone every layer would be read into RAM that cannot hold it. One more
    // --list-devices, and only at such a start.
    const why = strata || vllm ? null : await refreshGpuWarning(autoLoadNeedsCard(o, modelsDir())).catch(() => null);
    if (llama.gen !== gen) return { ok: false, error: "cancelled" };
    if (why) broadcast({ event: "NOTICE", payload: why });
  }
  // AUTO was asked for but cannot act: say WHY and what runs instead, before
  // the engine starts with the manual values. Silence here would be the app
  // doing something different from what the switch says.
  // Sampled before the spawn; the difference once /props answers is what this
  // configuration actually cost. Both samples bypass the cache: a remembered
  // figure either side would make the measurement meaningless.
  invalidateVramCache();
  llamaFreeBeforeStart = await queryFreeVramMib();
  // v12.69 (B20): Stop may have been pressed while the card was read. Checked only inside the MTP-vision branch
  // below before, so a Stop here was followed by a spawn nobody had asked for.
  if (llama.gen !== gen) return { ok: false, error: "cancelled" };
  // What a model had on the card before this engine took its share (v12.15).
  // Steam Deck part 3 (review): and of the shared part alone, from the same reading, for a picture (sharedPartForModels).
  engineFreeAtStart = llamaFreeBeforeStart !== null ? { gen, mib: llamaFreeBeforeStart, sharedPartMib: vramSharedPartFreeMib } : null;
  // Steam Deck part 2: on shared memory, a load that could freeze the desktop is asked about BEFORE it loads, by the
  // figures the fit line shows. The operator's yes (START, answered) loads it and covers later automatic starts of
  // the same settings; nothing else loads it.
  if (vramKind === "amd-shared" && (strata || vllm || llamaFreeBeforeStart !== null)) {
    // vLLM: always asked, as PROMPIT has no figure for what it takes (vllmFreezeAskText). Strata: asked unless the launch
    // keeps a reserve of at least Auto's (next version, strataSharedAsk), which is said instead.
    const est = strata || vllm ? null : (await llamaCppFitFor(o, llamaFreeBeforeStart).catch(() => null)) ?? judgeFit(estimateFit(o, llamaFreeBeforeStart), o);
    if (llama.gen !== gen) return { ok: false, error: "cancelled" };
    // Next version: a llama.cpp load over the free shared memory by llama.cpp's own figures is refused, yes or no: nothing
    // is kept, the settings before this start stay the engine's (as below), and the page gets no question to answer.
    const refuse = est ? sharedOverFreeText(o.model, o.ctx, o.ngl, est) : null;
    if (refuse) {
      llama.opts = optsBefore;
      engineStartedBy = byBefore;
      if (ownBefore) operatorOpts[engineKindOf(o)] = ownBefore; else delete operatorOpts[engineKindOf(o)];
      return fail(refuse);
    }
    const sq = strata ? strataSharedAsk(o.model, strataReserveOf(tplan, strataTuneOfOpts(o)), llamaFreeBeforeStart, splan?.kv ?? null) : null;
    if (sq?.line) {
      broadcast({ event: "LLAMA_LOG", severity: "info", is_error: false, payload: sq.line });
      broadcast({ event: "NOTICE", payload: sq.line });
    }
    const ask = est ? freezeAskText(o.model, o.ctx, est) : vllm ? vllmFreezeAskText(o.model) : sq?.ask ?? null;
    if (ask) {
      const key = freezeYesKey(o, splan ? splan.kv ?? "f16" : vllm ? "f16" : kvCacheFor(o));
      if (how.freezeOk) {
        if (freezeYes.size >= FREEZE_YES_MAX) freezeYes.clear();
        freezeYes.add(key);
      } else if (!freezeYes.has(key)) {
        // v12.93 (review): nothing loaded, so the settings before this start stay the engine's. A Prop that wakes the engine
        // reads them, and would otherwise be refused on every task by a load the operator had declined.
        llama.opts = optsBefore;
        engineStartedBy = byBefore;
        if (ownBefore) operatorOpts[engineKindOf(o)] = ownBefore; else delete operatorOpts[engineKindOf(o)];
        return { ...fail(`${ask} Not loaded: press START on the ENGINE panel and answer yes to load it anyway.`), needsYes: ask };
      }
    }
  }
  // Next version: under WSL, a llama.cpp load its estimate says cannot fit the card with the layers asked is asked about
  // BEFORE it loads (wslLoadAskText), on the same figures and under the same yes rule: Windows lends its own memory to
  // what does not fit until the load fails. Never on shared memory (its own question above), never for Pro-Strata or vLLM.
  if (vramKind !== "amd-shared" && !strata && !vllm && llamaFreeBeforeStart !== null && await isWsl()) {
    const est = (await llamaCppFitFor(o, llamaFreeBeforeStart).catch(() => null)) ?? judgeFit(estimateFit(o, llamaFreeBeforeStart), o);
    if (llama.gen !== gen) return { ok: false, error: "cancelled" };
    const ask = wslLoadAskText(o.model, o.ctx, o.ngl, est);
    // The Deck's yes rule and key for a llama.cpp load. The Deck's block above is left byte-identical, so the rule is
    // written out again here, with the keeping in keepFreezeYes.
    if (ask) {
      const key = freezeYesKey(o, kvCacheFor(o));
      if (how.freezeOk) keepFreezeYes(key);
      else if (!freezeYes.has(key)) {
        llama.opts = optsBefore;
        engineStartedBy = byBefore;
        if (ownBefore) operatorOpts[engineKindOf(o)] = ownBefore; else delete operatorOpts[engineKindOf(o)];
        return { ...fail(`${ask} Not loaded: press START on the ENGINE panel and answer yes to load it anyway.`), needsYes: ask };
      }
    }
  }
  // v12.67: MTP with vision on a card that cannot hold both keeps the encoder on the CPU for this load
  // (visionOnCpuFor), decided from llama.cpp's own figures, the ones the fit line shows. Said, never refused.
  let visionCpu = false;
  if (!strata && !vllm && o.mmproj && hasFlag("--no-mmproj-offload") && mtpPlan(o, modelsDir()).kind !== "none") {
    const est = await llamaCppFitFor(o, llamaFreeBeforeStart).catch(() => null);
    if (llama.gen !== gen) return { ok: false, error: "cancelled" };
    if (est?.visionCpu) {
      visionCpu = true;
      broadcast({ event: "NOTICE", payload: visionCpuNote(est, lastFitSpilled(o, true), kvQuantPassed(o)) });
    }
  }
  // Stamped here rather than at the click: what the operator waits through is
  // the model loading, and the click may sit behind a port probe first (and, since
  // v12.67, behind llama.cpp's fit tool for MTP with vision).
  llamaStartedAt = Date.now();

  // v12.69 (B30): the child from the moment it exists until its log pump and supervisor have it. A throw in between
  // (the job object, the fingerprint) used to return an error and leave a running engine nobody read or watched.
  let spawned: Deno.ChildProcess | null = null;
  let watched = false;
  try {
    // v12.69 (W2): asked in the same tick as the launch line, which asks the same owner.
    const ubWhy = ubatchPick(o).why;
    const args = vplan ? vllmArgs(o, vplan.folder, vplan.options) : strata ? strataArgs(o, strataEngine, strataOptions) : llamaArgs(o, { visionCpu });
    ensureEngineConfigDir();
    const child = new Deno.Command(bin, {
      args, stdout: "piped", stderr: "piped", stdin: "null",
      // llama.cpp has no use for any credential this process may carry. PATH
      // and the CUDA variables are deliberately inherited: the engine finds
      // its DLLs through them. v12.75 (review): and the key, when the build reads it from there (llamaArgs leaves it off then).
      env: vllm ? vllmSpawnEnv() : strata ? strataSpawnEnv() : engineSpawnEnv(),
      // Strata: started in PROMPIT's own empty folder, so a file its engine writes by a bare name (an expert profile)
      // lands there and never in a folder a model can write. vLLM likewise.
      ...(strata || vllm ? { cwd: ENGINE_CONFIG_DIR } : {}),
      // vLLM: the leader of a process group of its own (a new session; its group's number is its pid), so every stop
      // can end the processes it starts, which rename themselves and are not found by name (killEngineGroup).
      ...(vllm ? { detached: true } : {}),
    }).spawn();
    spawned = child;
    llama.child = child;
    // What a leftover sweep looks for: the engine this launch named, not a path changed while it runs.
    strataLaunchedEngine = strata ? strataEngine : null;
    // The engine in a job of its own (v11.14): the tree dies with PROMPIT's
    // handle even on a hard kill (the "orphan on 8080" case), and it cannot
    // spawn. Best effort like the sandbox's; reported in the status.
    // v12.75 (review g2 E7): a Stop during that await has already killed this child and reset the state; the start then
    // goes no further (it touched the pid record, the log pump and `stopping` after it, over the Stop's own).
    if (!await confineSpawned(child, gen, (pid) => confineEngine(pid, engineJobProcesses(engineKindOf(o))))) {
      child.stdout.cancel().catch(() => {});
      child.stderr.cancel().catch(() => {});
      child.status.catch(() => {});
      return { ok: false, error: "cancelled" };
    }
    // What was actually loaded, as a fingerprint the audit and task records
    // carry: a swapped model file is the supply-chain vector nobody watches.
    // vLLM: a folder of many files, not fingerprinted (said in the manual).
    llama.modelFp = vllm ? null : modelFingerprint(joinPath(modelsDir(), o.model));
    llama.launch = launchFacts(args);
    if (splan) llama.launch = strataLaunchFacts(llama.launch, splan);
    // v12.56: when the rule chose for a stored "auto", the load's record keeps it and the log says why.
    llama.autoLoad = autoLoadPicked(loadModeOf(o), args);
    if (llama.autoLoad) broadcast({ event: "LLAMA_LOG", severity: "info", is_error: false, payload: autoLoadNote(llama.autoLoad, autoLoadFacts(o, modelsDir())) });
    if (vllm) llama.launch = { ...VLLM_LAUNCH_FACTS };   // vLLM: nothing of llama.cpp's on its line (VLLM_LAUNCH_FACTS)
    // v12.69 (W2): a working buffer halved because these settings spilled last time is said, and its record keeps it.
    llama.ubatchWhy = llama.launch.ubatch === 256 ? ubWhy : null;
    if (llama.ubatchWhy === "spill") broadcast({ event: "LLAMA_LOG", severity: "info", is_error: false, payload: ubatchNote() });
    // v12.66: what MTP does on this load, or, set and not usable, why this load runs Plain. Said, never refused.
    if (!strata && !vllm) {
      const note = mtpStartNote(o, mtpPlan(o, modelsDir()));
      if (note) broadcast(llama.launch.decoding === "mtp" ? { event: "LLAMA_LOG", severity: "info", is_error: false, payload: note } : { event: "NOTICE", payload: note });
    }
    // v12.67: KV QUANT switched on and not on this launch line is said, never left for the fit line to imply.
    if (!strata && !vllm) {
      const kvNote = kvQuantNote(o);
      if (kvNote) broadcast({ event: "NOTICE", payload: kvNote });
    }
    // v12.103: on Strata, what its line runs with for KV QUANT and DECODING, and each setting it could not follow.
    if (splan) {
      if (splan.kv !== null) broadcast({ event: "LLAMA_LOG", severity: "info", is_error: false, payload: `Pro-Strata: ${KV_CHOICES[splan.kv].words} cache, decoding ${splan.decoding}${splan.decoding === "mtp" ? (splan.flags.includes("--draft-model") ? " (its MTP head file)" : " (the model's own MTP layer)") : ""}.` });
      for (const n of splan.notes) broadcast({ event: "NOTICE", payload: n });
      if (tplan) {
        broadcast({ event: "LLAMA_LOG", severity: "info", is_error: false, payload: tplan.said });
        for (const n of tplan.notes) broadcast({ event: "NOTICE", payload: n });
      }
      for (const n of profileNotes) broadcast({ event: "NOTICE", payload: n });
    }
    // vLLM: the share of the card it takes, said before it loads (vllmShareNote).
    if (vplan) broadcast({ event: "LLAMA_LOG", src: "vllm", severity: "info", is_error: false, payload: vllmShareNote(vplan.options) });
    llama.keyed = strata || vllm || hasFlag("--api-key");
    // What THIS process was actually launched with. The setting can change
    // while it runs; the slots cannot.
    // Strata schedules slots itself (no id_slot); keep llamaSlots2 false for Strata and track its live slot count separately.
    llamaSlots2 = !strata && !vllm && wantSlots2();
    {
      const bf = strata && tplan ? tplan.flags.lastIndexOf("--batch") : -1;
      const bn = bf >= 0 ? Number(tplan!.flags[bf + 1]) : 1;
      strataBatchSlots = strata && Number.isInteger(bn) && bn >= 2 && bn <= 32 ? bn : 1;
    }
    llama.orphanPid = null;
    // A new process is a new incident: the tail window and the count of what was
    // hidden from it both belong to the engine that is starting, not to the one
    // that went before. (The tail itself is cleared when a crash is written; a
    // clean stop leaves it, so clear both here where every launch passes.)
    llamaTail.length = 0;
    llamaTailSuppressed = 0;
    // Written to disk, not just held in memory: the whole point is to survive
    // a PROMPIT that dies without running its shutdown handler.
    try { mutateState((st) => { st.llama_pid = child.pid; }); } catch { /* state is best-effort here */ }
    llama.stopping = false;
    pumpLlamaLog(child, strata ? "strata" : vllm ? "vllm" : undefined);
    superviseLlama(child, o, gen);
    watched = true;
    // v12.56 (Windows): the vision file is kept in the system's file cache while the model loads.
    if (!strata && !vllm) startVisionWarm(args, gen)?.catch(() => {});
    // vLLM: this model folder's parsers are remembered, so picking it again on the page picks them too.
    if (vllm) {
      const pair = vllmParsersOf(o.parsers);
      try {
        mutateState((st) => {
          const kept = Object.entries(st.vllm_parsers ?? {}).filter(([n]) => n !== o.model).slice(-(VLLM_PARSERS_MAX - 1));
          st.vllm_parsers = Object.fromEntries([...kept, [o.model, pair]]);
        });
      } catch { /* state is best-effort here */ }
    }
    // Capabilities are only knowable once it is actually listening. vLLM has no /props: its own probe.
    (vllm ? probeVllmReady(gen) : probeLlamaCaps(gen)).catch(() => {});
    return { ok: true };
  } catch (exc) {
    if (spawned && !watched) {
      const c = spawned;
      // vLLM: its whole group, which may already hold children.
      if (vllm) killEngineGroup(c.pid, "SIGKILL");
      try { c.kill("SIGKILL"); } catch { /* already gone */ }
      c.stdout.cancel().catch(() => {});
      c.stderr.cancel().catch(() => {});
      c.status.catch(() => {});
      if (llama.child === c) llama.child = null;
      releaseEngineJob();
    }
    return fail(redactSecrets(String(exc)));
  }
}

/**
 * Failures that mean "this configuration will NEVER load". Restarting on these
 * is pure waste: the same flags produce the same abort every time, and the
 * restart noise buries the one line that says what is actually wrong.
 */
export const FATAL_LOAD_PATTERNS: { re: RegExp; explain: (line: string) => string; generic?: boolean; request?: boolean }[] = [
  {
    re: /mismatch between text model.*mmproj|failed to load multimodal model|wrong mmproj/i,
    explain: () =>
      "The vision encoder (mmproj) does not belong to this model, llama.cpp refused to load it. Set VISION to off in the Advanced row, or pick the mmproj that matches this model, then press Start.",
  },
  { re: /unable to load model|failed to load model(?!.*multimodal)/i, explain: () => "llama.cpp could not load this model file. It may be corrupt, or too new for this build." },
  { re: /error loading model architecture|unknown model architecture/i, explain: () => "This build of llama.cpp does not understand this model's architecture. Update llama.cpp." },
  // Deliberately narrow: llama.cpp prints non-fatal "failed to allocate" lines
  // during backend probing, and matching those made a healthy server refuse to
  // restart hours later over a warning from its own startup.
  { re: /failed to allocate compute buffers|unable to allocate backend buffer|ggml_backend_alloc_ctx_tensors_from_buft: failed/i, explain: () => "The model did not fit in memory. Lower GPU LAYERS, lower CTX, or choose a smaller model." },
  // The wording of the llama.cpp builds of September 2026 (build 11146), which none of the lines
  // above matched (v12.24). Measured on the operator's Windows VM, 1 October 2026: the 27B's
  // weights loaded, the context's memory was refused, the server exited, and PROMPIT restarted the
  // same load five times with back-off, re-reading 16 GB each time: 420 s to fail identically.
  { re: /failed to initialize the context: failed to allocate buffer for kv cache/i, explain: () => contextOomExplain() },
  // Next version: KV QUANT's K q8_0 with V q4_0, refused by a model that needs K and V cached alike (llama.cpp b11977,
  // src/llama-context.cpp: MLA models, DeepSeek 4 and 4.1). The lines after it ("failed to create context") match none above.
  { re: /model does not support different K \(.*\) and V \(.*\) cache types/i, explain: () => `This model needs K and V cached as the same type, so it refused KV QUANT's ${KV_CHOICES["q8_0/q4_0"].words}. Pick q8_0 or q4_0 under KV QUANT in the ENGINE panel, then press Start.` },
  // What the server says last on any load failure. Generic: it never replaces the specific reason
  // a line above already gave for the same failure.
  { re: /exiting due to model loading error/i, generic: true, explain: () => "llama.cpp could not load this model with these settings (\"model loading error\"). The crash log (llama-crashes.log) has the lines that say why." },
  // Not a load failure, the same kind of waste (v12.24). Measured on the Windows VM, 1 October
  // 2026: the 27B at 32k loaded, then the first request's context checkpoint (about 320 MiB of
  // system memory) was refused and the server aborted on its next batch. Windows counts what is
  // on the card against RAM + page file: 17.5 GB there left under 200 MiB of that limit. The same
  // settings do it again after every restart, each one a full reload. The engine can outlive
  // the line (it died on the NEXT request), so an answer after it lifts it: noteEngineAnswered.
  { re: /got exception: (?:bad allocation|std::bad_alloc)/i, request: true, explain: () => hostMemoryExplain() },
];

/** The fatal reason came from a request, not a load (v12.24): an engine that answers afterwards
 *  was not doomed, and a crash hours later must not be reported as this one. */
export let llamaFatalFromRequest = false;

/** Next version: who put the text engine on the kind it is on, for a Prop's swap back (the operator's card, 13 November 2026): a
 *  task with no profile may start its folder's engine again only when a profile's task made the last swap. The operator's
 *  START or RESTART, a profile's switch and a swap back each say who they are; a profile's switch that keeps the kind leaves
 *  the record as it was (it swapped nothing). "keep" (a start of the settings already loaded: a wake, a crash restart, a run
 *  unparking it) leaves it too, and one that would change the kind counts as the operator's, so a path that forgot to say
 *  never opens a swap back. With each operator's start the settings are kept per kind: what a swap back starts. Forgotten
 *  when PROMPIT restarts. */
export type EngineStartBy = "operator" | "profile" | "swapback";
let engineStartedBy: EngineStartBy | null = null;
const operatorOpts: Partial<Record<TextEngineKind, LlamaOpts>> = {};
export function engineLastStartBy(): EngineStartBy | null { return engineStartedBy; }
/** The settings the operator last started this engine kind with, or null. */
export function engineOperatorOpts(kind: TextEngineKind): LlamaOpts | null { return operatorOpts[kind] ?? null; }
/** Tests only. */
export function setEngineStartForTest(by: EngineStartBy | null, opts?: LlamaOpts | null): void {
  engineStartedBy = by;
  if (opts === null) { for (const k of Object.keys(operatorOpts) as TextEngineKind[]) delete operatorOpts[k]; }
  else if (opts) operatorOpts[engineKindOf(opts)] = opts;
}
/** Pure: the record a start of `next` leaves, `by` as the caller said it. */
export function startByAfter(by: EngineStartBy | "keep", was: EngineStartBy | null, prev: LlamaOpts | null, next: LlamaOpts): EngineStartBy | null {
  if (by === "operator" || by === "swapback") return by;
  const same = !!prev && engineKindOf(prev) === engineKindOf(next);
  if (by === "profile") return same ? (was ?? "profile") : "profile";
  return same ? was : "operator";
}

/** Next version: requests to the text engine in flight, and when one last began or ended, for the Prop idle stop
 *  (STOP IT): the engine is let go only after three minutes with nothing in flight. Begun and ended by the two places that
 *  ask the text engine (makeStreamModel, the attachment digest), each end in a finally. A count that ever stayed up would
 *  keep the engine loaded, never stop it under a request. The side engines (IMG, AUD, EMB, DCN) are not counted. */
let engineRequests = 0;
let engineUsedAt = 0;
export function engineUseBegin(): void { engineRequests++; engineUsedAt = Date.now(); }
export function engineUseEnd(): void { engineRequests = Math.max(0, engineRequests - 1); engineUsedAt = Date.now(); }
export function engineInFlight(): number { return engineRequests; }
export function engineLastUsedAt(): number { return engineUsedAt; }

/** The engine has completed a request since this load began (v12.57). */
export let llamaAnsweredThisLoad = false;

/** A request-time reason that arrived AFTER the engine had answered in this load (v12.57): what it says, for the line
 *  the supervisor prints when the crash that follows is restarted. Never fatal. */
export let llamaFailedAfterAnswer: string | null = null;

/** The engine completed a request (v12.24). Lifts a request-time fatal reason and nothing else; since v12.57 it also
 *  marks this load as one that has answered. */
export function noteEngineAnswered(): void {
  llamaAnsweredThisLoad = true;
  llamaFailedAfterAnswer = null;
  if (llamaFatal && llamaFatalFromRequest) { llamaFatal = null; llamaFatalFromRequest = false; }
}

/** The system, not the card, ran out (v12.24): why, and what to change, per platform. */
export function hostMemoryExplain(windows: boolean = IS_WIN): string {
  return `llama.cpp ran out of system memory while answering ("bad allocation"). ` +
    (windows
      ? `On Windows everything on the graphics card is also counted against the system's memory limit, RAM plus the page file, ` +
        `so a model that fits on the card can still use that limit up. Give Windows more room: a larger page file ` +
        `(System Properties, Advanced, Performance, Virtual memory) or more RAM. Or put less on the card: lower CTX or GPU LAYERS, ` +
        `or choose a smaller model file.`
      : `Close other programs or add swap, or choose a smaller model file, then press Start.`);
}

/** The last device allocation llama.cpp was refused during this load (v12.24), for the message. */
export let lastRefusedAllocMib: number | null = null;

/** A new load starts with no failure remembered (v12.24: one owner for both), and, since v12.57, unanswered. */
export function forgetLoadFailure(): void { llamaFatal = null; lastRefusedAllocMib = null; llamaAnsweredThisLoad = false; llamaFailedAfterAnswer = null; }

/** The context did not fit (v12.24): what was refused, and what to change, in that order. */
export function contextOomExplain(refusedMib: number | null = lastRefusedAllocMib, windows: boolean = IS_WIN): string {
  return `The model loaded, but its context did not fit on the GPU${refusedMib ? `: llama.cpp was refused ${refusedMib} MiB more` : ""}. ` +
    `Lower CTX, turn on KV QUANT (it halves the context's memory; it needs flash attention), turn VISION off, or choose a smaller model file.` +
    (windows ? ` On Windows about 2 GB of the card is kept by the system and cannot be used, even when it shows as free.` : "");
}

/** Set by the log pump when a fatal line goes past, consumed by superviseLlama. */
export let llamaFatal: string | null = null;

/** Device faults that mean the driver, not the model, gave out. These are what
 *  the crash-history flag groups produced on this machine before they were
 *  gated; seeing one while a gated flag is active un-verifies that group. */
export const DEVICE_FAULT_RE = /misaligned address|an illegal memory access|CUDA error|cudaDeviceSynchronize|ggml_cuda_error|device-side assert|hipErrorIllegalAddress|HSA_STATUS_ERROR/i;

/** Out of memory is not a fault either saver causes, and switching KV QUANT off would make the next
 *  load need MORE of the card (v12.67). "CUDA error: out of memory" matched DEVICE_FAULT_RE. */
export const OUT_OF_MEMORY_RE = /out of memory|cudaMalloc failed|failed to allocate/i;

/** A device fault arrived while a memory saver was on the RUNNING engine's launch line (v12.67):
 *  switch exactly those off, keep why (`saver_fault`, shown in SETTINGS until one is switched on
 *  again) and say so. Read off the launch, never the switches: a saver that was on but not passed
 *  says nothing about the fault. A crash that follows restarts without it (startLlama reads the
 *  switches). Until v12.67 this marked VERIFY ENGINE FEATURES' record "failed" instead. */
export function noteDeviceFault(line: string): void {
  if (!DEVICE_FAULT_RE.test(line) || OUT_OF_MEMORY_RE.test(line)) return;
  const active: ("kv_quant" | "cache_reuse")[] = [];
  if (llama.launch?.kvQuant) active.push("kv_quant");
  if (llama.launch?.cacheReuse) active.push("cache_reuse");
  const st = state();
  const live = active.filter((g) => (g === "kv_quant" ? kvChoiceOf(st.kv_quant) !== "f16" : st.cache_reuse));
  if (!live.length) return;
  // The child's own line, kept in the state file and broadcast: redacted like every other (§1).
  const said = redactSecrets(line.trim()).slice(0, 200);
  mutateState((m) => {
    // Next version: any compressed choice goes back to f16, KV QUANT's off.
    if (live.includes("kv_quant")) m.kv_quant = "f16";
    if (live.includes("cache_reuse")) m.cache_reuse = false;
    m.saver_fault = { at: new Date().toISOString(), line: said, off: live.slice() };
  });
  const names = live.map((g) => (g === "kv_quant" ? "KV QUANT" : "CACHE REUSE")).join(" and ");
  broadcast({
    event: "NOTICE",
    payload: `The GPU driver reported a fault (${said.slice(0, 120)}) while ${names} ${live.length === 1 ? "was" : "were"} on. ` +
      `PROMPIT switched ${live.length === 1 ? "it" : "them"} off; the next start goes without. ${saverFaultAgain(live)}`,
  });
}

/** The driver fault notice's last sentence: where to switch each saver on again. Next version: KV QUANT is in the ENGINE
 *  panel, CACHE REUSE in ⚙. Pure. */
export function saverFaultAgain(live: readonly string[]): string {
  const kv = live.includes("kv_quant"), reuse = live.includes("cache_reuse");
  if (kv && reuse) return "Switch them on again (KV QUANT in the ENGINE panel, CACHE REUSE in ⚙) to try again.";
  if (kv) return "Switch it on again in the ENGINE panel to try again.";
  return `Switch ${live.length === 1 ? "it" : "them"} on again in ⚙ to try again.`;
}

/** The engine says how much device memory is free at load; remember it so the
 *  model picker can give a "will it fit" verdict BEFORE the next load. Matches
 *  the handful of shapes llama.cpp actually prints ("free: 7043 MiB",
 *  "7043 MiB free", "free memory = 7043.00 MiB"); anything else is ignored
 *  rather than guessed at. */
export const FREE_VRAM_RE = /(?:free(?:\s+memory)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*MiB)|(?:(\d+(?:\.\d+)?)\s*MiB\s+free)/i;

export let freeVramSeenGen = -1;

export function noteFreeVram(line: string): void {
  // Once per engine start: the interesting figure is the one at load time,
  // not whatever a later allocation happens to mention.
  if (freeVramSeenGen === llama.gen) return;
  const m = FREE_VRAM_RE.exec(line);
  if (!m) return;
  const mib = Math.round(Number(m[1] ?? m[2]));
  if (!Number.isFinite(mib) || mib <= 0 || mib > 1_048_576) return;
  freeVramSeenGen = llama.gen;
  try { mutateState((st) => { st.free_vram_mib = mib; }); } catch { /* best effort */ }
}

export function rememberLoadFailure(line: string): void {
  const refused = /allocating (\d+(?:\.\d+)?) MiB on device \d+: cudaMalloc failed: out of memory/i.exec(line);
  if (refused) lastRefusedAllocMib = Math.round(Number(refused[1]));
  for (const p of FATAL_LOAD_PATTERNS) {
    if (p.re.test(line)) {
      if (p.generic && llamaFatal) return;   // the specific reason stands (v12.24)
      // v12.57: a request-time reason is fatal because the same settings fail the same way after every restart. An
      // engine that has already answered in this load was not doomed by its settings: what ran out built up DURING
      // the run (two bench runs, 14 October 2026: "bad allocation" at 15 and 24 minutes), and a restart starts that
      // over. So the crash that follows is an ordinary one, restarted under the same cap and back-off.
      if (p.request && llamaAnsweredThisLoad) { llamaFailedAfterAnswer = p.explain(line); return; }
      llamaFatal = p.explain(line);
      llamaFatalFromRequest = !!p.request;
      return;
    }
  }
}

/**
 * llama.cpp prints `unauthorized: Invalid API Key` whenever something that is
 * not PROMPIT tries to use the engine PROMPIT started and keyed.
 *
 * On its own that line reads like a PROMPIT fault — it is red, it says
 * unauthorized, and it appears seconds after pressing Start. It is the exact
 * opposite: the --api-key doing its job and keeping another program off the
 * operator's GPU. So the line never reaches the panel, and neither does any
 * commentary about it.
 */
/** When the current engine was spawned, for the ONLINE line. */
export let llamaStartedAt = 0;

/** How long to hold a burst of unused-tensor warnings before summarising it.
 *  They all arrive during one model load, so a short window collapses the
 *  burst and the next load gets its own line. */
export const UNUSED_TENSOR_ROLLUP_MS = 1_500;

/**
 * Swallow `unauthorized: Invalid API Key` and report it as a COUNT.
 *
 * Returns true when the line has been handled and must not be printed.
 *
 * These lines are llama.cpp refusing a program that is not PROMPIT — the
 * `--api-key` doing its job. Nothing is wrong, nothing needs fixing, and
 * printing each one buries every line that DOES matter. So: explain once, then
 * count, and show the running total at most once a minute.
 */
export const UNUSED_TENSOR_RE = /\bunused tensor\b.*--\s*ignoring\s*$/i;

export let unusedTensorCount = 0;

export let unusedTensorTimer: ReturnType<typeof setTimeout> | null = null;

/** True if the line was handled here and must not be printed.
 *
 *  Held for a moment rather than counted forever: they arrive in one burst at
 *  load, so a short timer collapses the burst into one line and the next load
 *  gets its own. */
export function collapseUnusedTensor(line: string): boolean {
  if (!UNUSED_TENSOR_RE.test(line)) return false;
  unusedTensorCount++;
  if (unusedTensorTimer !== null) return true;
  unusedTensorTimer = setTimeout(() => {
    const n = unusedTensorCount;
    unusedTensorCount = 0;
    unusedTensorTimer = null;
    broadcast({
      event: "LLAMA_LOG",
      severity: "info",
      is_error: false,
      payload: `[prompit] ${n} unused tensor(s) in the model were ignored. Normal: the file carries ` +
        `layers this llama.cpp build does not use.`,
    });
  }, UNUSED_TENSOR_ROLLUP_MS);
  // Never the reason PROMPIT will not exit, same as the other timers here.
  try { (unusedTensorTimer as unknown as { unref?: () => void }).unref?.(); } catch { /* not a Deno timer */ }
  return true;
}

export function explainAuthRefusal(line: string): boolean {
  if (!/unauthorized:\s*invalid api key/i.test(line)) return false;

  // Nothing is said at all. There was a rollup here first, once a minute for
  // as long as the polling continued, and then a single paragraph explaining
  // why the lines were being hidden. Both were a notice about a NON-PROBLEM
  // printed on the surface the operator reads real output from: the key doing
  // its job is not news, and explaining a silence still costs the silence.
  // (A count of them was kept for `--doctor` to report, and nothing ever read
  // it; it went in v12.38. A poller hitting the engine every second put SIXTY
  // of these a minute into the log, which is why they are swallowed at all.)
  return true;
}

/** v12.69 (B33): each engine's log pump, so its supervisor can let the last lines land before it writes the crash entry. */
const llamaDrains = new WeakMap<Deno.ChildProcess, Promise<void>>();

/** v12.69: whether `p` settled within `ms`, its timer always cleared. */
export function settledWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((r) => { t = setTimeout(() => r(false), ms); });
  return Promise.race([p.then(() => true, () => true), late]).finally(() => clearTimeout(t));
}

/** v12.69 (B33): how long a dead engine's last lines may take to arrive. Its pipes close as it exits. */
export const LLAMA_DRAIN_MS = 2_000;
/** v12.69 (B29): how long a stop waits for the engine to exit before it kills it, and then before it stops waiting. */
export const LLAMA_STOP_GRACE_MS = 10_000;
export const LLAMA_STOP_KILL_MS = 5_000;

export async function pumpLlamaLog(child: Deno.ChildProcess, src?: "strata" | "vllm"): Promise<void> {
  // llama.cpp writes EVERYTHING to stderr, including ordinary progress lines,
  // so "came from stderr" is not a severity. It prints its own level letter
  // after the timestamp — `... 8.03.552.644 I slot print_timing: ...` — and
  // that is what decides the colour. Marking healthy output as an error made a
  // perfectly good server look like a wall of failures.
  const severityOf = (line: string): "info" | "warn" | "error" => {
    // vLLM prints its level as a word first (vllmSeverity).
    if (src === "vllm") { const v = vllmSeverity(line); if (v) return v; }
    const m = /^\s*(?:\[[^\]]*\]\s*)?[\d.:]+\s+([IWEDV])\s/.exec(line);
    if (m) return m[1] === "E" ? "error" : m[1] === "W" ? "warn" : "info";
    // No level letter: fall back to the words llama.cpp actually uses. "no error" is CUDA's and HIP's word for a step
    // that worked (cudaGetErrorString(cudaSuccess)), and Pro-Strata prints it: it is not an error.
    if (/\b(error|failed|fatal|cannot|unable to)\b/i.test(line.replace(/\bno errors?\b/gi, ""))) return "error";
    if (/\b(warn|warning|deprecated)\b/i.test(line)) return "warn";
    return "info";
  };
  /* No `isErr` parameter: llama.cpp writes everything to stderr, so which
     stream a line arrived on says nothing about its severity — severityOf()
     above reads the level letter llama.cpp prints instead. It was passed at
     both call sites and consulted at neither. */
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let idx: number;
        while ((idx = buf.search(/[\r\n]/)) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
          // llama.cpp echoes its full argv, and a custom endpoint's key can end
          // up in an error line; never put a raw child line on the wire.
          if (line.trim()) {
            rememberLoadFailure(line);
            noteDeviceFault(line);
            noteFreeVram(line);
            if (llama.child === child) noteVisionLoaded(line);
            if (llama.child === child) noteCacheReuseOff(line);
            // v12.114: a Strata engine's own word on the cache it keeps; the records take it over the plan's.
            if (src === "strata" && llama.child === child) noteStrataKv(line);
            // vLLM said at load that this reasoning parser gives it no way to end the thinking: no budget for this load.
            if (src === "vllm" && llama.child === child && VLLM_BUDGET_OFF_LOG.test(line) && vllmBudgetOffGen !== llama.gen) dropVllmBudget();
            // Called ONCE, and what it handles reaches neither the screen nor
            // the crash ring. Handled ones are NOT printed: the explanation was
            // never the problem, the wall of red was. They are not REMEMBERED
            // either — a line PROMPIT has decided is not worth showing is not
            // worth one of forty crash-tail slots, and it was crowding out the
            // only lines that say why the engine died.
            if (explainAuthRefusal(line)) { llamaTailSuppressed++; continue; }
            // Benign loader chatter, collapsed to one line. Not remembered in
            // the crash ring either: it would crowd out the lines that say why
            // an engine actually died.
            if (collapseUnusedTensor(line)) { llamaTailSuppressed++; continue; }
            rememberLlamaLine(line);
            const sev = severityOf(line);
            broadcast({ event: "LLAMA_LOG", ...(src ? { src } : {}), payload: redactSecrets(line), severity: sev, is_error: sev === "error" });
          }
        }
        if (buf.length > 4096) {
          // Next version: redacted whole, and the last few characters (secretHoldBack) are carried into the next piece,
          // so a secret this read cut in two is redacted there whole, never sent in halves (vLLM leftovers).
          const red = redactSecrets(buf);
          const keep = secretHoldBack();
          if (red.length > keep) {
            const piece = red.slice(0, red.length - keep);
            const sev = severityOf(piece);
            broadcast({ event: "LLAMA_LOG", ...(src ? { src } : {}), payload: piece, severity: sev, is_error: sev === "error" });
            buf = red.slice(red.length - keep);
          } else buf = red;
        }
      }
    } catch { /* process gone */ }
    // v12.112: what is left when the stream ends (a last line with no newline, or the end held back above) goes out,
    // redacted whole; it was dropped. Nothing follows it, so there is nothing left to hold it for.
    if (buf.trim()) {
      const red = redactSecrets(buf);
      const sev = severityOf(red);
      broadcast({ event: "LLAMA_LOG", ...(src ? { src } : {}), payload: red, severity: sev, is_error: sev === "error" });
    }
  };
  const drained = Promise.all([pump(child.stdout), pump(child.stderr)]).then(() => {}, () => {});
  llamaDrains.set(child, drained);
  await drained;
}

/** v12.73: the RECENT LOADS entry of a load that never answered, PURE. Taken where PROMPIT stops trying (a fatal line,
 *  or the restart cap), so a start that crashed five times is one entry, not five. */
export function failedLoadEntry(o: LlamaOpts, ms: number, why: string, at = new Date()): EngineLoad {
  return {
    at: at.toISOString(), model: o.model, ms: Math.max(1, Math.round(ms)), ctx: o.ctx, n_ctx: 0, ngl: o.ngl,
    load: loadModeOf(o), flash: !!o.flashAttn, decoding: String(o.decoding || "plain"), vision: !!o.mmproj, draft: o.draft ?? null,
    threads: o.threads, failed: redactSecrets(why).slice(0, 300),
    ...(engineKindOf(o) !== "llama" ? { engine: engineKindOf(o) as "strata" | "vllm" } : {}),
  };
}
function recordFailedLoad(o: LlamaOpts, startedAt: number, why: string): void {
  // Only a load that never answered: a crash after it had answered is a crash, and its load is already recorded.
  if (llamaAnsweredThisLoad) return;
  const entry = failedLoadEntry(o, Date.now() - startedAt, why);
  try { mutateState((st) => { st.engine_loads = [entry, ...(st.engine_loads ?? [])].slice(0, ENGINE_LOADS_MAX); }); } catch { /* a read-only state keeps none */ }
}

/** Auto-restart after a crash, exactly as the operator's own launcher did — but
 *  visibly, so a mid-conversation crash never looks like the model went quiet. */
export async function superviseLlama(child: Deno.ChildProcess, o: LlamaOpts, gen: number, startedAt = Date.now()): Promise<void> {
  let status: Deno.CommandStatus | null = null;
  try {
    status = await child.status;
    // vLLM: its program has exited (a crash, or a stop); the processes it started may not have, and they hold the card.
    // Its group is ended before anything else, so a crash restart never loads beside them.
    if (engineKindOf(o) === "vllm") killEngineGroup(child.pid, "SIGKILL");
  } catch (exc) {
    // vLLM: whatever its program started goes with it.
    if (engineKindOf(o) === "vllm") killEngineGroup(child.pid, "SIGKILL");
    // `status` rejecting used to leave llama.child pointing at a dead process,
    // which made Start say "already running" forever.
    if (llama.gen === gen && llama.child === child) {
      llama.child = null;
      strataBatchSlots = 1;
      llama.effortTop = "high";   // v12.55: the model is gone, and its word for the top level with it
      llama.keepsThinking = false;
      llama.effortLevels = null;
      releaseEngineJob();
      llama.starting = false;
      llama.lastError = redactSecrets(String(exc));
      broadcastLlama();
    }
    return;
  }
  // v12.69 (B33): the engine's last lines are the crash entry's whole point, and they were read the moment the exit
  // was seen, often before the log pump had them. Bounded; done while llama.child still names this engine, so no new
  // start can clear the tail in the meantime.
  {
    const drained = llamaDrains.get(child);
    if (drained) await settledWithin(drained, LLAMA_DRAIN_MS);
  }
  if (llama.gen !== gen || llama.child !== child) return; // superseded
  llama.child = null;
  strataBatchSlots = 1;
  llama.effortTop = "high";   // v12.55: the model is gone, and its word for the top level with it
  llama.keepsThinking = false;
  llama.effortLevels = null;
  releaseEngineJob();
  llama.starting = false;
  llama.lastExit = status.code;
  // v12.75 (review g2 E2): the exit has been SEEN, so its number is not an orphan's any more (a restart writes its own).
  forgetEnginePid(child.pid);

  if (llama.stopping) {
    llama.stopping = false;
    llama.restarts = 0;
    broadcastLlama();
    return;
  }

  // The exit code ALONE is what made twenty entries in this file useless.
  // 0xC0000409 is the generic __fastfail code: it means abort() was called and
  // nothing more. What the engine printed just before dying is the only thing
  // that says which abort it was, so it goes in the same entry.
  const tail = llamaTail.slice(-LLAMA_TAIL_KEEP);
  const line =
    `[${new Date().toISOString()}] ${engineProgramWord(o)} exited (code ${status.code}), model: ${o.model}\n` +
    (tail.length
      ? `  --- last ${tail.length} line(s) from the engine before it died ---\n` +
        tail.map((l) => `  | ${l}`).join("\n") + `\n  --- end ---\n`
      : `  (the engine printed nothing before dying)\n`) +
    (llamaTailSuppressed
      ? `  (${llamaTailSuppressed} "Invalid API Key" line(s) from another program were hidden and are not listed above)\n`
      : ``);
  try { rotateLogIfOver(LLAMA_CRASH_LOG, LLAMA_CRASH_LOG_MAX_BYTES); Deno.writeTextFileSync(LLAMA_CRASH_LOG, redactSecrets(line), { append: true }); } catch { /* best effort */ }
  // v12.57: it ran out of memory in the middle of a run, after answering in this load (rememberLoadFailure). Taken
  // here, once: the restart below starts a load that has its own.
  const afterAnswer = llamaFailedAfterAnswer;
  llamaFailedAfterAnswer = null;
  appendAlert("engine-crash", "", `${engineProgramWord(o)} exited (code ${status.code}), restart ${llama.restarts}/${LLAMA_MAX_RESTARTS}` +
    (afterAnswer ? "; it ran out of memory after answering in this load" : ""), "warn");
  // The next launch is a new incident with its own last words.
  llamaTail.length = 0;
  llamaTailSuppressed = 0;

  // A process that ran for a while and then died is a fresh incident, not part
  // of a crash loop. v12.75 (review): "ran" is since it ANSWERED ready (markEngineUp), never since the spawn: a load
  // longer than LLAMA_HEALTHY_MS (54 to 74 s measured for a large model) that then died reset the streak every time, so
  // the cap never came.
  const upAt = engineUp && engineUp.gen === gen ? engineUp.at : null;
  if (upAt !== null && Date.now() - upAt > LLAMA_HEALTHY_MS) llama.restarts = 0;
  // A configuration error will fail identically every time. Do not spend five
  // restarts proving it — say what is wrong and stop.
  if (llamaFatal) {
    llama.gaveUp = true;
    llama.lastError = llamaFatal;
    llama.restarts = 0;
    recordFailedLoad(o, startedAt, llamaFatal);
    // `will_restart` is stated, not implied. `restarts: 0` here means "the
    // streak was reset because we are giving up", and the UI read that as
    // "restart number 1 is coming" — announcing a restart that would never
    // happen, on the one crash where the operator has to intervene.
    broadcast({
      event: "LLAMA_CRASH",
      payload: { code: status.code, model: o.model, restarts: 0, fatal: llamaFatal, will_restart: false, delay_ms: 0, max_restarts: LLAMA_MAX_RESTARTS },
    });
    broadcastLlama();
    llamaFatal = null;
    return;
  }
  if (afterAnswer) {
    broadcast({ event: "LLAMA_LOG", severity: "warn", is_error: false,
      payload: `[prompit] ${afterAnswer} It had answered before in this load, so it is restarted like any crash, and a Pump or Prop run waits for it and repeats its step.` });
  }

  llama.restarts++;
  // What happens next is decided BEFORE it is announced.
  //
  // This used to broadcast first and decide afterwards, which left the browser
  // to work out both facts for itself: it carried its own copy of the back-off
  // formula and its own copy of the cap, and either one drifting from the
  // constants here would have made the message quietly wrong with nothing to
  // catch it. Send the numbers that were actually used.
  const { willRestart, delayMs: delay } = crashPlan(llama.restarts);
  broadcast({
    event: "LLAMA_CRASH",
    payload: {
      code: status.code, model: o.model, restarts: llama.restarts, fatal: null,
      will_restart: willRestart, delay_ms: delay, max_restarts: LLAMA_MAX_RESTARTS,
    },
  });

  if (!willRestart) {
    // A model that cannot load crashes in a second, every time. Spinning on it
    // burns the machine and buries the real error under restart noise.
    llama.gaveUp = true;
    llama.lastError = `${engineProgramWord(o)} crashed ${llama.restarts} times in a row (last exit code ${status.code}). Automatic restart is off, check the model and settings, then press Start.`;
    recordFailedLoad(o, startedAt, `crashed ${llama.restarts} times in a row (last exit code ${status.code})`);
    broadcastLlama();
    return;
  }
  broadcastLlama();

  await new Promise<void>((r) => {
    // The resolver is stored as well as the handle: Stop clears the timer, and
    // without a way to settle the promise this frame (and the process handle it
    // closes over) would be retained for the lifetime of the server.
    llama.restartWake = r;
    llama.restartTimer = setTimeout(() => { llama.restartTimer = null; llama.restartWake = null; r(); }, delay);
  });
  if (llama.gen !== gen) return;      // Stop, or a manual Start, happened
  if (llama.child || llama.starting) return;
  const keep = llama.restarts;
  // Marked as the supervisor's own, so STOP ALL ends this load whatever its answer (crashRestartHeld).
  const res = await startLlama(o, { auto: true });
  // startLlama resets nothing on success, but the counter must survive it so a
  // crash loop is still counted across restarts.
  llama.restarts = keep;
  if (!res.ok) { llama.lastError = res.error ?? null; broadcastLlama(); }
}

/** Crash recovery holds the engine: a restart waiting its back-off, or the supervisor's own reload still loading. STOP
 *  ALL ends either whatever its "Stop the engine too?" answer. A start anyone asked for is not this, even one made during
 *  the back-off (its timer is still set then, and that start is loading or running). */
export function crashRestartHeld(): boolean {
  if (llama.restartTimer !== null && !llama.child && !llama.starting) return true;
  return llama.autoReload && llama.starting;
}

export async function stopLlama(reason: "operator" | "idle" | "restart" = "operator"): Promise<void> {
  // Only a deliberate STOP blocks the auto-restart. A Prop putting the engine
  // to sleep is not a refusal to run one, and a restart is about to start one.
  llama.stoppedByOperator = reason === "operator";
  // Bump first: this invalidates any supervisor, caps probe, or pending
  // restart, so Stop is not a no-op during the back-off window.
  llama.gen++;
  if (llama.restartTimer !== null) { clearTimeout(llama.restartTimer); llama.restartTimer = null; }
  if (llama.restartWake) { const wake = llama.restartWake; llama.restartWake = null; wake(); }
  const child = llama.child;
  llama.child = null;
  strataBatchSlots = 1;
  llama.starting = false;
  llama.autoReload = false;
  llama.restarts = 0;
  llama.gaveUp = false;
  llamaFatal = null;
  // Forget what the OLD server told us. A remembered 32k context was being
  // used to size requests against whatever the operator started next — often a
  // 4k server — and every message then failed with an unexplained HTTP error.
  llama.caps = { vision: false, thinking: false, thinkingSeen: false, nCtx: 0, tools: false };
  // v12.55: and the old model's name for its top effort level. With nothing loaded the word is
  // "high" again, so it cannot be sent to whatever answers on this port next.
  llama.effortTop = "high";
  llama.keepsThinking = false;
  llama.effortLevels = null;
  llama.keyed = false;
  extCtxProbedAt = 0;
  if (!child) { broadcastLlama(); return; }
  llama.stopping = true;
  // Strata: its engine is the front end's child. Read before the signal, while the front end still has it.
  const strata = engineKindOf(llama.opts) === "strata";
  const strataKids = strata ? await strataChildPids(child.pid) : [];
  // vLLM: the signal goes to its whole process group, so every process it started is told at once, loaded or loading.
  const vllm = engineKindOf(llama.opts) === "vllm";
  if (vllm) killEngineGroup(child.pid, "SIGTERM");
  try { child.kill(); } catch { /* already gone */ }
  // BOUNDED (v12.69, B29). This waited on the exit for as long as it took, and an engine that ignored the signal (a
  // driver call that does not return) held every later Start at "still stopping" for good. A grace period, then a
  // kill that cannot be ignored, then PROMPIT stops waiting and says so.
  let exited = true;
  if (!await settledWithin(child.status, strata ? STRATA_STOP_GRACE_MS : LLAMA_STOP_GRACE_MS)) {
    if (vllm) killEngineGroup(child.pid, "SIGKILL");
    try { child.kill("SIGKILL"); } catch { /* gone, or a platform without it */ }
    if (!await settledWithin(child.status, LLAMA_STOP_KILL_MS)) {
      exited = false;
      broadcast({ event: "NOTICE", payload: `${engineProgramWord(llama.opts)} (pid ${child.pid}) did not exit after it was killed. PROMPIT has stopped waiting for it; if port ${llamaPort()} stays busy, end that process yourself.` });
    }
  }
  // vLLM: a process of its group that outlived its program is ended too (the supervisor does the same when it sees the exit).
  if (vllm) killEngineGroup(child.pid, "SIGKILL");
  // Strata: an engine that outlived its front end is ended too, and said.
  if (strataKids.length) {
    const ended = await endStrataLeftovers(strataKids, strataSweepEngine()).catch(() => [] as number[]);
    if (ended.length) broadcast({ event: "NOTICE", payload: `Pro-Strata's engine (pid ${ended.join(", ")}) was still running after its front end stopped; PROMPIT ended it.` });
  }
  // v12.75 (review g2 E2): the exit is confirmed, so its number is dropped. An engine that would not die keeps its record:
  // it IS the orphan that END ORPHANED ENGINE is for.
  if (exited) forgetEnginePid(child.pid);
  // KILL_ON_JOB_CLOSE: whatever the engine left behind goes with the lease.
  releaseEngineJob();
  llama.stopping = false;
  broadcastLlama();
}

/**
 * Ask the running server what it can do, rather than guessing from a filename.
 * /props exposes the chat template (thinking support) and the loaded context
 * size; /v1/models reports the multimodal capability.
 */
/**
 * Ask whatever is listening on 8080 how big its context is, even if PROMPIT did
 * not start it. Without this, `nCtx` stays 0 for an externally-launched
 * llama-server, "unknown" is treated as "unlimited", and nothing is ever
 * trimmed — on a 16k model that means every request runs off the end.
 */
export let extCtxProbedAt = 0;

/** Said once, not every 60 seconds. */
export let extCtxUnauthorised = false;

export const EXT_CTX_RETRY_MS = 60_000;

/**
 * Does this MODEL's chat template actually read `reasoning_effort`?
 *
 * Two sources, in order of authority:
 *   1. `chat_template_caps.supports_reasoning_effort` — llama.cpp renders the
 *      template with the variable bound and records whether it was read. That
 *      is a fact, not a guess, and it is the answer whenever the build reports
 *      it.
 *   2. The template text. Older builds serve `chat_template` but no caps
 *      object, and a template that never mentions the name cannot be reading
 *      it. `reasoning_strength` counts too: llama.cpp binds both names to the
 *      same value, so a template using either is controllable.
 *
 * Unknown is reported as FALSE, which dims the control rather than hiding it —
 * the same treatment `thinking` gets, and for the same reason: guessing "not
 * supported" and locking the operator out is how the old THINKING control came
 * to be unusable on a model that was actively streaming reasoning.
 */
export function templateReadsEffort(props: unknown): boolean {
  const p = (props && typeof props === "object") ? props as Record<string, unknown> : {};
  const caps = (p.chat_template_caps && typeof p.chat_template_caps === "object")
    ? p.chat_template_caps as Record<string, unknown>
    : null;
  if (caps && typeof caps.supports_reasoning_effort === "boolean") return caps.supports_reasoning_effort;
  return /reasoning_effort|reasoning_strength/.test(String(p.chat_template ?? ""));
}

/** Next version: does this model's template render earlier thinking when it is sent back? Only llama.cpp's own answer
 *  counts (`chat_template_caps.supports_preserve_reasoning`, b11945 and b11977): it runs the template to find out, and a
 *  word in the template's text would be a guess. No answer: false, so KEEP THINKING sends nothing it cannot use. */
export function templateKeepsThinking(props: unknown): boolean {
  const p = (props && typeof props === "object") ? props as Record<string, unknown> : {};
  const caps = (p.chat_template_caps && typeof p.chat_template_caps === "object") ? p.chat_template_caps as Record<string, unknown> : null;
  return caps?.supports_preserve_reasoning === true;
}

/** The name a model's template gives its HIGHEST effort level (v12.55). */
export type EffortTop = "high" | "xhigh";

/**
 * Which word is this model's top effort level: "high" or "xhigh"?
 *
 * Read from the template's own text, the one place it is written down: a
 * template that reads `reasoning_effort` and holds the quoted level 'xhigh' has
 * xhigh as its top. Measured on the real engine (b11146, /apply-template), not
 * inferred:
 *   - Qwen3.8 27B (all four quantisations carry one template): `high` and
 *     `xhigh` render the SAME prompt, because the template rewrites high to
 *     xhigh; anything it does not list raises. Sending xhigh there changes the
 *     word, not the thinking.
 *   - a template of the same family WITHOUT that rewrite accepts xhigh, medium
 *     and low only: `high` is HTTP 500 on every request. There, xhigh is the
 *     only top level that works at all.
 * So on both, the word to send for THINKING's top step is xhigh.
 *
 * "high" whenever that cannot be shown: no template text in /props (an older
 * build), a template that does not read the setting, or one that never names
 * xhigh. That is today's behaviour, unchanged. Known limit, stated: a template
 * with high AND xhigh as two different levels would lose plain high here; none
 * has been seen. Pure.
 */
export function templateTopEffort(props: unknown): EffortTop {
  if (!templateReadsEffort(props)) return "high";
  const p = (props && typeof props === "object") ? props as Record<string, unknown> : {};
  return /(['"])xhigh\1/.test(String(p.chat_template ?? "")) ? "xhigh" : "high";
}

/** llama.cpp's candidate effort levels, lowest to highest (common/jinja/caps.cpp, b12611): the only names ever taken from
 *  /props, and the order its list is read in. */
export const ENGINE_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EngineEffortLevel = typeof ENGINE_EFFORT_LEVELS[number];

/**
 * The effort levels this model's template has (next version), from llama.cpp's own answer:
 * `chat_template_caps.reasoning_effort_levels` (b12611 and newer). llama.cpp renders the template with each candidate
 * level, keeps the ones that render differently, folds aliases into the highest name, and lists the ones the template
 * raises on in `reasoning_effort_rejected`. Only llama.cpp's own candidate names are kept, in its candidate order (lowest
 * first), and a name it also lists as rejected is dropped. Null when there is no list or nothing in it is kept (an older
 * build, Pro-Strata, vLLM, a template that does not read the setting): then everything goes by `templateTopEffort`, as
 * before. Pure.
 */
export function templateEffortLevels(props: unknown): EngineEffortLevel[] | null {
  const p = (props && typeof props === "object") ? props as Record<string, unknown> : {};
  const caps = (p.chat_template_caps && typeof p.chat_template_caps === "object") ? p.chat_template_caps as Record<string, unknown> : null;
  const listed = caps && Array.isArray(caps.reasoning_effort_levels) ? caps.reasoning_effort_levels as unknown[] : null;
  if (!listed) return null;
  const rejected = Array.isArray(caps?.reasoning_effort_rejected) ? caps.reasoning_effort_rejected as unknown[] : [];
  const kept = ENGINE_EFFORT_LEVELS.filter((l) => listed.includes(l) && !rejected.includes(l));
  return kept.length ? kept : null;
}

/** The THINKING step each level of a model belongs to: minimal is only ever a model's lowest, max only its top. */
const EFFORT_STEP_OF: Record<EngineEffortLevel, ReasoningEffort> = { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };

/** How a stored THINKING step goes out to a model whose levels are known (next version; `levels` from
 *  templateEffortLevels, never empty). `word` is always "none" or a listed level, so a level the template refuses is
 *  never sent:
 *   - OFF: "none", as before.
 *   - XHIGH: the model's top level.
 *   - HIGH: its own high where it has one; where it has none but a higher level, that top level held to HIGH's share
 *     (`capped`, v12.58's HIGH); otherwise its top.
 *   - LOW, MEDIUM: the level itself where listed, else the nearest listed level above it, else the nearest below.
 *  `top`: the word is the model's top level with nothing held back. Pure. */
export function effortForLevels(level: ReasoningEffort, levels: readonly EngineEffortLevel[]): { word: "none" | EngineEffortLevel; capped: boolean; top: boolean } {
  const top = levels[levels.length - 1];
  const rank = (l: EngineEffortLevel) => ENGINE_EFFORT_LEVELS.indexOf(l);
  if (level === "none") return { word: "none", capped: false, top: false };
  if (level === "xhigh") return { word: top, capped: false, top: true };
  if (level === "high" && !levels.includes("high") && rank(top) > rank("high")) return { word: top, capped: true, top: false };
  const own: EngineEffortLevel = level;
  const word = levels.includes(own) ? own : (levels.find((l) => rank(l) > rank(own)) ?? top);
  return { word, capped: false, top: word === top };
}

/** THINKING's steps on a model whose levels are known (next version): what each is sent as, and whether the menu offers
 *  it. Offered: OFF, each step that owns the level it is sent as, and HIGH where it is the top level held lower. Pure. */
export function effortSteps(levels: readonly EngineEffortLevel[]): Record<ReasoningEffort, { word: "none" | EngineEffortLevel; shown: boolean }> {
  const out = {} as Record<ReasoningEffort, { word: "none" | EngineEffortLevel; shown: boolean }>;
  for (const step of REASONING_EFFORTS) {
    const c = effortForLevels(step, levels);
    out[step] = { word: c.word, shown: c.word === "none" || EFFORT_STEP_OF[c.word] === step || c.capped };
  }
  return out;
}

export async function probeExternalCtx(): Promise<void> {
  if (llama.caps.nCtx > 0 || llama.child) return;
  // vLLM has no /props; an engine PROMPIT did not start is asked as llama.cpp is, and a vLLM one is not asked at all.
  if (engineKindOf(llama.opts ?? state().llama_opts) === "vllm") return;
  // Negative caching: without it, something that listens on 8080 but never
  // answers /props would add the full timeout to EVERY message, forever.
  const now = Date.now();
  if (now - extCtxProbedAt < EXT_CTX_RETRY_MS) return;
  extCtxProbedAt = now;
  try {
    const ctl = AbortController ? new AbortController() : null;
    const t = setTimeout(() => ctl?.abort(), 1500);
    try {
      // Same headers as every other call to the engine. They are empty unless
      // PROMPIT started and keyed this server — which is correct, and matters if
      // the guard above ever changes: an unkeyed call to a keyed engine is a
      // 401, and the catch below would swallow it silently.
      const r = await fetch(`${llamaBase()}/props`, { headers: llamaAuthHeaders(), signal: ctl?.signal });
      // A REFUSAL is not "nothing is there". Something is answering on this
      // port and will not talk to PROMPIT, and the operator needs to know: with
      // n_ctx unknown, AUTO handoff, the reply budget and the effort warning
      // are all flying blind, and nothing on screen would say why.
      if (r.status === 401 || r.status === 403) {
        if (!extCtxUnauthorised) {
          extCtxUnauthorised = true;
          console.error(`[prompit] the server on port ${llamaPort()} refused PROMPIT (${r.status}).`);
          broadcast({
            event: "NOTICE",
            payload: `Something is already listening on port ${llamaPort()} and it refuses PROMPIT: it was started with an --api-key PROMPIT does not have. PROMPIT cannot read its context size, so AUTO handoff and the reply-budget figures are guesses until this is resolved. Either stop that server and let PROMPIT start its own, or point ENGINE PORT at a free port.`,
          });
        }
        return;
      }
      const props = await r.json();
      const nCtx = Number(props?.default_generation_settings?.n_ctx ?? props?.n_ctx ?? 0) || 0;
      if (nCtx > 0) {
        extCtxUnauthorised = false;
        llama.caps = { ...llama.caps, nCtx, thinking: /<think>|reasoning/i.test(String(props?.chat_template ?? "")) || llama.caps.thinking || llama.caps.thinkingSeen };
        // An engine PROMPIT did not start still has a template, and the operator
        // still needs to know whether THINKING will do anything against it.
        llama.hasReasoningEffort = templateReadsEffort(props);
        llama.effortTop = templateTopEffort(props);
        llama.keepsThinking = templateKeepsThinking(props);
        llama.effortLevels = templateEffortLevels(props);
        broadcastLlama();
      }
    } finally { clearTimeout(t); }
  } catch { /* nothing there, or it does not answer /props */ }
}

/** How long a live engine may keep loading before PROMPIT says it did not come up
 *  (v12.15). Measured: a 6.7 GB model took 58 s from the VM's disk, where the old
 *  40 x 750 ms (30 s) gave up first; a larger model or a slower disk takes longer.
 *  Only a process that is still alive is waited for; one that exits is the
 *  supervisor's, at once. */
export const LLAMA_LOAD_TIMEOUT_MS = 10 * 60_000;
/** After this long with no answer at all (nothing listening), say so once, without
 *  giving up: it may still be loading, or listening on another port. */
export const LLAMA_SILENT_NOTICE_MS = 30_000;

/** Is this /props answer the loaded engine, or llama.cpp saying it is not ready yet?
 *  Current builds listen before the model is loaded and answer 503
 *  {"error":{"message":"Loading model"}} (measured, b11205); taking that body as the
 *  answer read the context as 0 and the template as empty, for good. Pure. */
export function propsReady(status: number, body: unknown): boolean {
  if (status < 200 || status >= 300) return false;
  if (!body || typeof body !== "object") return false;
  return !("error" in (body as Record<string, unknown>));
}

/** v12.75 (review): when the engine of generation `gen` first answered ready, for the crash streak (superviseLlama). */
let engineUp: { gen: number; at: number } | null = null;
export function markEngineUp(gen: number, at = Date.now()): void { engineUp = { gen, at }; }

export async function probeLlamaCaps(gen: number): Promise<void> {
  const base = llamaBase();
  const t0 = Date.now();
  let answered = false;
  let saidSilent = false;
  while (Date.now() - t0 < LLAMA_LOAD_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 750));
    if (llama.gen !== gen || !llama.child) return;
    if (!answered && !saidSilent && Date.now() - t0 >= LLAMA_SILENT_NOTICE_MS) {
      saidSilent = true;
      broadcast({ event: "NOTICE", payload: `${engineProgramWord(llama.opts)} has not answered on port ${llamaPort()} for ${LLAMA_SILENT_NOTICE_MS / 1000} s. It may still be loading a large model; PROMPIT keeps waiting while it runs. If it is listening on a DIFFERENT port (llama.cpp is changing its default from 8080 to 9931), set ENGINE PORT to match.` });
    }
    try {
      const res = await fetch(`${base}/props`, { headers: llamaAuthHeaders(), signal: AbortSignal.timeout(5_000) });
      answered = true;
      const props = await res.json().catch(() => null);
      // Still loading: keep waiting, and take nothing from it (v12.15).
      if (!propsReady(res.status, props)) continue;
      const tmpl = String(props?.chat_template ?? "");
      const nCtx = Number(props?.default_generation_settings?.n_ctx ?? props?.n_ctx ?? 0) || 0;
      const totalSlots = Number(props?.total_slots ?? 0);
      let vision = false;
      try {
        // v12.69 (B31): the same five seconds /props gets. Without one, an engine that accepted the connection and
        // never answered held this probe, and the capabilities it sets, for good.
        const models = await fetch(`${base}/v1/models`, { headers: llamaAuthHeaders(), signal: AbortSignal.timeout(5_000) }).then((r) => r.json());
        const blob = JSON.stringify(models ?? {});
        vision = /"(multimodal|vision)"\s*:\s*true/i.test(blob) || /"modalities"[^}]*image/i.test(blob);
      } catch { /* older build without the field */ }
      // v12.75 (review g2 E6): the two fetches above are awaits, and a Stop (or a Stop and another Start) can come in them.
      // Checked only before the first of them before, so the stopped engine's context and template were written over the
      // reset that Stop had just made, its settings were saved as the ones that loaded, and its answer ended a start that
      // was not its own. Nothing below is committed for an engine that is no longer the current one.
      if (llama.gen !== gen || !llama.child) return;
      llama.caps = {
        // OR'd with what has actually been seen. Recomputing this from the
        // template alone would throw away the one piece of hard evidence.
        thinking: /<think>|thinking|reasoning_content|reasoning/i.test(tmpl) || llama.caps.thinkingSeen,
        thinkingSeen: llama.caps.thinkingSeen,
        vision: vision || !!llama.opts?.mmproj,
        nCtx,
        // The template must mention `tools` and the server must be running
        // the jinja renderer; without both, llama.cpp never emits tool_calls
        // and the schemas would be dead weight in every request.
        tools: /\btools\b/.test(tmpl) && hasFlag("--jinja"),
      };
      llama.hasReasoningEffort = templateReadsEffort(props);
      llama.effortTop = templateTopEffort(props);
      llama.keepsThinking = templateKeepsThinking(props);
      llama.effortLevels = templateEffortLevels(props);
      if (engineKindOf(llama.opts) === "strata" && Number.isInteger(totalSlots) && totalSlots >= 1 && totalSlots <= 32) {
        strataBatchSlots = totalSlots;
      }
      llama.starting = false;
      markEngineUp(gen);
      // It answered, so nothing logged during load was fatal after all. A
      // remembered warning line (llama.cpp prints non-fatal allocation
      // failures) would otherwise suppress a legitimate restart hours later.
      llamaFatal = null;
      // It came up and answered: only now is this configuration worth
      // remembering for the next launch. Persisting it at click time meant a
      // model that cannot load was auto-started on every future launch.
      if (llama.opts) { const o = llama.opts; mutateState((st) => { st.llama_opts = o; }); }
      // What this configuration ACTUALLY cost the card, measured once here for both records below. The
      // estimate beside the sliders is arithmetic over a model's declared shape, which overstates for
      // sliding-window attention and understates while llama.cpp is still allocating lazily; this is the
      // measurement that replaces it. Taken from the drop in free memory since just before the spawn,
      // because per-process VRAM is reported as N/A by nvidia-smi on Windows. v12.67: that drop stops at a
      // full card, so on Windows the engine's own counters say what the driver put in system RAM.
      // The load's time is taken at this answer, before the reads below (v12.67: the counters start PowerShell).
      const loadedMs = llamaStartedAt ? Math.max(1, Date.now() - llamaStartedAt) : 0;
      let freeAfter: number | null = null;
      let gpuMem: { dedicatedMib: number; sharedMib: number } | null = null;
      if (llama.opts && llamaFreeBeforeStart !== null) {
        invalidateVramCache();
        freeAfter = await queryFreeVramMib();
        if (llama.child) gpuMem = await readGpuProcessMemory(llama.child.pid).catch(() => null);
        // v12.67: a STOP, or a STOP and another START, during the reads: these figures, the records and
        // the ONLINE line are not this engine's any more. Before v12.67 one 3-second read sat here unguarded.
        if (llama.gen !== gen || !llama.child) return;
      }
      const spilled = loadSpilled(gpuMem?.sharedMib ?? null, freeAfter);
      // v12.34: this load, timed from the spawn to this answer, with what it loaded with: the last eight are
      // kept, so a setting that loaded fast once can be found again.
      if (llama.opts && llamaStartedAt) {
        const o = llama.opts;
        const entry: EngineLoad = {
          at: new Date().toISOString(), model: o.model, ms: loadedMs, ctx: o.ctx, n_ctx: nCtx, ngl: o.ngl,
          // v12.66: the decoding the launch line passed, so an MTP that could not run is recorded as the Plain it was.
          load: loadModeOf(o), flash: !!o.flashAttn, decoding: llama.launch?.decoding ?? String(o.decoding || "plain"), vision: !!o.mmproj, draft: o.draft ?? null, threads: o.threads,
          // v12.56: what a stored "auto" was really started as, when PROMPIT chose for it.
          ...(llama.autoLoad ? { picked: llama.autoLoad } : {}),
          // v12.67: the cache the launch line asked for, where the encoder ran, and what spilled, so RECENT LOADS says what ran.
          // Next version: one of KV QUANT's four choices, as the line passed it.
          ...(llama.launch && !llama.launch.kvUnknown ? { kv: llama.launch.kv } : {}),
          ...(llama.launch?.visionCpu ? { vision_cpu: true } : {}),
          ...(gpuMem ? { shared_mib: gpuMem.sharedMib } : {}),
          ...(spilled ? { spilled: true } : {}),
          // v12.69 (W2): the working buffer the launch line passed.
          ...(llama.launch?.ubatch ? { ubatch: llama.launch.ubatch } : {}),
          ...(engineKindOf(o) === "strata" ? { engine: "strata" as const } : {}),
          // v12.103: its cache and decoding are the plan's (strataPlan), not llama.cpp's reading of a Strata line.
          ...(engineKindOf(o) === "strata" && llama.launch && !llama.launch.kvUnknown ? { strata_plan: true as const } : {}),
          // DFlash: the drafter's kind, as the launch line passed it.
          ...(llama.launch?.drafter ? { drafter: llama.launch.drafter } : {}),
        };
        try { mutateState((st) => { st.engine_loads = [entry, ...(st.engine_loads ?? [])].slice(0, ENGINE_LOADS_MAX); }); } catch { /* a read-only state keeps none */ }
      }
      // Not for Strata: what it cost is not what llama.cpp would cost for the same file, and these figures are what the
      // fit line estimates llama.cpp's next load by.
      if (llama.opts && llamaFreeBeforeStart !== null && engineKindOf(llama.opts) !== "strata") {
        const o = llama.opts;
        if (freeAfter !== null && llamaFreeBeforeStart > freeAfter) {
          const usedMib = Math.round(llamaFreeBeforeStart - freeAfter);
          try {
            // v12.66: kept apart for an MTP load (lastFitFor), read off the launch line. v12.67: and the
            // cache, the vision file and where its encoder ran, so no setting borrows another's figure.
            const l = llama.launch;
            const mtp = l?.decoding === "mtp";
            mutateState((st) => {
              st.last_fit = {
                model: o.model, ctx: o.ctx, ngl: o.ngl, usedMib, ...(mtp ? { mtp: true } : {}),
                kv: l?.kv ?? "f16", ...(o.mmproj ? { mmproj: o.mmproj } : {}), ...(l?.visionCpu ? { visionCpu: true } : {}),
                ...(gpuMem ? { sharedMib: gpuMem.sharedMib } : {}), ...(spilled ? { spilled: true } : {}),
                // v12.69 (W2): halved because these settings spilled before, so the next start keeps it (ubatchPick).
                ...(l?.ubatch === 256 && llama.ubatchWhy === "spill" ? { smallBatch: true } : {}),
              };
            });
          } catch { /* read-only state: the estimate simply stays an estimate */ }
        }
        llamaFreeBeforeStart = null;
      }
      // v12.67: a spill is said, never left for the measured line to call "fits".
      if (spilled && gpuMem && llama.opts) broadcast({ event: "NOTICE", payload: spillNote(gpuMem.sharedMib, llama.opts, llama.launch) });
      // The engine answering /props IS the online moment: it is the same fact
      // the indicator turns green on, read from the same call, so the two
      // cannot disagree. Said only for an engine PROMPIT started — claiming to
      // have brought up something that was already there would be a lie, and
      // this is the one line in the log that has to be trusted.
      //
      // It carries the three things anyone checks after a start: which model
      // loaded, the context llama.cpp actually reported (not the one asked
      // for), and how long it took.
      {
        const secs = loadedMs ? (loadedMs / 1000).toFixed(1) + "s" : "";
        const model = llama.opts?.model ? llama.opts.model.split(/[\\/]/).pop() : "";
        const slotsNote = engineKindOf(llama.opts) === "strata" && strataBatchSlots >= 2 ? `, ${strataBatchSlots} parallel slots` : "";
        broadcast({
          event: "LLAMA_LOG",
          severity: "info",
          is_error: false,
          payload: "[prompit] LLAMA SERVER ONLINE" +
            (model ? " — " + model : "") +
            (nCtx ? ", " + nCtx.toLocaleString("en-US") + " token context" : "") +
            slotsNote +
            (secs ? ", loaded in " + secs : ""),
        });
      }
      broadcastLlama();
      return;
    } catch { /* not listening yet */ }
  }
  if (llama.gen !== gen) return;
  llama.starting = false;
  const who = engineKindOf(llama.opts) === "strata" ? "Pro-Strata" : "llama-server";
  llama.lastError = answered
    ? `${who} was still loading after ${LLAMA_LOAD_TIMEOUT_MS / 60_000} minutes (it answered, but never as ready). Check the log below.`
    : `${who} did not answer on port ${llamaPort()} within ${LLAMA_LOAD_TIMEOUT_MS / 60_000} minutes. It may have failed, check the log below, or it may be listening on a DIFFERENT port.`
      + (who === "llama-server" ? " llama.cpp is changing its default from 8080 to 9931; if you have just updated it, set ENGINE PORT to match." : "");
  broadcastLlama();
}

/** Where PROMPIT asks whether the engine on its port answers: vLLM's /health (vLLM has no /props), else llama.cpp's
 *  /props. Read off the engine running or last started. */
export function engineAskUrl(): string {
  return `${llamaBase()}${engineKindOf(llama.opts) === "vllm" ? "/health" : "/props"}`;
}

/** The longest context /v1/models gives for the served name, once vLLM has loaded it; 0 when it does not list it yet
 *  (vllm/entrypoints/openai/models/serving.py:66: each entry's `id` and `max_model_len`). Pure. */
export function vllmServedCtx(body: unknown, served: string): number {
  const data = body && typeof body === "object" && Array.isArray((body as Record<string, unknown>).data) ? (body as { data: unknown[] }).data : [];
  for (const m of data) {
    if (!m || typeof m !== "object") continue;
    const e = m as Record<string, unknown>;
    if (e.id !== served) continue;
    const n = Number(e.max_model_len);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  return 0;
}

/**
 * vLLM's ready probe, in place of probeLlamaCaps (which asks /props): ready when /health answers 200 and /v1/models,
 * asked with the key, lists the served name; the context is that entry's max_model_len. What it can do is what the start
 * passed: thinking with a reasoning parser, native tools with a tool parser, no pictures. Its template cannot be read, so
 * THINKING's top step is "high" and KEEP THINKING sends nothing (the cannot-be-shown case, Planning, 13 November 2026).
 * The same waits as llama.cpp's: LLAMA_LOAD_TIMEOUT_MS in all, a word after LLAMA_SILENT_NOTICE_MS of silence, which for
 * vLLM is usual: it listens only once the model has loaded.
 */
export async function probeVllmReady(gen: number): Promise<void> {
  const base = llamaBase();
  const t0 = Date.now();
  let answered = false;
  let saidSilent = false;
  while (Date.now() - t0 < LLAMA_LOAD_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, 750));
    if (llama.gen !== gen || !llama.child) return;
    if (!answered && !saidSilent && Date.now() - t0 >= LLAMA_SILENT_NOTICE_MS) {
      saidSilent = true;
      broadcast({ event: "NOTICE", payload: `vLLM has not answered on port ${llamaPort()} for ${LLAMA_SILENT_NOTICE_MS / 1000} s. It answers only once the model has loaded, which can take minutes; PROMPIT keeps waiting while it runs. Its log is in the Shell pane.` });
    }
    try {
      const h = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000) });
      await h.body?.cancel().catch(() => {});
      answered = true;
      if (h.status !== 200) continue;
      const o = llama.opts;
      if (!o) return;
      const r = await fetch(`${base}/v1/models`, { headers: llamaAuthHeaders(), signal: AbortSignal.timeout(5_000) });
      const nCtx = vllmServedCtx(await r.json().catch(() => null), o.model);
      if (llama.gen !== gen || !llama.child) return;
      if (!r.ok || !nCtx) continue;
      const p = vllmParsersOf(o.parsers);
      llama.caps = {
        thinking: p.reasoning !== VLLM_NO_PARSER || llama.caps.thinkingSeen,
        thinkingSeen: llama.caps.thinkingSeen,
        vision: false,
        nCtx,
        tools: p.tool !== VLLM_NO_PARSER,
      };
      llama.hasReasoningEffort = false;
      llama.effortTop = "high";
      llama.keepsThinking = false;
      llama.effortLevels = null;
      llama.starting = false;
      markEngineUp(gen);
      llamaFatal = null;
      mutateState((st) => { st.llama_opts = o; });
      const loadedMs = llamaStartedAt ? Math.max(1, Date.now() - llamaStartedAt) : 0;
      llamaFreeBeforeStart = null;
      // RECENT LOADS: the model, its context and the time. GPU layers, flash attention, decoding and the cache are vLLM's
      // own and are not recorded as PROMPIT's (the page shows none of them for a vLLM load).
      if (llamaStartedAt) {
        const entry: EngineLoad = {
          at: new Date().toISOString(), model: o.model, ms: loadedMs, ctx: o.ctx, n_ctx: nCtx, ngl: 0, load: "", flash: false,
          decoding: "", vision: false, draft: null, threads: 0, engine: "vllm",
        };
        try { mutateState((st) => { st.engine_loads = [entry, ...(st.engine_loads ?? [])].slice(0, ENGINE_LOADS_MAX); }); } catch { /* a read-only state keeps none */ }
      }
      broadcast({
        event: "LLAMA_LOG", src: "vllm", severity: "info", is_error: false,
        payload: `[prompit] vLLM ONLINE — ${o.model}, ${nCtx.toLocaleString("en-US")} token context${loadedMs ? `, loaded in ${(loadedMs / 1000).toFixed(1)}s` : ""}`,
      });
      broadcastLlama();
      return;
    } catch { /* not listening yet */ }
  }
  if (llama.gen !== gen) return;
  llama.starting = false;
  llama.lastError = answered
    ? `vLLM was still loading after ${LLAMA_LOAD_TIMEOUT_MS / 60_000} minutes (it answered, but never as ready with ${llama.opts?.model ?? "the model"}). Check the log below.`
    : `vLLM did not answer on port ${llamaPort()} within ${LLAMA_LOAD_TIMEOUT_MS / 60_000} minutes. It may have failed: check the log below.`;
  broadcastLlama();
}

export function llamaStatusEndpoint(): Response {
  return json({ ...llamaStatus(), sampling: SAMPLING, crashLog: LLAMA_CRASH_LOG });
}

/** A rough "will it fit" verdict for one model against the free VRAM the
 *  engine last reported on THIS machine. Deliberately coarse — weights plus a
 *  fixed overhead for KV/compute — and always marked as an estimate. With no
 *  recorded figure there is NO verdict, never an invented one. */
export const FIT_OVERHEAD_MIB = 1500;   // KV cache at modest ctx + compute buffers, ballpark

export function fitVerdict(sizeBytes: number, freeMib: number | null | undefined): { fit: string; detail: string } | null {
  if (!freeMib || freeMib <= 0 || !sizeBytes) return null;
  const weightsMib = Math.round(sizeBytes / (1024 * 1024));
  const needMib = weightsMib + FIT_OVERHEAD_MIB;
  if (needMib <= freeMib) return { fit: "full", detail: `~${(weightsMib / 1024).toFixed(1)} GB weights, fits in VRAM` };
  // Partial offload is worth claiming while a meaningful fraction of the
  // weights fits — a quarter on the GPU still beats CPU-only clearly. Below
  // that, calling it "partial" oversells what this machine can do.
  if (weightsMib * 0.25 + FIT_OVERHEAD_MIB <= freeMib) {
    return { fit: "partial", detail: `~${(weightsMib / 1024).toFixed(1)} GB weights, partial GPU offload likely` };
  }
  return { fit: "no", detail: `~${(weightsMib / 1024).toFixed(1)} GB weights, mostly CPU on this VRAM` };
}

export async function llamaModelsEndpoint(): Promise<Response> {
  const free = state().free_vram_mib;
  const dir = modelsDir();
  // v12.114: what Pro-Strata's programs list for --kv (asked once per build; nothing is run off Linux or for a program
  // strataBinaries() refuses). Only strata-poly is given KV QUANT, so another engine's models get no table.
  const formats = await strataKvFormatsFor();
  const polyEngine = strataReadsGguf(state().strata_engine ?? "");
  // v12.115: VRAM RESERVE's Auto on shared graphics memory, as START reads it (a cached reading).
  if (polyEngine) await queryFreeVramMib();
  const shared = polyEngine && vramKind === "amd-shared";
  const heads = mtpHeads().map((name) => ({ name, info: ggufInfoCached(joinPath(dir, name)) }));
  // Next version: Pro-Strata's own plan for each model, where the front end lists --plan (asked once per build and file).
  const listed = listModels();
  const plans = polyEngine ? await strataModelPlans(listed.map((m) => m.name), formats) : new Map<string, StrataModelPlan | null>();
  const models = listed.map((m) => {
    const info = ggufInfoCached(joinPath(dir, m.name));
    const plan = plans.get(m.name) ?? null;
    return {
      ...m,
      layers: info?.blockCount ?? null,
      ctx_train: info?.ctxTrain ?? null,
      // Null when the machine has never reported free VRAM: the picker then
      // shows nothing, which is the truthful amount of knowledge.
      verdict: fitVerdict(m.size, free),
      // v12.66: an MTP layer of its own, by the header; null when the header could not be read.
      mtp_own: info ? hasOwnMtp(info) : null,
      // v12.115: the head files that may go with this model: all but a head cut out of a model of another architecture
      // or size (mtpHeadFits), which MTP's plans refuse for it. A model whose header could not be read keeps them all.
      mtp_heads: heads.filter((h) => mtpHeadFits(h.info, info) !== false).map((h) => h.name),
      // v12.114 (was v12.103's strata_q8): what each KV QUANT choice runs on Pro-Strata for it, and what is said when that
      // is not the choice (strataKvTable, the plan's own rule); null when unread, or when the engine is not strata-poly.
      strata_kv: polyEngine ? strataKvTable(info, formats, plan) : null,
      // v12.115: what Auto passes for this model through these programs on the ENGINE panel's Pro-Strata settings, and
      // whether each setting would be passed (strataTuneFor's own result); null when the engine is not strata-poly.
      strata_tune: polyEngine ? strataTuneListing(info, formats, shared, plan) : null,
    };
  });
  // v12.66: the head files MTP can use for a model without its own layer, and whether this build does MTP.
  // vLLM (next version): the model folders it can load, never a GGUF, with what an empty list needs, and its parser names.
  const vdir = state().vllm_models_dir ?? "";
  const vNo = vllmUnsupported();
  const vModels = vNo ? [] : listVllmModels(vdir);
  const vllm = {
    dir: vdir, models: vModels, empty: vModels.length ? "" : vNo ?? vllmEmptyListNote(vdir),
    tool_parsers: VLLM_TOOL_PARSERS, reasoning_parsers: VLLM_REASONING_PARSERS,
  };
  return json({ dir, models, available: !!llamaBinary(), free_vram_mib: free ?? null, mtp_heads: heads.map((h) => h.name), mtp_build: mtpBuildSupport(), dflash_drafters: dflashDrafters(), vllm });
}

/** The fit line beside the sliders. Asked for when the operator moves one, so
 *  nvidia-smi is not run on every status broadcast. Takes the settings from the
 *  REQUEST rather than from stored state: the point is to answer for what is on
 *  screen right now, which is usually not what was last started. */
export async function llamaFitEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const o = sanitizeOpts(body);
  // The card as a model sees it, with PROMPIT's own running engine counted back (v12.15).
  const free = await vramForModelsMib();
  // Refreshed on every check, not only at start: measured in the VM, a warning about one build
  // outlived switching back to a build that sees the card. The device list is cached per build.
  const gpuWhy = await refreshGpuWarning().catch(() => null);
  // v12.66: whether the launch would pass MTP depends on the build's own list (mtpPlan). Joins the
  // probe the server starts at boot; nothing new once it has run.
  await probeLlamaFlags().catch(() => {});
  // llama.cpp's own figures first (v12.15), judged and with the vision rule the start applies
  // (v12.67: llamaCppFitFor, the one owner); the arithmetic only when the build cannot say.
  const est = await llamaCppFitFor(o, free).catch(() => null);
  if (est) {
    if (!est.ok && gpuWhy) est.reason = gpuWhy;
    // v12.69 (W3, W4): and the two presses that would make it fit, when it does not.
    return json(await fitFixes(est, o, free).catch(() => est));
  }
  const arith = judgeFit(estimateFit(o, free), o);
  return json(await fitFixes(arith, o, free).catch(() => arith));
}

export async function llamaTuneEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  // Next version: KV QUANT takes one of its four choices' names, or the yes and no a page from before sends (q8_0, f16).
  if (body.kv_quant !== undefined && typeof body.kv_quant !== "boolean" && !isKvChoice(body.kv_quant)) {
    return json({ error: "KV QUANT takes f16, q8_0, q4_0 or q8_0/q4_0 (K q8_0, V q4_0)." }, 400);
  }
  mutateState((st) => {
    if (typeof body.subagents === "boolean") st.subagents = body.subagents;
    if (body.kv_quant !== undefined) st.kv_quant = kvChoiceOf(body.kv_quant);
    if (typeof body.cache_reuse === "boolean") st.cache_reuse = body.cache_reuse;
    if (typeof body.keep_thinking === "boolean") st.keep_thinking = body.keep_thinking;
    // v12.67: switching a saver on again is the operator's "try again" after a fault switched it off.
    if (st.saver_fault) {
      const off = st.saver_fault.off.filter((g) => !(g === "kv_quant" ? kvChoiceOf(st.kv_quant) !== "f16" : st.cache_reuse));
      st.saver_fault = off.length ? { ...st.saver_fault, off } : null;
    }
  });
  const st = state();
  return json({
    ok: true,
    subagents: !!st.subagents, kv_quant: kvChoiceOf(st.kv_quant), cache_reuse: !!st.cache_reuse, keep_thinking: !!st.keep_thinking,
    saver_fault: st.saver_fault ?? null,
  });
}

export function sanitizeOpts(raw: Record<string, unknown>): LlamaOpts {
  const prev = llama.opts ?? state().llama_opts ?? DEFAULT_LLAMA_OPTS;
  const num = (v: unknown, lo: number, hi: number, dflt: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : dflt;
  };
  const model = typeof raw.model === "string" ? raw.model : prev.model;
  // Never let a path escape the models folder through the model name.
  const safeModel = model.replace(/[\\/]/g, "").trim();
  const mmprojRaw = typeof raw.mmproj === "string" ? raw.mmproj.replace(/[\\/]/g, "").trim() : null;
  return {
    model: safeModel,
    // Snapped to a whole 1024 block: llama.cpp allocates the KV cache in blocks
    // anyway, so 16 000 becomes 16 384 with 384 of it unreachable, and 16 385
    // costs an entire extra block for one token.
    ctx: roundTo1024(num(raw.ctx, 1024, 1_048_576, prev.ctx)),
    ngl: num(raw.ngl, 0, 999, prev.ngl),
    threads: num(raw.threads, 1, 256, prev.threads),
    flashAttn: raw.flashAttn === undefined ? prev.flashAttn : !!raw.flashAttn,
    // v12.16: `load` decides; a page from before it sends only `mmap`, read as loadModeOf does.
    ...(() => {
      const load: LoadMode = (LOAD_MODES as readonly string[]).includes(String(raw.load)) ? String(raw.load) as LoadMode
        : typeof raw.mmap === "boolean" ? (raw.mmap ? "mmap" : "auto")
        : loadModeOf(prev);
      return { load, mmap: load === "mmap" };
    })(),
    decoding: ["plain", "ngram", "mtp", "draft"].includes(String(raw.decoding)) ? String(raw.decoding) : prev.decoding,
    mmproj: mmprojRaw || null,
    // Same rule as the model name: a filename, never a path.
    draft: typeof raw.draft === "string" ? (raw.draft.replace(/[\\/]/g, "").trim() || null) : (prev.draft ?? null),
    // Which engine: "strata" only when named. Absent is llama.cpp, NOT the last engine's: an engine profile (llama.cpp's
    // unless it names vLLM, next version) and anything else that builds settings without it would otherwise start Strata
    // after a Strata load.
    ...(raw.engine === "strata" ? { engine: "strata" as const } : {}),
    // vLLM (next version): only when named, with its two parsers, each one of vLLM's own names or "none". A vLLM start
    // takes no vision file and no draft (GGUF pickers that are not offered under it).
    ...(raw.engine === "vllm" ? { engine: "vllm" as const, parsers: vllmParsersOf(raw.parsers), mmproj: null, draft: null } : {}),
  };
}

/** RECENT LOADS (v12.40, the operator's ask): forget one entry, named by its time AND its model (entries have no id, and two
 *  loads could share a millisecond), or every entry with `clear: true`. The list is a timing history: nothing else reads it.
 *  Every open page repaints from the status this pushes. */
export async function llamaLoadsEndpoint(req: Request): Promise<Response> {
  const raw = await req.json().catch(() => null);
  const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const clear = body.clear === true;
  const at = typeof body.at === "string" ? body.at.slice(0, 40) : "";
  const model = typeof body.model === "string" ? body.model.slice(0, 200) : "";
  if (!clear && (!at || !model)) return json({ error: "say which load to remove (its time and its model), or clear them all" }, 400);
  let removed = 0;
  mutateState((st) => {
    const before = st.engine_loads ?? [];
    const kept = clear ? [] : before.filter((l) => !(l.at === at && l.model === model));
    removed = before.length - kept.length;
    st.engine_loads = kept;
  });
  broadcastLlama();
  return json({ ok: true, removed });
}

export async function llamaSettingsEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const binary = typeof body.binary === "string" ? cleanPathInput(body.binary) : null;
  const dir = typeof body.models_dir === "string" ? cleanPathInput(body.models_dir) : null;
  if (binary && !isFile(binary)) return json({ error: `no file at ${binary}` }, 400);
  if (dir && !isDir(dir)) return json({ error: `no folder at ${dir}` }, 400);
  // Unbiased Strata's two paths and its engine options. Each is checked as a start would check it, so SAVE says what a
  // START would refuse; "" clears one. Not stored on a system Strata does not run on.
  const sFront = typeof body.strata_frontend === "string" ? cleanPathInput(body.strata_frontend) : null;
  const sEngine = typeof body.strata_engine === "string" ? cleanPathInput(body.strata_engine) : null;
  const sOpts = typeof body.strata_options === "string" ? body.strata_options.trim() : null;
  {
    const why = strataSettingsRefusal({ frontend: sFront, engine: sEngine, options: sOpts }, state().strata_engine ?? "");
    if (why) return json({ error: why }, 400);
  }
  // vLLM's program, models folder and options (next version), checked as a start would check them; "" clears one.
  const vProgram = typeof body.vllm_program === "string" ? cleanPathInput(body.vllm_program) : null;
  const vDir = typeof body.vllm_models_dir === "string" ? cleanPathInput(body.vllm_models_dir) : null;
  const vOpts = typeof body.vllm_options === "string" ? body.vllm_options.trim() : null;
  {
    const why = vllmSettingsRefusal({ program: vProgram, modelsDir: vDir, options: vOpts });
    if (why) return json({ error: why }, 400);
  }
  // The port is validated by the SAME function the disk-restore path uses, so
  // the endpoint and a hand-edited state file cannot disagree about what is
  // allowed.
  let port: number | null = null;
  if (body.port !== undefined && body.port !== null && body.port !== "") {
    port = Number(body.port);
    const why = llamaPortRefusal(port);
    if (why) return json({ error: why }, 400);
  }
  // Changing the port while an engine is running would leave PROMPIT talking to
  // the new port and the child listening on the old one — every request would
  // fail with nothing to say why. Refuse, and name the button to press.
  // v12.75 (review g2 E10): and not while one is STARTING either. A start in progress has no child yet (it is reading the
  // build's flags, the card, the fit) but it has already taken the port number: it probes that port, then waits for the
  // engine on it, so a change in between left it asking the new port about an engine on the old.
  if (port !== null && port !== llamaPortActive && (llama.child || llama.starting)) {
    return json({ error: `Stop the engine before changing its port, it is ${llama.child ? "running" : "starting"} on ${llamaPortActive}.` }, 409);
  }
  // v12.69 (B34): not under a start in progress. The start reads the binary's flags and the models folder after
  // its awaits, and this clears the flags: a start that met the change launched with every flag assumed present.
  if (llama.starting && (binary !== null || dir !== null || sFront !== null || sEngine !== null || sOpts !== null || vProgram !== null || vDir !== null || vOpts !== null)) {
    return json({ error: "The engine is starting. Change its paths once it is up, or stop it first." }, 409);
  }
  mutateState((st) => {
    if (binary !== null) st.llama_binary = binary || null;
    if (dir !== null) st.models_dir = dir || null;
    if (sFront !== null) st.strata_frontend = sFront || null;
    if (sEngine !== null) st.strata_engine = sEngine || null;
    if (sOpts !== null) st.strata_options = sOpts || null;
    if (vProgram !== null) st.vllm_program = vProgram || null;
    if (vDir !== null) st.vllm_models_dir = vDir || null;
    if (vOpts !== null) st.vllm_options = vOpts || null;
    if (port !== null) st.llama_port = port;
  });
  forgetFound();
  if (port !== null) llamaPortActive = port;
  // What was said about the previous build's GPU is not about this one (v12.15).
  if (binary !== null) llama.gpuWarning = null;
  // A different binary may support a different flag set.
  // Let any probe of the PREVIOUS binary finish first; it will see the binary
  // has changed and decline to commit its result.
  const inFlight = llama.flagsProbe;
  if (inFlight) await inFlight.catch(() => {});
  llama.flagsProbed = false;
  llama.flagsProbe = null;
  llama.flags = new Set<string>();
  llama.loadModes = null;
  llama.specTypes = null;
  llama.keyEnv = false;
  await probeLlamaFlags();
  return json({ ok: true, status: llamaStatus() });
}

/** Are slot ids safe to send RIGHT NOW?
 *
 *  Never read `llamaSlots2` directly. It is set when a process spawns, and the
 *  three places that clear `llama.child` did not clear it: after stopping a
 *  two-slot engine, PROMPIT went on stamping `id_slot` onto every request — and
 *  the next thing to answer on that port may be an external one-slot server
 *  that PROMPIT did not start and that has no slot 1 at all. Requiring the live
 *  child here makes that unforgettable rather than a rule to remember at each
 *  future assignment. */
export function slots2Active(): boolean {
  return !!llama.child && llamaSlots2;
}
