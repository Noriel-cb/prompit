// prompit_api.ts
// The remaining API endpoints (v11.65): the record (audit, verify, alerts, clear), rollback with its run claim and undo-point check, chat, sessions and export, skills, sampling and preferences, and the engine's start, stop and restart.
//
// Moved out of prompit_server.ts byte-for-byte (v11.65). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { chatsHomeRefusal, propWorking, propProviderSave } from "./prompit_run.ts";
import { joinPath, statSafe, readTextCapped, writeFileAtomic, isFile, IS_WIN } from "./prompit_core.ts";
import { THINK_LOG_FILE, THINK_LOG_MAX_BYTES, thinkingForChat } from "./prompit_thinking.ts";
import { loopDirFor, auditHeads, state, projectRoot, appendAlert, ALERTS_FILE, chatKey, SKILLS_DIR, mutateState, sanitizeUiPrefs, sanitizeProjectPrefs, takeImageMigration, takeCriticalPassesReset } from "./prompit_state.ts";
import { loopAudit, HASH_RE, verifyAuditChain, readAlerts, verifyAlertChain } from "./prompit_record.ts";
import { json, broadcast } from "./prompit_wire.ts";
import { redactSecrets, windowsTool, WINDOWS_PROGRAMS } from "./prompit_secrets.ts";
import { snapshotIds, readManifest, diffAgainstDisk, captureSnapshot, restoreSnapshot, clearSnapshots, snapshotWalk, pointHoldsContent } from "./prompit_snapshots.ts";
import { safeTarget, pathRefusalReason, canonicalRel } from "./prompit_paths.ts";
import { parseEnforce, readPrompit } from "./prompit_rules.ts";
import { readFenceVerdict } from "./prompit_looptools.ts";
import { projectRunHeld, claimRestore, releaseProjectRun, runningProjects, abortAllRuns } from "./prompit_runs.ts";
import { loadChat, usageFor, clearChat, chatTitles, liveChatTitle, cleanSessionTitle, saveChat, sessionTitleFrom, SESSIONS_MAX, listSessions, sessionsMaxFor, chatOriginFor, archiveBeforeClear, type SettingsSnapshot, snapshotKvWords, type ChatMsg, readSessionRaw, loadSettingsLog, validSessionId, openSession, renameSession, deleteSession, sessionAsContext, chatForPage } from "./prompit_chats.ts";
import { CREDIT_DOCS, SCRIPT_DIR, userProfileDir, VIDEO_MAX_FILE_BYTES, PLACED_MAX_FILE_BYTES } from "./prompit_config.ts";
import { listSkills, skillPath, SKILL_NAME_RE, ensureSkillsDir, renameSkillIn } from "./prompit_skills.ts";
import { broadcastLlama, SAMPLING, sanitizeOpts, startLlama, llamaStatus, stopLlama, llama, queryFreeVramMib, restartFreezeAsk } from "./prompit_engine.ts";
import { MAX_ATTACH_BYTES } from "./prompit_attachments.ts";
import { sanitizeSampling } from "./prompit_request.ts";
import { propStopRunning } from "./prompit_propdesk.ts";
import { sdBinary, sdSearchNote, sdBinaryRefusal, imageStatus, listImageModels, imageModelPath, imageFileKind, sanitizeImageDraft, IMAGE_SIZES, IMAGE_STEPS, IMAGE_CFG, IMAGE_FLOW_SHIFT, IMAGE_PER_TASK, IMAGE_MINUTES, IMAGE_REFS_MAX, IMAGE_PLACES_MAX, imageVisionProblem, imageFileBytes, imageNeedMib, noFitRemembered, fitKey, keepRefusal, sharedImageJudgement, allowSharedImageSize, parseImageSize } from "./prompit_imagegen.ts";
import { imageDraft, imageSetupProblem, imageProfileForModels, PICTURES, videoDraft, videoSetupProblem, videoEncoderWarning, videoProfileForModels, VIDEOS } from "./prompit_profiles.ts";
import { sanitizeVideoDraft, listVideoModels, videoFiles, VIDEO_FAMILIES, VIDEO_STEPS, VIDEO_CFG, VIDEO_PER_TASK, VIDEO_MINUTES } from "./prompit_videogen.ts";
import { embedDraft, embedSetupProblem, embedForModels, embedStatus, listEmbedFiles, embedFilesWithoutPooling, modelFacts, embedFileKind, sanitizeEmbedDraft, embedFolderRefusal, indexFacts, indexProject, indexMemory, indexFolder, dropIndex, searchByMeaning, rememberTranscript, resumeEmbedBackground, stopEmbedEngine, EMBED_PORT, EMBED_CTX, EMBED_THREADS, EMBED_IDLE_MINUTES, EMBED_FOLDERS_MAX, MEANING_K, type IndexResult } from "./prompit_embed.ts";
import { audioDraft, audioSetupProblem, audioForModels, audioStatus, listAudioFiles, audioModelPath, audioFileKind, sanitizeAudioDraft, transcribe, transcribeFile, audioFormatOfName, AUDIO_FILE_MINUTES, AUDIO_MIC_MINUTES, AUDIO_CTX, AUDIO_THREADS, AUDIO_INSTRUCTION_DEFAULT, AUDIO_MAX_BYTES, audioClock, AUDIO_LANGUAGES, AUDIO_IDLE_MINUTES, AUDIO_VOICES, AUDIO_SPEAK_CHARS, MIC_KEY_DEFAULT, micKeyRefusal, audioLoaded, audioPortInUse, audioSetupSaved, speak, audioCanSpeak, audioSpeakWhy, audioSpeechForModels, speakFile, speechSourceOfName, AUDIO_SPEECH_CHARS, AUDIO_SPEECH_MAX_BYTES } from "./prompit_audio.ts";
import { decisionSetup, decisionSetupProblem, decisionModelPath, listDecisionModels, routeOptionCount, decisionStatus, sanitizeDecisionSetup, saveDecisionSetup, startDecision, stopDecision, DECISION_NGL, DECISION_IDLE, DECISION_THRESHOLD } from "./prompit_decision.ts";

/** The rollback endpoints, all four (v11.50). A folder that is now the chats
 *  home may have been an ordinary project first — registered by hand, or
 *  adopted — and its store can still hold points from that era. Restoring one
 *  puts back one chat's files over every later chat's and DELETES the rest,
 *  because a restore removes what the point never captured; clearing takes
 *  away the only record of what is there. Listing and diffing are refused too,
 *  so the ROLLBACK section never renders for the home at all, rather than
 *  offering buttons that always say no. */
export function chatsHomeRollbackRefusal(project: string): string | null {
  return chatsHomeRefusal(project, "a rollback point there was taken of ONE moment in one chat's life, so putting it back would overwrite that chat and delete every chat's files that came after it");
}

/**
 * Empty the audit log.
 *
 * Deliberately its OWN action, and not something a task deletion does on the
 * operator's behalf. §4.1r: this file is what answers "did the model break
 * something on my machine", and on the one occasion that question was actually
 * asked it was the audit log that proved the model had written nothing. It is
 * also append-only and shared by every task, so editing individual lines out of
 * it would be rewriting a forensic record during a tidy-up.
 *
 * Emptied, not deleted: the next line appends to a file that is expected to be
 * there, and a missing one would be created anyway.
 */
/**
 * Clear a project's audit log: the operator's explicit, audited act.
 *
 * CLEARING MEANS CLEARING (v11.35). This truncated the live file and left two
 * things behind: the in-memory chain head, so the `audit-cleared` line written
 * next chained to a hash the file no longer held; and the rotated `.1`, which
 * the verifier then required the fresh file to anchor to. The first made the
 * cleared log read as an amputated head, the second as a break. Both
 * generations go, the head is forgotten so the first new line anchors to
 * genesis, and the one line that remains says who did it.
 */
export function clearAuditLog(project: string): void {
  const file = joinPath(loopDirFor(project), "audit.log");
  // v12.75 (review g1 S16): a project that never ran has no record folder yet, and the write below answered 500 for it.
  // Made first; what is kept, the line written after, and the refusals are as they were.
  Deno.mkdirSync(loopDirFor(project), { recursive: true });
  Deno.writeTextFileSync(file, "");
  try { Deno.removeSync(file + ".1"); } catch { /* no rotated generation */ }
  auditHeads.delete(loopDirFor(project));   // keyed on the directory since #2
  // Its own first line, so an empty log is never mistaken for a Prop that
  // has done nothing.
  loopAudit(project, "audit-cleared", "the operator cleared the audit log");
}

export async function loopAuditClearEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = typeof body.project === "string" ? body.project : "";
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  // Audit wave B (M7.1): not under a run that is writing to it, the same gate the snapshot clear has; and the clear goes
  // off the machine as an alert, because the record it empties is the one an intruder would want gone.
  if (projectRunHeld(project) || propWorking(project)) {
    return json({ error: "a task is running in this project right now, and it is writing to this audit log. Stop it first, then clear." }, 409);
  }
  try { clearAuditLog(project); }
  catch (e) { return json({ error: redactSecrets("could not clear the audit log: " + String(e)) }, 500); }
  appendAlert("audit-cleared", project, "the operator cleared the audit log", "warn");
  return json({ ok: true });
}

/** The audit log, read back. It has always been written and never been
 *  readable, which is the §4.1t gap: a Prop you cannot ask "what did you do
 *  overnight" is not one. Read-only, capped, and already redacted on the way
 *  in — loopAudit runs every line through redactSecrets. */
export const AUDIT_READ_MAX_BYTES = 512_000;

/* --- the snapshot store's endpoints ---------------------------------------
 * The project name always comes from the REGISTRY, never off the wire: it
 * decides a directory. Restore is refused while anything is generating in
 * that project — putting files back under a run that is mid-write would
 * produce a tree neither of them meant. */
export function snapshotsListEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  {
    const why = chatsHomeRollbackRefusal(project);
    if (why) return json({ error: why }, 400);
  }
  const rows = snapshotIds(project).map((id) => {
    const m = readManifest(project, id);
    // #8: a file the walk saw but could not store is recorded in `skipped`
    // and was reported nowhere else — not diffed, not restored, and until
    // now not even listed. Carry the count so the UI can mark the row the
    // way it already marks `incomplete`.
    return m
      ? { id: m.id, at: m.at, label: m.label, files: Object.keys(m.files).length, incomplete: m.incomplete ?? null, skipped: (m.skipped ?? []).length }
      : { id, at: 0, label: "(unreadable manifest)", files: 0, incomplete: "unreadable", skipped: 0 };
  }).reverse();
  return json({ ok: true, snapshots: rows });
}

export function snapshotDiffEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  const root = projectRoot(project);
  if (!root) return json({ error: "that project has no folder" }, 400);
  {
    const why = chatsHomeRollbackRefusal(project);
    if (why) return json({ error: why }, 400);
  }
  const d = diffAgainstDisk(project, String(url.searchParams.get("id") ?? ""), root);
  if (!d) return json({ error: "no such snapshot" }, 404);
  return json({ ok: true, ...d });
}

