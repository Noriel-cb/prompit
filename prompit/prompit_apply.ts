// prompit_apply.ts
// UPDATES' applier (next version): puts a checked release in place of this install's program files, at the NEXT START,
// before the server runs. Both launchers start it, and only when an update waits:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//            --allow-read=. --allow-write=. prompit_apply.ts           (from the install folder)
//
// Read and write on the install folder only; no net, run, env, ffi or sys. It imports the signer and nothing else. The
// server imports the same checks (checkRelease) from here, so the two can never judge a release differently.
//
// What it does, in order; any failure changes nothing, or puts back what it changed:
//   1. Reads `.prompit_update/pending.json` (what the operator confirmed) and removes it at once, so a crash below can
//      never loop. Before the first change it copies itself and the signer (this install's own, the OLD version) into
//      `.prompit_update/putback/`, then writes a journal (`applying.json`). If a journal is found at a start, the last
//      apply was cut off part-way: the launchers run that copy before anything else (even before they look for their own
//      files), and it puts back everything the apply changed. The copy goes when the journal goes.
//   2. Checks the staged files again, here, now: the release signature (`verify`), the key this install pinned, the
//      signed version file, strictly newer than the installed one for an update (never for going back to the one kept
//      version), and every staged file a name the signed manifest or the release's documents name.
//   3. Copies this install's program files (the old manifest's, the version file and the documents, nothing else) into
//      `.prompit_previous/` (one generation: the one before is dropped only once this apply has worked), then renames the
//      staged files, the very bytes it just checked, into their place.
//   4. Checks the install again: signature, pinned key, version. On any failure every file is put back as it was.
//   5. Writes `.prompit_update/result.json`, which the server reads at its start for the audit line and the window.
// The operator's own files (state, secrets, chats, logs, the courier's own folder, anything not named above) are
// never read, moved or deleted. It reads `prompit_state.json` for one field, the pinned key, and writes nothing there.

import { MANIFEST_NAME, integrityKeyOk, verify } from "./prompit_sign.ts";

/** The release's version, one line, written by `prompit_package.ts` from PROMPIT_VERSION and covered by the signature. */
export const VERSION_FILE = "prompit_version.txt";
/** Inside the install (Planning's ruling G5): the staging folder, the waiting update, the journal and the result. */
export const UPDATE_DIR = ".prompit_update";
export const STAGED_DIR = "staged";
export const PENDING_FILE = "pending.json";
export const JOURNAL_FILE = "applying.json";
export const RESULT_FILE = "result.json";
/** Inside UPDATE_DIR while a journal exists: a whole copy of the OLD applier and signer, which the launchers run to put
 *  back a cut-off apply whatever state the install's own files were left in (Planning's ruling R2). */
export const PUTBACK_DIR = "putback";
/** The applier and everything it imports (the signer imports nothing). */
export const APPLIER_SET = ["prompit_apply.ts", "prompit_sign.ts"];
/** The previous version, one generation, inside the install. */
export const PREVIOUS_DIR = ".prompit_previous";
/** Where the generation before is held while an apply runs, so a failed apply leaves Go back as it was. */
const PREVIOUS_HELD = "previous.held";
/** The release's documents (G9): shipped, moved with an update, and NOT covered by the signature. A test pins this to
 *  `releaseNames()` minus every file the signer can cover. */
export const RELEASE_DOCS = [
  "PROMPIT_MANUAL.md", "ACKNOWLEDGEMENTS.md", "LICENSE.md", "THIRD_PARTY_NOTICES.md", "XTERM_LICENSE.txt", "PDFJS_LICENSE.txt",
  "deploy/README.md", "courier/README.md", "courier/courier.json.example",
];

/** "v12.132" or "v0.1.0": two or three parts, numbers only. Null for anything else. */
export function parseVersion(s: string): number[] | null {
  const m = /^v(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?$/.exec(s);
  return m ? [m[1], m[2], m[3] ?? "0"].map(Number) : null;
}
/** Part by part, as numbers; a missing third part counts as 0. Above zero when `a` is newer. */
export function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) { const d = (a[i] ?? 0) - (b[i] ?? 0); if (d) return d; }
  return 0;
}
/** A version file's text: exactly one version line (a final newline allowed), or null. */
export function versionFromFile(text: string): string | null {
  const m = /^(v\d{1,6}\.\d{1,6}(?:\.\d{1,6})?)\r?\n?$/.exec(text);
  return m && parseVersion(m[1]) ? m[1] : null;
}

