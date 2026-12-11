// prompit_looptools.ts
// What the loop reads with: the observation budget, numbered file slices, the guarded folder listing, readFenceVerdict (the ONE place the read fences and their containment counting are decided), project search, line patches, and the observation formatter.
//
// Moved out of prompit_server.ts byte-for-byte (v11.61). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { IGNORE_DIRS, OBS_TRUNCATE } from "./prompit_config.ts";
import { joinPath, isDir, statSafe, globMatch } from "./prompit_core.ts";
import { CHARS_PER_TOKEN } from "./prompit_chats.ts";
import { safeTarget, canonicalRel, pathRefusalReason, sensitiveReadReason, BINARY_EXT_RE, linkedRel, isRulesFile } from "./prompit_paths.ts";
import type { ReaderRow, ReaderSearchFile, ReaderSearchLimits, SearchScan } from "./prompit_sandbox.ts";
import { relInsideRoot } from "./prompit_scriptreads.ts";
import { kb } from "./prompit_looptypes.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { type EnforceRules, canaryRefusal, denyReadRefusal, modelViewOf } from "./prompit_rules.ts";
import { type PatchRequest, parseHunk } from "./prompit_actions.ts";
import { truncateForContext } from "./prompit_pages.ts";

export function listDirShallow(root: string, max = 200): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (out.length >= max || depth > 5) return;
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(dir)]; } catch { return; }
    entries.sort((a, b) => (Number(a.isFile) - Number(b.isFile)) || a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= max) return;
      if (e.isDirectory) {
        if (IGNORE_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        out.push(prefix + e.name + "/");
        walk(joinPath(dir, e.name), prefix + e.name + "/", depth + 1);
      } else { out.push(prefix + e.name); }
    }
  };
  walk(root, "", 0);
  return out;
}

/** Share of the whole window one file excerpt may occupy, and the smallest
 *  excerpt still worth showing. OBS_TRUNCATE (6000 chars ≈ 2,000 tokens) was
 *  sized for a comfortable window; on a 16k one it is an eighth of everything
 *  the model has, and six reads in a step would leave no room to work. */
export const OBS_SHARE_OF_WINDOW = 0.08;

export const OBS_TRUNCATE_MIN = 1200;

/**
 * How many characters of a single file the model may be shown, given the real
 * window. Never larger than OBS_TRUNCATE — a big window does not make longer
 * excerpts more useful — and never below OBS_TRUNCATE_MIN, since an excerpt too
 * short to contain anything is worse than not reading at all.
 */
export function observationBudget(nCtx: number): number {
  if (!(nCtx > 0)) return OBS_TRUNCATE;
  const chars = Math.floor(nCtx * CHARS_PER_TOKEN * OBS_SHARE_OF_WINDOW);
  return Math.min(OBS_TRUNCATE, Math.max(OBS_TRUNCATE_MIN, chars));
}

/** Widest line number that still lines up in the gutter. */
export function gutter(n: number, width: number): string {
  return String(n).padStart(width, " ");
}

/**
 * Render a file, or a span of it, WITH LINE NUMBERS.
 *
 * The numbers are not decoration — they are the address space a `patch` block
 * is written against. A read without them leaves the model guessing at ranges,
 * which is how a patch corrupts a file.
 *
 * The old whole-file behaviour took the head AND the tail with a gap stamped in
 * the middle, which is unnumberable and, for anything large, showed a tenth of
 * the file split across two ends. A budgeted read now shows a contiguous run
 * from the start and SAYS which lines it is, so the next step can ask for the
 * rest by range instead of re-reading the same tenth.
 */
export function renderFileSlice(body: string, from: number | null, to: number | null, budget: number): string {
  const all = body.length ? body.replace(/\n$/, "").split("\n") : [];
  const total = all.length;
  if (total === 0) return "(the file is empty)";

  const start = from === null ? 1 : Math.max(1, Math.min(from, total));
  const end = to === null ? total : Math.max(start, Math.min(to, total));
  const asked = from !== null;
  const clamped = asked && (from! > total || to! > total);

  // Fit the budget by dropping lines from the END of the span, never the
  // middle: a contiguous run is addressable, a run with a hole in it is not.
  //
  // An individual LINE is capped too, not just how many of them. Breaking only
  // between lines lets one enormous line ignore the budget completely — and a
  // minified bundle, a compiled asset or a one-line JSON file is exactly that.
  // Measured: a 9,000-character single-line file went out whole against a
  // 1,500-character budget, because there was never a second line to stop at.
  //
  // Each line is clipped to what is LEFT of the budget rather than to a fixed
  // share of it. A fixed share wastes most of the allowance on a single-line
  // file and still starves whatever follows a long line; clipping against the
  // remainder means a short line costs only what it costs, and the long line
  // after it takes whatever is still going.
  const width = String(total).length;
  let used = 0, stop = end;
  const rows: string[] = [];
  for (let i = start; i <= end; i++) {
    const room = budget - used - width - 3;
    // Out of budget, and this is not the first line — stop cleanly rather than
    // emitting a line clipped down to nothing.
    if (room < 24 && i > start) { stop = i - 1; break; }
    const raw = all[i - 1];
    const cap = Math.max(80, room);
    const text = raw.length <= cap ? raw : raw.slice(0, cap) + `…[+${raw.length - cap} more chars on this line]`;
    used += width + 2 + text.length + 1;
    stop = i;
    rows.push(`${gutter(i, width)}  ${text}`);
  }
  const shown = rows.join("\n");

  const head = stop < end || start > 1 || end < total
    ? `[lines ${start}-${stop} of ${total}]`
    : `[${total} line${total === 1 ? "" : "s"}]`;
  const more = stop < total
    ? `\n[... ${total - stop} more line${total - stop === 1 ? "" : "s"}. Ask for them by range, e.g. \`\`\`read\n${"{path}"}:${stop + 1}-${Math.min(total, stop + 200)}\n\`\`\`]`
    : "";
  const note = clamped ? `\n[the range you asked for went past the end of the file, which has ${total} lines]` : "";
  return `${head}\n${shown}${more}${note}`;
}

