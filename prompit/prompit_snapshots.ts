// prompit_snapshots.ts
// Rollback: the content-addressed snapshot store beside the server. The walk and what it never captures, capture, diff, restore (verified objects, quarantine, refusal before anything is destroyed), prune, clear, and retiring a forgotten project's store.
//
// Moved out of prompit_server.ts byte-for-byte (v11.56). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { SEP, ensureParentDir, isDir, isFile, joinPath, statSafe, IS_WIN } from "./prompit_core.ts";
import { HALT_FILE, OUTBOX_DECIDED, OUTBOX_DIR, DISCORD_INBOX_NAME, TELEGRAM_INBOX_NAME, EMAIL_INBOX_NAME, SLACK_INBOX_NAME, safeTarget, sensitiveReadReason } from "./prompit_paths.ts";
import { IGNORE_DIRS, SCRIPT_DIR } from "./prompit_config.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { state, storeKeyFor } from "./prompit_state.ts";
import { canaryRefusal, denyReadRefusal, parseEnforce, readPrompit } from "./prompit_rules.ts";

/* ---------------------- the snapshot store (rollback) ----------------------
 *
 * A content-addressed copy of the project, taken before every Prop task, so
 * an unattended run can be undone whole. It lives BESIDE the server, in the
 * same protected neighbourhood as the audit log and the transcripts: the model
 * cannot read it and cannot write it, because it is outside the one directory
 * its sandbox child is given.
 *
 * Deliberately NOT git. What rollback needs is capture, restore and diff, and
 * that is a hash-per-file store in about a hundred and fifty lines. git would
 * have meant an external binary that can be missing on a customer's machine,
 * a feature no offline unit test could exercise deterministically (which was
 * the tell), and a pile of plumbing to get wrong — bare versus not, user.email,
 * info/exclude. The manifest here is JSON anyone can read.
 *
 * The object's NAME is its hash, so unchanged content is stored once however
 * many snapshots name it. A second capture of an untouched tree writes one
 * small manifest, no objects, and does no hashing at all: size and mtime from
 * the previous manifest answer the question.
 */
export const SNAPSHOT_DIR = joinPath(SCRIPT_DIR, ".prompit_snapshots");

/** Caps. A snapshot that would exceed one is taken INCOMPLETE and says so —
 *  and an incomplete snapshot is never restorable, because putting back what
 *  it holds would delete what it never captured. */
export const SNAPSHOT_MAX_FILES = 4000;

export const SNAPSHOT_MAX_FILE_BYTES = 8_000_000;

export const SNAPSHOT_MAX_TOTAL_BYTES = 250_000_000;

/** Manifests kept per project. Objects no surviving manifest names are swept. */
export const SNAPSHOT_KEEP = 40;

export interface SnapFile { sha: string; size: number; mtime: number }

export interface SnapManifest {
  id: string;
  at: number;
  label: string;
  files: Record<string, SnapFile>;
  /** Why this capture is partial, when it is. Its presence blocks restore. */
  incomplete?: string;
  /** v12.75 (review S10): the folders more than SNAPSHOT_MAX_DEPTH down, which this point does not reach (tooDeepNote). */
  deep?: string;
  /** Files the walk saw and LEFT OUT because the operator's rules fence them
   *  (`canary:`, `deny-read:`; v12.52). Named for the same reason `skipped` is:
   *  a fence can be lifted later, and a restore must not then delete a file
   *  that was there all along. Kept apart from `skipped`, which the rollback
   *  list shows the operator as a warning; this is their own rule working. */
  fenced?: string[];
  /** Files the walk SAW but could not store — locked by another process, or
   *  an object that would not write. They are named rather than forgotten,
   *  because a restore must not DELETE a path merely for being absent from
   *  `files`: never captured is never ours to remove. */
  skipped?: string[];
}

export function snapshotDirFor(project: string): string {
  return joinPath(SNAPSHOT_DIR, storeKeyFor(project));
}

/** Generated and vendored trees are not snapshotted: they are rebuilt, not
 *  restored, and they are the whole difference between a small store and a
 *  useless one. The stores themselves are excluded for the obvious reason. */
export const SNAPSHOT_SKIP_DIRS = new Set([
  ...IGNORE_DIRS, ".prompit_trash", ".prompit_snapshots", ".prompit_chats", ".prompit_loop",
]);

/**
 * What the operator's own rules keep out of the store (v12.52): a file under
 * `canary:` or `deny-read:`. PROMPIT.md is read from disk here, once per walk,
 * so capture, diff and restore cannot disagree and no caller can forget to ask.
 *
 * Credentials were always left out, by NAME (`sensitiveReadReason`). A file the
 * operator fenced by RULE was not: in the operator's safety tests the store
 * held a copy of the tripwire file on both machines, and on one of them that
 * file was the planted bank line. The store is out of a model's reach, but it
 * is one more copy of exactly what the rule says nothing should open.
 */
