// prompit_config.ts
// Configuration: ports, the per-launch token, where the install's own files and stores live, and the fixed limits. No state; reads Deno.args and import.meta once.
//
// Moved out of prompit_server.ts byte-for-byte (v11.52). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { joinPath, IS_WIN, isAbsolutePath } from "./prompit_core.ts";
import { envGranted } from "./prompit_secrets.ts";

// --- Configuration ----------------------------------------------------------
/** The version this code is (v12.22), shown in SETTINGS. Bumped with every version, in the same
 *  edit as CLAUDE.md's version line: a test holds the two equal. */
export const PROMPIT_VERSION = "v0.1.111";

export const HOST = "127.0.0.1";

// Declared BEFORE parsePortArg runs at module init: a const in its temporal
// dead zone is a ReferenceError, not a hoist.
export const PREVIEW_PORT_COUNT = 16;

/** The page's own script files (v11.67), in the order index.html loads them. index.html's one
 *  inline script was cut into these byte for byte (classic scripts, one shared global scope, no
 *  build step). The router serves exactly this list and nothing by pattern; a test holds it equal
 *  to the page's <script src> tags and to the signed list in prompit_sign.ts. */
export const PAGE_SCRIPTS: readonly string[] = [
  "prompit_ui_core.js",
  "prompit_ui_chat.js",
  "prompit_ui_history.js",
  "prompit_ui_composer.js",
  "prompit_ui_projects.js",
  "prompit_ui_workspace.js",
  "prompit_ui_engine.js",
  "prompit_ui_wire.js",
  "prompit_ui_city.js",
  "prompit_ui_rail.js",
  "prompit_ui_docs.js",
  "prompit_ui_init.js",
  "prompit_ui_terminal.js",
  "prompit_ui_props.js",
  "prompit_ui_propdesk.js",
  "prompit_ui_profiles.js",
  "prompit_ui_tail.js",
];

/**
 * `--port N` (or `--port=N`), so a second install runs without a source edit —
 * the workflow every scratch copy needed and one agent reinvented dangerously
 * by launching a second server on the SAME ports. The preview block moves with
 * it (N+1 .. N+16). Pure and exported for tests; the module-init caller exits
 * on a bad value because a server on a port the operator did not ask for is
 * worse than no server.
 */
export function parsePortArg(args: string[]): { port: number | null; error: string | null } {
  let raw: string | null = null;
  const i = args.indexOf("--port");
  if (i >= 0) raw = args[i + 1] ?? "";
  else {
    const eq = args.find((a) => a.startsWith("--port="));
    if (eq) raw = eq.slice(7);
  }
  if (raw === null) return { port: null, error: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65500 - 17) {
    return { port: null, error: `--port must be a whole number between 1024 and ${65500 - 17}, got "${raw}"` };
  }
  // The app port plus its sixteen preview ports must stay clear of 8080, the
  // llama-server default: colliding with the engine is the one collision a
  // port flag exists to prevent.
  if (n <= 8080 && n + PREVIEW_PORT_COUNT >= 8080) {
    return { port: null, error: `--port ${n} puts the preview block (${n + 1}-${n + PREVIEW_PORT_COUNT}) onto 8080, the llama-server port. Pick a block clear of it.` };
  }
  // AUD: and of 8081, the audio model's (AUDIO_PORT, declared below: a literal here, as 8080 is, since this runs first).
  if (n <= 8081 && n + PREVIEW_PORT_COUNT >= 8081) {
    return { port: null, error: `--port ${n} puts the app or its preview block (${n}-${n + PREVIEW_PORT_COUNT}) onto 8081, the audio model's port. Pick a block clear of it.` };
  }
  // v12.76: and of 8082, the decision model's (DECISION_PORT, below), by the operator's choice (29 October 2026).
  if (n <= 8082 && n + PREVIEW_PORT_COUNT >= 8082) {
    return { port: null, error: `--port ${n} puts the app or its preview block (${n}-${n + PREVIEW_PORT_COUNT}) onto 8082, the decision model's port. Pick a block clear of it.` };
  }
  // EMB: and of 8083, the embedding model's (EMBED_PORT, below).
  if (n <= 8083 && n + PREVIEW_PORT_COUNT >= 8083) {
    return { port: null, error: `--port ${n} puts the app or its preview block (${n}-${n + PREVIEW_PORT_COUNT}) onto 8083, the embedding model's port. Pick a block clear of it.` };
  }
  // Steam Deck part 4: and of 8084, the audio model's second port (AUDIO_FALLBACK_PORT, below), reserved like 8081.
  if (n <= 8084 && n + PREVIEW_PORT_COUNT >= 8084) {
    return { port: null, error: `--port ${n} puts the app or its preview block (${n}-${n + PREVIEW_PORT_COUNT}) onto 8084, the audio model's second port. Pick a block clear of it.` };
  }
  return { port: n, error: null };
}

