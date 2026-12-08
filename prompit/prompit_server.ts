// PROMPIT — local development orchestration backend (Deno, zero dependencies)
// ===========================================================================
// Multi-project (tabbed), per-project engine settings, unattended loops and Props.
//
// Zero third-party deps: built-in HTTP server, WebSocket, fetch, file I/O,
// subprocess. Providers (per tab): local (the llama.cpp PROMPIT starts), another
// local OpenAI-compatible engine, or the Terminal running your own signed-in
// CLI. There is no paid per-token API path any more.
//
// PRIVACY: nothing leaves this machine. Every permitted network address is on
// loopback, and the Terminal is your own CLI under your own login.
// No API keys anywhere: nothing here talks to a metered API. The two key
// environment variables are read only to STRIP them from child processes, so
// the Terminal cannot fall back to per-token billing, and to redact them from
// anything a command echoes back.
//
// SECURITY MODEL (v3.1 — read this before changing anything)
//   The app runs arbitrary shell commands and writes arbitrary files BY DESIGN.
//   Three things keep that safe, and all three are load-bearing:
//     1. Both listeners bind 127.0.0.1 only.
//     2. Every API route and the /ws handshake require a per-launch token that
//        is generated at startup and printed in the URL. No token, no service.
//     3. Host and Origin are validated on every request, which closes DNS
//        rebinding and cross-origin WebSocket hijacking.
//   Project previews are served from a SEPARATE port (a separate origin) so
//   that model-written HTML physically cannot reach the API or /ws.
//   Do not weaken any of these. Never bind 0.0.0.0. Never add CORS wildcards.
//
// RUN (local-only):
//   deno run --no-prompt \
//     --allow-net=127.0.0.1:8000,127.0.0.1:8001,127.0.0.1:8080 \
//     --allow-read --allow-write --allow-run prompit_server.ts
// NOTE: env access is always permission-probed before it is used, so a missing
// --allow-env can never produce an interactive prompt that stalls startup.

