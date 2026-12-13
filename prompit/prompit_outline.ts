// prompit_outline.ts
// Outlines and the project map: declaration rows per file, the bounded cached map the loop's opening carries, and what neither ever reads (canary, sensitive, deny-read, binaries).
//
// Moved out of prompit_server.ts byte-for-byte (v11.60). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { type EnforceRules, canaryRefusal, denyReadRefusal, modelViewOf } from "./prompit_rules.ts";
import { SNAPSHOT_SKIP_DIRS } from "./prompit_snapshots.ts";
import { joinPath, lstatSafe } from "./prompit_core.ts";
import { BINARY_EXT_RE, sensitiveReadReason, safeTarget, linkedRel } from "./prompit_paths.ts";

/** How much of a too-large file's SHAPE is worth sending. Small, deliberately:
 *  this replaces something that did not fit, so it must not become the new
 *  thing that does not fit. */
export const OUTLINE_MAX_CHARS = 2_400;

export const OUTLINE_MAX_ROWS = 60;

/* ---- the wider outline (media plan Wave 3, T6) ------------------------------
 *
 * Only the `outline` ACTION uses it: the model asked for the shape, so it gets
 * more of it. The project map and the too-large attachment keep the narrow
 * extractor and its caps above, unchanged.
 *
 * What it adds to HEAD_RE, still language-agnostic and still crude on purpose:
 * methods at any depth (JS/TS class bodies, with modifiers, a type parameter
 * and a return type), class fields and object keys holding a function or an
 * arrow, `export default`, enums and namespaces, Python's nested def/class,
 * Rust's pub items, impl blocks and traits, Go's func with a receiver, and
 * Java/C#/Kotlin members behind their modifiers. Lines over
 * OUTLINE_WIDE_LINE_MAX are not tried against these (declarations are short;
 * a minified line is not one). Each is a plain linear pattern, no g flag. */
export const OUTLINE_WIDE_MAX_ROWS = 120;

export const OUTLINE_WIDE_MAX_CHARS = 4_000;

export const OUTLINE_WIDE_LINE_MAX = 300;

/** A statement that looks like `name(...) {` but is not a declaration. */
const NOT_A_DECL = String.raw`(?!(?:if|for|foreach|while|switch|catch|return|else|elif|elseif|do|try|with|using|lock|fixed|synchronized|when|new|typeof|await|yield|throw|super|this|function|case|delete|void|in|of)\b)`;

const JAVA_MODS = String.raw`(?:public|private|protected|internal|static|final|abstract|sealed|override|virtual|async|partial|synchronized|readonly|extern|unsafe|open|suspend|inline|data|const)`;