/** AUD: the audio model's own loopback port, a second llama-server PROMPIT runs only while it transcribes. On the
 *  --allow-net list in prompit.bat and prompit.sh beside the engine's 8080 (the operator, 29 October 2026). */
export const AUDIO_PORT = 8081;

/** Steam Deck part 4: the audio model's second fixed port, used only when another program holds 8081. Measured on one
 *  Deck: something listens on *:8081 (IPv4 and IPv6), survives a restart and gives no HTTP answer, so AUD could not run.
 *  Fixed and on the launch lines' --allow-net like 8081, never picked at run time; with both held AUD is refused. */
export const AUDIO_FALLBACK_PORT = 8084;

/** v12.76: the decision model's own loopback port (DCN), a second llama-server beside the text engine's 8080 and the
 *  audio model's 8081. On the --allow-net list in prompit.bat and prompit.sh, and kept clear of the app's --port block
 *  (parsePortArg), as 8081 is (the operator, 29 October 2026). */
export const DECISION_PORT = 8082;

/** EMB: the embedding model's own loopback port, a second llama-server PROMPIT runs only while it indexes or searches and
 *  stops when idle. On the --allow-net list in prompit.bat and prompit.sh. 8082 is the decision model's (DCN). */
export const EMBED_PORT = 8083;

export const PORT_ARG = parsePortArg(Deno.args);

export const PORT = PORT_ARG.port ?? 8000;

// Each open project gets its OWN preview port, i.e. its own browser origin.
// A single shared preview port still let a model-written page in project A
// fetch project B's files, because same port == same origin.
export const PREVIEW_PORT_BASE = PORT + 1;

export const APP_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

export const APP_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

/**
 * The launch token a desktop shell hands in (v11.85, DESKTOP_CONTRACT.md §3). A
 * shell that captured PROMPIT's output to learn the token would break the
 * terminals (ConPTY refuses under redirected output, §4.4z), so the shell makes
 * the token and passes it in the environment instead: never on a command line,
 * which any process can list, and never in a file.
 *
 * Read only when the launch granted this one variable (`prompit.bat` does not,
 * so a double-clicked PROMPIT is unchanged), and DELETED before anything is
 * started: this module has no imports but core, so this runs before any child
 * exists, and a terminal, a CLI, the engine or a sandbox script can never
 * inherit a token that opens the API. A malformed value refuses the start
 * rather than falling back, because a shell holding a token PROMPIT is not using
 * is a shell that cannot reach it, and nothing would say why.
 */
export const LAUNCH_TOKEN_ENV = "PROMPIT_LAUNCH_TOKEN";

export function parseLaunchToken(raw: string | undefined): { token: string | null; error: string | null } {
  if (raw === undefined) return { token: null, error: null };
  if (!/^[0-9a-f]{64}$/.test(raw)) {
    return { token: null, error: `${LAUNCH_TOKEN_ENV} must be exactly 64 lowercase hex characters (${raw.length} given). PROMPIT will not start on a token it cannot use.` };
  }
  return { token: raw, error: null };
}