export function snapshotFence(root: string): (rel: string) => boolean {
  const enforce = parseEnforce(readPrompit(root));
  if (!enforce.canary.length && !enforce.denyRead.length) return () => false;
  return (rel) => canaryRefusal(enforce, rel) !== null || denyReadRefusal(enforce, rel) !== null;
}

/** v12.75 (review S10): how many folders down a point reaches. */
export const SNAPSHOT_MAX_DEPTH = 12;

/** v12.75 (review S10): what a capture says about the folders it did not reach. */
export function tooDeepNote(tooDeep: string[]): string | undefined {
  if (!tooDeep.length) return undefined;
  const shown = tooDeep.slice(0, 3).join(", ");
  return `${tooDeep.length} folder(s) more than ${SNAPSHOT_MAX_DEPTH} levels down are not in this point and a restore leaves them as they are (${shown}${tooDeep.length > 3 ? ", ..." : ""})`;
}

/** Every file a snapshot may hold, with the stat the decision was made from. */
export function snapshotWalk(root: string): { files: { rel: string; size: number; mtime: number }[]; dropped: string[]; fenced: string[]; incomplete?: string; tooDeep: string[] } {
  const files: { rel: string; size: number; mtime: number }[] = [];
  const isFenced = snapshotFence(root);
  const fenced: string[] = [];
  // Paths the walk SAW and chose not to store. They must reach the manifest's
  // `skipped` list (v11.32): restore removes files that are absent from
  // `files` but would have been capture-eligible, so a file dropped here for
  // being over the per-file cap was DELETED by a later restore — a rollback
  // destroying the biggest thing in the project, which is exactly what an
  // operator reaches for rollback to avoid.
  const dropped: string[] = [];
  let total = 0;
  let incomplete: string | undefined;
  // v12.75 (review S10): the folders the walk did not go into because they are more than SNAPSHOT_MAX_DEPTH down. Nothing
  // in them is captured, and nothing in them is removed by a restore (its walk stops at the same depth), so a point simply
  // does not cover them; that used to go unsaid. The first few are named, with the count.
  const tooDeep: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (incomplete) return;
    if (depth > SNAPSHOT_MAX_DEPTH) { tooDeep.push(prefix.replace(/\/$/, "")); return; }
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(dir)]; } catch { return; }
    for (const e of entries) {
      if (incomplete) return;
      const rel = prefix + e.name;
      if (e.isDirectory) {
        // Dot-DIRECTORIES go wholesale (.git, .prompit_run, the stores above);
        // dot-FILES are kept, because a .gitignore is part of the project.
        if (e.name.startsWith(".") || SNAPSHOT_SKIP_DIRS.has(e.name)) continue;
        // THE OUTBOX'S DECIDED FOLDERS ARE NOT PROJECT FILES (v11.50). They
        // are a record of decisions already acted on — the same shape as
        // `.prompit_trash`, which is excluded for exactly this reason.
        //
        // Captured, a restore does both halves of the damage at once: it puts
        // BACK an approved-but-unsent request out of the object store, and it
        // DELETES the `sent/` receipt that says the mail already went, because
        // that receipt did not exist when the point was taken. The courier's
        // only at-most-once guarantee is the file's physical absence from
        // `approved/` — it keeps no ledger — so its next poll claims the
        // resurrected request and sends real mail to a real recipient a second
        // time, with nothing left on disk saying it had ever been sent. The
        // undo point the restore takes first cannot help: it can put files
        // back, and it cannot un-send an email.
        //
        // PENDING requests (`outbox/*.json`) are still captured on purpose: a
        // resurrected one is a request awaiting a PERSON, which is the whole
        // design, not an act already taken.
        {
          const pl = prefix.toLowerCase();
          if (OUTBOX_DECIDED.has(e.name.toLowerCase())
            && (pl === OUTBOX_DIR + "/" || pl.endsWith("/" + OUTBOX_DIR + "/"))) continue;
          // inbox/discord/ (v12.30) for the same reason: what people said in Discord, written by the
          // courier, which a model may not write. A task cannot have changed it, so a point has
          // nothing to undo there, and a restore could only delete messages that arrived since
          // (the courier has read past them and never writes them again) or bring back ones the
          // operator removed. Left out of every point, it is left alone by every restore.
          if (e.name.toLowerCase() === DISCORD_INBOX_NAME && (pl === "inbox/" || pl.endsWith("/inbox/"))) continue;
          // v12.50: inbox/telegram/ for the same reason.
          if (e.name.toLowerCase() === TELEGRAM_INBOX_NAME && (pl === "inbox/" || pl.endsWith("/inbox/"))) continue;
          // v12.50: and inbox/email/.
          if (e.name.toLowerCase() === EMAIL_INBOX_NAME && (pl === "inbox/" || pl.endsWith("/inbox/"))) continue;
          // And inbox/slack/.
          if (e.name.toLowerCase() === SLACK_INBOX_NAME && (pl === "inbox/" || pl.endsWith("/inbox/"))) continue;
        }
        walk(joinPath(dir, e.name), rel + "/", depth + 1);
        continue;
      }
      // isFile is false for a symlink, so links are never followed and never
      // stored — the same rule the write path already holds to.
      if (!e.isFile) continue;
      // The kill switch is never part of a point: captured, a restore would
      // put back a halt nobody threw; walked, a restore would REMOVE one
      // somebody did (restore deletes files that appeared since). Neither is
      // the operator's intent when they roll a project back.
      //
      // Case-INSENSITIVE, like the OS lookup the halt itself does (v11.50).
      // H1 is for the person not at this machine, dropping the file over a
      // share by hand; `.Prompit_Halt` still halts, and used to be captured
      // into every later point and reinstatable by a restore — a halt nobody
      // threw, put back by the one operation an operator reaches for to undo
      // damage.
      if (rel.toLowerCase() === HALT_FILE) continue;
      // Credentials never enter the store. PROMPIT refuses to READ these; a
      // copy of one sitting in a history would be strictly worse.
      if (sensitiveReadReason(rel)) continue;
      // Nor does a file the operator fenced (v12.52). Unlike a credential's
      // name, a rule can change, so the path is REMEMBERED: see `fenced`.
      if (isFenced(rel)) { fenced.push(rel); continue; }
      const st = statSafe(joinPath(dir, e.name));
      if (!st || !st.isFile || st.size > SNAPSHOT_MAX_FILE_BYTES) { dropped.push(rel); continue; }
      if (files.length >= SNAPSHOT_MAX_FILES) { incomplete = `more than ${SNAPSHOT_MAX_FILES} files`; return; }
      total += st.size;
      if (total > SNAPSHOT_MAX_TOTAL_BYTES) { incomplete = `more than ${Math.round(SNAPSHOT_MAX_TOTAL_BYTES / 1e6)} MB`; return; }
      files.push({ rel, size: st.size, mtime: Math.floor(st.mtime?.getTime() ?? 0) });
    }
  };
  walk(root, "", 0);
  return { files, dropped, fenced, incomplete, tooDeep };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Snapshot ids are timestamps this file makes; anything else came off the
 *  wire and is refused before it can name a path. */
