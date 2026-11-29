// prompit_partner.ts
// Partner Props (v11.62): the inbox files, the goal template, who reads DONE and how, and the handover PROMPIT writes when a turn ends without one. Pairing itself wakes a Prop, so it stays above the tick.
//
// Moved out of prompit_server.ts byte-for-byte (v11.62). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { type PropState, loadProp } from "./prompit_propstate.ts";
import { projectRoot } from "./prompit_state.ts";
import { safeTarget, canonicalRel, writeRefusedReason, rulesFileRefusal, hardLinkWriteRefusal, linkedRel } from "./prompit_paths.ts";
import { parseEnforce, readPrompit, persistenceRefusal } from "./prompit_rules.ts";
import { pepWriteRefusal, pepLinkedRefusal } from "./prompit_pep.ts";
import { supportWallRefusal } from "./prompit_support.ts";
import { issuesWallRefusal } from "./prompit_issues.ts";
import { isFile, sha256HexSync, ensureParentDir } from "./prompit_core.ts";
import { saveProp } from "./prompit_propstore.ts";
import { loopAudit } from "./prompit_record.ts";
import { broadcast } from "./prompit_wire.ts";
import { type HandoffMemory } from "./prompit_looptypes.ts";
import { parseHandoffFile, readHandoffFile, HANDOFF_FILE } from "./prompit_handoff.ts";
import { redactSecrets } from "./prompit_secrets.ts";

/* ---- a partner: two Props on one folder, as a mailbox (v11.36) ----
 *
 * The first cross-model test on main was wired by hand and failed on the
 * wiring, not the models: one Prop watched the whole project with the
 * other's root inside it, both goals named paths relative to the wrong root,
 * and the note said a token that ends a run but wakes nobody. Everything the
 * recipe needs already existed; this does it in one act so it cannot be done
 * wrong. Nothing below is a new power: the partner is an ordinary Prop on
 * an ordinary project (the same folder registered under a second name), so
 * every wall applies to it unchanged. */
export const PARTNER_DIR = "collab";

/** A move's cycle cap, by default and at most. Three cycles is about an
 *  hour on this machine: long enough to build something, short enough that
 *  a side going round in circles is handed to the other before the day is
 *  gone (the first pair test spent two hours on one side with the other idle). */
export const PARTNER_TURN_CYCLES_DEFAULT = 3;

/** Which task endings hand over. A halt is the operator's, a containment is
 *  PROMPIT's own stop, an error has nothing to pass on; the rest are a turn
 *  that ran its course. */
export const PARTNER_HANDOVER_STOPS = new Set(["done", "done_verified", "done_unverified", "budget_cycles", "budget_time", "budget_tokens", "no_progress"]);

/** Whether the last message in a mailbox is DONE (v11.39). A message from
 *  `from` starts at a line "${from}: …"; DONE counts on that line or on the
 *  file's last line. The first pair test wrote "Alpha: DONE" and put its
 *  report UNDER it, and the last-line check read the report. Pure. */
export function partnerDoneIn(text: string, from: string): boolean {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  // A whole line, not a word: "not DONE yet, fix the tests" is not the end.
  if (/^(?:[^:]{1,41}:\s*)?DONE[.!]?$/.test(lines[lines.length - 1])) return true;
  const head = from.trim().toLowerCase() + ":";
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].toLowerCase().startsWith(head)) return /^\s*DONE\b/.test(lines[i].slice(head.length));
  }
  return false;
}

/** A paired Prop's inbox as text, or null when it has none or it cannot
 *  be read. The one reader of that file (Sec4.2 #17). */
export function partnerInboxText(project: string, st: PropState): string | null {
  const inbox = st.watch?.globs?.trim();
  const root = projectRoot(project);
  if (!st.partner || !inbox || !root) return null;
  const abs = safeTarget(root, inbox);
  if (!abs || !isFile(abs)) return null;
  try { return Deno.readTextFileSync(abs); } catch { return null; }
}

/** The exchange is over when the partner's last message was DONE. Audited
 *  and said once per project; the watcher stays on, so a later message
 *  still wakes the Prop. */