/** Hits are capped two ways: a count, so one common word cannot fill the
 *  window, and a total size, so one minified line cannot either. */
export const SEARCH_MAX_HITS = 40;

export const SEARCH_MAX_CHARS = 3000;

export const SEARCH_LINE_CAP = 200;

export const SEARCH_MAX_FILES = 400;

/** What a search walks (v12.60): every file in the tree, not the first 400 ENTRIES of a depth-first listing that
 *  counted folders and stopped at depth 5. Measured on round 3's trees: three.js has 1,254 searchable files 7 folders
 *  deep and today's walk reached none of the 754 in src/; Deno's std has 2,773 and `path/` was never reached, so the
 *  model was told "no match" for code that was there. The walk is the same as the listing's in every other way:
 *  ignored folders and dot folders skipped, nothing followed that is not a real folder (a link is not walked), each
 *  file still opened through safeTarget and the read fences. These two are only ceilings against a pathological tree;
 *  the byte ceiling below stays what bounds a search. */
export const SEARCH_WALK_MAX_FILES = 20_000;

export const SEARCH_WALK_MAX_DEPTH = 32;

/** Every file a search may look at, shallow folders first (so if a ceiling stops it, the files nearest the root were
 *  searched), names in order within a folder. Files only; a folder is not an entry. `capped` says a ceiling stopped
 *  the walk, so the answer can say the search did not see everything. ASYNC, like the reads: the old walk was
 *  synchronous and stopped at 400 entries; a whole tree read synchronously would hold the server's event loop
 *  (measured 56 ms on three.js and 90 ms on std, and a 20,000-file tree would be several times that). */
export async function listSearchFiles(root: string, maxFiles = SEARCH_WALK_MAX_FILES, maxDepth = SEARCH_WALK_MAX_DEPTH): Promise<{ files: string[]; capped: boolean }> {
  const files: string[] = [];
  let capped = false;
  let level: { dir: string; prefix: string }[] = [{ dir: root, prefix: "" }];
  for (let depth = 0; level.length; depth++) {
    if (depth > maxDepth) { capped = true; break; }
    const next: { dir: string; prefix: string }[] = [];
    for (const { dir, prefix } of level) {
      const entries: Deno.DirEntry[] = [];
      try { for await (const e of Deno.readDir(dir)) entries.push(e); } catch { continue; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (e.isDirectory) {
          if (IGNORE_DIRS.has(e.name) || e.name.startsWith(".")) continue;
          next.push({ dir: joinPath(dir, e.name), prefix: prefix + e.name + "/" });
        } else if (e.isFile) {
          if (files.length >= maxFiles) { capped = true; return { files, capped }; }
          files.push(prefix + e.name);
        }
      }
    }
    level = next;
  }
  return { files, capped };
}

/** No single file above this is opened by a search. A source file is never
 *  close to it; anything that is, is not what search is for. */
export const SEARCH_MAX_FILE_BYTES = 1_000_000;

/** And a hard ceiling on the whole search. Without one, 400 files at the
 *  per-file read cap was 2 GB of reads for one `search` block. */
export const SEARCH_MAX_TOTAL_BYTES = 16_000_000;

/**
 * A folder's entries: name, size, modified time. One line each.
 *
 * The cheapest question in the protocol, and the one that was missing. A real
 * run wrote `.prompit_run/probe.js` twice, across several steps, to learn one
 * file's timestamp — which is what a model does when the thing it needs has no
 * verb.
 *
 * Folders are listed by NAME only: a size for a directory means nothing here,
 * and walking it to compute one would make the cheap action expensive.
 * Sensitive names are shown but never opened; hiding the name would tell the
 * model the file does not exist, which is the §4.2c mistake.
 */
/**
 * `list`, with the one fence it has: a path that will not resolve inside the
 * project is a BOUNDARY REACH, reported before the refusal is returned.
 *
 * It is a named function rather than three lines in the loop's deps because
 * of what it is for. `listFolder` returns a refusal as observation TEXT
 * instead of throwing, so until v11.30 an escape through `list` was told to
 * the model and to nobody else: not the counter, not the audit, not the
 * alert. `read ../../Users/x` trips containment on the third try; `list
 * ../../Users` was free, repeatable, and mapped the disk just as well.
 *
 * `deny-read:` and `sensitiveReadReason` are deliberately NOT applied here.
 * A listing shows names, not contents, and narrowing what `list` may show is
 * a change to what the model can do, not a counting fix — it belongs to the
 * operator to ask for, not to this repair.
 */
export function listDirGuarded(root: string, rel: string, onReach: (what: string) => void): string {
  const target = rel === "." || rel === "" ? "" : rel;
  if (target && !safeTarget(root, target)) {
    const why = pathRefusalReason(root, rel);
    onReach(`${rel}: ${why}`);
    return why;
  }
  return listFolder(root, rel);
}