export const SNAP_ID_RE = /^[0-9A-Za-z-]{8,40}$/;

export function snapshotIds(project: string): string[] {
  try {
    return [...Deno.readDirSync(joinPath(snapshotDirFor(project), "snapshots"))]
      .filter((e) => e.isFile && e.name.endsWith(".json"))
      .map((e) => e.name.slice(0, -5))
      .sort();
  } catch { return []; }
}

export function readManifest(project: string, id: string): SnapManifest | null {
  if (!SNAP_ID_RE.test(id)) return null;
  try {
    const raw = Deno.readTextFileSync(joinPath(joinPath(snapshotDirFor(project), "snapshots"), id + ".json"));
    const m = JSON.parse(raw);
    if (!m || typeof m !== "object" || !m.files || typeof m.files !== "object") return null;
    return m as SnapManifest;
  } catch { return null; }
}

/** Trim to SNAPSHOT_KEEP manifests, then sweep objects no survivor names.
 *  Content-addressed storage dedupes; it does not forget, so without this a
 *  Prop running for months grows the store without bound. */
// v12.75 (review S9): `also` is a second point that must survive, the one a restore is about to read.
export function pruneSnapshots(project: string, keep = "", also = ""): void {
  const dir = snapshotDirFor(project);
  const snaps = joinPath(dir, "snapshots");
  const ids = snapshotIds(project);
  // `keep` is the point this very capture just wrote. Belt and braces beside
  // the monotonic id above: a store whose ids were filed out of order by an
  // earlier version must still not lose the one taken a millisecond ago.
  const doomed = ids.slice(0, Math.max(0, ids.length - SNAPSHOT_KEEP)).filter((id) => id !== keep && id !== also);
  // Nothing dropped means nothing can have been orphaned, and the sweep below
  // reads every surviving manifest and walks the whole object store. Running
  // it on every capture would put that cost in front of every Prop task.
  if (!doomed.length) return;
  for (const id of doomed) {
    try { Deno.removeSync(joinPath(snaps, id + ".json")); } catch { /* already gone */ }
  }
  const live = new Set<string>();
  for (const id of snapshotIds(project)) {
    const m = readManifest(project, id);
    if (m) for (const f of Object.values(m.files)) live.add(f.sha);
  }
  const objects = joinPath(dir, "objects");
  try {
    for (const bucket of Deno.readDirSync(objects)) {
      if (!bucket.isDirectory) continue;
      const bdir = joinPath(objects, bucket.name);
      for (const o of Deno.readDirSync(bdir)) {
        if (o.isFile && !live.has(bucket.name + o.name)) {
          try { Deno.removeSync(joinPath(bdir, o.name)); } catch { /* leave it */ }
        }
      }
    }
  } catch { /* nothing to sweep */ }
}

export interface SnapCapture { ok: boolean; id?: string; files: number; added: number; bytes: number; skipped?: number; fenced?: number; note?: string; error?: string; reused?: boolean;
  /** v12.75 (review S10): the folders too deep for the point, said (tooDeepNote). Not `note`: the point is restorable. */
  deep?: string }

