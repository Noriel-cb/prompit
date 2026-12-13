// prompit_images.ts
// Images through the connectors (v12.53; the operator, 12 October 2026: "I want images to be two-way, no other files for
// now", for Telegram, Discord and email). PROMPIT's half of what courier/images.ts is the courier's half of: the same
// four types, decided by a file's first bytes and never by its name, the same size, the same counts (each pinned by a test
// against the courier's).
//
// IN. The courier takes an image only with a message from someone who may already instruct a Prop there, and names it
// itself: <message id>-<n>.<ext>, beside the message's own file. What is here checks each one AGAIN before a model is told
// of it (the name, a plain file, the size, the bytes), and carries it with the message when PROMPIT routes one from the
// courier's folder into a Prop's inbox/<app>/, where no model can write.
//
// OUT. A Prop's request may name ONE image in its project. The operator sees the picture in OUTBOX, and at their approval
// the very bytes they were shown are frozen in the courier's own folder, named by their SHA-256. The courier sends that
// copy and never opens a project to find an image: a model can change a file after the approval, and cannot reach the
// frozen one.
//
// OUT BY THE OPERATOR'S RULE (v12.54). Where a connector's images are on, a reply's image goes out the way its text goes,
// with nobody looking first (since 8 December 2026 there is no second switch: the operator, "all outbound files"). The bytes still never come from the project at sending time: PROMPIT
// reads the file under the run's own read rules when the request is ready to go, freezes those bytes as an approval
// does, and leaves a TICKET beside them in the courier's folder, which names the request by the hash of its own bytes.
// The courier sends a pending request's image only with such a ticket, and only while its own copy of the switch says
// so. A model can write a request; it cannot write a ticket, because no model can write outside its project.
//
// ONE VIDEO OUT (v12.85). A request may name one WebM video in its project instead of an image. It is read through the
// same wall and the same read rules, checked by its own first bytes, and frozen at the operator's approval exactly as an
// image is (outbox-videos/<sha256>.webm). Since 8 December 2026 it also goes the way its reply goes where the connector's
// videos are on, frozen and ticketed as an image is (writeVideoTicket). The section at the end says how.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN. No network, no model.

import { joinPath, sha256HexBytes, isDir } from "./prompit_core.ts";
import { safeTarget, canonicalRel } from "./prompit_paths.ts";
import { isMp4 } from "./prompit_mp4.ts";
import { CONNECTOR_IMAGE_MAX_BYTES, CONNECTOR_IMAGES_PER_MESSAGE, CONNECTOR_FILE_IN_MAX_BYTES, CONNECTOR_FILES_IN_PER_MESSAGE } from "./prompit_state.ts";

export const IMAGE_EXTS = ["png", "jpg", "gif", "webp"] as const;
export type ImageExt = typeof IMAGE_EXTS[number];
export const IMAGE_MIME: Record<ImageExt, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** What a file is, by its first bytes: PNG, JPEG, GIF or WebP, or null (courier/images.ts imageKind; pinned by a test).
 *  SVG is not here on purpose: it is a document that can carry script, and a model reads it as text. */
export function imageKind(b: Uint8Array): ImageExt | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
  return null;
}

const mbOf = (n: number) => (n / (1024 * 1024)).toFixed(1) + " MB";

/** Why a file is not one an image is read from (no plain file, a link, empty, over the image size), or null. Asked before
 *  the bytes are read, and of the bytes once read (next version: the reader's bytes, readOutImageWith). */
function plainFileFault(st: Deno.FileInfo | null): string | null {
  if (!st) return "it is not there";
  if (st.isSymlink || !st.isFile) return "it is not a plain file";
  return sizeFault(st.size);
}
function sizeFault(size: number): string | null {
  if (size === 0) return "it is empty";
  if (size > CONNECTOR_IMAGE_MAX_BYTES) return `it is ${mbOf(size)}; an image may be ${mbOf(CONNECTOR_IMAGE_MAX_BYTES)} at most`;
  return null;
}

/** A plain file's bytes when it is one, is no link, and is within the image size; else why not. */
function plainBytes(abs: string): { bytes: Uint8Array } | { error: string } {
  let st: Deno.FileInfo | null = null;
  try { st = Deno.lstatSync(abs); } catch { /* not there */ }
  const fault = plainFileFault(st);
  if (fault) return { error: fault };
  try { return { bytes: Deno.readFileSync(abs) }; } catch (e) { return { error: `it could not be read (${(e as Error).name})` }; }
}

/* ---- in: the images a message came with ---------------------------------------------------------------------------- */

/** The name the courier gives the n-th image of the message `stem`: nothing else beside a message is taken for one. */
export function inboxImageRe(stem: string): RegExp {
  return new RegExp(`^${stem.replace(/[^A-Za-z0-9]/g, "")}-([1-${CONNECTOR_IMAGES_PER_MESSAGE}])\\.(png|jpg|gif|webp)$`);
}

/** Files in: the name the courier gives the n-th text file of the message `stem`. Never a message's name (it is not digits,
 *  or e and digits, then .json) and never a picture's (the f before the number). */
export function inboxFileRe(stem: string): RegExp {
  return new RegExp(`^${stem.replace(/[^A-Za-z0-9]/g, "")}-f([1-${CONNECTOR_FILES_IN_PER_MESSAGE}])\\.(txt|md|csv|json)$`);
}

/** Every name the courier gives a file beside the message `stem`: its pictures and its text files. What follows a message
 *  (dropImagesOf, moveImagesOf) follows both. */
function inboxAttachRe(stem: string): RegExp {
  const s = stem.replace(/[^A-Za-z0-9]/g, "");
  return new RegExp(`^${s}-(?:[1-${CONNECTOR_IMAGES_PER_MESSAGE}]\\.(?:png|jpg|gif|webp)|f[1-${CONNECTOR_FILES_IN_PER_MESSAGE}]\\.(?:txt|md|csv|json))$`);
}

/** Files in: a plain file's bytes when it is one, is no link, is within the file size, and is text (not empty, no NUL
 *  byte, valid UTF-8); else why not. */
function plainText(abs: string): { bytes: Uint8Array } | { error: string } {
  let st: Deno.FileInfo | null = null;
  try { st = Deno.lstatSync(abs); } catch { return { error: "it is not there" }; }
  if (st.isSymlink || !st.isFile) return { error: "it is not a plain file" };
  if (st.size === 0) return { error: "it is empty" };
  if (st.size > CONNECTOR_FILE_IN_MAX_BYTES) return { error: "it is too large" };
  let b: Uint8Array;
  try { b = Deno.readFileSync(abs); } catch (e) { return { error: `it could not be read (${(e as Error).name})` }; }
  if (b.length === 0 || b.length > CONNECTOR_FILE_IN_MAX_BYTES || b.includes(0)) return { error: "it is not text" };
  try { new TextDecoder("utf-8", { fatal: true }).decode(b); } catch { return { error: "it is not UTF-8 text" }; }
  return { bytes: b };
}