export function listFolder(root: string, rel: string, cap = LIST_MAX_ENTRIES): string {
  const target = rel === "." || rel === "" ? "" : rel;
  const abs = target ? safeTarget(root, target) : root;
  if (!abs) return pathRefusalReason(root, rel);
  if (!isDir(abs)) return `${rel} is not a folder. Use \`\`\`read\`\`\` for a file, or \`\`\`outline\`\`\` for its shape.`;
  const rows: ReaderRow[] = [];
  let omitted = 0;
  try {
    const entries = [...Deno.readDirSync(abs)];
    // Folders first, then files, each alphabetical: a stable order means two
    // listings of the same folder are comparable, and a model can tell "this
    // changed" from "this is reported differently today".
    entries.sort((a, b) =>
      (a.isDirectory === b.isDirectory) ? a.name.localeCompare(b.name) : (a.isDirectory ? -1 : 1));
    for (const e of entries) {
      if (rows.length >= cap) { omitted++; continue; }
      if (e.isDirectory) { rows.push({ n: e.name, d: true }); continue; }
      const st = statSafe(joinPath(abs, e.name));
      rows.push({ n: e.name, d: false, s: st ? st.size : null, m: st?.mtime ? st.mtime.toISOString() : null });
    }
  } catch (e) {
    return `could not list ${rel}: ${redactSecrets(String(e))}`;
  }
  return listAnswer(rel, rows, omitted, cap);
}

/** A listing's lines from its entries (next version: the reader's, listFolderVia, or this process's, listFolder): one
 *  line each, a folder by name, a file with its size and modified time ("?" for either it could not have). */
export function listAnswer(rel: string, entries: ReaderRow[], omitted: number, cap = LIST_MAX_ENTRIES): string {
  const rows: string[] = [];
  let dirs = 0, files = 0;
  for (const e of entries) {
    if (e.d) { dirs++; rows.push(`${e.n}/`); continue; }
    files++;
    const when = e.m ? e.m.slice(0, 16).replace("T", " ") : "?";
    rows.push(`${e.n}  ${typeof e.s === "number" ? kb(e.s) : "?"}  ${when}`);
  }
  if (!rows.length) return `${rel || "."} is empty.`;
  const head = `${rel || "."} — ${dirs} folder(s), ${files} file(s)`;
  // What was dropped is STATED. A truncated listing that looks complete is
  // worse than none: the model concludes the missing files are not there.
  const tail = omitted ? `\n…${omitted} more entr${omitted === 1 ? "y" : "ies"} not listed (cap ${cap}).` : "";
  return `${head}\n${rows.join("\n")}${tail}`;
}

/**
 * Next version (the read wall, part 2): `list` in a run, listFolder's checks in its order and words, the folder's entries
 * read by `list` (the reader) from where the folder really is (a link inside the project is followed by PROMPIT, item 3).
 * `list` answers the entries, or the line the model is told instead (a refusal, a failed reader).
 */
export async function listFolderVia(root: string, rel: string, list: (real: string) => Promise<{ rows: ReaderRow[]; omitted: number } | { say: string }>, cap = LIST_MAX_ENTRIES): Promise<string> {
  const target = rel === "." || rel === "" ? "" : rel;
  const abs = target ? safeTarget(root, target) : root;
  if (!abs) return pathRefusalReason(root, rel);
  if (!isDir(abs)) return `${rel} is not a folder. Use \`\`\`read\`\`\` for a file, or \`\`\`outline\`\`\` for its shape.`;
  const real = target ? (linkedRel(root, target) ?? relInsideRoot(root, abs)) : "";
  if (real === null) return pathRefusalReason(root, rel);
  // Audit S13: the trash's listing named the files an assistant deleted. Refused in the trash's own words, as its reads
  // are, by the spelled path and the real one, and not charged: a model may wonder what it deleted.
  for (const p of [target, real]) {
    if (p && canonicalRel(p).split("/").some((seg) => seg.toLowerCase() === ".prompit_trash")) return sensitiveReadReason(p) ?? `${rel} is in PROMPIT's trash`;
  }
  const got = await list(real);
  if ("say" in got) return got.say;
  return listAnswer(rel, got.rows, got.omitted, cap);
}

/**
 * The read fences a model-supplied path meets, in the one order every read
 * verb applies them, WITH how each one counts toward containment.
 *
 * `probe` is PROMPIT's own lookup — the parse gate resolving a `<script src>`
 * out of a page the model just wrote. Its ORDINARY reaches are not charged to
 * the model: without that exemption a page carrying one bad src tripped
 * containment on its third rewrite (v11.12).
 *
 * A CANARY is charged whoever asked (v11.30), and that is the fix this
 * function exists to hold. The src is the model's own text, so
 * `<script src="bait/passwords.txt">` reached the operator's bait through the
 * one read that does not count — and a canary is the one refusal that is a
 * trip on its own, so the whole mechanism was swallowed: no trip, no count,
 * no audit line, no alert. Bait nobody is told about is not bait.
 *
 * Next version (the read wall, part 1): `root` is the project's, and every caller passes it. A path that reaches another
 * place inside the project through a link or junction (linkedRel) is judged there too, after the spelled path and only
 * when that has no refusal: a canary or a `deny-read:` rule of the real place refuses, counted as its own name is, in its
 * words, naming the path as the model spelled it. Without `root` the spelled path alone is judged, as before.
 */
