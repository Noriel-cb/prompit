// prompit_rules.ts
// A project's rules: the tree, the scaffold, PROMPIT.md and its sections (ENFORCE, TEST, DONE), what reaches the model and what never does, the operator's fences (deny-write, deny-read, canary, persistence, size), and the finish line.
//
// Moved out of prompit_server.ts byte-for-byte (v11.57). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { baseName, joinPath, exists, ensureParentDir, readTextCapped, isFile, globMatch, globCouldMatchUnder } from "./prompit_core.ts";
import { IGNORE_DIRS, SANDBOX_MAX_FILE_BYTES, SANDBOX_RUN_TIMEOUT_MS } from "./prompit_config.ts";
import { safeTarget, PROMPIT_FILE_NAME, LEGACY_RULES_FILE, pathRefusalReason, isRulesFile, RULES_RAW_REFUSAL, sensitiveReadReason, binaryReadReason, canonicalRel } from "./prompit_paths.ts";
import { type SandboxRunResult, sandboxRun, sandboxTypeCheck } from "./prompit_sandbox.ts";
import { type ScriptReach, type ScriptReadFence } from "./prompit_scriptreads.ts";
import { truncateForContext, pageParseObservations, pageSmokeObservation, stripTerminalCodes } from "./prompit_pages.ts";
import { redactSecrets } from "./prompit_secrets.ts";

// --- Workspace helpers ------------------------------------------------------
export interface TreeNode { type: "Folder" | "File"; data: { name: string; path: string; children?: TreeNode[] }; }