/** Files in: the text files of the message `stem` that are really there in `dir`, from the names its file lists (`files`),
 *  each checked as messageImages checks a picture: named as the courier names one, a plain file within the size, and text
 *  by its own bytes. Anything else is left out without a word. At most four. */
export function messageFiles(dir: string, stem: string, o: Record<string, unknown>): string[] {
  if (!/^[A-Za-z0-9]{1,40}$/.test(stem)) return [];
  const re = inboxFileRe(stem);
  const out: string[] = [];
  for (const x of Array.isArray(o.files) ? o.files.slice(0, 16) : []) {
    if (typeof x !== "string" || out.includes(x) || !re.test(x)) continue;
    if ("error" in plainText(joinPath(dir, x))) continue;
    out.push(x);
    if (out.length >= CONNECTOR_FILES_IN_PER_MESSAGE) break;
  }
  return out;
}

/** Files in: the courier's notes about text files it did NOT take, cut and cleaned as image notes are. */
export function messageFileNotes(o: Record<string, unknown>): string[] {
  return messageImageNotes({ image_notes: o.file_notes });
}

/** A message's pictures and text files together, as carryImages takes them. */
export function messageAttachments(dir: string, stem: string, o: Record<string, unknown>): string[] {
  return [...messageImages(dir, stem, o), ...messageFiles(dir, stem, o)];
}

/** The images of the message `stem` that are really there in `dir`, from the names its file lists (`images`): each named
 *  as the courier names one, a plain file within the size, and what its name says by its own bytes. Anything else is left
 *  out without a word to the model: a name PROMPIT cannot stand behind is not passed on. At most four. */
export function messageImages(dir: string, stem: string, o: Record<string, unknown>): string[] {
  if (!/^[A-Za-z0-9]{1,40}$/.test(stem)) return [];
  const re = inboxImageRe(stem);
  const out: string[] = [];
  for (const x of Array.isArray(o.images) ? o.images.slice(0, 16) : []) {
    if (typeof x !== "string" || out.includes(x)) continue;
    const m = re.exec(x);
    if (!m) continue;
    const got = plainBytes(joinPath(dir, x));
    if ("error" in got || imageKind(got.bytes) !== m[2]) continue;
    out.push(x);
    if (out.length >= CONNECTOR_IMAGES_PER_MESSAGE) break;
  }
  return out;
}

/** The courier's notes about images it did NOT take (too large, not an image, the day's limit), as a model may be shown
 *  them: the courier's own fixed words, cut and cleaned all the same. */
export function messageImageNotes(o: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const x of Array.isArray(o.image_notes) ? o.image_notes.slice(0, 6) : []) {
    // deno-lint-ignore no-control-regex
    const s = String(x ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160);
    if (s) out.push(s);
  }
  return out;
}

/** Copy a routed message's images from the courier's folder into the Prop's inbox, each through a temp file and a rename,
 *  never over one already there. `names` are messageImages' (checked); each is named again for the message's file in the
 *  inbox (`dstStem`: an email e12 is 12.json there, so its first image is 12-1.png). Returns the names now in `dstDir`.
 *  The source files are left: dropImagesOf clears them with the message's own file. Files in: a text file of messageFiles'
 *  is carried the same way (12-f1.txt), checked again as text. */
export function carryImages(srcDir: string, srcStem: string, dstDir: string, dstStem: string, names: string[]): string[] {
  const carried: string[] = [];
  if (!/^[A-Za-z0-9]{1,40}$/.test(dstStem)) return carried;
  const re = inboxImageRe(srcStem), rf = inboxFileRe(srcStem);
  for (const name of names) {
    const m = re.exec(name);
    const f = m ? null : rf.exec(name);
    if (!m && !f) continue;
    const as = m ? `${dstStem}-${m[1]}.${m[2]}` : `${dstStem}-f${f![1]}.${f![2]}`;
    const dst = joinPath(dstDir, as);
    try { const st = Deno.lstatSync(dst); if (st.isFile && !st.isSymlink) carried.push(as); continue; } catch { /* not there yet */ }
    const got = m ? plainBytes(joinPath(srcDir, name)) : plainText(joinPath(srcDir, name));
    if ("error" in got || (m && imageKind(got.bytes) !== m[2])) continue;
    const tmp = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      Deno.writeFileSync(tmp, got.bytes);
      Deno.renameSync(tmp, dst);
      carried.push(as);
    } catch { try { Deno.removeSync(tmp); } catch { /* not made */ } }
  }
  return carried;
}

/** What a routed message's file says of its images: the names now beside it, and the courier's notes about any it did
 *  not take. Spread into the file PROMPIT writes in the Prop's inbox; the courier's own `images` list is never copied. */
export function routedImageFields(carried: string[], o: Record<string, unknown>): { images?: string[]; image_notes?: string[]; files?: string[]; file_notes?: string[] } {
  const notes = messageImageNotes(o), fnotes = messageFileNotes(o);
  // Files in: the text files carried (named -f<n>.<ext>) are listed apart from the pictures, with the courier's notes on theirs.
  const docs = carried.filter((n) => /-f\d+\.(txt|md|csv|json)$/.test(n)), pics = carried.filter((n) => !docs.includes(n));
  return { ...(pics.length ? { images: pics } : {}), ...(notes.length ? { image_notes: notes } : {}),
    ...(docs.length ? { files: docs } : {}), ...(fnotes.length ? { file_notes: fnotes } : {}) };
}

/** Clear every image the courier wrote for the message `stem` out of `dir` (its own folder): the message was routed, ran
 *  as a command, or was dropped, and nothing reads them there again. */
export function dropImagesOf(dir: string, stem: string): void {
  if (!/^[A-Za-z0-9]{1,40}$/.test(stem)) return;
  const re = inboxAttachRe(stem);   // Files in: its text files too
  try {
    for (const e of Deno.readDirSync(dir)) {
      if (e.isFile && re.test(e.name)) { try { Deno.removeSync(joinPath(dir, e.name)); } catch { /* next time */ } }
    }
  } catch { /* the folder is not there */ }
}

/** An image left in the courier's folder with no message beside it is cleared once it is this old. The courier writes a
 *  message's images a moment BEFORE the message's own file, so a young one may be half of a message still arriving. */
export const ORPHAN_IMAGE_MS = 10 * 60_000;

/** Clear the images in `dir` (one of the courier's own in-folders) whose message file is gone: it ran as a command, was
 *  answered, or was dropped, by any of the ways an intake takes a message away. Returns how many went. */