import { refreshShelf, shelfProblem, setShelfDirForTest, SHELF_DIR } from "./prompit_shelf.ts";
import { previewHandlerFor } from "./prompit_preview.ts";
// The server's own modules (v11.51). The layering only points DOWN: none of
// these imports this file, so nothing can meet a binding before it exists.
import {
  IS_WIN, joinPath, parentDir, isAbsolutePath, isFilesystemRoot, isDir, isFile,
  exists, writeFileAtomic, djb2, globMatch, sha256HexSync, sha256HexBytes,
} from "./prompit_core.ts";
import {
  LOOP_TOOLS, fenceFor, toolCallToFence,
  toolCallsToText, parseHunk, applyTextPatch, hunkSplits, applyHunkPatch, nearestTextMatch, looseMatchCounts, parseReadTarget,
  parsePatchTarget, usedForeignToolSyntax, FOREIGN_TOOL_NOTE, parseActions, notationSlip, plainPathLine, nextLineFileAt,
} from "./prompit_actions.ts";
import {
  safeSegment, leadingSlashNote, resolveInsideRoot, isInsideRoot, realPathInsideRoot,
  canonicalRel, writeRefusedReason, rulesFileRefusal, isRulesFile, RULES_RAW_REFUSAL, safeTarget, pathRefusalReason,
  unsandboxableReason, OUTBOX_DIR, LEGACY_RULES_FILE, binaryReadReason, sensitiveReadReason,
  segmentFault, relativeSuggestion,
} from "./prompit_paths.ts";
import {
  HOST, PREVIEW_PORT_COUNT, parsePortArg, PORT_ARG, PORT, PREVIEW_PORT_BASE, AUTH_TOKEN, TOKEN_ARG, TOKEN_HANDED_IN, parseLaunchToken, LAUNCH_TOKEN_ENV, PROMPIT_VERSION,
  SCRIPT_DIR, CREDIT_DOCS, DEFAULT_LOCAL_REPLY_TOKENS, MAX_LOCAL_REPLY_TOKENS,
  OBS_TRUNCATE, SANDBOX_RUN_OUTPUT_CAP, SANDBOX_JOB_MEMORY_BYTES, userProfileDir,
} from "./prompit_config.ts";
import { noteUpdateResult, setUpdateCloseHook } from "./prompit_update.ts";
import { startUpdateDaily, noteShellUpdate } from "./prompit_updaterepo.ts";
import {
  rememberSecret, redactSecrets, windowsTool, WINDOWS_PROGRAMS,
} from "./prompit_secrets.ts";
import {
  roundTo1024, REASONING_EFFORTS,
  sanitizeUiPrefs, sanitizeProjectPrefs,
  sanitizeSaverFault, STATE_LOCK, holdAlertsUntilClaimed,
  releaseHeldAlerts, claimStateOwnership, foreignStateOwner, resetStateOwnershipForTest,
  readStateFromDisk, state, mutateState, projectRoot, LOOP_HANDOFF_FLOOR, appendAlert,
  AVATAR_INKS, AVATARS, sanitizeDeployDirs, deployPathRefusal, cleanPathInput, danglingLine,
  auditHeadFor, primeAlertHead, loopDirFor, CHAIN_GENESIS, storeKeyFor, chatKey,
  setAlertsFileForTest,
} from "./prompit_state.ts";
import {
  recordSelfTest, loopAudit, verifyChain, verifyAuditChain,
  verifyAuditChainAndAlert, alertSeqBreak, verifyAlertChain, readAlerts, loopAppend,
  AUDIT_LINE_MAX, LOOP_LOG_MAX_BYTES,
} from "./prompit_record.ts";
import {
  sandboxFlags, ensureLowLabel, sandboxEnv, clearNodeShim, NODE_SHIM_OFF, NODE_SHIM_DIR, sweepStaleLowTmp, LOW_TMP_PREFIX, LOW_TMP_STALE_MS,
  lowTmpDir, spawnScoped, writeRootsFromArgs, unixWrapArgs, sandboxCeilings, sandboxLowGranted,
  ceilingsOffAlertDetail, sandboxWrite, sandboxFileOp, sandboxRun,
  SANDBOX_LOW_PROBE_SOURCE, SANDBOX_PROBE_SOURCE, runtimeFactSheet, sandboxSelfTest,
} from "./prompit_sandbox.ts";
import {
  SNAPSHOT_MAX_FILE_BYTES, SNAPSHOT_KEEP, snapshotDirFor, snapshotWalk, snapshotIds,
  readManifest, pruneSnapshots, captureSnapshot, diffAgainstDisk, restoreSnapshot,
  clearSnapshots, retireSnapshotStore, orphanedSnapshotStores, snapshotFence,
} from "./prompit_snapshots.ts";
import {
  extractScriptBlocks, pageParseObservations, pageSmokeObservation, truncateForContext,
} from "./prompit_pages.ts";
import {
  readPrompit, projectRulesPath,
  sectionAlternatives, prompitSection, rulesBlockForModel, stripCanaryRules, rulesTextForModel, modelViewOf, scriptFenceFor, rulesCopyRefusal, hasPrompitSection, parseEnforce,
  parseTestScript, parseDoneChecks, enforceRefusal, denyWriteRefusal, canaryRefusal,
  persistenceRefusal, denyReadRefusal, evaluateDone,
} from "./prompit_rules.ts";
import {
  parseOutboxItem, outboxList, outboxDecide,
} from "./prompit_outbox.ts";
import {
  TOOLS_DIR, TOOL_NAME_RE, protectedProjectWrites, toolManifestRefusal, parseToolManifest,
  toolRefusalIsTamper, alertToolRefusal, clearToolRefusal, runOperatorTool,
} from "./prompit_tools.ts";
import {
  readGgufInfo,
} from "./prompit_gguf.ts";
import {
  logFile, logLine, openLog,
} from "./prompit_wire.ts";
import {
  listSkills, readSkillBody, renderSkillIndex,
} from "./prompit_skills.ts";
import {
  LLAMA_PORT_DEFAULT, llamaPort, llamaPortRefusal, netPermissionRefusal, restoreLlamaPort,
  llamaSearchNote, LLAMA_CRASH_LOG_MAX_BYTES, rotateLogIfOver, LLAMA_MAX_RESTARTS, crashPlan,
  llama, llamaBinary, modelsDir, probeLlamaFlags, pickMmproj, kvBytesPerToken,
  llamaArgs, noteDeviceFault, noteFreeVram, stopLlama, templateReadsEffort,
  fitVerdict, sanitizeOpts, llamaBase, modelFingerprint, kvQuantPassed, kvQuantNote, OUT_OF_MEMORY_RE, readGpuProcessMemory,
  ENGINE_ENV_BLANKS, fingerprintPinVerdict, autoHandoffTokens, SAMPLING,
  LOOP_WORK_RESERVE_TARGET, killEngineNow,
} from "./prompit_engine.ts";
import {
  constantTimeEqual,
} from "./prompit_auth.ts";
import {
  projectRootRefusal, refusesAsProjectRoot, RENDER_JOB_PROCESSES,
  RENDER_MAX_PER_STEP, RENDER_REPORT_PREFIX, renderBrowserPath, renderArgs,
  renderMarkerNonce, renderFenceRefusal, renderShim, parseRenderReport, renderSentences,
  renderObservation, renderPageAt, renderReachNote, renderSelfTest, LOOP_VIEW_MAX_BYTES,
} from "./prompit_preview.ts";
import {
  loadProp, avatarById, sanitizeInk, propFile, sanitizeSchedule, sanitizeWatch,
  AVATAR_DEFAULT, propNextRun,
} from "./prompit_propstate.ts";
import {
  projectRunHeld, restoreHeldFor, claimRestore, claimProjectRun, ownsProjectRun,
  releaseProjectRun, abortAllRuns, runningProjects, abortProjectRun,
} from "./prompit_runs.ts";
import {
  sameSettings, chatTitles, loadChat, normalizeTranscript, cleanParts, saveChat, clearChat,
  CHATS_HOME_NAME, SESSIONS_MAX_HOME, chatsHomeDir, isChatsHome, sessionsMaxFor,
  chatsHomeAdoptionRefusal, chatMetaFor, chatDirName,
  SESSIONS_MAX, sessionsDir, validSessionId, sessionTitleFrom, readSessionRaw,
  rebuildSessionIndex, listSessions, pruneSessions, archiveCurrentChat,
  openSession, renameSession, deleteSession, removeSessions,
  stripImages, type ChatMsg, chatBudgetChars, chatFile,
} from "./prompit_chats.ts";
import {
  ANSWER_RESERVE_SHARE, ANSWER_RESERVE_SHARE_LOOP, ANSWER_RESERVE_MIN,
  thinkingBudget, BUDGET_FORCE_MESSAGE, budgetNote, budgetIgnored, withBudgetNote,
  buildRequest, splitThinkTags, readUsage, parseOpenAI, replyBudget, replyTokenBudget,
  sanitizeSampling, restoreSampling, samplingPayload,
} from "./prompit_request.ts";
import {
  LOOP_MAP_CHARS, repoMapLine, renderRepoMap, outlineForPrompt, outlineObservation,
} from "./prompit_outline.ts";
import {
  killAllTerminals,
} from "./prompit_terminals.ts";
import { killAllSecondariesNow } from "./prompit_secondary.ts";
import { startEmbedBackground } from "./prompit_embed.ts";
import {
  resolveSignKey, deployStartTarget, netstatListening, zipEntriesUnsafe, gotifyLauncherText,
  rewriteCourierBat, autostartScript, deployDirCheck, rememberSignedFiles, courierUpdateAtStart,
} from "./prompit_deploy.ts";
import {
  type FileLedger, type LoopHandoff, type LoopDeps,
  renderHandoff, noteFile, renderFileDigest,
} from "./prompit_looptypes.ts";
import {
  OBS_SHARE_OF_WINDOW, OBS_TRUNCATE_MIN, observationBudget, renderFileSlice,
  listDirGuarded, listFolder, readFenceVerdict,
  searchProject, patchRefusal, applyPatch, formatObservation, LIST_MAX_ENTRIES, listDirShallow,
} from "./prompit_looptools.ts";
import {
  HANDOFF_FILE, handoffFileFor, HANDOFF_SEED_OPEN, HANDOFF_SEED_CLOSE,
  HANDOFF_SEED_MAX_CHARS, readHandoffSeed, readHandoffFile, parseHandoffFile,
  mergeLearned, writeHandoffFile, mechanicalHandoff, observationBody,
} from "./prompit_handoff.ts";
import {
  LOOP_HANDOFF_TOKENS,
  neededReplyTokens, imageMimeOf, LOOP_TEST_TAIL_CHARS,
  LOOP_THINK_REDUCED_SHARE, LOOP_THINK_REDUCED_FLOOR,
  stepThinkPolicy, thinkCapFor, samplingForMode, thinkShape, LOOP_THINK_WINDOW, looksLikeTest, LOOP_WITNESS_CHARS, LOOP_MAX_TEST_ADOPTIONS,
  LOOP_THINK_CHECK_EVERY, LOOP_THINK_REPEATS, thinkLoopDetected, thinkMetricsReport,
  foreignLoopCount, LOOP_FOREIGN_REPEATS, draftBlockCount, LOOP_DRAFT_BLOCKS,
  rewriteCutAt, LOOP_REWRITE_VERSIONS, requestHandoff,
  LOOP_DEFAULT_BUDGET, LOOP_BUDGET_CAPS, isEngineUnreachable, isContextOverflow, parseHandoff,
  runLoopCore, loopMetricsNote,
} from "./prompit_loop.ts";
import {
  PROTOCOL_PEP, PROTOCOL_LOOP,
} from "./prompit_protocol.ts";
import {
  THINK_LOG_MAX_BYTES, THINK_LOG_FILE, THINK_BUF_FLUSH_BYTES, appendThinking, sliceThinkingLog,
} from "./prompit_thinking.ts";
import {
  CONTAINMENT_TRIPS, Containment,
} from "./prompit_containment.ts";
import {
  effectiveProfileName, PROFILE_MAX, sanitizeProfile, sanitizeProfiles, engineMatches,
  pickWithProfiles, profileRunFields,
} from "./prompit_profiles.ts";
import {
  cappedPush, propTasksDir, saveProp, taskRecordHash, saveTaskRecord, forgetTaskRecord,
  readTaskRecord, forgetAllTaskRecords, listTaskRecords, propWritesSettled,
} from "./prompit_propstore.ts";
import {
  PARTNER_TURN_CYCLES_DEFAULT, partnerDoneIn, partnerGoal, partnerHandoverNote,
  writePartnerHandover,
} from "./prompit_partner.ts";
import {
  propWatchers, watchMatches, watchIgnored, watchPatternRefusal,
} from "./prompit_watchmatch.ts";
import {
  digestSystemPrompt, digestOversized, buildAttachmentDigests, resolveAttachments,
  splitAttachments,
} from "./prompit_attachments.ts";
import {
  writePepFiles,
} from "./prompit_pep.ts";
import {
  propPick, propToday, propRemainingToday, chatsHomeRefusal,
  setInstallIntegrity, integrityDurableNote,
} from "./prompit_run.ts";
import {
  HEARTBEAT_MS, heartbeat, noteProcessStarted, cutOffRun, noteInterruptedRuns, startPropScheduler,
  setLivenessDirForTest, touchLiveness, propWatchFire, stopPropWatch,
  syncPropWatchers, propRootRefusal, propRemove, pairProps, propSetWatch,
  propTasksEndpoint, propThinkingEndpoint,
  makeTickGate, arrivalFolders, debounced, watchArrivals, ARRIVAL_DEBOUNCE_MS,
} from "./prompit_propdesk.ts";
import {
  removeProject, setBuildInfo, getConfig,
} from "./prompit_projects.ts";
import {
  snapshotsListEndpoint, snapshotDiffEndpoint, snapshotClearEndpoint, buildChatExport,
  workspaceDeleteEndpoint, deleteCensus, deleteUndoVerdict, DELETE_COUNT_MAX,
  exportFileName, chatsHomeRollbackRefusal, clearAuditLog, noteImageMigration, noteCriticalPassesReset,
} from "./prompit_api.ts";
import {
  loopControllers, releaseSessionRuns, handler, setupSocket,
} from "./prompit_http.ts";
import {
  orphanedLoopStores, runDoctor, denoTooOld,
} from "./prompit_doctor.ts";
import { killDecisionNow } from "./prompit_decision.ts";
import { armMeter, killMeterNow } from "./prompit_meter.ts";