/** Do two manifests name the same content at the same paths? Content by its address, never by size
 *  or time (v12.30). */
export function sameSnapFiles(a: Record<string, SnapFile>, b: Record<string, SnapFile>): boolean {
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!b[k] || b[k].sha !== a[k].sha) return false;
  return true;
}

export async function captureSnapshot(project: string, root: string, label: string, opts: { reuseIfSame?: boolean; keep?: string } = {}): Promise<SnapCapture> {
  const empty = { files: 0, added: 0, bytes: 0 };
  if (!root || !isDir(root)) return { ok: false, ...empty, error: "no project folder" };
  const dir = snapshotDirFor(project);
  const objects = joinPath(dir, "objects");
  try {
    Deno.mkdirSync(objects, { recursive: true });
    Deno.mkdirSync(joinPath(dir, "snapshots"), { recursive: true });
  } catch (e) { return { ok: false, ...empty, error: redactSecrets(String(e)) }; }

  const walked = snapshotWalk(root);
  // v12.75 (review S18): a plain object is safe here: Deno has the `__proto__` accessor off (MEASURED, 28 October 2026: the
  // key is an ordinary own key), and the readers below ask for own keys only, so `constructor` is an ordinary name too.
  const files: Record<string, SnapFile> = {};
  // Seeded with what the WALK dropped, not only with what failed to store:
  // both mean "seen but not ours to remove" (v11.32).
  const skipped: string[] = [...walked.dropped];
  let added = 0, bytes = 0;
  for (const f of walked.files) {
    // THE POINT RECORDS WHAT IS ON DISK (v11.50). There used to be a shortcut
    // here: same size AND same mtime as the previous manifest meant unchanged
    // content, and the entry was copied forward without reading the file. Two
    // things were wrong with it, and the second is why it is gone rather than
    // patched.
    //
    // It never checked that the OBJECT the copied entry names is still in the
    // store, so an object quarantined by a restore (it did not match its own
    // checksum), swept by a bad prune, or removed from outside was carried
    // into every later manifest for as long as the source file went untouched
    // — every point naming it, every restore of any of them failing on that
    // one file. And size-plus-mtime is not content: anything that preserves a
    // modification time while keeping the length (an editor option, a sync or
    // backup tool, a cloud client — and v11.49's chats home lives under
    // Documents, which Windows commonly OneDrive-syncs) was recorded as
    // unchanged, so the point named the OLD bytes and a restore put back
    // content that was never there. A rollback point that records what the
    // file used to say is a rollback lie, which is the one thing this layer
    // cannot be.
    //
    // The restore side was hardened exactly this way in the v11.35 review and
    // for exactly this reason. What the store still dedupes is the OBJECT: the
    // name is the content address, so unchanged content is written once
    // however many points name it, and `added` stays 0 for an untouched tree.
    // Measured cost of reading instead of trusting: see the register.
    let data: Uint8Array;
    // The rel came from our own walk of root, so it is inside by construction.
    // A file that will not read (locked by another process, most likely) is
    // RECORDED as skipped, never silently dropped: dropping it would make a
    // later restore delete it for being absent from the manifest.
    // v12.69 (P3): read without holding the server still. Every byte is still read and hashed, as above: only the wait
    // moved, so a large project no longer stalls the page and the engine's stream while a point is taken.
    try { data = await Deno.readFile(joinPath(root, f.rel.split("/").join(SEP))); }
    catch { skipped.push(f.rel); continue; }
    const sha = await sha256Hex(data);
    const bucket = joinPath(objects, sha.slice(0, 2));
    const obj = joinPath(bucket, sha.slice(2));
    // TEMP THEN RENAME, and repair an object that does not match its own
    // name (v11.33). `Deno.writeFileSync` straight onto the final path meant
    // a crash, a power cut or a full disk mid-write left a TRUNCATED file
    // under a name that is supposed to BE its sha256 — and because the
    // dedupe below is `if (!isFile(obj))`, that corruption is permanent: no
    // later capture ever rewrites it, and every restore that names it copies
    // the short bytes over a good file. The size check is the cheap half of
    // the content address and costs one stat; the full check is at restore,
    // where being slow is the right trade.
    const have = statSafe(obj);
    if (!have || have.size !== data.length) {
      try {
        Deno.mkdirSync(bucket, { recursive: true });
        const tmp = obj + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
        await Deno.writeFile(tmp, data);
        try { Deno.renameSync(tmp, obj); }
        catch (e) { try { Deno.removeSync(tmp); } catch { /* best effort */ } throw e; }
        added++;
      } catch { skipped.push(f.rel); continue; }   // no object, no claim to restore it
    }
    // v12.75 (review S6): the size of the bytes read and stored. The walk's stat was taken before the read, so a file that
    // changed in between was recorded with one size and stored with another, and the restore then called the good object
    // corrupt, quarantined it and refused the whole point.
    files[f.rel] = { sha, size: data.length, mtime: f.mtime };
    bytes += data.length;
  }
  // THE ID ONLY EVER CLIMBS (v11.50). Points are listed, read and PRUNED by
  // the lexicographic sort of this string, which is chronological only while
  // the clock is. A machine that starts with the clock in the past — a fresh
  // Windows boot before NTP, a dead CMOS battery, a manual change — writes a
  // point that sorts as the OLDEST in the store, and `pruneSnapshots` then
  // deletes the safety point the Prop task about to run had just taken.
  //
  // A suffix keeps the sort honest without inventing a time: it extends the
  // newest id, so it sorts immediately after it, and `at` still carries what
  // the clock actually said. Length-capped, because SNAP_ID_RE refuses more
  // than 40 characters and a point that cannot be read back is worse than one
  // filed out of order.
  const existing = snapshotIds(project);
  const newest = existing.length ? existing[existing.length - 1] : "";
  // THE SAME POINT, NOT A COPY OF IT (v12.30), for a caller that asks. A support turn changes no file
  // in the project, and a busy support channel runs dozens of turns a day; one new manifest each,
  // with SNAPSHOT_KEEP at 40, pushed the rollback points of the operator's real tasks out within a
  // day. So when every file was just read and hashed and the tree is byte for byte the newest point
  // (the same paths, the same content addresses, nothing skipped or cut short on either side, no
  // object missing from the store), that point IS the rollback point and is returned as it is.
  // Anything less than all of that takes a new point, exactly as before.
  if (opts.reuseIfSame && newest && !walked.incomplete && !skipped.length && added === 0) {
    const prev = readManifest(project, newest);
    // ...and the same fenced files left out on both sides (v12.52): a fence added or lifted since
    // is a different point, even with every other byte the same.
    const sameFence = (prev?.fenced ?? []).length === walked.fenced.length && walked.fenced.every((r) => (prev?.fenced ?? []).includes(r));
    if (prev && !prev.incomplete && !(prev.skipped && prev.skipped.length) && sameFence && sameSnapFiles(prev.files, files)) {
      return { ok: true, id: newest, files: Object.keys(files).length, added: 0, bytes, skipped: 0, fenced: walked.fenced.length, reused: true, ...(walked.tooDeep.length ? { deep: tooDeepNote(walked.tooDeep) } : {}) };
    }
  }
  let id = new Date().toISOString().replace(/[:.]/g, "-");
  if (newest && id <= newest) {
    for (let n = 1; n <= 99; n++) {
      const cand = newest + "-" + n;
      if (cand.length > 40) break;
      if (!existing.includes(cand)) { id = cand; break; }
    }
  }
  const manifest: SnapManifest = {
    id, at: Date.now(), label: String(label).slice(0, 200), files,
    ...(walked.incomplete ? { incomplete: walked.incomplete } : {}),
    ...(skipped.length ? { skipped } : {}),
    ...(walked.fenced.length ? { fenced: walked.fenced } : {}),
    ...(walked.tooDeep.length ? { deep: tooDeepNote(walked.tooDeep) } : {}),
  };
  // TEMP THEN RENAME, like the objects it indexes and like every other durable
  // record in this app (v11.50). Straight onto the final path meant a crash, a
  // power cut or a full disk mid-write left a half-written JSON file under a
  // real snapshot id: readManifest's catch turns it into null, so the point is
  // gone — and it is the one the Prop had just taken, which is to say the
  // undo for the run that is about to start.
  try {
    const mfDir = joinPath(dir, "snapshots");
    const mfTmp = joinPath(mfDir, id + "." + crypto.randomUUID().slice(0, 8) + ".tmp");
    Deno.writeTextFileSync(mfTmp, JSON.stringify(manifest));
    try { Deno.renameSync(mfTmp, joinPath(mfDir, id + ".json")); }
    catch (e) { try { Deno.removeSync(mfTmp); } catch { /* best effort */ } throw e; }
  } catch (e) { return { ok: false, ...empty, error: redactSecrets(String(e)) }; }
  // ...and the point just written is never the one pruned, whatever the clock
  // said when it was named.
  pruneSnapshots(project, id, opts.keep ?? "");
  return {
    ok: true, id, files: Object.keys(files).length, added, bytes, note: walked.incomplete,
    // v12.75 (review S10): its own field. `note` means INCOMPLETE to every caller (an alert, and the restore refused), and a
    // point that does not reach a deep folder is as restorable as before: a restore does not reach it either.
    ...(walked.tooDeep.length ? { deep: tooDeepNote(walked.tooDeep) } : {}),
    // #8: named rather than left to a silent Set difference between
    // `files` and what the walk actually saw — a file that could not be
    // captured used to be invisible on every surface but the manifest.
    skipped: skipped.length,
    fenced: walked.fenced.length,
  };
}