export function sweepOrphanImages(dir: string, now = Date.now()): number {
  let n = 0;
  let entries: Deno.DirEntry[] = [];
  try { entries = [...Deno.readDirSync(dir)]; } catch { return 0; }
  const messages = new Set(entries.filter((e) => e.isFile && e.name.endsWith(".json")).map((e) => e.name.slice(0, -5)));
  for (const e of entries) {
    // Files in: a text file (-f<n>.<ext>) left with no message goes the same way.
    const m = e.isFile ? /^([A-Za-z0-9]{1,40})-(?:[1-9]\.(?:png|jpg|gif|webp)|f[1-9]\.(?:txt|md|csv|json))$/.exec(e.name) : null;
    if (!m || messages.has(m[1])) continue;
    const p = joinPath(dir, e.name);
    try {
      if (now - (Deno.statSync(p).mtime?.getTime() ?? now) < ORPHAN_IMAGE_MS) continue;
      Deno.removeSync(p);
      n++;
    } catch { /* next time */ }
  }
  return n;
}

/** Move a settled message's images with its file (moveSettled): the same names, into the settled folder. */
export function moveImagesOf(srcDir: string, dstDir: string, stem: string): void {
  if (!/^[A-Za-z0-9]{1,40}$/.test(stem)) return;
  const re = inboxAttachRe(stem);   // Files in: its text files too
  try {
    for (const e of Deno.readDirSync(srcDir)) {
      if (e.isFile && re.test(e.name)) { try { Deno.renameSync(joinPath(srcDir, e.name), joinPath(dstDir, e.name)); } catch { /* stays beside nothing: harmless */ } }
    }
  } catch { /* the folder is not there */ }
}

/* ---- out: the one image a request may name -------------------------------------------------------------------------- */

/** The path a request gives for its image, as it must be written: inside the project, forward slashes, at most 300
 *  characters. "" when it names none; null when what it names is not a path PROMPIT will read. */
export function requestImagePath(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string" || v.length > 300) return null;
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x1f\x7f]/.test(v)) return null;
  const rel = canonicalRel(v);
  return rel && !rel.split("/").includes("..") ? rel : null;
}

export interface OutImage { rel: string; bytes: Uint8Array; ext: ImageExt; sha256: string }

/** The image a request names, read from the project: through safeTarget (inside the project, no link out of it), a plain
 *  file within the size, an image by its own bytes. `fenced` is the project's own read rules (deny-read:, canary:, the
 *  credential and rules files), asked BEFORE anything is opened: a file a model may not read is not one it may send. */
export function readOutImage(root: string, rel: string, fenced: (rel: string) => string | null): OutImage | { error: string } {
  const why = fenced(rel);
  if (why) return { error: why };
  const abs = safeTarget(root, rel);
  if (!abs) return { error: "it is not a file inside this project" };
  const got = plainBytes(abs);
  if ("error" in got) return got;
  return outImageOf(rel, got.bytes);
}

/** The image the bytes are, or why they are none. */
function outImageOf(rel: string, bytes: Uint8Array): OutImage | { error: string } {
  const ext = imageKind(bytes);
  if (!ext) return { error: "it is not a PNG, JPEG, GIF or WebP image (by its content, whatever its name)" };
  return { rel, bytes, ext, sha256: sha256HexBytes(bytes) };
}

/** Next version (the read wall, part 2): readOutImage for a loop's outbox request (W1), with its bytes read by `read` (the
 *  reader) and never in this process. Its checks hold in its order and its words: inside the project (safeTarget), a plain
 *  file within the size (asked of the file, then of the bytes that came back), an image by its content, its hash. The
 *  caller has already judged the project's read rules, and `read` answers in readOutImage's own words when it cannot. */
export async function readOutImageWith(root: string, rel: string, read: (abs: string) => Promise<{ bytes: Uint8Array } | { error: string }>): Promise<OutImage | { error: string }> {
  const abs = safeTarget(root, rel);
  if (!abs) return { error: "it is not a file inside this project" };
  let st: Deno.FileInfo | null = null;
  try { st = Deno.lstatSync(abs); } catch { /* not there */ }
  const fault = plainFileFault(st);
  if (fault) return { error: fault };
  const got = await read(abs);
  if ("error" in got) return got;
  const after = sizeFault(got.bytes.length);
  if (after) return { error: after };
  return outImageOf(rel, got.bytes);
}

/** Where an approved request's image is frozen, in the courier's own folder (courier/images.ts OUTBOX_IMAGES_DIR; pinned). */
export const OUTBOX_IMAGES_DIR = "outbox-images";
export const IMAGE_SHA_RE = /^[0-9a-f]{64}$/;
/** A frozen image no waiting request names is cleared once it is this old (an approval in flight is never raced). */
export const FROZEN_KEEP_MS = 60 * 60_000;

/** Freeze the bytes the operator approved: <courier>/outbox-images/<sha256>.<ext>, written once (the name IS the content,
 *  so one already there is the same picture). */