const join = (dir: string, rel: string) => dir.replace(/[\\/]+$/, "") + "/" + rel;
const lst = (p: string) => { try { return Deno.lstatSync(p); } catch { return null; } };
const plainFile = (p: string) => { const s = lst(p); return !!s && s.isFile && !s.isSymlink; };

/** Every file and folder under `dir`, "/"-joined. A link, or anything that is not a file or a folder, is refused. */
function walk(dir: string): { files: string[]; dirs: string[] } {
  const files: string[] = [], dirs: string[] = [];
  const visit = (rel: string) => {
    for (const e of Deno.readDirSync(join(dir, rel || "."))) {
      const r = rel ? rel + "/" + e.name : e.name;
      const st = Deno.lstatSync(join(dir, r));
      if (st.isSymlink) throw new Error(`${r} is a link; a release holds plain files only`);
      if (st.isDirectory) { dirs.push(r); visit(r); } else if (st.isFile) files.push(r);
      else throw new Error(`${r} is neither a file nor a folder`);
    }
  };
  visit("");
  return { files: files.sort(), dirs: dirs.sort() };
}

export type ReleaseCheck =
  | { ok: true; version: string; fingerprint: string; files: string[]; docs: string[] }
  | { ok: false; why: string };

/**
 * Is the folder `dir` a whole release this install may take? `pinned` is this install's key; `newerThan` the version
 * it must be strictly newer than (null only when going back to the kept version); `names`, when given, the release
 * names it may hold (`releaseNames()`; the server has them, the applier relies on the signed manifest instead).
 */
export async function checkRelease(dir: string, o: { pinned: string | null; newerThan: string | null; names?: Set<string> }): Promise<ReleaseCheck> {
  const no = (why: string): ReleaseCheck => ({ ok: false, why });
  if (!o.pinned) return no("this install has no pinned key, so no release can be checked against it");
  let tree: { files: string[]; dirs: string[] };
  try { tree = walk(dir); } catch (e) { return no(e instanceof Error ? e.message : String(e)); }
  const strayDir = tree.dirs.find((d) => d !== "deploy" && d !== "courier");
  if (strayDir) return no(`${strayDir}/ is not a folder a release holds`);
  if (!tree.files.includes("prompit_server.js") || tree.files.includes("prompit_server.ts")) return no("it is not a built release: it must hold prompit_server.js and no prompit_server.ts");
  const v = await verify(dir);
  if (v.status !== "ok" || !v.files) return no(v.status === "unsigned" ? "it is not signed (there is no prompit_manifest.json)" : `its signature check failed: ${v.problems.slice(0, 3).join("; ")}`);
  if (v.fingerprint !== o.pinned) return no(`it is signed by key ${v.fingerprint}, not this install's key ${o.pinned}. A key change is never taken through an update`);
  const signed = new Set(Object.keys(v.files));
  for (const f of tree.files) {
    if (o.names && !o.names.has(f)) return no(`${f} is not part of a PROMPIT release`);
    if (f !== MANIFEST_NAME && !signed.has(f) && !RELEASE_DOCS.includes(f)) return no(`${f} is neither signed nor one of the release's documents`);
  }
  if (!signed.has(VERSION_FILE)) return no(`it carries no signed ${VERSION_FILE}, so its version cannot be trusted`);
  const version = versionFromFile(Deno.readTextFileSync(join(dir, VERSION_FILE)));
  if (!version) return no(`its ${VERSION_FILE} is not exactly one version line`);
  if (o.newerThan !== null) {
    const now = parseVersion(o.newerThan);
    if (!now) return no(`the installed version ${o.newerThan} cannot be read`);
    if (compareVersions(parseVersion(version)!, now) <= 0) return no(`it is ${version}, which is not newer than the installed ${o.newerThan}. Same or older is never installed`);
  }
  return { ok: true, version, fingerprint: v.fingerprint, files: tree.files, docs: tree.files.filter((f) => RELEASE_DOCS.includes(f)) };
}

export interface Pending { kind: "update" | "back"; version: string; from: string; fingerprint: string; at: string }
export interface UpdateResult {
  outcome: "applied" | "went-back" | "refused" | "rolled-back";
  kind: "update" | "back" | null;
  from: string | null;
  to: string | null;
  fingerprint: string | null;
  why?: string;
  at: string;
}
interface Journal { kind: "update" | "back"; from: string; to: string; old: string[]; new: string[]; held: boolean }