if (PORT_ARG.error) {
  console.error(`[prompit] ${PORT_ARG.error}`);
  Deno.exit(1);
}
if (TOKEN_ARG.error) {
  console.error(`[prompit] ${TOKEN_ARG.error}`);
  Deno.exit(1);
}


/* MAX_PREVIEW_BYTES lived here. Checked before removing, because an unused
   read-cap constant usually marks a cap somebody meant to enforce and forgot:
   the preview server needs none. HTML is read through readTextCapped (so it
   wears the text cap above), and every other asset is STREAMED from an open
   handle rather than read into memory, which is a stronger answer than a byte
   ceiling would have been. */

// The old DANGEROUS_RE deny-list is GONE. It had a dozen trivial bypasses
// (`rm --recursive --force`, `find . -delete`, `git clean -xffd`, `del /f /q *`,
// `curl … | sh`, `$X -rf ~`), false-positived on `echo "rm -rf" > notes.md`, and
// never gated the interactive shell at all. A deny-list cannot be made complete.
//
/**
 * Files whose contents decide what a shell command actually does. If the model
 * writes one of these, every "always allow" approval is dropped — otherwise
 * approving `npm test` once would authorise whatever a rewritten package.json
 * later puts behind that name.
 */
/* The "which files define what a command does" deny-list lived here.
   It was deleted, not extended: any such list is incomplete by construction
   (main.py, build.sh, src/main.rs, whatever the model invents), and the gap
   let a remembered approval run rewritten code with no dialog. Every write and
   every completed command now clears the approvals outright. Do not bring a
   list back. */


// --- State ------------------------------------------------------------------

/** Only the groups the verify runner actually tests, only the verdicts it can
 *  produce. Anything else in the file is discarded, so a corrupt or hand-edited
 *  state cannot switch a crash-history flag on by inventing an "ok". */
/* Two helpers lived here and are gone.
   `loadState()` was `return state()` — an in-memory read wearing the name of a
   disk read, and its callers were split on which one they believed they were
   getting. state() is the same thing under an honest name, and
   readStateFromDisk() is there for when a real re-read is meant.
   The other was a whole-state setter with no caller: mutateState is the
   writer, and a second way to write state is a second way to lose an update. */

// --- The OS-enforced sandbox -------------------------------------------------

/* ------------------------ the engine's own boundaries -----------------------
 *
 * llama-server runs with the operator's rights and always will: it needs the
 * GPU, gigabytes of RAM and its own DLLs. What PROMPIT CAN decide (v11.14):
 * that no credential in this process reaches it, that it sits in a job whose
 * handle takes the whole tree down with PROMPIT (the orphan-on-8080 case),
 * that it cannot start a process, and that the model file it loaded is
 * FINGERPRINTED so a swap shows in the audit and in every task record.
 */

// --- PROMPIT.md: the parts that are ENFORCED, not merely suggested -------------
//
// The prose in PROMPIT.md is guidance: it is re-sent to the model every cycle and
// the model may or may not honour it. Two fenced sections are different — they
// are read by PROMPIT itself and applied in code, so a model that ignores them
// simply fails.
//
//   ## PROMPIT-ENFORCE
//   deny-write: dist/**, *.lock, vendor/**
//   max-file-bytes: 200000
//
//   ## PROMPIT-DONE
//   exists: src/app.js
//   contains: src/app.js :: export function main
//   absent-in: src/app.js :: TODO
//   script: test/run.js