export function freezeImage(courierDir: string, img: OutImage): { ok: true } | { ok: false; error: string } {
  const dir = joinPath(courierDir, OUTBOX_IMAGES_DIR);
  const dst = joinPath(dir, `${img.sha256}.${img.ext}`);
  try {
    Deno.mkdirSync(dir, { recursive: true });
    try {
      const st = Deno.lstatSync(dst);
      if (st.isFile && !st.isSymlink && st.size === img.bytes.length) return { ok: true };
      Deno.removeSync(dst);   // not the file its name says: replaced
    } catch { /* not there yet */ }
    const tmp = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try { Deno.writeFileSync(tmp, img.bytes); Deno.renameSync(tmp, dst); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return { ok: true };
  } catch (e) { return { ok: false, error: `the image could not be kept for the courier (${(e as Error).name})` }; }
}

/** The hashes of every image a request still waiting to be sent names: the approved requests (and the ones being sent)
 *  in these outbox folders. */
export function frozenStillNamed(outboxes: string[]): Set<string> {
  const named = new Set<string>();
  for (const outbox of outboxes) {
    const dir = joinPath(outbox, "approved");
    let entries: Deno.DirEntry[] = [];
    try { entries = [...Deno.readDirSync(dir)]; } catch { continue; }
    for (const e of entries) {
      if (!e.isFile || !/\.json(\.sending|\.claiming)?$/.test(e.name)) continue;
      try {
        const p = joinPath(dir, e.name);
        if (Deno.statSync(p).size > 200_000) continue;
        const o = JSON.parse(Deno.readTextFileSync(p));
        if (o && typeof o === "object" && typeof o.image_sha256 === "string" && IMAGE_SHA_RE.test(o.image_sha256)) named.add(o.image_sha256);
      } catch { /* not a request */ }
    }
  }
  return named;
}

/** Clear the frozen images no waiting request names, once they are older than FROZEN_KEEP_MS. PROMPIT does this, not
 *  the courier: two requests approved with the very same bytes share one file, and only PROMPIT knows every outbox.
 *  Returns how many went. */
export function sweepFrozenImages(courierDir: string, named: Set<string>, now = Date.now()): number {
  const dir = joinPath(courierDir, OUTBOX_IMAGES_DIR);
  let n = 0;
  let entries: Deno.DirEntry[] = [];
  try { entries = [...Deno.readDirSync(dir)]; } catch { return 0; }
  for (const e of entries) {
    if (!e.isFile) continue;
    const m = /^([0-9a-f]{64})\.(png|jpg|gif|webp)$/.exec(e.name);
    const p = joinPath(dir, e.name);
    try {
      const age = now - (Deno.statSync(p).mtime?.getTime() ?? now);
      // A stray temp file, or anything not named as a frozen image, goes after the same wait.
      if (age < FROZEN_KEEP_MS || (m && named.has(m[1]))) continue;
      Deno.removeSync(p);
      n++;
    } catch { /* next time */ }
  }
  return n;
}

/* ---- v12.54: an image that goes by the operator's rule ---------------------------------------------------------------
 *
 * The operator, 12 October 2026, after the first image came back through Telegram: "the image-attached messages can be
 * sent without approval too". So a reply's image goes out the way its text already does: only where that connector's
 * messages go without approval, to the same recipients, within the same daily cap, never with a link. Until 8 December
 * 2026 that took a second switch per connector (`images_auto`); the operator then asked for every outbound file to go where its
 * reply goes once approval is unticked, so the Images switch alone decides.
 *
 * What does not change is where the bytes come from. The courier may read a project's outbox and nothing else of a
 * project, and a model can rewrite a picture between any two moments, so the courier never fetches one by its path. When
 * the request is ready to go (written, in Pump; put into outbox/ at the end of a Prop's task), PROMPIT reads the image
 * under the run's own read rules, freezes the bytes exactly as an approval does (freezeImage), and writes a ticket:
 *
 *     <courier>/outbox-images/by-rule/<ticket name>.json
 *     { v, project, name, request_sha256, image_sha256, image_ext, image_bytes, at }
 *
 * The ticket's name is a hash of the project's name, the request's file name and the SHA-256 of the request's own bytes.
 * The courier works that name out from what IT holds (its own setting for the project, the file it is about to send) and
 * sends the frozen image only if the ticket is there and says the same. So a ticket fits one request in one project, a
 * request edited after the ticket no longer has one, and the hash and type of the image come from PROMPIT, never from a
 * field a model wrote. No ticket, an old courier, or the switch off in the courier's own copy: the request simply waits
 * in OUTBOX for a person, as every image did in v12.53. */

/** Where the tickets are kept, under OUTBOX_IMAGES_DIR (courier/images.ts RULE_TICKETS_DIR; pinned by a test). */
export const RULE_TICKETS_DIR = "by-rule";
/** A project's name as a ticket holds it: the courier's own settings keep at most this much of one. */
export const RULE_PROJECT_MAX = 60;

/** The file name of the ticket for one request (courier/images.ts ruleTicketName; the two are held equal by a test). */
export function ruleTicketName(project: string, name: string, requestSha: string): string {
  return sha256HexBytes(new TextEncoder().encode(`${project.slice(0, RULE_PROJECT_MAX)}\n${name}\n${requestSha}`)) + ".json";
}

/** Let the request `name` of `project`, whose bytes are `request`, go out with `img` by the operator's rule: freeze the
 *  image's bytes where the courier sends them from, then write the ticket. The image first, so a ticket never names bytes
 *  that are not there. */
export function writeRuleTicket(courierDir: string, t: { project: string; name: string; request: Uint8Array; img: OutImage }, now = Date.now()): { ok: true } | { ok: false; error: string } {
  const kept = freezeImage(courierDir, t.img);
  if (!kept.ok) return kept;
  const requestSha = sha256HexBytes(t.request);
  const dir = joinPath(joinPath(courierDir, OUTBOX_IMAGES_DIR), RULE_TICKETS_DIR);
  const dst = joinPath(dir, ruleTicketName(t.project, t.name, requestSha));
  const body = JSON.stringify({
    v: 1, project: t.project.slice(0, RULE_PROJECT_MAX), name: t.name, request_sha256: requestSha,
    image_sha256: t.img.sha256, image_ext: t.img.ext, image_bytes: t.img.bytes.length, at: new Date(now).toISOString(),
  }, null, 2) + "\n";
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const tmp = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try { Deno.writeTextFileSync(tmp, body); Deno.renameSync(tmp, dst); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return { ok: true };
  } catch (e) { return { ok: false, error: `the image's ticket could not be kept for the courier (${(e as Error).name})` }; }
}

/** Whether PROMPIT's ticket for exactly this request is in the courier's folder: what OUTBOX asks before it says a
 *  request with an image "goes out by itself". Without one the courier leaves the request for a person (an older
 *  courier, a ticket that could not be written, a request nothing ticketed), and the row must not promise otherwise. */
export function hasRuleTicket(courierDir: string, project: string, name: string, request: Uint8Array): boolean {
  try {
    const p = joinPath(joinPath(joinPath(courierDir, OUTBOX_IMAGES_DIR), RULE_TICKETS_DIR), ruleTicketName(project, name, sha256HexBytes(request)));
    const st = Deno.lstatSync(p);
    return st.isFile && !st.isSymlink;
  } catch { return false; }
}

/** The hashes of the images that tickets still waiting name, clearing the tickets that are done on the way: a ticket is
 *  live while `waiting(project, name)` says its request is still in that project's outbox (pending, or being sent), and
 *  goes once it is not and is older than FROZEN_KEEP_MS (a request written a moment ago is never raced). What it returns
 *  joins frozenStillNamed's answer, so sweepFrozenImages keeps a picture until its request has gone. A video's tickets
 *  (8 December 2026) are swept the same way: `base` OUTBOX_VIDEOS_DIR, `field` "video_sha256". */
export function liveRuleTickets(courierDir: string, waiting: (project: string, name: string) => boolean, now = Date.now(), base = OUTBOX_IMAGES_DIR, field: "image_sha256" | "video_sha256" = "image_sha256"): Set<string> {
  const named = new Set<string>();
  const dir = joinPath(joinPath(courierDir, base), RULE_TICKETS_DIR);
  let entries: Deno.DirEntry[] = [];
  try { entries = [...Deno.readDirSync(dir)]; } catch { return named; }
  for (const e of entries) {
    if (!e.isFile) continue;
    const p = joinPath(dir, e.name);
    try {
      const st = Deno.statSync(p);
      const young = now - (st.mtime?.getTime() ?? now) < FROZEN_KEEP_MS;
      let live = false;
      if (/^[0-9a-f]{64}\.json$/.test(e.name) && st.size <= 4000) {
        let o: Record<string, unknown> | null = null;
        try { const x = JSON.parse(Deno.readTextFileSync(p)); if (x && typeof x === "object" && !Array.isArray(x)) o = x; } catch { /* not a ticket: goes after the wait */ }
        const sha = o?.[field];
        if (o && typeof sha === "string" && IMAGE_SHA_RE.test(sha)) {
          live = young || waiting(String(o.project ?? ""), String(o.name ?? ""));
          if (live) named.add(sha);
        }
      }
      // A ticket whose request has gone, a stray temp file, or anything that is not a ticket: after the same wait.
      if (!live && !young) Deno.removeSync(p);
    } catch { /* next time */ }
  }
  return named;
}

/** A request's file name, as the outbox and every courier accept one (prompit_outbox.ts OUTBOX_NAME_RE; pinned by a test). */
const TICKET_REQUEST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/;

/** Clear the frozen images nothing waits for any more, and the tickets that are done (v12.54): what an approval and a
 *  ticket both do on their way, so the courier's folder never grows. `projects` is PROMPIT's own registry, name to
 *  folder: a ticket's request is looked for in the outbox of the project it names, pending or being sent. */
export function sweepCourierImages(courierDir: string, projects: Record<string, string>, now = Date.now()): number {
  const outboxes = Object.values(projects).map((p) => joinPath(p, "outbox"));
  const named = frozenStillNamed(outboxes);
  const waiting = (project: string, name: string): boolean => {
    if (!TICKET_REQUEST_NAME_RE.test(name)) return false;
    const hit = Object.entries(projects).find(([n]) => n.slice(0, RULE_PROJECT_MAX) === project);
    if (!hit) return false;
    const outbox = joinPath(hit[1], "outbox");
    for (const p of [joinPath(outbox, name), joinPath(joinPath(outbox, "approved"), `${name}.sending`)]) {
      try { if (Deno.lstatSync(p).isFile) return true; } catch { /* not there */ }
    }
    return false;
  };
  for (const sha of liveRuleTickets(courierDir, waiting, now)) named.add(sha);
  // v12.85: and the frozen videos, by the same rule: kept while an approved request names one, or (8 December 2026) a
  // ticket whose request still waits, cleared an hour after.
  const videos = frozenVideosStillNamed(outboxes);
  for (const sha of liveRuleTickets(courierDir, waiting, now, OUTBOX_VIDEOS_DIR, "video_sha256")) videos.add(sha);
  return sweepFrozenImages(courierDir, named, now) + sweepFrozenVideos(courierDir, videos, now);
}

/** Whether the courier installed in `courierDir` knows a ticket (v12.54): its images.ts has the reader. One installed
 *  before then skips every pending request that names an image, so nothing is lost with it; but PROMPIT must not tell a
 *  model "it goes out shortly" for a request that will sit in OUTBOX, so it asks first. The file is the courier's CODE,
 *  which PROMPIT itself installed; never its settings and never its secrets. */
export function courierKnowsTickets(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes("export async function ruleImage(");
  } catch { return false; }
}