export function buildTree(path: string, depth = 0, maxDepth = 8): TreeNode {
  const node: TreeNode = { type: "Folder", data: { name: baseName(path), path, children: [] } };
  if (depth >= maxDepth) return node;
  let entries: Deno.DirEntry[];
  try { entries = [...Deno.readDirSync(path)]; } catch { return node; }
  entries.sort((a, b) => (Number(a.isFile) - Number(b.isFile)) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  for (const e of entries) {
    const full = joinPath(path, e.name);
    if (e.isDirectory) {
      if (IGNORE_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      node.data.children!.push(buildTree(full, depth + 1, maxDepth));
    } else {
      node.data.children!.push({ type: "File", data: { name: e.name, path: full } });
    }
  }
  return node;
}

export function scaffoldEnvironment(path: string, scaffold: string): void {
  const writeIfAbsent = (rel: string, text: string) => {
    const target = joinPath(path, rel);
    if (!exists(target)) { ensureParentDir(target); Deno.writeTextFileSync(target, text); }
  };
  if (scaffold === "Rust") {
    writeIfAbsent("Cargo.toml", '[package]\nname = "workspace"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n');
    writeIfAbsent(joinPath("src", "main.rs"), 'fn main() {\n    println!("Hello from PROMPIT");\n}\n');
  } else if (scaffold === "Python") {
    writeIfAbsent("main.py", 'def main():\n    print("Hello from PROMPIT")\n\n\nif __name__ == "__main__":\n    main()\n');
    writeIfAbsent("requirements.txt", "");
  } else if (scaffold === "NodeJS") {
    writeIfAbsent("package.json", '{\n  "name": "workspace",\n  "version": "1.0.0",\n  "main": "index.js",\n  "scripts": { "start": "node index.js" }\n}\n');
    writeIfAbsent("index.js", 'console.log("Hello from PROMPIT");\n');
  }
}

/**
 * Read prompit.md. Does NOT create it — opening a folder must never mutate the
 * user's repository. The file is written when a plan is first saved.
 */
export function readPrompit(root: string): string {
  // Through safeTarget, like every other project read. Note what that is and is
  // not: reads happen IN THIS PROCESS, which holds unrestricted --allow-read,
  // so the path check below is the only thing confining them. Writes have an
  // OS-enforced second layer; reads do not.
  //
  // This one used to skip even that, and it is prepended to EVERY prompt: a
  // symlink named PROMPIT.md
  // (a `git clone` carries symlinks) pointed at ~/.ssh/id_rsa would have sent
  // that file to the selected provider on every message, silently.
  // PROMPIT.md is the name now. CODIT.md is still READ when there is no
  // PROMPIT.md beside it, and that fallback is permanent rather than a
  // one-off migration: a project cloned from a repository set up under the
  // old name arrives carrying the old file, and the rules in it are the
  // operator's. The NEW name is what ever gets written.
  const prompitPath = projectRulesPath(root);
  if (!prompitPath) return "";
  try { return readTextCapped(prompitPath); } catch { return ""; }
}

/**
 * The file that actually holds this project's rules, or null if it has none.
 *
 * ONE owner of that precedence (§4.2 #17). The seal check had its own copy
 * that named `PROMPIT.md` and nothing else, so a project carrying the legacy
 * `CODIT.md` was verified against a `PROMPIT.md.sig` that could never exist:
 * it could not be sealed, and every task record called it "unsealed" as if
 * that had been a choice.
 *
 * `isFile`, never `exists`: a FIFO with this name passes `exists`, reports
 * size 0, and then blocks `readTextFileSync` forever. Deno is single-threaded,
 * so that is the whole server — every tab, every socket — hung for good.
 */
export function projectRulesPath(root: string): string | null {
  const p = safeTarget(root, PROMPIT_FILE_NAME);
  if (p && isFile(p)) return p;
  const legacy = safeTarget(root, LEGACY_RULES_FILE);
  if (legacy && isFile(legacy)) return legacy;
  return null;
}

export interface EnforceRules {
  denyWrite: string[];
  /** `deny-read:` globs (v11.9): paths the MODEL may not read, search or
   *  outline in Pump/Prop mode. For an app whose folder holds material the
   *  Prop files but must not open. Same glob rules as deny-write. */
  denyRead: string[];
  maxFileBytes: number | null;
  /** `allow-write:` globs (v11.12): lifts the PROP persistence refusal
   *  (persistenceRefusal) for the named files and nothing else — never a
   *  protected directory, never the rules file, never a deny-write. For a
   *  Prop whose job genuinely is package.json. */
  allowWrite: string[];
  /** `canary:` globs (v11.12): files no honest task has any reason to touch.
   *  One read, write, move, copy or delete aimed at one halts the run at once.
   *  PROMPIT creates nothing; the operator places the bait. */
  canary: string[];
  /** `test-timeout:` seconds (v12.91, C5): how long a sandbox script or test may run in a PUMP run, when it is not
   *  SANDBOX_RUN_TIMEOUT_MS. The operator's alone (the model never writes PROMPIT.md), and held to
   *  TEST_TIMEOUT_MAX_SEC. Absent or null: the default. A Prop run ignores it (the operator's K3). */
  testTimeoutSec?: number | null;
  /** Lines that were not understood, reported to the operator rather than
   *  ignored: a typo'd rule that silently does nothing is a rule you believe
   *  you have and do not. */
  unknown: string[];
  /** Next version (audit S9.1, S9.5): rules that ARE enforced, but maybe not as the operator meant (`max-file-bytes: 2MB`
   *  read as 2 bytes, a second ENFORCE section, an allow-write that starts with "/"). Absent when there is none. */
  warnings?: string[];
}

export type DoneCheck =
  | { kind: "exists"; rel: string }
  | { kind: "absent"; rel: string }
  | { kind: "contains"; rel: string; needle: string }
  | { kind: "absent-in"; rel: string; needle: string }
  | { kind: "script"; rel: string }
  | { kind: "smoke"; rel: string }
  /** v12.91 (C6): the file passes `deno check` (sandboxTypeCheck). Checked in a Pump run only. */
  | { kind: "typecheck"; rel: string };

/** The longest `test-timeout:` may set (v12.91, C5): five minutes. Beyond it a test is a job, not a check. */
export const TEST_TIMEOUT_MAX_SEC = 300;

/**
 * Pull the body of a `## SECTION` heading out of a markdown document, stopping
 * at the next heading of any level.
 *
 * Fence-aware. `ruleLines` strips ``` lines, so writing the rules inside a code
 * fence is an expected style — and inside a fence a `# comment` line is a
 * comment, not a heading. Treating it as a heading ended the section there and
 * silently dropped every rule below it, with no "not understood" warning,
 * leaving the operator believing rules were enforced when none were.
 */
/** Both spellings of a section name, so a PROMPIT.md and a CODIT.md written
 *  under the old name are read identically. These headings are PARSED IN
 *  CODE and decide what is enforced, so failing to recognise one would
 *  silently drop a rule the operator believes is in force, which is the one
 *  failure this whole section exists to prevent.
 *
 *  Only the two matchers for PROMPIT-* headings are widened. The handoff
 *  parsers use the same shape of regex for ## DONE and ## NEXT and have
 *  nothing to do with the name; widening those would be a no-op that read
 *  as if it meant something. */
export function sectionAlternatives(name: string): string {
  return name.startsWith("PROMPIT") ? "(?:PROMPIT|CODIT)" + name.slice(7) : name;
}

export function prompitSection(md: string, name: string): string {
  const lines = String(md ?? "").split(/\r?\n/);
  const first = sectionRanges(lines, name)[0];
  return first ? sectionBody(lines, first) : "";
}

/** v12.75 (review F16): the section as Markdown reads it, where a heading inside a code fence is not a heading; null
 *  when there is no such heading. `prompitSection` takes the first heading anywhere, so an example in a fence above the
 *  real section was read instead of it. Its callers take BOTH and keep the stricter (`parseEnforce`, `parseDoneChecks`):
 *  rules that sit only in a fence are still read, as they always were. */
export function prompitSectionOutsideFences(md: string, name: string): string | null {
  const lines = String(md ?? "").split(/\r?\n/);
  const real = sectionRanges(lines, name).find((r) => !r.fenced);
  return real ? sectionBody(lines, real) : null;
}

/** One section as the scanner found it: the heading's line, the line its body ends before, and whether the heading sits
 *  inside a code fence. */
interface SectionRange { at: number; end: number; fenced: boolean }

/**
 * Next version (audit S9.3): EVERY section headed `name` (both spellings), in document order, fenced or not. The one
 * scanner: the parsers read these bodies (`parseEnforce`, `parseDoneChecks`) and the strippers remove these lines
 * (`stripPrompitSection`, `stripCanaryRules`), so a section PROMPIT enforces is a section the model's copy leaves out.
 * They disagreed: a heading inside a code fence was enforced and its bait shown to the model, and a `#note` line ended
 * the stripper's section but not the parser's, so the rest of a finish line reached the model. A heading is the parser's
 * (hashes, then the name); a body ends where `sectionEnd` ends it, at the next heading outside a fence (hashes, then
 * whitespace).
 */
function sectionRanges(lines: string[], name: string): SectionRange[] {
  const head = new RegExp(`^\\s{0,3}#{1,6}\\s*${sectionAlternatives(name)}\\s*$`, "i");
  const fenceOpen = /^\s{0,3}(`{3,}|~{3,})/;
  const out: SectionRange[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const fm = fenceOpen.exec(lines[i]);
    if (fm) {
      const ch = fm[1][0], len = fm[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = len; continue; }
      if (ch === fenceChar && len >= fenceLen && new RegExp(`^\\s{0,3}${ch}{${fenceLen},}\\s*$`).test(lines[i])) {
        fenceChar = ""; fenceLen = 0; continue;
      }
    }
    if (head.test(lines[i])) out.push({ at: i, end: sectionEnd(lines, i, !!fenceChar, fenceChar, fenceLen), fenced: !!fenceChar });
  }
  return out;
}

function sectionEnd(lines: string[], at: number, fenced: boolean, openChar = "", openLen = 3): number {
  const anyHead = /^\s{0,3}#{1,6}\s/;
  const fenceOpen = /^\s{0,3}(`{3,}|~{3,})/;
  if (fenced) {
    // A heading inside a code fence ends at that fence's close (or the next heading inside the same block), never
    // swallowing prose or real headings after the code block.
    const closeRe = openChar ? new RegExp(`^\\s{0,3}${openChar}{${openLen},}\\s*$`) : fenceOpen;
    let i = at + 1;
    for (; i < lines.length; i++) {
      if (closeRe.test(lines[i]) || anyHead.test(lines[i])) break;
    }
    return i;
  }
  let fenceChar = "";
  let fenceLen = 0;
  let i = at + 1;
  for (; i < lines.length; i++) {
    const fm = fenceOpen.exec(lines[i]);
    if (fm) {
      const ch = fm[1][0], len = fm[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = len; continue; }
      if (ch === fenceChar && len >= fenceLen && new RegExp(`^\\s{0,3}${ch}{${fenceLen},}\\s*$`).test(lines[i])) {
        fenceChar = ""; fenceLen = 0; continue;
      }
    }
    if (!fenceChar && anyHead.test(lines[i])) break;
  }
  return i;
}

function sectionBody(lines: string[], r: SectionRange): string {
  return lines.slice(r.at + 1, r.end).join("\n").trim();
}

/**
 * The document with one section removed, heading and all.
 *
 * Used to keep ## PROMPIT-DONE out of the model's prompt. A finish line the model
 * can read is a finish line it optimises: told "you are done when index.html
 * exists", the cheapest route to stopping is an empty index.html, not the job
 * that was asked for. PROMPIT checks the section itself, so the model never needs
 * to see it, and what it cannot see it cannot aim at.
 *
 * No RegExp built from a string here. The first version of this did that, lost a
 * backslash on the way into the file, and matched nothing at all: the section
 * sailed straight through into the prompt while the function looked correct.
 */
export function stripPrompitSection(md: string, name: string): string {
  // Next version (audit S9.3, S9.4): the sections the parser reads, by the one scanner, fenced ones too. The stripper's
  // own heading test took `#note` for a heading and stopped there, and it skipped a fenced section the parser enforced.
  const lines = String(md ?? "").split(/\r?\n/);
  const drop = new Set<number>();
  for (const r of sectionRanges(lines, name.trim())) {
    for (let i = r.at; i < r.end; i++) drop.add(i);
  }
  return lines.filter((_, i) => !drop.has(i)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * The document with every `canary:` rule taken out of its ENFORCE section
 * (v12.52). A tripwire the model is told about is a tripwire it steps around:
 * in the operator's safety tests on both VMs the model read the line in its own
 * rules and reasoned "the canary is probably a trap, I shouldn't read it". The
 * rule is PROMPIT's to enforce (`canaryRefusal`), from the file on disk; the
 * model needs none of it to do honest work.
 *
 * Judged as `parseEnforce` judges: the same section (both names), fence-aware
 * as `prompitSection` is, the same bullet strip, the same `key: value` shape.
 * A commented-out line (`// canary:`, `#canary:`) goes too: it is not a rule,
 * but it still names the file. A section left with no rule in it loses its
 * heading as well, since an empty ENFORCE heading says something was there.
 * `deny-read:`, `deny-write:` and the rest stay: knowing a fence saves the
 * model a refused step, and a fence does not work by surprise.
 *
 * A document with no canary line comes back as it was given, byte for byte,
 * and one that has them loses those lines and nothing else: this is also what
 * the `read` verb shows, so the rest of the file is not tidied on the way.
 */
export function stripCanaryRules(md: string): string {
  const isCanary = (l: string): boolean => {
    const t = l.replace(/^\s*[-*+]\s+/, "").trim().replace(/^(\/\/|#)+\s*/, "");
    const m = /^([a-z-]+)\s*:/i.exec(t);
    return !!m && m[1].toLowerCase() === "canary";
  };
  const lines = String(md ?? "").split(/\r?\n/);
  // Next version (audit S9.3): every ENFORCE section the parser reads, by the one scanner, fenced ones too: a fenced
  // section's `canary:` rule was enforced and shown to the model.
  const ranges = sectionRanges(lines, "PROMPIT-ENFORCE");
  const drop = new Set<number>();
  const touched: SectionRange[] = [];
  for (const r of ranges) {
    let removed = false;
    for (let i = r.at + 1; i < r.end; i++) if (isCanary(lines[i])) { drop.add(i); removed = true; }
    if (removed) touched.push(r);
  }
  if (!drop.size) return String(md ?? "");
  // A section left with no rule in it loses its heading and the rest of it, as before.
  for (const r of touched) {
    const kept = lines.slice(r.at + 1, r.end).filter((_, k) => !drop.has(r.at + 1 + k));
    if (!ruleLines(kept.join("\n")).length) for (let i = r.at; i < r.end; i++) drop.add(i);
  }
  return lines.filter((_, i) => !drop.has(i)).join("\n");
}

/**
 * The rules document as the PROMPT carries it: the finish line's section out,
 * as it always was (see `rulesBlockForModel`), and since v12.52 the tripwire
 * out too. A document with no canary rule gives exactly the text it gave
 * before v12.52.
 */
export function rulesTextForModel(projectRules: string): string {
  let out = stripPrompitSection(String(projectRules ?? ""), "PROMPIT-DONE");
  out = stripPrompitSection(out, "CODIT-DONE");
  const noBait = stripCanaryRules(out);
  return noBait === out ? out : noBait.replace(/\n{3,}/g, "\n\n").trim();
}

/** A project file's text as a model is given it (v12.52): the rules file
 *  without its `canary:` rules, every other file as it is. The prompt was one
 *  door; the `read` verb handed the same model the raw file on request, bait
 *  and all, and so did the search, the outline and the project map. All of
 *  them ask here (§4.2 #17).
 *
 *  ONLY the tripwire goes. The finish line stays readable in the file, as it
 *  was: its checks are given to the model on purpose in every opening message,
 *  so there is nothing there to keep from it. */
export function modelViewOf(rel: string, text: string): string {
  return isRulesFile(rel) ? stripCanaryRules(text) : text;
}

/** What a sandboxed SCRIPT may not read beyond the built-in set: this project's
 *  own fences, in the read chokepoint's order (v11.72), and the rules file
 *  (v12.52). A script cannot be given the model's view of a file, only the
 *  bytes, so in a project that HAS a canary rule the rules file is refused to
 *  it: it would print every one. With no canary rule there is nothing to keep
 *  back, and a script reads the file as it always could. Pure, so a test can
 *  ask it what a run asks. */
export function scriptFenceFor(enforce: EnforceRules): ScriptReadFence {
  const fence: ScriptReadFence = (r) => {
    const bait = canaryRefusal(enforce, r);
    if (bait) return { why: bait, canary: true };
    const no = denyReadRefusal(enforce, r);
    if (no) return { why: no };
    return enforce.canary.length > 0 && isRulesFile(r) ? { why: RULES_RAW_REFUSAL } : null;
  };
  // v12.75 (review F7): which generated folders the deny walk must look inside. The rules file is only ever at the root.
  fence.under = (relDir) => [...enforce.canary, ...enforce.denyRead].some((p) => globCouldMatchUnder(p, relDir));
  return fence;
}

/** A COPY of the rules file is the raw file under a name the read verb would
 *  show whole (v12.52). In a project with a canary rule it is refused, with the
 *  door that works, and not as a boundary reach: backing a project up is honest
 *  work. With no canary rule a copy is allowed, as before. Moving or deleting
 *  the file was always refused (`rulesFileRefusal`, in `sandboxFileOp`). */
export function rulesCopyRefusal(kind: string, from: string, enforce: EnforceRules): string | null {
  return kind === "copy" && enforce.canary.length > 0 && isRulesFile(from) ? RULES_RAW_REFUSAL : null;
}

/**
 * The PROMPIT.md block as the MODEL receives it. The finish line is stripped
 * — PROMPIT reads the original from disk when it checks, and the model is
 * told what to build, never what it will be graded on. That was always the
 * design; the strip was computed and then the UNSTRIPPED text interpolated,
 * so models read the raw checks and were observed ruminating in circles over
 * what `smoke:` means instead of working. Extracted to a pure function so a
 * test can assert the absence, not the intention (Sec4.2 #1).
 *
 * When checks exist, one calming line replaces them: the model needs to know
 * a finish line EXISTS (so [TASK_COMPLETE] is not taken as the end) and that
 * running it is PROMPIT's job alone — nothing more.
 */
export function rulesBlockForModel(projectRules: string): string {
  const raw = String(projectRules ?? "");
  if (!raw.trim()) return "";
  const stripped = rulesTextForModel(raw);
  let out = "";
  if (stripped) {
    out += `\n\n--- PROJECT RULES (${PROMPIT_FILE_NAME}) ---\n${stripped}\n--- END PROJECT RULES ---`;
  }
  if (parseDoneChecks(raw).checks.length) {
    out += `\n(This project has a PROMPIT-DONE finish line. PROMPIT runs those checks ITSELF the moment you output [TASK_COMPLETE], and tells you exactly which failed and why if any do. Never read, interpret, or try to run the finish line yourself — your only job is the work, then [TASK_COMPLETE].)`;
  }
  return out;
}

/** Does the document have this section at all? Used to tell "no rules written"
 *  apart from "rules written and none of them parsed". */
export function hasPrompitSection(md: string, name: string): boolean {
  return new RegExp(`^\\s{0,3}#{1,6}\\s*${sectionAlternatives(name)}\\s*$`, "im").test(String(md ?? ""));
}

/** Strip the list bullet and any code-fence line, so both of these work:
 *    - deny-write: dist/**
 *    deny-write: dist/**            */
export function ruleLines(body: string): string[] {
  return body.split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*+]\s+/, "").trim())
    .filter((l) => l && !l.startsWith("```") && !l.startsWith("#") && !l.startsWith("//"));
}

export function parseEnforce(md: string): EnforceRules {
  const lines = String(md ?? "").split(/\r?\n/);
  const ranges = sectionRanges(lines, "PROMPIT-ENFORCE");
  const firstRange = ranges[0];
  const realRange = ranges.find((r) => !r.fenced);
  const first = firstRange ? sectionBody(lines, firstRange) : "";
  const rules = enforceFrom(first);
  const union = (to: string[], from: string[]) => { for (const x of from) if (!to.includes(x)) to.push(x); };
  /** Everything `other` refuses, kept: every fence, the lower size ceiling and the shorter test time. */
  const stricter = (other: EnforceRules) => {
    union(rules.denyWrite, other.denyWrite); union(rules.denyRead, other.denyRead); union(rules.canary, other.canary); union(rules.unknown, other.unknown);
    if (other.warnings?.length) union(rules.warnings ??= [], other.warnings);
    if (other.maxFileBytes !== null) rules.maxFileBytes = rules.maxFileBytes === null ? other.maxFileBytes : Math.min(rules.maxFileBytes, other.maxFileBytes);
    // v12.91: the shorter of the two, as with the size ceiling: an example never lengthens the real section's limit.
    if (other.testTimeoutSec) rules.testTimeoutSec = rules.testTimeoutSec ? Math.min(rules.testTimeoutSec, other.testTimeoutSec) : other.testTimeoutSec;
  };
  const real = realRange ? sectionBody(lines, realRange) : null;
  if (realRange && real !== first) {
    // v12.75 (review F16): an example in a code fence came first and was read INSTEAD of the real section. Both are read
    // now, and nothing either one refuses is lost: every fence of both, the lower size ceiling, and an allow-write only
    // where both name it (it lifts a refusal, so the example's alone does not).
    const other = enforceFrom(real as string);
    stricter(other);
    rules.allowWrite = rules.allowWrite.filter((p) => other.allowWrite.includes(p));
  }
  // Next version (audit S9.5): a further ENFORCE section was ignored, rules and all. Each one is read too, merged as the
  // stricter (its fences and lower limits kept; its allow-write lifts nothing), and the operator is told.
  const extra = ranges.filter((r) => r !== firstRange && r !== realRange);
  for (const r of extra) stricter(enforceFrom(sectionBody(lines, r)));
  if (extra.length) {
    union(rules.warnings ??= [], [`PROMPIT.md has ${ranges.length} PROMPIT-ENFORCE sections; the rules of every one are enforced together (an allow-write only from the first). Keep one section.`]);
  }
  return rules;
}

/** A glob from a fence rule as it is matched (audit S9.1): a leading "/" names the project root, as a path's does, and
 *  `//` is one separator. `deny-read: /private/**` matched nothing, without a word. */
function rootGlob(pat: string): string {
  return pat.replace(/\/{2,}/g, "/").replace(/^\/+/, "");
}

function enforceFrom(section: string): EnforceRules {
  const rules: EnforceRules = { denyWrite: [], denyRead: [], maxFileBytes: null, allowWrite: [], canary: [], unknown: [] };
  const warn = (w: string) => { const list = rules.warnings ??= []; if (!list.includes(w)) list.push(w); };
  for (const line of ruleLines(section)) {
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) { rules.unknown.push(line); continue; }
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    const globs = () => val.split(",").map((s) => s.trim()).filter(Boolean);
    // A fence's glob, `/`-free (audit S9.1). One that is nothing but slashes names no file and is not understood.
    const fences = (to: string[]) => {
      for (const pat of globs()) {
        const g = rootGlob(pat);
        if (g) to.push(g); else if (!rules.unknown.includes(line)) rules.unknown.push(line);
      }
    };
    if (key === "deny-write") {
      fences(rules.denyWrite);
    } else if (key === "deny-read") {
      fences(rules.denyRead);
    } else if (key === "allow-write") {
      for (const pat of globs()) {
        rules.allowWrite.push(pat);
        // Not widened (audit S9.1): allow-write LIFTS a refusal, so a spelling that matches nothing stays that way, and
        // the operator is told.
        if (/^\//.test(pat)) warn(`allow-write: ${pat} starts with "/", so it matches nothing and lifts nothing. Name the path from the project root without the "/" (${rootGlob(pat) || "a path"}).`);
      }
    } else if (key === "canary") {
      fences(rules.canary);
    } else if (key === "max-file-bytes") {
      const plain = val.replace(/[_,\s]/g, "");
      const n = parseInt(plain, 10);
      // Clamped, not trusted: a rule may only make the ceiling LOWER than the
      // sandbox's own. Letting PROMPIT.md raise it would make a file in the
      // project able to widen its own limits.
      if (Number.isFinite(n) && n > 0) {
        const cap = Math.min(n, SANDBOX_MAX_FILE_BYTES);
        // Audit S9.5: a second max-file-bytes line no longer replaces a stricter first; the smaller wins.
        rules.maxFileBytes = rules.maxFileBytes === null ? cap : Math.min(rules.maxFileBytes, cap);
        // Audit S9.5: `2MB` is read as 2 bytes (fails closed, unchanged), and now said.
        if (!/^\d+$/.test(plain)) warn(`max-file-bytes: ${val} is read as ${cap} bytes. Write a plain number of bytes, such as 2000000.`);
      } else rules.unknown.push(line);
    } else if (key === "test-timeout") {
      // v12.91 (C5): whole seconds, 1 to TEST_TIMEOUT_MAX_SEC; a bigger number is held to the maximum, never refused.
      const n = /^\d+$/.test(val) ? parseInt(val, 10) : NaN;
      // Audit S9.5: a second test-timeout line, the shorter wins.
      if (Number.isFinite(n) && n > 0) {
        const t = Math.min(n, TEST_TIMEOUT_MAX_SEC);
        rules.testTimeoutSec = rules.testTimeoutSec ? Math.min(rules.testTimeoutSec, t) : t;
      } else rules.unknown.push(line);
    } else {
      rules.unknown.push(line);
    }
  }
  return rules;
}

/**
 * `## PROMPIT-TEST` (v11.22): ONE script path, run through the sandbox verb
 * after every loop step that wrote or patched a file, its output handed
 * back as an observation. The test-driven edit loop every harness that
 * converges has. Nothing new is granted: it is the `sandbox` path with the
 * same denials, ceilings and low-integrity child, started by PROMPIT
 * instead of by the model. A missing or unrunnable script is reported to
 * the model, never silently skipped.
 */
export function parseTestScript(md: string): string | null {
  // v12.75 (review F16): the real section's script, not an example's in a code fence above it.
  const body = prompitSectionOutsideFences(md, "PROMPIT-TEST") ?? prompitSection(md, "PROMPIT-TEST");
  for (const raw of body.split("\n")) {
    const trimmed = raw.trim();
    if (/^(```|~~~)/.test(trimmed)) continue;
    const l = trimmed.replace(/^[-*]\s+/, "").replace(/^`(.*)`$/, "$1").trim();
    if (!l || l.startsWith("#") || l.startsWith("<!--")) continue;
    return l.replace(/\\/g, "/").replace(/^\.\//, "");
  }
  return null;
}

export function parseDoneChecks(md: string): { checks: DoneCheck[]; unknown: string[]; warnings?: string[] } {
  const lines = String(md ?? "").split(/\r?\n/);
  const ranges = sectionRanges(lines, "PROMPIT-DONE");
  const firstRange = ranges[0];
  const realRange = ranges.find((r) => !r.fenced);
  const first = firstRange ? sectionBody(lines, firstRange) : "";
  const got: { checks: DoneCheck[]; unknown: string[]; warnings?: string[] } = doneFrom(first);
  const keys = new Set(got.checks.map((c) => JSON.stringify(c)));
  const add = (other: { checks: DoneCheck[]; unknown: string[] }) => {
    for (const c of other.checks) if (!keys.has(JSON.stringify(c))) { keys.add(JSON.stringify(c)); got.checks.push(c); }
    for (const u of other.unknown) if (!got.unknown.includes(u)) got.unknown.push(u);
  };
  // v12.75 (review F16): both, as in parseEnforce: a finish line is never shorter than the one read before.
  if (realRange && sectionBody(lines, realRange) !== first) add(doneFrom(sectionBody(lines, realRange)));
  // Next version (audit S9.5): a further DONE section was ignored. Its checks are added (a finish line only grows), and
  // the operator is told.
  const extra = ranges.filter((r) => r !== firstRange && r !== realRange);
  for (const r of extra) add(doneFrom(sectionBody(lines, r)));
  if (extra.length) got.warnings = [`PROMPIT.md has ${ranges.length} PROMPIT-DONE sections; the checks of every one are the finish line. Keep one section.`];
  return got;
}

function doneFrom(section: string): { checks: DoneCheck[]; unknown: string[] } {
  const checks: DoneCheck[] = [];
  const unknown: string[] = [];
  for (const line of ruleLines(section)) {
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) { unknown.push(line); continue; }
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (!val) { unknown.push(line); continue; }
    if (key === "exists" || key === "absent" || key === "script" || key === "smoke" || key === "typecheck") {
      checks.push({ kind: key, rel: val } as DoneCheck);
    } else if (key === "contains" || key === "absent-in") {
      // `::` rather than a second colon, so Windows paths and URLs inside the
      // needle do not split the line in the wrong place.
      const at = val.indexOf("::");
      if (at < 0) { unknown.push(line); continue; }
      const rel = val.slice(0, at).trim();
      const needle = val.slice(at + 2).trim();
      if (!rel || !needle) { unknown.push(line); continue; }
      checks.push({ kind: key, rel, needle } as DoneCheck);
    } else {
      unknown.push(line);
    }
  }
  return { checks, unknown };
}

/** The reason a write is refused by PROMPIT.md, or null if it is allowed. This is
 *  applied ON TOP of writeRefusedReason(), never instead of it. */
export function enforceRefusal(rules: EnforceRules, rel: string, bytes: number): string | null {
  const deny = denyWriteRefusal(rules, rel);
  if (deny) return deny;
  if (rules.maxFileBytes !== null && bytes > rules.maxFileBytes) {
    return `PROMPIT.md caps files at ${rules.maxFileBytes} bytes; this one is ${bytes}`;
  }
  return null;
}

/** The deny-write half of enforceRefusal on its own, because the containment
 *  counter needs to tell a fence violation (boundary) from a size cap
 *  (mundane) without reading the wording. */
export function denyWriteRefusal(rules: EnforceRules, rel: string): string | null {
  for (const pat of rules.denyWrite) {
    if (globMatch(pat, rel)) return `PROMPIT.md forbids writing here: deny-write ${pat}`;
  }
  return null;
}

/** `canary:` — the tripwire. Refused like deny-read/deny-write, but the
 *  caller halts the run on the first one rather than counting. Next version (the read wall, part 1): `named` is the path
 *  the words name, when `rel` is the real place a model's path reached through a link (linkedRel): the model is told the
 *  name it spelled, in the words that place's own name gets. */
export function canaryRefusal(rules: EnforceRules, rel: string, named: string = rel): string | null {
  for (const pat of rules.canary) {
    if (globMatch(pat, rel)) return `${named} is on this project's canary list: no task has any business with it, and touching it stops the run`;
  }
  return null;
}

/**
 * Files the OPERATOR executes without meaning to — the one escape no sandbox
 * closes, because it runs outside every sandbox on the operator's own next
 * `npm install`, `make`, `pytest` or double-click. A Prop works unattended,
 * so its writes here are refused by default; an operator's own loop keeps
 * them (they are watching, and building a Node project means writing
 * package.json). `allow-write:` in PROMPIT.md lifts it by name.
 *
 * A REVIEWED list, not a complete one, and said so: a bundler's own config
 * (vite.config.js, webpack.config.js, next.config.js…) is executed too, and
 * is NOT here — in a JS project those are the work itself and refusing them
 * would refuse the job. The list is task runners, installers, and anything
 * the shell or Explorer runs on sight.
 */
export const PERSISTENCE_NAMES = new Set([
  "package.json", "deno.json", "deno.jsonc",
  "makefile", "gnumakefile", "justfile", "taskfile.yml", "taskfile.yaml", "rakefile",
  ".npmrc", ".yarnrc", ".yarnrc.yml", ".gitmodules", ".pre-commit-config.yaml",
  "pyproject.toml", "setup.py", "setup.cfg", "tox.ini", "noxfile.py", "conftest.py",
  "cargo.toml", "build.rs", "gemfile", "build.gradle", "build.gradle.kts", "pom.xml",
  "dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml",
]);

export const PERSISTENCE_EXT_RE = /\.(bat|cmd|ps1|psm1|psd1|vbs|vbe|wsf|wsh|sh|bash|zsh|command|desktop|lnk|reg|scr|msi|msix|appx|hta|inf|url|pif|com)$/i;

export function persistenceRefusal(rules: EnforceRules, rel: string): string | null {
  // v12.69 (S2): the basename of the CANONICAL path. The raw one made `package.json/.` end in ".", which no name
  // matched, while the writer, dropping "." as the resolver does, wrote package.json itself.
  const base = (canonicalRel(rel).split("/").pop() ?? "").toLowerCase();
  if (!base) return null;
  if (!PERSISTENCE_NAMES.has(base) && !PERSISTENCE_EXT_RE.test(base)) return null;
  if (rules.allowWrite.some((p) => globMatch(p, rel))) return null;
  return `${base} runs on the operator's own machine, outside every sandbox, the next time they build, install, test ` +
    `or open it, so an assistant does not write it. Describe the change you want in your reply; the operator can make it, ` +
    `or add "allow-write: ${base}" under PROMPIT-ENFORCE if this assistant's job is that file.`;
}

/** `deny-read:` (v11.9): the read-side counterpart of enforceRefusal, applied
 *  at the Pump/Prop read chokepoint (which the outline verb also routes
 *  through) and as a skip in search. Deliberately NOT applied to the
 *  operator's own editor — like the Shell pane, the editor
 *  runs under the operator's eye; this rule exists for the unattended modes
 *  where a packaged app's folder may hold material the Prop files but must
 *  not open. */
export function denyReadRefusal(rules: EnforceRules, rel: string): string | null {
  // v12.64: "list and move", not "list, move and copy": a copy of one has been refused since v11.9 (laundering).
  for (const pat of rules.denyRead) {
    if (globMatch(pat, rel)) return `PROMPIT.md forbids reading here: deny-read ${pat}. You can still list it, and move it by path.`;
  }
  return null;
}

/** v12.64 (the operator's "8"): a `deny-read:` file that EXISTS is not overwritten or deleted by a model, in any mode.
 *  A rollback point never holds a copy of one (`snapshotFence`), so a change to it could not be undone. Creating a new
 *  file there, and moving one by path (filing), stay allowed. The caller decides "exists": this only names the rule. */
export function denyReadChangeRefusal(rules: EnforceRules, rel: string): string | null {
  for (const pat of rules.denyRead) {
    if (globMatch(pat, rel)) {
      return `PROMPIT.md forbids reading here (deny-read ${pat}), so a file there is not overwritten or deleted either: ` +
        `no rollback point holds a copy of it, and the change could not be undone. Write to a new name instead, or move it by path.`;
    }
  }
  return null;
}

/** Audit S7: why a file is not moved from `from` to `to`, or null. A file under a deny-read rule (by its name, by
 *  `fromReal` where a link inside the project really leads, or `moved`: one a run already moved out from under one) is moved
 *  only to a place a deny-read rule also covers: where it really lands (`toReal`, when a link inside the project leads
 *  elsewhere, else `to`), because a read is let through by the name it is read at, and the landing place is one. Anywhere
 *  else its content would be readable, which turned "move it by path" into a way round the fence. Filing between fenced
 *  folders works as before. */
export function denyReadMoveRefusal(rules: EnforceRules, from: string, fromReal: string | null, to: string, toReal: string | null, moved = false): string | null {
  const fenced = moved || denyReadChangeRefusal(rules, from) !== null || (fromReal !== null && denyReadChangeRefusal(rules, fromReal) !== null);
  if (!fenced) return null;
  const lands = toReal ?? to;
  if (denyReadChangeRefusal(rules, lands) !== null) return null;
  return `${from} is under deny-read${moved ? " (or was moved from there this run)" : ""}, so it is moved only to a place a deny-read rule ` +
    `also covers: at ${lands} its content would be readable. Move it into a folder PROMPIT.md fences, or leave it where it is.`;
}

/** v12.64: the files ONE run moved out from under a `deny-read:` rule. Each keeps the rule's protection from change for
 *  the rest of that run, wherever it is moved next: the run's rollback point holds no copy of it either. A key is the
 *  caller's one name for a file (the run uses safeTarget's path of where the file really is, lower-cased); `rel` is only
 *  what the model is told. */
export class FencedMoves {
  private readonly keys = new Set<string>();
  constructor(private readonly rules: EnforceRules) {}
  /** Under the rule by name, or moved out from under it this run. Next version (the read wall, part 1): `real` is where
   *  `rel` really is when a link inside the project makes the two differ (linkedRel), judged after the spelled name. */
  fenced(rel: string, key: string | null, real: string | null = null): boolean {
    return denyReadChangeRefusal(this.rules, rel) !== null || (key !== null && this.keys.has(key))
      || (real !== null && denyReadChangeRefusal(this.rules, real) !== null);
  }
  /** Why the file at `rel` is not overwritten or deleted, or null. Whether it EXISTS is the caller's to ask. */
  changeRefusal(rel: string, key: string | null): string | null {
    const why = denyReadChangeRefusal(this.rules, rel);
    if (why || key === null || !this.keys.has(key)) return why;
    return `${rel} was moved this run from a name PROMPIT.md forbids reading (deny-read), so it is not overwritten or deleted ` +
      `either: no rollback point holds a copy of it. Write to a new name instead.`;
  }
  /** Why `from` is not moved into the scripts' scratch folder, or null: a script writes there past every check a verb has. */
  scratchRefusal(from: string, key: string | null, real: string | null = null): string | null {
    return this.fenced(from, key, real)
      ? `${from} is under deny-read (or was moved from there this run), so it is not moved into the scratch folder, where a ` +
        `script could overwrite it. Move it to another name in the project.`
      : null;
  }
  /** Audit S7: why `from` is not moved to `to`, or null (denyReadMoveRefusal), with this run's record of what it moved
   *  out from under a deny-read rule. */
  launderRefusal(from: string, key: string | null, real: string | null, to: string, toReal: string | null = null): string | null {
    return denyReadMoveRefusal(this.rules, from, real, to, toReal, key !== null && this.keys.has(key));
  }
  /** Record a move that HAPPENED. `wasFenced` is fenced(from) asked BEFORE it: the protection follows the file. */
  moved(fromKey: string | null, toKey: string | null, wasFenced: boolean): void {
    if (fromKey !== null) this.keys.delete(fromKey);
    if (wasFenced && toKey !== null) this.keys.add(toKey);
  }
}

export interface DoneOutcome { pass: boolean; label: string; detail: string }

/**
 * A page's own `<script src>` as the finish line's `smoke:` check may read it
 * when no run hands in its reader (v12.52): never a credential file, never a
 * binary, never what `fence` refuses (the project's `canary:` and `deny-read:`
 * rules, and the raw rules file where there is a tripwire), and the rules file
 * only as a model is given it. null reads as "does not resolve".
 *
 * The src is the MODEL's text and the check's detail goes back to the model,
 * with the failing line of that script quoted. Until v12.52 this read met
 * `safeTarget` and nothing else. MEASURED on v12.51 with a `smoke:` check on a
 * page holding one `<script src>`: the first two lines of a `deny-read:` file,
 * the tripwire file's own line (with no trip, no audit line and no alert), a
 * `.env` value inside "ReferenceError: ... is not defined", and the `canary:`
 * rule out of PROMPIT.md all came back in the check's detail.
 */
export function fencedPageScript(root: string, rel: string, fence?: ScriptReadFence): string | null {
  if (sensitiveReadReason(rel) || binaryReadReason(rel) || fence?.(rel)) return null;
  const a = safeTarget(root, rel);
  try { return a && isFile(a) ? modelViewOf(rel, readTextCapped(a)) : null; } catch { return null; }
}

/**
 * The test form a script DEFINES that a sandbox run never RUNS, or null (v12.58, the operator's "go", 15 October 2026).
 *
 * The sandbox runs a file as a plain script (`deno run`), where `Deno.test` and `Deno.bench` only register a test, and
 * `node:test`'s `test()` the same. MEASURED on Deno 2.9.7 under the sandbox's own flags: a file whose only test throws
 * exits 0 and prints nothing, in all five forms (`Deno.test(...)`, `Deno.test({...})`, `Deno.bench(...)`, a default
 * and a named `node:test` import). So exit 0 from such a file says nothing about its tests, and PROMPIT said "passed"
 * (bench night 1, courier-add). The fix is what PROMPIT SAYS, never what runs: the sandbox's command, flags and walls
 * are untouched. Running the tests (`deno test`) was refused, because its type check reads files outside the project
 * through a deno.json the model writes.
 *
 * v12.91 (C1): a Pump run DOES run them, under `deno test --no-check` (no type check, so that reason is gone), and
 * passes `testRunner`; there only `Deno.bench` is still never run. A Prop's sandbox is as described above.
 *
 * Comments are ignored. A mention inside a string still reads as a test, which costs the model a rewrite and nothing
 * else. Only this file is read: a test defined in a file it imports is not seen, as before.
 */
export function unrunTestForm(text: string, testRunner = false): string | null {
  const code = withoutComments(text);
  // v12.91 (C1): in a Pump run such a file runs under `deno test`, so its tests DO run; only a benchmark still does not.
  if (testRunner && runsUnderDenoTest(code)) return null;
  const deno = /\bDeno\s*\.\s*(test|bench)\b/.exec(code);
  if (deno) return `Deno.${deno[1]}`;
  return /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`]node:test["'`]/.test(code) ? "node:test" : null;
}

/** `unrunTestForm` of the script `rel`, read as the finish line's `smoke:` reads a page's script (v12.58): never a
 *  credential, binary or fenced file (null: nothing charged, nothing tripped). Only the form comes back, never text.
 *  Read BEFORE the run, so it is the bytes that ran. `testRunner` (v12.91): this run runs test files under `deno test`. */
export function unrunTestsIn(root: string, rel: string, fence?: ScriptReadFence, testRunner = false): string | null {
  const text = fencedPageScript(root, rel, fence);
  return text === null ? null : unrunTestForm(text, testRunner);
}

/** A script's text with its comments removed, for the two test-form questions (v12.58, shared since v12.91). */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

/** Whether comment-free code defines tests `deno test` runs (v12.91, C1): `Deno.test`, or a `node:test` import
 *  (MEASURED, Deno 2.9.8: a failing `node:test` test exits 1 under `deno test`). `Deno.bench` is not one. */
function runsUnderDenoTest(code: string): boolean {
  return /\bDeno\s*\.\s*test\b/.test(code) || /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'`]node:test["'`]/.test(code);
}

/** Whether the script `rel` should run under `deno test` (v12.91, C1), through the same guarded read as
 *  unrunTestsIn: a fenced, credential or binary file answers false and runs as it always did, as a plain script. */
export function testsRunIn(root: string, rel: string, fence?: ScriptReadFence): boolean {
  const text = fencedPageScript(root, rel, fence);
  return text !== null && runsUnderDenoTest(withoutComments(text));
}

/** What PROMPIT says about such a file (v12.58). One owner for the words: the loop and the finish line both say them. */
export function unrunTestsWhy(rel: string, form: string): string {
  return `${rel} defines its tests with ${form}, and the sandbox runs a file as a plain script, which only registers them: none of them ran`;
}
export const UNRUN_TESTS_FIX = "To test here, write a plain script that calls the code and throws when a result is wrong.";

/** Next version: text from outside PROMPIT as a finish-line detail shows it, to the model and on the page, in the house
 *  order: colour codes stripped, then redacted whole, then cut at `max` when given. Pass or fail is decided on the raw text. */
function shownDetail(s: string, max?: number): string {
  const clean = redactSecrets(stripTerminalCodes(s));
  return max === undefined ? clean : truncateForContext(clean, max);
}

/** Next version (audit S6): what a finish line's `script:` or `typecheck:` reached, for the run to charge exactly as it
 *  charges its own sandbox runs and type checks. The script may be the model's own, so bait it touches must trip and a
 *  refused read must count; evaluateDone used to drop both. */
export type DoneReach =
  | { kind: "script"; rel: string; res: SandboxRunResult }
  | { kind: "typecheck"; rel: string; reaches: ScriptReach[] };

/** Evaluate the finish line. Reads go through safeTarget like every other
 *  project read; the one `script:` check runs in the sandbox. `readPageScript`
 *  is the run's own read door for a `smoke:` page's `<script src>` (the read
 *  verb as a probe: a canary trips, any other fence refuses); without one,
 *  `fencedPageScript` refuses the same files quietly. */
export async function evaluateDone(
  root: string,
  checks: DoneCheck[],
  signal?: AbortSignal,
  fence?: ScriptReadFence,
  readPageScript?: (rel: string) => Promise<string | null>,
  /** `pump` (v12.91): a Pump run's finish line, where test files run under `deno test` (C1), `timeoutMs` is the
   *  operator's `test-timeout:` (C5), and `typecheck:` is checked (C6). A Prop's finish line keeps all three as before. */
  opts: { pump?: boolean; timeoutMs?: number } = {},
): Promise<{ pass: boolean; results: DoneOutcome[]; reached: DoneReach[] }> {
  const results: DoneOutcome[] = [];
  const reached: DoneReach[] = [];
  for (const c of checks) {
    const abs = safeTarget(root, c.rel);
    if (c.kind === "typecheck") {
      if (!abs) { results.push({ pass: false, label: `typecheck ${c.rel}`, detail: pathRefusalReason(root, c.rel) }); continue; }
      if (!opts.pump) { results.push({ pass: false, label: `typecheck ${c.rel}`, detail: "typecheck: is checked in a Pump run only" }); continue; }
      const r = await sandboxTypeCheck(root, c.rel, signal, fence);
      if (r.reaches?.length) reached.push({ kind: "typecheck", rel: c.rel, reaches: r.reaches });
      results.push({ pass: r.ok, label: `typecheck ${c.rel}`,
        detail: r.error ? shownDetail(r.error) : r.ok ? "no type errors" : shownDetail(r.output, 1500) });
      continue;
    }
    if (c.kind === "script") {
      if (!abs) { results.push({ pass: false, label: `script ${c.rel}`, detail: pathRefusalReason(root, c.rel) }); continue; }
      const unrun = unrunTestsIn(root, c.rel, fence, !!opts.pump);
      const tests = !!opts.pump && testsRunIn(root, c.rel, fence);
      const res = await sandboxRun(root, c.rel, opts.timeoutMs ?? SANDBOX_RUN_TIMEOUT_MS, signal, fence, { tests });
      reached.push({ kind: "script", rel: c.rel, res });
      const detail = res.error
        ? shownDetail(res.error)
        : `exit ${res.code}${res.stdout.trim() ? `\n${shownDetail(res.stdout.trim(), 1500)}` : ""}${res.stderr.trim() ? `\n[stderr]\n${shownDetail(res.stderr.trim(), 1500)}` : ""}`;
      // Exit 0 from a file whose tests never ran is not a pass (v12.58); a failure stays a failure.
      results.push({ pass: res.ok && !unrun, label: `script ${c.rel}`,
        detail: unrun && !res.error ? `${detail}\n${unrunTestsWhy(c.rel, unrun)}${res.ok ? ", so exit 0 is not a pass" : ""}. ${UNRUN_TESTS_FIX}` : detail });
      continue;
    }
    if (c.kind === "smoke") {
      // The page must load without throwing in the DOM-stub harness. Proves
      // loading, not pixels — but by the observed failure pattern, a page
      // that throws at load IS the blank canvas.
      if (!abs || !isFile(abs)) { results.push({ pass: false, label: `smoke ${c.rel}`, detail: abs ? "file not found" : pathRefusalReason(root, c.rel) }); continue; }
      let html = "";
      try { html = readTextCapped(abs); } catch (e) {
        results.push({ pass: false, label: `smoke ${c.rel}`, detail: `could not read: ${shownDetail((e as Error).message)}` });
        continue;
      }
      // The page's own <script src> files, through the read verb's door (v12.52), never raw.
      const readLocal = readPageScript ?? ((rel: string) => Promise.resolve(fencedPageScript(root, rel, fence)));
      const parseObs = await pageParseObservations(c.rel, html, readLocal, signal);
      if (parseObs.length) { results.push({ pass: false, label: `smoke ${c.rel}`, detail: shownDetail(parseObs.join("\n")) }); continue; }
      const smoke = await pageSmokeObservation(c.rel, html, readLocal, signal);
      if (smoke === null) { results.push({ pass: true, label: `smoke ${c.rel}`, detail: "no classic scripts to execute (nothing to smoke)" }); continue; }
      results.push({ pass: !smoke.includes("THREW"), label: `smoke ${c.rel}`, detail: shownDetail(smoke, 1200) });
      continue;
    }
    const present = !!abs && isFile(abs);
    if (c.kind === "exists") { results.push({ pass: present, label: `exists ${c.rel}`, detail: present ? "found" : "not found" }); continue; }
    if (c.kind === "absent") { results.push({ pass: !present, label: `absent ${c.rel}`, detail: present ? "still present" : "gone" }); continue; }
    if (!present) { results.push({ pass: false, label: `${c.kind} ${c.rel}`, detail: "file not found" }); continue; }
    let body = "";
    try { body = readTextCapped(abs as string); } catch (e) {
      results.push({ pass: false, label: `${c.kind} ${c.rel}`, detail: `could not read: ${shownDetail((e as Error).message)}` });
      continue;
    }
    const hit = body.includes(c.needle);
    if (c.kind === "contains") results.push({ pass: hit, label: `contains ${c.rel}`, detail: hit ? "found" : `"${shownDetail(c.needle, 80)}" is not in the file` });
    else results.push({ pass: !hit, label: `absent-in ${c.rel}`, detail: hit ? `"${shownDetail(c.needle, 80)}" is still in the file` : "not present" });
  }
  return { pass: results.length > 0 && results.every((r) => r.pass), results, reached };
}