export function readPending(text: string): Pending | null {
  let p: Record<string, unknown>;
  try { p = JSON.parse(text); } catch { return null; }
  if (!p || typeof p !== "object") return null;
  if ((p.kind !== "update" && p.kind !== "back") || typeof p.version !== "string" || !parseVersion(p.version)) return null;
  if (typeof p.from !== "string" || typeof p.fingerprint !== "string" || typeof p.at !== "string") return null;
  return { kind: p.kind, version: p.version, from: p.from, fingerprint: p.fingerprint, at: p.at };
}

/** The pinned key, the one field read from the state file. */
function pinnedKey(install: string): string | null {
  try {
    const s = JSON.parse(Deno.readTextFileSync(join(install, "prompit_state.json"))) as { signing_fingerprint?: unknown };
    return typeof s.signing_fingerprint === "string" ? s.signing_fingerprint : null;
  } catch { return null; }
}

/** This install's program files: its manifest's (a shape the signer may name), the manifest, the version file and the
 *  documents. Only those present as plain files. */
function installFiles(install: string): string[] {
  const names = new Set<string>([MANIFEST_NAME, VERSION_FILE, ...RELEASE_DOCS]);
  try {
    const m = JSON.parse(Deno.readTextFileSync(join(install, MANIFEST_NAME))) as { files?: Record<string, unknown> };
    for (const k of Object.keys(m.files ?? {})) if (integrityKeyOk(k)) names.add(k);
  } catch { /* no readable manifest: the fixed names alone */ }
  return [...names].filter((n) => plainFile(join(install, n))).sort();
}

function ensureParent(root: string, rel: string): void {
  const i = rel.lastIndexOf("/");
  if (i > 0) Deno.mkdirSync(join(root, rel.slice(0, i)), { recursive: true });
}

/** Put every file an apply moved back where it was. Idempotent, so a second crash can run it again. */
function putBack(install: string, j: Journal): string[] {
  const upd = join(install, UPDATE_DIR), prev = join(install, PREVIOUS_DIR);
  const trouble: string[] = [];
  // A file the new release brought and the old one did not have goes; the old ones come back from the previous folder.
  for (const n of j.new) {
    if (!plainFile(join(prev, n)) && plainFile(join(install, n)) && !j.old.includes(n)) {
      try { Deno.removeSync(join(install, n)); } catch (e) { trouble.push(`${n}: ${(e as Error).message}`); }
    }
  }
  // Each kept file is copied back under a temporary name, then renamed over the one there in one step, so the file is
  // always whole, and the kept copy stays until all are back (a second cut runs this again from the start).
  for (const n of new Set([...j.old, ...j.new])) {
    if (!plainFile(join(prev, n))) continue;
    try {
      ensureParent(install, n);
      copyWhole(join(prev, n), join(install, n));
    } catch (e) { trouble.push(`${n}: ${(e as Error).message}`); }
  }
  if (!trouble.length) {
    try { Deno.removeSync(prev, { recursive: true }); } catch { /* not there */ }
    if (j.held && lst(join(upd, PREVIOUS_HELD))) {
      try { Deno.renameSync(join(upd, PREVIOUS_HELD), prev); } catch (e) { trouble.push(`the version kept before: ${(e as Error).message}`); }
    }
    try { Deno.removeSync(join(upd, JOURNAL_FILE)); } catch { /* gone */ }
    dropPutBack(install);
  }
  return trouble;
}

/** Copy `from` to `to` so that `to` is never seen half-written: a temporary name beside it, then one rename over it. */
function copyWhole(from: string, to: string): void {
  const tmp = to + ".prompit-part";
  Deno.copyFileSync(from, tmp);
  Deno.renameSync(tmp, to);
}

function dropPutBack(install: string): void {
  try { Deno.removeSync(join(install, UPDATE_DIR + "/" + PUTBACK_DIR), { recursive: true }); } catch { /* not there */ }
}

function writeResult(install: string, r: UpdateResult): void {
  try {
    Deno.mkdirSync(join(install, UPDATE_DIR), { recursive: true });
    Deno.writeTextFileSync(join(install, UPDATE_DIR + "/" + RESULT_FILE), JSON.stringify(r) + "\n");
  } catch { /* said on the console by the caller */ }
}