/* ---- v12.85: one video out -------------------------------------------------------------------------------------------
 *
 * PROMPIT makes short videos now (WebM files in a project), and the operator asked for them to go out through Discord,
 * Telegram and email, safety, sandboxing and monitoring first. So a video goes out the way an image does:
 *
 *   - A request may name ONE video (`video`, a .webm path in its project) instead of an image; never both.
 *   - Only through a connector the operator ticked Videos for (DEPLOY), which every install starts with off.
 *   - It waits for a person in OUTBOX unless its reply goes without approval. Until 8 December 2026 it always waited;
 *     the operator then asked for every outbound file to go where its reply goes. Where it does, PROMPIT reads the whole file
 *     through the reader (in pieces), freezes those bytes and writes a ticket for exactly that request, as for an image
 *     (writeVideoTicket); the courier sends it only with that ticket (courier/images.ts ruledVideo).
 *   - What the operator approves is the file OUTBOX listed, by the hash of its bytes; THOSE bytes are frozen in the
 *     courier's own folder (outbox-videos/<sha256>.webm), and the courier sends that copy after checking it all again.
 *     It never opens a project for a video.
 *   - The file is read through safeTarget, after the project's read rules: a plain file and no link, named .webm, a WebM
 *     by its own first bytes, VIDEO_OUT_MAX_BYTES at most. What each connector takes (VIDEO_CAP_BYTES) is said before
 *     anyone approves a file that the send would only refuse.
 *
 * The hash here is PROMPIT's own SHA-256 (prompit_core.ts sha256HexBytes), the one every image approval uses, because the
 * OUTBOX list and the approval are synchronous. The courier hashes the frozen file again with crypto.subtle before each
 * send; a test holds the two equal. */

/** The largest video read for a request: the most any connector takes (courier/images.ts VIDEO_MAX_BYTES; pinned). */
export const VIDEO_OUT_MAX_BYTES = 50 * 1024 * 1024;
/** What each connector sends at most (courier/images.ts TELEGRAM_, DISCORD_ and EMAIL_VIDEO_MAX_BYTES; pinned by a test):
 *  a Telegram bot's limit, Discord's for one file, and what keeps a whole email under 25 MB once it is in base64. */
export const VIDEO_CAP_BYTES = { telegram: 50 * 1024 * 1024, discord: 20 * 1024 * 1024, email: 18 * 1024 * 1024 } as const;
/** Videos one connector sends in a day at most; the courier counts them (courier/images.ts VIDEOS_PER_DAY; pinned). */
export const VIDEOS_PER_DAY = 10;
/** How far into a file its WebM header is looked for (courier/images.ts WEBM_HEAD_BYTES; pinned). */
export const WEBM_HEAD_BYTES = 64;

/** Whether a file is a WebM by its first bytes (courier/images.ts isWebm; the two are held equal by a test): the EBML magic
 *  1A 45 DF A3, and the DocType "webm" or "matroska" in the first WEBM_HEAD_BYTES (a WebM is a Matroska file, and some
 *  writers give a .webm that DocType). Never by its name. */
export function isWebm(b: Uint8Array): boolean {
  if (b.length < 4 || b[0] !== 0x1a || b[1] !== 0x45 || b[2] !== 0xdf || b[3] !== 0xa3) return false;
  const head = String.fromCharCode(...b.subarray(4, Math.min(b.length, WEBM_HEAD_BYTES)));
  return head.includes("webm") || head.includes("matroska");
}

/** The path a request gives for its video: an image's path rules (requestImagePath), and a name ending in .webm (or, the
 *  media plan's Wave 1, .mp4). "" when it names none; null when what it names is not one PROMPIT will read. */
