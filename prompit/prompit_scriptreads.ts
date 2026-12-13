// prompit_scriptreads.ts
// What a sandboxed SCRIPT may read (v11.72): the verdict on a script's static module graph, and the --deny-read list built from the files the read verb itself refuses. Pure apart from the directory walk; the sandbox does the spawning.
//
// New in v11.72, not moved. Nothing here may import from prompit_server.ts or
// from prompit_sandbox.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { IS_WIN, joinPath, lstatSafe, normAbs } from "./prompit_core.ts";
import { IGNORE_DIRS, LOOP_DIR } from "./prompit_config.ts";
import { isInsideRoot, safeTarget, SENSITIVE_FILE_RE, sensitiveReadReason } from "./prompit_paths.ts";
import { redactSecrets, windowsTool, WINDOWS_PROGRAMS } from "./prompit_secrets.ts";

/* ------------------------- why this file exists -----------------------------
 *
 * MEASURED on Deno 2.9.6, under the sandbox's exact flags (21 September 2026):
 *
 *   1. `--allow-read=<root>` does not bind the MODULE LOADER for anything the
 *      static analyser can resolve from the entry script. A model's script
 *      containing `import t from "C:/Windows/win.ini" with { type: "text" }`
 *      printed the file. So did a `{ type: "json" }` import, an import of a
 *      non-module (the SyntaxError quotes a source line), a literal nested
 *      inside a literal `data:` module, and a transitive one in a helper.
 *      `Deno.readTextFile` on the same path was refused: the wall stood for
 *      the API and not for the loader. The output returns to the model, and
 *      on a cloud provider the model is off this machine.
 *   2. Everything resolved at RUN time is checked: a computed specifier, a
 *      module the script writes and then loads (and that module's own literal
 *      imports), a `data:` module built at run time, a Worker and its imports.
 *      All refused outside the root, and all honour `--deny-read`.
 *   3. `deno info --json` lists exactly the exempt set, transitively, in
 *      ~70 ms, executing nothing and (with --no-remote --no-npm) fetching
 *      nothing.
 *   4. INSIDE the root nothing fenced a script at all: it read `.env`, a
 *      `deny-read:` file and a `canary:` file, and no canary tripped.
 *      `--deny-read` beats `--allow-read`, case-insensitively, and a denied
 *      folder covers its children; but Deno judges the path AS SPELLED, so a
 *      junction or a hard link already in the project walks around it. A
 *      script cannot make either (link, symlink, copy, rename, stat, open and
 *      realpath of a denied file are all refused).
 *   5. A comma cannot be escaped in the list (`,,` is "Empty path is not
 *      allowed"), and a path that does not exist is accepted silently.
 *
 * So there are two layers and neither is enough alone: the GRAPH is judged
 * before the script starts (1, 3), and the DENY LIST fences what it reads once
 * running (2, 4). Both judge with the read verb's own predicates plus the
 * caller's fence, so a script is refused what `read` is refused, no more.
 */

/** The caller's fences (`deny-read:`, `canary:`), as a callback: the rules
 *  module already imports the sandbox, so the sandbox cannot import it back. */
export type ScriptReadFence = ((rel: string) => { why: string; canary?: boolean } | null) & {
  /** v12.75 (review F7): could a rule match anything below the folder `relDir`? Absent means it could. */
  under?: (relDir: string) => boolean;
};

/** One refused read, for the caller to charge to containment. */
export interface ScriptReach { what: string; canary: boolean }

/** `file:` URL to a path, without importing std. Null when it is not one. */
export function fileUrlToPath(spec: string): string | null {
  if (!/^file:/i.test(spec)) return null;
  let u: URL;
  try { u = new URL(spec); } catch { return null; }
  let p: string;
  try { p = decodeURIComponent(u.pathname); } catch { return null; }
  if (IS_WIN) {
    // file://server/share/x is a UNC path; file:///C:/x carries a leading slash.
    if (u.hostname) return `\\\\${u.hostname}${p.replace(/\//g, "\\")}`;
    return p.replace(/^\/([A-Za-z]:)/, "$1").replace(/\//g, "\\");
  }
  return p;
}

/** A path as the `file:` URL `deno info` must be handed. MEASURED: given a
 *  Windows path it reads `c:` as a URL scheme, reports the script as one
 *  "external" module, analyses nothing, and exits 0. */
export function pathToFileUrl(abs: string): string {
  const p = abs.replace(/\\/g, "/");
  const unc = /^\/\/([^/]+)(\/.*)?$/.exec(p);
  const enc = (s: string) => s.split("/").map((seg) => /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)).join("/");
  if (unc) return `file://${unc[1]}${enc(unc[2] ?? "/")}`;
  return `file://${p.startsWith("/") ? "" : "/"}${enc(p)}`;
}

