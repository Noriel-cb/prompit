// prompit_projects.ts
// Project and file endpoints (v11.65): the registry (add, open, close, forget), the folder picker, the tree, the operator's editor read and save, the PROJECT RULES panel, and the outbox's two endpoints.
//
// Moved out of prompit_server.ts byte-for-byte (v11.65). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { state, appendAlert, cleanPathInput, mutateState, projectRoot, chatKey } from "./prompit_state.ts";
import { json, broadcast } from "./prompit_wire.ts";
import { outboxList, outboxDecide, connectorGrantsFor, heldRows, heldDecide, heldTaskDir, heldItems, parseOutboxItem, OUTBOX_NAME_RE, docOf, docWords, type DecideImage, type DecideVideo, type DecideFile } from "./prompit_outbox.ts";
import { keepFileForCourier, sweepFilesFor, hasFileTicket, isPageRel, isSoundRel, isPdfRel, isPdfHead, officeOf, WAV_MEDIA, preparedSound, outSize, type PreparedOut } from "./prompit_outfiles.ts";
import { readOutImage, freezeImage, sweepCourierImages, hasRuleTicket, hasVideoTicket, IMAGE_MIME, IMAGE_SHA_RE, imageKind, type OutImage, readOutVideo, readOutMedia, listOutVideo, keepVideoForCourier, type OutVideo } from "./prompit_images.ts";
import { readFenceVerdict } from "./prompit_looptools.ts";
import { propRunOf, propWorking, outboxReads } from "./prompit_run.ts";
import { projectRunHeld } from "./prompit_runs.ts";
import { loopAudit } from "./prompit_record.ts";
import { PORT, PREVIEW_PORT_BASE, PREVIEW_PORT_COUNT, SCRIPT_DIR, PROMPIT_VERSION } from "./prompit_config.ts";
import { isDir, isAbsolutePath, isFilesystemRoot, normAbs, joinPath, IS_WIN, parentDir, isFile, readTextCapped, ensureParentDir, sha256HexSync, statSafe, writeFileAtomic } from "./prompit_core.ts";
import { previewOriginFor, refusesAsProjectRoot, projectRootRefusal, releasePreviewServer, renderFenceRefusal, previewEnforce, PREVIEW_MIME } from "./prompit_preview.ts";
import { isWebmHead } from "./prompit_videogen.ts";
import { isMp4 } from "./prompit_mp4.ts";
import { audioHeadKind } from "./prompit_audio.ts";
import { redactSecrets, envGranted } from "./prompit_secrets.ts";
import { scaffoldEnvironment, buildTree, readPrompit, parseEnforce, projectRulesPath } from "./prompit_rules.ts";
import { killProjectTerminals } from "./prompit_terminals.ts";
import { stopPropWatch } from "./prompit_propdesk.ts";
import { removePropFile } from "./prompit_propstore.ts";
import { clearChat, removeSessions, CHAT_MAX_MESSAGES, CHAT_MAX_CHARS } from "./prompit_chats.ts";
import { retireSnapshotStore } from "./prompit_snapshots.ts";
import { safeTarget, pathRefusalReason, isInsideRoot, writeRefusedReason, PROMPIT_FILE_NAME, LEGACY_RULES_FILE, canonicalRel } from "./prompit_paths.ts";
import { hallPendingRows, hallAnswerDecide } from "./prompit_hall.ts";
import { telegramPendingRows, telegramAnswerDecide, slackPendingRows, slackAnswerDecide } from "./prompit_telegram.ts";
import { deployDirs } from "./prompit_deploy.ts";
import { judgeReminderRows, reminderWaitingRows, reminderSendDecide, approveReminderRequest, dropReminderTicket, SCHEDULE_ROW_BLOCKED } from "./prompit_reminders.ts";
import { loadProp } from "./prompit_propstate.ts";
import { gifRecordingFor, courierKnowsGifs, sweepGifRecordings, GIF_OLD_COURIER } from "./prompit_gif.ts";

/** v12.53: what reads the image an outbox request names, for the operator's own look and decision: the project's read
 *  rules as the read verb applies them (bait, credentials, deny-read:), then the file itself. Nothing is charged to a
 *  run here: the model's write of the request was judged, and counted, when it was written (prompit_run.ts). */
export function outboxImageReader(root: string): (rel: string) => OutImage | { error: string } {
  let rules = parseEnforce("");
  try { rules = parseEnforce(readPrompit(root)); } catch { /* no rules file */ }
  return (rel) => readOutImage(root, rel, (r) => readFenceVerdict(rules, r, true, root)?.why ?? null);
}

/** Next version: what finds the recording of the page a request names as a GIF, for OUTBOX's list, its look and the
 *  approval. Never the page itself: the picture is the recording PROMPIT made when a step wrote that very request. A courier
 *  too old to know a GIF request would send its words alone, so with one installed the request cannot go, and says so. */
export function outboxGifReader(project: string): (name: string, raw: string, page: string) => OutImage | { error: string } {
  const courier = deployDirs().courier;
  const old = !!courier && isDir(courier) && !courierKnowsGifs(courier);
  return (name, raw, page) => old ? { error: GIF_OLD_COURIER } : gifRecordingFor(project, name, raw, page);
}

/** v12.85: what reads the video an outbox request names, for the operator's own look and decision: the same read rules,
 *  in the same order, as for an image (outboxImageReader), then the file itself (prompit_images.ts readOutVideo). */
export function outboxVideoReader(root: string): (rel: string) => OutVideo | { error: string } {
  let rules = parseEnforce("");
  try { rules = parseEnforce(readPrompit(root)); } catch { /* no rules file */ }
  return (rel) => readOutVideo(root, rel, (r) => readFenceVerdict(rules, r, true, root)?.why ?? null);
}

/** v12.85 (review, 31 October 2026): what OUTBOX's LIST reads a request's video with: the same read rules, then its size and
 *  hash, without reading a video it has already read in the same state (listOutVideo). The approval and the window that
 *  plays it read the bytes in full (outboxVideoReader). */
export function outboxVideoLister(root: string): (rel: string) => { rel: string; size: number; sha256: string } | { error: string } {
  let rules = parseEnforce("");
  try { rules = parseEnforce(readPrompit(root)); } catch { /* no rules file */ }
  return (rel) => listOutVideo(root, rel, (r) => readFenceVerdict(rules, r, true, root)?.why ?? null);
}

/** v12.53: the image a PENDING request names, for OUTBOX to show before the operator decides. Behind the token like every
 *  /api route, so the page fetches it and shows the bytes it got; their hash rides in a header, and the approval must
 *  name that hash: what is approved is what was shown. Only a request waiting in outbox/ is served, and only the file it
 *  names, after the same checks the approval makes; never a path from the address. */