export function partnerExchangeOver(project: string, st: PropState): boolean {
  if (!st.partner) return false;
  const other = loadProp(st.partner);
  const text = partnerInboxText(project, st);
  if (!other || text === null || !partnerDoneIn(text, other.name)) return false;
  st.inboxSeen = sha256HexSync(text);
  void saveProp(project, st);
  loopAudit(project, "butler-exchange-done", `${other.name} said DONE; ${st.name} is not woken`);
  broadcast({ event: "NOTICE", payload: `${other.name} said DONE: the exchange between ${st.name} and ${other.name} is over.`, butler: project });
  return true;
}

/** The file-safe half of a Prop's name; "a"/"b" when nothing survives. */
export function partnerSlug(name: string, fallback: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return s || fallback;
}

/** One goal for both sides, from one template, so the rules cannot drift
 *  between them. The watcher appends what changed. */
export function partnerGoal(me: string, other: string, inbox: string, outbox: string, task: string, turnCycles: number = PARTNER_TURN_CYCLES_DEFAULT, starts: boolean = true): string {
  // Roles are FIXED (v11.39): the first pair test's second Prop opened by
  // re-doing the first one's part and re-assigning the roles, and the
  // exchange then passed the same finished work back and forth.
  const roles = starts
    ? `You start: your FIRST message to ${other} states the split (what you take, what ${other} takes).`
    : `${other} starts and states the split in its first message; keep the role it gives you.`;
  return [
    `You are "${me}", one of two assistants working on the same folder. The other is "${other}", a different model. You talk only through two files: ${inbox} (messages TO you; the LAST one is your current instruction; never write this file) and ${outbox} (your messages to ${other}; only you write it).`,
    `THE TASK YOU BOTH SHARE: ${task}`,
    `RULES. Read ${inbox} first and do what its last message asks. ${roles} Roles never swap, and neither of you redoes the other's part. Every message after the first ends with exactly one request. When you need ${other}, or your part is done, write ${outbox} as your LAST action: one message starting "${me}: " saying exactly what ${other} should do next; then output [TASK_COMPLETE]. The moment every check passes and you have nothing left to ask for, write "${me}: DONE" as the FIRST line of your message in ${outbox} and output [TASK_COMPLETE]; do not hand the work back for a confirmation you can make yourself. If the last message in ${inbox} is DONE, output [TASK_COMPLETE] at once and write nothing. PROMPIT ends each of your turns after ${turnCycles} cycle(s); if you have not written ${outbox} by then, PROMPIT sends ${other} your NEXT and BLOCKED lists in your name, so keep them current. Do not rewrite HANDOFF.md; the mailbox is the shared memory.`,
  ].join("\n");
}

/** The note PROMPIT writes into the partner's inbox, in the Prop's name,
 *  when its turn ended without it writing one. Pure. The memory's NEXT and
 *  BLOCKED lists are the honest state; nothing is invented. */
export function partnerHandoverNote(name: string, stop: string, turnCycles: number, memory: HandoffMemory): string {
  const why = stop.startsWith("done") ? "ended its turn without writing to you" : `turn ended by PROMPIT (${stop.replace(/_/g, " ")}, cap ${turnCycles} cycle(s))`;
  const list = (rows: string[]) => rows.length ? rows.map((r) => "- " + r).join("\n") : "- (nothing recorded)";
  return [
    `${name} (written by PROMPIT: ${why}):`,
    // v12.75 (review g3 R17a): a function, not the name itself: a string replacement reads `$&`, `$'` and `$$` in it, and a
    // Prop's name is whatever the operator typed.
    "NEXT, as ${name} last recorded it:".replace("${name}", () => name),
    list(memory.next),
    "BLOCKED:",
    list(memory.blocked),
    "Review what is on disk against these, fix or continue, and write back exactly one request.",
  ].join("\n");
}

/** At the end of a paired Prop's task: if it did not write its partner's
 *  inbox, PROMPIT does, so the exchange never waits on a model deciding it
 *  is done (v11.38). Returns what happened, for the audit line. */
