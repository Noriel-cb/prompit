// prompit_secondary.ts
// Secondary engines (AUD): a second llama-server PROMPIT starts for one job beside the text engine, on a fixed loopback port of its own, keyed, confined, its output capped and redacted, and stopped when the job ends. The audio model (prompit_audio.ts) is the first caller; the decision model is meant to be the second.
//
// Written for AUD, not moved. Nothing here may import from prompit_server.ts: the layering only points DOWN, so module
// init can never meet a binding in its temporal dead zone.

/* ---- the walls ----
 *
 * The text engine's own, and three more, because this server is not the one the operator watches:
 *
 *  - ITS OWN PORT, FIXED. prompit.bat and prompit.sh launch with an explicit --allow-net list, so a free port picked at
 *    run time would start a server PROMPIT is not permitted to reach. Each caller names a port on that list; it is asked
 *    of the permission system (netPermissionRefusal) and checked against PROMPIT's own ports and the text engine's
 *    before anything starts.
 *  - KEYED, STRICTLY. A build whose --help was not read, or that does not list --api-key, starts nothing: hasFlag()
 *    says yes when the probe failed, which is right for the text engine's optional flags and wrong for the one that
 *    keeps every other local process off this model. The key is fresh per start and known to redactSecrets first.
 *  - ITS IDENTITY, BEFORE THE JOB IS SENT. /health is public in llama-server (server-http.cpp, get_public_endpoints) and
 *    /v1/models is not, so once /health answers: /v1/models WITHOUT the key must be refused (401) and WITH it answered
 *    (200). A program that got there between the port check and the bind and does not answer both ways is never sent
 *    the job. What this does NOT stop: the key goes out with the second ask, so a program that refuses the first and
 *    answers the second (one made to pass for a keyed llama-server) receives the key and passes. Loopback only, and
 *    a fresh key at each start (each job, or each load its caller keeps for its idle minutes), is the wall against that;
 *    this check is not.
 *
 * And: --no-webui where the build lists it (its pages are public endpoints too), no flag a caller may pass that moves the
 * host, the port, the key or the model, or that downloads, tunnels or serves files; stdin null, the engine's blanked
 * environment, a job object of its own, a wall clock on the load, and the caller's stop. */

import { HOST, PORT, PREVIEW_PORT_BASE, PREVIEW_PORT_COUNT } from "./prompit_config.ts";
import { isFile } from "./prompit_core.ts";
import { redactSecrets, rememberSecret } from "./prompit_secrets.ts";
import { llama, llamaBinary, llamaSearchNote, probeLlamaFlags, llamaPort, netPermissionRefusal, confineEngine, ENGINE_ENV_BLANKS, engineConfigEnv, ensureEngineConfigDir, engineSafetyArgs, settledWithin, LLAMA_STOP_GRACE_MS, LLAMA_STOP_KILL_MS } from "./prompit_engine.ts";

/** What a caller asks for. Paths are absolute and already judged by the caller (inside the models folder, the kind its
 *  picker offers); numbers are the caller's clamped settings. */
export interface SecondarySpec {
  /** Said in errors and the log: "audio model". */
  label: string;
  port: number;
  model: string;
  mmproj?: string | null;
  ctx: number;
  /** Layers on the card: 0 is the CPU. */
  ngl: number;
  threads: number;
  /** Flags beyond the fixed ones, judged by secondaryArgsRefusal. */
  extraArgs?: string[];
  /** The caller's stop: a stop while loading kills the server and returns an error. */
  signal: AbortSignal;
  /** How long the load may take before it is given up; LOAD_MS when absent. */
  loadMs?: number;
  /** Each line the server prints, redacted, for the Shell pane. */
  onLine?: (line: string) => void;
}

export interface Secondary {
  label: string;
  port: number;
  /** http://127.0.0.1:<port> */
  base: string;
  pid: number;
  /** The Authorization header for this server's key. */
  headers: () => Record<string, string>;
  /** Its last lines, redacted, for a failure's explanation. */
  tail: () => string[];
  /** Whether it is still running. */
  alive: () => boolean;
  /** Stop it: the signal, a grace period, then a kill that cannot be ignored, then PROMPIT stops waiting. Never rejects. */
  stop: () => Promise<void>;
  /** The kill, now, for a shutdown that cannot wait. */
  killNow: () => void;
}