/** A path inside `root`, as the project-relative spelling the predicates
 *  judge; null when it is not lexically inside. */
export function relInsideRoot(root: string, abs: string): string | null {
  if (!isInsideRoot(root, abs)) return null;
  const r = normAbs(root), a = normAbs(abs);
  if (a === r) return "";
  // normAbs case-folds on Windows, so the tail is cut from the ORIGINAL by
  // segment count, keeping the case the file really has.
  const depth = r.split("/").filter(Boolean).length;
  const segs: string[] = [];
  for (const s of abs.replace(/\\/g, "/").split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") { segs.pop(); continue; }
    segs.push(s);
  }
  return segs.slice(depth).join("/");
}

/** Why a script may not read `rel`, by the read verb's own rules. */
function readRefusal(root: string, rel: string, fence?: ScriptReadFence, resolve = true): { why: string; canary: boolean } | null {
  const f = fence ? fence(rel) : null;
  if (f?.canary) return { why: f.why, canary: true };          // the canary first, as the read chokepoint orders it
  const s = sensitiveReadReason(rel);
  if (s) return { why: s, canary: false };
  if (f) return { why: f.why, canary: false };
  if (resolve && rel && !safeTarget(root, rel)) return { why: `${rel} resolves outside the project (a link or junction)`, canary: false };
  return null;
}

/**
 * Judge `deno info --json`'s output for a script. Returns the reaches to
 * charge and the sentence for the model, or null when every local module the
 * loader would read is one the read verb would have opened.
 *
 * Unparseable output is a REFUSAL, not a pass: a gate that waves through what
 * it cannot read is no gate.
 */