function takeLaunchToken(): string | undefined {
  let granted = false;
  try { granted = Deno.permissions.querySync({ name: "env", variable: LAUNCH_TOKEN_ENV }).state === "granted"; }
  catch { /* no permission API: treat as not granted */ }
  if (!granted) return undefined;
  const v = Deno.env.get(LAUNCH_TOKEN_ENV);
  if (v !== undefined) Deno.env.delete(LAUNCH_TOKEN_ENV);
  return v;
}

export const TOKEN_ARG = parseLaunchToken(takeLaunchToken());

/** True when a launching app supplied the token, so it is not printed. */
export const TOKEN_HANDED_IN = TOKEN_ARG.token !== null;

/** Per-launch capability token. Regenerated every start unless handed in; never written to disk. */
export const AUTH_TOKEN = TOKEN_ARG.token ?? crypto.randomUUID().replace(/-/g, "");

export const TOKEN_HEADER = "x-prompit-token";

/* --- The environment the launch did not grant (v11.98) ----------------------
 * The launchers grant this server the environment for SystemRoot alone
 * (prompit.bat; a desktop shell adds PROMPIT_LAUNCH_TOKEN), and under that
 * grant reading any other variable THROWS NotCapable (measured on Deno 2.9.6
 * with the launcher's exact flags: the chats home failed that way from v11.49
 * to v11.97, because every rig that tested it ran with -A). A child process
 * inherits the WHOLE environment whatever this process was granted, so a
 * variable the server may not read is asked of a child, and the grant is not
 * widened.
 *
 * How the child is asked, each measured on Windows 11:
 *   - `set NAME` prints NAME=value and never parses the value. `echo %NAME%`
 *     exits 1 on a path holding & ( ) or %, all legal in a Windows user name.
 *   - /u makes cmd write UTF-16, so C:\Users\José comes back exactly; without
 *     it the bytes are the console's code page and decode as garbage.
 *   - /d skips any AutoRun command set for cmd, which would print into the
 *     answer.
 *   - cmd is named by its full path under SystemRoot: a bare name is looked up
 *     on PATH (the §4.6i tar trap).
 * A variable the launch DID grant (a -A rig, or HOME under prompit.sh) is read
 * directly and no child is started. Off Windows the child is /bin/sh, and that
 * path is not verified: nothing here has run on Linux or macOS.
 */
export const ENV_CHILD_TIMEOUT_MS = 5_000;

/** What `set NAME` answered for NAME itself. `set` lists every variable whose
 *  name BEGINS with NAME, so a USERPROFILE_X line is never taken for it. */
export function envValueFromSet(text: string, name: string): string | null {
  const want = name.toLowerCase() + "=";
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (line.toLowerCase().startsWith(want)) return line.slice(want.length) || null;
  }
  return null;
}

/** The names PROMPIT asks for: letters, digits and underscores, so a name is
 *  never read by cmd or sh as anything but a name. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** One environment variable, or null when it is unset or cannot be read. The
 *  one reader of a variable the launch may not have granted. */