/** A packaged Prop app ships its skills HERE, inside the project, so a
 *  customer installs one folder and the instructions come with it. Nothing is
 *  created on demand: the folder either shipped with the app or it does not
 *  exist. A model may READ them (that is the `skill` verb) and may not write
 *  them: `writeRefusedReason` refuses the whole directory, which used to be a
 *  `deny-write` line each app author had to remember. The constant itself is
 *  declared beside the other protected names, above that guard. */

/* --- Making the model aware of the room it has -----------------------------
 *
 * The failure this exists to end: a thinking model spends its whole reply
 * allowance reasoning and produces NO output at all. The operator sees a step
 * that took two minutes and wrote nothing, and there is no setting that
 * prevents it — the effort level shapes how hard the model tries, not when it
 * stops.
 *
 * llama.cpp gained the missing piece: `reasoning_budget_tokens` as a REQUEST
 * field, enforced by forcing the model's own end-of-thinking tokens when the
 * budget runs out. The tags come from the template, so it works on any thinking
 * model rather than one PROMPIT knows about.
 *
 * Worth remembering that this exact field name went out of PROMPIT for months
 * when llama.cpp did not accept it, and did nothing. That is why nothing here
 * is trusted: `budgetIgnored()` below checks, from real traffic, that the
 * engine actually honoured it.
 */

// --- Pump mode --------------------------------------------------------------
//
// A run that is meant to last hours cannot be one growing conversation.
// Two things hold:
//
//  1. The context window is a consumable, not a limit to be trimmed against.
//     When it fills, the model is asked to write a HANDOFF, the whole context
//     is thrown away, and a new CYCLE starts from the mission plus that
//     handoff. Trimming instead would keep the run alive while quietly
//     shredding the middle of it.
//
//  2. Nobody is at the keyboard, so nothing may depend on a human saying yes.
//     There is no shell and no browser check. Writes and script runs go through
//     a child process whose permissions the operating system enforces.

/* ---- Per-phase thinking, the thinking shape, and the loop detector (v11.25).
   Three answers to one measurement: the test10 log held 1.09 MB of reasoning
   across 233 steps with a doubt marker every 600 characters, and one
   planning step (60 KB) that earned it beside two hundred work steps that
   re-derived what the observation had just told them. Nothing here touches a
   wall, a guard or a permission flag; all of it shapes or cuts a request. */

// --- Loop bookkeeping on disk ------------------------------------------------
// Beside the server, one folder per project, NEVER inside the project itself.
// A twenty-hour run's notes are not the operator's source code and must not
// turn up in their git status.

/* --- the audit chain (per project) --- */

/* --- the alert stream (global) --- */

restoreSampling();








/* ---- endpoints ----------------------------------------------------------- */



// --- Chat transcripts -------------------------------------------------------
// Stored beside the server, one file per project. Never inside a project
// folder: conversation text should not end up in the user's git history.


/* ===========================================================================
 *  PROMPIT CHATS — the home for a chat that named no folder (v11.49)
 *
 *  A chat used to need a folder before it could exist at all. It has one now,
 *  and PROMPIT keeps it: ONE registered project under the operator's Documents,
 *  with a subfolder per chat holding the files that chat wrote.
 *
 *  What does NOT live there, and cannot: the transcript. Conversation text
 *  never lands inside a project folder (§2), so the chat histories stay in
 *  .prompit_chats/ beside the server exactly as they always have. The
 *  subfolder is for the WORK.
 *
 *  One project rather than one per chat, deliberately: a project per chat
 *  would spend one of the sixteen preview ports each and would grow the
 *  registry, the Prop keys and the rollback stores without bound.
 *
 *  Folders still work. This is the DEFAULT when none was chosen, and a folder
 *  the operator opens themselves behaves exactly as it always has: no scope,
 *  no subfolder, the fifteen-chat history it already had.
 * ======================================================================== */

/* --------------------- a chat's own folder inside it --------------------- */


/* ===========================================================================
 *  SAVED CHATS
 *
 *  Until now a project had exactly one transcript and `+ NEW` deleted it. This
 *  keeps the same live transcript — every read and write in the run loop is
 *  untouched — and adds an ARCHIVE beside it. Starting a new chat moves the
 *  current one into the archive instead of destroying it; opening an archived
 *  one moves it back.
 *
 *  Exactly one copy of any conversation exists at any moment: it is either the
 *  live transcript or one archived session, never both. That is why `open`
 *  archives the live one first and only removes the session file AFTER the live
 *  file has been written — if the process dies in between, the result is a
 *  duplicate, which the operator can see and delete, rather than a hole.
 *
 *  Layout, alongside the transcript it belongs to:
 *      .prompit_chats/<safe>_<hash>.json           the live transcript
 *      .prompit_chats/<safe>_<hash>.sessions/      this project's archive
 *          index.json                            the listing
 *          <id>.json                             one saved chat
 *
 *  The directory name comes from the same `chatKey`, so the archive follows a
 *  project through a rename exactly as its transcript does, and two projects
 *  that happen to share a name still keep separate archives.
 * ======================================================================== */

// --- llama.cpp process manager ---------------------------------------------
// PROMPIT starts and supervises llama-server itself, so there is no second window
// to launch. Every flag it passes is chosen for how PROMPIT uses the server.

restoreLlamaPort();

/* --- AUTO FIT, computed here rather than asked of llama.cpp -----------------
 *
 * `--fit on` was measured doing NOTHING on this machine. With PROMPIT's exact
 * flag set (`--fit on --fit-target 1024 --fit-ctx 4096`, ctx and layers both
 * unset) a 9B on a 20 GB NVIDIA card with 13.9 GB free reported, through the same
 * `/props` field PROMPIT reads:
 *
 *     n_ctx = 262144        -- byte-identical to the run with no --fit at all
 *
 * 262144 tokens of KV for that model is tens of gigabytes; it does not fit and
 * was never going to. And because `/props` is what every budget is computed
 * from, PROMPIT believed it had a 262k window on a card that holds a fraction of
 * one. `--fit` also aborts outright the moment layers are pinned:
 *
 *     common_fit_params: failed to fit params to free device memory:
 *                        n_gpu_layers already set by user to 99, abort
 *
 * which is the operator's actual goal — all layers on the GPU, context as
 * large as what remains allows — and the one thing `--fit` refuses to do.
 *
 * So PROMPIT sizes it: measure free VRAM, subtract the weights, the reserve and
 * the compute buffers, and divide what is left by the KV cost of one token.
 * Every input is measured or read from the file; nothing here is a guess, and
 * where an input is missing the answer is null rather than a number.
 */