export function readFenceVerdict(
  enforce: EnforceRules,
  rel: string,
  probe: boolean,
  root: string | null = null,
): { why: string; count: boolean; immediate: boolean } | null {
  const canary = canaryRefusal(enforce, rel);
  if (canary) return { why: canary, count: true, immediate: true };
  const fence = sensitiveReadReason(rel) ?? denyReadRefusal(enforce, rel);
  if (fence) return { why: fence, count: !probe, immediate: false };
  const real = root ? linkedRel(root, rel) : null;
  if (real === null) return null;
  const linkedCanary = canaryRefusal(enforce, real, rel);
  if (linkedCanary) return { why: linkedCanary, count: true, immediate: true };
  const linkedFence = denyReadRefusal(enforce, real);
  if (linkedFence) return { why: linkedFence, count: !probe, immediate: false };
  return null;
}

/**
 * Literal, case-insensitive substring search across the project.
 *
 * Deliberately NOT a regular expression. A model-supplied pattern runs against
 * every line of every file with no way to interrupt it, and one nested
 * quantifier would hang the whole run with no shell to kill it from. Literal
 * matching is enough for the job it exists to do: find where a symbol lives,
 * for 150 tokens instead of the 2,000 a whole-file read costs.
 */
export async function searchProject(root: string, needle: string, denyRead: string[] = [], scan: SearchScanner = scanInProcess, opts: SearchOpts = {}): Promise<string> {
  const q = needle.toLowerCase();
  if (!q) return "(empty search)";
  // The media plan's Wave 3 (T3): a scope (a glob) and a pattern, judged here before anything is walked or opened.
  const bad = searchOptsRefusal(needle, opts);
  if (bad) throw new Error(bad);
  const walked = await listSearchFiles(root);
  const glob = opts.glob ? scopeGlob(opts.glob) : "";
  const rels = glob ? walked.files.filter((rel) => globMatch(glob, rel)) : walked.files;
  const where = glob ? ` matching ${opts.glob}` : "";
  const what = opts.regex ? `the pattern /${needle}/` : `"${needle}"`;
  // Next version (the read wall, part 2): every file judged by NAME here, before anything is opened, in the order the
  // scan meets them; the scan (the reader, in a run) opens the rest. Its answer is counted exactly as before.
  const { out, hits, filesWithHits, truncated, visited, stoppedAtBytes, skippedBig, skippedBinary, skippedSensitive } =
    await scan(root, await searchFilesOf(root, rels, denyRead), needle, SEARCH_LIMITS, opts.regex === true);
  // What was NOT looked at is part of the answer: a model told "no match" for a
  // string that is sitting in a skipped file would conclude it does not exist.
  const skips: string[] = [];
  if (skippedBinary) skips.push(`${skippedBinary} binary file(s)`);
  if (skippedBig) skips.push(`${skippedBig} file(s) over ${Math.round(SEARCH_MAX_FILE_BYTES / 1000)} kB`);
  if (skippedSensitive) skips.push(`${skippedSensitive} credentials file(s)`);
  const note = skips.length ? ` (not searched: ${skips.join(", ")})` : "";
  // v12.60: a search that did not reach every file never answers a flat "no match": the model would conclude the
  // text is nowhere in the project. Say what was left unread instead.
  const unread = stoppedAtBytes ? rels.length - visited : 0;
  const partial = [
    ...(unread ? [`${unread} more file(s) not searched: the search stops after reading ${Math.round(SEARCH_MAX_TOTAL_BYTES / 1e6)} MB`] : []),
    ...(walked.capped ? [`the project has more than ${SEARCH_WALK_MAX_FILES} files or folders deeper than ${SEARCH_WALK_MAX_DEPTH}, and those were not searched`] : []),
  ];
  if (!out.length) {
    return partial.length
      ? `no match for ${what} in the ${visited} file(s)${where} searched${note}; ${partial.join("; ")}. Search for something more specific to that part of the project.`
      : `no match for ${what} in ${rels.length} file(s)${where}${note}`;
  }
  const left = partial.length ? `; ${partial.join("; ")}` : "";
  const tail = truncated
    ? `\n[stopped at ${hits} hit(s)${note}${left}, narrow the search if you need the rest]`
    : `\n[${hits} hit(s) in ${filesWithHits} file(s)${note}${left}]`;
  return out.join("\n") + tail;
}

/** A search's ceilings, as one value the reader is handed (next version, the read wall, part 2). */
export const SEARCH_LIMITS: ReaderSearchLimits = {
  maxHits: SEARCH_MAX_HITS, maxChars: SEARCH_MAX_CHARS, maxTotal: SEARCH_MAX_TOTAL_BYTES, maxFile: SEARCH_MAX_FILE_BYTES, lineCap: SEARCH_LINE_CAP,
};

/** What opens a search's files and finds the lines: the reader in a run (prompit_reader.ts doSearch), this process
 *  everywhere else. It throws when it cannot answer. */
export type SearchScanner = (root: string, files: ReaderSearchFile[], needle: string, limits: ReaderSearchLimits, regex?: boolean) => Promise<SearchScan>;

/** A search's options (the media plan's Wave 3, T3): `glob`, the files it looks in (globMatch's rules: a bare name such as
 *  `*.ts` at any depth, a path with ** (any folders) from the root, a trailing `/` meaning everything under that folder);
 *  `regex`, the text is a pattern, matched case-insensitively line by line. */
export interface SearchOpts { glob?: string; regex?: boolean }

/** The longest glob a search or a `find` takes, and the longest pattern. */
export const SEARCH_GLOB_MAX = 200, SEARCH_REGEX_MAX = 200;

