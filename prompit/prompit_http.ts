// prompit_http.ts
// The app listener's two halves (v11.66): the socket (START_GEN, ABORT, the terminal frames, and what a closing page takes with it) and the router, which checks Host, Origin and the token before any route. They call each other, so they live together.
//
// Moved out of prompit_server.ts byte-for-byte (v11.66). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { type Session, broadcast, sessions, sendSafe, json } from "./prompit_wire.ts";
import { llamaStatus, portRestoreWarning, clearPortRestoreWarning, autoHandoffTokens, SAMPLING, llamaStatusEndpoint, llamaModelsEndpoint, llamaFreePortEndpoint, llamaTuneEndpoint, llamaFitEndpoint, llamaSettingsEndpoint, llamaLoadsEndpoint, strataTuneEndpoint, modelContextTokens } from "./prompit_engine.ts";
import { terminals, sendTermList, termOpen, fromBase64, termClose, cleanTermName, termBroadcast } from "./prompit_terminals.ts";
import { restoreHeldFor, abortProjectRun, readyHeld, operatorLoopProjects } from "./prompit_runs.ts";
import { runGeneration, propStatus, propWorkingInFolder } from "./prompit_run.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { ptyMod } from "./prompit_sandbox.ts";
import { hostAllowed, originAllowed, authOk, onAuthRefused } from "./prompit_auth.ts";
import { APP_HOSTS, PAGE_SCRIPTS } from "./prompit_config.ts";
import { serveStylesheet, serveAsset, serveIndex, serveTokenGate, LOGO_CSP } from "./prompit_assets.ts";
import { getConfig, getProjects, addProject, outboxListRoute, outboxDecideEndpoint, outboxImageEndpoint, outboxVideoEndpoint, outboxFileEndpoint, outboxSoundEndpoint, openProject, closeProject, removeProject, fsList, workspaceTree, readFileEndpoint, writeFileEndpoint, readPrompitEndpoint, writePrompitEndpoint, termAttachEndpoint } from "./prompit_projects.ts";
import { chatsHomeEndpoint } from "./prompit_chats.ts";
import { propCreate, propRename, propRemove, propPartnerEndpoint, propAddTask, propDropTask, propStopEndpoint, propForgetTask, propClearTasks, stopEverythingEndpoint, propSetCeiling, propSetQuick, propSetSelfSched, propToggleReminder, propDropReminder, propSetWatch, propAddSchedule, propToggleSchedule, propApproveSchedule, profilesListEndpoint, profilesSaveEndpoint, profilesDropEndpoint, propDropSchedule, propTasksEndpoint, propTaskEndpoint, propThinkingEndpoint, reportGetEndpoint, reportSetEndpoint, readyStatusEndpoint, readyStartEndpoint, readyStopEndpoint, propIssuesWake } from "./prompit_propdesk.ts";
import { loopAuditClearEndpoint, loopAuditEndpoint, loopAuditVerifyEndpoint, alertsEndpoint, snapshotsListEndpoint, snapshotDiffEndpoint, snapshotRestoreEndpoint, snapshotClearEndpoint, workspaceDeleteEndpoint, getChatEndpoint, sessionsListEndpoint, sessionCostEndpoint, sessionNewEndpoint, sessionOpenEndpoint, sessionRenameEndpoint, chatTitleEndpoint, sessionDeleteEndpoint, chatExportEndpoint, creditsEndpoint, skillsListEndpoint, skillSaveEndpoint, skillDeleteEndpoint, skillRenameEndpoint, skillsRevealEndpoint, samplingEndpoint, prefsGetEndpoint, prefsPostEndpoint, llamaStartEndpoint, llamaStopEndpoint, llamaRestartEndpoint, imageStatusEndpoint, imageSettingsEndpoint, videoStatusEndpoint, videoSettingsEndpoint, audioStatusEndpoint, audioSettingsEndpoint, audioTranscribeEndpoint, audioDictateEndpoint, audioSpeakEndpoint, audioSpeakFileEndpoint, decisionStatusEndpoint, decisionSettingsEndpoint, decisionStartEndpoint, decisionStopEndpoint, embedStatusEndpoint, embedSettingsEndpoint, embedIndexEndpoint, embedSearchEndpoint } from "./prompit_api.ts";
import { roundTo1024, stateReadOnlyNotice, appendAlert } from "./prompit_state.ts";
import { imageCardHeld, imageStatus } from "./prompit_imagegen.ts";
import { audioStatus, audioLoaded } from "./prompit_audio.ts";
import { embedStatus } from "./prompit_embed.ts";
import { supportStatusEndpoint, supportAnswerEndpoint, supportFaqEndpoint, supportDropEndpoint, supportStarterEndpoint, supportResumeAutoEndpoint } from "./prompit_support.ts";
import { issuesStatusEndpoint, issuesAsideEndpoint, issuesShotEndpoint, issuesShotDeleteEndpoint, issuesStarterEndpoint, issuesActEndpoint, issuesNotSecurityEndpoint, issuesSortNowEndpoint } from "./prompit_issues.ts";
import { loadProp } from "./prompit_propstate.ts";
import { deployStatusEndpoint, deployDirsEndpoint, deploySignEndpoint, deployShelfSealEndpoint, deploySealKeyEndpoint, deploySealKeyReplaceEndpoint, deploySealKeyTrustEndpoint, shelfStatusEndpoint, deployMoveKeyEndpoint, deployGotifyInstallEndpoint, deployGotifyLauncherEndpoint, deployCourierInstallEndpoint, deployCourierRestartEndpoint, deployConnectorsEndpoint, deployConnectorsSaveEndpoint, deployTelegramSaveEndpoint, deploySlackSaveEndpoint, deployEmailSaveEndpoint, deployConnectorResetEndpoint, deployConnectorsTestEndpoint, deployOpenEndpoint, deployAutostartEndpoint, deployRunTaskEndpoint, deployStartEndpoint, deployElevatedEndpoint, deployDirs, readCourierStatus, courierStartNoteHeld, clearCourierStartNote } from "./prompit_deploy.ts";
import { libraryCatalogEndpoint, libraryGetEndpoint } from "./prompit_libcatalog.ts";
import { enginesStatusEndpoint, enginesDownloadEndpoint, enginesCancelEndpoint, enginesUseEndpoint, enginesRemoveEndpoint, enginesMismatchSeenEndpoint } from "./prompit_engines.ts";
import { updateConnectNotice, updateStatusEndpoint, updateCheckEndpoint, updateBackEndpoint, updateConfirmEndpoint, updateCancelEndpoint, updateCloseEndpoint } from "./prompit_update.ts";
import { updateRepoStatusEndpoint, updateRepoConsentEndpoint, updateRepoCheckEndpoint, updateRepoDailyEndpoint, updateRepoDownloadEndpoint, updateRepoInstallEndpoint } from "./prompit_updaterepo.ts";
import { meterEndpoint } from "./prompit_meter.ts";