export function outboxImageEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  const root = state().projects[project];
  if (!root) return json({ error: "unknown project" }, 404);
  const name = String(url.searchParams.get("name") ?? "");
  // v12.54: a held request that names an image is shown too (its key is held/<task>/<file>): where the operator's rule
  // lets an image go, a Prop's reply with one is held until its task ends, and if the task does not finish, it is
  // theirs to look at and decide. The held copy is PROMPIT's own, beside it; the image is read the same way.
  const held = /^held\/(\d{1,9})\/([^/]+)$/.exec(name);
  if (!held && !OUTBOX_NAME_RE.test(name)) return json({ error: "not an outbox file name" }, 400);
  if (held && !OUTBOX_NAME_RE.test(held[2])) return json({ error: "not a held request" }, 400);
  const src = held ? joinPath(heldTaskDir(project, Number(held[1])), held[2]) : safeTarget(root, `outbox/${name}`);
  if (!src || !isFile(src)) return json({ error: "no such pending request" }, 404);
  let parsed: ReturnType<typeof parseOutboxItem>;
  let raw: string;
  try { raw = readTextCapped(src, 200_000); parsed = parseOutboxItem(raw); } catch { return json({ error: "the request cannot be read" }, 400); }
  if ("error" in parsed || parsed.item.kind === "notify" || !(parsed.item.image || parsed.item.gif)) return json({ error: "this request names no image" }, 404);
  // Next version: a GIF's picture is its recording, found by the request's own file name and text.
  const got = parsed.item.gif ? outboxGifReader(project)(held ? held[2] : name, raw, parsed.item.gif) : outboxImageReader(root)(parsed.item.image!);
  if ("error" in got) return json({ error: parsed.item.gif ? `its GIF of ${parsed.item.gif}: ${got.error}` : `its image ${parsed.item.image}: ${got.error}` }, 400);
  return new Response(got.bytes as BodyInit, {
    status: 200,
    headers: {
      "content-type": IMAGE_MIME[got.ext], "content-length": String(got.bytes.length), "cache-control": "no-store",
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'", "x-prompit-image-sha256": got.sha256,
    },
  });
}

/** v12.85 (review, 31 October 2026): the video a pending (or held) request names, for the approval window to PLAY, as the
 *  image is shown (outboxImageEndpoint): read in full under the project's read rules, its hash in a header, and the
 *  approval must name that hash, so what the operator watched in the window is what goes, byte for byte. Before, the
 *  window named the file and OUTBOX's hash, and the only player was PREVIEW, which shows the file as it is now. Behind
 *  the token like every /api route; it only reads (GET). Served with nothing to run and nothing kept. */
export function outboxVideoEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  const root = state().projects[project];
  if (!root) return json({ error: "unknown project" }, 404);
  const name = String(url.searchParams.get("name") ?? "");
  const held = /^held\/(\d{1,9})\/([^/]+)$/.exec(name);
  if (!held && !OUTBOX_NAME_RE.test(name)) return json({ error: "not an outbox file name" }, 400);
  if (held && !OUTBOX_NAME_RE.test(held[2])) return json({ error: "not a held request" }, 400);
  const src = held ? joinPath(heldTaskDir(project, Number(held[1])), held[2]) : safeTarget(root, `outbox/${name}`);
  if (!src || !isFile(src)) return json({ error: "no such pending request" }, 404);
  let parsed: ReturnType<typeof parseOutboxItem>;
  try { parsed = parseOutboxItem(readTextCapped(src, 200_000)); } catch { return json({ error: "the request cannot be read" }, 400); }
  if ("error" in parsed || parsed.item.kind === "notify" || !parsed.item.video) return json({ error: "this request names no video" }, 404);
  const got = outboxVideoReader(root)(parsed.item.video);
  if ("error" in got) return json({ error: `its video ${parsed.item.video}: ${got.error}` }, 400);
  return new Response(got.bytes as BodyInit, {
    status: 200,
    headers: {
      "content-type": /\.mp4$/i.test(parsed.item.video) ? "video/mp4" : "video/webm", "content-length": String(got.bytes.length), "cache-control": "no-store",
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'", "x-prompit-video-sha256": got.sha256,
    },
  });
}

/** Part D: the speech file a pending (or held) request names, read in full under the project's read rules the way a
 *  video's is (readOutMedia, WAV_MEDIA): for the approval window to PLAY, and for the approval itself. */
function outboxSoundRead(root: string, rel: string): PreparedOut | { error: string } {
  let rules = parseEnforce("");
  try { rules = parseEnforce(readPrompit(root)); } catch { /* no rules file */ }
  const got = readOutMedia(root, rel, (r) => readFenceVerdict(rules, r, true, root)?.why ?? null, WAV_MEDIA);
  return "error" in got ? got : preparedSound(rel, got.bytes.length, got.sha256, got.bytes);
}

/** Part D: the speech file a pending (or held) request names, for the approval window to play, as outboxVideoEndpoint
 *  serves a video: read in full now, its hash in a header, and the approval must name that hash. It only reads (GET). */
export function outboxSoundEndpoint(url: URL): Response {
  const project = String(url.searchParams.get("project") ?? "");
  const root = state().projects[project];
  if (!root) return json({ error: "unknown project" }, 404);
  const parsed = requestOf(project, root, String(url.searchParams.get("name") ?? ""));
  if ("missing" in parsed) return json({ error: parsed.missing }, parsed.status);
  const doc = "item" in parsed ? docOf(parsed.item) : undefined;
  if (!doc || !isSoundRel(doc)) return json({ error: "this request names no sound file" }, 404);
  const got = outboxSoundRead(root, doc);
  if ("error" in got) return json({ error: `${docWords(doc)}: ${got.error}` }, 400);
  return new Response(got.bytes as BodyInit, {
    status: 200,
    headers: {
      "content-type": "audio/wav", "content-length": String(got.bytes.length), "cache-control": "no-store",
      "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'", "x-prompit-sound-sha256": got.sha256,
    },
  });
}

/* ---- Files: what OUTBOX reads of the file a request names ------------------------------------------------------------
 *
 * Through the reader, never in this process (prompit_run.ts outboxReads: the project's read rules by name, then the
 * reader child with the deny list; a refusal is audited, not charged). The list keeps what it read while the file is
 * unchanged and settled, so OUTBOX does not start a reader for every file on every look; what is SHOWN for an approval
 * (outboxFileEndpoint) and what is APPROVED (outboxDecideEndpoint) are read again, every time. */

type FileRead = PreparedOut | { error: string };
/** The list's memory: the file's identity when it was read (size, time, inode), and what the read made of it. */
const listedFiles = new Map<string, { id: string; got: FileRead }>();
const LISTED_FILES_MAX = 200;
/** A file written this recently may still be being written: it is read again rather than remembered. */
const LISTED_SETTLE_MS = 2_000;

function fileIdentity(root: string, rel: string, at = Date.now()): string | null {
  const abs = safeTarget(root, rel);
  if (!abs) return null;
  try {
    const st = Deno.lstatSync(abs);
    const t = st.mtime?.getTime() ?? 0;
    if (!st.isFile || st.isSymlink || at - t < LISTED_SETTLE_MS) return null;
    return `${abs}\u0000${st.size}\u0000${t}\u0000${st.ino ?? ""}`;
  } catch { return null; }
}

/** Part B: what the list remembers a read by: the file the request names and, for a packed page, each file it packed,
 *  every one settled before `at` (when the read began). A page that could not be read is not remembered: what failed may
 *  be a file it packs, which the page's own identity does not see. Null: read again next time. */
function readIdentity(root: string, rel: string, got: FileRead, at = Date.now()): string | null {
  if ("error" in got && isPageRel(rel)) return null;
  const ids = [officeOf(rel)?.rel ?? rel, ...("error" in got ? [] : (got.packed ?? []).map((f) => f.rel))].map((r) => fileIdentity(root, r, at));
  return ids.includes(null) ? null : ids.join("\u0001");
}