/** How long a secondary model may take to load. A 2B model on a CPU loads in seconds; this is for a slow disk. */
export const SECONDARY_LOAD_MS = 3 * 60_000;
/** How often /health is asked while it loads. */
export const SECONDARY_POLL_MS = 250;
/** One request's wall clock while it loads (the identity check's too). */
export const SECONDARY_PROBE_MS = 5_000;
/** The lines kept for a failure, and each line's length at most. */
export const SECONDARY_TAIL_KEEP = 40;
export const SECONDARY_LINE_MAX = 500;
/** What is held of a line that has not ended yet. */
export const SECONDARY_PENDING_MAX = 64 * 1024;

/** Flags a caller may never pass: they move the host, the port, the key or the model, download, tunnel, serve files or
 *  pages, or reach other machines. Compared on the flag itself, before any `=value`. */
export const SECONDARY_FORBIDDEN = [
  "--host", "--port", "--api-key", "--api-key-file", "-m", "--model", "--mmproj", "-mm", "-ngl", "--n-gpu-layers", "--gpu-layers",
  "-mu", "--model-url", "-mmu", "--mmproj-url", "--connect", "--connect-code", "--path", "--webui", "--rpc",
  "--models-dir", "--models-preset", "--ssl-key-file", "--ssl-cert-file", "--alias", "-a", "--lora", "--lora-scaled",
  "--control-vector", "--control-vector-scaled", "-md", "--model-draft", "--chat-template-file", "--grammar-file",
  "--slot-save-path", "--log-file", "--media-path",
  // v12.76 (security): llama.cpp's built-in tools and their runtime, MCP servers and proxy, Docker Hub models, a shared
  // port, a swapped chat template. engineSafetyArgs settles most of these after the caller's flags anyway.
  "--tools", "--tools-runtime", "-ag", "--agent", "--mcp-servers-config", "--mcp-servers-json", "--ui-mcp-proxy",
  "--webui-mcp-proxy", "-dr", "--docker-repo", "--reuse-port", "--chat-template",
] as const;

/** Why a caller's extra flags cannot be passed, or null. Every flag starts with `-`; a value is the next item when it does
 *  not. Any -hf or --hf- flag (a Hugging Face download), any --ssl- flag, any --...-default preset (a download too), and
 *  the list above, are refused. PURE. */
export function secondaryArgsRefusal(args: readonly string[]): string | null {
  for (const raw of args) {
    const a = String(raw);
    // deno-lint-ignore no-control-regex
    if (/[\x00-\x1f]/.test(a)) return "a flag holds a control character";
    if (!a.startsWith("-")) continue;
    const flag = a.split("=")[0].toLowerCase();
    if ((SECONDARY_FORBIDDEN as readonly string[]).includes(flag)) return `${flag} is never passed to a secondary engine`;
    if (flag.startsWith("-hf") || flag.startsWith("--hf-") || flag.startsWith("--ssl-")) return `${flag} is never passed to a secondary engine`;
    // EMB: llama.cpp's model presets (--embd-gemma-default, --fim-qwen-7b-default, ...) download their weights from the
    // internet (tools/server/README.md, read 29 October 2026). Every one ends -default.
    if (flag.startsWith("--") && flag.endsWith("-default")) return `${flag} downloads a model, so it is never passed to a secondary engine`;
  }
  return null;
}

/** Why `port` cannot be a secondary engine's, or null: PROMPIT's own port, a preview's, the text engine's, outside
 *  1024..65535, or not on the --allow-net list this process was launched with. PURE but for the permission query. */
