// prompit_skills.ts
// Skills: the operator's global set beside the server and a project's own, the merge and its shadowing rule, the body reader, and the index the model is shown.
//
// Moved out of prompit_server.ts byte-for-byte (v11.58). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { readTextCapped, joinPath, isDir, isFile, exists, IS_WIN, lstatSafe } from "./prompit_core.ts";
import { safeTarget, PROJECT_SKILLS_DIR, isInsideRoot, sensitiveReadReason, safeSegment } from "./prompit_paths.ts";
import { SKILLS_DIR } from "./prompit_state.ts";

/** At most this many reach the prompt, and at most this many characters of
 *  index. Same reasoning as the file ledger's caps: a folder of eighty skills
 *  must not rebuild the very problem this exists to solve. */
export const SKILLS_MAX_INDEXED = 12;

export const SKILLS_INDEX_MAX_CHARS = 1_200;

export const SKILL_DESC_MAX = 100;

/** A skill name becomes a filename, so it is pinned to a shape rather than
 *  sanitised. Everything that takes a name from the model runs through this. */
export const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface Skill { name: string; description: string; origin: "global" | "project" }

export function skillsFrom(dir: string, origin: Skill["origin"], caseInsensitive = IS_WIN): Skill[] {
  let entries: Deno.DirEntry[];
  try { entries = [...Deno.readDirSync(dir)]; } catch { return []; }
  const out: Skill[] = [];
  for (const e of entries) {
    if (!e.isFile || !/\.md$/i.test(e.name)) continue;
    const name = e.name.replace(/\.md$/i, "");
    if (!SKILL_NAME_RE.test(name)) continue;
    // v12.75 (review g1 S17): a load opens `<name>.md`, spelt like that. Where file names are case-sensitive (Linux) a
    // `Notes.MD` was listed, offered to the model, and then not found when it asked for "Notes". The list shows only what
    // a load can open; on Windows the two are the same file, so nothing there changes.
    if (!caseInsensitive && e.name !== name + ".md") continue;
    let first = "";
    try {
      const body = readTextCapped(joinPath(dir, e.name), 64 * 1024);
      first = (body.split("\n").find((l) => l.trim().length) ?? "").trim();
    } catch { continue; }
    // A leading markdown heading is how most people will start the file; the
    // hashes are decoration, not description.
    const description = first.replace(/^#{1,6}\s*/, "").slice(0, SKILL_DESC_MAX) || "(no description on the first line)";
    out.push({ name, description, origin });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The project's own skills folder, or null when the project has none. Through
 *  safeTarget like every other path inside a project, so a junction named
 *  `.prompit_skills` cannot lead reads out of the root. */
export function projectSkillsDir(root: string | null | undefined): string | null {
  if (!root) return null;
  const dir = safeTarget(root, PROJECT_SKILLS_DIR);
  return dir && isDir(dir) ? dir : null;
}

/** Every skill available: the operator's global set, plus the project's own
 *  when a root is given. A PROJECT skill SHADOWS a global one of the same
 *  name — the app was written against its own instructions, and an operator's
 *  personal habits must not silently replace them. No-arg callers (the SKILLS
 *  panel, --doctor) see the global set only, exactly as before. */
export function listSkills(root?: string | null): Skill[] {
  const global = skillsFrom(SKILLS_DIR, "global");
  const pdir = projectSkillsDir(root);
  if (!pdir) return global;
  const project = skillsFrom(pdir, "project");
  const shadowed = new Set(project.map((s) => s.name));
  return [...project, ...global.filter((s) => !shadowed.has(s.name))]
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The body of one skill, or null. Refuses any name that is not a bare, known
 *  skill name — the argument arrives from the model, and it becomes a path.
 *  Project first, for the same shadowing reason as the index. */
export function readSkillBody(name: string, root?: string | null): string | null {
  if (!SKILL_NAME_RE.test(name)) return null;
  const pdir = projectSkillsDir(root);
  if (pdir && root) {
    // v12.69 (S8): the file itself through safeTarget, as every other project read goes, and never a link. A lexical
    // check and isFile, which FOLLOWS a link, handed a repository-supplied `.prompit_skills/x.md -> ~/.ssh/id_rsa` to
    // the model. safeTarget refuses a link at the target; the lstat says so again where the next reader looks.
    const rel = `${PROJECT_SKILLS_DIR}/${name}.md`;
    const p = safeTarget(root, rel);
    const own = p ? lstatSafe(p) : null;
    // Belt and braces over the name check: inside the skills folder, not a link,
    // and not a sensitive name (the skill body goes straight to the model).
    if (p && own && own.isFile && !own.isSymlink && isInsideRoot(pdir, p) && !sensitiveReadReason(rel)) {
      try { return readTextCapped(p, 256 * 1024); } catch { /* fall through to global */ }
    }
  }
  const path = joinPath(SKILLS_DIR, name + ".md");
  if (!isInsideRoot(SKILLS_DIR, path) || !isFile(path)) return null;
  try { return readTextCapped(path, 256 * 1024); } catch { return null; }
}

/** A skill's whole text, for the editor. Same validation as readSkillBody. */
export function skillPath(name: string): string | null {
  return skillPathIn(SKILLS_DIR, name);
}

/** A skill's file in `dir`, or null (v12.18). The name must also be a filename
 *  this system takes: SKILL_NAME_RE lets CON, NUL or COM1 through, which
 *  Windows reserves as devices, and safeSegment is the one owner of that rule
 *  (Windows only, as everywhere else, so `aux` stays an ordinary name on Linux). */
export function skillPathIn(dir: string, name: string): string | null {
  if (!SKILL_NAME_RE.test(name) || !safeSegment(name + ".md")) return null;
  const path = joinPath(dir, name + ".md");
  return isInsideRoot(dir, path) ? path : null;
}

/** Rename a skill in `dir` (v12.18), the SKILLS panel's ✎. A name another skill
 *  already has is refused, compared the way the filesystem compares: without
 *  case on Windows, where a change of case alone is the one file renamed, and
 *  exactly on Linux, where `Foo.md` beside `foo.md` is a second skill that a
 *  rename must not overwrite. */
export function renameSkillIn(dir: string, from: string, to: string, caseInsensitive = IS_WIN): { ok: true } | { error: string } {
  if (!skillPathIn(dir, from)) return { error: "that skill name cannot be used" };
  if (!SKILL_NAME_RE.test(to)) {
    return { error: "A skill name must start with a letter or number and contain only letters, numbers, dots, dashes or underscores. It becomes a filename." };
  }
  const dst = skillPathIn(dir, to);
  if (!dst) return { error: `"${to}" cannot be a filename here: Windows reserves CON, PRN, AUX, NUL, COM1-9 and LPT1-9.` };
  if (from === to) return { ok: true };
  const same = (a: string, b: string) => caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
  let names: string[];
  try { names = [...Deno.readDirSync(dir)].map((e) => e.name); } catch { return { error: "the skills folder could not be read" }; }
  const src = names.find((n) => same(n, from + ".md"));
  if (!src || !isFile(joinPath(dir, src))) return { error: `there is no skill called "${from}"` };
  if (names.some((n) => n !== src && same(n, to + ".md"))) return { error: `a skill called "${to}" already exists` };
  Deno.renameSync(joinPath(dir, src), dst);
  return { ok: true };
}

/** Written on first save rather than at startup: an empty folder appearing
 *  beside PROMPIT for a feature nobody uses is clutter. */
export function ensureSkillsDir(): void {
  if (!exists(SKILLS_DIR)) Deno.mkdirSync(SKILLS_DIR, { recursive: true });
}

/** The index that goes in the system prompt, or "" when none are installed. */
export function renderSkillIndex(skills: Skill[]): string {
  if (!skills.length) return "";
  const rows: string[] = [];
  let used = 0;
  for (const s of skills) {
    if (rows.length >= SKILLS_MAX_INDEXED) break;
    const row = `  ${s.name}  —  ${s.description}${s.origin === "project" ? "  (from this project)" : ""}`;
    if (used + row.length > SKILLS_INDEX_MAX_CHARS) break;
    used += row.length;
    rows.push(row);
  }
  const dropped = skills.length - rows.length;
  return [
    `\n--- SKILLS AVAILABLE ---`,
    `Saved instructions you can load when they are relevant. Each costs almost nothing to list and is NOT loaded until you ask for it.`,
    rows.join("\n"),
    dropped > 0 ? `  …and ${dropped} more not listed (the index is capped).` : "",
    `Load ONE with:`,
    "```skill",
    `<name>`,
    "```",
    `Only load a skill you are about to act on. Loading one you do not need spends context you will want for the work.`,
    `--- END SKILLS ---`,
  ].filter(Boolean).join("\n");
}