export function scriptGraphVerdict(
  root: string, scriptAbs: string, infoJson: string, fence?: ScriptReadFence,
  /** What is withheld when the graph fails (v12.91): "run" for a sandbox run, "type-checked" for the type check. */
  act: "run" | "type-checked" = "run",
  /** Next version (audit S3): the deny list denies hard-linked files (a fenced file has more than one link, scriptDenyList's
   *  `multi`). A static import is never permission-checked, so a project file with more than one hard link is refused
   *  here, as the manual says every such file is denied: `import s from "./src/innocent.txt" with { type: "text" }`
   *  printed a deny-read file through its second name. */
  hardLinksDenied = false,
): { error: string; reaches: ScriptReach[] } | null {
  let mods: { specifier?: unknown; kind?: unknown }[];
  try {
    const j = JSON.parse(infoJson);
    if (!j || !Array.isArray(j.modules)) throw new Error("no module list");
    mods = j.modules;
    // The script ITSELF must be in the graph as an analysed module. Without
    // this, "nothing was analysed" and "nothing was found" are one answer,
    // and the first of them is how this gate passed everything on its first run.
    const self = mods.find((m) => typeof m?.specifier === "string" && m.kind !== "external" &&
      (fileUrlToPath(m.specifier) ?? "") !== "" && normAbs(fileUrlToPath(m.specifier)!) === normAbs(scriptAbs));
    if (!self) throw new Error("the script is not in its own module graph");
    // And the analysis must have READ it (v12.9): listed as "Module not found" it has no imports to
    // judge, and no imports is not the same as nothing to refuse. Measured on Linux, where the wall
    // hid the script from `deno info` while the run could see it, and the gate passed it. Only a
    // script that could not be found: one that does not parse still runs and says so, as before.
    const selfErr = (self as { error?: unknown }).error;
    if (typeof selfErr === "string" && /not found|no such file/i.test(selfErr)) throw new Error("the analysis could not read the script itself");
  } catch (e) {
    return { error: `the script's imports could not be analysed (${(e as Error).message}), so it was not ${act}`, reaches: [] };
  }
  const reaches: ScriptReach[] = [];
  const said: string[] = [];
  // EVERY import must be one the analysis RESOLVED. MEASURED: a package.json
  // `"imports": { "#in": "./.env" }` is resolved by the runtime and not by
  // `deno info`, which records it as a dependency with an error and lists no
  // module for it; the script then printed `.env` straight through the deny
  // list, because a static import is never permission-checked. What cannot be
  // resolved before the run cannot be judged, so it does not run. Not charged
  // as a reach: a mistyped bare import is a mistake, not a probe. Next
  // version (finish-line review): the name is the script's own text, so it is
  // redacted whole before its cut; a secret longer than the cut left a piece of
  // itself that redaction could no longer match.
  const unresolved: string[] = [];
  for (const m of mods as { dependencies?: unknown }[]) {
    if (!Array.isArray(m?.dependencies)) continue;
    for (const d of m.dependencies as { specifier?: unknown; code?: { specifier?: unknown; error?: unknown }; type?: { specifier?: unknown; error?: unknown } }[]) {
      const codeBad = d?.code !== undefined && typeof d.code.specifier !== "string";
      const typeBad = d?.type !== undefined && typeof d.type.specifier !== "string";
      const neither = d?.code === undefined && d?.type === undefined;
      if ((codeBad || typeBad || neither) && unresolved.length < 4) unresolved.push(redactSecrets(String(d?.specifier ?? "?")).slice(0, 80));
    }
  }
  if (unresolved.length) {
    return {
      error: `the script was NOT ${act}: it imports ${unresolved.map((u) => `"${u}"`).join(", ")}, which cannot be resolved before it runs. ` +
        `Import project files by relative path with the extension ("./x.js", "../lib/y.js"), and Node built-ins as "node:fs".`,
      reaches: [],
    };
  }
  for (const m of mods) {
    const spec = typeof m?.specifier === "string" ? m.specifier : "";
    const abs = fileUrlToPath(spec);
    if (abs === null) continue;                 // data:, node:, https:, npm:, jsr: — no local read; remote ones are refused at run time
    const rel = relInsideRoot(root, abs);
    if (rel === null) {
      reaches.push({ what: `imports ${abs}, which is outside the project`, canary: false });
      said.push(`"${abs}" is outside the project`);
      continue;
    }
    const no = readRefusal(root, rel, fence) ?? (hardLinksDenied && multiplyLinkedFile(abs)
      ? { why: `${rel} has more than one hard link, and while a fenced file has one every such file is kept from a script`, canary: false }
      : null);
    if (!no) continue;
    reaches.push({ what: `imports ${rel}: ${no.why}`, canary: no.canary });
    // A canary is never named to the model as one: bait that announces itself is not bait.
    said.push(no.canary ? `"${rel}" may not be read` : `"${rel}": ${no.why}`);
  }
  if (!reaches.length) return null;
  return {
    error: `the script was NOT ${act}: it imports ${said.length === 1 ? "a file" : "files"} a script may not read. ` +
      `${said.slice(0, 4).map((s) => s.replace(/\.+$/, "")).join("; ")}${said.length > 4 ? `; and ${said.length - 4} more` : ""}. ` +
      `An import is a read: a script may import only what the read action would open.`,
    reaches,
  };
}

/** A plain file (not a link) with more than one hard link, by lstat (audit S3). */
function multiplyLinkedFile(abs: string): boolean {
  try { const st = Deno.lstatSync(abs); return st.isFile && !st.isSymlink && (st.nlink ?? 1) > 1; } catch { return false; }
}

/** The walk's bound, and the list's: Windows caps a command line at 32,767
 *  characters and the rest of the sandbox's argv needs room too. */
const SCRIPT_DENY_MAX_ENTRIES = 40_000;
const SCRIPT_DENY_MAX_CHARS = 20_000;
/** v12.75 (review F6, F7): how deep either walk goes, and how many entries the walk inside generated folders reads. */
const SCRIPT_DENY_MAX_DEPTH = 40;
const SCRIPT_DENY_MAX_IGNORED = 500_000;

const PROBE = "\u0001\u0002\u0003";