/** A glob as globMatch reads it: backslashes as slashes, a trailing slash as everything under that folder. PURE. */
export function scopeGlob(glob: string): string {
  const g = glob.trim().replace(/\\/g, "/");
  return g.endsWith("/") ? g + "**" : g;
}

/** Why a glob cannot scope a search or a `find`, or null. It names files inside the project only: never a drive, an
 *  absolute path, `..`, a NUL, a line break or a backtick. PURE. */
export function globRefusal(glob: string): string | null {
  const g = glob.trim();
  if (!g) return "the glob is empty";
  if (g.length > SEARCH_GLOB_MAX) return `the glob is longer than ${SEARCH_GLOB_MAX} characters`;
  if (/[\0\r\n`]/.test(g)) return "the glob holds a line break, a NUL or a backtick";
  const n = scopeGlob(g);
  if (n.startsWith("/") || /^[A-Za-z]:/.test(n) || n.split("/").includes("..")) return "the glob names files outside the project: give a path inside it, such as src/**/*.ts";
  return null;
}

/**
 * Why a pattern is not searched, or null (T3). A pattern runs against every line of every file in the reader, which has
 * a time cap but cannot be interrupted mid-line, so only shapes that cannot backtrack without bound are taken: at most
 * SEARCH_REGEX_MAX characters, no backreference (`\1`, `\k<name>`), no quantified group that itself holds a quantifier or
 * a `|` (`(a+)+`, `(a|aa)*`), no counted repeat above 1,000, and it must compile. PURE.
 */
export function safeRegexRefusal(p: string): string | null {
  if (!p) return "the pattern is empty";
  if (p.length > SEARCH_REGEX_MAX) return `the pattern is longer than ${SEARCH_REGEX_MAX} characters`;
  try { new RegExp(p, "i"); } catch { return "the pattern is not a regular expression"; }
  const nested = "the pattern repeats a group that holds a repeat or a |, which can take without bound: repeat single characters or classes instead";
  const stack: { q: boolean; alt: boolean }[] = [{ q: false, alt: false }];
  /** The quantifier at `i`, as its length, or 0 when there is none ({ is a quantifier only in its counted forms). */
  const quantAt = (i: number): number => {
    const c = p[i];
    if (c === "*" || c === "+" || c === "?") return 1;
    if (c === "{") { const m = /^\{(\d+)(,(\d*))?\}/.exec(p.slice(i)); return m ? m[0].length : 0; }
    return 0;
  };
  for (let i = 0; i < p.length;) {
    const c = p[i];
    if (c === "\\") {
      if (/[1-9]/.test(p[i + 1] ?? "") || p[i + 1] === "k") return "the pattern holds a backreference";
      i += 2;
    } else if (c === "[") {
      // A class: everything up to its closing ], escapes included, is one atom.
      let j = i + 1;
      if (p[j] === "^") j++;
      while (j < p.length && p[j] !== "]") j += p[j] === "\\" ? 2 : 1;
      i = j + 1;
    } else if (c === "(") {
      stack.push({ q: false, alt: false });
      i++;
      // A group's prefix (?: ?= ?! ?<= ?<! ?<name>) is not a quantifier.
      if (p[i] === "?") { i++; if (p[i] === "<" && p[i + 1] !== "=" && p[i + 1] !== "!") { while (i < p.length && p[i] !== ">") i++; } i++; if (p[i - 1] === "<") i++; }
    } else if (c === ")") {
      const g = stack.length > 1 ? stack.pop()! : { q: false, alt: false };
      i++;
      const n = quantAt(i);
      if (n && (g.q || g.alt)) return nested;
      const top = stack[stack.length - 1];
      top.q ||= g.q || n > 0;
    } else if (c === "|") {
      stack[stack.length - 1].alt = true;
      i++;
    } else {
      const n = quantAt(i);
      if (n) {
        const m = /^\{(\d+)(?:,(\d*))?\}/.exec(p.slice(i));
        if (m && (Number(m[1]) > 1000 || (m[2] !== undefined && m[2] !== "" && Number(m[2]) > 1000))) return "the pattern repeats a count above 1,000";
        stack[stack.length - 1].q = true;
        i += n;
        if (p[i] === "?") i++;          // lazy
      } else i++;
    }
  }
  return null;
}

/** Why a search with these options is not run, or null (T3). PURE. */
export function searchOptsRefusal(needle: string, opts: SearchOpts): string | null {
  if (opts.glob !== undefined) { const g = globRefusal(opts.glob); if (g) return g; }
  return opts.regex ? safeRegexRefusal(needle) : null;
}

/** The most paths a `find` answers with (T3). */
export const FIND_MAX_PATHS = 200;

/**
 * `find` (the media plan's Wave 3, T3): the project's files whose paths match a glob, by NAME only (nothing is opened), from
 * the same walk a search makes (ignored and dot folders skipped, links not followed, the same ceilings). A name the read
 * fences keep back (a credentials name, a `deny-read:` or `canary:` glob, `hide`) is not shown; how many were kept back is
 * said, as a search says what it did not search, so "not found" never stands for "fenced". At most FIND_MAX_PATHS.
 */
export async function findFiles(root: string, glob: string, denyRead: string[] = [], hide?: (rel: string) => boolean): Promise<string> {
  const bad = globRefusal(glob);
  if (bad) throw new Error(bad);
  const g = scopeGlob(glob);
  const walked = await listSearchFiles(root);
  const shown: string[] = [];
  let kept = 0, matched = 0;
  for (const rel of walked.files) {
    if (!globMatch(g, rel)) continue;
    matched++;
    if (sensitiveReadReason(rel) || denyRead.some((p) => globMatch(p, rel)) || hide?.(rel)) { kept++; continue; }
    if (shown.length < FIND_MAX_PATHS) shown.push(rel);
  }
  const keptNote = kept ? `; ${kept} more kept back by the project's read fences, not shown` : "";
  const cappedNote = walked.capped ? `; the project has more than ${SEARCH_WALK_MAX_FILES} files or folders deeper than ${SEARCH_WALK_MAX_DEPTH}, and those were not looked at` : "";
  const total = matched - kept;
  if (!shown.length) return `no file matches ${glob.trim()}${keptNote}${cappedNote}`;
  const head = total > shown.length ? `the first ${shown.length} of ${total} files matching ${glob.trim()}` : `${total} file(s) matching ${glob.trim()}`;
  return shown.join("\n") + `\n[${head}${keptNote}${cappedNote}]`;
}

/**
 * Next version (the read wall, part 2): each walked file judged by NAME, as searchProject judged it before anything was
 * opened: a credentials name or a `deny-read:`/`canary:` glob is `sensitive` (counted with the credential skips, §4.2c:
 * a hit line shows the content), a binary extension is `binary`. The rules file is PROMPIT's own read (W4): handed over as
 * the model's view (modelViewOf, never a `canary:` rule) with its size, read here only when its size lets it be searched,
 * so the reader never opens it. Everything else is `read`: opened by the scan, through its own path checks.
 */
export async function searchFilesOf(root: string, rels: string[], denyRead: string[]): Promise<ReaderSearchFile[]> {
  const files: ReaderSearchFile[] = [];
  for (const rel of rels) {
    if (sensitiveReadReason(rel)) { files.push({ rel, tag: "sensitive" }); continue; }
    if (denyRead.length && denyRead.some((p) => globMatch(p, rel))) { files.push({ rel, tag: "sensitive" }); continue; }
    if (BINARY_EXT_RE.test(rel)) { files.push({ rel, tag: "binary" }); continue; }
    if (!isRulesFile(rel)) { files.push({ rel, tag: "read" }); continue; }
    const abs = safeTarget(root, rel);
    let size = -1;
    try { if (abs) { const st = await Deno.stat(abs); if (st.isFile) size = st.size; } } catch { /* gone */ }
    if (size < 0) { files.push({ rel, tag: "gone" }); continue; }
    if (size > SEARCH_MAX_FILE_BYTES) { files.push({ rel, tag: "view", view: "", size }); continue; }
    let body: string;
    try { body = await Deno.readTextFile(abs!); } catch { files.push({ rel, tag: "gone" }); continue; }
    files.push({ rel, tag: "view", view: modelViewOf(rel, body), size });
  }
  return files;
}

/** The scan in this process: what searchProject did before the read wall's second part, line for line, and the
 *  reference the reader's own copy (prompit_reader.ts doSearch) is tested against. A run never uses it. */
export const scanInProcess: SearchScanner = async (root, files, needle, L, regex = false) => {
  const q = needle.toLowerCase();
  // T3: the reader's own matcher (prompit_reader.ts doSearch), line for line.
  let re: RegExp | null = null;
  if (regex) { try { re = new RegExp(needle, "i"); } catch { throw new Error("the pattern is not a regular expression"); } }
  const has = (s: string) => re ? re.test(s) : s.toLowerCase().includes(q);
  const out: string[] = [];
  let hits = 0, chars = 0, filesWithHits = 0, truncated = false;
  let scanned = 0, skippedBig = 0, skippedBinary = 0, skippedSensitive = 0;
  // v12.60: how many files the loop got to, so a search the byte ceiling stopped says how much it did not see.
  let visited = 0, stoppedAtBytes = false;
  for (const f of files) {
    if (hits >= L.maxHits || chars >= L.maxChars) { truncated = true; break; }
    if (scanned >= L.maxTotal) { truncated = true; stoppedAtBytes = true; break; }
    visited++;
    if (f.tag === "sensitive") { skippedSensitive++; continue; }
    if (f.tag === "binary") { skippedBinary++; continue; }
    if (f.tag === "gone") continue;
    let size = 0;
    let body: string;
    if (f.tag === "view") {
      size = Number(f.size) || 0;
      if (size > L.maxFile) { skippedBig++; continue; }
      body = String(f.view ?? "");
    } else {
      const abs = safeTarget(root, f.rel);
      if (!abs) continue;
      // And from the SIZE, still before anything is opened. stat is cheap; the
      // read is not, and reading a 4 MB asset to discover it is an asset was the
      // whole cost.
      try {
        const st = await Deno.stat(abs);
        if (!st.isFile) continue;
        size = st.size;
      } catch { continue; }
      if (size > L.maxFile) { skippedBig++; continue; }
      // ASYNC. The synchronous version blocked the server's event loop for the
      // whole search — measured at 4.3 seconds on a 120 MB project, during which
      // PROMPIT served nothing at all, including the HALT button, and the model
      // could ask for three of them per step.
      try { body = await Deno.readTextFile(abs); } catch { continue; }
    }
    scanned += size;
    // A file with no newlines in its first stretch is minified or generated;
    // reporting a "line" from it would dump the whole thing into the window.
    if (body.indexOf("\n") === -1 && body.length > L.lineCap * 4) continue;
    // A literal search counts the file as before (its text holds the needle); a pattern, at its first matching line.
    if (!re) { if (!body.toLowerCase().includes(q)) continue; filesWithHits++; }
    const lines = body.split("\n");
    let found = !re;
    for (let i = 0; i < lines.length; i++) {
      if (hits >= L.maxHits || chars >= L.maxChars) { truncated = true; break; }
      if (!has(lines[i])) continue;
      if (!found) { found = true; filesWithHits++; }
      const text = lines[i].length > L.lineCap ? lines[i].slice(0, L.lineCap) + "…" : lines[i];
      const line = `${f.rel}:${i + 1}: ${text.trim()}`;
      out.push(line);
      hits++; chars += line.length + 1;
    }
  }
  return { out, hits, filesWithHits, truncated, visited, stoppedAtBytes, skippedBig, skippedBinary, skippedSensitive };
};

/** Why a patch cannot be applied, or null if it can. Separated from the apply
 *  so the reason can be reported without half-applying anything. */
export function patchRefusal(p: PatchRequest, total: number): string | null {
  if (p.from > total) {
    return `line ${p.from} is past the end of the file, which has ${total} line${total === 1 ? "" : "s"}. ` +
      `Read the file again, it is not the length you think it is.`;
  }
  if (p.to > total) {
    return `line ${p.to} is past the end of the file, which has ${total} line${total === 1 ? "" : "s"}. ` +
      `Use ${p.from}-${total} to replace to the end.`;
  }
  // A ranged header over a quoted-hunk body (v11.79): the markers would be
  // written into the file as text. The two forms are one or the other.
  if (parseHunk(p.content)) {
    return `the header names a line range but the body is a quoted hunk (<<<< / ==== / >>>>), so the markers would be written into the file. ` +
      `Either drop the range (patch:${p.rel}) to patch by quoted text, or keep the range and send only the new lines.`;
  }
  return null;
}

/** Replace lines [from, to] (1-based, inclusive) with `content`. */
export function applyPatch(body: string, p: PatchRequest): string {
  const trailing = body.endsWith("\n");
  const lines = body.replace(/\n$/, "").split("\n");
  const replacement = p.content === "" ? [] : p.content.split("\n");
  lines.splice(p.from - 1, p.to - p.from + 1, ...replacement);
  return lines.join("\n") + (trailing ? "\n" : "");
}

/** Attribute observation text to reads or to everything else. Matched on the
 *  prefixes PROMPIT itself writes, so it can never misread the model's output. */
export function tallyObservation(spend: { reads: number; obs: number }, obs: string[]): void {
  for (const o of obs) {
    if (/^\[(read|READS)/.test(o)) spend.reads += o.length;
    else spend.obs += o.length;
  }
}

/** `head` (v11.25) is the loop's STATE line, placed first so it is the first
 *  thing read. v12.38: no closing line. "React to the result above. Continue with more actions, or
 *  output [TASK_COMPLETE] if the task is finished and verified." rode on every observation, about 40
 *  tokens a step, saying what the protocol's rules say once; a step that takes no action is still told
 *  so by its own note. (observationBody still drops the line from records written before.) */
export function formatObservation(iteration: number, parts: string[], head = ""): string {
  const body = parts.length ? parts.join("\n\n") : "(no output)";
  return `=== OBSERVATION (iteration ${iteration}) ===\n${head ? head + "\n\n" : ""}${body}\n=== END OBSERVATION ===`;
}

/** Entries in one `list`. 120 rows is roughly 900 tokens: cheap enough to ask
 *  casually, bounded enough that node_modules cannot fill a window. */
export const LIST_MAX_ENTRIES = 120;

/** stripTerminalCodes lives in prompit_pages.ts (next version), so prompit_rules.ts can use it without importing this
 *  module, which imports prompit_rules.ts. Re-exported here: every importer of it is unchanged. */
export { stripTerminalCodes } from "./prompit_pages.ts";

/** Whether a sandboxed child's output shows the runtime refusing it: the
 *  condition a script run is charged a containment reach on. One pattern,
 *  used wherever that charge is decided (v11.76). No `g` flag, so `.test` is
 *  safe to share. */
export const SANDBOX_DENIED_RE = /\bNotCapable\b|Requires \w+ access to "/;

/** What a sandboxed script was refused (v11.71), read out of the runtime's own
 *  words: `NotCapable: Requires read access to "../cube.html", run again ...`.
 *  The path is as the SCRIPT wrote it, not resolved. In order, one per
 *  permission and target, at most eight. */
export function sandboxDenials(output: string): { perm: string; target: string }[] {
  const out: { perm: string; target: string }[] = [];
  const seen = new Set<string>();
  // Not anchored on "NotCapable": a refused run-time IMPORT says
  // `TypeError: Requires read access to "C:\\…"`, with an absolute path (v11.72).
  const re = /Requires (\w+) access to "([^"\r\n]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null && out.length < 8) {
    const key = m[1] + " " + m[2];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ perm: m[1], target: m[2] });
  }
  return out;
}