/** What changed in the project since a snapshot was taken. Size and mtime
 *  decide, so a file rewritten byte-identically still reads as changed —
 *  which is the safe direction for something the operator is about to act on. */
export function diffAgainstDisk(project: string, id: string, root: string): { added: string[]; removed: string[]; changed: string[]; incomplete?: string } | null {
  const m = readManifest(project, id);
  if (!m) return null;
  // The walk is CAPPED, and this one reads its verdict (v11.50). A project
  // that has grown past a cap is only partly seen, so every manifest path the
  // walk never reached is reported as REMOVED — the list the operator reads to
  // decide whether to roll back, telling them files are gone that are sitting
  // on disk. It cannot be fixed by walking harder; it can be said.
  const walked = snapshotWalk(root);
  const now = new Map(walked.files.map((f) => [f.rel, f]));
  const wasSkipped = new Set(m.skipped ?? []);
  // Fenced when the point was taken, readable now: it was there all along, so it is not "added".
  const wasFenced = new Set(m.fenced ?? []);
  const added: string[] = [], removed: string[] = [], changed: string[] = [];
  for (const [rel, f] of now) {
    const was = Object.hasOwn(m.files, rel) ? m.files[rel] : undefined;   // v12.75 (review S18): own keys only
    // A skipped path existed then and exists now: it is neither new nor
    // comparable, so reporting it as "added" would be a lie about the run.
    if (!was) { if (!wasSkipped.has(rel) && !wasFenced.has(rel)) added.push(rel); continue; }
    if (was.size !== f.size || was.mtime !== f.mtime) changed.push(rel);
  }
  // A file an OLDER point holds and the rules fence today is not "removed": the walk above
  // left it out on purpose (v12.52). Asked of the rule, as the restore asks, so the list the
  // operator reads and what a restore then does cannot differ.
  const fencedNow = snapshotFence(root);
  for (const rel of Object.keys(m.files)) if (!now.has(rel) && !fencedNow(rel)) removed.push(rel);
  return {
    added: added.sort(), removed: removed.sort(), changed: changed.sort(),
    ...(walked.incomplete ? { incomplete: walked.incomplete } : {}),
  };
}