/** The files the requests waiting in outbox/ and the held ones name, each read once through the reader (or remembered). */
async function outboxFilesOf(project: string, root: string): Promise<Map<string, FileRead>> {
  const rels = new Set<string>();
  const add = (raw: string) => {
    const p = parseOutboxItem(raw);
    const doc = "item" in p ? docOf(p.item) : undefined;
    if (doc) rels.add(doc);
  };
  const dir = safeTarget(root, "outbox");
  if (dir && isDir(dir)) {
    try {
      for (const e of Deno.readDirSync(dir)) {
        if (!e.isFile || !OUTBOX_NAME_RE.test(e.name)) continue;
        try { add(readTextCapped(joinPath(dir, e.name), 200_000)); } catch { /* unreadable: the list says so */ }
      }
    } catch { /* none */ }
  }
  for (const h of heldItems(project)) { try { add(readTextCapped(h.abs, 200_000)); } catch { /* the list says so */ } }
  const out = new Map<string, FileRead>();
  if (!rels.size) return out;
  const reads = outboxReads(project, root, "OUTBOX's list");
  for (const rel of rels) {
    const known = listedFiles.get(`${project}\u0000${rel}`);
    if (known && known.id === readIdentity(root, rel, known.got)) { out.set(rel, known.got); continue; }
    const at = Date.now();
    const got = await reads.file(rel);
    out.set(rel, got);
    const id = readIdentity(root, rel, got, at);
    if (id) {
      if (listedFiles.size >= LISTED_FILES_MAX) listedFiles.delete(listedFiles.keys().next().value!);
      listedFiles.set(`${project}\u0000${rel}`, { id, got });
    }
  }
  reads.done();
  return out;
}

/** The request a pending name or a held key stands for, parsed; or why there is none. */
function requestOf(project: string, root: string, name: string): ReturnType<typeof parseOutboxItem> | { missing: string; status: number } {
  const held = /^held\/(\d{1,9})\/([^/]+)$/.exec(name);
  if (!held && !OUTBOX_NAME_RE.test(name)) return { missing: "not an outbox file name", status: 400 };
  if (held && !OUTBOX_NAME_RE.test(held[2])) return { missing: "not a held request", status: 400 };
  const src = held ? joinPath(heldTaskDir(project, Number(held[1])), held[2]) : safeTarget(root, `outbox/${name}`);
  if (!src || !isFile(src)) return { missing: "no such pending request", status: 404 };
  try { return parseOutboxItem(readTextCapped(src, 200_000)); } catch { return { missing: "the request cannot be read", status: 400 }; }
}

/** Files: the file a pending (or held) request names, as the approve window shows it: read now, through the reader,
 *  prepared as it would go (a page in its lock), with the hash of the bytes that would go, which the approval must name.
 *  For a page, `text` is the Prop's page as read. A POST, though it changes nothing: each look starts a reader and may
 *  write a read-wall line, which a navigation from a preview page must not be able to set off. */
export async function outboxFileEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body?.project ?? "");
  const root = state().projects[project];
  if (!root) return json({ error: "unknown project" }, 404);
  const parsed = requestOf(project, root, String(body?.name ?? ""));
  if ("missing" in parsed) return json({ error: parsed.missing }, parsed.status);
  const doc = "item" in parsed ? docOf(parsed.item) : undefined;
  if (!doc) return json({ error: "this request names no file" }, 404);
  const reads = outboxReads(project, root, "OUTBOX's look at a file");
  const got = await reads.file(doc);
  reads.done();
  if ("error" in got) return json({ error: `${docWords(doc)}: ${got.error}` }, 400);
  // Part B: and each file packed into a page, with its size, the text of a script or a style sheet, and a picture itself (review B-2: shown, not only named).
  return json({ ok: true, rel: got.rel, kind: got.kind, name: got.name, bytes: outSize(got), sha256: got.sha256, text: got.text, ...(got.link ? { link: true } : {}),
    ...(got.packed?.length ? { packed: got.packed.map((f) => ({ rel: f.rel, kind: f.kind, bytes: f.bytes, ...(f.text !== undefined ? { text: f.text } : {}), ...(f.url !== undefined ? { url: f.url } : {}) })) } : {}),
    // Part C: a folder's files, each with its size and (a text file) its text, (a picture, review C-1) itself, and the manifest hash an approval names.
    ...(got.entries ? { manifest: got.manifest, entries: got.entries.map((e) => ({ path: e.path, kind: e.kind, bytes: e.bytes, ...(e.text !== undefined ? { text: e.text } : {}), ...(e.url !== undefined ? { url: e.url } : {}) })) } : {}) });
}

/** Files: the list, with the files its requests name read through the reader first (outboxListEndpoint stays the one
 *  that builds it). */
export async function outboxListRoute(url: URL): Promise<Response> {
  const project = String(url.searchParams.get("project") ?? "");
  const root = state().projects[project];
  if (!root) return outboxListEndpoint(url);
  const files = await outboxFilesOf(project, root);
  return outboxListEndpoint(url, (rel) => files.get(rel) ?? { error: "it could not be read" });
}

export function outboxListEndpoint(url: URL, file?: (rel: string) => PreparedOut | { error: string }): Response {
  const project = String(url.searchParams.get("project") ?? "");
  const root = state().projects[project];
  if (!root) return json({ error: "unknown project" }, 404);
  const grants = connectorGrantsFor(state().connectors, chatKey(project));
  // v12.37: the replies a Prop task holds until it ends, and those of tasks that ended without finishing.
  const running = propRunOf(project)?.taskId ?? null;
  // v12.85: and the video a request names, read the same way (one reader for the list and the held rows), its hash kept
  // while the file is unchanged.
  const videos = outboxVideoLister(root);
  // Next version: the recordings no waiting request names any more go first (decided, sent, rewritten, older than 7 days).
  try { sweepGifRecordings(project, root); } catch { /* a sweep that fails keeps files, never loses one */ }
  const gifs = outboxGifReader(project);
  const list = outboxList(root, grants, outboxImageReader(root), videos, gifs, file);
  // v12.54: a request with an image is said to go out by itself only while the courier holds PROMPIT's ticket for
  // exactly those bytes. The rule alone is not enough: without the ticket the courier leaves it for the operator, and
  // the row offers them the approval it then needs.
  for (const row of list.pending) {
    // Files: likewise a request with a file, only while the courier holds PROMPIT's ticket for exactly this request.
    if (row.auto && row.file) {
      let ticketed = false;
      try {
        const src = safeTarget(root, `outbox/${row.name}`), courier = deployDirs().courier;
        ticketed = !!src && !!courier && hasFileTicket(courier, project, row.name, Deno.readFileSync(src));
      } catch { /* unreadable: not ticketed */ }
      if (!ticketed) delete row.auto;
      continue;
    }
    // 8 December 2026: and a request with a video, only while the courier holds PROMPIT's ticket for exactly this request.
    if (row.auto && row.video) {
      let ticketed = false;
      try {
        const src = safeTarget(root, `outbox/${row.name}`), courier = deployDirs().courier;
        ticketed = !!src && !!courier && hasVideoTicket(courier, project, row.name, Deno.readFileSync(src));
      } catch { /* unreadable: not ticketed */ }
      if (!ticketed) delete row.auto;
      continue;
    }
    if (!row.auto || !row.image) continue;
    let ticketed = false;
    try {
      const src = safeTarget(root, `outbox/${row.name}`), courier = deployDirs().courier;
      ticketed = !!src && !!courier && hasRuleTicket(courier, project, row.name, Deno.readFileSync(src));
    } catch { /* unreadable: not ticketed */ }
    if (!ticketed) delete row.auto;
  }
  // v12.44: PROMPIT's answers to a hall's commands that wait for approval, in the OUTBOX of the hall's default Prop.
  // v12.50: and PROMPIT's answers in Telegram, in the OUTBOX of Telegram's default Prop.
  // And Slack's, in the OUTBOX of Slack's default Prop.
  // Prop: Set a reminder when asked: a reminder request is judged by PROMPIT's record of exactly its bytes (judgeReminderRows),
  // and a reminder set by the reply rule whose send now waits for approval is a row of its own.
  const held = heldRows(project, grants, running, outboxImageReader(root), videos, gifs, file);
  judgeReminderRows(project, list.pending);
  judgeReminderRows(project, held);
  const hall = [...hallPendingRows(project, deployDirs().courier), ...telegramPendingRows(project, deployDirs().courier), ...slackPendingRows(project, deployDirs().courier), ...reminderWaitingRows(loadProp(project))];
  return json({ ok: true, ...list, ...(hall.length ? { pending: [...list.pending, ...hall] } : {}), held });
}