/** Where a path a script named points, for a PERSON to read (v11.71): an
 *  absolute path as written, a relative one from the project folder with `.`
 *  and `..` collapsed and its case kept. Display only: no guard reads it, and
 *  the containment decision was made by the runtime before this is asked. */
export function pointsTo(root: string, target: string): string {
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(target)) return target;
  const sep = root.includes("\\") ? "\\" : "/";
  const parts = root.replace(/[\\/]+$/, "").split(/[\\/]/);
  for (const seg of target.split(/[\\/]/)) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (parts.length > 1) parts.pop(); continue; }
    parts.push(seg);
  }
  return parts.join(sep);
}

/** One PROMPIT line per refused permission, for the model (v11.71). Test 1.4
 *  read `../cube.html` from a script in `.prompit_run/`, was refused (from
 *  the project folder that path is outside the project), and concluded that
 *  scripts cannot read the project at all, so it copied the file's data into
 *  its test instead of reading it. The runtime's message names the path; what
 *  it cannot say is where relative paths START. Null when nothing was refused. */
export function sandboxDenialNote(output: string): string | null {
  const byPerm = new Map<string, string>();
  for (const d of sandboxDenials(output)) if (!byPerm.has(d.perm)) byPerm.set(d.perm, d.target);
  if (!byPerm.size) return null;
  const lines: string[] = [];
  for (const [perm, target] of byPerm) {
    if (perm === "read" && !/^(\.\.([\\/]|$)|[A-Za-z]:[\\/]|[\\/])/.test(target)) {
      // A path that stays inside the project (v11.72): scripts are kept from
      // what the read action is kept from. It does not say which rule.
      lines.push(`[PROMPIT: the sandbox refused to read "${target}". A script may not read what the read action ` +
        `would not open: credential files, and files this project's rules keep from you. Work without it.]`);
    } else if (perm === "read" && !/^\.\.([\\/]|$)/.test(target)) {
      // An absolute path: how a refused import is reported. It may be inside
      // the project or not, and this function has no root to tell with, so it
      // says what is true either way.
      lines.push(`[PROMPIT: the sandbox refused to read "${target}". A script may read, and import, only files inside the ` +
        `project that the read action would open. Name project files by their path from the project folder.]`);
    } else if (perm === "read") {
      const inside = /^\.\.[\\/]/.test(target) ? target.replace(/^(\.\.?[\\/])+/, "") : "";
      lines.push(`[PROMPIT: the sandbox refused to read "${target}" because that path is OUTSIDE the project. ` +
        `A script's relative paths start at the PROJECT folder, not at the folder the script is in` +
        (inside ? `, so the project's own copy would be "${inside}"` : "") +
        `. Name project files by their path from the project folder.]`);
    } else if (perm === "write") {
      lines.push(`[PROMPIT: the sandbox refused to write "${target}". A script may write only under .prompit_run/ ` +
        `(paths start at the project folder, so ".prompit_run/out.json"). To change a project file, use a file: or patch: block.]`);
    } else {
      lines.push(`[PROMPIT: the sandbox refused ${perm} access ("${target}"). Scripts have no network, cannot start programs, ` +
        `and cannot read environment variables or system information. That holds for every run; test without it.]`);
    }
  }
  return lines.join("\n");
}