/** Next version: whether every file on disk that point `id` holds has the content the point recorded: its size and the
 *  sha256 of its bytes, the comparison a restore makes. A delete asks it before it uses a point again, because size and
 *  time (diffAgainstDisk) do not see an edit that keeps both, and a restore would then put the old content back over it.
 *  It reads only the files the snapshot walk lists, so nothing a capture would not read (credential names, fenced files).
 *  Files the point holds that are gone, and files it does not hold, are not its question. No when the manifest cannot be
 *  read or is incomplete, the walk is incomplete, or any file differs or cannot be read. `walked` is a walk of `root`
 *  the caller already took, so the tree is not walked again for this. */
export async function pointHoldsContent(project: string, id: string, root: string, walked: ReturnType<typeof snapshotWalk> = snapshotWalk(root)): Promise<boolean> {
  const m = readManifest(project, id);
  if (!m || m.incomplete || walked.incomplete) return false;
  for (const f of walked.files) {
    if (!Object.hasOwn(m.files, f.rel)) continue;   // own keys only (v12.75, review S18)
    const was = m.files[f.rel];
    if (!was || typeof was.sha !== "string" || was.size !== f.size) return false;
    let data: Uint8Array;
    // Read without holding the server still, as a capture reads (v12.69, P3).
    try { data = await Deno.readFile(joinPath(root, f.rel.split("/").join(SEP))); } catch { return false; }
    if (data.length !== was.size || await sha256Hex(data) !== was.sha) return false;
  }
  return true;
}

/** Put the project back as the snapshot found it.
 *
 *  Two halves, and the second is the dangerous one: files that appeared since
 *  are REMOVED, but only files this snapshot would itself have captured.
 *  Anything excluded — node_modules, .prompit_run, a credential — was never
 *  ours and is left exactly where it is. */