export async function outboxDecideEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = String(body.project ?? "");
  const root = state().projects[project];
  if (!root) return json({ error: "unknown project" }, 404);
  const decision = body.decision === "approve" ? "approve" : body.decision === "reject" ? "reject" : null;
  if (!decision) return json({ error: "decision must be approve or reject" }, 400);
  const name = String(body.name ?? "");
  const grants = connectorGrantsFor(state().connectors, chatKey(project));
  // v12.37: a held request (the key starts with "held/") is decided the same way, from the held copy.
  const running = propRunOf(project)?.taskId ?? null;
  // v12.53: what checks, and keeps, the image a request names. `image_sha256` is the hash of the bytes the page
  // showed the operator (the preview's header); the approval goes through only for exactly those bytes, which are then
  // frozen in the courier's own folder. Frozen images nothing waits for any more are cleared on the way. v12.54: one
  // check for both doors, since a held request may name an image too.
  const picture: DecideImage = {
    read: outboxImageReader(root),
    gif: outboxGifReader(project),
    shown: typeof body.image_sha256 === "string" && IMAGE_SHA_RE.test(body.image_sha256) ? body.image_sha256 : "",
    freeze: (img) => {
      const courier = deployDirs().courier;
      if (!courier || !isDir(courier)) return { ok: false, error: "the courier is not installed, so there is nowhere to keep the image for it (DEPLOY, Courier)" };
      // A courier installed before v12.53 has no images.ts: it reads the approved request, knows nothing of its image,
      // and would send the TEXT without the picture, saying nothing. What is approved is what goes, so: not yet.
      if (!isFile(joinPath(courier, "images.ts"))) return { ok: false, error: "the courier's code is older than this PROMPIT's and would send this without its image. Press update code first (DEPLOY, Courier), then approve" };
      try { sweepCourierImages(courier, state().projects); } catch { /* a sweep that fails keeps files, never loses one */ }
      return freezeImage(courier, img);
    },
  };
  // v12.85: what checks, and keeps, the video a request names. `video_sha256` is the hash of the bytes OUTBOX LISTED for it
  // (the row's `video.sha256`, the bytes APPROVE plays in OUTBOX); the approval goes through only for exactly those bytes, which are
  // then frozen in the courier's own folder, after the courier's code is checked to know a video (keepVideoForCourier).
  const clip: DecideVideo = {
    read: outboxVideoReader(root),
    shown: typeof body.video_sha256 === "string" && IMAGE_SHA_RE.test(body.video_sha256) ? body.video_sha256 : "",
    freeze: (v) => keepVideoForCourier(deployDirs().courier, v, state().projects),
  };
  // Files: what checks, and keeps, the file a request names. `file_sha256` is the hash of the bytes the approve window
  // showed (outboxFileEndpoint); the file is read again now, through the reader, and approved only if it is exactly those
  // bytes, which are then frozen in the courier's own folder (keepFileForCourier).
  let fileNow: FileRead | null = null;
  if (decision === "approve") {
    const p = requestOf(project, root, name);
    const want = !("missing" in p) && "item" in p ? docOf(p.item) : undefined;
    // Part D: a speech file is read in full for its approval, as a video is (the approval path stays the video's).
    if (want && isSoundRel(want)) fileNow = outboxSoundRead(root, want);
    else if (want) {
      // The media plan's Wave 2: a project PDF is checked by the reader again and read in full, in pieces, through it.
      const reads = outboxReads(project, root, "OUTBOX's approval of a file");
      fileNow = await reads.file(want, isPdfRel(want));
      reads.done();
    }
  }
  const doc: DecideFile = {
    read: () => fileNow ?? { error: "it was not read for this approval" },
    shown: typeof body.file_sha256 === "string" && IMAGE_SHA_RE.test(body.file_sha256) ? body.file_sha256 : "",
    freeze: (f) => keepFileForCourier(deployDirs().courier, f, () => sweepFilesFor(deployDirs().courier, state().projects)),
  };
  // v12.69 (S3): the hash of the request text the page showed (the list's `sha256`). A request in outbox/, or a held
  // one, is approved only for exactly that text. A hall's or Telegram's answer is PROMPIT's own words in the courier's
  // folder, which no model writes, and needs none.
  const shownRequest = typeof body.request_sha256 === "string" && IMAGE_SHA_RE.test(body.request_sha256) ? body.request_sha256 : "";
  // Prop: Set a reminder when asked. APPROVE of a reminder request (waiting in outbox/, or held by a task that did not finish)
  // stores it as the operator's, from PROMPIT's record of exactly the bytes shown; nothing is sent now. A rejection goes the
  // usual way, and PROMPIT's record of it goes with it. A send that waits ("reminder/<id>") is decided on the Prop's state.
  const held = /^held\/(\d{1,9})\/([^/]+)$/.exec(name);
  const reqSrc = held ? (OUTBOX_NAME_RE.test(held[2]) ? joinPath(heldTaskDir(project, Number(held[1])), held[2]) : null) : OUTBOX_NAME_RE.test(name) ? safeTarget(root, `outbox/${name}`) : null;
  let reqRaw: string | null = null;
  try { if (reqSrc && isFile(reqSrc)) reqRaw = readTextCapped(reqSrc, 200_000); } catch { reqRaw = null; }
  const reqParsed = reqRaw === null ? null : parseOutboxItem(reqRaw);
  const isReminder = !!reqParsed && "item" in reqParsed && reqParsed.item.kind === "reminder";
  if (isReminder && decision === "approve" && held && running === Number(held[1])) return json({ error: "it is held until the task that wrote it ends" }, 400);
  // Prop: Ask for a scheduled task: a schedule request is never approved here (judgeReminderRows says why); REJECT drops it.
  if (decision === "approve" && reqParsed && "item" in reqParsed && reqParsed.item.kind === "schedule") return json({ error: `cannot approve: ${SCHEDULE_ROW_BLOCKED}` }, 400);
  // v12.44: an answer to a hall's command (its key starts with "hall/") is decided in the courier's hall-out/.
  const r = name.startsWith("reminder/") ? await reminderSendDecide(project, deployDirs().courier, name, decision)
    : isReminder && decision === "approve" ? await approveReminderRequest(project, reqSrc!, shownRequest, () => {
      Deno.removeSync(reqSrc!);
      if (held) { try { Deno.removeSync(heldTaskDir(project, Number(held[1]))); } catch { /* it holds others */ } }
    })
    : name.startsWith("held/")
    ? heldDecide(root, project, name, decision, String(body.note ?? ""), grants, running, picture, shownRequest, clip, doc)
    : name.startsWith("hall/") ? hallAnswerDecide(project, deployDirs().courier, name, decision)
    : name.startsWith("telegram/") ? telegramAnswerDecide(project, deployDirs().courier, name, decision)
    : name.startsWith("slack/") ? slackAnswerDecide(project, deployDirs().courier, name, decision)
    : outboxDecide(root, name, decision, String(body.note ?? ""), grants, picture, shownRequest, clip, doc);
  if (!r.ok) return json({ error: r.error }, 400);
  if (isReminder && decision === "reject" && reqRaw !== null) dropReminderTicket(project, sha256HexSync(reqRaw));
  // Next version: a decided request's recording is not needed any more (an approved GIF is frozen for the courier).
  try { sweepGifRecordings(project, root); } catch { /* next time */ }
  loopAudit(project, `outbox-${decision}d`, `${name}${r.summary ? ` -> ${r.summary}` : ""}`);
  appendAlert(`outbox-${decision}d`, project, `${name}${r.summary ? `: ${r.summary}` : ""}`, "info");
  broadcast({ event: "OUTBOX_CHANGED", project });
  return json({ ok: true });
}