export function secondaryPortRefusal(port: number, label: string): string | null {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return `the ${label}'s port must be a whole number between 1024 and 65535`;
  if (port === PORT) return `port ${port} is PROMPIT's own web interface, so the ${label} cannot use it`;
  if (port >= PREVIEW_PORT_BASE && port < PREVIEW_PORT_BASE + PREVIEW_PORT_COUNT) {
    return `port ${port} is one of the project previews' (${PREVIEW_PORT_BASE}-${PREVIEW_PORT_BASE + PREVIEW_PORT_COUNT - 1}), so the ${label} cannot use it; start PROMPIT with a --port whose block is clear of ${port}`;
  }
  if (port === llamaPort()) return `port ${port} is the text engine's (ENGINE PORT), so the ${label} cannot use it; set ENGINE PORT to another port`;
  const denied = netPermissionRefusal(port);
  if (denied) return `the ${label} needs its own port, ${HOST}:${port}. ` + denied;
  return null;
}

/** The launch line, PURE. The key is on it only when the build does not read LLAMA_API_KEY (keyEnv). Pinned by a test. */
export function secondaryArgs(spec: Pick<SecondarySpec, "port" | "model" | "mmproj" | "ctx" | "ngl" | "threads" | "extraArgs">, key: string, f: { keyEnv: boolean; noWebui: boolean }): string[] {
  return [
    "--model", spec.model,
    ...(spec.mmproj ? ["--mmproj", spec.mmproj] : []),
    "--host", HOST,
    "--port", String(spec.port),
    "--ctx-size", String(spec.ctx),
    "--n-gpu-layers", String(spec.ngl),
    "--threads", String(spec.threads),
    "--parallel", "1",
    ...(f.keyEnv ? [] : ["--api-key", key]),
    ...(f.noWebui ? ["--no-webui"] : []),
    ...(spec.extraArgs ?? []),
  ];
}

/** Whether what answers on the port is the server just started, from the two answers to /v1/models, PURE: refused
 *  without the key and answered with it. */
export function secondaryIdentityHolds(unkeyed: number | null, keyed: number | null): boolean {
  return unkeyed === 401 && keyed === 200;
}

/** The secondaries running now, so STOP ALL and a shutdown reach them all. */
const live = new Set<Secondary>();

/** Every secondary running now, by label. */
export function secondariesRunning(): string[] { return [...live].map((s) => `${s.label} (port ${s.port})`); }

/* ---- v12.81: one load at a time ----
 *
 * Two models loading together read their files and fill memory at the same time, and both load slower (the operator's
 * plan, step 2). So a secondary loads only when no other secondary is loading, and not while the text engine is loading:
 * its turn comes in the order asked. The text engine never waits for one; it is what the operator is waiting for. A
 * turn is held from the spawn to the identity check, each bounded by its own load wall clock; the wait for the text
 * engine is bounded by SECONDARY_LOAD_MS too, so a load stuck elsewhere never holds a question forever. */

let loadQueue: Promise<void> = Promise.resolve();
/** What is loading now, said to the next in line. */
let loadingNow: string | null = null;

/** Waits for this secondary's turn to load: the loads asked before it, then the text engine's own load. Its release, or
 *  null when the caller's signal ended the wait (the turn is passed on either way). `say` hears why it waits. */
export async function secondaryLoadTurn(label: string, signal: AbortSignal, say: (line: string) => void = () => {}, textLoading: () => boolean = () => llama.starting): Promise<(() => void) | null> {
  const prior = loadQueue;
  let release: () => void = () => {};
  const mine = new Promise<void>((r) => { release = () => { if (loadingNow === label) loadingNow = null; r(); }; });
  loadQueue = prior.then(() => mine);
  if (loadingNow) say(`waiting for the ${loadingNow} to finish loading`);
  // Bounded, should a turn ever not be passed on: every holder's own load has a wall clock well inside this.
  const giveUp = new AbortController();
  await Promise.race([prior, sleep(SECONDARY_LOAD_MS * 4, AbortSignal.any([signal, giveUp.signal]))]);
  giveUp.abort();
  if (!signal.aborted && textLoading()) {
    say("waiting for the text model to finish loading");
    const until = Date.now() + SECONDARY_LOAD_MS;
    while (textLoading() && !signal.aborted && Date.now() < until) await sleep(SECONDARY_POLL_MS, signal);
  }
  if (signal.aborted) { release(); return null; }
  loadingNow = label;
  return release;
}