export async function snapshotRestoreEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  const root = projectRoot(project);
  if (!root) return json({ error: "that project has no folder" }, 400);
  {
    const why = chatsHomeRollbackRefusal(project);
    if (why) return json({ error: why }, 400);
  }
  // BOTH GATES, NOT JUST THE LATE ONE (v11.33). `projectRunHeld` goes true
  // only once `runGeneration` starts — which is after the engine has been
  // woken and the rollback point taken, minutes later on a profile switch. In
  // that window a restore ran against a tree a Prop task was already
  // working in: files replaced under a live run, and the delete half removing
  // what the task had just written.
  if (projectRunHeld(project) || propWorking(project)) {
    return json({ error: "a task is running in this project right now. Stop it first, then restore." }, 409);
  }
  const id = String(body.id ?? "");
  // HELD FOR THE WHOLE OPERATION (v11.50), not only checked on the way in.
  // See claimRestore: everything below awaits, and a Prop was pickable in
  // every one of those gaps.
  const ticket = claimRestore(project);
  try {
  // The restore is itself undoable: the tree as it stands is captured first,
  // so a restore of the wrong snapshot costs one more click and no work.
  // v12.75 (review S9): `keep`, so the undo point's prune never takes the point about to be restored (the oldest of a full store).
  const before = await captureSnapshot(project, root, `before restoring ${id}`, { keep: id });
  // THE UNDO POINT IS A PRECONDITION, NOT A COURTESY (v11.33). This return
  // was never inspected, so when the pre-capture failed — a full disk, a
  // locked file, a store that would not write — the deletion pass below ran
  // anyway and the tree as it stood was gone with no way back. The comment
  // above promises exactly the opposite.
  if (!before.ok) {
    return json({ error: `the undo point could not be taken (${before.error ?? "unknown"}), so the restore was refused: there would be no way back from it` }, 409);
  }
  // AND IT HAS TO BE RESTORABLE (v11.50). `ok` only says a manifest was
  // written; `note` says the walk hit a cap, and restoreSnapshot refuses an
  // incomplete point outright — so an undo point with a note is a point that
  // can never be used, and the code was about to destroy the tree behind it.
  // Exactly the shape of the `!before.ok` refusal beside it, for the same
  // reason, and alerted because an unattended caller has no dialog to read.
  if (before.note) {
    loopAudit(project, "snapshot-restore-refused", `${id}: the undo point is incomplete (${before.note})`);
    appendAlert("snapshot-incomplete", project, `a restore was refused: its undo point could not be captured completely (${before.note})`, "warn");
    return json({ error: `the undo point could only be captured in part (${before.note}), so it could never be restored and the restore was refused: there would be no way back from it` }, 409);
  }
  const r = await restoreSnapshot(project, id, root);
  if (!r.ok) {
    loopAudit(project, "snapshot-restore-refused", `${id}: ${r.error ?? "restore failed"}`);
    return json({ ...r, error: r.error ?? "restore failed", undo: before.id }, 400);
  }
  const stuck = r.removalFailed.length ? `, ${r.removalFailed.length} could NOT be removed` : "";
  loopAudit(project, "snapshot-restore", `${id}: ${r.restored} restored, ${r.removed} removed${stuck}${r.missing.length ? `, ${r.missing.length} MISSING` : ""}${r.deep ? `; ${r.deep}` : ""}`);
  broadcast({ event: "NOTICE", payload: `Restored ${project} to the snapshot from ${id}: ${r.restored} file(s) put back, ${r.removed} removed${stuck ? `. ${r.removalFailed.length} file(s) could not be removed: ${r.removalFailed.slice(0, 5).join(", ")}` : "."}${r.deep ? ` ${r.deep}.` : ""}` });
  return json({ ...r, ok: true, undo: before.ok ? before.id : null });
  } finally {
    releaseProjectRun(project, ticket);
  }
}

export async function snapshotClearEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  {
    const why = chatsHomeRollbackRefusal(project);
    if (why) return json({ error: why }, 400);
  }
  // THE SAME GATE THE RESTORE HAS (v11.50). Clearing is the MORE destructive
  // of the two — a restore can be undone by the point it takes first, and this
  // deletes every point there is — and it was the one without a guard: an
  // operator tidying an old project's history while a Prop task ran
  // unattended in it deleted, among everything else, the rollback point that
  // task had taken before it started.
  if (projectRunHeld(project) || propWorking(project)) {
    return json({ error: "a task is running in this project right now, and the point it took before it started is in that store. Stop it first, then clear." }, 409);
  }
  const ok = clearSnapshots(project);
  if (ok) {
    loopAudit(project, "snapshot-clear", "the operator emptied the snapshot store");
    appendAlert("snapshots-cleared", project, "the operator emptied the snapshot store", "warn");   // audit wave B (M7.1)
  }
  return ok ? json({ ok: true }) : json({ error: "the store could not be removed" }, 500);
}

/* ---- the operator's delete (v12.53) ------------------------------------------------------------------------------------
 *
 * The operator, 12 October 2026: "add a way to delete files via prompit rather than going through file explorer". One file
 * or one folder inside an open project, from the file tree. It is the OPERATOR's act, behind the token like the editor's
 * save, and no model reaches it: a model deletes with its own `delete` verb, under its own fences, through the sandbox.
 *
 *   - Only inside the project (`safeTarget`), and never the project folder itself.
 *   - A link is removed as a link. Nothing is ever followed: the count below is by lstat, and the removal is the runtime's
 *     own recursive remove, which unlinks a link or a junction and does not enter it (a test deletes a folder holding a
 *     junction to a folder outside the project, and the outside folder's file is still there).
 *   - Not while a run or a Prop task works in the project, and the project is HELD for the whole operation (claimRestore):
 *     the capture below awaits, and a task was otherwise pickable in that gap, as it was for a restore before v11.50.
 *   - A rollback point first, so ROLLBACK can put it back. A point that already holds the tree as it stands is reused, not
 *     taken again: a row of deletes would otherwise push forty older points out of the store, the Prop tasks' among them.
 *   - What rollback does NOT hold (a credential-named file, a file the rules fence, one over the store's size cap, a
 *     skipped folder such as .prompit_run, anything in the chats home) is deleted for good, and only when the request says
 *     `permanent`: the page asks for exactly that in its own words first. `dry` answers what would happen, and changes nothing.
 *   - Audited, so the project's record says who deleted what and which point holds it.
 */
export const DELETE_COUNT_MAX = 20_000;
/** Said after the wall's own reason when it refuses a path: a link's own row is among them (`safeTarget` acts on no link,
 *  wherever it points), and the wall's words for that are about where a path resolves, not about what to do. */
export const DELETE_ONLY_PLAIN = "PROMPIT deletes only a file or a folder plainly inside this project, never a link: remove a link yourself.";

/** What sits at `abs`, by lstat: links counted as one entry and never entered. `files` are project-relative, forward
 *  slashes, capped at DELETE_COUNT_MAX (`more` says the count stopped there). */
export function deleteCensus(abs: string, rel: string): { kind: "file" | "folder" | "link"; files: string[]; bytes: number; more: boolean } | null {
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(abs); } catch { return null; }
  if (st.isSymlink) return { kind: "link", files: [], bytes: 0, more: false };
  if (!st.isDirectory) return { kind: "file", files: [rel], bytes: st.size, more: false };
  const files: string[] = [];
  let bytes = 0, more = false, seen = 0;
  const stack: [string, string][] = [[abs, rel]];
  while (stack.length) {
    const [dir, drel] = stack.pop()!;
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(dir)]; } catch { continue; }
    for (const e of entries) {
      if (++seen > DELETE_COUNT_MAX) { more = true; break; }
      const p = joinPath(dir, e.name), r = `${drel}/${e.name}`;
      if (e.isSymlink) continue;                       // a link: removed with its folder, never entered, nothing of it counted
      if (e.isDirectory) { stack.push([p, r]); continue; }
      files.push(r);
      try { bytes += Deno.lstatSync(p).size; } catch { /* gone since the listing */ }
    }
    if (more) break;
  }
  return { kind: "folder", files, bytes, more };
}

/** Why a delete could not be undone from ROLLBACK, or null when a point holds (or will hold) every file under it. Pure
 *  over what it is handed, so the page's question and the delete itself cannot disagree. */
export function deleteUndoVerdict(c: { kind: string; files: string[]; more: boolean }, held: Set<string> | null, noStore: string | null, incomplete: string | undefined): { undo: boolean; unheld: string[]; why: string } {
  if (noStore) return { undo: false, unheld: c.files, why: `This cannot be undone: ${noStore}.` };
  if (c.kind === "link") return { undo: false, unheld: [], why: "This is a link. The link is removed, not what it points to, and rollback does not keep links: removing it cannot be undone from here." };
  if (c.more) return { undo: false, unheld: [], why: `This cannot be undone: the folder holds more than ${DELETE_COUNT_MAX} entries, too many to check against rollback.` };
  // A folder with no file under it (empty, or holding only empty folders and links): rollback keeps files, so no point
  // would hold anything of it, and none is taken. Said as it is, so the question and the delete agree.
  if (c.kind === "folder" && !c.files.length) return { undo: false, unheld: [], why: "This folder holds no files, so there is nothing in it to lose. Rollback keeps files, not empty folders or links: the folder is not put back from here." };
  if (incomplete || !held) return { undo: false, unheld: c.files, why: `This cannot be undone: a rollback point of this project would be incomplete (${incomplete ?? "the project could not be walked"}).` };
  const unheld = c.files.filter((f) => !held.has(f));
  if (!unheld.length) return { undo: true, unheld, why: "A rollback point holds it, so ROLLBACK can put it back." };
  const all = unheld.length === c.files.length;
  return { undo: false, unheld, why: `${all ? (c.files.length === 1 ? "Rollback does not keep this file" : "Rollback keeps none of these files") : `Rollback does not keep ${unheld.length} of these ${c.files.length} files`} (too large, a credential file, a file your rules fence, or a folder rollback skips): ${all ? "deleting is for good" : "those are deleted for good"}.` };
}

