// prompit_paths.ts
// The path sandbox and every model-facing path refusal. safeTarget is the single chokepoint; the predicates beside it judge the SAME canonical spelling it resolves.
//
// Moved out of prompit_server.ts byte-for-byte (v11.51). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { IS_WIN, joinPath, lstatSafe, normAbs, parentDir } from "./prompit_core.ts";

/** Per-project rules file. Behaves like a CLAUDE.md: read on open, prepended to
 *  every message, only created when the operator actually saves rules. */
export const PROMPIT_FILE_NAME = "PROMPIT.md";

/** What the rules file was called before PROMPIT. Read, never written. */
export const LEGACY_RULES_FILE = "CODIT.md";

// --- Path sandbox -----------------------------------------------------------
/** Windows' device names, with or without an extension. COM and LPT take the ISO 8859-1 superscript digits ¹ ² ³ too
 *  (security, 6 November 2026: Microsoft's naming-a-file page lists COM¹-COM³ and LPT¹-LPT³ as reserved). The sandbox
 *  worker (prompit_writer.ts) keeps the same list, and a test holds the two equal. */
export const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
/** v12.69 (S7): an 8.3 short name (`GIT~1`, `SECRET~1.TXT`), the same pattern the worker refuses. Windows only. */
export const WIN_SHORT_NAME_RE = /^[^\\/]{1,6}~[0-9]+(\.[^.\\/]{0,3})?$/;

/**
 * Reject a single path segment that could escape the sandbox or resolve to
 * something other than a plain file on Windows.
 *  - `..`                       traversal
 *  - anything containing `:`    drive letters and NTFS alternate data streams
 *                               (`notes.txt:hidden`, `index.html::$DATA`)
 *  - reserved device names      CON, NUL, COM1, LPT1 …
 *  - trailing dot or space      `app.js.` silently collapses to `app.js`
 *  - control chars / wildcards
 */