export function requestVideoPath(v: unknown): string | null {
  const rel = requestImagePath(v);
  if (rel === null || rel === "") return rel;
  return /\.(webm|mp4)$/i.test(rel) ? rel : null;
}

/** The media plan's Wave 1: whether a video a request names is an .mp4, by its name (its bytes must then be an MP4:
 *  MP4_MEDIA). It goes the way a .webm does (the operator, 11 December 2026: "Same as .webm"). */
export function isMp4Rel(rel: string): boolean {
  return /\.mp4$/i.test(rel);
}

export interface OutVideo { rel: string; bytes: Uint8Array; sha256: string }

/** Next version ("Prop: Record a page as a GIF"): the page a request names for PROMPIT to record as a GIF: an image's path
 *  rules (requestImagePath), and a name ending in .html or .htm. "" when it names none; null when what it names is not one
 *  PROMPIT will record. */
export function requestGifPath(v: unknown): string | null {
  const rel = requestImagePath(v);
  if (rel === null || rel === "") return rel;
  return /\.html?$/i.test(rel) ? rel : null;
}

/** The video a request names, read from the project. `fenced` is the project's own read rules, asked BEFORE anything is
 *  opened, as for an image (readOutImage): a file a model may not read is not one it may send. Then the name, safeTarget
 *  (inside the project, no link out of it), a plain file that is no link, its size before a byte is read, and its bytes,
 *  read through the handle that was opened and only if that is the very file lstat saw: a link swapped in between would be
 *  followed by the open, and is refused instead. A file that grew while it was read is refused too. */
export function readOutVideo(root: string, rel: string, fenced: (rel: string) => string | null): OutVideo | { error: string } {
  return readOutMedia(root, rel, fenced, videoMediaFor(rel));
}

/** What one kind of large file sent from a request is (a video; a speech file, prompit_outfiles.ts WAV_MEDIA): its name,
 *  its first bytes, its cap, and the words for each. readOutVideo, listOutVideo and listOutVideoWith are these, for WebM.
 *  `headOk` is given the first bytes (at least the reader digest's 64, or the whole file) and the file's whole size. */
export interface OutMedia { nameRe: RegExp; nameWords: string; headOk: (b: Uint8Array, size: number) => boolean; headWords: string; max: number; capWords: string }
export const WEBM_MEDIA: OutMedia = {
  nameRe: /\.webm$/i, nameWords: "its name does not end in .webm", headOk: (b) => isWebm(b),
  headWords: "it is not a WebM video (by its content, whatever its name)", max: VIDEO_OUT_MAX_BYTES, capWords: "a video",
};
/** The media plan's Wave 1: an .mp4, by its own first bytes (an ftyp box naming a known brand, within the reader digest's
 *  64 bytes), under the same cap. */
export const MP4_MEDIA: OutMedia = {
  nameRe: /\.mp4$/i, nameWords: "its name does not end in .mp4", headOk: (b) => isMp4(b),
  headWords: "it is not an MP4 video (by its content, whatever its name)", max: VIDEO_OUT_MAX_BYTES, capWords: "a video",
};
/** Which video a name is: an .mp4 is MP4_MEDIA, anything else WEBM_MEDIA (whose name check then refuses it). */
export function videoMediaFor(rel: string): OutMedia {
  return isMp4Rel(rel) ? MP4_MEDIA : WEBM_MEDIA;
}

/** readOutVideo's read, for any OutMedia: the read rules, the name, inside the project, a plain file and no link, the size
 *  before a byte is read, the very file lstat saw, read to its end, then its first bytes. */
export function readOutMedia(root: string, rel: string, fenced: (rel: string) => string | null, m: OutMedia): OutVideo | { error: string } {
  const why = fenced(rel);
  if (why) return { error: why };
  if (!m.nameRe.test(rel)) return { error: m.nameWords };
  const abs = safeTarget(root, rel);
  if (!abs) return { error: "it is not a file inside this project" };
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(abs); } catch { return { error: "it is not there" }; }
  if (st.isSymlink || !st.isFile) return { error: "it is not a plain file" };
  if (st.size === 0) return { error: "it is empty" };
  if (st.size > m.max) return { error: `it is ${mbOf(st.size)}; ${m.capWords} may be ${mbOf(m.max)} at most` };
  let bytes: Uint8Array;
  let f: Deno.FsFile | null = null;
  try {
    f = Deno.openSync(abs, { read: true });
    const o = f.statSync();
    // The inode where the system gives one; else the size and the time, which a link to another file would not share.
    const same = o.isFile && (st.ino !== null && o.ino !== null ? o.ino === st.ino && o.dev === st.dev : o.size === st.size && o.mtime?.getTime() === st.mtime?.getTime());
    if (!same) return { error: "it changed while it was read" };
    bytes = new Uint8Array(st.size);
    let at = 0;
    while (at < bytes.length) {
      const n = f.readSync(bytes.subarray(at));
      if (n === null) break;
      at += n;
    }
    if (at !== bytes.length || f.readSync(new Uint8Array(1)) !== null) return { error: "it changed while it was read" };
  } catch (e) { return { error: `it could not be read (${(e as Error).name})` }; }
  finally { try { f?.close(); } catch { /* closed already */ } }
  if (!m.headOk(bytes, bytes.length)) return { error: m.headWords };
  const sha256 = sha256HexBytes(bytes);
  rememberListedVideo(abs, st, sha256);
  return { rel, bytes, sha256 };
}

/** v12.85 (review, 31 October 2026): what OUTBOX's list knows of a video it has read, by the file's identity (its path,
 *  device, inode, size and modification time), so a list does not read and hash every video again on each refresh: 50 MB
 *  took over half a second on the server's one thread, and every write under outbox/ lists again. Written by every full
 *  read (readOutVideo), so an approval that read new bytes corrects it. Never used to approve: an approval reads the
 *  bytes again and needs their hash to be the one the operator was shown.
 *
 *  Only a file last written more than LISTED_VIDEO_SETTLE_MS ago is kept or looked up (review): where the system gives
 *  no inode (Windows) or keeps times coarsely (2 s on FAT), a file rewritten at once with the same length could carry the
 *  same identity; written that long after, it cannot. */
const listedVideos = new Map<string, string>();
const LISTED_VIDEOS_MAX = 64;
export const LISTED_VIDEO_SETTLE_MS = 3_000;
function settledVideo(st: Deno.FileInfo, now = Date.now()): boolean {
  const m = st.mtime?.getTime();
  return m !== undefined && Number.isFinite(m) && now - m > LISTED_VIDEO_SETTLE_MS;
}
function videoIdentity(abs: string, st: Deno.FileInfo): string {
  return `${abs}\u0000${st.dev ?? ""}\u0000${st.ino ?? ""}\u0000${st.size}\u0000${st.mtime?.getTime() ?? ""}`;
}
function rememberListedVideo(abs: string, st: Deno.FileInfo, sha256: string): void {
  if (!settledVideo(st)) return;
  if (listedVideos.size >= LISTED_VIDEOS_MAX) listedVideos.clear();
  listedVideos.set(videoIdentity(abs, st), sha256);
}