export async function workspaceDeleteEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  const root = projectRoot(project);
  if (!root) return json({ error: "that project has no folder" }, 400);
  const rel = canonicalRel(body.rel).replace(/\/+$/, "");
  if (!rel || rel === ".") return json({ error: "the project folder itself is not deleted from here. Forget the project, then remove the folder yourself." }, 400);
  const abs = safeTarget(root, rel);
  if (!abs) return json({ error: `${pathRefusalReason(root, rel)} ${DELETE_ONLY_PLAIN}` }, 400);
  const census = deleteCensus(abs, rel);
  if (!census) return json({ error: "nothing is there to delete (it may be gone already)" }, 404);
  if (projectRunHeld(project) || propWorking(project)) {
    return json({ error: "a task is running in this project right now. Stop it first, then delete." }, 409);
  }
  const noStore = chatsHomeRollbackRefusal(project) ? "this is the chats home, where rollback is not offered" : null;
  const walked = noStore ? null : snapshotWalk(root);
  const held = walked ? new Set(walked.files.map((f) => f.rel)) : null;
  const verdict = deleteUndoVerdict(census, held, noStore, walked?.incomplete);
  const facts = { rel, kind: census.kind, files: census.files.length, bytes: census.bytes, undo: verdict.undo, unheld: verdict.unheld.length, why: verdict.why };
  if (body.dry === true) return json({ ok: true, dry: true, ...facts });
  if (!verdict.undo && body.permanent !== true) return json({ error: verdict.why, code: "no_undo", ...facts }, 409);

  // HELD from here to the end, taken with no await since the check above.
  const ticket = claimRestore(project);
  try {
    let point: string | null = null, reused = false;
    // Only when rollback keeps something under it: a point taken for a file rollback does not keep (or for a link) would
    // hold nothing of it, would still push an older point out of the store, and would read in the record as an undo.
    const heldSome = census.files.some((f) => held?.has(f));
    if (!noStore && heldSome) {
      // A point that already holds the tree as it stands (nothing added, nothing changed since it was taken) and every
      // file under this that rollback keeps is the undo point: nothing is taken again.
      // Next version: and only when the files it holds have its content. Size and time do not see an edit that keeps both,
      // and a restore of the point would put the old content back over it. Asked last, so a tree that already reads as
      // changed is not read; on the walk taken above, so the tree is walked no more often than before.
      const newest = snapshotIds(project).at(-1) ?? null;
      const m = newest ? readManifest(project, newest) : null;
      const d = newest && m && !m.incomplete ? diffAgainstDisk(project, newest, root) : null;
      if (newest && m && d && !d.incomplete && d.added.length === 0 && d.changed.length === 0 && census.files.every((f) => !held?.has(f) || f in m.files)
        && await pointHoldsContent(project, newest, root, walked ?? undefined)) {
        point = newest; reused = true;
      } else {
        const before = await captureSnapshot(project, root, `before deleting ${rel}`);
        if (before.ok && !before.note && before.id) point = before.id;
        else if (verdict.undo) {
          // The page was told ROLLBACK could put it back. It cannot, so nothing is deleted.
          loopAudit(project, "operator-delete-refused", `${rel}: the rollback point could not be taken (${before.error ?? before.note ?? "unknown"})`);
          return json({ error: `the rollback point could not be taken (${before.error ?? before.note ?? "unknown"}), so nothing was deleted: there would be no way back` }, 409);
        }
      }
    }
    // Asked again after the await: the tree may have changed under the capture.
    const now = safeTarget(root, rel);
    let st: Deno.FileInfo | null = null;
    try { st = now ? Deno.lstatSync(now) : null; } catch { st = null; }
    if (!now || !st) return json({ error: "it is no longer there: nothing was deleted" }, 409);
    try {
      if (st.isDirectory && !st.isSymlink) Deno.removeSync(now, { recursive: true });
      else Deno.removeSync(now);
    } catch (exc) {
      const left = deleteCensus(now, rel);
      const msg = redactSecrets(String(exc instanceof Error ? exc.message : exc));
      loopAudit(project, "operator-delete-failed", `${rel}: ${msg}${left ? `; ${left.files.length} file(s) still there` : ""}`);
      return json({ error: `could not delete ${left && census.kind === "folder" ? "all of it" : "it"}: ${msg}${left && census.kind === "folder" ? ` (${left.files.length} file(s) are still there)` : ""}`, point }, 400);
    }
    const kept = point ? `rollback point ${point}${reused ? " (already held it)" : ""}` : "no rollback point";
    loopAudit(project, "operator-delete", `${rel} (${census.kind}${census.kind === "folder" ? `, ${census.files.length} file(s)` : ""}, ${census.bytes} bytes; ${kept}${verdict.undo ? "" : `; for good: ${verdict.unheld.length || census.files.length || 1}`})`);
    return json({ ok: true, ...facts, point, reused });
  } finally {
    releaseProjectRun(project, ticket);
  }
}

export function loopAuditEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  // The project name decides a directory, so it comes from the registry and
  // never off the wire — loopDirFor sanitises as well, belt and braces.
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get("limit") ?? 300)));
  const file = joinPath(loopDirFor(project), "audit.log");
  let text = "";
  try {
    const st = statSafe(file);
    if (!st) return json({ ok: true, lines: [] });
    const raw = Deno.readFileSync(file);
    // The TAIL is what anyone wants, and it bounds the read: an audit log runs
    // to hundreds of KB on a long-lived project.
    const slice = raw.length > AUDIT_READ_MAX_BYTES ? raw.slice(raw.length - AUDIT_READ_MAX_BYTES) : raw;
    text = new TextDecoder().decode(slice);
  } catch (e) {
    return json({ error: `could not read the audit log: ${redactSecrets(String(e))}` }, 500);
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(-limit).map((l) => {
    const [stamp, kind, ...rest] = l.split("\t");
    // The chain field (v11.13) rides last and is not for reading.
    if (rest.length && HASH_RE.test(rest[rest.length - 1])) rest.pop();
    return { at: stamp ?? "", kind: kind ?? "", text: rest.join("\t") };
  });
  return json({ ok: true, lines });
}

export function loopAuditVerifyEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  return json({ ok: true, project, chain: verifyAuditChain(project) });
}

export function alertsEndpoint(url: URL): Response {
  const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get("limit") ?? 200)));
  return json({ ok: true, file: ALERTS_FILE, lines: readAlerts(limit), chain: verifyAlertChain() });
}

export function getChatEndpoint(url: URL): Response {
  const project = url.searchParams.get("project") ?? "";
  if (!project) return json({ messages: [], usage: { in: 0, out: 0, think: 0 } });
  // Images are never stored, so what comes back is pure text. Next version: without a turn's kept budget figures, which
  // are for the model alone (chatForPage).
  return json({ messages: chatWithThinking(project, chatForPage(loadChat(project))), usage: usageFor(project) });
}

/** A chat as it goes to the page, each Pump or Prop reply with its reasoning read back from the folder's thinking.log
 *  (next version, thinkingForChat) as `think`, so a reload keeps the THINKING card. PAGE ONLY: the copies made here are
 *  what the response carries; the chat file, a saved chat, buildRequest, the export and the audit log never see them.
 *  The project must be registered and the path is the loop directory's own, never one off the wire. One read of each
 *  generation, the rotated one first, each capped; a log that is missing, too large or unreadable gives no `think`. */
export function chatWithThinking(project: string, msgs: ChatMsg[]): (ChatMsg & { think?: string })[] {
  if (!msgs.length || !Object.hasOwn(state().projects, project)) return msgs;
  const base = joinPath(loopDirFor(project), THINK_LOG_FILE);
  let text = "";
  for (const p of [base + ".1", base]) {
    if (!isFile(p)) continue;
    // Twice the rotation size: the live file rotates before a write, so one last step may take it past the size.
    try { text += readTextCapped(p, THINK_LOG_MAX_BYTES * 2) + "\n"; } catch { /* unreadable or too large: left out */ }
  }
  if (!text) return msgs;
  const think = thinkingForChat(text, msgs, Date.now());
  return think.size ? msgs.map((m, i) => think.has(i) ? { ...m, think: think.get(i)! } : m) : msgs;
}

/* ---- saved chats -------------------------------------------------------
 *
 * Everything that CHANGES an archive refuses while the project is generating.
 * The panel refuses too, but a refusal that lives only in the page is not a
 * guard: a stale tab, a second window, or a hand-made request would otherwise
 * archive a transcript out from under a run that is still writing to it.
 */
export function runningRefusal(project: string): Response | null {
  return projectRunHeld(project)
    ? json({ error: "This project is still generating. Stop it first with ■, where SEND was." }, 409)
    : null;
}

/** Name the LIVE conversation. An empty title clears the choice and puts the
 *  derived one back, which is the only way to undo a rename. */
export async function chatTitleEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = typeof body.project === "string" ? body.project : "";
  if (!Object.hasOwn(state().projects, project)) return json({ error: "unknown project" }, 404);
  const raw = typeof body.title === "string" ? body.title.trim() : "";
  const key = chatKey(project);
  // v12.75 (review g1 S7): the stored title is looked for BEFORE it is replaced or cleared. A clear as the first touch after
  // a start deleted an empty entry, and the save below then read the old name back off the file and wrote it again.
  liveChatTitle(project);
  if (raw) chatTitles.set(key, cleanSessionTitle(raw));
  else chatTitles.delete(key);
  await saveChat(project, loadChat(project), undefined, false);
  return json({ ok: true, title: liveChatTitle(project) || sessionTitleFrom(loadChat(project)) });
}

export function sessionsListEndpoint(url: URL): Response {
  const project = url.searchParams.get("project") ?? "";
  if (!project) return json({ sessions: [], max: SESSIONS_MAX, live: null });
  const live = loadChat(project);
  return json({
    sessions: listSessions(project),
    // The cap this project actually prunes at, so the panel's "N of M saved"
    // is not a second opinion about it (§4.2 #17). The chats home keeps 50.
    max: sessionsMaxFor(project),
    // The conversation on screen, described the same way as the saved ones so
    // the panel can show it in the same list without inventing figures.
    live: live.length
      ? {
        title: liveChatTitle(project) || sessionTitleFrom(live),
        msgs: live.length,
        chars: live.reduce((n, m) => n + m.content.length, 0),
        // Its real dates, so the panel can list it in its chronological place
        // instead of pinning it to the top and moving it whenever you switch.
        created: chatOriginFor(project).created,
        updated: chatOriginFor(project).updated,
      }
      : null,
  });
}

export async function sessionNewEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  if (!project) return json({ error: "project is required" }, 400);
  const busy = runningRefusal(project);
  if (busy) return busy;
  // v12.75 (review): never cleared when it could not be archived.
  const kept = archiveBeforeClear(project);
  if (!kept.ok) return json({ error: kept.error }, 500);
  clearChat(project);
  return json({ ok: true, archived: kept.archived, sessions: listSessions(project) });
}

/* --- exporting one chat ----------------------------------------------------
 *
 * Markdown, not JSON: the point is a file a person reads and keeps. It is
 * built HERE rather than in the browser because the browser never has the
 * settings log or the archived transcripts, and shipping them to it just to
 * format them would put a second copy of the conversation on the wire.
 *
 * Everything goes through redactSecrets on the way out, exactly as the stored
 * transcript already does. An export is the one operation whose whole purpose
 * is to move the conversation somewhere else, so it is the last place to be
 * careless with a key that was pasted into it.
 */
export function fmtSettings(rows: SettingsSnapshot[]): string {
  if (!rows.length) {
    return "_Not recorded. This chat predates settings being kept, or no message was sent in it._\n";
  }
  const fields: [string, (s: SettingsSnapshot) => string][] = [
    ["Provider", (s) => s.provider],
    ["Model", (s) => s.model || "(none)"],
    ["Mode", (s) => s.mode],
    ["Context", (s) => (s.ctx ? s.ctx.toLocaleString() : "-")],
    ["Max reply", (s) => s.maxReply.toLocaleString()],
    ["Thinking effort", (s) => s.effort],
    ["Write reserve", (s) => (s.writeReserve ? `${s.writeReserve}%` : "auto")],
    ["Temperature", (s) => String(s.temperature)],
    ["Top-p", (s) => String(s.topP)],
    ["Top-k", (s) => String(s.topK)],
    // Step 5: only when SAMPLING AUTO used the model file's values; the three above are then the file's.
    ["Min-p", (s) => (s.minP === undefined ? "-" : String(s.minP))],
    ["Sampling", (s) => (s.samplingAuto ? "from the model file (AUTO)" : "dials")],
    ["GPU layers", (s) => (s.gpuLayers === null ? "-" : String(s.gpuLayers))],
    ["Threads", (s) => (s.threads === null ? "-" : String(s.threads))],
    ["Flash attention", (s) => (s.flashAttn === null ? "-" : s.flashAttn ? "on" : "off")],
    ["Decoding", (s) => s.decoding ?? "-"],
    ["KV quantisation", (s) => snapshotKvWords(s)],
    ["Load", (s) => s.load ?? "-"],
  ];
  const out: string[] = [];
  out.push("| Setting | " + rows.map((_, i) => (i === 0 ? "At the start" : `Change ${i}`)).join(" | ") + " |");
  out.push("|---|" + rows.map(() => "---").join("|") + "|");
  for (const [label, get] of fields) {
    const vals = rows.map(get);
    // A row that never changed is still worth printing once, but printing the
    // same value in five columns is noise: repeats are shown as a dash.
    const cells = vals.map((v, i) => (i > 0 && v === vals[i - 1] ? "·" : v));
    out.push(`| ${label} | ${cells.join(" | ")} |`);
  }
  if (rows.length > 1) {
    out.push("");
    out.push("Changes were made at: " + rows.slice(1).map((s) => new Date(s.ts).toISOString()).join(", "));
    out.push("");
    out.push("_A `·` means unchanged from the column to its left._");
  }
  return out.join("\n") + "\n";
}