// --- REST handlers ----------------------------------------------------------
/** What main() found about the build it runs (v12.22), for SETTINGS' VERSION line: the first 12
 *  hex of the signed file list's SHA-256 as it was at start (null with no list), the start-time
 *  integrity verdict, and the signing key. A setter, as for installIntegrity: start-up is the
 *  entry's business. */
let buildInfo: { stamp: string | null; integrity: string; key: string | null } = { stamp: null, integrity: "unchecked", key: null };
export function setBuildInfo(v: { stamp: string | null; integrity: string; key: string | null }): void { buildInfo = v; }

export function getConfig(): Response {
  return json({
    app_port: PORT, preview_port_base: PREVIEW_PORT_BASE, preview_port_count: PREVIEW_PORT_COUNT,
    version: PROMPIT_VERSION, build: buildInfo.stamp, integrity: buildInfo.integrity, key: buildInfo.key,
    deno: Deno.version.deno, os: `${Deno.build.os} ${Deno.build.arch}`,
    // Next version: how much of a chat is kept (normalizeTranscript), so the page holds no more than that (trimChat).
    chat_keep: { messages: CHAT_MAX_MESSAGES, chars: CHAT_MAX_CHARS },
  });
}

export function getProjects(): Response {
  const s = state();
  const open = new Set(s.open_projects);
  const opened = s.project_opened ?? {};
  const projects = Object.entries(s.projects).map(([name, path]) => ({
    name,
    path,
    available: isDir(path),
    /** Null for a project registered before this was recorded: the row shows
     *  no time rather than one made up. */
    opened: opened[name] ?? null,
    // Only allocate a port for projects that are actually open, so merely
    // listing the registry cannot exhaust the range.
    preview_origin: open.has(name) && isDir(path) ? previewOriginFor(name) : null,
  }));
  // The chats home by name, only while it is a registered project (v11.70):
  // Promport refuses to turn it into a terminal floor, because every "just
  // type" chat opens there and would then open onto a terminal instead.
  const home = s.chats_home && s.projects[s.chats_home] ? s.chats_home : null;
  return json({ projects, open_projects: s.open_projects, last_active: s.last_active, chats_home: home });
}

/**
 * v12.75 (review g1 B4): why `path` may not be project `name`'s folder because it sits INSIDE, or AROUND, another registered
 * project; null when it does not. The rules-file refusal knows only its own root, so a run in an outer project could write
 * `site/PROMPIT.md` of an inner one (relaxing the rules that bind it) and delete `site/.prompit_halt`. Nothing refused the
 * nesting, so it is refused here, naming the other project, and nothing is changed.
 *
 * Compared by containment, never by the start of a string (`C:\a\bc` is not inside `C:\a\b`), without case on Windows
 * (`isInsideRoot` goes through `normAbs`), and on the real path of each registered folder as well as its stored spelling,
 * since a link may have been put there since it was registered. The same folder is NOT nesting: a pairing registers a second
 * project name on exactly the folder of the first, and a name registered again keeps its place. `name`'s own entry is
 * skipped, so a project can be pointed at a folder inside its old one.
 */
export function nestedProjectRefusal(name: string, path: string): string | null {
  const real = (p: string): string => { try { return Deno.realPathSync(p); } catch { return p; } };
  const mine = [path, real(path)];
  for (const [other, stored] of Object.entries(state().projects)) {
    if (other === name) continue;
    for (const theirs of [stored, real(stored)]) {
      if (mine.some((m) => normAbs(m) === normAbs(theirs))) continue;
      const inside = mine.some((m) => isInsideRoot(theirs, m));
      if (!inside && !mine.some((m) => isInsideRoot(m, theirs))) continue;
      return `"${name}" (${path}) ${inside ? "is inside" : "contains"} the project "${other}" (${stored}). One project may not sit inside another: a run in the outer one could write the inner one's PROMPIT.md and delete its halt file, which only the inner one's own rules guard. Forget one of the two projects first, or choose a folder that is not inside or around another project. Nothing was changed.`;
    }
  }
  return null;
}

export async function addProject(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body.name ?? "").trim();
  const rawPath = cleanPathInput(body.path);
  const scaffold = String(body.scaffold_type ?? "None");
  const openExisting = body.open_existing === true;
  const replaceExisting = body.replace_existing === true;

  if (!name || !rawPath) return json({ error: "name and path are required" }, 400);
  if (name.length > 120) return json({ error: "that project name is too long" }, 400);
  // A name reaches every record and the phone's alert titles as one line;
  // a newline inside it would forge a second line there (v11.76).
  if (/[\x00-\x1f\x7f]/.test(name)) return json({ error: "a project name cannot contain control characters or line breaks" }, 400);

  // A relative path resolves against the SERVER's working directory, i.e. the
  // PROMPIT install folder. That is the "my output landed in C:\work" bug.
  if (!isAbsolutePath(rawPath)) {
    return json({ error: `"${rawPath}" is not an absolute path. Use a full path such as C:\\projects\\my_app, or click the folder button to browse, otherwise the project would be created inside the PROMPIT folder.` }, 400);
  }
  if (isFilesystemRoot(rawPath)) {
    return json({ error: "refusing to use a whole drive or filesystem root as a project" }, 400);
  }
  {
    const why = refusesAsProjectRoot(rawPath);
    if (why) return json({ error: why }, 400);
  }
  {
    // v12.75 (review g1 B4): on the spelling first, so a new folder inside a project is refused before it is created; the
    // resolved path is judged again below.
    const why = nestedProjectRefusal(name, rawPath);
    if (why) return json({ error: why }, 400);
  }

  const existing = state().projects[name];
  if (existing && normAbs(existing) !== normAbs(rawPath) && !replaceExisting) {
    return json({ error: `the name "${name}" is already registered to ${existing}`, conflict: true, existing_path: existing }, 409);
  }

  let path = rawPath;
  try {
    if (openExisting) {
      // A machine-readable code, deliberately: the UI offers to CREATE the
      // folder off the back of this, and sniffing the English would break
      // silently the next time the sentence is reworded.
      if (!isDir(path)) {
        return json({ error: "that path is not an existing folder", code: "no_such_folder", path }, 400);
      }
      try { path = Deno.realPathSync(path); } catch { /* keep cleaned input */ }
    } else {
      Deno.mkdirSync(path, { recursive: true });
      try { path = Deno.realPathSync(path); } catch { /* keep cleaned input */ }
    }
  } catch (exc) {
    return json({ error: `could not open path: ${redactSecrets(String(exc))}` }, 400);
  }

  // AND AGAIN, ON THE PATH THAT WILL ACTUALLY BE STORED (v11.34).
  //
  // The checks above judge the string the caller TYPED. `realPathSync` then
  // follows every junction and symlink in it, and THAT resolved path is what
  // lands in the registry and becomes `--allow-write=<root>`. The two can
  // disagree: a junction at D:\work\proj pointing into the install folder is
  // not lexically inside it, so `refusesAsProjectRoot(rawPath)` allowed it,
  // and the project was then registered AS the install folder.
  //
  // It was never an escape — `openProject` and `propCreate` both re-check
  // the STORED path and refuse — but a project that registers and can then
  // never be opened is a state nobody should be able to reach, and the guard
  // that owns this question should answer it about the bytes rather than
  // about the spelling (§4.2 #17, and §4.6v's lesson in a new place: a policy
  // predicate and a resolver that normalise differently WILL drift apart).
  //
  // Placed BEFORE the scaffold on purpose. The scaffold used to run inside the
  // block above, so a junction aimed at the install folder was written into
  // before anything had looked at where it really pointed.
  {
    const why = projectRootRefusal(path) ?? nestedProjectRefusal(name, path);
    if (why) return json({ error: why }, 400);
  }

  if (!openExisting) {
    try { scaffoldEnvironment(path, scaffold); }
    catch (exc) { return json({ error: `could not scaffold path: ${redactSecrets(String(exc))}` }, 400); }
  }

  const s = mutateState((st) => {
    st.projects[name] = path;
    if (!st.open_projects.includes(name)) st.open_projects.push(name);
    st.last_active = name;
    (st.project_opened ??= {})[name] = Date.now();
  });
  return json({ ok: true, projects: s.projects, open_projects: s.open_projects, last_active: name, resolved_path: path, preview_origin: previewOriginFor(name) });
}