export function writePartnerHandover(project: string, st: PropState, stop: string, touched: string[]): string {
  if (!st.partner) return "skipped: not paired";
  if (!PARTNER_HANDOVER_STOPS.has(stop)) return `skipped: stop ${stop}`;
  const other = loadProp(st.partner);
  const outbox = other?.watch?.globs?.trim();
  if (!other || !outbox) return "skipped: the partner has no inbox";
  // canonicalRel, not a local strip. The old `replace(/^\.\//, "")` took ONE
  // leading "./" — the exact shape §4.6v's breach wore, reintroduced here in
  // v11.38 — so a Prop writing "././collab/to-omega.md" was not recognised
  // as having written its partner, and PROMPIT appended a second note in its
  // name beside the real one.
  if (touched.some((t) => canonicalRel(t) === canonicalRel(outbox))) return "skipped: the Prop wrote it";
  const root = projectRoot(project);
  if (!root) return "skipped: no project folder";
  // THE GUARD SET (§2), which this write never had. The note is PROMPIT's
  // sentence, but its NEXT and BLOCKED lines are the MODEL's own words out of
  // its handoff, and the destination is whatever the partner's watcher names —
  // which SET WATCHER lets an operator point at an existing file. Without this,
  // an inbox aimed at PROMPIT.md appended model-authored prose into the rules
  // file, and rulesBlockForModel reads that back to the model as the operator's
  // own rules on every later run.
  {
    const why = writeRefusedReason(outbox) ?? rulesFileRefusal(outbox);
    if (why) return `refused: ${outbox}: ${why}`;
  }
  // The exchange is over when the last message TO this Prop was DONE.
  {
    const text = partnerInboxText(project, st);
    if (text !== null && partnerDoneIn(text, other.name)) return "skipped: the exchange is over";
  }
  const memory = parseHandoffFile(readHandoffFile(root, st.handoff ?? HANDOFF_FILE));
  const note = partnerHandoverNote(st.name, stop, st.turnCycles ?? PARTNER_TURN_CYCLES_DEFAULT, memory);
  const abs = safeTarget(root, outbox);
  if (!abs) return "skipped: the partner's inbox is outside the project";
  try {
    const prev = isFile(abs) ? Deno.readTextFileSync(abs) : "";
    const sep = prev.trim() ? (prev.endsWith("\n") ? "\n" : "\n\n") : "";
    const text = prev + sep + note + "\n";
    // v12.75 (review g3 R17b): the project's own fences, which this write never met: deny-write, the canary, a deny-read
    // file, the support wall, the persistence files, a hard link, and the size cap on the file as it will be. It is the
    // set a Pep write meets (pepWriteRefusal) and a Prop's write meets besides (persistence). A refusal is returned as
    // "refused:", which the task's end audits (butler-handover) and raises as an alert (handover-failed).
    const fenced = handoverFence(project, root, outbox, abs, new TextEncoder().encode(text).length);
    if (fenced) return `refused: ${outbox}: ${fenced}`;
    ensureParentDir(abs);
    Deno.writeTextFileSync(abs, text);
    return `written: ${outbox}`;
  } catch (e) {
    return `failed: ${redactSecrets(String(e))}`;
  }
}

/** v12.75 (review g3 R17b): why PROMPIT may not write the handover note to `rel` (the partner's inbox, from the project
 *  root), or null: the refusals every model-originated write meets in this process, in their order. */
function handoverFence(project: string, root: string, rel: string, abs: string, bytes: number): string | null {
  let enforce = parseEnforce("");
  try { enforce = parseEnforce(readPrompit(root)); } catch { /* no rules file */ }
  // Next version (the read wall, part 1): then the project's fences of where the path really is, when a link inside the
  // project leads elsewhere: a Pep write's (pepLinkedRefusal), then the persistence list.
  // Next version (links): the walls are asked of the real path too, where a Pep write asks them.
  const real = linkedRel(root, rel);
  const walls = (r: string) => supportWallRefusal(project, root, enforce, r) ?? issuesWallRefusal(project, enforce, r);
  return pepWriteRefusal(root, rel, rel, enforce, walls, bytes)
    ?? persistenceRefusal(enforce, rel)
    ?? hardLinkWriteRefusal(abs, rel)
    ?? pepLinkedRefusal(root, rel, rel, enforce, root, walls)
    ?? (real === null ? null : persistenceRefusal(enforce, real));
}