export function buildChatExport(
  project: string, title: string,
  usage: { in: number; out: number; think: number },
  settings: SettingsSnapshot[], messages: ChatMsg[], updated: number,
): string {
  const n = (x: number) => x.toLocaleString();
  const L: string[] = [];
  L.push(`# ${title || "Untitled chat"}`, "");
  L.push(`**Project:** ${project}  `);
  L.push(`**Exported:** ${new Date().toISOString()}  `);
  L.push(`**Last active:** ${new Date(updated).toISOString()}  `);
  L.push(`**Messages:** ${messages.length}`, "");
  L.push("## Tokens", "");
  L.push("| | Tokens |", "|---|---|");
  L.push(`| Sent (prompt) | ${n(usage.in)} |`);
  L.push(`| Generated | ${n(usage.out)} |`);
  L.push(`| ...of which reasoning | ${n(usage.think)} |`);
  L.push(`| **Total** | **${n(usage.in + usage.out)}** |`, "");
  L.push("_Reasoning is a breakdown of what was generated, not an extra amount on top._", "");
  L.push("## Settings", "");
  L.push(fmtSettings(settings));
  L.push("## Conversation", "");
  for (const m of messages) {
    const who = m.role === "user" ? "You" : m.role === "assistant" ? "Model" : "PROMPIT";
    L.push(`### ${who}`, "");
    L.push(m.content, "");
  }
  return redactSecrets(L.join("\n"));
}

/* --- the skills editor -----------------------------------------------------
 *
 * Skills are plain .md files and stay that way: editable in any editor,
 * diffable, copyable between machines, and they outlive PROMPIT. What these
 * endpoints add is the ability to write one WITHOUT leaving the app, because a
 * feature whose only interface is "create a hidden folder and guess the
 * format" is one nobody but its author will ever use.
 *
 * Every name is validated by SKILL_NAME_RE and the resolved path is checked
 * against SKILLS_DIR — the same two gates readSkillBody uses. A name reaching
 * these endpoints comes from the browser rather than the model, which is a
 * smaller threat but not a reason to check it less.
 */
export const SKILL_BODY_MAX = 64 * 1024;

/**
 * The licence and notice documents, for the CREDITS panel.
 *
 * Reads only CREDIT_DOCS, which is a compile-time list; the request supplies
 * nothing. A document that is missing is reported as missing rather than
 * omitted — a distribution that has lost THIRD_PARTY_NOTICES.md is out of
 * compliance, and a panel that quietly showed two entries instead of three
 * would hide exactly that.
 */
/** The largest licence or notice document CREDITS reads. THIRD_PARTY_NOTICES.md carries every licence text deno.exe
 *  needs (Deno's Rust crates included) and is about 930 KB, so the old 256 KB cap reported it as missing. */
export const CREDITS_DOC_MAX_BYTES = 2_000_000;

export function creditsEndpoint(): Response {
  const docs = CREDIT_DOCS.map((d) => {
    const path = joinPath(SCRIPT_DIR, d.file);
    let body = "", missing = false;
    try {
      body = readTextCapped(path, CREDITS_DOC_MAX_BYTES);
    } catch {
      missing = true;
    }
    return { id: d.id, title: d.title, group: d.group, body, missing };
  });
  return json({ docs });
}

export function skillsListEndpoint(): Response {
  const skills = listSkills().map((s) => {
    const p = skillPath(s.name);
    let body = "";
    try { if (p) body = readTextCapped(p, SKILL_BODY_MAX); } catch { /* unreadable: shown empty */ }
    return { ...s, body };
  });
  return json({ dir: SKILLS_DIR, skills });
}

export async function skillSaveEndpoint(req: Request): Promise<Response> {
  const b = await req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(b.name ?? "").trim();
  const body = String(b.body ?? "");
  if (!SKILL_NAME_RE.test(name)) {
    return json({
      error: "A skill name must start with a letter or number and contain only letters, numbers, dots, dashes " +
        "or underscores. It becomes a filename.",
    }, 400);
  }
  if (body.length > SKILL_BODY_MAX) {
    return json({ error: `That is longer than a skill may be (${Math.round(SKILL_BODY_MAX / 1024)} kB).` }, 400);
  }
  const path = skillPath(name);
  if (!path) return json({ error: `"${name}" cannot be a filename here: Windows reserves CON, PRN, AUX, NUL, COM1-9 and LPT1-9.` }, 400);
  try {
    ensureSkillsDir();
    writeFileAtomic(path, body);
  } catch (exc) {
    return json({ error: redactSecrets(String(exc)) }, 500);
  }
  broadcastLlama();          // SETTINGS and the index both read from the folder
  return json({ ok: true, dir: SKILLS_DIR });
}

export async function skillDeleteEndpoint(req: Request): Promise<Response> {
  const b = await req.json().catch(() => ({} as Record<string, unknown>));
  const path = skillPath(String(b.name ?? "").trim());
  if (!path) return json({ error: "that name cannot be used" }, 400);
  try { if (isFile(path)) Deno.removeSync(path); } catch (exc) {
    return json({ error: redactSecrets(String(exc)) }, 500);
  }
  broadcastLlama();
  return json({ ok: true });
}

/** Rename a skill (v12.18), the ✎ on its card. The rules and the refusals are
 *  renameSkillIn's; this only points it at the operator's skills folder. */
export async function skillRenameEndpoint(req: Request): Promise<Response> {
  const b = await req.json().catch(() => ({} as Record<string, unknown>));
  let r: { ok: true } | { error: string };
  try {
    r = renameSkillIn(SKILLS_DIR, String(b.from ?? "").trim(), String(b.to ?? "").trim());
  } catch (exc) {
    return json({ error: redactSecrets(String(exc)) }, 500);
  }
  if ("error" in r) return json({ error: r.error }, 400);
  broadcastLlama();          // SETTINGS and the index both read from the folder
  return json({ ok: true });
}

/** Open the skills folder in the operator's file manager. Takes NOTHING from
 *  the request: the path is PROMPIT's own, so there is no argument to smuggle. */
export function skillsRevealEndpoint(): Response {
  try {
    ensureSkillsDir();
    const cmd = IS_WIN ? windowsTool(WINDOWS_PROGRAMS.explorer) : Deno.build.os === "darwin" ? "open" : "xdg-open";
    new Deno.Command(cmd, { args: [SKILLS_DIR], stdout: "null", stderr: "null", stdin: "null" }).spawn();
  } catch { /* no file manager: the path is shown in the panel anyway */ }
  return json({ ok: true, dir: SKILLS_DIR });
}

export async function chatExportEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  if (!projectRoot(project)) return json({ error: "no such project" }, 400);
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (id) {
    // An archived chat. readSessionRaw pins the id shape, so a filename cannot
    // arrive off the wire.
    const s = readSessionRaw(project, id);
    if (!s) return json({ error: "that chat is no longer there" }, 404);
    return json({
      name: exportFileName(s.title),
      markdown: buildChatExport(project, s.title, s.usage, s.settings ?? [], s.messages, s.updated),
    });
  }
  // The live chat.
  const messages = loadChat(project);
  if (!messages.length) return json({ error: "this chat is empty, there is nothing to export" }, 400);
  // v12.75 (review g1 S14): the title the operator gave the chat, as the panel shows it; the derived one only when none was
  // given. An archived chat's export has always used its own title.
  const title = liveChatTitle(project) || sessionTitleFrom(messages);
  return json({
    name: exportFileName(title),
    markdown: buildChatExport(project, title, usageFor(project),
      loadSettingsLog(project), messages, Date.now()),
  });
}

/** A filename the operating system will accept, from a title the model wrote. */
export function exportFileName(title: string): string {
  const stem = (title || "chat").replace(/[^A-Za-z0-9 ._-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60)
    || "chat";
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  return `${stem} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.md`;
}

export async function sessionOpenEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  const id = body.id;
  if (!project) return json({ error: "project is required" }, 400);
  if (!validSessionId(id)) return json({ error: "unknown chat" }, 400);
  const busy = runningRefusal(project);
  if (busy) return busy;
  const r = await openSession(project, id);
  // v12.75 (review): a chat that is not there is a 404; one that could not be saved or opened is the server's failure.
  if (!r.ok) return json({ error: r.error }, r.gone ? 404 : 500);
  return json({
    ok: true,
    archived: r.archived,
    title: r.opened.title,
    // Next version: as /api/chat sends a chat, without the kept budget figures (chatForPage).
    messages: chatWithThinking(project, chatForPage(r.opened.messages)),
    usage: r.opened.usage,
    sessions: listSessions(project),
  });
}

export async function sessionRenameEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  const id = body.id;
  if (!project) return json({ error: "project is required" }, 400);
  if (!validSessionId(id)) return json({ error: "unknown chat" }, 400);
  if (!renameSession(project, id, String(body.title ?? ""))) return json({ error: "unknown chat" }, 404);
  return json({ ok: true, sessions: listSessions(project) });
}

export async function sessionDeleteEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  const id = body.id;
  if (!project) return json({ error: "project is required" }, 400);
  if (!validSessionId(id)) return json({ error: "unknown chat" }, 400);
  const busy = runningRefusal(project);
  if (busy) return busy;
  if (!deleteSession(project, id)) return json({ error: "unknown chat" }, 404);
  return json({ ok: true, sessions: listSessions(project) });
}

/** What attaching this chat would COST, asked before it is attached. The panel
 *  shows the figure on the chip; nothing is sent until the next message is. */
export function sessionCostEndpoint(url: URL): Response {
  const project = url.searchParams.get("project") ?? "";
  const id = url.searchParams.get("id") ?? "";
  if (!project || !validSessionId(id)) return json({ error: "unknown chat" }, 400);
  const s = readSessionRaw(project, id);
  if (!s) return json({ error: "unknown chat" }, 404);
  const chars = sessionAsContext(s).length;
  return json({
    id: s.id,
    title: s.title,
    msgs: s.msgs,
    chars,
    // The same divisor the rest of the app uses for a character estimate, and
    // it is labelled an estimate on the chip because that is what it is.
    tokens: Math.round(chars / 3),
    // Attaching more than the attachment budget is refused at send time, so the
    // panel can say so before the operator commits to it.
    fits: chars <= MAX_ATTACH_BYTES,
    budget: MAX_ATTACH_BYTES,
  });
}

export async function samplingEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  // One clamp for both paths. max_tokens governs LOCAL replies; the cloud path
  // uses MAX_TOKENS, which stays conservative on purpose.
  Object.assign(SAMPLING, sanitizeSampling(body, SAMPLING));
  // Remembered across restarts. The write is cheap and this endpoint is only
  // hit when a control actually moves.
  mutateState((st) => { st.sampling = { ...SAMPLING }; });
  return json({ ok: true, sampling: SAMPLING });
}

/**
 * Everything the UI needs to come back looking exactly as it was left.
 *
 * Split three ways on purpose:
 *   ui            — layout and provider, one set for the whole app
 *   project_prefs — mode, iterations and loop budget, PER project
 *   ui_opts       — the engine sliders as last dialled in, started or not
 *
 * `sampling` rides along so the UI needs one request, not two, before it can
 * paint the controls.
 */
export function prefsGetEndpoint(): Response {
  const st = state();
  return json({
    ui: st.ui ?? {},
    project_prefs: st.project_prefs ?? {},
    ui_opts: st.ui_opts ?? st.llama_opts ?? null,
    sampling: SAMPLING,
  });
}