export async function openProject(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body.name ?? "");
  if (!Object.hasOwn(state().projects, name)) return json({ error: "unknown project" }, 404);
  if (!isDir(state().projects[name])) return json({ error: "project path no longer exists" }, 410);
  {
    // Also checked on REOPEN: a project registered by an older build (before
    // this guard existed) must not slip through the back door.
    const why = refusesAsProjectRoot(state().projects[name]);
    if (why) return json({ error: why }, 400);
  }
  {
    // v12.75 (review g1 B4): and a project registered before nesting was refused is reported here, by the name of the one
    // it nests with. It is not opened; it is not forgotten, repointed or changed.
    const why = nestedProjectRefusal(name, state().projects[name]);
    if (why) return json({ error: why }, 400);
  }
  const s = mutateState((st) => {
    if (!st.open_projects.includes(name)) st.open_projects.push(name);
    st.last_active = name;
    (st.project_opened ??= {})[name] = Date.now();
  });
  return json({ ok: true, open_projects: s.open_projects, last_active: s.last_active, path: s.projects[name], preview_origin: previewOriginFor(name) });
}

export async function closeProject(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body.name ?? "");
  // v12.75 (review g1 S13): not while a run or a Prop task is working in it, and asked BEFORE anything is stopped: a refused
  // close must not have killed a terminal or released the preview a task is using. The same two questions as the rollback
  // and delete endpoints ask (a task holds the folder from before its generation starts, so the registry alone is late).
  if (projectRunHeld(name) || propWorking(name)) {
    return json({ error: "a task is running in this project right now. Stop it first, then close it." }, 409);
  }
  killProjectTerminals(name);
  releasePreviewServer(name);
  const s = mutateState((st) => {
    st.open_projects = st.open_projects.filter((n) => n !== name);
    if (st.last_active === name) st.last_active = st.open_projects.length ? st.open_projects[st.open_projects.length - 1] : null;
  });
  return json({ ok: true, open_projects: s.open_projects, last_active: s.last_active });
}

export async function removeProject(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const name = String(body.name ?? "");
  // v12.75 (review g1 S13): not while a run or a Prop task is working in it. Forgetting clears its chat, archive and Prop
  // and retires its rollback store, which a live run is writing to; asked first, before a terminal is killed.
  if (projectRunHeld(name) || propWorking(name)) {
    return json({ error: "a task is running in this project right now. Stop it first, then forget it." }, 409);
  }
  killProjectTerminals(name);
  releasePreviewServer(name);
  // Its Prop goes with it, for exactly the reason the chat does below — and
  // more urgently. A later project registered under this name would inherit
  // the queue and the schedules, and an inherited QUEUE does not merely
  // confuse: it starts work nobody asked for. The audit log and the task
  // records stay: they are the record of what was done to real files, and
  // those files may still be on disk.
  stopPropWatch(name);
  await removePropFile(name);
  // Delete the stored conversation too: leaving it behind meant a later project
  // opened on the same folder silently inherited an old chat, and the operator
  // had no way to see or remove it.
  clearChat(name);
  // ...and the archive with it, for the same reason: a later project opened on
  // the same folder would otherwise inherit a shelf of old conversations, which
  // is the very bug the line above exists to prevent.
  removeSessions(name);
  // ...and the rollback store is retired, for the third time the same reason
  // (v11.33): its directory is derived from the name and the path, so a later
  // project on the same folder inherited a list of restore buttons that would
  // revert it to a state predating everything in it. Renamed, not deleted —
  // see retireSnapshotStore.
  const retired = retireSnapshotStore(name);
  if (retired.status === "ok") {
    loopAudit(name, "snapshots-retired", retired.dir.slice(SCRIPT_DIR.length + 1) + ": the rollback points are kept but no longer belong to this folder");
  } else if (retired.status === "failed") {
    // SAID, NOT SWALLOWED. The store is still sitting under the name a
    // re-registered folder resolves to, with live restore buttons that would
    // revert it to a state predating everything in it.
    loopAudit(name, "snapshots-retire-failed", `${retired.error}: the rollback store is STILL under this project's name and a folder re-opened here would inherit its restore buttons`);
    appendAlert("snapshots-retire-failed", name, `the rollback store could not be moved aside when the project was forgotten (${retired.error}); a folder re-opened here would inherit its restore points`, "warn");
  }
  // The PARTNER of a pairing needs nothing here: a pairing registers a second
  // project name on the SAME folder, and the loader below already drops a
  // partner that is no longer a registered project. What it did NOT drop are
  // the settings that only mean anything while paired - see loadProp.
  const s = mutateState((st) => {
    delete st.projects[name];
    if (st.project_opened) delete st.project_opened[name];
    st.open_projects = st.open_projects.filter((n) => n !== name);
    // ...and the chats home, for the SAME reason as the four above (v11.50).
    // It is stored as a bare NAME, so a later project registered under that
    // string silently became the home: every "just type" chat would then have
    // been scoped into a subfolder of somebody else's project.
    if (st.chats_home === name) st.chats_home = null;
    // ...and what was filed under the name (v12.17), for the same reason again: the folder's
    // mode and the lists it appears in, its provider, its trust, its loop budget. Left behind,
    // a folder forgotten while in Pep and opened again from Pump was put back in Pep,
    // on Windows and Linux alike (the operator's report), because it read as "already filed".
    if (st.project_prefs) delete st.project_prefs[name];
    // ...and its building's place in PROMPORT (v12.75, review P8): kept, the layout filled with folders long gone, and past
    // 200 places a new building's was dropped.
    if (st.ui?.promport_layout) delete st.ui.promport_layout["f:" + name];
    if (st.last_active === name) st.last_active = st.open_projects.length ? st.open_projects[st.open_projects.length - 1] : null;
  });
  return json({ ok: true, projects: s.projects, open_projects: s.open_projects, last_active: s.last_active });
}

/**
 * The drive list for the folder picker.
 *
 * The obvious implementation — stat every letter A: to Z: — is a trap on
 * Windows. Stat'ing an empty card reader or a disconnected network letter can
 * block for many seconds per letter, and on some systems raises the "There is
 * no disk in the drive" dialog on the desktop. The picker then opens
 * completely blank with no path and no error, because the request never
 * returned. That is exactly the symptom that was reported.
 *
 * So: ask Windows for the list of drives that actually exist first, via
 * `fsutil fsinfo drives`, which answers immediately and touches no media. Only
 * if that fails do we fall back to stat'ing — and then we skip A: and B:, the
 * floppy letters that removable-media readers still get assigned.
 */