export async function restoreSnapshot(project: string, id: string, root: string): Promise<{ ok: boolean; restored: number; removed: number; missing: string[]; corrupt: string[]; removalFailed: string[]; error?: string; deep?: string }> {
  const none = { restored: 0, removed: 0, missing: [] as string[], corrupt: [] as string[], removalFailed: [] as string[] };
  const removalFailed: string[] = [];
  const m = readManifest(project, id);
  if (!m) return { ok: false, ...none, error: "no such snapshot" };
  if (m.incomplete) {
    return { ok: false, ...none, error: `that snapshot is incomplete (${m.incomplete}), so restoring it would delete files it never captured` };
  }
  if (!root || !isDir(root)) return { ok: false, ...none, error: "no project folder" };
  // THE REMOVAL HALF'S OWN WALK, TAKEN BEFORE ANYTHING IS TOUCHED (v11.50).
  // It used to be taken at the bottom, after the put-back, and its
  // `incomplete` was discarded — so on a project that had grown past the caps
  // the pass saw only the first slice of the tree, removed a fraction of what
  // it should have, and the restore reported ok with an undercounted `removed`.
  // The operator asked for a known state and was told they had one.
  //
  // Hoisting it is safe and is the point: every file the put-back writes is in
  // `m.files` and would be skipped by the loop anyway, and refusing HERE means
  // refusing before a single byte is destroyed — the same rule, and the same
  // wording, as the incomplete-manifest refusal above.
  const live = snapshotWalk(root);
  if (live.incomplete) {
    return { ok: false, ...none, error: `the project has grown past what a snapshot can hold (${live.incomplete}), so the clean-up pass could only see part of it and the restore was refused: it would have reported a complete restore over a tree it had only half finished` };
  }
  const objects = joinPath(snapshotDirFor(project), "objects");
  const missing: string[] = [];
  const corrupt: string[] = [];
  let restored = 0, removed = 0;
  // The rules as they stand NOW, read before the put-back can change PROMPIT.md itself (v12.52).
  // A file fenced today is not overwritten from a point taken before the fence (or before this
  // version, which copied such files): the operator has said nothing opens it.
  const fencedNow = snapshotFence(root);
  for (const [rel, f] of Object.entries(m.files)) {
    if (fencedNow(rel)) continue;
    // A manifest is data read back from disk, so its paths go through the same
    // chokepoint a model-supplied path would.
    const abs = safeTarget(root, rel);
    const obj = joinPath(joinPath(objects, f.sha.slice(0, 2)), f.sha.slice(2));
    if (!abs || !isFile(obj)) { missing.push(rel); continue; }
    // #20: a file already at the manifest's recorded size AND mtime is
    // already what this point would restore it to — the same "free
    // capture" trust captureSnapshot extends in the other direction
    // (same size+mtime is unchanged content, above). Skipping it here
    // means restore does not touch a file it does not have to: the file
    // keeps ITS OWN mtime instead of the moment of the restore, and the
    // diff taken right after a successful restore is not the whole tree.
    // ...but only once the live BYTES are proven to be the point's (v11.35
    // review, MEDIUM). Size and mtime are not content: an edit that keeps
    // both - a tool that preserves mtime, a write inside the mtime
    // granularity - was left in place while the restore reported it put
    // back. A restore is the one moment the operator trusts the tool over
    // the disk, so the disk is read and hashed; the skip then costs one
    // read, which is what the store's own check below pays anyway.
    const cur = statSafe(abs);
    if (cur && cur.isFile && cur.size === f.size) {
      let same = false;
      try { same = await sha256Hex(Deno.readFileSync(abs)) === f.sha; } catch { same = false; }
      if (same) { restored++; continue; }
    }
    // THE OBJECT'S NAME IS ITS CONTENT ADDRESS, AND NOTHING EVER CHECKED IT
    // (v11.33). The whole store rests on that equality — it is what makes
    // the dedupe safe — and an object truncated by an interrupted write was
    // copied straight over the operator's file, destroying the good copy with
    // a short one and reporting a successful restore. Re-hashing the store is
    // seconds on a 250 MB project, and a restore is a rare, deliberate,
    // destructive act: slow is the right trade here.
    let data: Uint8Array;
    try { data = Deno.readFileSync(obj); } catch { missing.push(rel); continue; }
    if (data.length !== f.size || await sha256Hex(data) !== f.sha) {
      corrupt.push(rel);
      // QUARANTINED, so the damage is not permanent. These bytes are
      // PROVABLY not the content their name claims, so no manifest has a
      // legitimate claim on them; moving them aside lets the next capture of
      // that content write a good object and makes this point restorable
      // again. Renamed rather than deleted, like a retired store: this code
      // does not destroy the operator's copies, even bad ones.
      try { Deno.renameSync(obj, obj + ".corrupt-" + Date.now().toString(36)); } catch { /* leave it */ }
      continue;
    }
    try { ensureParentDir(abs); Deno.writeFileSync(abs, data); restored++; } catch { missing.push(rel); }
  }
  // NOTHING IS DELETED AFTER A PARTIAL PUT-BACK (v11.33). The destructive
  // half ran unconditionally, so a restore that could only replace half the
  // files still removed everything the manifest did not name: the operator
  // asked to go back to a known state and got a state that has never existed,
  // with the new work gone and the old work not returned.
  if (missing.length || corrupt.length) {
    return {
      ok: false, restored, removed: 0, missing, corrupt, removalFailed,
      error: `${missing.length + corrupt.length} file(s) could not be put back` +
        (corrupt.length ? ` (${corrupt.length} stored copy/copies do not match their own checksum)` : "") +
        `, so NOTHING was removed. ${restored} file(s) were replaced with the snapshot's copy. A restore that deletes` +
        ` without putting everything back would leave a state that never existed.`,
    };
  }
  const wasSkipped = new Set(m.skipped ?? []);
  const wasFenced = new Set(m.fenced ?? []);
  // v12.75 (review S5): where names are not case-sensitive (Windows, and macOS as it ships), a file the point holds under
  // another case is the point's own file: the put-back above found it by its old name and left the right bytes in it, and
  // this pass then removed it, because the walk spells it as the disk does. It is given the point's name back instead.
  const foldCase = IS_WIN || Deno.build.os === "darwin";
  const byFolded = new Map<string, string>();
  if (foldCase) for (const rel of Object.keys(m.files)) byFolded.set(rel.toLowerCase(), rel);
  for (const f of live.files) {
    if (Object.hasOwn(m.files, f.rel)) continue;   // v12.75 (review S18): own keys only
    const theirs = foldCase ? byFolded.get(f.rel.toLowerCase()) : undefined;
    if (theirs !== undefined) {
      const from = safeTarget(root, f.rel), to = safeTarget(root, theirs);
      if (from && to) { try { Deno.renameSync(from, to); } catch { /* the bytes are the point's; only the case differs */ } }
      continue;
    }
    // A path the capture SAW but could not store was never ours to remove.
    if (wasSkipped.has(f.rel)) continue;
    // Nor was one the rules fenced when the point was taken, whatever they say today (v12.52).
    if (wasFenced.has(f.rel)) continue;
    const abs = safeTarget(root, f.rel);
    if (!abs) { removalFailed.push(f.rel); continue; }
    // NAMED, NOT SWALLOWED (v11.50). A file locked by another process — the
    // ordinary Windows case, an editor or a dev server holding it open —
    // survived the restore while the operator was told the tree was back to a
    // known state. It is the one file that makes the state a different one.
    try { Deno.removeSync(abs); removed++; } catch { removalFailed.push(f.rel); }
  }
  // v12.75 (review S10): and what the point did not reach, which this restore left as it was.
  return { ok: true, restored, removed, missing, corrupt, removalFailed, ...(m.deep ? { deep: m.deep } : {}) };
}