/** STOP ALL's: every secondary stopped. The labels of those there were. */
export async function stopAllSecondaries(): Promise<string[]> {
  const all = [...live];
  await Promise.all(all.map((s) => s.stop()));
  return all.map((s) => s.label);
}

/** A shutdown's: every secondary killed now, nothing waited for. */
export function killAllSecondariesNow(): void {
  for (const s of [...live]) s.killNow();
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
  if (signal.aborted) { r(); return; }
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal.removeEventListener("abort", done); r(); }
  signal.addEventListener("abort", done, { once: true });
});

/** One GET's status, or null when nothing answered in time. The body is read and dropped (a connection left with an
 *  unread body holds a resource Deno's test sanitiser reports). */
async function statusOf(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<number | null> {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(SECONDARY_PROBE_MS)]) });
    await r.body?.cancel().catch(() => {});
    return r.status;
  } catch {
    return null;
  }
}

/**
 * Start a secondary llama-server and wait until it answers as itself. Every caller comes through here. On success the
 * caller owns it and stops it (stop()); on any failure nothing is left running.
 */
export async function startSecondaryEngine(spec: SecondarySpec): Promise<{ ok: true; engine: Secondary } | { ok: false; error: string }> {
  const label = spec.label;
  const fail = (error: string) => ({ ok: false as const, error });
  if (spec.signal.aborted) return fail("stopped");
  const bin = llamaBinary();
  if (!bin) return fail(`llama-server was not found, so the ${label} cannot run. ${llamaSearchNote()}`);
  if (!isFile(spec.model)) return fail(`the ${label}'s file is not there: ${spec.model}`);
  if (spec.mmproj && !isFile(spec.mmproj)) return fail(`the ${label}'s encoder is not there: ${spec.mmproj}`);
  const portWhy = secondaryPortRefusal(spec.port, label);
  if (portWhy) return fail(portWhy);
  const argsWhy = secondaryArgsRefusal(spec.extraArgs ?? []);
  if (argsWhy) return fail(argsWhy);
  await probeLlamaFlags();
  if (spec.signal.aborted) return fail("stopped");
  // Strictly: a probe that failed leaves the set empty, and hasFlag() would then say yes to everything.
  if (!llama.flagsProbed || !llama.flags.has("--api-key")) {
    return fail(`this llama-server's --help ${llama.flagsProbed ? "does not list --api-key" : "could not be read"}, so PROMPIT cannot lock the ${label} to itself and does not start it`);
  }
  // v12.81: its turn to load, held until it answers as itself or fails.
  const release = await secondaryLoadTurn(label, spec.signal, (line) => { try { spec.onLine?.(line); } catch { /* a listener's failure */ } });
  if (!release) return fail("stopped");
  try {
    return await loadSecondary(spec, bin);
  } finally {
    release();
  }
}