/** The video a request names, as OUTBOX lists it: readOutVideo's checks in its order (the read rules, the name, inside the
 *  project, a plain file and no link, not empty, within the cap), then its size and hash, from what a full read of the
 *  same file in the same state found, else by a full read. */
export function listOutVideo(root: string, rel: string, fenced: (rel: string) => string | null): { rel: string; size: number; sha256: string } | { error: string } {
  const why = fenced(rel);
  if (why) return { error: why };
  if (!videoMediaFor(rel).nameRe.test(rel)) return { error: videoMediaFor(rel).nameWords };
  const abs = safeTarget(root, rel);
  if (!abs) return { error: "it is not a file inside this project" };
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(abs); } catch { return { error: "it is not there" }; }
  if (st.isSymlink || !st.isFile) return { error: "it is not a plain file" };
  if (st.size === 0) return { error: "it is empty" };
  if (st.size > VIDEO_OUT_MAX_BYTES) return { error: `it is ${mbOf(st.size)}; a video may be ${mbOf(VIDEO_OUT_MAX_BYTES)} at most` };
  const known = settledVideo(st) ? listedVideos.get(videoIdentity(abs, st)) : undefined;
  if (known) return { rel, size: st.size, sha256: known };
  const got = readOutVideo(root, rel, () => null);
  return "error" in got ? got : { rel, size: got.bytes.length, sha256: got.sha256 };
}

/** The video a request names, checked through `digest` (next version: the outbox's pictures and videos): the reader
 *  answers its size, SHA-256 and first bytes, and its content never crosses into PROMPIT's process. The caller has judged
 *  the project's read rules, as for readOutImageWith. Then listOutVideo's checks in its order and its words, which read
 *  no content; then the same cache, so a settled, unchanged video it knows starts no reader; else `digest(abs)`, and on
 *  its answer: the size lstat saw, a WebM by its first bytes, and the same file still there. `digest` gives the reader's
 *  failures in readOutVideo's words. */
export async function listOutVideoWith(
  root: string,
  rel: string,
  digest: (abs: string) => Promise<{ size: number; sha256: string; head: Uint8Array } | { error: string }>,
): Promise<{ rel: string; size: number; sha256: string } | { error: string }> {
  return await listOutMediaWith(root, rel, digest, videoMediaFor(rel));
}

/** listOutVideoWith's check, for any OutMedia. */
export async function listOutMediaWith(
  root: string,
  rel: string,
  digest: (abs: string) => Promise<{ size: number; sha256: string; head: Uint8Array } | { error: string }>,
  m: OutMedia,
): Promise<{ rel: string; size: number; sha256: string } | { error: string }> {
  if (!m.nameRe.test(rel)) return { error: m.nameWords };
  const abs = safeTarget(root, rel);
  if (!abs) return { error: "it is not a file inside this project" };
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(abs); } catch { return { error: "it is not there" }; }
  if (st.isSymlink || !st.isFile) return { error: "it is not a plain file" };
  if (st.size === 0) return { error: "it is empty" };
  if (st.size > m.max) return { error: `it is ${mbOf(st.size)}; ${m.capWords} may be ${mbOf(m.max)} at most` };
  const known = settledVideo(st) ? listedVideos.get(videoIdentity(abs, st)) : undefined;
  if (known) return { rel, size: st.size, sha256: known };
  const got = await digest(abs);
  if ("error" in got) return got;
  if (got.size !== st.size) return { error: "it changed while it was read" };
  if (!m.headOk(got.head, got.size)) return { error: m.headWords };
  let after: Deno.FileInfo;
  try { after = Deno.lstatSync(abs); } catch { return { error: "it changed while it was read" }; }
  if (after.isSymlink || !after.isFile || videoIdentity(abs, after) !== videoIdentity(abs, st)) return { error: "it changed while it was read" };
  rememberListedVideo(abs, st, got.sha256);
  return { rel, size: got.size, sha256: got.sha256 };
}

/** For the test suite only: what the list remembers, forgotten. */
export function forgetListedVideosForTest(): void { listedVideos.clear(); }

/** Where an approved request's video is frozen, in the courier's own folder (courier/images.ts OUTBOX_VIDEOS_DIR; pinned). */
export const OUTBOX_VIDEOS_DIR = "outbox-videos";

/** Freeze the bytes the operator approved: <courier>/outbox-videos/<sha256>.webm (or .mp4, by the bytes themselves),
 *  written once (the name IS the content, so one already there is the same video), as freezeImage freezes a picture. */
export function freezeVideo(courierDir: string, video: OutVideo): { ok: true } | { ok: false; error: string } {
  if (!IMAGE_SHA_RE.test(video.sha256)) return { ok: false, error: "the video has no hash to be kept under" };
  const dir = joinPath(courierDir, OUTBOX_VIDEOS_DIR);
  const dst = joinPath(dir, `${video.sha256}.${isMp4(video.bytes) ? "mp4" : "webm"}`);
  try {
    Deno.mkdirSync(dir, { recursive: true });
    try {
      const st = Deno.lstatSync(dst);
      if (st.isFile && !st.isSymlink && st.size === video.bytes.length) return { ok: true };
      Deno.removeSync(dst);   // not the file its name says: replaced
    } catch { /* not there yet */ }
    const tmp = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try { Deno.writeFileSync(tmp, video.bytes); Deno.renameSync(tmp, dst); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return { ok: true };
  } catch (e) { return { ok: false, error: `the video could not be kept for the courier (${(e as Error).name})` }; }
}

/** The hashes of every video a request still waiting to be sent names: the approved requests (and the ones being sent) in
 *  these outbox folders, as frozenStillNamed finds the images. */
export function frozenVideosStillNamed(outboxes: string[]): Set<string> {
  const named = new Set<string>();
  for (const outbox of outboxes) {
    const dir = joinPath(outbox, "approved");
    let entries: Deno.DirEntry[] = [];
    try { entries = [...Deno.readDirSync(dir)]; } catch { continue; }
    for (const e of entries) {
      if (!e.isFile || !/\.json(\.sending|\.claiming)?$/.test(e.name)) continue;
      try {
        const p = joinPath(dir, e.name);
        if (Deno.statSync(p).size > 200_000) continue;
        const o = JSON.parse(Deno.readTextFileSync(p));
        if (o && typeof o === "object" && typeof o.video_sha256 === "string" && IMAGE_SHA_RE.test(o.video_sha256)) named.add(o.video_sha256);
      } catch { /* not a request */ }
    }
  }
  return named;
}

/** Clear the frozen videos no waiting request names once they are older than FROZEN_KEEP_MS, and anything else left in
 *  that folder after the same wait. sweepCourierImages calls it, so every approval clears what is done. */
export function sweepFrozenVideos(courierDir: string, named: Set<string>, now = Date.now()): number {
  const dir = joinPath(courierDir, OUTBOX_VIDEOS_DIR);
  let n = 0;
  let entries: Deno.DirEntry[] = [];
  try { entries = [...Deno.readDirSync(dir)]; } catch { return 0; }
  for (const e of entries) {
    if (!e.isFile) continue;
    const m = /^([0-9a-f]{64})\.(?:webm|mp4)$/.exec(e.name);
    const p = joinPath(dir, e.name);
    try {
      const age = now - (Deno.statSync(p).mtime?.getTime() ?? now);
      if (age < FROZEN_KEEP_MS || (m && named.has(m[1]))) continue;
      Deno.removeSync(p);
      n++;
    } catch { /* next time */ }
  }
  return n;
}

/** Whether the courier installed in `courierDir` knows a video (v12.85): its images.ts has the check. One installed before
 *  reads an approved request, knows nothing of its video, and would send the TEXT without it, saying nothing; what is
 *  approved is what goes, so PROMPIT asks first. The file is the courier's CODE, never its settings or its secrets. */
export function courierKnowsVideos(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes("export async function approvedVideo(");
  } catch { return false; }
}