/** Controllers of LOOP runs. A loop outlives the page that started it (§4.5l):
 *  the socket closing must not abort it, exactly as a Prop's run survives a
 *  reload. Weak, so an ended run's controller costs nothing to forget. */
export const loopControllers = new WeakSet<AbortController>();

/** What a closing socket takes with it: every chat run — a conversation
 *  with a person who just left — but NOT a loop run,
 *  which was told to work unattended. A kept run's events are rerouted to
 *  broadcast so a reloaded page can pick the stream back up (the frontend
 *  re-routes by project when the tab id no longer resolves). Returns how many
 *  were kept, so the test can see it. */
export function releaseSessionRuns(session: Session): number {
  let kept = 0;
  for (const c of session.tabRuns.values()) {
    if (loopControllers.has(c)) { kept++; continue; }
    try { c.abort(); } catch { /* already gone */ }
  }
  if (kept) session.send = (o) => broadcast(o);
  return kept;
}

/** What a page that has just connected needs to hear (3 November 2026: sent only once its socket is open, see setupSocket). Each
 *  fact is read now, not at the upgrade: a run can end between the two. */
function sendConnectState(socket: WebSocket): void {
  // Bring a newly-connected UI up to date immediately.
  sendSafe(socket, { event: "LLAMA_STATUS", payload: llamaStatus() });
  // v12.75: and the picture being made, if one is: the engine chip shows it, and a page that connects mid-picture (or
  // reconnects after one ended) would otherwise keep what it last heard.
  sendSafe(socket, { event: "IMAGE_STATUS", payload: imageStatus() });
  sendSafe(socket, { event: "AUDIO_STATUS", payload: audioStatus(), loaded: audioLoaded() });
  sendSafe(socket, { event: "EMBED_STATUS", payload: embedStatus() });
  // v12.69 (B3): the operator's loops still running. A closing socket aborts chat runs but not loops, so a page that
  // reconnects learns here which of its runs survived instead of calling them aborted (and then superseding a live
  // one with its next Send).
  sendSafe(socket, { event: "RUNS_ACTIVE", payload: { loops: operatorLoopProjects() } });
  // v12.69 (B26): a session that cannot save its settings says so to every page, not only to the console.
  // v12.94: `once`: a page says it once however often its socket reconnects; a reload says it again.
  { const ro = stateReadOnlyNotice(); if (ro) sendSafe(socket, { event: "NOTICE", payload: ro, once: "read-only" }); }
  // Next version: an update refused or put back at this start, in red, the same way (prompit_update.ts).
  { const up = updateConnectNotice(); if (up) sendSafe(socket, { event: "NOTICE", payload: up, once: "update-result", error: true }); }
  // 25 November 2026: what the courier's update at start-up came to, held until a page has really been told.
  { const cn = courierStartNoteHeld(); if (cn && socket.readyState === 1) {
    let sent = false;
    try { socket.send(JSON.stringify({ event: "NOTICE", payload: cn.text, error: cn.error, once: "courier-update" })); sent = true; }
    catch { /* socket closing: kept for the next page */ }
    if (sent) clearCourierStartNote();
  } }
  // Terminals outlive the socket, so a reload reattaches to what is running
  // rather than starting from an empty screen.
  if (terminals.size) sendTermList(socket).catch(() => {});
  // Held from module load, because nothing was listening then. Sent once: this
  // is a fact about how PROMPIT was launched, not a per-tab event. 3 November 2026: cleared only once it has really gone out
  // (sendSafe drops a frame silently), so a socket that closes before it opens leaves it held for the next page.
  if (portRestoreWarning && socket.readyState === 1) {
    let sent = false;
    try { socket.send(JSON.stringify({ event: "LLAMA_LOG", severity: "warn", payload: `[prompit] ${portRestoreWarning}` })); sent = true; }
    catch { /* socket closing: kept for the next page */ }
    if (sent) clearPortRestoreWarning();
  }
}