/** startSecondaryEngine's spawn, load and identity check, in its turn. */
async function loadSecondary(spec: SecondarySpec, bin: string): Promise<{ ok: true; engine: Secondary } | { ok: false; error: string }> {
  const label = spec.label;
  const fail = (error: string) => ({ ok: false as const, error });
  // The port free now. A program that takes it between here and the bind is caught by the identity check, unless it was
  // made to pass it (the walls above).
  try {
    const probe = Deno.listen({ hostname: HOST, port: spec.port });
    probe.close();
  } catch {
    return fail(`port ${spec.port}, the ${label}'s, is already in use by another program; end it, or the ${label} cannot run`);
  }

  const key = crypto.randomUUID().replace(/-/g, "");
  rememberSecret(key);
  const keyEnv = llama.keyEnv;
  // v12.76 (security): the main engine's safety flags last, after the caller's, and its config lookup in PROMPIT's folder.
  const args = [...secondaryArgs(spec, key, { keyEnv, noWebui: llama.flags.has("--no-webui") }), ...engineSafetyArgs((f) => llama.flags.has(f))];
  const env = keyEnv ? { ...ENGINE_ENV_BLANKS, LLAMA_API_KEY: key } : ENGINE_ENV_BLANKS;
  ensureEngineConfigDir();
  let child: Deno.ChildProcess;
  try {
    // The caller's stop on the process itself too, as every spawn has one: stop() below still waits for it to go.
    child = new Deno.Command(bin, { args, stdin: "null", stdout: "piped", stderr: "piped", env: { ...env, ...engineConfigEnv() }, signal: spec.signal }).spawn();
  } catch (e) {
    return fail(`the ${label} could not be started: ${redactSecrets(String(e))}`);
  }

  const tail: string[] = [];
  const keep = (raw: string) => {
    const line = redactSecrets(raw).slice(0, SECONDARY_LINE_MAX);
    if (!line.trim()) return;
    tail.push(line);
    if (tail.length > SECONDARY_TAIL_KEEP) tail.shift();
    try { spec.onLine?.(line); } catch { /* a listener's failure is not the engine's */ }
  };
  const readers = [child.stdout, child.stderr].map((s) => s.pipeThrough(new TextDecoderStream()).getReader());
  const pump = async (reader: ReadableStreamDefaultReader<string>) => {
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        const parts = buf.split(/\r\n|\r|\n/);
        buf = parts.pop() ?? "";
        if (buf.length > SECONDARY_PENDING_MAX) { parts.push(buf.slice(0, SECONDARY_LINE_MAX)); buf = ""; }
        for (const p of parts) keep(p);
      }
      if (buf) keep(buf);
    } catch { /* cancelled, or the process is gone */ }
  };
  const drained = Promise.all(readers.map(pump));
  let exited = false;
  const status = child.status.then((s) => { exited = true; return s.code; }, () => { exited = true; return -1; });
  const lease = await confineEngine(child.pid).catch(() => null);

  let stopping: Promise<void> | null = null;
  const killNow = () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } };
  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    stopping = (async () => {
      if (!exited) {
        try { child.kill(); } catch { /* already gone */ }
        if (!await settledWithin(status, LLAMA_STOP_GRACE_MS)) {
          killNow();
          await settledWithin(status, LLAMA_STOP_KILL_MS);
        }
      }
      // A grandchild holding a pipe would keep a reader open: cancelled, and waited for only briefly.
      for (const r of readers) r.cancel().catch(() => {});
      await settledWithin(drained, 2_000);
      try { lease?.release(); } catch { /* the handle is all we hold */ }
      live.delete(engine);
    })().catch(() => { live.delete(engine); });
    return stopping;
  };
  const base = `http://${HOST}:${spec.port}`;
  const engine: Secondary = {
    label, port: spec.port, base, pid: child.pid,
    headers: () => ({ "Authorization": `Bearer ${key}` }),
    tail: () => tail.slice(),
    alive: () => !exited,
    stop, killNow,
  };
  live.add(engine);

  const why = (s: string) => `${s}${tail.length ? ": " + tail.slice(-3).join(" | ") : ""}`;
  // Loading: /health until 200, the server's exit, the caller's stop, or the wall clock.
  const deadline = Date.now() + (spec.loadMs ?? SECONDARY_LOAD_MS);
  for (;;) {
    if (spec.signal.aborted) { await stop(); return fail("stopped while the " + label + " was loading"); }
    if (exited) { await stop(); return fail(why(`the ${label} exited while loading (code ${await status})`)); }
    if (Date.now() > deadline) { await stop(); return fail(why(`the ${label} did not finish loading within ${Math.round((spec.loadMs ?? SECONDARY_LOAD_MS) / 1000)} s`)); }
    const h = await statusOf(base + "/health", {}, spec.signal);
    if (h === 200) break;
    await sleep(SECONDARY_POLL_MS, spec.signal);
  }
  const unkeyed = await statusOf(base + "/v1/models", {}, spec.signal);
  const keyed = unkeyed === 401 ? await statusOf(base + "/v1/models", engine.headers(), spec.signal) : null;
  if (!secondaryIdentityHolds(unkeyed, keyed) || exited) {
    await stop();
    return fail(`what answers on port ${spec.port} is not the ${label} PROMPIT started (it answered ${unkeyed ?? "nothing"} without the key${keyed !== null ? ` and ${keyed} with it` : ""}), so nothing was sent to it`);
  }
  return { ok: true, engine };
}