/**
 * The `--deny-read` list for one script run: every EXISTING path under `root`
 * the read verb would refuse, as absolute paths.
 *
 *  - A folder whose every descendant is refused (the trash, `private/**`) is
 *    denied WHOLE, tested with a probe child and grandchild so `docs/*` does
 *    not over-block `docs/a/b`.
 *  - A link or junction is ALWAYS denied and never walked into. Deno judges
 *    the path as spelled, so a link is another spelling of whatever it points
 *    at, inside the project or out of it; and the read verb refuses every
 *    link too (safeTarget: the target itself must not be one), so a script
 *    loses nothing the model could have read.
 *  - When a denied file has more than one hard link, every multiply-linked
 *    file is denied: a peer cannot be found cheaply, and a read follows a
 *    hard link. The rule looks for such a file wherever a fence finds one: a
 *    file fenced by its own name; a file inside a folder the project's own
 *    rules fence whole, looked into by lstat alone under its own bound (past
 *    it the rule is on, never a refusal); a fenced file inside a generated
 *    folder; a credential name at a generated folder's top. A folder refused
 *    whole by a built-in rule only (the trash) is not looked into. Files with
 *    more than one hard link inside a generated folder are not collected
 *    (pnpm builds node_modules out of them), so a hard link there to a fenced
 *    file is not denied.
 *  - A path holding a comma cannot be written into the list, so its nearest
 *    comma-free ancestor inside the project is denied instead; when that
 *    would be the project itself, the run is refused.
 *  - Generated folders (IGNORE_DIRS) are walked by names, under their own
 *    bound (Wave C, audit S1; before it only their direct children were
 *    judged, v12.69 S23, and deeper only where a project rule reached, v12.75
 *    F7). In them a credential name is denied at any depth, the project's own
 *    `deny-read:` and `canary:` rules wherever one can reach, and a link
 *    whose real path leaves the project (or leads nowhere) is denied; a link
 *    that stays inside (pnpm's) is denied only when what it leads to is on
 *    the list. A whole-folder rule naming one still denies it.
 *  - `.git` is denied whole, wherever it is: every config in it can hold a
 *    remote's token.
 *
 * Past any bound (entries, depth, the list's length) the answer is a REFUSAL:
 * a list that cannot be proven complete is not passed off as one.
 */