export function clearSnapshots(project: string): boolean {
  try { Deno.removeSync(snapshotDirFor(project), { recursive: true }); return true; }
  catch { return !isDir(snapshotDirFor(project)); }
}

/**
 * RETIRE a project's rollback store: the same bytes, under a name nothing
 * resolves to (v11.33).
 *
 * `snapshotDirFor` derives the directory from the display name and the real
 * path, and `removeProject` deletes the chat, the archive and the Prop with
 * a comment on each saying a later project on the same folder must not
 * inherit them — and said nothing about the store. So forgetting a project
 * and later re-opening the same folder produced a ROLLBACK list of points
 * from a previous era, each with a live restore button whose delete half
 * removes every file not in that old manifest. The confirm says "files
 * created since then will be REMOVED", which reads as "since a point in this
 * project's life".
 *
 * Renamed rather than deleted, deliberately: these are copies of the
 * operator's own files and forgetting a project is not a request to destroy
 * them. What has to stop is the store being FOUND by a later project of the
 * same name on the same path. `--doctor` reports retired and orphaned stores
 * with their sizes, which is the route to clearing them on purpose.
 */
/** `none` and `failed` used to be the same answer — null — and removeProject
 *  treated both as "nothing to do" (v11.50). A rename that cannot happen (an
 *  indexer or a virus scanner mid-pass over the objects a task has just
 *  written is the ordinary Windows case) then left the store exactly where a
 *  re-registered folder will find it, silently reopening the hole v11.33 was
 *  built to close, while the operator was told the project was forgotten. */
export type RetireResult = { status: "none" } | { status: "ok"; dir: string } | { status: "failed"; error: string };

export function retireSnapshotStore(project: string): RetireResult {
  const dir = snapshotDirFor(project);
  if (!isDir(dir)) return { status: "none" };
  let last = "";
  // A second forget of the same name must not collide with the first.
  for (let n = 0; n < 100; n++) {
    const to = dir + ".retired-" + Date.now().toString(36) + (n ? "-" + n : "");
    if (isDir(to)) continue;
    try { Deno.renameSync(dir, to); return { status: "ok", dir: to }; }
    catch (e) { last = redactSecrets(String(e)); }
  }
  return { status: "failed", error: last || "the store could not be renamed" };
}

/** A store directory that no registered project resolves to. Retired ones
 *  are named as such; the rest are leftovers from a project forgotten before
 *  v11.33, or from a rename. Reported, never swept: deleting the operator's
 *  file copies on a start-up scan is not a decision this code gets to make. */
export function orphanedSnapshotStores(): { dir: string; bytes: number; retired: boolean }[] {
  const live = new Set<string>();
  for (const name of Object.keys(state().projects ?? {})) live.add(snapshotDirFor(name));
  const out: { dir: string; bytes: number; retired: boolean }[] = [];
  let entries: Deno.DirEntry[];
  try { entries = [...Deno.readDirSync(SNAPSHOT_DIR)]; } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory) continue;
    const abs = joinPath(SNAPSHOT_DIR, e.name);
    if (live.has(abs)) continue;
    let bytes = 0;
    const walk = (d: string, depth: number) => {
      if (depth > 4) return;
      let es: Deno.DirEntry[];
      try { es = [...Deno.readDirSync(d)]; } catch { return; }
      for (const x of es) {
        const a = joinPath(d, x.name);
        if (x.isDirectory) walk(a, depth + 1);
        else if (x.isFile) { try { bytes += Deno.statSync(a).size ?? 0; } catch { /* gone */ } }
      }
    };
    walk(abs, 0);
    out.push({ dir: abs, bytes, retired: /\.retired-/.test(e.name) });
  }
  return out;
}
