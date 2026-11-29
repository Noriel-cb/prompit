// prompit_watchmatch.ts
// What a Prop's watcher matches (v11.63): the debounce, cooldown and hourly-cap numbers, the live watcher table, watchMatches and watchIgnored, the self-write note that stops a Prop waking itself, and watchPatternRefusal. Firing a watcher wakes a Prop, so that half stays above the tick.
//
// Moved out of prompit_server.ts byte-for-byte (v11.63). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { normAbs, isFile, isDir, notInFuture } from "./prompit_core.ts";
import { safeTarget } from "./prompit_paths.ts";

export const PROP_WATCH_DEBOUNCE_MS = 5_000;

export const PROP_WATCH_COOLDOWN_MS = 15_000;

/** v12.75 (review g3 R11): the longest a burst of changes may keep postponing its wake. The debounce restarts at every
 *  change the watcher cares about, so a build that writes a watched folder every few seconds never let it fire. */
export const PROP_WATCH_MAX_WAIT_MS = 30_000;

/** v12.75 (review g3 R7 and R11): how long until a burst of changes fires. The debounce, cut short so that the burst fires no
 *  later than PROP_WATCH_MAX_WAIT_MS after its first change (`burstStart`), and never sooner than the end of the cooldown
 *  after a run (`endedAt`, 0 for none). A time stamped ahead of the clock counts as now (v12.39). */
export function watchFireDelay(now: number, burstStart: number, endedAt: number): number {
  const start = notInFuture(burstStart, now);
  const debounce = Math.min(PROP_WATCH_DEBOUNCE_MS, Math.max(0, start + PROP_WATCH_MAX_WAIT_MS - now));
  const cooldown = Math.max(0, notInFuture(endedAt, now) + PROP_WATCH_COOLDOWN_MS - now);
  return Math.max(debounce, cooldown);
}

export const PROP_WATCH_MAX_PER_HOUR = 6;

/** How long a path the Prop wrote itself stays ignored. */
export const PROP_SELF_WRITE_MS = 60_000;

/** Named in the task, so the model is told WHAT changed rather than that
 *  something did. Beyond this the task says how many more there were. */
export const PROP_WATCH_NAME_MAX = 12;

/** Never watched, whatever the patterns say. Files here are written by other
 *  tools constantly, and `.prompit_run` is the Prop's own sandbox scratch. */
// v12.34: inbox/discord/ too. PROMPIT gives the Prop a task for each batch of new messages itself, so a
// watcher set on that folder (the way before v12.34) would have made a second task for every message.
// v12.50: inbox/telegram/ and inbox/email/ likewise.
export const WATCH_NEVER = [".git/", ".hg/", ".svn/", "node_modules/", ".prompit_run/", ".prompit_", ".codit_run/", ".codit_", "__pycache__/", "inbox/discord/", "inbox/telegram/", "inbox/email/", "inbox/slack/"];

/** Never watched, but ONLY at the project's root (v12.36): the airlock. A request the Prop writes, the
 *  operator's approval (a file moved into outbox/approved/) and the courier's receipts (outbox/sent/) are
 *  not changes to the project, yet a watcher on the whole project took each one for a change and woke the
 *  Prop again, every time the operator pressed approve. Rooted, because a project may have an outbox/
 *  folder of its own deeper in the tree (an email app's src/outbox/): that one is the operator's code. */
export const WATCH_NEVER_ROOT = ["outbox/"];

export interface WatchRuntime {
  fs: Deno.FsWatcher;
  pending: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  /** When the burst now pending began (v12.75, review g3 R11): its first change the watcher cares about. */
  burstAt?: number;
  firedAt: number[];
  /** Paths this Prop wrote itself, and when. Guard 3. */
  self: Map<string, number>;
  stopped: boolean;
}

export const propWatchers = new Map<string, WatchRuntime>();

/** When each project's Prop last finished, for the cooldown. Guard 2. */
export const propLastRunEnd = new Map<string, number>();

/**
 * Deliberately small. `*` matches within one segment, `**` any depth, and a
 * pattern with no wildcard matches a prefix — so `src` covers `src/a/b.ts`
 * the way anyone would expect.
 *
 * Written out rather than reached for from a library because this repo has no
 * runtime dependencies, and translated to a regex with everything else escaped
 * so a pattern cannot become one.
 */