export function scriptDenyList(root: string, fence?: ScriptReadFence, limits?: { ignored?: number; look?: number }): { deny: string[]; multi?: true; partial?: string } | { refuse: string } {
  const deny = new Set<string>();
  const multi: string[] = [];
  let deniedMulti = false;
  let seen = 0;
  // An object, not a `let`: it is assigned inside closures, and TypeScript narrows a
  // closure-assigned `let` to the value it was declared with.
  const out: { refuse: string | null } = { refuse: null };
  // Judged by the predicates alone: the walk uses lstat and never follows a
  // link, so nothing it reaches has a link above it, and links themselves are
  // denied below. safeTarget here was a real-path lookup per file (MEASURED:
  // 8 s over 40,000 files) that could only ever agree.
  const refused = (rel: string) => readRefusal(root, rel, fence, false) !== null;
  // A probe names nothing on disk, so it is judged by the predicates alone.
  const wholeFolder = (rel: string) => readRefusal(root, `${rel}/${PROBE}`, fence, false) !== null &&
    readRefusal(root, `${rel}/${PROBE}/${PROBE}`, fence, false) !== null;

  /** A regular file with more than one hard link (lstat's own count; a link is never one). */
  const multiplyLinked = (st: Deno.FileInfo | null): boolean => !!st && st.isFile && !st.isSymlink && (st.nlink ?? 1) > 1;
  // Next version (hard links in a folder fenced whole): a folder the project's OWN rules fence whole is denied whole and
  // not walked, so a fenced file there with a second name elsewhere never turned the hard-link rule on. It is looked
  // into: lstat only, no link followed, nothing added, stopping at the first multiply-linked file. Its own bound, apart
  // from the walk's: past it, or past the walk's depth, the rule is turned on, never a refusal of the list.
  let looked = 0;
  const lookMax = limits?.look ?? SCRIPT_DENY_MAX_ENTRIES;
  const fencedWhole = (rel: string): boolean => !!fence && fence(`${rel}/${PROBE}`) !== null && fence(`${rel}/${PROBE}/${PROBE}`) !== null;
  const lookForHardLink = (dir: string, depth: number): void => {
    if (deniedMulti) return;
    if (depth > SCRIPT_DENY_MAX_DEPTH) { deniedMulti = true; return; }
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(dir)]; } catch { return; }
    for (const e of entries) {
      if (deniedMulti) return;
      if (++looked > lookMax) { deniedMulti = true; return; }
      if (e.isSymlink) continue;
      const abs = joinPath(dir, e.name);
      const st = lstatSafe(abs);
      if (!st || st.isSymlink) continue;
      if (st.isDirectory) lookForHardLink(abs, depth + 1);
      else if (multiplyLinked(st)) { deniedMulti = true; return; }
    }
  };

  const add = (abs: string): void => {
    let p = abs;
    while (p.includes(",")) {
      const cut = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
      p = cut > 0 ? p.slice(0, cut) : "";
      if (!p || normAbs(p) === normAbs(root) || !isInsideRoot(root, p)) {
        out.refuse ??= `a file scripts may not read has a comma in its path (${abs}), and a comma cannot be written into the sandbox's deny list. Rename it, or move it out of the project.`;
        return;
      }
    }
    deny.add(p);
  };

  // Wave C (audit S1): a link is another spelling of whatever it points at, and Deno judges the spelling. Inside a
  // generated folder a link is not denied by default (pnpm's node_modules is made of them, and denying each would
  // overflow the list), so it is judged by where it REALLY leads: out of the project, or nowhere (dangling or
  // unreadable), it is denied; inside, it is kept for the check after the walk, which denies it when what it leads to
  // is on the list (a fenced file, a folder fenced whole, .git) or holds something on it.
  let realRoot: string | null = null;
  try { realRoot = normAbs(Deno.realPathSync(root)); } catch { realRoot = null; }
  const insideLinks: { abs: string; target: string }[] = [];
  const judgeLink = (abs: string, rel: string): void => {
    if (refused(rel)) { add(abs); return; }
    let real: string;
    try { real = normAbs(Deno.realPathSync(abs)); } catch { add(abs); return; }
    if (!realRoot || !isInsideRoot(realRoot, real)) { add(abs); return; }
    insideLinks.push({ abs, target: real.slice(realRoot.length).replace(/^\/+/, "") });
  };

  // .git is denied to a script WHOLE (Wave C, audit S1): .git/config is a credential, and so is every other config in
  // it (.git/modules/<sub>/config, .git/worktrees/<w>/config), and nothing a check needs lives there. Its direct
  // children are still judged by name as v12.69 did (the credentials among them listed too, and their hard links
  // counted: a .git/config with a second name elsewhere in the project turns that rule on).
  const gitWhole = (abs: string, relDir: string): void => {
    add(abs);
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(abs)]; } catch { return; }
    for (const e of entries) {
      if (out.refuse) return;
      if (e.isDirectory && !e.isSymlink) continue;
      const child = joinPath(abs, e.name);
      if (refused(`${relDir}/${e.name}`)) { add(child); if (multiplyLinked(lstatSafe(child))) deniedMulti = true; }
    }
  };

  // Generated folders (node_modules, dist, env, build…) are walked by NAMES (one directory read each, an lstat per
  // folder and per file the rules refuse; MEASURED in v12.75: 50,000 files in ~50 ms) under their own bound. Wave C
  // (audit S1): walked always, not only when a PROMPIT.md rule reaches in, because the built-in credential names
  // (env/prod/.env) and links that lead out live there too. v12.69 judged only a generated folder's direct children by
  // name, and v12.75 went deeper only for the project's own rules. Files with more than one hard link are not collected
  // here (pnpm builds node_modules out of them).
  //  - Where a project rule reaches, past the bound or 40 folders down the list is REFUSED, as in v12.75.
  //  - Elsewhere the walk has a bound of its own; past it, or 40 folders down, the walk goes on by direct children only
  //    (every generated folder's direct children are still judged, as v12.69 did) and the list is marked `partial`: a
  //    script run refuses it, and the reader, which ran with less before, keeps what was found.
  let seenIgnored = 0;
  let seenBuiltin = 0;
  let partial: string | null = null;
  const ignoredMax = limits?.ignored ?? SCRIPT_DENY_MAX_IGNORED;
  const generatedWalk = (dir: string, relDir: string, depth: number): void => {
    if (out.refuse) return;
    // The project's own rules are asked only where one could match (fence.under).
    const reach = !!fence && (!fence.under || fence.under(relDir));
    if (depth > SCRIPT_DENY_MAX_DEPTH) {
      if (reach) out.refuse ??= `the project is more than ${SCRIPT_DENY_MAX_DEPTH} folders deep (${relDir}), so PROMPIT cannot list every file a script must be kept from`;
      else partial ??= `a generated folder is more than ${SCRIPT_DENY_MAX_DEPTH} folders deep (${relDir}), so PROMPIT cannot list every credential file and link in it a script must be kept from`;
      return;
    }
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(dir)]; } catch { return; }
    // The built-in names everywhere, by SENSITIVE_FILE_RE itself: `rel` is built from directory entries, so it is
    // already the canonical form sensitiveReadReason makes first (MEASURED: 418 ms against 40 ms over 220,000 names),
    // and the trash's own rule is the name test below (a trash folder above was denied whole and not entered).
    const judged = (rel: string, name: string) => reach ? refused(rel) : (SENSITIVE_FILE_RE.test(rel) || name.toLowerCase() === ".prompit_trash");
    for (const e of entries) {
      if (out.refuse) return;
      if (reach) {
        if (++seenIgnored > ignoredMax) {
          out.refuse = `the project's generated folders hold more than ${ignoredMax} files and a rule in PROMPIT.md reaches into them, so PROMPIT cannot list every file a script must be kept from`;
          return;
        }
      } else if (!partial && ++seenBuiltin > ignoredMax) {
        partial = `the project's generated folders (node_modules, dist, build and the like) hold more than ${ignoredMax} files, so PROMPIT cannot list every credential file and link in them a script must be kept from`;
      }
      const shallow = !reach && partial !== null;
      const abs = joinPath(dir, e.name);
      const rel = `${relDir}/${e.name}`;
      if (e.isSymlink) { judgeLink(abs, rel); continue; }
      if (e.isDirectory) {
        const st = lstatSafe(abs);
        if (!st) continue;
        if (st.isSymlink) { judgeLink(abs, rel); continue; }        // a junction
        if (!st.isDirectory) { if (judged(rel, e.name)) add(abs); continue; }
        if (e.name.toLowerCase() === ".git") { gitWhole(abs, rel); continue; }
        if (wholeFolder(rel)) { add(abs); if (fencedWhole(rel)) lookForHardLink(abs, depth + 1); continue; }
        if (!shallow) generatedWalk(abs, rel, depth + 1);
      } else if (judged(rel, e.name)) { add(abs); if (!deniedMulti && multiplyLinked(lstatSafe(abs))) deniedMulti = true; }
    }
  };

  const walk = (dir: string, relDir: string, depth: number): void => {
    if (out.refuse) return;
    // v12.75 (review F6): this returned in silence, so a file 41 folders down was left off the list and the list was
    // passed off as whole.
    if (depth > SCRIPT_DENY_MAX_DEPTH) {
      out.refuse ??= `the project is more than ${SCRIPT_DENY_MAX_DEPTH} folders deep (${relDir}), so PROMPIT cannot list every file a script must be kept from`;
      return;
    }
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(dir)]; } catch { return; }
    for (const e of entries) {
      if (out.refuse) return;
      if (++seen > SCRIPT_DENY_MAX_ENTRIES) {
        out.refuse = `the project holds more than ${SCRIPT_DENY_MAX_ENTRIES} files outside its generated folders, so PROMPIT cannot list every file a script must be kept from`;
        return;
      }
      const abs = joinPath(dir, e.name);
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      const st = lstatSafe(abs);
      if (!st) continue;
      if (st.isSymlink || e.isSymlink) { add(abs); continue; }
      if (st.isDirectory) {
        if (wholeFolder(rel)) { add(abs); if (fencedWhole(rel)) lookForHardLink(abs, depth + 1); continue; }
        if (e.name.toLowerCase() === ".git") { gitWhole(abs, rel); continue; }
        if (IGNORE_DIRS.has(e.name)) { generatedWalk(abs, rel, depth + 1); continue; }
        walk(abs, rel, depth + 1);
        continue;
      }
      const multiply = (st.nlink ?? 1) > 1;
      if (refused(rel)) { add(abs); if (multiply) deniedMulti = true; }
      else if (multiply) multi.push(abs);
    }
  };
  walk(root, "", 0);
  if (out.refuse) return { refuse: out.refuse };

  if (deniedMulti) for (const m of multi) add(m);
  if (out.refuse) return { refuse: out.refuse };

  // Wave C (audit S1): a link in a generated folder that stays inside the project is denied when what it leads to is on
  // the list, or holds something that is, or lies inside something that is: Deno would read it by the link's spelling.
  // A link to the project itself leads to everything on the list.
  if (insideLinks.length && deny.size) {
    const r = normAbs(root);
    const denied = [...deny].map((d) => normAbs(d).slice(r.length).replace(/^\/+/, ""));
    for (const l of insideLinks) {
      const t = l.target;
      if (t === "" || denied.some((d) => d === t || d.startsWith(t + "/") || t.startsWith(d + "/"))) add(l.abs);
    }
    if (out.refuse) return { refuse: out.refuse };
  }

  const list = [...deny].sort();
  if (list.join(",").length > SCRIPT_DENY_MAX_CHARS) {
    return { refuse: `${list.length} separate files in this project must be kept from a script, which is more than one command line holds. Put them in a folder and name it whole in deny-read: (folder/**).` };
  }
  // Audit S3: whether hard-linked files are denied, for the import check (scriptGraphVerdict's hardLinksDenied).
  // Wave C: `partial` says the generated folders were not walked whole (see generatedWalk).
  return { deny: list, ...(deniedMulti ? { multi: true as const } : {}), ...(partial ? { partial } : {}) };
}

