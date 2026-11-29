// prompit_terminals.ts
// The terminal. OUTSIDE every sandbox invariant by design: a plain shell in a real pseudo-console, in the project's folder, with the API-key variables stripped, its tree killed with the project. PROMPIT decides those three things and nothing else.
//
// Moved out of prompit_server.ts byte-for-byte (v11.60). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { envGranted, redactSecrets } from "./prompit_secrets.ts";
import { joinPath, IS_WIN } from "./prompit_core.ts";
import { loadPty, ptyErr, systemRoot, ptyMod, type PtyModule } from "./prompit_sandbox.ts";
import { broadcast, broadcastTo, sendSafe, type Session } from "./prompit_wire.ts";
import { projectRoot } from "./prompit_state.ts";

/**
 * The command interpreter, by ABSOLUTE path.
 *
 * Windows resolves a bare program name against the current directory before
 * System32, and the cwd here is the project folder — which the model writes to
 * at will. A `cmd.exe` landing there (via an approved `git clone` or unzip)
 * would become what every later approved command launches, while the dialog
 * showed something harmless. The same reasoning is already applied to fsutil.
 */
export function winShell(): string {
  const root = (envGranted("SystemRoot") ? Deno.env.get("SystemRoot") : null) || "C:\\Windows";
  return joinPath(joinPath(root, "System32"), "cmd.exe");
}

export interface Term {
  id: string;
  name: string;
  project: string;
  cwd: string;
  handle: import("./prompit_pty.ts").PtyHandle;
  win: import("./prompit_pty.ts").OutputWindow;
  cols: number;
  rows: number;
  exited: boolean;
  exitCode: number | null;
  started: number;
  /** The line PROMPIT typed into this shell on your behalf, if any. Empty for a
   *  plain terminal. Shown in the tab so you can see what each one is running. */
  typed: string;
}

export const TERM_MAX = 10;

/** Replayed to a UI that reconnects. Bounded because it is per terminal and
 *  ten of them are allowed. */
export const TERM_REPLAY_BYTES = 256 * 1024;

/** v12.69 (the operator's pick, 23 October 2026): OPENAI, XAI and GOOGLE too. A subscription CLI signs in with its own
 *  account; an API key in PROMPIT's environment would bill the key instead, unseen. ENGINE_ENV_BLANKS holds every one
 *  of these as well (a test keeps it so). */
// AGY_ADC_AUTH (23 November 2026): set to true, Antigravity CLI signs in with Application Default Credentials, a Google
// Cloud project billed per use (Google's install page), instead of the operator's subscription.
export const TERM_STRIP_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH"];

/** Defaults only. The operator renames a session and the name is theirs. */
export const TERM_NAMES = ["Max", "Sam", "Charlie", "Jack", "Gus", "Ruby", "Ellie", "Otis", "Pearl", "Hank"];

export const terminals = new Map<string, Term>();

export let termSeq = 0;

export let ptyBackend: import("./prompit_pty.ts").PtyBackend | null = null;

/** Why the terminal cannot run, or null. One sentence, no stack trace. Each
 *  platform's own backend answers (v12.11: Linux has one too). */
export async function termUnavailable(): Promise<string | null> {
  const mod = await loadPty();
  if (!mod) return ptyErr ?? "The terminal backend is missing.";
  return IS_WIN ? mod.win32Unavailable(systemRoot()) : mod.posixUnavailable();
}

export function nextTermName(): string {
  for (const n of TERM_NAMES) {
    let used = false;
    for (const t of terminals.values()) if (t.name === n) used = true;
    if (!used) return n;
  }
  return "Session " + (termSeq + 1);
}

/** A name is operator text that the UI prints. Cap it and drop control
 *  characters here so no client can push a control sequence into anyone's
 *  screen; the UI still writes it with textContent, never innerHTML. */