export function setupSocket(socket: WebSocket): void {
  const session: Session = { socket, tabRuns: new Map() };
  sessions.add(session);
  // 3 November 2026: what a connecting page is told goes out once the socket is OPEN. setupSocket runs straight after
  // Deno.upgradeWebSocket, while the socket is still CONNECTING, and sendSafe drops anything sent then: everything it
  // sent was lost at every real connect (measured on Windows: readyState 0 here). A socket that is already open (the
  // tests' fake one) is told at once. onmessage and onclose are still assigned below, straight away.
  if (socket.readyState === 1) sendConnectState(socket);
  else socket.addEventListener("open", () => sendConnectState(socket), { once: true });
  socket.onmessage = (ev: MessageEvent) => {
    let msg: Record<string, any>;
    try { msg = JSON.parse(ev.data); } catch { sendSafe(socket, { event: "ERROR", payload: "Malformed JSON frame received." }); return; }
    // v12.75 (review): a frame that parses to anything but an object is refused here. `msg.action` on null threw out of
    // this handler, and an exception there ends the whole server (measured).
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) { sendSafe(socket, { event: "ERROR", payload: "A frame must be a JSON object." }); return; }
    const action = msg.action;
    if (action === "START_GEN") {
      const tabId = String(msg.tab_id ?? "default");
      // A rollback restore holds the project (v11.50). Claiming it now would
      // supersede that hold and start writing into a tree the restore is
      // halfway through replacing, so the run is refused before it exists.
      if (restoreHeldFor(String(msg.project ?? ""))) {
        sendSafe(socket, { event: "ERROR", tab_id: tabId, payload: "A rollback restore is running in this project. Wait for it to finish, then send again." });
        sendSafe(socket, { event: "DONE", tab_id: tabId, payload: { errored: true, iterations: 0, mode: String(msg.mode ?? "oneshot"), stop_reason: "error" } });
        return;
      }
      // v12.64: nor while the check before leaving runs (readyHeld): its sandbox legs re-measure wall flags a run reads.
      if (readyHeld()) {
        sendSafe(socket, { event: "ERROR", tab_id: tabId, payload: "PROMPIT is running its CHECK BEFORE LEAVING (PROPS). Nothing starts until it ends; send again then." });
        sendSafe(socket, { event: "DONE", tab_id: tabId, payload: { errored: true, iterations: 0, mode: String(msg.mode ?? "oneshot"), stop_reason: "error" } });
        return;
      }
      // v12.72: nor while an image has the card (its profile does not keep the chat engine loaded): a run started now would
      // find no engine, or load one into memory sd-cli is using.
      {
        const held = imageCardHeld();
        if (held) {
          sendSafe(socket, { event: "ERROR", tab_id: tabId, payload: `Not started: ${held}. Send again then.` });
          sendSafe(socket, { event: "DONE", tab_id: tabId, payload: { errored: true, iterations: 0, mode: String(msg.mode ?? "oneshot"), stop_reason: "error" } });
          return;
        }
      }
      // v12.69 (B1): Prop and CLI mode start nothing from the composer. A Prop takes tasks (ADD TASK), and CLI mode is the
      // terminals; runGeneration runs anything but "loop" as Pep, so a "butler" frame ran Pep in the Prop's folder and
      // superseded the Prop's task in flight. Refused before any run is claimed or superseded.
      const askedMode = String(msg.mode ?? "");
      if (askedMode === "butler" || askedMode === "cli") {
        sendSafe(socket, { event: "ERROR", tab_id: tabId, payload: askedMode === "butler"
          ? "Prop mode takes tasks: press ADD TASK to queue this for the Prop. Nothing was started."
          : "Pipe mode runs in the terminal. Nothing was started." });
        sendSafe(socket, { event: "DONE", tab_id: tabId, payload: { errored: true, iterations: 0, mode: askedMode, stop_reason: "error" } });
        return;
      }
      // v12.69 (B25): nor in a folder whose Prop has taken a task. From the pick to the run's own claim there are minutes
      // (the engine waking, the rollback point), and a run started there was aborted without a word when the Prop's
      // claim arrived; started during the task, it ended the Prop's task instead. Compared by folder (chatKey), so
      // a second name on the same folder counts.
      {
        const p = String(msg.project ?? "");
        if (p && propWorkingInFolder(p)) {
          sendSafe(socket, { event: "ERROR", tab_id: tabId, payload: "This folder's Prop is working on a task. Wait for it to finish, or stop it in PROPS, then send again." });
          sendSafe(socket, { event: "DONE", tab_id: tabId, payload: { errored: true, iterations: 0, mode: String(msg.mode ?? "oneshot"), stop_reason: "error" } });
          return;
        }
      }
      const prev = session.tabRuns.get(tabId);
      if (prev) prev.abort(); // supersede only THIS tab's run
      const controller = new AbortController();
      session.tabRuns.set(tabId, controller);
      // A loop is unattended work: it must survive its page reloading (§4.5l).
      if (String(msg.mode ?? "") === "loop") loopControllers.add(controller);
      // Never left un-caught. A throw from the few statements before its own
      // try block would be an unhandled rejection with the controller already
      // registered, so DONE never fires and the tab sticks at "generating" —
      // and in loop mode nobody is watching to notice.
      runGeneration(session, msg, controller, tabId).catch((e) => {
        console.error(`[prompit] generation for tab ${tabId} failed outside its own handler: ${e}`);
        if (session.tabRuns.get(tabId) === controller) session.tabRuns.delete(tabId);
        sendSafe(session.socket, { event: "ERROR", tab_id: tabId, payload: redactSecrets(`Generation failed to start: ${e instanceof Error ? e.message : String(e)}`) });
        sendSafe(session.socket, { event: "DONE", tab_id: tabId, payload: { errored: true, iterations: 0, mode: String(msg.mode ?? "oneshot"), stop_reason: "error" } });
      });
    } else if (action === "ABORT") {
      const tabId = String(msg.tab_id ?? "default");
      const c = session.tabRuns.get(tabId);
      if (c) { c.abort(); sendSafe(socket, { event: "TOKEN", tab_id: tabId, payload: "\n\n[ABORTED BY USER]" }); }
      else {
        // A reloaded page's session has no controller for a loop that survived
        // its old socket — but the project registry does (§4.1p, §4.5l).
        const proj = String(msg.project ?? "");
        if (proj && abortProjectRun(proj)) {
          sendSafe(socket, { event: "TOKEN", tab_id: tabId, payload: "\n\n[ABORTED BY USER]" });
        } else {
          // 3 November 2026: no run to stop, here or in the registry. A tab still showing a Pump then lost the run's DONE (it
          // ended while the page was away), and HALT used to answer nothing, leaving the tab WORKING for good. The
          // operator's loops still running are named for this tab alone, and the page ends the tab, or keeps it if its
          // folder's Pump is still going (applyRunsActive).
          sendSafe(socket, { event: "RUNS_ACTIVE", tab_id: tabId, payload: { loops: operatorLoopProjects() } });
        }
      }
    // SHELL_EXEC, the operator's command box, went in v12.38: its page control had gone long before
    // (no page file sent it) and it was an unsandboxed command path with no caller. An old page that
    // still sends it gets the "Unknown action" error below; the terminal is the operator's shell.
    } else if (action === "TERM_LIST") {
      sendTermList(socket).catch(() => {});
    } else if (action === "TERM_OPEN") {
      // async: the pty module is imported on first use
      termOpen(session, msg).catch((e) => {
        sendSafe(socket, { event: "TERM_ERROR", payload: redactSecrets("The terminal did not start: " + (e instanceof Error ? e.message : String(e))) });
      });
    } else if (action === "TERM_INPUT") {
      const t = terminals.get(String(msg.term_id ?? ""));
      const bytes = typeof msg.b64 === "string" ? fromBase64(msg.b64) : null;
      if (t && !t.exited && bytes) {
        try { t.handle.write(bytes); } catch { /* raced with exit */ }
      }
    } else if (action === "TERM_RESIZE") {
      const t = terminals.get(String(msg.term_id ?? ""));
      if (t && !t.exited && ptyMod) {
        t.cols = ptyMod.clampCols(msg.cols);
        t.rows = ptyMod.clampRows(msg.rows);
        try { t.handle.resize(t.cols, t.rows); } catch { /* raced with exit */ }
      }
    } else if (action === "TERM_CLOSE") {
      termClose(String(msg.term_id ?? ""));
    } else if (action === "TERM_RENAME") {
      const t = terminals.get(String(msg.term_id ?? ""));
      if (t) {
        t.name = cleanTermName(msg.name, t.name);
        termBroadcast({ event: "TERM_RENAMED", payload: { term_id: t.id, name: t.name } });
      }
    } else {
      sendSafe(socket, { event: "ERROR", payload: `Unknown action: ${JSON.stringify(action)}` });
    }
  };
  socket.onclose = () => {
    sessions.delete(session);
    releaseSessionRuns(session);   // aborts all but loop runs; see §4.5l
  };
}