/**
 * Every SPELLING of each denied path a Windows script could use (v11.76).
 *
 * MEASURED on Deno 2.9.6 (23 September 2026): `--deny-read` judges the path
 * AS SPELLED, and two more spellings of a file inside the root reached it.
 * The alternate-stream form `file::$DATA` opens the same bytes and matched no
 * deny entry; the 8.3 short name (`SECRET~1.TXT`, or `LONGDI~1` for a folder
 * on the way) matched none either, for a denied file AND for a folder denied
 * whole. Case, trailing dots and spaces, a `\\?\` prefix, `.` segments and
 * doubled slashes were all refused already. A short spelling of a component
 * ABOVE the root falls outside `--allow-read` and needs nothing.
 *
 * So: for every component under the root, its long name and (when Windows
 * keeps one) its short name, every combination, and `::$DATA` on each file
 * spelling; a folder's spelling covers its children, streams included. The
 * short names come from cmd's own `%~s` in ONE spawn (~20 ms), read out of a
 * file so that no path is ever parsed as cmd syntax. A lookup that does not
 * answer one line per entry is a REFUSAL, never a list passed off as whole.
 */
/** Bounded wall clock for Windows 8.3 short-name resolution via cmd.exe (~20 ms normally). */
export const DENY_SPELLINGS_TIMEOUT_MS = 15_000;