export function cleanTermName(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  // deno-lint-ignore no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 24);
  return s || fallback;
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  const CH = 0x8000;                       // chunked: apply() on a huge array overflows the stack
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CH)));
  }
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array | null {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

export function termMeta(t: Term) {
  return {
    term_id: t.id, name: t.name, project: t.project, cwd: t.cwd,
    cols: t.cols, rows: t.rows, exited: t.exited, exit_code: t.exitCode,
    started: t.started,
    typed: t.typed,
  };
}

/** Terminals belong to the app, not to one socket, so their events go to every
 *  open UI, two browser tabs on the same PROMPIT both stay correct. */
export function termBroadcast(obj: unknown): void { broadcast(obj); }

/** v12.75 (review V11, measured): what a page has not read yet waits in THIS process's memory, all of it. A page that
 *  stopped reading was sent 200 MiB: its socket's bufferedAmount was 198 MiB and the process 204 MiB larger. Terminal
 *  output is the one stream here fast enough for that (a build log, a `cat`), so a page more than TERM_BACKLOG_BYTES
 *  behind is sent no more of it. Once it has read down to half that, it is sent every terminal's recent screen again,
 *  the TERM_LIST a reconnect gets, which replaces what it missed. Every other event still goes to it. */
export const TERM_BACKLOG_BYTES = 8 * 1024 * 1024;
/** Each page left out, and whether its screens are on their way. */
const termBehind = new Map<WebSocket, boolean>();
let termCatchUp: ReturnType<typeof setInterval> | null = null;

export function termBroadcastData(obj: unknown): void {
  broadcastTo(obj, (socket) => {
    if (termBehind.has(socket)) return false;
    if (socket.bufferedAmount <= TERM_BACKLOG_BYTES) return true;
    termBehind.set(socket, false);
    console.log(`[prompit] a page is more than ${TERM_BACKLOG_BYTES / 1048576} MiB behind on terminal output; it is sent no more until it catches up, then each terminal's recent screen`);
    if (!termCatchUp) termCatchUp = setInterval(termCatchUpTick, 250);
    return false;
  });
}

function termCatchUpTick(): void {
  for (const [socket, sending] of [...termBehind]) {
    if (socket.readyState !== 1) { termBehind.delete(socket); continue; }
    if (sending || socket.bufferedAmount > TERM_BACKLOG_BYTES / 2) continue;
    termBehind.set(socket, true);
    // Left out until the screens have gone, in the same step as the send: output let through before it would reach
    // the page ahead of a replay that does not hold it.
    sendTermList(socket, () => termBehind.delete(socket)).catch(() => termBehind.delete(socket));
  }
  if (!termBehind.size && termCatchUp) { clearInterval(termCatchUp); termCatchUp = null; }
}

/** The sessions, and whether a new one can start at all (v12.11): the panel
 *  used to invite + NEW on a system where it could only fail, and learned why
 *  only after the press. `unavailable` is that same one sentence, or null. */
export async function sendTermList(socket: WebSocket, sent?: () => void): Promise<void> {
  // v12.75 (review V11): asked first, so the screens are taken and sent in one step. Taken before this wait, output that
  // came during it reached the page first and was then wiped by a replay that did not hold it.
  const unavailable = await termUnavailable().catch((e) => String(e instanceof Error ? e.message : e));
  const list = [];
  for (const t of terminals.values()) {
    list.push({ ...termMeta(t), replay: toBase64(t.win.snapshot()) });
  }
  sendSafe(socket, { event: "TERM_LIST", payload: { terminals: list, max: TERM_MAX, unavailable } });
  sent?.();
}

export async function termOpen(session: Session, msg: Record<string, any>): Promise<void> {
  const socket = session.socket;
  const why = await termUnavailable();
  if (why) { sendSafe(socket, { event: "TERM_ERROR", payload: why }); return; }
  const mod = ptyMod!;
  // Before the slot count below, not after: no await may sit between that
  // check and the registration, or two quick clicks both pass it.
  const backend = termBackend(mod);
  await backend.prepare?.();

  if (terminals.size >= TERM_MAX) {
    sendSafe(socket, { event: "TERM_ERROR", payload: `All ${TERM_MAX} terminal slots are in use. Close one first.` });
    return;
  }

  const project = typeof msg.project === "string" ? msg.project : "";
  const cwd = projectRoot(project);
  if (!cwd) {
    sendSafe(socket, { event: "TERM_ERROR", payload: "Open a project folder before starting a terminal." });
    return;
  }

  const sr = systemRoot();

  const cols = mod.clampCols(msg.cols);
  const rows = mod.clampRows(msg.rows);

  // A terminal is a SHELL, nothing more. PROMPIT does not know or care what you
  // run in it, which is why it can never be wrong about a CLI's flags, and why
  // a new provider needs no change here. `launch` is only a line typed for you
  // once the shell is up — the same keystrokes you would type yourself.
  // On Linux the shell is the operator's own login shell, chosen by the child
  // from $SHELL: PROMPIT grants itself no env read beyond HOME and PATH there.
  const comspec = IS_WIN ? mod.win32EnvVar("COMSPEC", sr) ?? winShell() : "";
  const launch = IS_WIN
    ? { file: comspec, commandLine: mod.quoteWindowsArg(comspec) }
    : { file: "", commandLine: "the login shell ($SHELL)" };
  const typed = typeof msg.launch === "string" ? msg.launch.slice(0, 200) : "";

  const id = "T" + (++termSeq);
  const win = new mod.OutputWindow(TERM_REPLAY_BYTES);
  let seen = 0;
  let announced = false;
  // The launch line is typed the moment the shell shows its prompt (v11.93).
  // A fixed wait used to come first: measured, the prompt appeared at 47 ms and
  // the line ran at 438 ms, so every start sat idle for most of 400 ms. The
  // wait is kept as the fallback, for a prompt this does not recognise.
  let typedSent = false, promptSeen = false, head = "";
  const headDec = new TextDecoder();
  const sendTyped = () => {
    if (typedSent || !typed) return;
    const t = terminals.get(id);
    if (!t || t.exited) return;
    typedSent = true;
    try { t.handle.write(new TextEncoder().encode(typed + "\r")); } catch { /* raced with exit */ }
  };

  let handle: import("./prompit_pty.ts").PtyHandle;
  try {
    handle = backend.spawn({
      file: launch.file,
      // The command line is built above, whole, so args stays empty and
      // nothing quotes it a second time.
      args: [],
      commandLine: launch.commandLine,
      cwd,
      cols, rows,
      stripEnv: TERM_STRIP_ENV,
      onData: (chunk) => {
        seen += chunk.length;
        win.push(chunk);
        if (typed && !typedSent && !promptSeen) {
          head = (head + headDec.decode(chunk, { stream: true })).slice(-512);
          if (termPromptShown(head)) { promptSeen = true; if (announced) sendTyped(); }
        }
        // The read pump starts inside spawn(), so the first bytes can arrive
        // BEFORE this terminal has been registered and announced. A client that
        // has not seen TERM_OPENED yet has nowhere to put them and drops them —
        // which silently swallowed the pseudo console's init sequence and any
        // error the child printed on its way out. Everything is in `win`
        // regardless, and TERM_OPENED carries it as the replay.
        if (announced) termBroadcastData({ event: "TERM_DATA", payload: { term_id: id, b64: toBase64(chunk) } });
      },
      onExit: (code) => {
        const t = terminals.get(id);
        if (t) { t.exited = true; t.exitCode = code; }
        // A session that exits having produced nothing is the signature of a
        // pseudo console the child never attached to. Say so once, here, rather
        // than leaving a blank panel and no explanation.
        console.log(`[prompit] terminal ${id} exited code ${code} after ${seen} bytes` +
          (seen === 0 ? ", the child produced no output at all, which usually means it never attached to the pseudo console" : ""));
        termBroadcast({ event: "TERM_EXIT", payload: { term_id: id, exit_code: code } });
      },
    });
  } catch (e) {
    sendSafe(socket, { event: "TERM_ERROR", payload: redactSecrets("The terminal did not start: " + (e instanceof Error ? e.message : String(e))) });
    return;
  }

  console.log(`[prompit] terminal ${id} -> ${launch.commandLine}  (cwd ${cwd}, ${cols}x${rows})` +
    (backend.cleanup ? `, ${backend.cleanup()}` : ""));

  const term: Term = {
    id, name: cleanTermName(msg.name, nextTermName()), project, cwd,
    handle, win, cols, rows, exited: false, exitCode: null, started: Date.now(),
    typed,
  };
  terminals.set(id, term);
  announced = true;
  // Typed, not passed as an argument: the shell owns its own command line, and
  // this is exactly the keystrokes you would have entered. It goes in once cmd
  // has printed its prompt, so the line never lands mid-render; if the prompt
  // came before this terminal was registered, now.
  if (typed) {
    if (promptSeen) sendTyped();
    setTimeout(sendTyped, 400);
  }
  // Carries whatever arrived while the pump was ahead of us, so the panel opens
  // showing the real first screen instead of starting mid-stream.
  termBroadcast({ event: "TERM_OPENED", payload: { ...termMeta(term), replay: toBase64(win.snapshot()) } });
}

/** cmd's default prompt, `C:\some\path>`, at the end of what the shell has
 *  printed so far, once the console's escape sequences are taken out. Pure, so
 *  it can be tested without a console. A customised prompt is not recognised,
 *  and the launch line then waits the fallback 400 ms, as it always did. */
export function termPromptShown(text: string): boolean {
  // The console places the prompt with a cursor move (ESC[4;1H, measured), not
  // a line break, so a move to a row counts as a new line before the rest of
  // the escape sequences are taken out.
  const plain = text.replace(/\x1b\[\d*(;\d*)?H/g, "\n")
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]/g, "");
  return /(^|[\r\n])[A-Za-z]:\\[^\r\n>]*>[ \t]*$/.test(plain);
}