export async function prefsPostEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  // Next version: a Prop folder's PROVIDER is the server's to check (propProviderSave), not only the page's to grey out.
  const said: { refused: string | null; changed: [string, string] | null } = { refused: null, changed: null };
  mutateState((st) => {
    if (body.ui && typeof body.ui === "object") {
      // v12.75 (review P8): PROMPORT sends its whole layout, and the page's copy still holds the places of folders forgotten
      // since it loaded (and, before this, every folder ever placed). A folder's place ("f:<name>") is kept only while the
      // folder is registered, and the pruning comes BEFORE the cap of 200, which kept the oldest and dropped the new.
      const ui = { ...(body.ui as Record<string, unknown>) };
      if (ui.promport_layout && typeof ui.promport_layout === "object" && !Array.isArray(ui.promport_layout)) {
        ui.promport_layout = Object.fromEntries(Object.entries(ui.promport_layout as Record<string, unknown>)
          .filter(([k]) => !k.startsWith("f:") || Object.hasOwn(st.projects, k.slice(2))));
      }
      // Merge, so a UI that only knows about one field cannot wipe the rest.
      st.ui = { ...(st.ui ?? {}), ...sanitizeUiPrefs(ui) };
    }
    if (typeof body.project === "string" && body.prefs && typeof body.prefs === "object") {
      // Only for a project that exists. Otherwise a typo — or a loop of stale
      // requests from a closed tab — would grow this map without bound.
      if (Object.hasOwn(st.projects, body.project)) {   // v12.75 (review g3 R16): own names only
        const all = st.project_prefs ?? {};
        const next = sanitizeProjectPrefs(body.prefs);
        const was = all[body.project]?.provider;
        const saved = propProviderSave(body.project, was, next.provider);
        said.refused = saved.refused; said.changed = saved.changed;
        if (saved.provider === undefined) delete next.provider; else next.provider = saved.provider;
        all[body.project] = { ...(all[body.project] ?? {}), ...next };
        st.project_prefs = all;
      }
    }
    if (body.opts && typeof body.opts === "object") {
      st.ui_opts = sanitizeOpts(body.opts as Record<string, unknown>);
    }
  });
  if (said.changed) {
    const [from, to] = said.changed;
    loopAudit(String(body.project), "butler-engine-changed", `PROVIDER ${from} -> ${to}; the queue, schedules and settings are kept, and nothing was started or stopped`);
  }
  if (said.refused) return json({ ok: true, refused: said.refused });
  return json({ ok: true });
}

export async function llamaStartEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const opts = sanitizeOpts(body);
  if (!opts.model) return json({ error: "no model selected" }, 400);
  // Steam Deck part 2: `freeze_ok` is the operator's yes to a load the start asked about (needs_yes).
  const res = await startLlama(opts, { freezeOk: body.freeze_ok === true, by: "operator" });
  if (!res.ok) return res.needsYes ? json({ error: res.error, needs_yes: true, ask: res.needsYes }, 409) : json({ error: res.error }, 400);
  // The configuration is remembered by probeLlamaCaps once the server has
  // actually answered — not here, where it would also remember a model that
  // crashes on load and re-launch it on every future start.
  return json({ ok: true, status: llamaStatus() });
}

/**
 * STOP on the engine panel.
 *
 * It used to kill llama-server and nothing else, which was the worst of both:
 * a live loop or Prop run lost its engine mid-request, waitForEngine could
 * not tell that from a crash, and it started the engine again underneath the
 * operator. Stopping the engine now means stopping what is using it.
 *
 * A run in flight is not thrown away silently: the first press reports what it
 * would interrupt and changes nothing. `force` is the answer to that question,
 * so this cannot end an overnight run by a misclick.
 */
export async function llamaStopEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const live = runningProjects();
  if (live.length && body.force !== true) {
    return json({
      error: `${live.length} run${live.length === 1 ? " is" : "s are"} using the engine (${live.join(", ")}). `
        + `Stopping it stops ${live.length === 1 ? "that run" : "them"} too.`,
      running: live,
      needs_force: true,
    }, 409);
  }
  if (live.length) {
    propStopRunning("the operator stopped the engine");
    abortAllRuns();
  }
  await stopLlama("operator");
  return json({ ok: true, status: llamaStatus(), stopped: live });
}

export async function llamaRestartEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const opts = sanitizeOpts(body);
  if (!opts.model) return json({ error: "no model selected" }, 400);
  // v12.94: the question comes before the stop, so CANCEL leaves the engine running. Next version: a load the start would
  // refuse is refused here too, yes or no, before anything is stopped (a 400: there is nothing to answer).
  const gate = await restartFreezeAsk(opts).catch(() => null);
  if (gate?.refuse) return json({ error: `${gate.text} Not restarted: the engine keeps running as it was.` }, 400);
  if (body.freeze_ok !== true) {
    const ask = gate?.text;
    if (ask) return json({ error: `${ask} Not restarted: the engine keeps running as it was.`, needs_yes: true, ask }, 409);
  }
  await stopLlama("restart");
  const res = await startLlama(opts, { freezeOk: body.freeze_ok === true, by: "operator" });
  // The start can still ask when the card reads differently once the engine is gone; only then has it stopped.
  if (!res.ok) return res.needsYes ? json({ error: res.error, needs_yes: true, ask: `${res.needsYes} The engine was stopped for the restart.` }, 409) : json({ error: res.error }, 400);
  return json({ ok: true, status: llamaStatus() });
}

/* ---- IMAGE, the engine settings' second type (v12.73) ----
 * The image model's settings, set once beside the text model's: the three files, the size and the rest, sd-cli's path,
 * and the tick "Pump and Prop may make pictures". Setting the image model up IS the yes for Pump and Prop to be offered
 * the image tool (the operator, 26 October 2026); the tick turns it off. The IMAGE window (v12.72) is gone: a picture
 * is made only by a run that asks for one, or by a Prop on Pictures. Behind the launch token like every /api route. */

/** What IMAGE in the engine settings shows: the setup, why it makes no pictures yet, the files each picker offers (each
 *  by its own header), sd-cli, the tick and the image being made. v12.74: `fit`, with TEXT MODEL on "stays loaded" and
 *  PROMPIT's text engine running, whether a picture at the default size fits beside it now, by the same judgement a
 *  picture is made under (keepRefusal): the estimate, the card's free memory read now, and a failure on memory beside
 *  it this launch. */
export async function imageStatusEndpoint(): Promise<Response> {
  const sd = sdBinary();
  const files = listImageModels();
  // Step 1 of the IMG families plan (3 November 2026): MODEL, TEXT ENCODER and VAE list every model file, the ones
  // whose header looks like that kind first; VISION lists only vision projectors, as before.
  const pick = (k: string) => [...files.filter((f) => f.kind === k), ...(k === "vision" ? [] : files.filter((f) => f.kind !== k))].map((f) => ({ name: f.name, size: f.size }));
  const problem = imageSetupProblem();
  let fit: { model: string; size: string; need_mib: number | null; free_mib: number | null; remembered: boolean; fits: boolean } | null = null;
  const d = imageDraft();
  if (d.keepChat && !problem && llama.child && llama.opts) {
    const [w, h] = d.size.split("x").map(Number);
    const bytes = imageFileBytes(d);
    const need = bytes ? imageNeedMib(d, w, h, bytes) : null;
    const free = await queryFreeVramMib();
    const remembered = noFitRemembered(fitKey(llama.opts, d, w, h));
    fit = { model: llama.opts.model, size: d.size, need_mib: need, free_mib: free, remembered, fits: keepRefusal({ remembered, free, need, model: llama.opts.model }) === null };
  }
  // Steam Deck part 3: on shared memory, whether a picture at the default size comes close to filling it, judged as a
  // run's picture is (sharedImageJudgement), and whether the operator has allowed that size anyway.
  let shared: { size: string; need_mib: number; free_mib: number; risk: string | null; allowed: boolean; text: string | null } | null = null;
  {
    const sz = parseImageSize(d.size, d.size);
    const j = "error" in sz ? null : await sharedImageJudgement(sz, d.vaeTiling === true, d.keepChat === true).catch(() => null);
    if (j) shared = { size: d.size, need_mib: j.needMib, free_mib: j.freeMib, risk: j.risk, allowed: j.allowed, text: j.text };
  }
  return json({
    fit,
    shared,
    ok: true,
    job: imageStatus(),
    sd, sd_set: state().sd_binary ?? null, sd_note: sd ? null : sdSearchNote(),
    setup: imageDraft(),
    on: state().images_off !== true,
    problem,
    models_may: !!imageProfileForModels(),
    pictures: PICTURES,
    // v12.85: and the vision projectors (mmproj files), which reference pictures need.
    models: { gen: pick("gen"), encoder: pick("encoder"), vae: pick("vae"), vision: pick("vision") },
    sizes: IMAGE_SIZES,
    ranges: { steps: IMAGE_STEPS, cfg: IMAGE_CFG, flow_shift: IMAGE_FLOW_SHIFT, per_task: IMAGE_PER_TASK, minutes: IMAGE_MINUTES },
    // v12.85 (references and placing): what a request may name, for the words under IMG.
    refs_max: IMAGE_REFS_MAX, places_max: IMAGE_PLACES_MAX, placed_max_bytes: PLACED_MAX_FILE_BYTES,
    // v12.85 (review): why VISION cannot be used now (its file gone), or null; references are off while it is not.
    vision_problem: imageVisionProblem(d),
  });
}

/** IMAGE's settings: sd-cli's path ("" looks for it), the setup (any field, a file not chosen yet ""), and the tick. All
 *  judged before any is kept. A file CHANGED here must be in the models folder (and VISION a vision projector, by its
 *  header: since Step 1 of the IMG families plan the other three are any model file, and sd-cli refuses a wrong one); one
 *  kept from before is not judged again, so a setup saved earlier never stops saving. Letting models make pictures
 *  widens what a run can do, so every change is audited, and the moment Pump and Prop may make pictures (the setup
 *  complete and the tick on, from anything else) is an alert, as in v12.72. */