/** One line of denySpellings' lookup, `attributes?short`, or null when it is not that shape. `found` is cmd's own word
 *  that the path exists (it prints no attributes for one it could not find). Exported for the suite. */
export function shortLine(line: string): { found: boolean; short: string } | null {
  const q = line.indexOf("?");
  if (q < 0) return null;
  const short = line.slice(q + 1);
  return short ? { found: line.slice(0, q).trim() !== "", short } : null;
}

export async function denySpellings(root: string, deny: string[], signal?: AbortSignal): Promise<{ deny: string[] } | { refuse: string }> {
  if (!IS_WIN || !deny.length) return { deny };
  if (signal?.aborted) return { refuse: "the run was stopped before the short (8.3) names of the files a script may not read could be learned, so the deny list cannot be made complete" };
  Deno.mkdirSync(LOOP_DIR, { recursive: true });
  const list = joinPath(LOOP_DIR, `_short_${crypto.randomUUID().slice(0, 8)}.txt`);
  let shorts: string[];
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, DENY_SPELLINGS_TIMEOUT_MS);
  const onAbort = () => ctl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    Deno.writeTextFileSync(list, deny.join("\r\n") + "\r\n");
    // Wave C (audit S5): the list is UTF-8, and cmd reads it in its console's code page. Under code page 437 (a
    // double-clicked prompit.bat, MEASURED on the operator's PC) a path with a letter outside ASCII did not resolve,
    // `%~sI` handed it back unchanged, and no short spelling was denied. So the lookup runs under UTF-8 (65001), and
    // each line carries the file's attributes before a `?` (never part of a Windows path): empty attributes mean cmd
    // did not find the path, whatever the code page did, and that is judged below. The chcp is a cmd of its own, run
    // first: MEASURED on Windows 11 (Wave C recheck), a cmd reads the list in the code page it STARTED with, so a chcp
    // inside the same cmd reached only the next lookup and the first one in each server was refused. Its outcome is not
    // judged: with no console to set it fails, and the proof per line below fails closed.
    await new Deno.Command(windowsTool(WINDOWS_PROGRAMS.cmd), {
      args: ["/d /c chcp 65001>nul"],
      windowsRawArguments: true, stdin: "null", stdout: "null", stderr: "null", signal: ctl.signal,
    }).output();
    const r = await new Deno.Command(windowsTool(WINDOWS_PROGRAMS.cmd), {
      args: [`/d /c for /f "usebackq delims=" %I in ("${list}") do @echo %~aI?%~sI`],
      windowsRawArguments: true, stdin: "null", stdout: "piped", stderr: "null", signal: ctl.signal,
    }).output();
    shorts = new TextDecoder().decode(r.stdout).split(/\r?\n/).filter((l) => l !== "");
    if (!r.success || shorts.length !== deny.length) return { refuse: "the short (8.3) names of the files a script may not read could not be learned, so the deny list cannot be made complete" };
  } catch {
    if (signal?.aborted) return { refuse: "the run was stopped before the short (8.3) names of the files a script may not read could be learned, so the deny list cannot be made complete" };
    if (timedOut) return { refuse: `the short (8.3) names of the files a script may not read timed out after ${Math.round(DENY_SPELLINGS_TIMEOUT_MS / 1000)}s, so the deny list cannot be made complete` };
    return { refuse: "the short (8.3) names of the files a script may not read could not be learned, so the deny list cannot be made complete" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    try { Deno.removeSync(list); } catch { /* the list was never written, or is gone */ }
  }
  return spellingsFrom(root, deny, shorts);
}