// --- llama.cpp + chat REST handlers ----------------------------------------

// --- Startup ----------------------------------------------------------------

/**
 * Open the app URL in the default browser.
 *
 * The server does this itself, rather than the launcher, because the launcher
 * cannot know the token without parsing a log file mid-write, and because every
 * launcher bug so far has come from embedding PowerShell in a .bat. Here the
 * URL is already in hand and the call happens on the `onListen` callback, so
 * there is no polling and no race.
 *
 * `rundll32 url.dll,FileProtocolHandler` is used on Windows deliberately: it is
 * a direct executable, so no shell parses the argument and the cmd.exe quoting
 * problem (CLAUDE.md W1) cannot apply. Pass --no-open to suppress this.
 */
function openInBrowser(url: string): void {
  if (Deno.args.includes("--no-open")) return;
  const attempt = (bin: string, args: string[]): boolean => {
    try {
      const child = new Deno.Command(bin, { args, stdout: "null", stderr: "null", stdin: "null" }).spawn();
      // Do not let the browser process keep Deno alive on shutdown.
      try { child.unref(); } catch { /* older Deno: harmless */ }
      return true;
    } catch { return false; }
  };
  let ok: boolean;
  if (IS_WIN) ok = attempt(windowsTool(WINDOWS_PROGRAMS.rundll32), ["url.dll,FileProtocolHandler", url]) || attempt(windowsTool(WINDOWS_PROGRAMS.explorer), [url]);
  else if (Deno.build.os === "darwin") ok = attempt("open", [url]);
  else ok = attempt("xdg-open", [url]);
  if (!ok) console.log("[prompit] could not open a browser automatically. Copy the URL above into your browser.");
}