export async function imageSettingsEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const setSd = "sd_binary" in body, setSetup = "setup" in body, setOn = "on" in body;
  // Steam Deck part 3: the operator's yes to the default size on shared memory, said on its own; nothing else changes.
  if (body.allow_size === true) {
    const d = imageDraft();
    allowSharedImageSize(d.size, d.vaeTiling === true);
    loopAudit("_profiles", "image-settings", `allowed ${d.size}${d.vaeTiling ? " (VAE TILING on)" : ""} on shared memory anyway, until PROMPIT restarts`);
    return imageStatusEndpoint();
  }
  const sdPath = typeof body.sd_binary === "string" ? body.sd_binary.trim() : "";
  if (setSd) { const why = sdBinaryRefusal(sdPath); if (why) return json({ error: why }, 400); }
  const was = imageDraft();
  const next = setSetup ? sanitizeImageDraft(body.setup) : was;
  if (setSetup) {
    // v12.85: and VISION, the vision projector reference pictures need: an mmproj file, by its header.
    const slots: [keyof Pick<typeof next, "gen" | "encoder" | "vae" | "vision">, string, string][] = [["gen", "gen", "the image model"], ["encoder", "encoder", "the text encoder"], ["vae", "vae", "the VAE"], ["vision", "vision", "a vision projector (mmproj)"]];
    for (const [key, kind, what] of slots) {
      const f = next[key];
      if (!f || f === was[key]) continue;
      const p = imageModelPath(f);
      if ("error" in p) return json({ error: p.error }, 400);
      if (kind === "vision" && imageFileKind(p.abs) !== kind) return json({ error: `${f} is not ${what}: its header says it is another kind of file` }, 400);
    }
  }
  const before = !!imageProfileForModels();
  mutateState((s) => {
    if (setSd) { if (sdPath) s.sd_binary = sdPath; else delete s.sd_binary; }
    if (setSetup) s.image_setup = next;
    if (setOn) { if (body.on === false) s.images_off = true; else delete s.images_off; }
  });
  const after = !!imageProfileForModels();
  const said: string[] = [];
  if (setSd) said.push(sdPath ? `sd-cli set to ${sdPath}` : "sd-cli path cleared: it is looked for");
  if (setSetup) {
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== was[k]).map((k) => `${k} ${String(next[k]) || "(none)"}`);
    if (changed.length) said.push(`IMAGE setup: ${changed.join(", ")}`);
  }
  if (setOn) said.push(body.on === false ? "Pump and Prop may not make pictures (unticked)" : "Pump and Prop may make pictures once the image model is set up (ticked)");
  if (said.length) loopAudit("_profiles", "image-settings", said.join("; "));
  // The alert's kind is v12.73's own (v12.72's image-settings pointed at SETTINGS, IMAGES, which is gone): a courier that
  // has not had update code says it is newer than itself rather than sending the operator to a control that is not there.
  if (!before && after) appendAlert("image-tool", "_profiles", `Pump and Prop may now make pictures with ${next.gen} (engine settings, IMAGE)`, "info");
  else if (before && !after) loopAudit("_profiles", "image-settings", `Pump and Prop make no pictures now: ${imageSetupProblem() ?? "unticked"}`);
  return imageStatusEndpoint();
}

/* ---- VDO, the engine settings' video type (v12.85) ----
 * The video model's settings, set once beside the image model's: the family, its files, the size and length and the
 * rest, and the tick "Pump and Prop may make videos". Setting the video model up IS the yes for Pump and Prop to be
 * offered the video tool, as for pictures; the tick turns it off. sd-cli is the same program IMAGE runs, found and set
 * there. Behind the launch token like every /api route. */

/** What VDO in the engine settings shows: the setup, why it makes no videos yet, every model file the pickers offer,
 *  sd-cli, the tick, the job holding the card (a picture's or a video's: they share it), and each family's sizes,
 *  length cap, frame rate and sound. */
export function videoStatusEndpoint(): Response {
  const sd = sdBinary();
  return json({
    ok: true,
    job: imageStatus(),
    sd, sd_note: sd ? null : sdSearchNote(),
    setup: videoDraft(),
    on: state().videos_off !== true,
    // Next version: "Pump and Prop may record pages", opt in; it needs no video model.
    record: state().pages_record === true,
    problem: videoSetupProblem(),
    // The video fix map (F13): a Q4_K text encoder, said under VDO; never a reason to make no videos.
    encoder_warning: videoEncoderWarning(),
    models_may: !!videoProfileForModels(),
    videos: VIDEOS,
    models: listVideoModels(),
    // The rates each family can be made at (`fps` the default) and its most frames: LENGTH's cap is max_frames / fps.
    families: Object.fromEntries(Object.entries(VIDEO_FAMILIES).map(([k, f]) => [k, { label: f.label, sizes: f.sizes, size: f.size, max_frames: f.maxFrames, seconds: f.seconds, fps: f.fps, fps_choices: f.fpsChoices, cfg: f.cfg, audio: f.audio }])),
    ranges: { steps: VIDEO_STEPS, cfg: VIDEO_CFG, per_task: VIDEO_PER_TASK, minutes: VIDEO_MINUTES },
    max_file_bytes: VIDEO_MAX_FILE_BYTES,
  });
}

/** VDO's settings: the setup (any field, a file not chosen yet "") and the tick, judged before either is kept. A file
 *  CHANGED here must be in the models folder and never inside a project (imageModelPath); one kept from before is not
 *  judged again, so a setup saved earlier never stops saving. Letting models make videos widens what a run can do, so
 *  every change is audited, and the moment Pump and Prop may make videos is an alert, as for pictures. */
export async function videoSettingsEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const setSetup = "setup" in body, setOn = "on" in body, setRecord = "record" in body;
  const was = videoDraft();
  const next = setSetup ? sanitizeVideoDraft(body.setup) : was;
  if (setSetup) {
    const before = videoFiles(was);
    for (const [k, f] of Object.entries(videoFiles(next)) as [keyof typeof before, string][]) {
      if (f === before[k]) continue;
      const p = imageModelPath(f);
      if ("error" in p) return json({ error: p.error }, 400);
    }
    // v12.85: Wan 2.1's CLIP vision file, held to the models folder as the rest are.
    if (next.clipVision && next.clipVision !== was.clipVision) {
      const p = imageModelPath(next.clipVision);
      if ("error" in p) return json({ error: p.error }, 400);
    }
  }
  const before = !!videoProfileForModels();
  const recordWas = state().pages_record === true;
  mutateState((s) => {
    if (setSetup) s.video_setup = next;
    if (setOn) { if (body.on === false) s.videos_off = true; else delete s.videos_off; }
    if (setRecord) { if (body.record === true) s.pages_record = true; else delete s.pages_record; }
  });
  const after = !!videoProfileForModels();
  const said: string[] = [];
  if (setSetup) {
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== was[k]).map((k) => `${k} ${String(next[k]) || "(none)"}`);
    if (changed.length) said.push(`VDO setup: ${changed.join(", ")}`);
  }
  if (setOn) said.push(body.on === false ? "Pump and Prop may not make videos (unticked)" : "Pump and Prop may make videos once the video model is set up (ticked)");
  if (setRecord) said.push(body.record === true ? "Pump and Prop may record pages (ticked)" : "Pump and Prop may not record pages (unticked)");
  if (said.length) loopAudit("_profiles", "video-settings", said.join("; "));
  if (!before && after) appendAlert("video-tool", "_profiles", `Pump and Prop may now make videos with ${next.gen} (${VIDEO_FAMILIES[next.family].label}; engine settings, VDO)`, "info");
  else if (before && !after) loopAudit("_profiles", "video-settings", `Pump and Prop make no videos now: ${videoSetupProblem() ?? "unticked"}`);
  // Next version: turning "Pump and Prop may record pages" on is an alert, as the videos tick is.
  if (setRecord && body.record === true && !recordWas) appendAlert("record-tool", "_profiles", "Pump and Prop may now record pages as videos and pictures (engine settings, VDO)", "info");
  return videoStatusEndpoint();
}

/* ---- AUD, the engine settings' audio type ----
 * The audio model's settings, set once beside the text and image models': the model and its audio encoder, the
 * instruction and language, the CPU switch and the rest, and the tick "Pump and Prop may transcribe". Setting it up is
 * the yes for Pump and Prop to be offered the transcribe tool, as for pictures; the tick turns it off. A file is
 * transcribed from the page (TRANSCRIBE on an audio file), and the composer's microphone is transcribed into the
 * composer. Behind the launch token like every /api route. */

/** A JSON body as an object: anything else (null, a number, an array, not JSON) is an empty one, so `"on" in body` and
 *  `body.rel` never throw on what a caller sent. */
async function audioBody(req: Request): Promise<Record<string, unknown>> {
  const b: unknown = await req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {};
}

/** What AUD in the engine settings shows: the setup, why it transcribes nothing yet, the files each picker offers (each
 *  by its own header, with its width), the tick and the transcript being made. */
export function audioStatusEndpoint(): Response {
  const files = listAudioFiles();
  const pick = (k: string) => files.filter((f) => f.kind === k).map((f) => ({ name: f.name, size: f.size, dim: f.dim }));
  return json({
    ok: true,
    job: audioStatus(),
    loaded: audioLoaded(),
    setup: audioDraft(),
    on: state().audio_off !== true,
    problem: audioSetupProblem(),
    // Whether the encoder can read replies aloud, by its own header: the page draws read-aloud only then.
    speaks: audioCanSpeak(),
    // Why it cannot, in the server's own words (null when it can): the page's greyed rows show it.
    speak_why: audioSpeakWhy(),
    models_may: !!audioForModels(),
    // "Pump and Prop may make speech": opt-out like transcribe, images and videos (on once a speaking encoder is set up,
    // until unticked as `speech_off: true`).
    speech_on: state().speech_off !== true,
    speech_may: !!audioSpeechForModels(),
    speech_chars: AUDIO_SPEECH_CHARS,
    speech_max_mb: AUDIO_SPEECH_MAX_BYTES / 1048576,
    models: { model: pick("model"), encoder: pick("encoder") },
    port: audioPortInUse(),
    instruction_default: AUDIO_INSTRUCTION_DEFAULT,
    mic_minutes: AUDIO_MIC_MINUTES,
    max_mb: AUDIO_MAX_BYTES / 1048576,
    ranges: { file_minutes: AUDIO_FILE_MINUTES, ctx: AUDIO_CTX, threads: AUDIO_THREADS, idle_minutes: AUDIO_IDLE_MINUTES },
    languages: AUDIO_LANGUAGES.map(([code, name]) => ({ code, name })),
    voices: AUDIO_VOICES,
    mic_key_default: MIC_KEY_DEFAULT,
    speak_chars: AUDIO_SPEAK_CHARS,
  });
}

/** AUD's settings: the setup (any field, a file not chosen yet "") and the tick, judged before either is kept. A file
 *  CHANGED here must be in the models folder and be the kind its picker offers; one kept from before is not judged
 *  again, so a setup saved earlier never stops saving. Letting models transcribe widens what a run can do, so every
 *  change is audited, and the moment Pump and Prop may transcribe is an alert, as for pictures. */
export async function audioSettingsEndpoint(req: Request): Promise<Response> {
  const body = await audioBody(req);
  const setSetup = "setup" in body, setOn = "on" in body, setSpeech = "speech" in body;
  const was = audioDraft();
  const next = setSetup ? sanitizeAudioDraft(body.setup) : was;
  if (setSetup) {
    // A key combination that is refused is said, never quietly swapped for the default by the sanitiser.
    const asked = (body.setup && typeof body.setup === "object") ? (body.setup as Record<string, unknown>).micKey : undefined;
    if (asked !== undefined) {
      const why = micKeyRefusal(asked);
      if (why) return json({ error: why }, 400);
    }
    const slots: ["model" | "encoder", string][] = [["model", "a model llama.cpp can load"], ["encoder", "an audio encoder"]];
    for (const [key, what] of slots) {
      const f = next[key];
      if (!f || f === was[key]) continue;
      const p = audioModelPath(f);
      if ("error" in p) return json({ error: p.error }, 400);
      if (audioFileKind(p.abs) !== key) return json({ error: `${f} is not ${what}: its header says it is another kind of file` }, 400);
    }
  }
  const before = !!audioForModels(), beforeSpeech = !!audioSpeechForModels();
  mutateState((s) => {
    if (setSetup) s.audio_setup = next;
    if (setOn) { if (body.on === false) s.audio_off = true; else delete s.audio_off; }
    // Opt-out like audio_off / images_off / videos_off: stored only when unticked (`speech: false`).
    if (setSpeech) { if (body.speech === false) s.speech_off = true; else delete s.speech_off; }
  });
  const after = !!audioForModels(), afterSpeech = !!audioSpeechForModels();
  if (setSetup) audioSetupSaved(next);
  const said: string[] = [];
  if (setSetup) {
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== was[k]).map((k) => `${k} ${String(next[k]) || "(none)"}`);
    if (changed.length) said.push(`AUD setup: ${changed.join(", ")}`);
  }
  if (setOn) said.push(body.on === false ? "Pump and Prop may not transcribe (unticked)" : "Pump and Prop may transcribe once the audio model is set up (ticked)");
  if (setSpeech) said.push(body.speech === false ? "Pump and Prop may not make speech files (unticked)" : "Pump and Prop may make speech files once the audio model can speak (ticked)");
  if (said.length) loopAudit("_profiles", "audio-settings", said.join("; "));
  if (!before && after) appendAlert("audio-tool", "_profiles", `Pump and Prop may now transcribe audio files with ${next.model} (engine settings, AUD)`, "info");
  else if (before && !after) loopAudit("_profiles", "audio-settings", `Pump and Prop transcribe nothing now: ${audioSetupProblem() ?? "unticked"}`);
  if (!beforeSpeech && afterSpeech) appendAlert("speech-tool", "_profiles", `Pump and Prop may now make speech files with ${next.model} (engine settings, AUD)`, "info");
  else if (beforeSpeech && !afterSpeech) loopAudit("_profiles", "audio-settings", `Pump and Prop make no speech now: ${audioSetupProblem() ?? audioSpeakWhy() ?? "unticked"}`);
  return audioStatusEndpoint();
}