export function watchMatches(rel: string, globs: string): boolean {
  const pats = globs.split(",")
    // A trailing slash is how a person writes a folder, and it is exactly what
    // the picker inserts when you choose one. Left ON, the prefix branch below
    // anchors the pattern so that it matches the folder itself and nothing
    // inside it: the rule looks right, saves, reads back correctly, and never
    // fires. Verified the only way that settles it, by editing a file under a
    // watched folder and getting no wake at all.
    .map((p) => p.trim().replace(/\\/g, "/").replace(/\/+$/, ""))
    .filter(Boolean);
  if (!pats.length) return true;                    // no pattern means the whole project
  const path = rel.replace(/\\/g, "/");
  for (const pat of pats) {
    // Built by WALKING the pattern rather than by chained replaces through a
    // placeholder. The placeholder version needed a character that could not
    // appear in a path, and the one I reached for was written into the source
    // as a raw NUL — which is §4.1d exactly, and is why grep called this file
    // binary. There is nothing to smuggle in if there is no placeholder.
    let rx = "";
    for (let i = 0; i < pat.length; i++) {
      const c = pat[i];
      if (c === "*") {
        if (pat[i + 1] === "*") {
          // v12.75 (review g3 R10): `**/` stands for any number of folders, none among them. It was `.*` and a literal slash,
          // which needs one, so `**/*.md` missed README.md at the root (and `src/**/x.js` missed src/x.js).
          if (pat[i + 2] === "/") { rx += "(?:.*/)?"; i += 2; } else { rx += ".*"; i++; }
        } else { rx += "[^/]*"; }
      } else if (c === "?") {
        rx += "[^/]";
      } else if (/[.+^${}()|[\]\\]/.test(c)) {
        rx += "\\" + c;                             // a pattern is DATA, never a regex
      } else {
        rx += c;
      }
    }
    // A pattern with no wildcard is a PREFIX: `src` means everything under it,
    // which is what anyone typing a folder name means.
    const anchored = /[*?]/.test(pat) ? "^" + rx + "$" : "^" + rx + "(/.*)?$";
    try { if (new RegExp(anchored).test(path)) return true; } catch { /* not usable */ }
  }
  return false;
}

export function watchIgnored(rel: string): boolean {
  const p = rel.replace(/\\/g, "/");
  // The root folders compare without case: a Windows folder is the same folder however it is spelt.
  const lower = p.toLowerCase();
  return WATCH_NEVER.some((seg) => p === seg.replace(/\/$/, "") || p.startsWith(seg) || p.includes("/" + seg))
    || WATCH_NEVER_ROOT.some((seg) => lower === seg.replace(/\/$/, "") || lower.startsWith(seg));
}

/** Guard 3: remember what the Prop wrote, so its own work never wakes it. */
export function propNoteSelfWrite(project: string, rel: string): void {
  const w = propWatchers.get(project);
  if (!w) return;
  const now = Date.now();
  w.self.set(rel.replace(/\\/g, "/"), now);
  // v12.39: a note stamped while the clock ran ahead is taken as now (notInFuture) and ages out like any other; before, it
  // was never old enough to drop, and the file stayed "the Prop's own" until the clock caught up.
  for (const [k, t] of w.self) {
    if (t > now) w.self.set(k, notInFuture(t, now));
    else if (now - t > PROP_SELF_WRITE_MS) w.self.delete(k);
  }
}

/** The project-relative path, or null if it is not inside the root. Lexical:
 *  this is a filter, not a boundary — `safeTarget` is what guards the writes. */
export function relativeInside(root: string, abs: string): string | null {
  const r = normAbs(root).replace(/[\\/]+$/, "");
  const a = normAbs(abs);
  if (!a.startsWith(r + "/") && !a.startsWith(r + "\\") && a !== r) return null;
  return abs.slice(root.length).replace(/^[\\/]+/, "");
}

/**
 * A watcher pattern whose literal folder does not exist under the project
 * can never fire, and it SAVES fine, which is how a Prop sat for an hour
 * on `Image-handoff/Image here/` inside a project whose root WAS the
 * Image-handoff folder (the path had been picked from another project's
 * tree). The folder part before the first wildcard is checked at SET
 * WATCHER; a pattern that is all wildcard, or a bare file pattern, passes.
 */
export function watchPatternRefusal(root: string, globs: string): string | null {
  for (const raw of globs.split(",")) {
    const pat = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!pat) continue;
    const wild = pat.search(/[*?[]/);
    const literal = wild === -1 ? pat : pat.slice(0, wild);
    const cut = literal.lastIndexOf("/");
    const folder = wild === -1 ? literal : (cut === -1 ? "" : literal.slice(0, cut));
    if (!folder) continue;
    const abs = safeTarget(root, folder);
    // A wildcard-free pattern naming an existing FILE passes (v11.36: a
    // partner watches one inbox file). The comment above always said a bare
    // file pattern passes, and it did not: the file was refused as "no folder".
    if (abs && wild === -1 && isFile(abs)) continue;
    if (!abs || !isDir(abs)) {
      return `"${raw.trim()}" can never fire: there is no folder "${folder}" inside this Prop's project. ` +
        `Patterns are relative to the Prop's own project root, not to the tab that is open.`;
    }
  }
  return null;
}