export async function listWindowsDrives(): Promise<{ name: string; path: string; isDir: boolean }[]> {
  const asEntry = (letter: string) => ({ name: letter + ":", path: letter + ":\\", isDir: true });
  try {
    // ASYNC, and on a leash. outputSync() would stop the entire server —
    // every websocket, every streaming reply — until fsutil returned, and
    // fsutil is exactly the call that can hang on a wedged filter driver.
    // Absolute path: CreateProcess searches the application directory before
    // System32, so a stray fsutil.exe next to the server must not win.
    const exe = (envGranted("SystemRoot") ? Deno.env.get("SystemRoot") : null) || "C:\\Windows";
    const cmd = new Deno.Command(joinPath(joinPath(exe, "System32"), "fsutil.exe"), {
      args: ["fsinfo", "drives"], stdout: "piped", stderr: "null", stdin: "null",
    }).spawn();
    const out = await Promise.race([
      cmd.output(),
      new Promise<null>((r) => setTimeout(() => r(null), 2000)),
    ]);
    if (!out) { try { cmd.kill(); } catch { /* already gone */ } }
    if (out && out.success) {
      const text = new TextDecoder().decode(out.stdout);
      const found = [...text.matchAll(/([A-Za-z]):\\/g)].map((m) => m[1].toUpperCase());
      const uniq = [...new Set(found)];
      if (uniq.length) return uniq.map(asEntry);
    }
  } catch { /* fsutil missing or blocked — fall through */ }

  const drives: { name: string; path: string; isDir: boolean }[] = [];
  for (let c = 67; c <= 90; c++) {   // 'C'..'Z' — A: and B: are deliberately skipped
    const letter = String.fromCharCode(c);
    try { if (isDir(letter + ":\\")) drives.push(asEntry(letter)); } catch { /* not present */ }
  }
  // C: is effectively guaranteed; never hand back an empty list, because an
  // empty list is indistinguishable from a broken picker.
  return drives.length ? drives : [asEntry("C")];
}

/** Local filesystem browser so the UI can pick an EXISTING folder and get its
 *  true absolute path. Token-gated, same trust model as the shell. */
export async function fsList(url: URL): Promise<Response> {
  const raw = (url.searchParams.get("path") ?? "").trim();
  if (raw === "" && IS_WIN) {
    return json({ path: "", parent: null, entries: await listWindowsDrives(), is_fs_root: true });
  }
  let p = raw === "" ? "/" : raw;
  try { p = Deno.realPathSync(p); } catch { /* use as-is */ }
  if (!isDir(p)) return json({ error: "not a directory" }, 400);
  let entries: Deno.DirEntry[];
  try { entries = [...Deno.readDirSync(p)]; } catch (exc) { return json({ error: redactSecrets(String(exc)) }, 400); }
  entries.sort((a, b) => (Number(a.isFile) - Number(b.isFile)) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const list = entries.filter((e) => !e.name.startsWith(".")).map((e) => ({ name: e.name, path: joinPath(p, e.name), isDir: !!e.isDirectory }));
  return json({ path: p, parent: parentDir(p), entries: list, is_fs_root: isFilesystemRoot(p) });
}

export function workspaceTree(url: URL): Response {
  const name = url.searchParams.get("project");
  const root = projectRoot(name);
  if (!root) return json({ tree: null });
  return json({ tree: buildTree(root), root, preview_origin: previewOriginFor(String(name)) });
}

export async function readFileEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const root = projectRoot(body.project);
  if (!root) return json({ error: "no such project" }, 400);
  // v3 accepted an arbitrary absolute `path` here with no root check at all,
  // which read any file on the machine. That branch is gone.
  if (typeof body.rel !== "string") return json({ error: "rel is required" }, 400);
  const path = safeTarget(root, body.rel);
  if (!path) return json({ error: pathRefusalReason(root, body.rel) }, 400);
  if (!isFile(path)) return json({ error: "file not found" }, 404);
  // v12.74: a binary file is not read as text (a big picture hung the page while REVIEW drew it as code, the operator,
  // 27 October 2026), and so cannot be saved back over itself as text either (writeFileEndpoint). What it is, by its
  // first bytes (a picture, or a NUL in the first 8 KB; never by its name: a .gltf is text the editor showed), and its
  // size; a picture says whether PREVIEW may show it, by the preview's own fences asked here, so the page never opens
  // one that would be refused there (a canary file is an alert in the Preview).
  {
    const head = fileHead(path);
    const pic = head ? imageKind(head) : null;
    // v12.85: a video, by its header (a WebM), played in PREVIEW under the same fences a picture meets there. The media
    // plan's Wave 1: an MP4 by its header (its ftyp box) the same way.
    const vid = pic ? null : isWebmHead(head) ? "webm" : head && isMp4(head) ? "mp4" : null;
    // AUD: an audio file (WAV, FLAC or MP3), by its header, played in PREVIEW under the same fences.
    const aud = !pic && !vid ? audioHeadKind(head) : null;
    // The media plan's Wave 2: a PDF by its header, shown in PREVIEW by PROMPIT's PDF viewer under the same fences.
    const pdf = !pic && !vid && !aud && !!head && isPdfHead(head);
    if (pic || vid || aud || pdf || (head && head.includes(0))) {
      const bytes = statSafe(path)?.size ?? 0;
      const ext = (body.rel.split(".").pop() ?? "").toLowerCase();
      const fence = pic || vid || aud || pdf ? renderFenceRefusal(previewEnforce(root), canonicalRel(body.rel), root) : null;
      const preview = ((!!pic && (PREVIEW_MIME[ext] ?? "").startsWith("image/")) || (!!vid && PREVIEW_MIME[ext] === `video/${vid}`) || (!!aud && (PREVIEW_MIME[ext] ?? "").startsWith("audio/")) || (pdf && ext === "pdf")) && !fence;
      return json({ binary: true, image: pic, ...(vid ? { video: vid } : {}), ...(aud ? { audio: aud } : {}), ...(pdf ? { pdf: true } : {}), bytes, preview, ...(fence ? { preview_refused: fence.kind === "canary" ? "it is a canary: Preview never shows one" : fence.why } : {}) });
    }
  }
  // `sha256` (v12.69, B6): what the editor opened, so its SAVE can say "only if the disk still holds this".
  try { const content = readTextCapped(path); return json({ content, sha256: sha256HexSync(content) }); }
  catch (exc) { return json({ error: redactSecrets(String(exc)) }, 400); }
}

/** v12.74: up to the first `n` bytes of a file, or null when it cannot be opened. */
export function fileHead(path: string, n = 8192): Uint8Array | null {
  let f: Deno.FsFile | null = null;
  try {
    f = Deno.openSync(path, { read: true });
    const buf = new Uint8Array(n);
    const got = f.readSync(buf) ?? 0;
    return buf.subarray(0, got);
  } catch { return null; } finally { try { f?.close(); } catch { /* already closed */ } }
}

/** v12.74: whether the file at `path` is binary as the editor judges one (a picture by its first bytes, or a NUL in the
 *  first 8 KB, which UTF-16 text has too): the editor never wrote text over one. False when it cannot be read. v12.85: a
 *  WebM by its header too, as readFileEndpoint shows one. */
export function binaryOnDisk(path: string): boolean {
  const head = isFile(path) ? fileHead(path) : null;
  return !!head && (imageKind(head) !== null || isWebmHead(head) || isMp4(head) || audioHeadKind(head) !== null || isPdfHead(head) || head.includes(0));
}