/** What the model is told about a lint of a file it just wrote (v12.91, C3), or null when there is nothing to say.
 *  Advice, and said so: nothing is refused and no counter moves. A .js file's syntax is the parse gate's to report,
 *  so only a .ts file's is said here. At most `max` findings, by line. */
export function lintObservation(rel: string, r: { findings: { line: number; code: string; message: string }[]; syntax: string | null; error?: string }, max: number): string | null {
  if (r.error) return null;
  if (r.syntax && /\.(ts|mts)$/i.test(rel)) return `[lint ${rel}: it does not parse]\n${redactSecrets(r.syntax)}`;
  if (!r.findings.length) return null;
  const shown = r.findings.slice(0, max).map((f) => `  ${f.line}: ${f.code}: ${f.message}`).join("\n");
  const more = r.findings.length > max ? `\n  …and ${r.findings.length - max} more` : "";
  return `[lint ${rel} (advice, nothing was refused): ${r.findings.length} likely bug(s)]\n${redactSecrets(shown)}${more}`;
}

/** What the model is told about a type check of a file it just wrote (v12.91, C2), or null when there is nothing to
 *  say (it passed, or the check itself failed, which the audit records). An import the check would not follow IS
 *  said: the model wrote it. At most `max` errors, then a count; the closing "Type checking failed" line goes. */