export async function readEnvVar(name: string): Promise<string | null> {
  if (!ENV_NAME_RE.test(name)) return null;
  if (envGranted(name)) {
    try { return Deno.env.get(name) || null; } catch { return null; }
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ENV_CHILD_TIMEOUT_MS);
  try {
    if (IS_WIN) {
      const root = (envGranted("SystemRoot") ? Deno.env.get("SystemRoot") : null) || "C:\\Windows";
      const r = await new Deno.Command(`${root}\\System32\\cmd.exe`, {
        args: ["/d", "/u", "/c", `set ${name}`], stdin: "null", stdout: "piped", stderr: "null", signal: ctl.signal,
      }).output();
      if (r.code !== 0) return null;
      return envValueFromSet(new TextDecoder("utf-16le").decode(r.stdout.subarray(0, 131_072)), name);
    }
    const r = await new Deno.Command("/bin/sh", {
      args: ["-c", `printf %s "$${name}"`], stdin: "null", stdout: "piped", stderr: "null", signal: ctl.signal,
    }).output();
    if (r.code !== 0) return null;
    return new TextDecoder().decode(r.stdout.subarray(0, 131_072)) || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The operator's profile folder, USERPROFILE on Windows and HOME elsewhere,
 *  or null when it cannot be read or is not an absolute path. The chats home,
 *  DEPLOY's Downloads and the sealing-key folder elsewhere than Windows all
 *  start here. */
export async function userProfileDir(): Promise<string | null> {
  const p = await readEnvVar(IS_WIN ? "USERPROFILE" : "HOME");
  return p && isAbsolutePath(p) ? p : null;
}

export const SCRIPT_DIR = (import.meta as { dirname?: string }).dirname ?? Deno.cwd();

export const STATE_FILE = joinPath(SCRIPT_DIR, "prompit_state.json");

export const FRONTEND_FILE = joinPath(SCRIPT_DIR, "index.html");

export const STYLESHEET_FILE = joinPath(SCRIPT_DIR, "prompit.css");

/**
 * The documents CREDITS shows, and the ONLY files that endpoint will read.
 *
 * A fixed list, with no argument taken from the request — the same shape as
 * `skills/reveal` (§4.3n): there is nothing to smuggle because there is
 * nothing to supply. A `?file=` parameter here would be an arbitrary-read hole
 * in a server that deliberately deleted its last one (§4.1 S3).
 *
 * These also happen to be the files a distribution is REQUIRED to carry, so
 * showing them in the app is the notice being delivered with the software
 * rather than sitting in a folder nobody opens.
 */
export const CREDIT_DOCS: { id: string; file: string; title: string; group: string }[] = [
  {
    id: "ack",
    file: "ACKNOWLEDGEMENTS.md",
    title: "Acknowledgements",
    group: "About",
  },
  {
    id: "licence",
    group: "Legal",
    file: "LICENSE.md",
    title: "PROMPIT licence (AGPL-3.0)",
  },
  {
    id: "third-party",
    group: "Legal",
    file: "THIRD_PARTY_NOTICES.md",
    title: "Third-party notices",
  },
  {
    id: "xterm",
    group: "Legal",
    file: "XTERM_LICENSE.txt",
    title: "xterm.js licence (MIT)",
  },
  {
    id: "pdfjs",
    group: "Legal",
    file: "PDFJS_LICENSE.txt",
    title: "PDF.js licence (Apache-2.0)",
  },
];

/**
 * What PROMPIT asks a CLOUD provider for when nothing else applies. Deliberately
 * conservative and NOT raised with the local ceiling: Anthropic and Gemini
 * reject an oversized `max_tokens` outright rather than clamping it, and the
 * limit differs per model, so asking for 32k would simply fail on models whose
 * output cap is lower.
 */
export const MAX_TOKENS = 8192;

/**
 * Where the MAX REPLY slider STARTS for a local model — a default, not a limit.
 *
 * Raised from 8192: a whole page of HTML does not fit in 8k, and the allowance
 * shrinks further as a cycle fills, so the old default was the direct cause of
 * replies cut off mid-file. llama.cpp clamps `n_predict` to what the context
 * allows rather than refusing, and `replyTokenBudget` lowers it to the space
 * actually left, so a large number here is safe in a way it is not for a cloud
 * API.
 */
export const DEFAULT_LOCAL_REPLY_TOKENS = 32768;

/** How high the operator may push MAX REPLY. Matches the top of the slider's
 *  ladder, so the UI and the endpoint cannot disagree about what is allowed —
 *  and the same constant governs the disk-restore path, so a hand-edited state
 *  file is not a way around it either.
 *
 *  1,048,576 is the same ceiling `sanitizeOpts` has always applied to CTX. It
 *  is a ceiling, not a promise: the allowance actually granted is still
 *  `min(MAX REPLY, nCtx − prompt − safety)`, so past the window this number
 *  simply stops being the binding one. Raised for the models and cards that do
 *  not exist yet rather than for the one on this desk. */
export const MAX_LOCAL_REPLY_TOKENS = 1_048_576;

/** THINKING's HIGH on a model whose template has no level between medium and xhigh (v12.58, the operator's "include
 *  the high thinking effort", 15 October 2026). Qwen3.8 27B's template knows low, medium and xhigh and turns "high"
 *  into xhigh itself, so a HIGH of its own does not exist there. PROMPIT makes one: xhigh is sent, and its thinking is
 *  held to HIGH_THINK_SHARE of what XHIGH may use on the same request, never more than HIGH_THINK_TOKENS (the figure
 *  used when the room is not known). Enforced by the engine (`reasoning_budget_tokens`), and the model is told it.
 *  MEASURED on the Windows VM (15 October 2026, the 27B Q4_K_M at PROMPIT's flags, the bench's eight prompts, no cap):
 *  MEDIUM thought a median of 187 tokens (six under 350; cube and sokoban past 20,000), XHIGH a median of 23,162 (six
 *  past 12,000). At the operator's 32k Pump settings XHIGH may think 9,192-22,192 on a plan step and 3,064-7,397 on a
 *  work step, so HIGH gets 4,596-8,192 and 1,532-3,698: below every XHIGH cap, above what MEDIUM usually uses. With
 *  4,596 sent, the engine stopped every longer thought at 4,625-4,631 with its stop message and the answer followed.
 *  MEDIUM is not held, so on a prompt where MEDIUM itself thinks long it can use more than HIGH. */
export const HIGH_THINK_SHARE = 0.5;
export const HIGH_THINK_TOKENS = 8192;

/** How many times a [TASK_COMPLETE] may be sent back for a critical pass when
 *  PROMPIT has no finish line of its own. Small on purpose: a model told to keep
 *  going indefinitely starts rewriting working code to look busy (§4.1m).
 *  Next version: here, not in prompit_loop.ts, so the CRITICAL PASSES clamp (sanitizeSampling) reads the same number
 *  the loop does; it is also that setting's top. */
export const LOOP_MAX_REVIEW_ROUNDS = 2;

/** CRITICAL PASSES when nothing (or nothing valid) chooses it: 0, no review pass, so the setting is opt-in (the operator,
 *  8 December 2026: two passes sometimes take more time). Every fallback reads this, never LOOP_MAX_REVIEW_ROUNDS, so a
 *  bad value can never raise the count. */
export const CRITICAL_PASSES_DEFAULT = 0;

/** Where per-project chat transcripts live — beside the server, never inside a
 *  project, so conversation text cannot land in the user's git history. */
export const CHAT_DIR = joinPath(SCRIPT_DIR, ".prompit_chats");

export const CONNECT_TIMEOUT_LOCAL = 4000;

export const CONNECT_TIMEOUT_REMOTE = 15000;

export const READ_TIMEOUT = 600000;

export const OBS_TRUNCATE = 6000;

// --- OS-enforced sandbox (loop mode) ----------------------------------------
// The server itself runs with unrestricted --allow-read/--allow-write, because
// project folders are chosen at runtime and Deno's permissions are fixed at
// launch. That makes safeTarget() the ONLY thing keeping a write inside a
// project: application code, so a bug in it is unbounded.
//
// Pump mode runs unattended for hours, so it does not accept that. Every write
// it makes, and every script it runs, goes through a CHILD process launched
// with permissions scoped to the one project folder. If the check in this file
// were wrong, the kernel's answer to "write outside the root" is still
// NotCapable. If that child cannot be started, loop mode refuses to run rather
// than quietly falling back to the in-process path.
export const SANDBOX_WORKER = joinPath(SCRIPT_DIR, "prompit_writer.ts");

/** Next version (the read wall, part 2): a loop's reads go through this child, started once per read with --allow-read
 *  scoped to the one project folder and no write at all, so the runtime refuses a path that leaves the project or names a
 *  fenced file whatever PROMPIT's own checks believed. A reader that cannot start is a failed read, never an in-process one. */
export const SANDBOX_READER = joinPath(SCRIPT_DIR, "prompit_reader.ts");

/** One reader's wall clock: a search reads at most SEARCH_MAX_TOTAL_BYTES, a file at most MAX_TEXT_READ_BYTES. */
export const SANDBOX_READ_TIMEOUT_MS = 30_000;

export const SANDBOX_WRITE_TIMEOUT_MS = 30_000;

export const SANDBOX_RUN_TIMEOUT_MS = 60_000;

/** `deno info` over a script before it runs (v11.72): ~70 ms measured, so the
 *  timeout is for a pathological graph, and a graph past the cap is refused. */
export const SCRIPT_GRAPH_TIMEOUT_MS = 20_000;

export const SCRIPT_GRAPH_OUTPUT_CAP = 4_000_000;

/** Captured output per sandboxed script, so a script printing in a loop cannot
 *  exhaust memory before its wall clock expires. */
export const SANDBOX_RUN_OUTPUT_CAP = 200_000;

/** The worker's JSON reply is protocol, not output for a human to read, so it
 *  gets its own much larger ceiling. Sharing the display cap truncated the JSON
 *  mid-object and reported a batch of successful writes as failures. */
export const SANDBOX_REPLY_CAP = 8_000_000;

export const SANDBOX_MAX_FILE_BYTES = 2_000_000;

/** v12.85: the largest video PROMPIT's video job writes into a project (the operator's choice, 31 October 2026). Only
 *  for a .webm the video engine made and the worker copies in itself (sandboxPlaceMedia): every other file, and
 *  anything a model writes as text, keeps SANDBOX_MAX_FILE_BYTES. A project's own max-file-bytes still lowers it. */
export const VIDEO_MAX_FILE_BYTES = 250_000_000;
/** The media plan: the largest PDF PROMPIT reads, writes or places (the sandbox's writer holds the same cap, pinned). */
export const PDF_MAX_FILE_BYTES = 25 * 1024 * 1024;

/** v12.85: how long the worker may take to copy one video in: a quarter of a gigabyte on a slow disk. */
export const SANDBOX_MEDIA_TIMEOUT_MS = 180_000;

/** v12.85 (references and placing): the largest picture with placed images PROMPIT writes into a project, as a PNG (the
 *  operator's choice, 31 October 2026: PROMPIT writes no JPEG or WebP of its own). Only for that picture, which the worker
 *  composes and copies in itself (sandboxCompose, sandboxPlaceMedia); every other picture keeps SANDBOX_MAX_FILE_BYTES, and
 *  a project's own max-file-bytes still lowers it. The connectors send at most 4 MB a picture (CONNECTOR_IMAGE_MAX_BYTES). */
export const PLACED_MAX_FILE_BYTES = 8 * 1024 * 1024;

/** v12.85: how long the worker may take to read, check and copy the pictures a request names, or to lay placed images on
 *  a picture: a few large PNGs decoded and written again. */
export const SANDBOX_PICTURE_TIMEOUT_MS = 120_000;

/**
 * V8 heap ceiling for every child that executes model-written code.
 *
 * Measured before this existed: a script appending to an array allocated
 * without limit and was still growing at twelve seconds, bounded only by the
 * 60s wall clock — long enough to put a machine into memory pressure, which
 * on this operator's hardware is the one failure that reaches past PROMPIT.
 * With this flag the same script dies at the cap.
 *
 * GENEROUS on purpose: a real test or checker needs tens of megabytes, so
 * anything that reaches 1 GB is a runaway rather than honest work.
 *
 * THE HONEST LIMIT, and it is not softened anywhere else: this bounds V8's
 * old space, which is where ordinary growth (objects, strings, arrays) lives.
 * It does NOT bound ArrayBuffer/TypedArray memory — verified: the same bomb
 * written with `new Uint8Array(1<<20)` ignores this flag entirely and runs to
 * the wall clock. That is what the SECOND wall is for (v11.12): every scoped
 * child is put into a Windows Job Object whose memory limit is counted by the
 * kernel on commit charge, which typed arrays cannot dodge, and whose process
 * limit of one is --deny-run enforced from outside the runtime. The FFI for it
 * stays in prompit_pty.ts (confineProcess), so the invariant that FFI lives in
 * one file holds. The job needs --allow-ffi; without it, or off Windows, the
 * first wall stands alone and the gap below is real again — sandboxSelfTest
 * reports which, and the loop says so at start rather than implying.
 */
export const SANDBOX_MEM_MB = 1024;

/** The job's commit-charge ceiling: the V8 allowance plus room for the runtime
 *  itself and for typed arrays an honest script holds. A bomb gets this far
 *  and no further, whatever it is made of. */
export const SANDBOX_JOB_MEMORY_BYTES = (SANDBOX_MEM_MB + 512) * 1024 * 1024;

/** Off Windows (v12.13) a render's scope caps TASKS, and the kernel counts threads, not
 *  processes: one render measured a peak of 129 in a Linux VM, so twice that.
 *  Windows' job counts processes (RENDER_JOB_PROCESSES). The memory cap is the job's own
 *  SANDBOX_JOB_MEMORY_BYTES on both. */
export const RENDER_SCOPE_TASKS = 256;

/** The tasks a model script's scope allows off Windows (v12.52). A sandboxed script cannot
 *  start a process, so these are threads. MEASURED in a Linux VM on Deno 2.9.7,
 *  inside bubblewrap: a script at rest holds 10 or 11, 3,000 file reads in flight at once 31,
 *  four Workers 16 and forty Workers 52; at 8 the first Worker is refused. So 256 refuses no
 *  script that was seen, and stops one that starts threads without end. */
export const SCRIPT_SCOPE_TASKS = 256;

/** Bytes a sandboxed script may leave in .prompit_run/. It holds real
 *  --allow-write, so nothing else bounds it: SANDBOX_MAX_FILE_BYTES governs
 *  the MODEL's writes through the worker, never a script's own. Sampled while
 *  the script runs, not merely after, or the disk is already full by the time
 *  anyone objects. */
export const SANDBOX_SCRATCH_MAX_BYTES = 100_000_000;

/** How often the quota is sampled while a script runs. This is a DETECTOR
 *  with a resolution, not a filesystem quota: measured, a script writing
 *  8 MB files in a tight loop laid down 192 MB inside one window and was
 *  caught by the post-run check instead of the sampler. What the sampler
 *  actually stops is SUSTAINED filling — the case that reaches gigabytes —
 *  and the window is the price of not walking the folder continuously. */
export const SANDBOX_SCRATCH_SAMPLE_MS = 1_000;

/** The only folder a RUNNING script may write to, inside the project. Not
 *  hidden from the operator, and not where source code lives. */
export const SANDBOX_SCRATCH_DIR = ".prompit_run";

/** Loop-mode bookkeeping — mission, handoffs and the audit log. Beside the
 *  server, NEVER inside a project: a 24-hour run's notes are not the user's
 *  source code and must not land in their git history. */
export const LOOP_DIR = joinPath(SCRIPT_DIR, ".prompit_loop");

/** EMB: the embedding indexes, one folder per project, per project's memory and per extra folder. PROMPIT's own data and
 *  never a project's: no model can write here, and deleting it only means it is built again. .gitignore's .prompit_* folder
 *  line covers it. */
export const EMBED_DIR = joinPath(SCRIPT_DIR, ".prompit_embed");

export const IGNORE_DIRS = new Set([
  ".prompit_run",
  // The pre-rename scratch dir. Projects that ran under the old name still
  // carry one; it is the same scratch and gets the same treatment.
  ".codit_run",
  ".git", ".hg", ".svn", "node_modules", "venv", ".venv", "env",
  "target", "__pycache__", "dist", "build", ".next", ".idea", ".cache",
]);

export class EngineError extends Error {}