if (import.meta.main) {
  if (Deno.args.includes("--doctor")) {
    await runDoctor();
    Deno.exit(0);
  }
  // `--think-metrics <thinking.log>` (v11.25): score a run's reasoning the
  // way the live think-shape audit line does, so a log from before this
  // version is a comparable baseline. Read-only; nothing else starts.
  if (Deno.args.includes("--think-metrics")) {
    const file = Deno.args[Deno.args.indexOf("--think-metrics") + 1];
    if (!file || file.startsWith("--")) { console.log("usage: --think-metrics <path to thinking.log>"); Deno.exit(1); }
    let text = "";
    try { text = await Deno.readTextFile(file); }
    catch (e) { console.log(`cannot read ${file}: ${(e as Error).message}`); Deno.exit(1); }
    for (const l of thinkMetricsReport(text)) console.log(l);
    Deno.exit(0);
  }
  // Opt-in, and never on by default. The banner below is NOT logged: it
  // carries the session token, which is the only thing in this process worth
  // stealing.
  if (Deno.args.includes("--log")) openLog();
  // NOTHING REACHES alerts.jsonl UNTIL onListen HAS DECIDED OWNERSHIP, and
  // that starts HERE (v11.50), not after the integrity check. The hold used to
  // be taken further down, so the one alert raised above it — the start-time
  // integrity verdict — went straight into the shared file from a process that
  // had not yet proved it owns it. Two servers started together from one
  // folder on different ports is exactly the case the hold was built and
  // tested to close, and the alert most worth trusting was the one that
  // skipped it.
  holdAlertsUntilClaimed();
  // 25 November 2026: whether the courier's code may be updated by itself below: only when this install's signed-file
  // check passed and PROMPIT was not started with --unsigned.
  let signedStart = false;
  // INTEGRITY (v11.14). A signed manifest beside the server says what these
  // files were when they were released; a mismatch refuses to start. No
  // manifest is allowed and SAID — a copy being edited is not a release. A
  // server checking itself is circular and the message does not pretend
  // otherwise: the key fingerprint printed here is what survives.
  {
    const signer = await import("./prompit_sign.ts");
    const integ = await signer.verify(SCRIPT_DIR);
    setInstallIntegrity({ status: integ.status, fingerprint: integ.fingerprint });
    // The build this process runs (v12.22), for SETTINGS: the signed file list's own hash, read
    // once here, so re-signing the folder later cannot change what a running server claims.
    let stamp: string | null = null;
    try { stamp = sha256HexBytes(Deno.readFileSync(joinPath(SCRIPT_DIR, signer.MANIFEST_NAME))).slice(0, 12); } catch { /* no list: unsigned */ }
    setBuildInfo({ stamp, integrity: integ.status, key: integ.fingerprint ?? null });
    if (integ.status === "bad") {
      console.log(`[prompit] INTEGRITY: ${signer.MANIFEST_NAME} is beside the server and what is on disk does NOT match it:`);
      for (const p of integ.problems) console.log(`  - ${p}`);
      if (!Deno.args.includes("--unsigned")) {
        console.log("[prompit] Refusing to start. If this is a copy you are editing, start with --unsigned. If it is not, do not start it.");
        Deno.exit(1);
      }
      console.log("[prompit] --unsigned: starting anyway. Nothing this copy says about itself can be trusted.");
    } else if (integ.status === "ok" && integ.fingerprint) {
      const pin = fingerprintPinVerdict(state().signing_fingerprint ?? null, integ.fingerprint, Deno.args.includes("--accept-new-key"));
      if (!pin.ok) { console.log(`[prompit] INTEGRITY: ${pin.why}`); Deno.exit(1); }
      if (pin.pin) { const fp = pin.pin; mutateState((s) => { s.signing_fingerprint = fp; }); }
      // v12.69 (S12): the hashes just verified, for the courier copy's own check later.
      rememberSignedFiles(integ.files);
      signedStart = !Deno.args.includes("--unsigned");
      console.log(`[prompit] signed release: ${integ.checked} file(s) verified, key ${integ.fingerprint}${pin.note ? ` (${pin.note})` : ""}`);
    } else {
      // THE PIN IS CONSULTED HERE TOO (v11.32). `verify` answers "unsigned"
      // whenever the manifest cannot be READ — missing, renamed, or locked by
      // another process — and this branch used to print a friendly note and
      // start. So deleting one file silently downgraded a PINNED, signed
      // install to an unsigned one that still ran Props and still honoured
      // seals: the cheapest possible way to make a signed install stop
      // checking itself, and it left no record that it had ever been signed.
      //
      // The pin in the state file is what remembers. A never-signed copy is
      // unaffected and still just says so.
      const pinned = state().signing_fingerprint ?? null;
      if (pinned) {
        console.log(`[prompit] INTEGRITY: this install was signed under key ${pinned}, and ${signer.MANIFEST_NAME} is now missing or unreadable.`);
        if (!Deno.args.includes("--unsigned")) {
          console.log("[prompit] Refusing to start. Re-sign it, or start with --unsigned if you removed the manifest on purpose.");
          Deno.exit(1);
        }
        console.log("[prompit] --unsigned: starting anyway. Nothing this copy says about itself can be trusted.");
      } else {
        console.log(`[prompit] UNSIGNED: no ${signer.MANIFEST_NAME} beside the server, so nothing checks that these files are what was released. Fine for a copy you edit; for a deployment, sign it (prompit_sign.ts keygen, then sign).`);
      }
    }
    // DURABLE, NOT ONLY CONSOLE (v11.34, finding #11). Reached only when the
    // process actually starts — every refusal above already exited — so this
    // line distinguishes a clean signed start from one that started anyway
    // over something wrong, in the one record a forensic reader consults.
    const integNote = integrityDurableNote(integ, Deno.args.includes("--unsigned"), state().signing_fingerprint ?? null);
    loopAudit("_install", "integrity", integNote.auditText);
    if (integNote.alert) appendAlert("integrity", "_install", integNote.alertText, "warn");
    // Next version: what the update applier did before this start (prompit_apply.ts), one audit line, and a red line on
    // the console and to each page that connects when an update was refused or put back (no alert kind: ruling T2).
    // After the integrity line, so the record reads in the order things happened.
    await noteUpdateResult().catch(() => {});
    // The desktop app's own update (--shell-update): the marker its last install left, read once and removed, so the
    // UPDATES window says whether it took (prompit_updaterepo.ts noteShellUpdate).
    await noteShellUpdate().catch(() => {});
  }
  const appUrl = `http://${HOST}:${PORT}/?t=${AUTH_TOKEN}`;
  const old = denoTooOld();
  if (old) { console.log(`[prompit] ${old}`); logLine(old); }
  console.log(`PROMPIT backend on http://${HOST}:${PORT}`);
  console.log(`Previews        127.0.0.1:${PREVIEW_PORT_BASE}-${PREVIEW_PORT_BASE + PREVIEW_PORT_COUNT - 1} (one isolated port per open project)`);
  console.log("");
  if (TOKEN_HANDED_IN) {
    // The launching app made the token and already has it; it is not printed (v11.85).
    console.log("Session token: supplied by the app that started PROMPIT (not printed).");
  } else {
    console.log("OPEN THIS URL. It carries this session's one-time token:");
    console.log(`  ${appUrl}`);
    console.log("");
    console.log("(If no browser opens, copy that URL. Run with --no-open to stop PROMPIT opening one.)");
  }
  if (logFile) console.log(`(Logging errors to ${logFile}. It never contains the token.)`);

  // Preview listeners are started lazily, one per project, by previewOriginFor.
  // The alert hold was taken at the top of main, before the integrity check.
  // v12.73: a v12.72 state's image profile became the IMAGE setup as it was read: said once, here, before any task runs.
  noteImageMigration();
  // CRITICAL PASSES became opt-in: a saved 2 was set to 0 as the state was read, once; said here, before any task runs.
  noteCriticalPassesReset();
  startPropScheduler();
  // The Resources tab's sampler may now run (prompit_meter.ts). This starts nothing: it samples only while the tab is
  // open or, on the Steam Deck, while a task runs.
  armMeter();
  // The library shelf (v11.81) is checked once here, so a Preview can serve it before any run.
  refreshShelf().catch(() => {});
  // Watchers that were on when PROMPIT last closed come back on their own: a
  // watcher that only exists once somebody opens the panel is not one.
  syncPropWatchers();
  // Ownership is claimed the moment the port is actually held — the port IS
  // the ownership test other processes run, so the two must never disagree.
  // 25 November 2026: and, once ownership is decided, the courier's code is updated if it is older than this PROMPIT's
  // (courierUpdateAtStart says when it is not). Once per start; never on a timer.
  Deno.serve({ hostname: HOST, port: PORT, onListen: () => {
    claimStateOwnership(); openInBrowser(appUrl);
    // Updates step 2: the daily Check for updates, only if the operator turned it on (off by default), once this process
    // owns the state it marks. A missed one runs once now when more than 24 hours have passed; never a download. It starts
    // nothing where Update from a file is refused.
    startUpdateDaily();
    courierUpdateAtStart(signedStart).catch((e) => console.error(`[prompit] the courier's update at start-up failed: ${redactSecrets(String(e)).slice(0, 300)}`));
  } }, handler);
  // EMB: the background re-index, inside this process (no service): every two minutes, only while EMB is set up and no
  // run is running, the indexes already made are brought up to date. STOP ALL pauses it.
  userProfileDir().then((home) => startEmbedBackground(home), () => startEmbedBackground(null));

  // The engine is NOT started here. PROMPIT used to bring the last model up on
  // its own at boot, which loaded gigabytes into VRAM for anyone who opens the
  // app to use a terminal or a cloud provider and never touches llama.cpp. It
  // now starts when a project is actually switched to it, and stays down
  // otherwise. Only the binary is located, so the model bar can say whether
  // there is anything to start.
  (async () => {
    await probeLlamaFlags();
    const bin = llamaBinary();
    if (!bin) {
      console.log(`[prompit] llama-server not found. ${llamaSearchNote()} Set its path under Engine paths.`);
      return;
    }
    const last = state().llama_opts;
    const ready = last && last.model && isFile(joinPath(modelsDir(), last.model));
    console.log(`[prompit] llama-server: ${bin}`);
    console.log(ready
      ? `[prompit] idle. "${last!.model}" is ready and starts when a project selects llama.cpp.`
      : `[prompit] idle. No model chosen yet. Pick one in the model bar (${modelsDir()}).`);
  })();

  // Closing PROMPIT closes the model it started.
  const shutdown = () => {
    llama.stopping = true;
    // v12.98: and an Unbiased Strata engine with its front end (killEngineNow).
    killEngineNow();
    // v12.76: the decision model's engine first, so its idle timer is cleared with it (prompit_decision.ts).
    killDecisionNow();
    // AUD: and the audio model, when a transcript is being made (its job object ends it on a hard kill too).
    killAllSecondariesNow();
    // The Resources tab's sampler: its timer, and the nvidia-smi or PowerShell it keeps running.
    killMeterNow();
    // Terminals are real processes with children of their own.
    killAllTerminals();
    // Release the state lock so the next process's ownership probe does not
    // depend on the staleness path. A hard kill skips this; the probe's bind
    // test covers that case.
    try { Deno.removeSync(STATE_LOCK); } catch { /* already gone */ }
  };
  // Next version: UPDATES' "Close PROMPIT now" ends the same way, so the next start applies the waiting update.
  setUpdateCloseHook(() => { shutdown(); Deno.exit(0); });
  try { Deno.addSignalListener("SIGINT", () => { shutdown(); Deno.exit(0); }); } catch { /* unsupported */ }
  try { Deno.addSignalListener("SIGTERM", () => { shutdown(); Deno.exit(0); }); } catch { /* unsupported */ }
  globalThis.addEventListener("unload", shutdown);
  // A FAILURE NOBODY HANDLED NO LONGER ENDS PROMPIT (v12.69, B22). Deno's default for a rejected promise with no
  // handler is to exit: every run, every terminal and the engine with it, over one missed catch. Each one is printed
  // here instead, and raised as an alert (one in ten minutes, with a count of the rest), so it is seen, not hidden.
  let rejectAlertAt = 0, rejectHeld = 0;
  globalThis.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    const r = e.reason;
    const why = redactSecrets(String(r instanceof Error ? (r.stack ?? r.message) : r)).slice(0, 600);
    console.error(`[prompit] a failure nobody handled (PROMPIT keeps running): ${why}`);
    const now = Date.now();
    if (now - rejectAlertAt < 600_000) { rejectHeld++; return; }
    rejectAlertAt = now;
    try { appendAlert("server-error", "", `a failure nobody handled; PROMPIT kept running${rejectHeld ? ` (${rejectHeld} more since the last alert)` : ""}: ${why.split("\n")[0]}`, "warn"); } catch { /* printed above */ }
    rejectHeld = 0;
  });
}