/** TRANSCRIBE on an audio file in a project: the operator's own ask, so a transcript already there is written over only
 *  when they said so (`overwrite`), and the project's PROMPIT.md fences, which are a model's, are not asked. The path
 *  guards and the sandboxed writer are. Recorded in the project's record. */
/** v12.88: what the page's TRANSCRIBE adds to the project's memory. The page transcribes any file the operator picks, fenced
 *  or not (their own act, like the editor), and the transcript stays beside its audio, under the same fence. A passage of the
 *  memory reaches a later run without a fence (RECALLED), so the words of a file under `deny-read:` or `canary:` or on the
 *  sensitive list, by the audio's path or the transcript's, stay out of it. The record says so. */
export function rememberPageTranscript(project: string, root: string, r: { rel: string; out: string; text: string }): void {
  const enforce = parseEnforce(readPrompit(root));
  const fenced = readFenceVerdict(enforce, r.rel, true, root) ?? readFenceVerdict(enforce, r.out, true, root);
  if (fenced) {
    loopAudit(project, "transcribe-not-remembered", `${r.out}: kept out of PROMPIT's memory: ${fenced.why}`);
    return;
  }
  rememberTranscript(project, r.out, r.text);
}

export async function audioTranscribeEndpoint(req: Request): Promise<Response> {
  const body = await audioBody(req);
  const project = typeof body.project === "string" ? body.project : "";
  const root = projectRoot(project);
  if (!root) return json({ error: "no such project" }, 404);
  const rel = typeof body.rel === "string" ? body.rel : "";
  if (!audioFormatOfName(rel)) return json({ error: `${rel.slice(0, 120) || "(no name)"} is not an audio file name: a .wav, .mp3 or .flac file is transcribed` }, 400);
  const o = audioDraft();
  const r = await transcribeFile(root, rel, o, "the page", { refuse: () => null, signal: req.signal, overwrite: body.overwrite === true });
  if (!r.ok) {
    loopAudit(project, "transcribe-refused", `${r.rel}: ${r.error}`);
    return json({ error: r.error, exists: /is already there/.test(r.error) }, 400);
  }
  loopAudit(project, "transcribe", `${r.rel} -> ${r.out}: ${audioClock(r.seconds)} of audio, ${r.chars} characters, ${Math.round(r.ms / 1000)} s (the page)`);
  // Step 6: and it joins the project's memory, for a later run's recall, unless a read fence covers it (v12.88).
  rememberPageTranscript(project, root, r);
  return json({ ok: true, rel: r.rel, out: r.out, chars: r.chars, seconds: r.seconds });
}

/** SPEAK on an open .txt or .md in a project: the operator's own ask, so a speech file already there is written over only
 *  when they said so (`overwrite`), and the project's PROMPIT.md fences, which are a model's, are not asked, as for
 *  TRANSCRIBE. The path guards and the sandboxed writer are. One line in the project's record for the speech file or the
 *  refusal: never the words. */
export async function audioSpeakFileEndpoint(req: Request): Promise<Response> {
  const body = await audioBody(req);
  const project = typeof body.project === "string" ? body.project : "";
  const root = projectRoot(project);
  if (!root) return json({ error: "no such project" }, 404);
  const rel = typeof body.rel === "string" ? body.rel : "";
  if (!speechSourceOfName(rel)) return json({ error: `${rel.slice(0, 120) || "(no name)"} is not a text file name: a .txt or .md file is spoken` }, 400);
  const r = await speakFile(root, rel, audioDraft(), "the page", { refuse: () => null, signal: req.signal, overwrite: body.overwrite === true });
  if (!r.ok) {
    loopAudit(project, "speech-refused", `${r.rel}: ${r.error} (the page)`);
    return json({ error: r.error, exists: /is already there/.test(r.error) }, 400);
  }
  loopAudit(project, "speech", `${r.rel} -> ${r.out}: ${r.chars} characters, ${r.pieces} piece(s), ${Math.round(r.seconds)} s, ${r.bytes} bytes (the page)`);
  return json({ ok: true, rel: r.rel, out: r.out, chars: r.chars, pieces: r.pieces, seconds: r.seconds, bytes: r.bytes });
}

/** The most a recording sent from the composer may be: AUDIO_MIC_MINUTES of the 16 kHz mono WAV the page makes is 9.6 MB. */
export const DICTATE_MAX_BYTES = 16 * 1024 * 1024;

/** The body's bytes, at most `max`; null past it (the read is cancelled there, not finished). */
async function readBodyCapped(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { await reader.cancel().catch(() => {}); return null; }
      parts.push(value);
    }
  } catch { return null; }
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/** The composer's microphone: one recording, as the page made it (a WAV), transcribed and handed back as text for the
 *  operator to read and edit. Nothing is sent to a model and nothing is kept: not the recording, not the words. The
 *  record says that a recording was transcribed and how long it was, never what it said. */
export async function audioDictateEndpoint(req: Request): Promise<Response> {
  if (!/^audio\/(wav|x-wav|wave)\b/i.test(req.headers.get("content-type") ?? "")) return json({ error: "a recording is sent as audio/wav" }, 415);
  const bytes = await readBodyCapped(req, DICTATE_MAX_BYTES);
  if (!bytes) return json({ error: `a recording may be at most ${DICTATE_MAX_BYTES / 1048576} MB` }, 413);
  const t = await transcribe(audioDraft(), bytes, "a recording from the composer", "the composer", { signal: req.signal, minutes: AUDIO_MIC_MINUTES });
  if (!t.ok) return json({ error: t.error }, 400);
  loopAudit("_profiles", "dictation", `a recording of ${audioClock(t.seconds)} was transcribed into the composer (${t.text.length} characters, not kept)`);
  return json({ ok: true, text: t.text, seconds: t.seconds });
}

/** A reply read aloud: one piece of text (AUDIO_SPEAK_CHARS at most; the page sends a reply in pieces) spoken by the
 *  audio model and handed back as a WAV for the page to play. Nothing is kept, and nothing is recorded: the words are a
 *  reply already in the chat, and they go to the local audio model only. */
export async function audioSpeakEndpoint(req: Request): Promise<Response> {
  const body = await audioBody(req);
  const r = await speak(audioDraft(), body.text, { signal: req.signal });
  if (!r.ok) return json({ error: r.error }, 400);
  return new Response(r.wav, {
    status: 200,
    headers: { "content-type": "audio/wav", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" },
  });
}

/* ---- DCN, the engine settings' third type (v12.76) ----
 *
 * The decision model's settings: the file (its picker lists only decision models, by their headers), where it runs (GPU
 * layers, 0 = the CPU), the idle unload, and the tick "route questions, picture-only and video-only prompts" with its threshold. Its engine is
 * started and stopped here or by the first question that needs it. Behind the launch token like every /api route. */

/** What DCN in the engine settings shows: the setup, why it cannot answer yet, the files the picker offers, the engine's
 *  stage, whether the image model and (v12.85) the video model are set up (which media routing offers), and each field's range. */
export function decisionStatusEndpoint(): Response {
  // The media set up now make the routing question, which each model's "can't route" note is judged against.
  const image = !!imageProfileForModels(), video = !!videoProfileForModels();
  return json({
    ok: true,
    setup: decisionSetup(),
    problem: decisionSetupProblem(),
    models: listDecisionModels(routeOptionCount({ picture: image, video })),
    engine: decisionStatus(),
    image_ready: image,
    video_ready: video,
    ranges: { ngl: DECISION_NGL, idle_min: DECISION_IDLE, threshold: DECISION_THRESHOLD },
  });
}

/** DCN's settings: any field of the setup, merged over what is kept and judged before any of it is. A file CHANGED here
 *  must be a decision model in the models folder; one kept from before is not judged again. Routing changes what Pump
 *  and Prop do with a prompt, so every change is audited. */
export async function decisionSettingsEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  if (!body || typeof body !== "object" || !body.setup || typeof body.setup !== "object" || Array.isArray(body.setup)) return json({ error: "nothing to change" }, 400);
  const was = decisionSetup();
  const next = sanitizeDecisionSetup({ ...was, ...(body.setup as Record<string, unknown>) });
  if ("model" in (body.setup as Record<string, unknown>) && !next.model && String((body.setup as Record<string, unknown>).model ?? "").trim()) {
    return json({ error: "that is not a model file name" }, 400);
  }
  if (next.model && next.model !== was.model) {
    const p = decisionModelPath(next.model);
    if ("error" in p) return json({ error: p.error }, 400);
  }
  await saveDecisionSetup(next);
  const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== was[k]).map((k) => `${k} ${String(next[k]) || "(none)"}`);
  if (changed.length) loopAudit("_profiles", "decision-settings", `DCN setup: ${changed.join(", ")}`);
  // 3 November 2026: Pump and Prop each have their own tick, each audited when it turns.
  const turned = (on: boolean, who: string) => on
    ? `${who} now asks the decision model first, and sends a prompt it is at least ${Math.round(next.threshold * 100)}% sure only asks for a picture (or, v12.85, only for a video) straight to the image (or video) model, and runs one it is as sure only asks a question without the review passes`
    : `${who} no longer asks the decision model: every ${who === "Prop" ? "task" : "prompt"} goes to the text model`;
  if (was.route !== next.route) loopAudit("_profiles", "decision-settings", turned(next.route, "Pump"));
  if (was.routeProp !== next.routeProp) loopAudit("_profiles", "decision-settings", turned(next.routeProp, "Prop"));
  // v12.93 (review): Prop's tick is on by default, so choosing the first decision model, or clearing it, is what turns Prop's routing.
  else if (next.routeProp && !was.model !== !next.model) loopAudit("_profiles", "decision-settings", turned(!!next.model, "Prop"));
  return decisionStatusEndpoint();
}

/** START under DCN: the decision engine loaded now rather than at the first question, even within a failed load's wait. */
export async function decisionStartEndpoint(): Promise<Response> {
  const why = await startDecision(true);
  if (why) return json({ error: why }, 400);
  return decisionStatusEndpoint();
}

/** STOP under DCN. The next question loads it again. */
export async function decisionStopEndpoint(): Promise<Response> {
  await stopDecision("operator");
  return decisionStatusEndpoint();
}

/* ---- EMB, the engine settings' embedding type ----
 * The embedding model's settings: the model and, for pictures, its vision encoder; where it runs and the rest; the
 * extra folders, indexed read-only; and the tick "Pump and Prop may search by meaning". Setting it up is the yes for
 * Pump and Prop to be offered `meaning` and a run's recall, as for pictures and transcripts; the tick turns it off.
 * Behind the launch token like every /api route. */