export const OUTLINE_WIDE_RES: readonly RegExp[] = [
  // A method in a class body at any depth: `  async get<T>(id: string): Promise<T> {`, `  *items() {`, `  #secret() {`.
  new RegExp(String.raw`^\s+(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set|declare)\s+)*\*?\s*${NOT_A_DECL}#?[A-Za-z_$][\w$]*\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^={};]*)?\{\s*$`),
  // A class field holding a function or an arrow, at any depth, typed or not: `  handle = (e: Event): void => {`,
  // `  private run: Fn = async () =>`. Then an object key holding one: `  onClick: (e) => {`. No two pieces of either
  // can take the same characters (each run stops at the character the next piece needs), so a long line costs one pass.
  new RegExp(String.raw`^\s*(?:(?:public|private|protected|static|readonly|override)\s+)*${NOT_A_DECL}#?[A-Za-z_$][\w$]*\s*(?::[^=]*)?=(?![=>])\s*(?:async\b\s*)?(?:function\b|(?:<[^>]*>\s*)?\([^)]*\)[^=;{]*=>|[A-Za-z_$][\w$]*\s*=>)`),
  new RegExp(String.raw`^\s*${NOT_A_DECL}#?[A-Za-z_$][\w$]*\s*:\s*(?:async\b\s*)?(?:function\b|\([^)]*\)[^=;{]*=>|[A-Za-z_$][\w$]*\s*=>)`),
  // `export default`, and JS/TS declarations at any depth, enums and namespaces among them.
  /^\s*export\s+default\b/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:const\s+)?(?:enum|namespace|class|interface)\s+[A-Za-z_$][\w$]*/,
  /^\s*(?:export\s+)?(?:async\s+)?function\*?\s*[A-Za-z_$][\w$]*\s*\(/,
  // Python's def and class at any depth.
  /^\s*(?:async\s+)?(?:def|class)\s+[A-Za-z_]\w*/,
  // Rust: pub items (a bare `const`/`static`/`type` deep in a body is too often a JS local to count), fn and the item
  // kinds no other language spells, traits, impl blocks (`impl<T> Foo for Bar`), macros.
  /^\s*pub(?:\([^)]*\))?\s+(?:(?:async|const|unsafe|default|extern(?:\s+"[^"]*")?)\s+)*(?:fn|struct|enum|trait|union|mod|type|static|const)\s+[A-Za-z_]\w*/,
  /^\s*(?:(?:async|const|unsafe|default|extern(?:\s+"[^"]*")?)\s+)*(?:fn|struct|trait|union|mod)\s+[A-Za-z_]\w*/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl\b/,
  /^\s*macro_rules!\s*[A-Za-z_]\w*/,
  // Go: func with or without a receiver.
  /^func\s*(?:\([^)]*\)\s*)?[A-Za-z_]\w*/,
  // Java, C#, Kotlin: a type or a member behind one or more modifiers.
  new RegExp(String.raw`^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:${JAVA_MODS}\s+)+(?:class|interface|record|enum|struct|object|fun)\s+[A-Za-z_]\w*`),
  new RegExp(String.raw`^\s*(?:${JAVA_MODS}\s+)+[\w<>\[\],.?]+(?:\s*<[^>]*>)?\s+[A-Za-z_]\w*\s*\(`),
];

/**
 * What to send instead of a file that will not fit.
 *
 * Not an excerpt. An excerpt of source code is broken source code: the model
 * reads it as ground truth, reasons from a function whose body was cut in half,
 * and cannot tell which part is missing. What it actually needs is the SHAPE —
 * how big it is, what is in it, and where — plus the one instruction that makes
 * the file reachable anyway: read it in ranges.
 *
 * The heading detector is deliberately crude and language-agnostic. A wrong
 * guess costs one useless line; a clever parser that only works for JavaScript
 * would silently produce nothing for HTML, CSS, Python or Markdown.
 */
/** The shape of a file: every line that looks like a declaration, with its
 *  number. Split out from outlineForPrompt so the `outline` ACTION can use the
 *  same extraction without inheriting its wording — that prose says the file
 *  "has deliberately NOT been pasted", which is true of an oversized
 *  attachment and false of an outline the model asked for. One extractor, two
 *  framings; duplicating it would let them drift. */
export function outlineRows(content: string, wide = false): { rows: string[]; lines: number; truncated: boolean } {
  const lines = content.replace(/\n$/, "").split("\n");
  const rows: string[] = [];
  const maxRows = wide ? OUTLINE_WIDE_MAX_ROWS : OUTLINE_MAX_ROWS;
  const maxChars = wide ? OUTLINE_WIDE_MAX_CHARS : OUTLINE_MAX_CHARS;
  const HEAD_RE = /^\s{0,4}(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var|def|fn|type|interface|struct|impl|module|package)\s+[A-Za-z_$][\w$]*|^\s{0,4}#{1,6}\s+\S|^\s{0,4}<(?:section|main|nav|header|footer|script|style|canvas|body|head)\b|^\s{0,4}[.#][A-Za-z_][\w-]*\s*\{|^\s{0,4}[A-Za-z_$][\w$]*\s*[:=]\s*(?:async\s*)?(?:function|\()/;
  let truncated = false;
  for (let i = 0; i < lines.length; i++) {
    if (rows.length >= maxRows) { truncated = true; break; }
    const l = lines[i];
    if (!HEAD_RE.test(l) && !(wide && l.length <= OUTLINE_WIDE_LINE_MAX && OUTLINE_WIDE_RES.some((re) => re.test(l)))) continue;
    const row = `  ${String(i + 1).padStart(6)}  ${l.trim().slice(0, 110)}`;
    if (rows.join("\n").length + row.length > maxChars) { truncated = true; break; }
    rows.push(row);
  }
  return { rows, lines: lines.length, truncated };
}

/* ---- the project map (v11.21) --------------------------------------------
 *
 * Aider's largest single win, in PROMPIT's terms: a compressed view of every
 * source file's declarations, in the opening message, so the first cycles
 * stop spending their window on read-then-outline to learn where things
 * are. One line per file, the outline's own extractor, most recently
 * touched first, under a character budget. Cached by (mtime, size) so an
 * unchanged project costs one stat walk per cycle and no reads.
 *
 * What it never reads, in the read chokepoint's order: canary files (a map
 * must not be the thing that trips containment), sensitive files, deny-read
 * globs, binaries, anything under the ignored and generated folders, and
 * files over the size cap. Reads happen in this process under safeTarget,
 * as every read does (Sec5 of the ledger).
 */
export const LOOP_MAP_CHARS = 5_000;

export const LOOP_MAP_FILES = 300;

export const LOOP_MAP_ROWS_PER_FILE = 10;

export const LOOP_MAP_FILE_MAX_BYTES = 400_000;

export const REPO_MAP_CACHE = new Map<string, { mtime: number; size: number; line: string }>();

export const REPO_MAP_CACHE_MAX = 2_000;

export function repoMapLine(rel: string, content: string): string {
  const { rows, lines } = outlineRows(content);
  const names = rows.slice(0, LOOP_MAP_ROWS_PER_FILE).map((r) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(r);
    if (!m) return "";
    // The declaration's own name, not the whole line: `function gen(` -> gen@40.
    const nm = /(?:function|class|const|let|var|def|fn|type|interface|struct|impl|module|package)\s+([A-Za-z_$][\w$]*)/.exec(m[2])
      ?? /^#{1,6}\s+(.{1,40})/.exec(m[2]);
    return nm ? `${nm[1].trim()}@${m[1]}` : "";
  }).filter(Boolean);
  return `${rel} (${lines}): ${names.length ? names.join(" ") : "(no declarations found)"}${rows.length > LOOP_MAP_ROWS_PER_FILE ? " …" : ""}`;
}

/** `shown` (v12.38), when given, collects the path of every file the map lists, so the opening's
 *  PROJECT FILES can leave them out instead of naming them twice. */
export function renderRepoMap(root: string, enforce: EnforceRules, budget = LOOP_MAP_CHARS, shown?: Set<string>): string {
  type Cand = { rel: string; abs: string; mtime: number; size: number };
  const cands: Cand[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (cands.length >= LOOP_MAP_FILES || depth > 5) return;
    let entries: Deno.DirEntry[];
    try { entries = [...Deno.readDirSync(dir)]; } catch { return; }
    for (const e of entries) {
      if (cands.length >= LOOP_MAP_FILES) return;
      if (e.isDirectory) {
        if (SNAPSHOT_SKIP_DIRS.has(e.name) || e.name.startsWith(".") || e.name === "node_modules" || e.name === "dist") continue;
        walk(joinPath(dir, e.name), prefix + e.name + "/", depth + 1);
        continue;
      }
      if (!e.isFile) continue;
      const rel = prefix + e.name;
      if (BINARY_EXT_RE.test(rel)) continue;
      if (canaryRefusal(enforce, rel) || sensitiveReadReason(rel) || denyReadRefusal(enforce, rel)) continue;
      const real = linkedRel(root, rel);
      if (real !== null && (canaryRefusal(enforce, real, rel) || sensitiveReadReason(real) || denyReadRefusal(enforce, real))) continue;
      const abs = safeTarget(root, rel);
      if (!abs) continue;
      const st = lstatSafe(abs);
      if (!st || !st.isFile || st.isSymlink || (typeof st.nlink === "number" && st.nlink > 1) || st.size > LOOP_MAP_FILE_MAX_BYTES) continue;
      cands.push({ rel, abs, mtime: st.mtime?.getTime() ?? 0, size: st.size });
    }
  };
  walk(root, "", 0);
  cands.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
  const out: string[] = [];
  let used = 0;
  let count = 0;
  for (const c of cands) {
    const key = c.abs;
    const hit = REPO_MAP_CACHE.get(key);
    let line: string;
    if (hit && hit.mtime === c.mtime && hit.size === c.size) line = hit.line;
    else {
      let content: string;
      try { content = Deno.readTextFileSync(c.abs); } catch { continue; }
      // The rules file as the model is given it (v12.52), so the map's line numbers are the ones a read shows.
      line = repoMapLine(c.rel, modelViewOf(c.rel, content));
      if (REPO_MAP_CACHE.size >= REPO_MAP_CACHE_MAX) REPO_MAP_CACHE.delete(REPO_MAP_CACHE.keys().next().value as string);
      REPO_MAP_CACHE.set(key, { mtime: c.mtime, size: c.size, line });
    }
    if (used + line.length + 1 > budget) break;
    out.push(line); used += line.length + 1; count++;
    shown?.add(c.rel);
  }
  if (!out.length) return "";
  const more = cands.length - count;
  return out.join("\n") + (more > 0 ? `\n…and ${more} more file(s) not shown (budget); outline them if needed.` : "");
}

export function outlineForPrompt(content: string, label: string): string {
  const { rows, truncated } = outlineRows(content);
  const lines = content.replace(/\n$/, "").split("\n");
  return [
    `This file is ${content.length.toLocaleString()} characters over ${lines.length.toLocaleString()} lines, which does NOT fit in your context.`,
    `It has deliberately NOT been pasted: half a file labelled "ground truth" is worse than none, because you cannot tell which half is missing.`,
    `Read the parts you need with a ranged read, for example:`,
    "```read",
    `${label}:1-400`,
    "```",
    rows.length ? `\nWhat is in it, by line number:\n${rows.join("\n")}` : "",
    truncated ? "  …(outline truncated; the file has more)" : "",
  ].filter(Boolean).join("\n");
}

/**
 * The same shape, asked for on purpose.
 *
 * Roughly 800 tokens against the ~2,000 a whole-file read costs, and it hands
 * back the one thing a ranged read and a patch are both written against: line
 * numbers. Reading was measured at 24% of the window in three steps, which is
 * what this exists to reduce.
 */
export function outlineObservation(content: string, label: string): string {
  // T6 (media plan Wave 3): the wider extractor and caps; the map and attachments keep the narrow ones.
  const { rows, lines, truncated } = outlineRows(content, true);
  if (!rows.length) {
    return `[outline ${label}: ${lines.toLocaleString()} line(s), no declarations recognised. ` +
      `It may be data rather than code — read a range if you need the contents.]`;
  }
  const fence = "```";
  return [
    `[outline ${label} — ${rows.length} declaration(s) across ${lines.toLocaleString()} lines.`,
    `This is the SHAPE only, NOT the contents. Read the ranges you need, e.g.`,
    `${fence}read`,
    `${label}:1-200`,
    `${fence}]`,
    rows.join("\n"),
    truncated ? "  …(truncated; the file has more declarations)" : "",
  ].filter(Boolean).join("\n");
}