/** The text a file holds now, hashed the way readFileEndpoint hashed it at open; null when it cannot be read (gone,
 *  grown past the cap). The editor's SAVE compares against it (v12.69, B6). */
function diskTextSha(path: string): string | null {
  try { return isFile(path) ? sha256HexSync(readTextCapped(path)) : null; } catch { return null; }
}

export async function writeFileEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const content = typeof body.content === "string" ? body.content : "";
  const root = projectRoot(body.project);
  if (!root) return json({ error: "no such project for write" }, 400);

  let rel: string | null = null;
  if (typeof body.rel === "string" && body.rel.trim()) {
    rel = body.rel;
  } else if (typeof body.path === "string" && body.path.trim()) {
    // An absolute path is only ever accepted by converting it back to a
    // project-relative one; it is never handed to the filesystem directly.
    if (!isInsideRoot(root, body.path)) return json({ error: "refusing to write outside the project root" }, 400);
    // Slice the ORIGINAL string, not normAbs(): normAbs lower-cases on Windows,
    // which would create `appshell.tsx` for `AppShell.tsx`.
    const rootLen = root.replace(/\\/g, "/").replace(/\/+$/, "").length;
    rel = body.path.replace(/\\/g, "/").slice(rootLen).replace(/^\/+/, "");
  }
  if (!rel) return json({ error: "rel is required" }, 400);

  const refused = writeRefusedReason(rel);
  if (refused) return json({ error: refused }, 400);
  const path = safeTarget(root, rel);
  if (!path) return json({ error: pathRefusalReason(root, rel) }, 400);
  // ONLY OVER WHAT WAS OPENED (v12.69, B6). The editor sends the hash of the text it opened; when the disk no longer
  // holds that text (a model wrote the file, a rollback restore put an older one back, another program saved it), the
  // save is refused and the page asks first. Without it SAVE wrote the stale buffer over the new content without a word.
  // A caller that sends no hash is unchanged.
  if (typeof body.base_sha256 === "string" && body.base_sha256 && diskTextSha(path) !== body.base_sha256) {
    return json({ error: "this file changed on disk after it was opened", changed: true }, 409);
  }
  // v12.74: never text over a binary file. The editor no longer opens one as text; this holds for any caller.
  if (binaryOnDisk(path)) return json({ error: `${rel} is a binary file, and the editor writes text: it does not write over one` }, 400);
  try {
    ensureParentDir(path);
    // v12.75 (review g1 S19): a temp file, then a rename, so a crash or a full disk mid-save leaves the old file whole and
    // never half of the new one (the transcript, the state and the skills are written this way). Every refusal is above.
    writeFileAtomic(path, content);
    return json({ ok: true, path, sha256: sha256HexSync(content) });
  } catch (exc) { return json({ error: redactSecrets(String(exc)) }, 400); }
}

/**
 * A file from outside the project, copied in so a terminal's CLI can read it
 * (v11.83). The operator's own act, like the editor's save, under the same two
 * guards, and narrower: one folder, a size cap, a name reduced to a plain
 * basename, and never over a file that is already there (a clash gets " (2)").
 * Audited, so the project's record says where the file came from.
 */
export const ATTACH_DIR = "attachments";
export const ATTACH_MAX_BYTES = 20 * 1024 * 1024;

export function attachName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const base = raw.split(/[\\/]/).pop() ?? "";
  // Control characters, the Windows-illegal set, and a stream suffix's colon.
  // deno-lint-ignore no-control-regex
  const clean = base.replace(/[\x00-\x1f<>:"|?*]/g, "_").replace(/[. ]+$/, "").trim().slice(0, 120);
  if (!clean || clean === "." || clean === "..") return null;
  return clean;
}

export async function termAttachEndpoint(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const project = typeof body.project === "string" ? body.project : "";
  const root = projectRoot(project);
  if (!root) return json({ error: "no such project" }, 404);
  const name = attachName(body.name);
  if (!name) return json({ error: "that file name cannot be used" }, 400);
  if (typeof body.b64 !== "string" || body.b64.length > Math.ceil(ATTACH_MAX_BYTES / 3) * 4 + 4) {
    return json({ error: "files are limited to " + (ATTACH_MAX_BYTES >> 20) + " MB" }, 413);
  }
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(body.b64), (c) => c.charCodeAt(0)); }
  catch { return json({ error: "the file did not arrive intact" }, 400); }
  if (bytes.length > ATTACH_MAX_BYTES) return json({ error: "files are limited to " + (ATTACH_MAX_BYTES >> 20) + " MB" }, 413);

  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 1; n < 100; n++) {
    const rel = ATTACH_DIR + "/" + (n === 1 ? name : `${stem} (${n})${ext}`);
    const refused = writeRefusedReason(rel);
    if (refused) return json({ error: refused }, 400);
    const path = safeTarget(root, rel);
    if (!path) return json({ error: pathRefusalReason(root, rel) }, 400);
    try {
      ensureParentDir(path);
      Deno.writeFileSync(path, bytes, { createNew: true });
    } catch (exc) {
      if (exc instanceof Deno.errors.AlreadyExists) continue;
      return json({ error: redactSecrets(String(exc)) }, 400);
    }
    loopAudit(project, "attach", `${rel} (${bytes.length} bytes, copied in from outside the project for a terminal)`);
    return json({ ok: true, rel });
  }
  return json({ error: "too many files with that name in " + ATTACH_DIR + "/" }, 409);
}

export function readPrompitEndpoint(url: URL): Response {
  const root = projectRoot(url.searchParams.get("project"));
  if (!root) return json({ error: "no such project" }, 404);
  // A rules file that is THERE and cannot be read is an error, not an empty file (v12.69, B8). readPrompit answers ""
  // for both, which is right for the prompt, and the RULES box showed that blank and wrote it over the real rules the
  // moment it lost focus. Same file, same read as readPrompit.
  const p = projectRulesPath(root);
  if (!p) return json({ content: "", exists: false });
  try { return json({ content: readTextCapped(p), exists: true }); }
  catch (exc) { return json({ error: "the rules file could not be read: " + redactSecrets(String(exc)), exists: true }, 500); }
}

export async function writePrompitEndpoint(req: Request, url: URL): Promise<Response> {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const root = projectRoot(url.searchParams.get("project") ?? body.project);
  if (!root) return json({ error: "no such project" }, 404);
  const content = typeof body.content === "string" ? body.content : "";
  // Through the sandbox, so a symlinked prompit.md cannot be used to write out.
  const target = safeTarget(root, PROMPIT_FILE_NAME);
  if (!target) return json({ error: "PROMPIT.md is not a safe target in this project" }, 400);
  try {
    // A project set up under the old name has a CODIT.md. Writing PROMPIT.md
    // beside it would leave two rules files, one of them silently ignored,
    // which is worse than either name on its own. So the old one is MOVED to
    // the new name first and then overwritten: nothing is deleted, nothing is
    // duplicated, and the project ends up with exactly one rules file.
    if (!isFile(target)) {
      const legacy = safeTarget(root, LEGACY_RULES_FILE);
      if (legacy && isFile(legacy)) {
        try { Deno.renameSync(legacy, target); } catch { /* keep the old one and write the new */ }
      }
    }
    // v12.75 (review g1 S19): written whole or not at all (temp file, then rename), as the editor's save is. The rules file
    // is the one a half-written copy hurts most: it is what binds the model.
    writeFileAtomic(target, content);
    return json({ ok: true });
  } catch (exc) { return json({ error: redactSecrets(String(exc)) }, 400); }
}