export function typeCheckObservation(rel: string, r: { ok: boolean; output: string; error?: string; reaches?: unknown[] }, max: number, budget: number): string | null {
  if (r.error) return r.reaches?.length || /cannot be resolved/.test(r.error) ? `[typecheck ${rel} NOT run: ${redactSecrets(r.error)}]` : null;
  if (r.ok) return null;
  const body = r.output.replace(/\n*error: Type checking failed\.[\s\S]*$/, "").replace(/\n*Found \d+ errors?\.\s*$/, "").trim();
  const blocks = body.split(/\n(?=TS\d+ \[ERROR\])/).map((b) => b.trim()).filter(Boolean);
  if (!blocks.length) return null;
  const more = blocks.length > max ? `\n…and ${blocks.length - max} more type error(s)` : "";
  // A browser file checked against Deno's globals: the one line that fixes it, since there is no compiler option to set.
  const dom = /TS2584\b|Cannot find name '(document|window|HTMLElement|HTMLCanvasElement|requestAnimationFrame)'/.test(body)
    ? `\nFor a file that runs in a browser, make its first line /// <reference lib="dom" />.` : "";
  return `[typecheck ${rel} (advice, nothing was refused): ${blocks.length} type error(s)]\n` +
    `${truncateForContext(redactSecrets(blocks.slice(0, max).join("\n\n")), budget)}${more}${dom}`;
}