export {
  buildRequest, readPrompit,
  resolveAttachments, resolveInsideRoot, isInsideRoot,
  realPathInsideRoot, safeTarget, safeSegment, isAbsolutePath,
  isFilesystemRoot, cleanPathInput, parseActions,
  truncateForContext, formatObservation,
  redactSecrets, parentDir,
  mutateState, state, readStateFromDisk, parseLaunchToken, LAUNCH_TOKEN_ENV,
  djb2, constantTimeEqual, splitAttachments, llamaArgs,
  loadChat, saveChat, clearChat, stripImages, sanitizeOpts, SAMPLING, samplingPayload,
  listSessions, archiveCurrentChat, openSession, renameSession, deleteSession,
  readSessionRaw, sessionsDir, sessionTitleFrom, validSessionId,
  rebuildSessionIndex, SESSIONS_MAX, removeSessions,
  joinPath, isDir, isFile,
  sanitizeSaverFault,
  readGgufInfo, fitVerdict, kvQuantPassed, kvQuantNote, OUT_OF_MEMORY_RE, readGpuProcessMemory, noteDeviceFault, noteFreeVram,
  kvBytesPerToken, buildChatExport, exportFileName, sameSettings,
  digestOversized, digestSystemPrompt, buildAttachmentDigests,
  loopAppend, loopAudit, LOOP_LOG_MAX_BYTES, AUDIT_LINE_MAX, writeFileAtomic,
  integrityDurableNote,
  verifyChain, danglingLine, SNAPSHOT_MAX_FILE_BYTES,
  PROTOCOL_PEP,
  normalizeTranscript, cleanParts, chatBudgetChars, chatFile, llama, LLAMA_MAX_RESTARTS, crashPlan, rememberSecret,
  pickMmproj, replyTokenBudget, parseOpenAI, splitThinkTags,
  loadProp, saveProp, propFile, propTasksDir, saveTaskRecord, listTaskRecords,
  pairProps, partnerGoal, propSetWatch, propRemove, stopPropWatch, handoffFileFor, readHandoffFile,
  partnerHandoverNote, writePartnerHandover, PARTNER_TURN_CYCLES_DEFAULT, partnerDoneIn, propWatchFire, propWatchers,
  propNextRun, propRemainingToday, propToday, sanitizeSchedule, propPick,
  watchMatches, watchIgnored, sanitizeWatch,
  readUsage,
  refusesAsProjectRoot, writeRefusedReason,
  pathRefusalReason, relativeSuggestion, segmentFault,
  roundTo1024, sanitizeUiPrefs, sanitizeProjectPrefs, sanitizeSampling, restoreSampling,
  DEFAULT_LOCAL_REPLY_TOKENS, MAX_LOCAL_REPLY_TOKENS,
  sandboxWrite, sandboxRun, sandboxSelfTest, sandboxFlags,
  AVATARS, AVATAR_INKS, AVATAR_DEFAULT, avatarById, sanitizeInk,
  prompitSection, hasPrompitSection, parseEnforce, parseDoneChecks, globMatch, enforceRefusal,
  denyReadRefusal, denyWriteRefusal, canaryRefusal, persistenceRefusal, canonicalRel,
  Containment, CONTAINMENT_TRIPS, sandboxCeilings, sandboxLowGranted, refreshShelf, shelfProblem, setShelfDirForTest, SHELF_DIR, previewHandlerFor, SANDBOX_JOB_MEMORY_BYTES,
  sha256HexSync, CHAIN_GENESIS, appendAlert, readAlerts, verifyAlertChain, verifyAuditChain, auditHeadFor,
  verifyAuditChainAndAlert,
  HEARTBEAT_MS, heartbeat, setAlertsFileForTest,
  touchLiveness, setLivenessDirForTest, noteProcessStarted, cutOffRun, noteInterruptedRuns,
  modelFingerprint, fingerprintPinVerdict, ENGINE_ENV_BLANKS,
  ensureLowLabel, lowTmpDir, SANDBOX_LOW_PROBE_SOURCE, sandboxEnv, clearNodeShim, NODE_SHIM_OFF, NODE_SHIM_DIR, sweepStaleLowTmp, LOW_TMP_PREFIX, LOW_TMP_STALE_MS,
  parseOutboxItem, outboxList, outboxDecide, OUTBOX_DIR,
  netstatListening, zipEntriesUnsafe, gotifyLauncherText, rewriteCourierBat, autostartScript, sanitizeDeployDirs, deployPathRefusal, deployDirCheck,
  neededReplyTokens,
  // Per-phase thinking, the thinking shape and the loop detector (v11.25).
  stepThinkPolicy, thinkCapFor, samplingForMode, thinkShape, thinkLoopDetected, thinkMetricsReport, looksLikeTest, LOOP_WITNESS_CHARS, LOOP_MAX_TEST_ADOPTIONS,
  foreignLoopCount, LOOP_FOREIGN_REPEATS, draftBlockCount, LOOP_DRAFT_BLOCKS,
  rewriteCutAt, LOOP_REWRITE_VERSIONS, requestHandoff,
  runtimeFactSheet,
  // The render child (v11.28).
  renderBrowserPath, renderArgs, renderMarkerNonce, renderFenceRefusal, parseRenderReport, renderSentences, renderObservation,
  renderPageAt, renderSelfTest, RENDER_JOB_PROCESSES, RENDER_MAX_PER_STEP, renderShim, RENDER_REPORT_PREFIX,
  LOOP_THINK_REDUCED_SHARE, LOOP_THINK_REDUCED_FLOOR, LOOP_THINK_WINDOW, LOOP_THINK_CHECK_EVERY, LOOP_THINK_REPEATS,
  captureSnapshot, restoreSnapshot, diffAgainstDisk, snapshotIds, readManifest, clearSnapshots,
  orphanedLoopStores, claimRestore, restoreHeldFor, projectRoot,
  storeKeyFor, alertSeqBreak, chatsHomeRollbackRefusal, snapshotClearEndpoint, snapshotDiffEndpoint,
  workspaceDeleteEndpoint, deleteCensus, deleteUndoVerdict, DELETE_COUNT_MAX,
  primeAlertHead, pruneSnapshots, SNAPSHOT_KEEP,
  retireSnapshotStore, orphanedSnapshotStores,
  clearAuditLog,
  recordSelfTest, rotateLogIfOver, LLAMA_CRASH_LOG_MAX_BYTES,
  snapshotDirFor, snapshotWalk, snapshotFence,
  appendThinking, THINK_LOG_FILE, THINK_LOG_MAX_BYTES, THINK_BUF_FLUSH_BYTES,
  unsandboxableReason, mechanicalHandoff, SANDBOX_PROBE_SOURCE, spawnScoped,
  claimProjectRun, ownsProjectRun, releaseProjectRun, projectRunHeld,
  releaseSessionRuns, abortProjectRun, loopControllers, loopMetricsNote, setupSocket,
  makeTickGate, arrivalFolders, debounced, watchArrivals, ARRIVAL_DEBOUNCE_MS, propWritesSettled,
  listDirShallow, observationBody,
  CREDIT_DOCS,
  SANDBOX_RUN_OUTPUT_CAP, exists,
  replyBudget, autoHandoffTokens, renderFileDigest, noteFile,
  evaluateDone, parseHandoff, renderHandoff, isContextOverflow, isEngineUnreachable, runLoopCore, loopDirFor,
  LOOP_HANDOFF_TOKENS, LOOP_HANDOFF_FLOOR, LOOP_DEFAULT_BUDGET, LOOP_BUDGET_CAPS, PROTOCOL_LOOP,
  LOOP_WORK_RESERVE_TARGET,
  observationBudget, OBS_TRUNCATE, OBS_TRUNCATE_MIN, OBS_SHARE_OF_WINDOW,
  parseReadTarget, parsePatchTarget, renderFileSlice, applyPatch, patchRefusal, searchProject,
  sensitiveReadReason,
  thinkingBudget, budgetNote, budgetIgnored, withBudgetNote, BUDGET_FORCE_MESSAGE,
  ANSWER_RESERVE_SHARE, ANSWER_RESERVE_SHARE_LOOP, ANSWER_RESERVE_MIN,
  llamaPort, llamaBase, llamaPortRefusal, netPermissionRefusal, restoreLlamaPort, LLAMA_PORT_DEFAULT,
  parseHandoffFile, mergeLearned, HANDOFF_FILE,
  readHandoffSeed, writeHandoffFile, rulesFileRefusal, HANDOFF_SEED_OPEN, HANDOFF_SEED_CLOSE, HANDOFF_SEED_MAX_CHARS,
  leadingSlashNote, outlineForPrompt, outlineObservation,
  listSkills, readSkillBody, renderSkillIndex,
  REASONING_EFFORTS, templateReadsEffort,
  // Engine profiles (v11.19).
  sanitizeProfile, sanitizeProfiles, pickWithProfiles, profileRunFields, engineMatches, PROFILE_MAX,
  effectiveProfileName, watchPatternRefusal, imageMimeOf, LOOP_VIEW_MAX_BYTES,
  parseHunk, applyTextPatch, hunkSplits, applyHunkPatch, nearestTextMatch, looseMatchCounts,
  LOOP_TOOLS, toolCallToFence, toolCallsToText, fenceFor,
  renderRepoMap, repoMapLine, LOOP_MAP_CHARS,
  parseTestScript, LOOP_TEST_TAIL_CHARS,
  parseToolManifest, toolManifestRefusal, protectedProjectWrites, runOperatorTool, TOOLS_DIR, TOOL_NAME_RE,
  ceilingsOffAlertDetail, toolRefusalIsTamper,
  readFenceVerdict, listDirGuarded, projectRulesPath, renderReachNote,
  writeRootsFromArgs, unixWrapArgs,
  resolveSignKey, deployStartTarget,
  // The circuit breaker, and the flag that stops a run resurrecting an
  // engine the operator switched off.
  abortAllRuns, runningProjects, stopLlama, chatTitles, chatKey, sectionAlternatives, LEGACY_RULES_FILE,
  listFolder, binaryReadReason, sandboxFileOp, LIST_MAX_ENTRIES,
  forgetTaskRecord, forgetAllTaskRecords, readTaskRecord, taskRecordHash, cappedPush,
  usedForeignToolSyntax, FOREIGN_TOOL_NOTE, notationSlip, plainPathLine, nextLineFileAt,
  PROMPIT_VERSION, getConfig, setBuildInfo,
  extractScriptBlocks, pageParseObservations, pageSmokeObservation,
  parsePortArg, foreignStateOwner, claimStateOwnership, resetStateOwnershipForTest, STATE_LOCK, PORT,
  rulesBlockForModel, stripCanaryRules, rulesTextForModel, modelViewOf, scriptFenceFor, rulesCopyRefusal, isRulesFile, RULES_RAW_REFUSAL, writePepFiles,
  chatsHomeDir, chatDirName, sessionsMaxFor, isChatsHome,
  chatMetaFor, CHATS_HOME_NAME, SESSIONS_MAX_HOME, propRootRefusal, removeProject,
  chatsHomeRefusal, chatsHomeAdoptionRefusal,
  projectRootRefusal, pruneSessions,
  snapshotsListEndpoint,
  propTasksEndpoint,
  sliceThinkingLog, propThinkingEndpoint,
  holdAlertsUntilClaimed,
  releaseHeldAlerts,
  alertToolRefusal,
  clearToolRefusal,
};
export type {
 ChatMsg,
  FileLedger,
  LoopDeps, LoopHandoff,
};