// --- The gate's watch (audit M7.2) -----------------------------------------
/** A request refused at the gate: a Host that is not PROMPIT's (DNS rebinding), an Origin that is not (another site's
 *  page), or a launch token that was presented and wrong. None is answered; until now none was recorded either. A wrong
 *  Host or Origin never comes from PROMPIT's own page, so the first one raises an alert. A wrong token does (a tab left
 *  open across a restart sends its old one with every poll), so only GATE_TOKEN_ALERT_AT of them inside GATE_WINDOW_MS
 *  raise one. After an alert, the same kind waits GATE_QUIET_MS before another, which then counts what came between. The
 *  alert names the kind and the count only: no header a stranger chose is written anywhere. */
export type GateKind = "host" | "origin" | "token";
export const GATE_TOKEN_ALERT_AT = 50;
export const GATE_WINDOW_MS = 10 * 60_000;
export const GATE_QUIET_MS = 60 * 60_000;
const gateWatch: Record<GateKind, { times: number[]; since: number; quietUntil: number }> = {
  host: { times: [], since: 0, quietUntil: 0 }, origin: { times: [], since: 0, quietUntil: 0 }, token: { times: [], since: 0, quietUntil: 0 },
};
const GATE_WORDS: Record<GateKind, string> = {
  host: "with a Host that is not PROMPIT's address (a page on another domain pointed at this PC)",
  origin: "from a page of another site or address",
  token: "with a wrong launch token",
};
/** Count one refusal of `kind` at `now`; the alert's detail when this one raises it, else null. Exported for the suite. */
export function gateRefused(kind: GateKind, now = Date.now(), alert: typeof appendAlert = appendAlert): string | null {
  const w = gateWatch[kind];
  w.since++;
  w.times = w.times.filter((t) => now - t < GATE_WINDOW_MS);
  w.times.push(now);
  if (now < w.quietUntil) return null;
  if (w.times.length < (kind === "token" ? GATE_TOKEN_ALERT_AT : 1)) return null;
  const detail = `${w.since} request${w.since === 1 ? "" : "s"} refused ${GATE_WORDS[kind]}; ${w.times.length} in the last ${GATE_WINDOW_MS / 60_000} minutes`;
  w.quietUntil = now + GATE_QUIET_MS;
  w.since = 0;
  try { alert("gate-refused", "", detail, "warn"); } catch { /* the gate's answer never depends on its watch */ }
  return detail;
}
/** For the suite: forget every count. */
export function forgetGateWatch(): void {
  for (const w of Object.values(gateWatch)) { w.times = []; w.since = 0; w.quietUntil = 0; }
}
onAuthRefused(() => { gateRefused("token"); });