export function termBackend(mod: PtyModule): import("./prompit_pty.ts").PtyBackend {
  if (!ptyBackend) ptyBackend = IS_WIN ? new mod.Win32PtyBackend(systemRoot()) : new mod.PosixPtyBackend();
  return ptyBackend;
}

export function termClose(id: string): void {
  const t = terminals.get(id);
  if (!t) return;
  terminals.delete(id);
  try { t.handle.kill(); } catch { /* already gone */ }
  termBroadcast({ event: "TERM_CLOSED", payload: { term_id: id } });
}

/** Closing PROMPIT closes every terminal it started. On Windows each handle
 *  owns a job object with KILL_ON_JOB_CLOSE, so this takes their child
 *  processes too; on Linux each shell is hung up and its tree signalled (see
 *  the POSIX banner in prompit_pty.ts for what survives an exit). */
export function killAllTerminals(): void {
  for (const t of terminals.values()) { try { t.handle.kill(); } catch { /* ignore */ } }
  terminals.clear();
}

/** Closing a PROJECT closes its terminals the same way. They used to survive
 *  invisibly — the panel lives in the project's tab, so closing the tab hid a
 *  still-running claude.exe with no way to reach it, which read as "the app
 *  died". Killing here is the documented contract (the process tree dies with
 *  the project) and each TERM_CLOSED tells every open UI to drop the panel. */
export function killProjectTerminals(project: string): void {
  for (const [id, t] of terminals) {
    if (t.project !== project) continue;
    try { t.handle.kill(); } catch { /* already gone */ }
    terminals.delete(id);
    termBroadcast({ event: "TERM_CLOSED", payload: { term_id: id } });
  }
}