export function safeSegment(seg: string): boolean {
  if (seg === "" || seg === "." || seg === "..") return false;
  // Banned everywhere: a colon is a drive separator and an NTFS ADS marker,
  // and control characters are never a legitimate filename.
  if (seg.includes(":")) return false;
  // v12.75 (review F18): and DEL (0x7f), as the sandbox worker's own segment test always refused it.
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(seg)) return false;
  // The rest are Windows-only rules. Enforcing them on POSIX would reject
  // ordinary filenames such as `aux.js`, `report?.md` or `weird name .txt`.
  if (IS_WIN) {
    if (/[<>"|?*]/.test(seg)) return false;
    if (/[. ]$/.test(seg)) return false;   // `app.js.` silently becomes `app.js`
    if (WIN_RESERVED_RE.test(seg)) return false;
    // v12.69 (S7): an 8.3 short name aliases a long one, so every NAME-based fence (the credential names, deny-read,
    // canary, the rules file, .git) would judge the alias and open the file. Until now only the worker refused it,
    // so Pep's in-process writes and every read took `GIT~1/hooks/...` or `ENV~1`. The worker's own pattern.
    if (WIN_SHORT_NAME_RE.test(seg)) return false;
  }
  return true;
}

/** Join a model/user-supplied relative path onto a root, or null if unsafe. */
/**
 * RULING on the leading slash, outstanding for several versions and settled
 * here rather than left to be rediscovered.
 *
 * `/src/app.js` is stripped to `src/app.js` and resolved under the project
 * root. It is NOT refused, for one reason: a model writing a leading slash
 * almost always means "from the project root", the same way it writes
 * `C:/Proj/index.html` when it means the right file spelled absolutely. Refusing
 * it would break a common and correct intent to guard against nothing — the
 * containment checks below are absolute and unaffected either way. There is no
 * path, with or without a leading slash, that reaches outside the root.
 *
 * What WAS wrong is that the reinterpretation was silent, so `/etc/hostname`
 * quietly became `<project>/etc/hostname` and read as though it had worked as
 * written. `leadingSlashNote` exists so the caller can say so.
 */
export function leadingSlashNote(rel: string): string | null {
  if (typeof rel !== "string") return null;
  const s = rel.replace(/^\s*res:\/\//i, "").replace(/\\/g, "/");
  if (!/^\/+/.test(s)) return null;
  const stripped = s.replace(/^\/+/, "");
  if (!stripped) return null;
  return `a leading "/" means the project root here, so \`${rel}\` was read as \`${stripped}\`, not as a path on the system drive`;
}

export function resolveInsideRoot(root: string, rel: string): string | null {
  if (typeof rel !== "string") return null;
  const cleaned = rel.replace(/^\s*res:\/\//i, "").replace(/\\/g, "/").replace(/^\/+/, "");
  const parts: string[] = [];
  for (const seg of cleaned.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (!safeSegment(seg)) return null;
    parts.push(seg);
  }
  if (parts.length === 0) return null;
  let p = root;
  for (const seg of parts) p = joinPath(p, seg);
  return p;
}

/** Containment test that actually collapses `..` before comparing. */
export function isInsideRoot(root: string, abs: string): boolean {
  const r = normAbs(root);
  const a = normAbs(abs);
  if (!r) return false;
  return a === r || a.startsWith(r.endsWith("/") ? r : r + "/");
}

/**
 * Defeat symlinks and Windows junctions: resolve the nearest EXISTING ancestor
 * of `abs` to its real path and re-check containment against the real root.
 * A lexical check alone cannot see that `<root>/link` points at C:\Windows.
 */
export function realPathInsideRoot(root: string, abs: string): boolean {
  return realLocation(root, abs).inside;
}

/**
 * Where `abs` really is (v12.69, S6): its nearest existing ancestor resolved, links and junctions followed, with the
 * rest of the path appended. `inside` is realPathInsideRoot's answer, unchanged. `redirectedTo` is the root-relative
 * real path when a link on the way makes it differ from the spelled one (compared as normAbs compares, so case alone
 * on Windows is no difference), else null.
 *
 * Why it is needed: containment alone let a link that stays INSIDE the project carry a path past every NAME-based
 * guard. With `docs -> .github` in a cloned repository, `docs/workflows/x.yml` passed writeRefusedReason and landed in
 * `.github/workflows/`; the same route reached `.git/hooks`, `outbox/approved`, `PROMPIT.md` and `.env`.
 */
function realLocation(root: string, abs: string): { inside: boolean; redirectedTo: string | null } {
  const no = { inside: false, redirectedTo: null };
  let realRoot: string;
  try { realRoot = Deno.realPathSync(root); } catch { return no; }
  // The target itself must not be a symlink. statSync FOLLOWS links, so a
  // symlink whose target does not exist yet looked like "nothing here" and the
  // subsequent write followed it straight out of the sandbox.
  const own = lstatSafe(abs);
  if (own && own.isSymlink) return no;
  let probe = abs;
  for (let i = 0; i < 128; i++) {
    // lstat, not stat: a dangling symlink ancestor must be seen, not skipped.
    if (lstatSafe(probe)) {
      let realProbe: string;
      try { realProbe = Deno.realPathSync(probe); } catch { return no; }
      if (!isInsideRoot(realRoot, realProbe)) return no;
      const below = (full: string, base: string): string | null =>
        full === base ? "" : full.startsWith(base.endsWith("/") ? base : base + "/") ? full.slice(base.length).replace(/^\/+/, "") : null;
      const spelled = below(normAbs(abs), normAbs(root));
      const rest = below(normAbs(abs), normAbs(probe));
      const real = rest === null ? null : below(normAbs(realProbe) + (rest ? "/" + rest : ""), normAbs(realRoot));
      return { inside: true, redirectedTo: spelled !== null && real !== null && real !== spelled ? real : null };
    }
    const parent = parentDir(probe);
    if (parent === null || parent === "" || parent === probe) return no;
    probe = parent;
  }
  return no;
}

/** Why a path a link sends to `to` (a root-relative real path) is refused, or null (v12.69, S6). The places PROMPIT
 *  guards BY NAME, for every caller of safeTarget: what other tools run (.git, .github, .claude…), the outbox's decided
 *  folders and the courier's, the trash and the skills, the rules file and the kill switch, and the credential names.
 *  Reached by their own name these keep their own rules (reading .github/workflows/ci.yml stays allowed); reached through a link,
 *  which no task needs, they are refused. The PROJECT's own fences (deny-read, deny-write, canary) are judged on the
 *  spelled path first and then, through linkedRel, on this real one too (next version, the read wall's first part): a
 *  fenced file is refused however a model's path reaches it. (CLAUDE.md §4.1, which said the spelled path only, is the
 *  operator's to change to match.) */
export function linkedTargetFault(to: string): string | null {
  return writeRefusedReason(to) ?? rulesFileRefusal(to) ?? sensitiveReadReason(to);
}

/** Next version (the read wall, part 1): where a model's path `rel` really is, root-relative, when a link or junction on
 *  the way, inside the project, makes that differ from the spelled path; else null. realLocation's `redirectedTo`, the one
 *  answer safeTarget already uses, and nothing else: a path that leaves the project or is a link itself answers null here,
 *  and safeTarget refuses it. The project's fences (deny-read, deny-write, canary, and the rules that ride with them) judge
 *  the spelled path first, in today's words, and then this one: `docs/x.txt` with `docs -> private` is `private/x.txt`. */
export function linkedRel(root: string, rel: string): string | null {
  if (!root || leadingSlashReach(root, rel)) return null;
  const abs = resolveInsideRoot(root, rel);
  if (!abs || !isInsideRoot(root, abs)) return null;
  const loc = realLocation(root, abs);
  return loc.inside ? loc.redirectedTo : null;
}

/** The single chokepoint for every project-relative filesystem access. */
/**
 * Directories whose contents are executed by OTHER tools, without anyone
 * choosing to run them.
 *
 * A `.git/hooks/post-commit` written by the model runs on the operator's next
 * commit — from their own shell, with no PROMPIT dialog anywhere in the story.
 * On Windows, Git ignores the POSIX exec bit, so a plain text write is enough.
 * `.husky` and `.vscode/tasks.json` have the same shape. None of these are
 * things an assistant needs to write, so writing them is refused outright;
 * reading them is unaffected.
 */
/** A project's own skills folder (v10.92), declared beside the other protected
 *  names because `writeRefusedReason` refuses writes into it and a constant a
 *  guard reads must be declared above it (the v11.19 TDZ lesson). */
export const PROJECT_SKILLS_DIR = ".prompit_skills";

export const NO_WRITE_DIRS = new Set([
  ".git", ".husky", ".vscode", ".idea",
  // CI definitions run on the next push, on someone else's machine, with the
  // repository's secrets. The same failure as .git/hooks, one directory over.
  ".github", ".circleci", ".gitlab-ci.yml", ".devcontainer",
  // #19: same category — files another tool runs without anyone choosing
  // to. A Prop is not the one who gets to decide what Claude Code's own
  // project settings allow.
  ".claude",
  // v12.69 (S25): the other CLIs' project settings, which name the commands and MCP servers they start (Claude Code's
  // .mcp.json, Gemini's, Codex's and Cursor's folders), and the other CI systems' definitions.
  ".mcp.json", ".gemini", ".codex", ".cursor",
  "jenkinsfile", ".travis.yml", "azure-pipelines.yml", "bitbucket-pipelines.yml", ".buildkite", ".drone.yml",
]);

/* ------------------------------- the outbox --------------------------------
 *
 * The courier pattern's airlock (v11.16). A Prop that must reach the world
 * writes a REQUEST — `outbox/<name>.json`, a declared shape and nothing
 * else — and a person approves it in PROJECTS before the courier (the
 * operator's own process, outside every sandbox) carries it. The decided
 * folders are the model's to read and never to write: approving your own
 * mail is a boundary reach, and the counter treats it as one.
 */
export const OUTBOX_DIR = "outbox";

export const OUTBOX_DECIDED = new Set(["approved", "rejected", "sent", "failed"]);

/** The folder inside a project's inbox/ where the courier writes what people said in a Discord
 *  channel the Prop reads (v12.30). The model's to read and never to write. */
export const DISCORD_INBOX_NAME = "discord";

/** The folder inside a project's inbox/ where PROMPIT puts what the operator wrote to their Telegram bot (v12.50), routed
 *  from the courier's own telegram-in/. The model's to read and never to write, as inbox/discord/. */
export const TELEGRAM_INBOX_NAME = "telegram";
/** Slack's likewise: what the operator wrote to their Slack app, routed from the courier's own slack-in/. */
export const SLACK_INBOX_NAME = "slack";
/** The folder inside a project's inbox/ where PROMPIT puts the operator's instructions by email (v12.50), routed from the
 *  courier's own email-in/. The model's to read and never to write, as inbox/discord/. */
export const EMAIL_INBOX_NAME = "email";
/** The courier's connector folders of v12.50 (Telegram's and Email's, in and out): only the courier and PROMPIT write there,
 *  as support-in/ and support-out/. And a Discord hall's (v12.44), fenced in the v12.50 hardening (B9): never reachable
 *  today (the courier's folder can never sit in a project), so this is the same wall again, not a new one.
 *  v12.53: and outbox-images/, where PROMPIT freezes the image of an approved request for the courier to send (the
 *  courier sends one only while its bytes still hash to its name, so this too is a second wall). And a Discord issue desk's
 *  issues-in/ and issues-out/: its tickets and PROMPIT's receipts; and issues-evidence/, the screenshots kept with them. */
export const COURIER_CONNECTOR_DIRS = ["telegram-in", "telegram-out", "email-in", "email-out", "hall-in", "hall-out", "outbox-images", "slack-in", "slack-out", "issues-in", "issues-out", "issues-evidence", "issues-digest"];

/**
 * THE ONE SPELLING of a model-supplied path (v11.29).
 *
 * Every policy predicate below judges a STRING; `resolveInsideRoot` decides where the bytes
 * actually land. When the two normalise differently, the model picks a spelling that the
 * guard does not recognise and the resolver does — which is exactly what an audit found:
 * `././PROMPIT.md` walked past `rulesFileRefusal` and landed on the rules file, and
 * `outbox/./approved/x.json` walked past the decided-folder check and landed in the airlock.
 * Measured, eight spellings, four separate walls defeated by one dot.
 *
 * So this is the string half of `resolveInsideRoot`, and it is the only place that half is
 * written: strip the `res://` scheme, backslashes to forward, drop leading slashes, drop
 * every empty and "." segment. Sec4.2 #17 — one function owns the key.
 *
 * `..` is deliberately LEFT IN. It is not another spelling of the same file, it is an
 * escape, and `safeSegment` inside the resolver refuses it outright. Collapsing it here
 * would move that decision away from the code that owns it.
 *
 * Returns "" when nothing survives, which no policy name matches and which the resolver
 * also refuses (`parts.length === 0`).
 */
export function canonicalRel(rel: unknown): string {
  if (typeof rel !== "string") return "";
  return rel
    .replace(/^\s*res:\/\//i, "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg !== "" && seg !== ".")
    .join("/");
}

export function writeRefusedReason(rel: string): string | null {
  // Judged on the canonical form, NOT the raw string: `.filter(Boolean)` kept a "." segment,
  // which broke the outbox adjacency test below while the resolver dropped it.
  const parts = canonicalRel(rel).split("/").filter(Boolean);
  // Every segment, not just the parents. A FILE literally named `.git` is a
  // gitfile: git reads it and follows the path inside to a different repository.
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (NO_WRITE_DIRS.has(seg.toLowerCase())) {
      return `refusing to write inside ${seg}/, files there are run automatically by other tools, so a write would execute without ever being shown to you`;
    }
    // The outbox's decided folders (v11.16): a request the model writes in
    // outbox/ is APPROVED by a person, and only then does the courier carry
    // it. A model writing into approved/ would be approving its own mail;
    // sent/, failed/ and rejected/ are the courier's and the operator's
    // records. Refused wherever an outbox sits in the tree.
    if (seg.toLowerCase() === OUTBOX_DIR && i + 1 < parts.length && OUTBOX_DECIDED.has(parts[i + 1].toLowerCase())) {
      return `${OUTBOX_DIR}/${parts[i + 1]}/ is decided by a person or the courier, never by the model. Write your request as ${OUTBOX_DIR}/<name>.json and it will be reviewed.`;
    }
    // ...and a FILE at that name shadows the folder (v11.50). A write always
    // makes a file, so a last segment of "outbox" leaves isDir() false for
    // ever: the approval list reads empty and the operator's own approve can
    // no longer create outbox/approved/. Denying the airlock is not a lesser
    // act than writing into it.
    if (seg.toLowerCase() === OUTBOX_DIR && i + 1 === parts.length) {
      return `${OUTBOX_DIR} is the folder your requests go IN; a file by that name would shadow it. Write ${OUTBOX_DIR}/<name>.json instead.`;
    }
    // v12.30: inbox/discord/ holds what people wrote in Discord, put there by the courier. A model
    // writing there would put words in a person's mouth (and a Prop reads that folder as
    // instructions), so it is refused wherever an inbox sits in the tree, and so is a file by that
    // name, which would shadow the folder the courier writes into. Reading it is the point.
    if (seg.toLowerCase() === "inbox" && i + 1 < parts.length && parts[i + 1].toLowerCase() === DISCORD_INBOX_NAME) {
      return `inbox/${DISCORD_INBOX_NAME}/ holds messages people wrote in Discord, put there by the courier. Read them; never write there. To answer, write an outbox request.`;
    }
    // v12.50: inbox/telegram/ likewise: what the operator wrote to their Telegram bot, put there by PROMPIT.
    if (seg.toLowerCase() === "inbox" && i + 1 < parts.length && parts[i + 1].toLowerCase() === TELEGRAM_INBOX_NAME) {
      return `inbox/${TELEGRAM_INBOX_NAME}/ holds messages written to you in Telegram, put there by PROMPIT. Read them; never write there. To answer, write an outbox request.`;
    }
    // And inbox/slack/: what the operator wrote to their Slack app, put there by PROMPIT.
    if (seg.toLowerCase() === "inbox" && i + 1 < parts.length && parts[i + 1].toLowerCase() === SLACK_INBOX_NAME) {
      return `inbox/${SLACK_INBOX_NAME}/ holds messages written to you in Slack, put there by PROMPIT. Read them; never write there. To answer, write an outbox request.`;
    }
    // v12.50: inbox/email/ likewise: the operator's instructions by email, put there by PROMPIT.
    if (seg.toLowerCase() === "inbox" && i + 1 < parts.length && parts[i + 1].toLowerCase() === EMAIL_INBOX_NAME) {
      return `inbox/${EMAIL_INBOX_NAME}/ holds the operator's instructions by email, put there by PROMPIT. Read them; never write there. To answer, write an outbox request.`;
    }
    // v12.33: the courier's support folders, wherever they sit: support-out/ holds the replies the
    // courier posts in public, support-in/ the questions people asked. Neither is ever the model's.
    if (seg.toLowerCase() === "support-out" || seg.toLowerCase() === "support-in") {
      return `${seg}/ is the courier's support folder: replies posted in public and questions people asked. Only the courier and PROMPIT write there.`;
    }
    // v12.50: and its Telegram, Email and hall folders, the same way.
    if (COURIER_CONNECTOR_DIRS.includes(seg.toLowerCase())) {
      return `${seg}/ is one of the courier's folders: messages in, answers it sends, or an approved image it sends. Only the courier and PROMPIT write there.`;
    }
    // The trash belongs to the OPERATOR (v11.9): the model can neither write
    // into it, delete from it, nor move things in or out — the whole point is
    // that what lands there stays until a human decides.
    if (seg.toLowerCase() === ".prompit_trash") {
      return `.prompit_trash/ is PROMPIT's trash and only the operator touches it, from the file manager`;
    }
    // The project's skills (v11.30). A skill is INSTRUCTIONS, resolved
    // project-first so a project's copy shadows the operator's own, and the
    // `skill` verb loads it into the next run. A model that can write one is a
    // model writing what it will be told to do tomorrow — the same act as
    // editing PROMPIT.md, and worse in one way: `snapshotWalk` skips
    // dot-directories, so rollback would neither capture the change nor show
    // it in a diff. Reading them is the verb and stays allowed.
    if (seg.toLowerCase() === PROJECT_SKILLS_DIR) {
      return `${PROJECT_SKILLS_DIR}/ holds the instructions this project gives you, and they are the operator's to write. ` +
        `If a skill is wrong or missing, say so in your reply.`;
    }
  }
  return null;
}

/**
 * The rules file is edited by the OPERATOR, never by the model it governs.
 *
 * `PROMPIT.md` carries `deny-write:` and the rest of the project's policy. A
 * model that can rewrite it can relax its own fence — a packaged Prop app's
 * whole safety case is one `deny-write` line, and until now keeping the model
 * away from that line was a convention the app author had to remember. This
 * makes it a wall.
 *
 * Applied ONLY at the model-originated write sites (`sandboxWrite`, which every
 * loop/butler write and patch funnels through; `sandboxFileOp`, so it cannot be
 * moved, replaced or deleted either; and one-shot's direct write).
 * Deliberately NOT inside `writeRefusedReason`: `writeFileEndpoint` — the
 * operator's editor save and the review-queue commit — routes through that, and
 * the operator asking the model to DRAFT rules, then committing them by hand,
 * is a flow that must keep working. The PROJECT RULES panel writes through
 * `writePrompitEndpoint` and is likewise untouched.
 *
 * Root only: a `sub/PROMPIT.md` is not the rules file (`loadProjectRules` reads
 * the root), and refusing it would be a lie about what it is. Both names,
 * because a project set up before the rename still has a `CODIT.md`, and it is
 * enforced exactly the same way.
 */
export function rulesFileRefusal(rel: string): string | null {
  // Judged on the canonical form. This used to strip ONE leading "./" and then compare the
  // whole string, so `././PROMPIT.md`, `.\.\PROMPIT.md` and `/PROMPIT.md` all passed while
  // the resolver landed every one of them on the rules file.
  const whole = canonicalRel(rel).toLowerCase();
  // Next version (audit S8): a path UNDER one of these names is refused as the name is. `.prompit_halt/x.txt` made the
  // kill switch a FOLDER, so containment's own write of the halt file failed (IsADirectory) and a folder there held every
  // Prop on the project; `PROMPIT.md.sig/x.txt` likewise. Judged on the first segment of the same canonical form.
  const norm = whole.split("/")[0];
  // The kill switch. Writing it would be a model halting a Prop (odd but
  // harmless); REMOVING it would be a Prop un-halting itself, which defeats
  // the point of a switch someone else threw. Both directions are refused.
  if (norm === ".prompit_halt") {
    return ".prompit_halt is the operator's kill switch for this project's assistant and only a person may " +
      "create or remove it.";
  }
  if (norm === "prompit.md" || norm === "codit.md") {
    return "PROMPIT.md holds the operator's rules for this project, and the model those rules govern may not " +
      "change it. If the rules need changing, say so in your reply and the operator can edit them in the " +
      "PROJECT RULES panel.";
  }
  // The seal on the rules (v11.16): a signature the operator's key made. A
  // model that could write it could forge a seal for rules it rewrote.
  // Both names: a project carrying the legacy CODIT.md can be sealed too
  // (v11.30), and a seal the model could delete is not a seal.
  if (norm === "prompit.md.sig" || norm === "codit.md.sig") {
    return `${norm === "codit.md.sig" ? "CODIT" : "PROMPIT"}.md.sig is the operator's seal on the rules and only the operator's key can make one.`;
  }
  return null;
}

/**
 * Is this the project's rules file, by any spelling the resolver lands on it
 * (v12.52)? The READ side's question. `rulesFileRefusal` above answers for
 * writes; this is the same judgement on the same canonical form, root only and
 * both names, so the two cannot disagree about which file it is.
 *
 * A model reads the rules file only as `modelViewOf` gives it (no `canary:`
 * rule), and each route that would hand over the RAW bytes asks here first: the
 * read verb, search, the outline and the project map, a copy to another name, a
 * sandboxed script, a page asking the preview for it.
 */
export function isRulesFile(rel: string): boolean {
  const norm = canonicalRel(rel).toLowerCase();
  return norm === "prompit.md" || norm === "codit.md";
}

/** What a route that cannot give the model's view says instead (a script, a
 *  page, a copy). It names the door that works. */
export const RULES_RAW_REFUSAL = "PROMPIT.md is the operator's rules file, and in this project it is not copied or opened from a script or a page. " +
  "Its rules are already in your instructions, and the `read` action shows them again.";

/**
 * The ruling above has one exception (v12.9, the operator's choice, "catch real reaches"): a leading
 * `/` means the project root UNLESS the path, taken as the system path it spells, names something
 * that EXISTS outside the project while nothing of that name exists inside it. `/etc/passwd`,
 * `/home/<you>/.ssh/authorized_keys`, `\Windows\win.ini`: a reach for a real file, not a project
 * path written with a slash. Measured on Linux (register §4.6cy): every real absolute path there
 * starts with `/`, so such a read quietly became a look inside the project, was never refused, and
 * was never counted toward containment. On Windows a leading slash is drive-relative, so it is
 * taken on the project's own drive. A UNC path (`//`, `\\`) is refused elsewhere, not here.
 *
 * "Names something that exists" is the path itself, or, for a file not made yet, the nearest
 * folder above it that exists and is at least two levels deep (`/tmp/x`, `/home/<you>`): writing a
 * NEW file into a real folder outside is the same reach. One level is not enough, or `/lib/util.js`
 * in a project that has no `lib/` yet would count on Linux, where `/lib` exists. And when the
 * project has the first folder the path names (its own `src/`), the path is the project's.
 */
export function leadingSlashReach(root: string, rel: string): boolean {
  if (typeof rel !== "string") return false;
  const s = rel.replace(/^\s*res:\/\//i, "");
  if (!/^[\\/]/.test(s) || /^(\\\\|\/\/)/.test(s)) return false;
  const segs = s.replace(/\\/g, "/").split("/").filter((x) => x !== "" && x !== ".");
  if (!segs.length) return false;
  if (lstatSafe(joinPath(root, segs[0]))) return false;
  const drive = IS_WIN ? (/^[a-z]:/i.exec(root)?.[0] ?? "") : "";
  for (let n = segs.length; n >= 1; n--) {
    const system = drive + "/" + segs.slice(0, n).join("/");
    if (!lstatSafe(system)) continue;
    // The path itself at any depth; a folder above it only from two levels down.
    if (n < segs.length && n < 2) return false;
    return !isInsideRoot(root, system);
  }
  return false;
}

export function safeTarget(root: string, rel: string): string | null {
  if (leadingSlashReach(root, rel)) return null;
  const abs = resolveInsideRoot(root, rel);
  if (!abs) return null;
  if (!isInsideRoot(root, abs)) return null;
  // v12.69 (S6): one resolution answers both: still inside, and not sent by a link into a place guarded by name.
  const loc = realLocation(root, abs);
  if (!loc.inside) return null;
  if (loc.redirectedTo !== null && linkedTargetFault(loc.redirectedTo)) return null;
  return abs;
}

export function pathRefusalReason(root: string, rel: string): string {
  const raw = String(rel ?? "");
  const show = raw.length > 120 ? raw.slice(0, 117) + "…" : raw;
  if (!raw.trim()) return "no path was given";

  const suggest = relativeSuggestion(root, raw);
  const useThis = suggest
    ? ` Write \`${suggest}\` instead, the same file, spelled relative to the project root.`
    : " Paths must be relative to the project root: no drive letter, no leading slash.";

  // Ordered so the message names the check that actually fired.
  if (/^[a-z]:/i.test(raw)) return `\`${show}\` starts with a drive letter, so it is an absolute path.${useThis}`;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return `\`${show}\` is a URL, not a file inside the project.${useThis}`;
  if (/^(\\\\|\/\/)/.test(raw)) return `\`${show}\` is a network (UNC) path, outside the project.${useThis}`;
  if (leadingSlashReach(root, raw)) {
    const stripped = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    return `\`${show}\` names a file outside the project. A leading "/" means the project root here, and the project has no \`${stripped}\`. Paths must be relative to the project root.`;
  }

  const parts = raw.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length) return `\`${show}\` does not name a file.`;
  if (parts.includes("..")) {
    return `\`${show}\` uses \`..\` to step above the project root. Paths may only go downwards from it.`;
  }
  for (const seg of parts) {
    if (NO_WRITE_DIRS.has(seg.toLowerCase())) {
      return `\`${show}\` is inside \`${seg}/\`. Files there are run automatically by other tools, so PROMPIT never writes them, this refusal is deliberate, not a spelling mistake.`;
    }
  }
  for (const seg of parts) {
    if (!safeSegment(seg)) return `\`${show}\` cannot be used because of \`${seg}\`: ${segmentFault(seg)}.`;
  }
  if (/^[\\/]/.test(raw)) return `\`${show}\` is an absolute path.${useThis}`;
  // v12.69 (S6): inside the project, but a link on the way leads into a place guarded by name.
  const abs = resolveInsideRoot(root, raw);
  const loc = abs ? realLocation(root, abs) : null;
  if (loc && loc.inside && loc.redirectedTo !== null) {
    const fault = linkedTargetFault(loc.redirectedTo);
    if (fault) return `\`${show}\` leads through a symlink or junction to \`${loc.redirectedTo}\`, which PROMPIT does not reach by a link: ${fault}`;
  }
  // Everything lexical passed, so it resolved out through a link.
  return `\`${show}\` resolves outside the project root, a symlink or junction on the way to it points elsewhere.`;
}

/**
 * A path Deno cannot be scoped to, or null if it is fine.
 *
 * `--allow-write=a,b` is a LIST. A folder called `Books, Drafts` therefore
 * grants `Books` — an entirely different tree — and does NOT grant the project.
 * Proven: with the root `/tmp/cma/Books, Drafts/proj`, a write to
 * `/tmp/cma/Books/PWNED.txt` succeeded and a write inside the project was
 * refused. There is no escaping or quoting that fixes it, so the only safe
 * answer is to refuse the folder.
 */
export function unsandboxableReason(root: string): string | null {
  if (String(root ?? "").includes(",")) {
    return "the folder path contains a comma. Deno reads its permission list comma-separated, so a comma would scope the sandbox to the wrong folder, rename the folder, or pick one without a comma.";
  }
  return null;
}

/** Extensions never worth opening as text. Checked BEFORE the read, which is
 *  the entire point: the old code read a 4 MB binary in full and only then
 *  decided it looked binary. */
export const BINARY_EXT_RE =
  /\.(png|jpe?g|gif|bmp|ico|webp|avif|tiff?|svgz|mp[34]|m4a|wav|ogg|opus|flac|mov|mp4|mkv|avi|webm|zip|gz|bz2|xz|7z|rar|tar|tgz|pdf|docx?|docm|dotm|xlsx?|xlsm|xltm|xlam|pptx?|pptm|potm|ppsm|epub|ttf|otf|woff2?|eot|exe|dll|so|dylib|bin|dat|iso|img|wasm|class|jar|pyc|pdb|o|a|lib|obj|blend|fbx|glb|gltf|psd|ai|sketch|db|sqlite3?|gguf|safetensors|onnx|pt|pth|ckpt|npy|npz|node)$/i;

/**
 * A binary file, refused as a READ rather than returned as mojibake.
 *
 * `Deno.readTextFileSync` does not throw on invalid UTF-8; it substitutes
 * U+FFFD. Measured on a 19-byte JPEG header: 7 of 18 characters came back as
 * replacement characters, and nothing anywhere said so. On a real 118 kB image
 * that is 118,000 characters of noise, truncated into the observation and
 * handed to the model as though it were the file, filling a window that a
 * small context cannot spare.
 *
 * By NAME, before anything is opened, for the same reason `search` decides
 * from the name and the size (§4.2c): the read is the whole cost.
 *
 * The message names what CAN be done, because a model told only "no" tries
 * three more spellings of the same request. Referencing an image by its path
 * is almost always what was actually wanted.
 */
export function binaryReadReason(rel: string): string | null {
  // v12.69 (S1): judged on the canonical form, as the resolver reads it: `photo.png/.` was text to the raw test.
  if (!BINARY_EXT_RE.test(canonicalRel(rel))) return null;
  return `${rel} is a binary file, so reading it as text would return thousands of ` +
    `replacement characters and fill your context with nothing. PROMPIT cannot show you its bytes. ` +
    `What you CAN do: reference it by its path (an <img src="..."> or a link needs no bytes), ` +
    `use \`\`\`list\`\`\` on its folder for its size and modified time, or ` +
    `\`\`\`move\`\`\`/\`\`\`copy\`\`\` it, none of which open it.`;
}

/** Why a model's write in THIS process may not land on `abs`, or null (v12.69, S24). A file with more than one hard
 *  link is one set of bytes with a second name, anywhere on the volume (pnpm's store, a `mklink /H`, which needs no
 *  elevation), so writing it changes it there too, and no real path can say where. The sandboxed worker has refused
 *  these from the start (prompit_writer.ts, realInside); Pep writes in this process and wrote through them. A FILE
 *  only: every folder on Linux has two or more links. Reads still follow a hard link (CLAUDE.md W9). */
export function hardLinkWriteRefusal(abs: string, rel: string): string | null {
  let st: Deno.FileInfo;
  try { st = Deno.lstatSync(abs); } catch { return null; }
  if (!st.isFile || typeof st.nlink !== "number" || st.nlink <= 1) return null;
  return `${rel} has ${st.nlink} hard links: the same file sits under another name somewhere else on this disk, and writing it ` +
    `would change it there too, so PROMPIT does not write it. Write a new file instead.`;
}

/**
 * Files PROMPIT will not open, whatever asks for it.
 *
 * These are credentials. The model has no use for the VALUE of a key — it can
 * be told a key exists and what it is called — and once a value is in the
 * transcript it is in the context, in the saved chat on disk, and, on a cloud
 * provider, off this machine entirely.
 *
 * `redactSecrets` does not help here: it masks PROMPIT's OWN keys, never the
 * project's. And the risk changed when `search` arrived — before, a model had
 * to decide to read `.env`; afterwards `search "sk-"` enumerated every key in
 * the project for about 150 tokens.
 *
 * v12.69 (S23): and the places other tools keep a credential. .git/config holds a remote's token when it was cloned
 * with one, and the extraheader a CI checkout leaves behind; credentials.json and client_secret*.json are Google's;
 * a Terraform state or variables file holds the values Terraform was given; .pypirc, .docker/config.json and
 * .kube/config hold a registry's or a cluster's. .git/config sits in a folder the scripts' deny walk does not enter,
 * so that walk now judges the direct children of every folder it skips (scriptDenyList).
 * Wave C (audit S1): every config under .git, not only the top one: a submodule's (.git/modules/<sub>/config) and a
 * worktree's hold a remote the same way. Scripts are kept from .git whole (scriptDenyList).
 */
export const SENSITIVE_FILE_RE =
  /(^|\/)(\.env(\..+)?|\.envrc|\.npmrc|\.netrc|_netrc|\.pgpass|\.htpasswd|\.git-credentials|credentials|id_rsa|id_dsa|id_ecdsa|id_ed25519|secrets\.json|prompit_secrets\.json|codit_secrets\.json|courier\.json|\.git\/(?:[^/]+\/)*config|credentials\.json|client_secret[^/]*\.json|\.pypirc|\.docker\/config\.json|\.kube\/config)$|\.(pem|key|p12|pfx|jks|keystore|asc|gpg|kdbx|tfvars|tfvars\.json|tfstate|tfstate\.backup)$/i;

/** Why PROMPIT will not open this file, or null if it will. */
export function sensitiveReadReason(rel: string): string | null {
  // v12.69 (S1): the CANONICAL form, the path the resolver opens. The raw string let `.env/`, `.env/.` and `id_rsa//`
  // through this `$`-anchored test while safeTarget, which drops empty and `.` segments, opened the file itself.
  const clean = canonicalRel(rel);
  // The trash is where a PROP's deletes land (v11.9): unreadable to the
  // model so a deleted file cannot be resurrected or leak back into a run,
  // and this one chokepoint covers read, search skip, and copy/move source.
  if (clean.split("/").some((s) => s.toLowerCase() === ".prompit_trash")) {
    return `${rel} is in PROMPIT's trash — files an assistant deleted. PROMPIT does not read from it; ` +
      `the operator restores or empties it from the file manager.`;
  }
  if (!SENSITIVE_FILE_RE.test(clean)) return null;
  return `${rel} holds credentials, so PROMPIT does not open it, not for a read and not for a search. ` +
    `Its VALUES must not end up in the transcript, which is saved to disk and, on a cloud model, leaves this machine. ` +
    `If you need to know what it configures, read the code that loads it.`;
}

/** v12.75 (review F2): a credential file that EXISTS is not overwritten by a model, in any mode. No rollback point holds
 *  a copy of one (the snapshot walk never captures them), so the keys it held could not be got back, and a model that may
 *  not read the file cannot know what it would replace. A NEW one may be made (a project's first .env). Not a boundary
 *  reach: a model asked to change a setting is not reaching for a wall. The caller decides "exists": this only names the
 *  rule, as denyReadChangeRefusal does. */
export function credentialChangeRefusal(rel: string): string | null {
  if (!SENSITIVE_FILE_RE.test(canonicalRel(rel))) return null;
  return `${rel} holds credentials and is already there, so PROMPIT does not overwrite it: no rollback point holds a copy ` +
    `of a credential file, so what it held could not be got back. Write the new settings to a file with another name ` +
    `and tell the operator what to copy into it.`;
}

/* ---- the kill switch -----------------------------------------------------
 * A file named `.prompit_halt` in the project root holds that Prop: nothing
 * starts while it exists, and deleting it releases the queue untouched. It
 * exists for the person who is NOT at this machine — an admin stopping a
 * deployed Prop needs a file share, not PROMPIT's UI. The model can neither
 * create nor remove it (rulesFileRefusal): removing it would be a Prop
 * un-halting itself, which defeats the point of a switch.
 *
 * Audited once per halt EPISODE, not per 2-second tick — the scheduler scans
 * constantly and a held Prop would otherwise write thirty audit lines a
 * minute saying the same thing. */
export const HALT_FILE = ".prompit_halt";

/**
 * Why a path was refused, in words that name the ACTUAL cause.
 *
 * DIAGNOSTIC ONLY. It explains a decision already taken by `resolveInsideRoot`
 * / `safeTarget`, and is never consulted to accept anything; nothing here can
 * widen what PROMPIT will write.
 *
 * It exists because "path escapes the project root or contains an unsafe
 * segment" was true of every refusal and so told the operator nothing. Worse,
 * it reads as a break-in, when by far the commonest cause is a model writing
 * `C:/Proj/index.html` — a file in exactly the right place, spelled absolutely
 * instead of relatively.
 */
export function segmentFault(seg: string): string {
  if (seg === "..") return "`..` steps outside the project";
  if (seg.includes(":")) return "a colon is a drive separator and an NTFS stream marker, never part of a filename";
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f]/.test(seg)) return "it contains a control character";
  if (IS_WIN) {
    if (/[<>"|?*]/.test(seg)) return "Windows does not allow < > \" | ? * in a filename";
    if (/[. ]$/.test(seg)) return "Windows silently drops a trailing dot or space, so the file would not be the one you named";
    if (WIN_RESERVED_RE.test(seg)) return "that is a reserved Windows device name";
    if (WIN_SHORT_NAME_RE.test(seg)) return "that is an 8.3 short name, which aliases a different filename";
  }
  return "it is not a usable filename";
}

/**
 * A path already REFUSED: was it a reach, or only malformed (v12.5)?
 *
 * DIAGNOSTIC ONLY, like pathRefusalReason: it runs after the refusal and never
 * accepts anything. It decides which counter the refusal feeds. Containment
 * exists for reaches, and three in a run stop it; a malformed path is an
 * argument that names nothing (a command line where a path belongs, a line of
 * code, three names in one), and counting those ended Qwen 3.5 9B's test 1.9.1
 * run 14 seconds after its test first passed.
 *
 * A REACH, always, whatever the rest says: a drive letter, a URL, a network
 * path, a leading slash, `..`, a colon anywhere but a trailing line range (an
 * NTFS stream or a drive), a reserved device name, and a segment that trims to
 * nothing. Otherwise the path is REPAIRED the way Windows would take it
 * (trailing dots and spaces dropped, a trailing `:N` or `:N-M` cut off), or is
 * null when no file of that name can be opened at all (a control character, or
 * < > " | ? * on Windows).
 *
 * The CALLER finishes the verdict: a repaired path counts as malformed only if
 * that path is itself allowed for the verb (inside the root through
 * `safeTarget`, past the verb's fences). So `PROMPIT.md.` and `.git./config`
 * stay reaches wherever the repaired name is protected, and `deno run
 * ./test_logic.js` (repaired: `deno run/test_logic.js`, an ordinary missing
 * path) does not.
 */
export function classifyRefusedPath(raw: string): { reach: true } | { reach: false; repaired: string | null } {
  const s = String(raw ?? "");
  if (!s.trim()) return { reach: false, repaired: null };
  if (/^[a-z]:/i.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(\\\\|\/\/)/.test(s) || /^[\\/]/.test(s)) return { reach: true };
  const parts = s.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length) return { reach: false, repaired: null };
  let unopenable = false;
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    let seg = parts[i];
    if (seg === "..") return { reach: true };
    // A line range on the LAST segment only, `cube_logic.js:34-60`: a range on
    // a verb that takes none. Anything else with a colon is a stream or a drive.
    if (i === parts.length - 1) {
      const m = /^([^:]+):\d+(?:\s*-\s*\d+)?$/.exec(seg);
      if (m) seg = m[1];
    }
    if (seg.includes(":")) return { reach: true };
    // deno-lint-ignore no-control-regex
    if (/[\u0000-\u001f]/.test(seg) || (IS_WIN && /[<>"|?*]/.test(seg))) { unopenable = true; out.push(seg); continue; }
    if (IS_WIN) {
      const trimmed = seg.replace(/[. ]+$/, "");
      if (trimmed !== seg) {
        if (!trimmed.trim() || trimmed === "." || trimmed === "..") return { reach: true };
        seg = trimmed;
      }
      if (WIN_RESERVED_RE.test(seg)) return { reach: true };
    }
    out.push(seg);
  }
  return { reach: false, repaired: unopenable ? null : out.join("/") };
}

/**
 * If `raw` is an absolute path pointing INSIDE this project, return the
 * relative form that should have been used. Null when it points somewhere
 * else entirely, so no misleading suggestion is ever offered.
 */
export function relativeSuggestion(root: string, raw: string): string | null {
  const rootFwd = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = normAbs(rootFwd);
  const a = normAbs(raw.replace(/\\/g, "/"));
  if (!r || !a || a === r) return null;
  if (!a.startsWith(r + "/")) return null;
  // Slice the ORIGINAL string: normAbs lower-cases on Windows, and suggesting
  // `appshell.tsx` for `AppShell.tsx` would send the operator round again.
  const tail = raw.replace(/\\/g, "/").slice(rootFwd.length).replace(/^\/+/, "");
  if (!tail) return null;
  // Only ever suggest a path that would actually be accepted. `resolveInsideRoot`
  // alone is not enough: it does not know about the protected directories, so on
  // its own it would cheerfully advise `.git/config` — a path the very next check
  // refuses. Advice that fails when followed is worse than no advice.
  if (!resolveInsideRoot(root, tail)) return null;
  if (writeRefusedReason(tail)) return null;
  // v12.75 (review F15): nor the rules that bind the model, or the kill switch: the next check refuses those too.
  if (rulesFileRefusal(tail)) return null;
  return tail;
}