function dropStaged(install: string): void {
  try { Deno.removeSync(join(install, UPDATE_DIR + "/" + STAGED_DIR), { recursive: true }); } catch { /* not there */ }
}

/**
 * The whole apply, for the install folder `install`. Returns what happened (also written to result.json), or null when
 * nothing was waiting. Never throws.
 */
export async function applyPending(install: string, now = new Date()): Promise<UpdateResult | null> {
  const upd = join(install, UPDATE_DIR), at = now.toISOString();
  // 1a. An apply cut off part-way (power, a kill): put back first, whatever else waits.
  const jPath = join(upd, JOURNAL_FILE);
  if (plainFile(jPath)) {
    let j: Journal | null = null;
    try { j = JSON.parse(Deno.readTextFileSync(jPath)) as Journal; } catch { j = null; }
    const valid = !!j && Array.isArray(j.old) && Array.isArray(j.new) && [...j.old, ...j.new].every((n) => typeof n === "string" && (integrityKeyOk(n) || RELEASE_DOCS.includes(n)));
    const trouble = valid ? putBack(install, j!) : ["the journal of the cut-off update cannot be read"];
    const r: UpdateResult = { outcome: "rolled-back", kind: valid ? j!.kind : null, from: valid ? j!.from : null, to: valid ? j!.to : null, fingerprint: null, at,
      why: trouble.length ? `an update was cut off part-way and could not be fully put back (${trouble.slice(0, 3).join("; ")}); restore this folder from the release you installed` : "an update was cut off part-way; the previous files were put back" };
    dropStaged(install);
    try { Deno.removeSync(join(upd, PENDING_FILE)); } catch { /* none */ }
    writeResult(install, r);
    return r;
  }
  // 1b. What the operator confirmed, removed before anything else so nothing below can run twice.
  const pPath = join(upd, PENDING_FILE);
  if (!lst(pPath)) return null;
  let text = "";
  try { text = plainFile(pPath) ? Deno.readTextFileSync(pPath) : ""; } catch { text = ""; }
  try { Deno.removeSync(pPath); } catch { /* said below if it matters */ }
  const p = readPending(text);
  const refuse = (why: string, kind: UpdateResult["kind"] = p?.kind ?? null): UpdateResult => {
    const r: UpdateResult = { outcome: "refused", kind, from: p?.from ?? null, to: p?.version ?? null, fingerprint: p?.fingerprint ?? null, why, at };
    dropStaged(install);
    writeResult(install, r);
    return r;
  };
  if (!p) return refuse("the waiting update's note cannot be read", null);
  if (lst(join(upd, PENDING_FILE))) return refuse("the waiting update's note could not be removed, so it was not applied (it would run at every start)");
  // 2. This install, then the staged release, checked here and now.
  if (plainFile(join(install, "prompit_server.ts"))) return refuse("this is a source copy (it runs prompit_server.ts); update it with git");
  const pinned = pinnedKey(install);
  if (!pinned) return refuse("this install has no pinned key");
  const installed = plainFile(join(install, VERSION_FILE)) ? versionFromFile(Deno.readTextFileSync(join(install, VERSION_FILE))) : null;
  if (!installed) return refuse(`this install's ${VERSION_FILE} is missing or unreadable`);
  const staged = join(upd, STAGED_DIR);
  const c = await checkRelease(staged, { pinned, newerThan: p.kind === "update" ? installed : null });
  if (!c.ok) return refuse(c.why);
  if (c.version !== p.version || c.fingerprint !== p.fingerprint) return refuse("the staged files are not the release that was confirmed");
  // 3. The put-back copy (this install's own applier and signer, whole), then hold the generation before, then move.
  dropPutBack(install);
  for (const n of APPLIER_SET) if (!plainFile(join(install, n))) return refuse(`this install's ${n} is missing, so a cut-off update could not be put back; nothing was changed`);
  try {
    const pb = join(upd, PUTBACK_DIR);
    Deno.mkdirSync(pb);
    for (const n of APPLIER_SET) copyWhole(join(install, n), join(pb, n));
  } catch (e) {
    dropPutBack(install);
    return refuse(`the put-back copy could not be made: ${(e as Error).message}`);
  }
  const prev = join(install, PREVIOUS_DIR);
  // Every install file the new release would land on is held too, whatever it is, so nothing is written over unkept.
  const old = [...new Set([...installFiles(install), ...c.files.filter((f) => plainFile(join(install, f)))])].sort();
  const j: Journal = { kind: p.kind, from: installed, to: c.version, old, new: c.files, held: false };
  try {
    try { Deno.removeSync(join(upd, PREVIOUS_HELD), { recursive: true }); } catch { /* none */ }
    if (lst(prev)) { Deno.renameSync(prev, join(upd, PREVIOUS_HELD)); j.held = true; }
    Deno.mkdirSync(prev);
    Deno.writeTextFileSync(jPath, JSON.stringify(j) + "\n");
  } catch (e) {
    if (j.held) { try { Deno.renameSync(join(upd, PREVIOUS_HELD), prev); } catch { /* reported below */ } }
    dropPutBack(install);
    return refuse(`the previous-version folder could not be prepared: ${(e as Error).message}`);
  }
  // Every old file is copied (whole) into the kept folder before anything in the install changes; then each new file is
  // renamed over its old one in one step; then the old files the new release does not have go. So at no moment is a
  // program file missing or half-written (the launchers' own checks always find their files), and a cut anywhere
  // leaves a kept copy of every file it changed.
  let why: string | null = null;
  try {
    for (const n of j.old) { ensureParent(prev, n); copyWhole(join(install, n), join(prev, n)); }
    for (const n of j.new) { ensureParent(install, n); Deno.renameSync(join(staged, n), join(install, n)); }
    for (const n of j.old) if (!j.new.includes(n)) Deno.removeSync(join(install, n));
  } catch (e) { why = `a file could not be moved: ${(e as Error).message}`; }
  // 4. The install as it now is.
  if (!why) {
    const v = await verify(install);
    const nowVersion = plainFile(join(install, VERSION_FILE)) ? versionFromFile(Deno.readTextFileSync(join(install, VERSION_FILE))) : null;
    if (v.status !== "ok") why = `the new files do not pass the signature check: ${v.problems.slice(0, 3).join("; ")}`;
    else if (v.fingerprint !== pinned) why = `the new files are signed by key ${v.fingerprint}, not ${pinned}`;
    else if (nowVersion !== c.version) why = `the installed version reads ${nowVersion}, not ${c.version}`;
    else if (plainFile(join(install, "prompit_server.ts"))) why = "a prompit_server.ts is beside the new files";
  }
  if (why) {
    const trouble = putBack(install, j);
    dropStaged(install);
    const r: UpdateResult = { outcome: "rolled-back", kind: p.kind, from: installed, to: c.version, fingerprint: c.fingerprint, at,
      why: why + (trouble.length ? `; AND these could not be put back: ${trouble.slice(0, 3).join("; ")}. Restore this folder from the release you installed` : "; every file was put back as it was") };
    writeResult(install, r);
    return r;
  }
  // 5. Done: the generation before goes, the staging and the journal with it.
  try { Deno.removeSync(join(upd, PREVIOUS_HELD), { recursive: true }); } catch { /* none */ }
  dropStaged(install);
  try { Deno.removeSync(jPath); } catch { /* gone */ }
  dropPutBack(install);
  const r: UpdateResult = { outcome: p.kind === "back" ? "went-back" : "applied", kind: p.kind, from: installed, to: c.version, fingerprint: c.fingerprint, at };
  writeResult(install, r);
  return r;
}

if (import.meta.main) {
  // Run from the put-back copy, the install is two folders up.
  const here = (import.meta as { dirname?: string }).dirname ?? ".";
  const install = /[\\/]\.prompit_update[\\/]putback$/.test(here) ? here.replace(/[\\/]\.prompit_update[\\/]putback$/, "") : here;
  const r = await applyPending(install).catch((e) => ({ outcome: "refused", why: String(e instanceof Error ? e.message : e) } as UpdateResult));
  if (r) {
    const said = r.outcome === "applied" ? `updated ${r.from} -> ${r.to}` : r.outcome === "went-back" ? `went back ${r.from} -> ${r.to}` : `${r.outcome.toUpperCase()}: ${r.why ?? ""}`;
    console.log(`[prompit] update: ${said}`);
  }
  // A journal still here means files could not all be put back: the launcher stops rather than start a mixed install.
  if (plainFile(join(install, UPDATE_DIR + "/" + JOURNAL_FILE))) Deno.exit(3);
}