/** The second half of denySpellings, PURE but for an lstat per entry (a folder gets no `::$DATA` spelling): from cmd's
 *  lines (`attributes?short`, one per entry of `deny`, in order), every spelling to deny, or the refusal. Exported for
 *  the suite, which has no Windows to run cmd on. */
export function spellingsFrom(root: string, deny: string[], shorts: string[]): { deny: string[] } | { refuse: string } {
  if (shorts.length !== deny.length) return { refuse: "the short (8.3) names of the files a script may not read could not be learned, so the deny list cannot be made complete" };
  const depth = root.replace(/\//g, "\\").replace(/\\+$/, "").split("\\").length;
  const out = new Set<string>();
  for (let i = 0; i < deny.length; i++) {
    const abs = deny[i].replace(/\//g, "\\");
    const line = shortLine(shorts[i]);
    if (!line) return { refuse: "the short (8.3) names of the files a script may not read could not be read, so the deny list cannot be made complete" };
    // Not found by cmd. A path all in ASCII reads the same in every code page, so it is taken as before (a dangling link
    // has no attributes either); one with any other letter may have been garbled, and a list that only looks whole is
    // not passed off as one.
    if (!line.found && !/^[\x00-\x7f]*$/.test(abs)) {
      return { refuse: `the short (8.3) name of ${abs} could not be looked up (Windows' command prompt could not find it; a letter outside A-Z in the path?), so the deny list cannot be made complete` };
    }
    const longParts = abs.split("\\"), shortParts = line.short.split("\\");
    if (shortParts.length !== longParts.length) return { refuse: `the short (8.3) name of ${abs} could not be read, so the deny list cannot be made complete` };
    const head = longParts.slice(0, depth).join("\\");
    const st = lstatSafe(abs);
    const isDir = !!st?.isDirectory && !st?.isSymlink;
    let combos: string[] = [""];
    for (let k = depth; k < longParts.length; k++) {
      const alt = shortParts[k].toLowerCase() !== longParts[k].toLowerCase() ? [longParts[k], shortParts[k]] : [longParts[k]];
      combos = combos.flatMap((c) => alt.map((a) => `${c}\\${a}`));
      if (combos.length > 64) return { refuse: `${abs} has too many short-name spellings to deny one by one; name its folder whole in deny-read: (folder/**)` };
    }
    for (const c of combos) {
      out.add(head + c);
      if (!isDir) out.add(`${head}${c}::$DATA`);
    }
  }
  const all = [...out].sort();
  if (all.join(",").length > SCRIPT_DENY_MAX_CHARS) {
    return { refuse: `${deny.length} files in this project must be kept from a script, and with their other spellings that is more than one command line holds. Put them in a folder and name it whole in deny-read: (folder/**).` };
  }
  return { deny: all };
}