/** Where each index stands: every registered project's (and its memory's) that exists, and every extra folder's. */
function embedIndexes(folders: string[], home: string | null): Record<string, unknown> {
  const projects: Record<string, unknown> = {};
  for (const p of Object.keys(state().projects ?? {})) {
    const files = indexFacts("project", p), memory = indexFacts("memory", p);
    if (files || memory) projects[p] = { files, memory };
  }
  return {
    projects,
    folders: folders.map((f) => ({ path: f, problem: embedFolderRefusal(f, home), index: indexFacts("folder", f) })),
  };
}

/** What EMB in the engine settings shows: the setup, why it embeds nothing yet, the files each picker offers (each by
 *  its own header, with its width), the tick, the engine and the indexes. EMB families: also the chosen model's family
 *  (null when PROMPIT knows no prompts for it), the context its passages are held to when the model's own limit is
 *  below the setup's, and the files left out of the picker because their header names no pooling. */
export async function embedStatusEndpoint(): Promise<Response> {
  const files = listEmbedFiles();
  const pick = (k: string) => files.filter((f) => f.kind === k).map((f) => ({ name: f.name, size: f.size, dim: f.dim }));
  const setup = embedDraft();
  const facts = setup.model ? modelFacts(setup) : null;
  const home = await userProfileDir().catch(() => null);
  return json({
    ok: true,
    status: embedStatus(),
    setup,
    on: state().embed_off !== true,
    problem: embedSetupProblem(setup),
    family: facts?.family ?? null,
    held_ctx: facts?.shape.limited ? facts.shape.ctx : null,
    no_pooling: embedFilesWithoutPooling(),
    models_may: !!embedForModels(),
    models: { model: pick("model"), encoder: pick("encoder") },
    port: EMBED_PORT,
    folders_max: EMBED_FOLDERS_MAX,
    ranges: { ctx: EMBED_CTX, threads: EMBED_THREADS, idle: EMBED_IDLE_MINUTES },
    indexes: embedIndexes(setup.folders, home),
  });
}

/** EMB's settings: the setup (any field, a file not chosen yet "") and the tick, judged before either is kept. A file
 *  CHANGED here must be in the models folder and be the kind its picker offers; a folder ADDED here must be one an extra
 *  folder may be (embedFolderRefusal), and a folder taken off loses its index. Every change is audited; the moment Pump
 *  and Prop may search by meaning is an alert, and so is each folder added, since both widen what a model is shown. */
export async function embedSettingsEndpoint(req: Request): Promise<Response> {
  const body = await audioBody(req);
  const setSetup = "setup" in body, setOn = "on" in body;
  const was = embedDraft();
  const next = setSetup ? sanitizeEmbedDraft(body.setup) : was;
  const home = await userProfileDir().catch(() => null);
  if (setSetup) {
    const slots: ["model" | "encoder", string][] = [["model", "an embedding model"], ["encoder", "a vision encoder"]];
    for (const [key, what] of slots) {
      const f = next[key];
      if (!f || f === was[key]) continue;
      const p = audioModelPath(f);
      if ("error" in p) return json({ error: p.error }, 400);
      if (embedFileKind(p.abs) !== key) return json({ error: `${f} is not ${what}: its header says it is another kind of file` }, 400);
    }
    if (Array.isArray((body.setup as Record<string, unknown> | null)?.folders) && ((body.setup as Record<string, unknown>).folders as unknown[]).length > EMBED_FOLDERS_MAX) {
      return json({ error: `${EMBED_FOLDERS_MAX} extra folders at most` }, 400);
    }
    for (const f of next.folders) {
      if (was.folders.includes(f)) continue;
      const why = embedFolderRefusal(f, home);
      if (why) return json({ error: why }, 400);
    }
  }
  const before = !!embedForModels();
  mutateState((s) => {
    if (setSetup) s.embed_setup = next;
    if (setOn) { if (body.on === false) s.embed_off = true; else delete s.embed_off; }
  });
  const after = !!embedForModels();
  const said: string[] = [];
  if (setSetup) {
    const changed = (["model", "encoder", "cpu", "threads", "ctx", "idleMinutes"] as const).filter((k) => next[k] !== was[k]).map((k) => `${k} ${String(next[k]) || "(none)"}`);
    const added = next.folders.filter((f) => !was.folders.includes(f));
    const removed = was.folders.filter((f) => !next.folders.includes(f));
    if (added.length) changed.push(`folders added: ${added.join(", ")}`);
    if (removed.length) changed.push(`folders removed: ${removed.join(", ")}`);
    if (changed.length) said.push(`EMB setup: ${changed.join(", ")}`);
    for (const f of removed) dropIndex("folder", f);
    for (const f of added) appendAlert("embed-folder", "_profiles", `${f} was added under EMB, EXTRA FOLDERS: indexed read-only, and searched by meaning in Pump and Prop`, "info");
    // A model, an encoder or where it runs changed: the running engine goes now, and the next request starts the new one.
    if (["model", "encoder", "cpu", "threads", "ctx"].some((k) => next[k as keyof typeof next] !== was[k as keyof typeof was])) await stopEmbedEngine("the EMB setup changed");
    resumeEmbedBackground();
  }
  if (setOn) said.push(body.on === false ? "Pump and Prop may not search by meaning (unticked)" : "Pump and Prop may search by meaning once the embedding model is set up (ticked)");
  if (said.length) loopAudit("_profiles", "embed-settings", said.join("; "));
  if (!before && after) appendAlert("embed-tool", "_profiles", `Pump and Prop may now search by meaning with ${next.model} (engine settings, EMB)`, "info");
  else if (before && !after) loopAudit("_profiles", "embed-settings", `Pump and Prop search nothing by meaning now: ${embedSetupProblem() ?? "unticked"}`);
  return embedStatusEndpoint();
}

function indexLine(what: string, r: IndexResult): string {
  return r.ok
    ? `${what}: ${r.files} file(s), ${r.chunks} passage(s), ${r.embedded} embedded now${r.skipped ? `, ${r.skipped} skipped` : ""}${r.capped ? ", capped" : ""}`
    : `${what}: ${r.error}`;
}

/** INDEX NOW: the open project (and its memory), when one is named, and every extra folder, brought up to date. The
 *  operator's ask, so it also lifts STOP ALL's pause on the background re-index. Not ended by the page closing; STOP
 *  ALL ends it. */
export async function embedIndexEndpoint(req: Request): Promise<Response> {
  const body = await audioBody(req);
  const o = embedDraft();
  const problem = embedSetupProblem(o);
  if (problem) return json({ error: `the embedding model is not set up: ${problem}` }, 400);
  const project = typeof body.project === "string" && body.project ? body.project : null;
  if (project && !projectRoot(project)) return json({ error: "no such project" }, 404);
  resumeEmbedBackground();
  const home = await userProfileDir().catch(() => null);
  const deps = { signal: new AbortController().signal };
  const lines: string[] = [];
  if (project) {
    lines.push(indexLine(`project ${project}`, await indexProject(project, o, deps)));
    lines.push(indexLine(`the memory of ${project}`, await indexMemory(project, o, deps)));
  }
  for (const f of o.folders) lines.push(indexLine(`folder ${f}`, await indexFolder(f, o, deps, home)));
  if (!lines.length) return json({ error: "nothing to index: open a project, or add an extra folder under EMB" }, 400);
  loopAudit(project ?? "_profiles", "embed-index", `INDEX NOW: ${lines.join("; ")}`);
  return json({ ok: true, lines });
}

/** The page's search by meaning: the operator's own, so the project's PROMPIT.md read fences (a model's) are not
 *  asked; the credentials list is, as everywhere. The passages are text for the page to set as text. */
export async function embedSearchEndpoint(req: Request): Promise<Response> {
  const body = await audioBody(req);
  const o = embedDraft();
  const problem = embedSetupProblem(o);
  if (problem) return json({ error: `the embedding model is not set up: ${problem}` }, 400);
  const project = typeof body.project === "string" && body.project ? body.project : null;
  if (project && !projectRoot(project)) return json({ error: "no such project" }, 404);
  const text = typeof body.text === "string" ? body.text.slice(0, 2_000) : "";
  const k = Number.isInteger(body.k) ? body.k as number : MEANING_K.dflt;
  const home = await userProfileDir().catch(() => null);
  const r = await searchByMeaning(o, project, text, k, { signal: req.signal, deadline: Date.now() + 60_000 }, home);
  if (!r.ok) return json({ error: r.error }, 400);
  loopAudit(project ?? "_profiles", "meaning", `the page: ${redactSecrets(text).slice(0, 120)} (${r.hits.length} result(s))`);
  return json({ ok: true, hits: r.hits, notes: r.notes });
}

/** What the one-time CRITICAL PASSES change did, in words: where a saved 2 became 0. Pure. */
export function criticalPassesResetWords(r: { settings: boolean; profiles: string[] }): string {
  const where = [
    ...(r.settings ? ["ENGINE settings"] : []),
    ...(r.profiles.length ? [`engine ${r.profiles.length === 1 ? "profile" : "profiles"} ${r.profiles.join(", ")}`] : []),
  ].join(" and ");
  return `CRITICAL PASSES now starts at 0 (no review pass): a saved 2 was set to 0 in ${where}. Pick 1 or 2 there to have review passes again`;
}

/** Said once at the first start after CRITICAL PASSES became opt-in, when a saved 2 was set to 0 (criticalPassesResetOf):
 *  written, so the state on disk holds the 0s and the stamp, recorded, and one alert. Nothing when nothing changed. */
export function noteCriticalPassesReset(): void {
  const r = takeCriticalPassesReset();
  if (!r) return;
  // The loader changed the state in memory and stamped it; this write puts both on disk. A write refused (another
  // PROMPIT owns the state) leaves the file as it was, without the stamp, so the change is made again at the next start.
  try { mutateState(() => {}); } catch { /* the next start changes it again */ }
  const words = criticalPassesResetWords(r);
  loopAudit("_profiles", "critical-passes", words);
  appendAlert("critical-passes-reset", "_profiles", words, "info");
}

/** v12.73: said once at a start whose state was v12.72's: its image profile became the IMAGE setup. Recorded, and an
 *  alert when that means Pump and Prop may now make pictures, which v12.72 asked a separate yes for. */
export function noteImageMigration(): void {
  const from = takeImageMigration();
  if (!from) return;
  // The setup and the aliases are written, and v12.72's raw image entries dropped: every reader already skipped them
  // (sanitizeProfile), so the file now says what PROMPIT reads.
  try {
    mutateState((s) => {
      if (Array.isArray(s.engine_profiles)) s.engine_profiles = s.engine_profiles.filter((p) => !(p && typeof p === "object" && (p as { kind?: unknown }).kind === "image"));
    });
  } catch { /* a read-only state migrates again at the next start */ }
  const aliases = state().image_aliases ?? [];
  loopAudit("_profiles", "image-settings", `v12.73: image profile ${from} became the IMAGE setup in the engine settings; ${aliases.join(", ")} now ${aliases.length === 1 ? "means" : "mean"} ${PICTURES}` +
    (state().images_off === true ? "; Pump and Prop may not make pictures until it is ticked" : ""));
  if (imageProfileForModels()) appendAlert("image-tool", "_profiles", `Pump and Prop may now make pictures with ${imageDraft().gen}: v12.73 made image profile ${from} the IMAGE setup, and a set-up image model is the yes (engine settings, IMAGE; untick to stop)`, "info");
}
