// prompit_wire.ts
// The wire and the log: the open sessions, sendSafe and broadcast (every event the page receives leaves through these two), the JSON response helper, and prompit.log with its one rotation. Everything the log takes is redacted.
//
// Moved out of prompit_server.ts byte-for-byte (v11.58). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { joinPath, statSafe } from "./prompit_core.ts";
import { SCRIPT_DIR } from "./prompit_config.ts";
import { redactSecrets } from "./prompit_secrets.ts";

// --- HTTP guards ------------------------------------------------------------
export function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" },
  });
}

// --- WebSocket pipeline -----------------------------------------------------
export interface Session {
  socket: WebSocket;
  tabRuns: Map<string, AbortController>;
  /** The "engine is not ours" warning is worth saying once, not every message. */
  warnedUnmanaged?: boolean;
  /** Said once: this engine accepted the thinking budget and then ignored it. */
  warnedBudgetIgnored?: boolean;
  /** Where this session's events go. Undefined means "the socket", which is
   *  every ordinary session. A PROP run has no socket: it sets this to a
   *  broadcast, so the run survives a page reload instead of dying with the
   *  tab that started it. */
  send?: (obj: Record<string, unknown>) => void;
}

/** Every open UI socket. Used for events that are not tied to one tab —
 *  llama.cpp status, its log, and crash notices. */
export const sessions = new Set<Session>();

export function broadcast(obj: unknown): void {
  // The one place worth logging from, when --log is on: everything the operator
  // is TOLD went wrong passes through here, so there is no separate list of
  // call sites to keep in step. Only the failures — a log of ordinary tokens
  // would be a transcript, and transcripts already have a home.
  if (logFile && obj && typeof obj === "object") {
    const ev = (obj as { event?: string }).event;
    if (ev === "ERROR" || ev === "LLAMA_CRASH" || ev === "NOTICE") {
      const p = (obj as { payload?: unknown }).payload;
      logLine(redactSecrets(`${ev}: ${typeof p === "string" ? p : JSON.stringify(p)}`).slice(0, 2000));   // redacted whole, then cut
    }
  }
  if (!sessions.size) return;
  // v12.69 (P4): turned into text once, not once per open page.
  let text: string;
  try { text = JSON.stringify(obj); } catch { return; }
  for (const sess of sessions) sendText(sess.socket, text);
}

/** broadcast() to the pages `want` takes, for a stream a page may be left out of for a while (v12.75, review V11: terminal
 *  output, prompit_terminals.ts). Not logged: nothing that comes this way is a failure. */
export function broadcastTo(obj: unknown, want: (socket: WebSocket) => boolean): void {
  if (!sessions.size) return;
  let text: string;
  try { text = JSON.stringify(obj); } catch { return; }
  for (const sess of sessions) if (want(sess.socket)) sendText(sess.socket, text);
}

/** Optimization wave 1: what one page may leave waiting in THIS process's memory before its socket is closed. A page that
 *  stopped reading holds everything sent to it (bufferedAmount); the terminal's own cap (TERM_BACKLOG_BYTES, 8 MiB,
 *  prompit_terminals.ts) acts first, and this one, 8 times that, covers every other event. Past it the page is sent
 *  nothing more: its socket is closed with WIRE_BACKLOG_CLOSE_CODE, and the page's reconnect, once it reads again, gets
 *  the current state as any reconnect does. Nothing is dropped from a socket that stays open. */
export const WIRE_BACKLOG_BYTES = 64 * 1024 * 1024;
/** The close code a page too far behind is closed with (4000-4999 is for applications, RFC 6455 7.4.2). */
export const WIRE_BACKLOG_CLOSE_CODE = 4008;
/** The sockets closed for being too far behind: each is said once and closed once. */
const wireBehind = new WeakSet<WebSocket>();

/** Can this socket be sent more? Open, and not past WIRE_BACKLOG_BYTES; one past it is closed here, once. */
function wireRoom(socket: WebSocket): boolean {
  if (socket.readyState !== 1 || wireBehind.has(socket)) return false;
  // Only a number past the cap closes it: an object that does not say how much waits (a stand-in) is sent as before.
  if (!(socket.bufferedAmount > WIRE_BACKLOG_BYTES)) return true;
  wireBehind.add(socket);
  console.log(`[prompit] a page is more than ${WIRE_BACKLOG_BYTES / 1048576} MiB behind on what it is sent; its connection is closed and it is sent no more, and it gets the current state when it reconnects`);
  try { socket.close(WIRE_BACKLOG_CLOSE_CODE, "too far behind"); } catch { /* already closing */ }
  return false;
}

export function sendSafe(socket: WebSocket, obj: unknown): void {
  try { if (wireRoom(socket)) socket.send(JSON.stringify(obj)); } catch { /* socket closing */ }
}

function sendText(socket: WebSocket, text: string): void {
  try { if (wireRoom(socket)) socket.send(text); } catch { /* socket closing */ }
}

/* --- the optional local log -------------------------------------------------
 *
 * OFF unless `--log` is passed. Nothing is written, and no file is created,
 * unless the operator asks for one.
 *
 * §4.2 removed the log file that used to be written on every launch, and that
 * was right: it captured the session's access URL and token, and nobody had
 * asked for it. What is missing now is the other half — when something fails on
 * a machine that is not this one, there is nothing to look at afterwards.
 * `--doctor` describes the setup BEFORE a run; this is what survives one.
 *
 * Three rules, all load-bearing:
 *   - opt-in, never on by default;
 *   - every line goes through redactSecrets, exactly like the transcript and
 *     the engine's own output;
 *   - the token is never written, because the token is what the file would be
 *     worth stealing for. The startup banner is not logged for that reason.
 *
 * It is a plain file on their disk beside PROMPIT. It is never uploaded; there is
 * nowhere for it to be uploaded to.
 */
export const LOG_MAX_BYTES = 2 * 1024 * 1024;

export let logFile: string | null = null;
/** What the log holds now, in bytes (v12.69, P4): it is rotated when a line would take it past LOG_MAX_BYTES. */
let logBytes = 0;
const logEnc = new TextEncoder();

export function openLog(file = joinPath(SCRIPT_DIR, "prompit.log")): void {
  logFile = file;
  try {
    // One rotation, so a long-running session cannot fill a disk and the
    // previous run is still there to compare against.
    const st = statSafe(logFile);
    if (st && st.size > LOG_MAX_BYTES) Deno.renameSync(logFile, logFile + ".1");
  } catch { /* first run, or the old file is held open elsewhere */ }
  logBytes = statSafe(logFile)?.size ?? 0;
  logLine(`--- PROMPIT started, Deno ${Deno.version.deno} on ${Deno.build.os} ---`);
}

/** No log (v12.69): how the suite goes back after opening one in a temporary folder (openLog's `file`). */
export function closeLog(): void { logFile = null; logBytes = 0; }

export function logLine(text: string): void {
  if (!logFile) return;
  const line = `${new Date().toISOString()}  ${redactSecrets(text)}\n`;
  const n = logEnc.encode(line).length;
  // v12.69 (P4): the same one rotation during the session, not only at its start: a long session grew the file without
  // end, which is what the rotation was for. The file held open elsewhere: it keeps growing rather than losing a line.
  if (logBytes > 0 && logBytes + n > LOG_MAX_BYTES) {
    try { Deno.renameSync(logFile, logFile + ".1"); logBytes = 0; } catch { /* kept */ }
  }
  try {
    Deno.writeTextFileSync(logFile, line, { append: true });
    logBytes += n;
  } catch { /* a log that cannot be written must never break the run */ }
}