/** Whether the courier installed in `courierDir` sends an .mp4 (the media plan's Wave 1): its images.ts has MP4_MIME. The
 *  file is the courier's CODE, never its settings or its secrets. */
export function courierKnowsMp4(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes('export const MP4_MIME = "video/mp4";');
  } catch { return false; }
}

/** Where the tickets for videos that go by the operator's rule are kept, under OUTBOX_VIDEOS_DIR (courier/images.ts
 *  VIDEO_TICKETS_DIR; pinned by a test). */
export const VIDEO_TICKETS_DIR = RULE_TICKETS_DIR;

/** The file name of the ticket for one request's video (courier/images.ts videoTicketName; the two are held equal by a
 *  test): an image ticket's name made from "video" and the same three parts, so neither can stand for the other. */
export function videoTicketName(project: string, name: string, requestSha: string): string {
  return sha256HexBytes(new TextEncoder().encode(`video\n${project.slice(0, RULE_PROJECT_MAX)}\n${name}\n${requestSha}`)) + ".json";
}

/** Let the request `name` of `project`, whose bytes are `request`, go out with `video` by the operator's rule (8 December
 *  2026), as writeRuleTicket does for an image: freeze the video's bytes where the courier sends them from, then write the
 *  ticket. The video first, so a ticket never names bytes that are not there. */
export function writeVideoTicket(courierDir: string, t: { project: string; name: string; request: Uint8Array; video: OutVideo }, now = Date.now()): { ok: true } | { ok: false; error: string } {
  // The media plan's Wave 1: a courier from before it looks for a .webm only, and would leave this request waiting.
  if (isMp4(t.video.bytes) && !courierKnowsMp4(courierDir)) return { ok: false, error: "the courier's code is older than this PROMPIT's and cannot send an .mp4: press update code under DEPLOY, Courier" };
  const kept = freezeVideo(courierDir, t.video);
  if (!kept.ok) return kept;
  const requestSha = sha256HexBytes(t.request);
  const dir = joinPath(joinPath(courierDir, OUTBOX_VIDEOS_DIR), VIDEO_TICKETS_DIR);
  const dst = joinPath(dir, videoTicketName(t.project, t.name, requestSha));
  const body = JSON.stringify({
    v: 1, project: t.project.slice(0, RULE_PROJECT_MAX), name: t.name, request_sha256: requestSha,
    video_sha256: t.video.sha256, video_bytes: t.video.bytes.length, at: new Date(now).toISOString(),
  }, null, 2) + "\n";
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const tmp = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try { Deno.writeTextFileSync(tmp, body); Deno.renameSync(tmp, dst); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return { ok: true };
  } catch (e) { return { ok: false, error: `the video's ticket could not be kept for the courier (${(e as Error).name})` }; }
}

/** Whether PROMPIT's ticket for exactly this request's video is in the courier's folder, as hasRuleTicket asks for an
 *  image: what OUTBOX asks before it says a request with a video "goes out by itself". */
export function hasVideoTicket(courierDir: string, project: string, name: string, request: Uint8Array): boolean {
  try {
    const p = joinPath(joinPath(joinPath(courierDir, OUTBOX_VIDEOS_DIR), VIDEO_TICKETS_DIR), videoTicketName(project, name, sha256HexBytes(request)));
    const st = Deno.lstatSync(p);
    return st.isFile && !st.isSymlink;
  } catch { return false; }
}

/** Whether the courier installed in `courierDir` sends every kind of file where its reply goes (8 December 2026): its
 *  images.ts has ruledVideo. One installed before still asks for `images_auto` before it sends a picture by the rule,
 *  never sends a video by one, and refuses a page by one, so for those PROMPIT writes no ticket and the request waits in
 *  OUTBOX: a model is never told "it goes out shortly" for a request that would sit there. The file is the courier's
 *  CODE, never its settings or its secrets. */
export function courierFollowsReplies(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes("export async function ruledVideo(");
  } catch { return false; }
}

/** Everything an approval does to keep a video for the courier (OUTBOX's decision endpoint calls it): the courier is
 *  there, its code knows a video, what nothing waits for any more is cleared on the way, and the approved bytes are frozen.
 *  Why not, in words for the operator, otherwise; then nothing is approved. */
export function keepVideoForCourier(courierDir: string, video: OutVideo, projects: Record<string, string>): { ok: true } | { ok: false; error: string } {
  if (!courierDir || !isDir(courierDir)) return { ok: false, error: "the courier is not installed, so there is nowhere to keep the video for it (DEPLOY, Courier)" };
  if (!courierKnowsVideos(courierDir)) return { ok: false, error: "the courier's code is older than this PROMPIT's and would send this without its video. Press update code first (DEPLOY, Courier), then approve" };
  // The media plan's Wave 1: a courier from before it looks for a .webm only, and would refuse this as gone.
  if (isMp4(video.bytes) && !courierKnowsMp4(courierDir)) return { ok: false, error: "the courier's code is older than this PROMPIT's and cannot send an .mp4. Press update code first (DEPLOY, Courier), then approve" };
  try { sweepCourierImages(courierDir, projects); } catch { /* a sweep that fails keeps files, never loses one */ }
  return freezeVideo(courierDir, video);
}