// --- Router -----------------------------------------------------------------
export function handler(req: Request): Response | Promise<Response> {
  const url = new URL(req.url);
  const { pathname } = url;
  const method = req.method;

  // 1. Host check — closes DNS rebinding for every route below.
  if (!hostAllowed(req, APP_HOSTS)) { gateRefused("host"); return json({ error: "bad host" }, 403); }
  // 2. Origin check — closes cross-origin calls and WebSocket hijacking.
  if (!originAllowed(req)) { gateRefused("origin"); return json({ error: "bad origin" }, 403); }

  if (pathname === "/ws") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "expected websocket upgrade" }, 426);
    // WebSockets are exempt from CORS, so this token is what actually stops a
    // drive-by page from opening the socket and running shell commands.
    if (!authOk(req, url)) return json({ error: "unauthorized" }, 401);
    const { socket, response } = Deno.upgradeWebSocket(req);
    setupSocket(socket);
    return response;
  }

  // The stylesheet is a static asset with no secrets in it, and a <link>
  // subresource cannot carry the token header — so it sits before the gate.
  if (pathname === "/prompit.css" && method === "GET") return serveStylesheet();
  // The highlighter is a static asset like the stylesheet: no secrets, and a
  // <script src> subresource cannot carry the token header.
  if (pathname === "/prompit_highlight.js" && method === "GET") return serveAsset("prompit_highlight.js", "text/javascript; charset=utf-8");
  // The Promport scene (v11.41): loaded by the page on demand, same standing
  // as the highlighter — static, no secrets, runs in the app origin, signed.
  if (pathname === "/prompit_promport.js" && method === "GET") return serveAsset("prompit_promport.js", "text/javascript; charset=utf-8");
  // The terminal emulator, same reasoning as the two above: vendored, static,
  // no secrets, and a subresource cannot carry the token header.
  if (pathname === "/prompit_xterm.js" && method === "GET") return serveAsset("prompit_xterm.js", "text/javascript; charset=utf-8");
  if (pathname === "/prompit_xterm_fit.js" && method === "GET") return serveAsset("prompit_xterm_fit.js", "text/javascript; charset=utf-8");
  if (pathname === "/prompit_xterm.css" && method === "GET") return serveAsset("prompit_xterm.css", "text/css; charset=utf-8");
  // The two service logos DEPLOY shows (v12.8), same standing: static, no secrets, signed, and a
  // CSS mask or <img> subresource cannot carry the token header. Each carries LOGO_CSP, so an SVG
  // opened directly runs nothing.
  if (pathname === "/prompit_logo_discord.svg" && method === "GET") return serveAsset("prompit_logo_discord.svg", "image/svg+xml", { "content-security-policy": LOGO_CSP });
  if (pathname === "/prompit_logo_gotify.svg" && method === "GET") return serveAsset("prompit_logo_gotify.svg", "image/svg+xml", { "content-security-policy": LOGO_CSP });

  // The page's own script files (v11.67). UNLIKE the assets above these sit BEHIND the gate: the
  // page is only ever served to a holder of the token, serving it sets the cookie, and a
  // same-origin <script src> request carries that cookie, so the page's own tab always passes
  // and nothing else does. An exact list, never a pattern over the install folder.
  if (method === "GET" && PAGE_SCRIPTS.includes(pathname.slice(1))) {
    if (!authOk(req, url)) return json({ error: "unauthorized" }, 401);
    return serveAsset(pathname.slice(1), "text/javascript; charset=utf-8");
  }

  if (pathname === "/" && method === "GET") {
    return authOk(req, url) ? serveIndex() : serveTokenGate();
  }

  if (pathname.startsWith("/api/")) {
    if (!authOk(req, url)) return json({ error: "unauthorized" }, 401);
    if (pathname === "/api/config" && method === "GET") return getConfig();
    if (pathname === "/api/projects" && method === "GET") return getProjects();
    if (pathname === "/api/projects" && method === "POST") return addProject(req);
    // POST because it CREATES and registers a folder. A GET that mutates is
    // exactly what the route-table test refuses (v11.30).
    if (pathname === "/api/chats/home" && method === "POST") return chatsHomeEndpoint();
    // The Prop routes keep their name, `/api/butler/...`, since the v12.65 rename: an open page calls them.
    if (pathname === "/api/butler" && method === "GET") return json(propStatus());
    if (pathname === "/api/butler/create" && method === "POST") return propCreate(req);
    if (pathname === "/api/butler/rename" && method === "POST") return propRename(req);
    if (pathname === "/api/butler/remove" && method === "POST") return propRemove(req);
    if (pathname === "/api/butler/partner" && method === "POST") return propPartnerEndpoint(req);
    if (pathname === "/api/butler/task" && method === "POST") return propAddTask(req);
    if (pathname === "/api/butler/task/drop" && method === "POST") return propDropTask(req);
    if (pathname === "/api/butler/stop" && method === "POST") return propStopEndpoint(req);
    if (pathname === "/api/butler/task/forget" && method === "POST") return propForgetTask(req);
    if (pathname === "/api/butler/tasks/clear" && method === "POST") return propClearTasks(req);
    if (pathname === "/api/loop/audit/clear" && method === "POST") return loopAuditClearEndpoint(req);
    if (pathname === "/api/stop-all" && method === "POST") return stopEverythingEndpoint(req);
    // v12.64: the morning report's time, and the check before leaving.
    if (pathname === "/api/report" && method === "GET") return reportGetEndpoint();
    if (pathname === "/api/report" && method === "POST") return reportSetEndpoint(req);
    if (pathname === "/api/ready" && method === "GET") return readyStatusEndpoint();
    if (pathname === "/api/ready" && method === "POST") return readyStartEndpoint();
    if (pathname === "/api/ready/stop" && method === "POST") return readyStopEndpoint();
    if (pathname === "/api/butler/ceiling" && method === "POST") return propSetCeiling(req);
    // v12.70: QUICK ANSWERS, per Prop.
    if (pathname === "/api/butler/quick" && method === "POST") return propSetQuick(req);
    // Prop: Set a reminder when asked: SELF-SCHEDULING per Prop, and a reminder's ON/OFF and x in ACTIVE TASKS.
    if (pathname === "/api/butler/selfsched" && method === "POST") return propSetSelfSched(req);
    if (pathname === "/api/butler/reminder/toggle" && method === "POST") return propToggleReminder(req);
    if (pathname === "/api/butler/reminder/drop" && method === "POST") return propDropReminder(req);
    if (pathname === "/api/butler/watch" && method === "POST") return propSetWatch(req);
    if (pathname === "/api/butler/schedule" && method === "POST") return propAddSchedule(req);
    if (pathname === "/api/butler/schedule/toggle" && method === "POST") return propToggleSchedule(req);
    if (pathname === "/api/butler/schedule/approve" && method === "POST") return propApproveSchedule(req);
    if (pathname === "/api/profiles" && method === "GET") return profilesListEndpoint();
    // The AUTO handoff figure for a given context, from the same function
    // the loop uses at run time. Read-only; the profile editor shows it
    // while its CTX slider moves, so the formula lives in one place.
    if (pathname === "/api/loop/handoff-auto" && method === "GET") {
      const ctx = roundTo1024(Math.min(1_048_576, Math.max(0, parseInt(url.searchParams.get("ctx") ?? "0", 10) || 0)));
      return json({ ok: true, ctx, tokens: autoHandoffTokens(ctx, SAMPLING.max_tokens) });
    }
    if (pathname === "/api/profiles/save" && method === "POST") return profilesSaveEndpoint(req);
    if (pathname === "/api/profiles/drop" && method === "POST") return profilesDropEndpoint(req);
    if (pathname === "/api/butler/schedule/drop" && method === "POST") return propDropSchedule(req);
    if (pathname === "/api/butler/tasks" && method === "GET") return propTasksEndpoint(url);
    if (pathname === "/api/butler/task" && method === "GET") return propTaskEndpoint(url);
    if (pathname === "/api/butler/thinking" && method === "GET") return propThinkingEndpoint(url);
    // v12.30: the SUPPORT view. Behind the token like every /api route; the customers' words it
    // returns are data, set as text by the page.
    if (pathname === "/api/support" && method === "GET") return supportStatusEndpoint(url, modelContextTokens(), (p) => !!loadProp(p));
    if (pathname === "/api/support/answer" && method === "POST") return supportAnswerEndpoint(req, deployDirs().courier);
    if (pathname === "/api/support/faq" && method === "POST") return supportFaqEndpoint(req);
    if (pathname === "/api/support/drop" && method === "POST") return supportDropEndpoint(req);
    if (pathname === "/api/support/starter" && method === "POST") return supportStarterEndpoint(req);
    if (pathname === "/api/support/resume-auto" && method === "POST") return supportResumeAutoEndpoint();
    // The ISSUES view (an issue desk's tickets). Behind the token like every /api route; the people's words it returns are
    // data, set as text by the page.
    if (pathname === "/api/issues" && method === "GET") return issuesStatusEndpoint(url, readCourierStatus(deployDirs().courier), (p) => !!loadProp(p), deployDirs().courier);
    if (pathname === "/api/issues/aside" && method === "POST") return issuesAsideEndpoint(req);
    // A screenshot kept with a ticket, only when the operator presses view, and its delete (cannot be undone).
    if (pathname === "/api/issues/shot" && method === "GET") return issuesShotEndpoint(url, deployDirs().courier);
    if (pathname === "/api/issues/shot/delete" && method === "POST") return issuesShotDeleteEndpoint(req, deployDirs().courier);
    if (pathname === "/api/issues/starter" && method === "POST") return issuesStarterEndpoint(req);
    if (pathname === "/api/issues/act" && method === "POST") return issuesActEndpoint(req);
    if (pathname === "/api/issues/not-security" && method === "POST") return issuesNotSecurityEndpoint(req);
    if (pathname === "/api/issues/sort-now" && method === "POST") return issuesSortNowEndpoint(req, propIssuesWake);
    if (pathname === "/api/loop/audit" && method === "GET") return loopAuditEndpoint(url);
    if (pathname === "/api/loop/audit/verify" && method === "GET") return loopAuditVerifyEndpoint(url);
    if (pathname === "/api/alerts" && method === "GET") return alertsEndpoint(url);
    if (pathname === "/api/snapshots" && method === "GET") return snapshotsListEndpoint(url);
    if (pathname === "/api/snapshots/diff" && method === "GET") return snapshotDiffEndpoint(url);
    if (pathname === "/api/snapshots/restore" && method === "POST") return snapshotRestoreEndpoint(req);
    if (pathname === "/api/snapshots/clear" && method === "POST") return snapshotClearEndpoint(req);
    if (pathname === "/api/deploy/status" && method === "GET") return deployStatusEndpoint();
    if (pathname === "/api/shelf" && method === "GET") return shelfStatusEndpoint();
    // v12.96: LIBRARY's recommended libraries and their DOWNLOAD button (prompit_libcatalog.ts). Behind the token like
    // every /api route; the page asks the operator first.
    if (pathname === "/api/library/catalog" && method === "GET") return libraryCatalogEndpoint();
    if (pathname === "/api/library/get" && method === "POST") return libraryGetEndpoint(req);
    // Next version: UPDATES, Update from a file (prompit_update.ts). No network: a file the operator picked, checked here,
    // applied at the next start. Behind the token like every /api route.
    if (pathname === "/api/update/status" && method === "POST") return updateStatusEndpoint();
    if (pathname === "/api/update/check" && method === "POST") return updateCheckEndpoint(req);
    if (pathname === "/api/update/back" && method === "POST") return updateBackEndpoint();
    if (pathname === "/api/update/confirm" && method === "POST") return updateConfirmEndpoint(req);
    if (pathname === "/api/update/cancel" && method === "POST") return updateCancelEndpoint();
    if (pathname === "/api/update/close" && method === "POST") return updateCloseEndpoint(req);
    // Updates step 2, Check for updates (prompit_updaterepo.ts): the only routes that start its fetch child, which alone
    // reaches github.com and release-assets.githubusercontent.com. This server stays on 127.0.0.1.
    if (pathname === "/api/update/repo/status" && method === "POST") return updateRepoStatusEndpoint();
    if (pathname === "/api/update/repo/consent" && method === "POST") return updateRepoConsentEndpoint(req);
    if (pathname === "/api/update/repo/check" && method === "POST") return updateRepoCheckEndpoint();
    if (pathname === "/api/update/repo/daily" && method === "POST") return updateRepoDailyEndpoint(req);
    if (pathname === "/api/update/repo/download" && method === "POST") return updateRepoDownloadEndpoint(req);
    // The desktop app's own update (--shell-update): the operator's page only, behind the token, Host and Origin checks like
    // Close PROMPIT now above. No model verb, script or preview page reaches it.
    if (pathname === "/api/update/repo/install" && method === "POST") return updateRepoInstallEndpoint(req);
    // Next version: the engine Download for llama.cpp (prompit_engines.ts). A route that leads outside the machine (Check
    // for updates above is the other), and only through its fetch child, on the operator's press and confirm. Behind the
    // token like every /api route.
    if (pathname === "/api/engines/status" && method === "POST") return enginesStatusEndpoint();
    if (pathname === "/api/engines/download" && method === "POST") return enginesDownloadEndpoint(req);
    if (pathname === "/api/engines/cancel" && method === "POST") return enginesCancelEndpoint();
    if (pathname === "/api/engines/use" && method === "POST") return enginesUseEndpoint(req);
    if (pathname === "/api/engines/remove" && method === "POST") return enginesRemoveEndpoint(req);
    if (pathname === "/api/engines/mismatch-seen" && method === "POST") return enginesMismatchSeenEndpoint();
    if (pathname === "/api/deploy/dirs" && method === "POST") return deployDirsEndpoint(req);
    if (pathname === "/api/deploy/sign" && method === "POST") return deploySignEndpoint();
    if (pathname === "/api/deploy/shelf-seal" && method === "POST") return deployShelfSealEndpoint(req);
    if (pathname === "/api/deploy/seal-key" && method === "POST") return deploySealKeyEndpoint();
    if (pathname === "/api/deploy/seal-key/replace" && method === "POST") return deploySealKeyReplaceEndpoint();
    if (pathname === "/api/deploy/seal-key/trust" && method === "POST") return deploySealKeyTrustEndpoint(req);
    if (pathname === "/api/deploy/move-key" && method === "POST") return deployMoveKeyEndpoint(req);
    if (pathname === "/api/deploy/gotify-install" && method === "POST") return deployGotifyInstallEndpoint(req);
    if (pathname === "/api/deploy/gotify-launcher" && method === "POST") return deployGotifyLauncherEndpoint();
    if (pathname === "/api/deploy/courier-install" && method === "POST") return deployCourierInstallEndpoint();
    if (pathname === "/api/deploy/courier-restart" && method === "POST") return deployCourierRestartEndpoint();
    if (pathname === "/api/deploy/connectors" && method === "GET") return deployConnectorsEndpoint();
    if (pathname === "/api/deploy/connectors" && method === "POST") return deployConnectorsSaveEndpoint(req);
    if (pathname === "/api/deploy/telegram" && method === "POST") return deployTelegramSaveEndpoint(req);
    if (pathname === "/api/deploy/slack" && method === "POST") return deploySlackSaveEndpoint(req);
    if (pathname === "/api/deploy/email" && method === "POST") return deployEmailSaveEndpoint(req);
    // v12.75: RESET in a connector's window.
    if (pathname === "/api/deploy/connectors/reset" && method === "POST") return deployConnectorResetEndpoint(req);
    if (pathname === "/api/deploy/connectors/test" && method === "POST") return deployConnectorsTestEndpoint(req);
    if (pathname === "/api/deploy/open" && method === "POST") return deployOpenEndpoint(req);
    if (pathname === "/api/deploy/autostart" && method === "POST") return deployAutostartEndpoint(req);
    if (pathname === "/api/deploy/run-task" && method === "POST") return deployRunTaskEndpoint(req);
    if (pathname === "/api/deploy/start" && method === "POST") return deployStartEndpoint(req);
    if (pathname === "/api/deploy/elevated" && method === "POST") return deployElevatedEndpoint(req);
    if (pathname === "/api/outbox" && method === "GET") return outboxListRoute(url);
    if (pathname === "/api/outbox/decide" && method === "POST") return outboxDecideEndpoint(req);
    if (pathname === "/api/outbox/image" && method === "GET") return outboxImageEndpoint(url);
    // v12.85 (review): the video a request names, for the approval window to play; it only reads.
    if (pathname === "/api/outbox/video" && method === "GET") return outboxVideoEndpoint(url);
    if (pathname === "/api/outbox/file" && method === "POST") return outboxFileEndpoint(req);
    // Part D: the speech file a request names, for the approval window to play; it only reads, as the video's does.
    if (pathname === "/api/outbox/sound" && method === "GET") return outboxSoundEndpoint(url);
    // The Resources tab's readings (prompit_meter.ts). A POST, because each ask keeps the sampler running a few seconds
    // more: it is not a read-only GET. It reads no body.
    if (pathname === "/api/meter" && method === "POST") return meterEndpoint();
    // v12.72: IMAGES. v12.73: what IMAGE in the engine settings shows, and its settings. The IMAGE window's job, its stop
    // and its look at a picture went with the window.
    if (pathname === "/api/image/status" && method === "GET") return imageStatusEndpoint();
    if (pathname === "/api/image/settings" && method === "POST") return imageSettingsEndpoint(req);
    // v12.85: VDO, the video model's settings.
    if (pathname === "/api/video/status" && method === "GET") return videoStatusEndpoint();
    if (pathname === "/api/video/settings" && method === "POST") return videoSettingsEndpoint(req);
    // AUD: what AUD in the engine settings shows and its settings, a file's transcript, and the composer's microphone.
    if (pathname === "/api/audio/status" && method === "GET") return audioStatusEndpoint();
    if (pathname === "/api/audio/settings" && method === "POST") return audioSettingsEndpoint(req);
    if (pathname === "/api/audio/transcribe" && method === "POST") return audioTranscribeEndpoint(req);
    if (pathname === "/api/audio/dictate" && method === "POST") return audioDictateEndpoint(req);
    if (pathname === "/api/audio/speak" && method === "POST") return audioSpeakEndpoint(req);
    if (pathname === "/api/audio/speakfile" && method === "POST") return audioSpeakFileEndpoint(req);
    // v12.76: DCN in the engine settings: what it shows, its settings, and its engine's START and STOP.
    if (pathname === "/api/decision/status" && method === "GET") return decisionStatusEndpoint();
    if (pathname === "/api/decision/settings" && method === "POST") return decisionSettingsEndpoint(req);
    if (pathname === "/api/decision/start" && method === "POST") return decisionStartEndpoint();
    if (pathname === "/api/decision/stop" && method === "POST") return decisionStopEndpoint();
    // EMB: what EMB in the engine settings shows and its settings, INDEX NOW, and the page's search by meaning.
    if (pathname === "/api/embed/status" && method === "GET") return embedStatusEndpoint();
    if (pathname === "/api/embed/settings" && method === "POST") return embedSettingsEndpoint(req);
    if (pathname === "/api/embed/index" && method === "POST") return embedIndexEndpoint(req);
    if (pathname === "/api/embed/search" && method === "POST") return embedSearchEndpoint(req);
    if (pathname === "/api/projects/open" && method === "POST") return openProject(req);
    if (pathname === "/api/projects/close" && method === "POST") return closeProject(req);
    if (pathname === "/api/projects/remove" && method === "POST") return removeProject(req);
    if (pathname === "/api/fs/list" && method === "GET") return fsList(url);
    if (pathname === "/api/workspace/tree" && method === "GET") return workspaceTree(url);
    if (pathname === "/api/workspace/file" && method === "POST") return readFileEndpoint(req);
    if (pathname === "/api/workspace/file" && method === "PUT") return writeFileEndpoint(req);
    if (pathname === "/api/workspace/delete" && method === "POST") return workspaceDeleteEndpoint(req);
    if (pathname === "/api/terminal/attach" && method === "POST") return termAttachEndpoint(req);
    if (pathname === "/api/workspace/prompit" && method === "GET") return readPrompitEndpoint(url);
    if (pathname === "/api/chat" && method === "GET") return getChatEndpoint(url);
    if (pathname === "/api/chat/sessions" && method === "GET") return sessionsListEndpoint(url);
    if (pathname === "/api/chat/sessions/cost" && method === "GET") return sessionCostEndpoint(url);
    if (pathname === "/api/chat/sessions/new" && method === "POST") return sessionNewEndpoint(req);
    if (pathname === "/api/chat/sessions/open" && method === "POST") return sessionOpenEndpoint(req);
    if (pathname === "/api/chat/sessions/rename" && method === "POST") return sessionRenameEndpoint(req);
    if (pathname === "/api/chat/title" && method === "POST") return chatTitleEndpoint(req);
    if (pathname === "/api/chat/sessions/delete" && method === "POST") return sessionDeleteEndpoint(req);
    if (pathname === "/api/chat/export" && method === "POST") return chatExportEndpoint(req);
    if (pathname === "/api/credits" && method === "GET") return creditsEndpoint();
    if (pathname === "/api/skills" && method === "GET") return skillsListEndpoint();
    if (pathname === "/api/skills/save" && method === "POST") return skillSaveEndpoint(req);
    if (pathname === "/api/skills/delete" && method === "POST") return skillDeleteEndpoint(req);
    if (pathname === "/api/skills/rename" && method === "POST") return skillRenameEndpoint(req);
    if (pathname === "/api/skills/reveal" && method === "POST") return skillsRevealEndpoint();
    if (pathname === "/api/sampling" && method === "POST") return samplingEndpoint(req);
    if (pathname === "/api/prefs" && method === "GET") return prefsGetEndpoint();
    if (pathname === "/api/prefs" && method === "POST") return prefsPostEndpoint(req);
    if (pathname === "/api/llama/status" && method === "GET") return llamaStatusEndpoint();
    if (pathname === "/api/llama/models" && method === "GET") return llamaModelsEndpoint();
    if (pathname === "/api/llama/start" && method === "POST") return llamaStartEndpoint(req);
    if (pathname === "/api/llama/stop" && method === "POST") return llamaStopEndpoint(req);
    if (pathname === "/api/llama/free-port" && method === "POST") return llamaFreePortEndpoint();
    if (pathname === "/api/llama/restart" && method === "POST") return llamaRestartEndpoint(req);
    if (pathname === "/api/llama/tune" && method === "POST") return llamaTuneEndpoint(req);
    if (pathname === "/api/llama/fit" && method === "POST") return llamaFitEndpoint(req);
    if (pathname === "/api/llama/settings" && method === "POST") return llamaSettingsEndpoint(req);
    if (pathname === "/api/llama/loads" && method === "POST") return llamaLoadsEndpoint(req);
    if (pathname === "/api/llama/strata-tune" && method === "POST") return strataTuneEndpoint(req);
    if (pathname === "/api/workspace/prompit" && method === "PUT") return writePrompitEndpoint(req, url);
    return json({ error: "not found" }, 404);
  }

  return json({ error: "not found" }, 404);
}
