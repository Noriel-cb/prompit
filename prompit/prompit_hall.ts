// prompit_hall.ts
// A Discord hall (v12.44): one bot channel for several Props (the operator, 7 October 2026: "so users won't need to create
// multiple apps for different props"). The courier writes each message a person under Who may write sends there into its
// own hall-in/; this module takes it by its first word: an @address or a Discord role's mention sends it to that Prop, a
// command (/props, /status, /profile, /load, /stop, /help, /image, /video, or the same with "!") is PROMPIT's own business, and anything else
// goes to the hall's default Prop. A routed message lands in the Prop's inbox/discord/, where everything is as for a Prop
// channel (prompit_support.ts): the batch, the retries, the redirect, the held replies, the Prop's profile loading first.
//
// A command is read by PROMPIT's code here and never reaches a model, so no model can give one or forge one (no model can
// write hall-in/, outside every project, nor any inbox/discord/), and only the people under May command may give one. Its
// answer is PROMPIT's own fixed words, filed in the courier's hall-out/: under approved/ when the operator's rule for that
// hall lets PROMPIT's answers go without approval, else under pending/, listed in the default Prop's OUTBOX for a decision.
// What it changes (a profile, the engine, a stop) is audited and reaches the phone.
//
// Nothing here may import from prompit_server.ts or the run core: the scheduler hands in what a command needs (HallDeps).

import { state, chatKey, appendAlert, loopDirFor, DISCORD_ID_RE, type ConnectorRead, type HallMember, type LlamaProfile } from "./prompit_state.ts";
import { loopAudit } from "./prompit_record.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { connectorGrantsFor, outboxGrantVerdict, outboxAutoSends, type OutboxItem } from "./prompit_outbox.ts";
import { imagePromptRefusal, IMAGE_PROMPT_MAX } from "./prompit_imagegen.ts";
import { videoPromptRefusal, VIDEO_PROMPT_MAX } from "./prompit_videogen.ts";
import { joinPath, writeFileAtomic, statSafe, isFile } from "./prompit_core.ts";
import { safeTarget } from "./prompit_paths.ts";
import { messageAttachments, carryImages, routedImageFields, dropImagesOf, sweepOrphanImages } from "./prompit_images.ts";
import { profileByName, imageSetupProblem, videoSetupProblem, PICTURES, VIDEOS } from "./prompit_profiles.ts";
import { discordReaderOf, PROP_QUEUE_MAX, type PropState, type TaskReply } from "./prompit_propstate.ts";

/** The courier's folders for a hall, in its own folder (courier/discord.ts HALL_IN_DIR, HALL_OUT_DIR; pinned by a test). */
export const HALL_IN = "hall-in";
export const HALL_OUT = "hall-out";
/** The commands, given as /verb or !verb, after an optional @address. v12.74: "image", a picture from a Prop on Pictures.
 *  v12.85: "video", a video from a Prop on Videos. */
export const HALL_VERBS = ["props", "status", "profile", "load", "stop", "help", "image", "video"] as const;
/** v12.85: the commands that make something on a Prop's built-in profile and send it back to the chat: they go to the Prop
 *  here on that profile, never to the one a person last wrote to, and leave no "last Prop" behind (that Prop cannot answer
 *  the plain messages that would follow). */
export const HALL_MAKE_VERBS: readonly HallVerb[] = ["image", "video"];
export type HallVerb = typeof HALL_VERBS[number];
/** Commands one person may give in an hour; past it they are ignored (audited, never answered). */
export const HALL_COMMANDS_PER_HOUR = 30;
/** The longest answer, within the courier's 1,900 characters for a message. */
export const HALL_ANSWER_MAX = 1_900;
/** Who speaks in an answer: PROMPIT, never a Prop (the courier labels a Prop's own posts with its address). */
export const HALL_ANSWER_HEAD = "**PROMPIT:** ";

export type HallParse =
  | { kind: "route"; member: HallMember; text: string; named: boolean }
  | { kind: "command"; member: HallMember; verb: HallVerb; arg: string; named: boolean }
  // v12.47: an @address that names no Prop. PROMPIT asks back in its own words and queues nothing.
  | { kind: "unknown"; address: string; text: string };

/** The one member an address means (v12.47). `slips`: also the slips a person makes typing one, a "-" or "_" too many or
 *  too few, but only when EXACTLY ONE member matches with those characters left out, so a slip never picks one Prop out of
 *  two it could mean. Case never matters. */
export function hallMemberFor(address: string, members: HallMember[], slips = true): HallMember | undefined {
  const a = address.toLowerCase();
  const exact = members.find((m) => m.address === a);
  if (exact || !slips) return exact;
  const loose = (s: string) => s.toLowerCase().replace(/[-_]/g, "");
  const hits = members.filter((m) => loose(m.address) === loose(a));
  return hits.length === 1 ? hits[0] : undefined;
}

/** Words that start with @ in Discord and are not an address PROMPIT gives: they go on as before, to the default. */
const HALL_NOT_ADDRESSES = new Set(["everyone", "here"]);

/** The address a text OPENS with (v12.47): "@name", or "@name 2" read as "@name2", each with an optional ":" or ","; the
 *  member it names and how much text it takes, or the address as written when it names nobody, or null when the text does
 *  not open with one (or opens with @everyone or @here). Exact names before slips, and the name as written before the
 *  joined number: "@primo 2" is @primo with "2" after it when @primo exists, and @primo2 only when it does not. */
function leadingAddress(text: string, members: HallMember[]): { member: HallMember; len: number } | { unknown: string } | null {
  const at = /^@([A-Za-z0-9][A-Za-z0-9_-]{0,31})(?=[\s:,]|$)[:,]?/.exec(text);
  if (!at || HALL_NOT_ADDRESSES.has(at[1].toLowerCase())) return null;
  const num = /^@([A-Za-z0-9][A-Za-z0-9_-]{0,31})\s+(\d{1,3})(?=[\s:,]|$)[:,]?/.exec(text);
  const tries: [string, number][] = [[at[1], at[0].length], ...(num ? [[num[1] + num[2], num[0].length] as [string, number]] : [])];
  for (const slips of [false, true]) {
    for (const [addr, len] of tries) {
      const member = hallMemberFor(addr, members, slips);
      if (member) return { member, len };
    }
  }
  return { unknown: at[1] };
}

/** What a hall message asks, from its first words. Pure. An @address (with an optional ":" or "," after it) or a mapped
 *  role's mention names a member and is taken off the text. A command is a known verb after "/" or "!", at the start or
 *  right after the address; its argument is the rest of that line. Anything else goes to the member named, or to the
 *  default.
 *
 *  v12.47: an @name that names no Prop is NOT the default's any more: it is { kind: "unknown" }, and PROMPIT asks back. On
 *  8 October 2026 "@primo 2 /stop" (a space in "@primo2") named nobody, so it went to the default Prop as a task, the
 *  command word with it; the task swapped the engine and began on old messages (SECURITY_FINDINGS SF-004). An address
 *  followed by a lone number joins it ("@primo 2" means @primo2) when that is what names a Prop, and so do the slips
 *  hallMemberFor allows (leadingAddress). A command given without an address takes one at the start of its argument:
 *  "/stop @primo2" is "@primo2 /stop", and "/stop @nobody" is asked back, never a stop for the default. */
export function parseHallMessage(text: string, read: ConnectorRead): HallParse | null {
  const members = read.members ?? [];
  const dflt = members.find((m) => m.project === read.project) ?? members[0];
  if (!dflt) return null;
  const whole = String(text ?? "");
  let rest = whole.replace(/^\s+/, "");
  let member = dflt;
  let named = false;
  const lead = leadingAddress(rest, members);
  const role = /^<@&(\d{17,20})>[:,]?/.exec(rest);
  if (lead && "unknown" in lead) return { kind: "unknown", address: lead.unknown, text: whole };
  const hit = lead ? lead : role ? (() => { const m = members.find((x) => x.role === role[1]); return m ? { member: m, len: role[0].length } : null; })() : null;
  if (hit) {
    member = hit.member;
    named = true;
    rest = rest.slice(hit.len).replace(/^\s+/, "");
  }
  const cmd = /^[/!]([A-Za-z]+)(?=\s|$)/.exec(rest);
  if (cmd && (HALL_VERBS as readonly string[]).includes(cmd[1].toLowerCase())) {
    const verb = cmd[1].toLowerCase() as HallVerb;
    // v12.74: /image takes every line after it, the picture's description; every other command the rest of its line.
    // v12.85: /video likewise, the video's.
    const after = rest.slice(cmd[0].length);
    const takesAll = verb === "image" || verb === "video";
    let arg = (takesAll ? after : after.split("\n")[0]).trim();
    if (!named) {
      const aim = leadingAddress(arg, members);
      if (aim && "unknown" in aim) return { kind: "unknown", address: aim.unknown, text: whole };
      if (aim) { member = aim.member; named = true; arg = arg.slice(aim.len).trim(); }
    }
    return { kind: "command", member, verb, arg: verb === "image" ? arg.slice(0, IMAGE_PROMPT_MAX + 1) : verb === "video" ? arg.slice(0, VIDEO_PROMPT_MAX + 1) : arg.slice(0, 80), named };
  }
  // A message that is only an address keeps its words, so the Prop still sees what was written.
  return { kind: "route", member, text: named && rest ? rest : whole, named };
}

/** The mark a command starts with in PROMPIT's answers: "!" in Slack, which keeps a message starting with / for its own
 *  slash commands and never sends it; "/" elsewhere. Both are read the same way (parseHallMessage). */
export type HallCmdMark = "/" | "!";
export function hallCmdMark(from?: { via: string }): HallCmdMark { return from?.via === "slack" ? "!" : "/"; }

/** PROMPIT's answer to an address that names no Prop (v12.47). Nothing is queued. To someone under May command (`full`) it
 *  names the Props, and the one meant when the address is the start of exactly one of them: the same names /help gives
 *  them. To anyone else it names no Prop, since before v12.47 nothing PROMPIT answered them ever did. */
export function hallUnknownAnswer(address: string, read: ConnectorRead, full: boolean, cmd: HallCmdMark = "/"): string {
  const said = `No Prop called @${address.slice(0, 32)} here, so nothing was queued.`;
  if (!full) return hallAnswerText(said);
  const members = read.members ?? [];
  const dflt = members.find((m) => m.project === read.project) ?? members[0];
  const loose = (s: string) => s.toLowerCase().replace(/[-_]/g, "");
  const a = loose(address);
  const near = a ? members.filter((m) => loose(m.address).startsWith(a) || a.startsWith(loose(m.address))) : [];
  const meant = near.length === 1 ? near[0] : dflt;
  return hallAnswerText(said + (near.length === 1 ? ` Did you mean @${meant.address}?` : "") +
    `\nProps here: ${members.map((m) => "@" + m.address + (m === dflt ? " (default)" : "")).join(", ")}. Put the address first, as in @${meant.address} ${cmd}stop.`);
}

/** What a command needs of the rest of PROMPIT, handed in by the scheduler (prompit_propdesk.ts), which holds the roster
 *  states its pass saves: a profile set here is saved on that pass, never by a second load. */
export interface HallDeps {
  roster: { project: string; st: PropState }[];
  /** The scheduler saves this Prop on its pass. */
  changed: (project: string) => void;
  /** v12.74: `parked`, the model a Prop on Pictures unloaded for a picture, which the next text task loads again. */
  engine: () => { up: boolean; model: string | null; loading: boolean; parked?: string };
  current: (project: string) => { id: number; goal: string } | null;
  halted: (project: string) => boolean;
  /** Stop the Prop's running task; the task's ID, or null when it has none running. */
  stop: (project: string) => number | null;
  /** What keeps the engine from loading a profile now (propLoadBusy), or null. */
  busy: () => string | null;
  /** Bring the engine to a profile now (propLoadNow); rejects with the reason. */
  load: (p: LlamaProfile) => Promise<string>;
  /** v12.50: the channel the command came from, for its words and the queued tasks /profile moves: Discord when absent. */
  source?: "discord" | "telegram" | "slack";
}

/** A hall destination's name and read, by name, while Discord is on. */
function halls(): Map<string, ConnectorRead> {
  const out = new Map<string, ConnectorRead>();
  const conn = state().connectors;
  if (!conn || !conn.discord.enabled) return out;
  for (const d of conn.discord.destinations) if (d.kind === "bot" && d.read?.mode === "hall" && d.read.members?.length) out.set(d.name, d.read);
  return out;
}

/** The registered project name for a chatKey, or null: the folder's Discord reader (paired Props are two names on one
 *  folder; one of them reads, as for a Prop channel). */
function projectOfKey(key: string): string | null {
  return discordReaderOf(key);
}

const commandTimes = new Map<string, number[]>();
/** The answers to addresses that name no Prop (v12.47), counted apart, so a person's slips never spend their commands; the
 *  notes saying where a message without an address went (v12.48) are counted here too. */
const askBackTimes = new Map<string, number[]>();

/* ---- where a message with no address goes (v12.48, "4c, yes") ------------------------------------------------------------
 *
 * Until v12.48 a message with no address always went to the hall's default Prop. On 8 October 2026 "Add more details and
 * improve the graphics and visuals." was meant for @primo2, the Prop the operator had been talking to, and went to the
 * default @primo1 instead, which swapped the engine to another model (84 s) before it was stopped (scope-1247 §4). Now, in
 * this order: a Discord REPLY goes to the Prop the replied-to message belongs to (a message routed to it, settled or not, or
 * a post of its own, which the courier's sent receipt names by its Discord id); else the Prop this person last wrote to in
 * this hall, by address or so, within HALL_AFFINITY_MS; else the default, as before. An address always wins. A command given
 * without an address is aimed the same way (its answer names the Prop it acted on). When the choice is not the default,
 * PROMPIT says where the message went, in its own words. What a person last wrote to is kept in memory only: after a
 * restart, or with a clock that moved back, a message without an address goes to the default, as before. */
export const HALL_AFFINITY_MS = 30 * 60_000;
const hallAffinity = new Map<string, { address: string; project: string; at: number }>();
const affinityKey = (dest: string, author: string) => dest + "\u0000" + author;

/** Remember that `author` wrote to `member` in hall `dest` at `now` (v12.48). */
export function rememberAffinity(dest: string, author: string, member: HallMember, now: number): void {
  hallAffinity.set(affinityKey(dest, author), { address: member.address, project: member.project, at: now });
  if (hallAffinity.size > 2_000) hallAffinity.delete(hallAffinity.keys().next().value!);
}

/** The member whose folder holds the message `ref` (routed to it, waiting or settled), or whose courier receipt in
 *  outbox/sent/ names `ref` as the Discord message it posted (v12.48). Read through safeTarget; nothing is written. */
export function hallReplyMember(members: HallMember[], ref: string): HallMember | undefined {
  if (!DISCORD_ID_RE.test(ref)) return undefined;
  const said = `Discord message ${ref}`;
  for (const m of members) {
    const pname = projectOfKey(m.project);
    const root = pname ? state().projects[pname] : null;
    if (!root) continue;
    for (const rel of [`inbox/discord/${ref}.json`, `inbox/discord/settled/${ref}.json`]) {
      const p = safeTarget(root, rel);
      if (p && isFile(p)) return m;
    }
    const sent = safeTarget(root, "outbox/sent");
    if (!sent) continue;
    let names: string[] = [];
    try { names = [...Deno.readDirSync(sent)].filter((e) => e.isFile && /\.json$/i.test(e.name)).map((e) => e.name); } catch { continue; }
    for (const n of names) {
      const p = joinPath(sent, n);
      if ((statSafe(p)?.size ?? 0) > 64_000) continue;
      let text = "";
      try { text = Deno.readTextFileSync(p); } catch { continue; }
      if (!text.includes(said)) continue;
      try { if ((JSON.parse(text)?.courier?.detail ?? "") === said) return m; } catch { /* not a receipt */ }
    }
  }
  return undefined;
}

/** Where a message with no address goes instead of the default (v12.48), and why, or null for the default. */
export function hallAffinityFor(read: ConnectorRead, dest: string, author: string, replyTo: unknown, now: number): { member: HallMember; via: "reply" | "last"; ago: number } | null {
  const members = read.members ?? [];
  const ref = typeof replyTo === "string" ? replyTo : "";
  if (ref) { const m = hallReplyMember(members, ref); if (m) return { member: m, via: "reply", ago: 0 }; }
  const a = hallAffinity.get(affinityKey(dest, author));
  if (a && now >= a.at && now - a.at <= HALL_AFFINITY_MS) {
    const m = members.find((x) => x.address === a.address && x.project === a.project);
    if (m) return { member: m, via: "last", ago: now - a.at };
  }
  return null;
}

/** PROMPIT's words for where a message with no address went (v12.48). */
export function hallAffinityNote(member: HallMember, via: "reply" | "last", ago: number, cmd: HallCmdMark = "/"): string {
  const why = via === "reply" ? "the message you replied to" : `the Prop you last wrote to, ${Math.max(1, Math.round(ago / 60_000))} min ago`;
  return hallAnswerText(`→ @${member.address} (${why}). To choose another Prop, put its @address first; @${member.address} ${cmd}stop stops its task.`);
}
/** v12.50: the Prop `author` last wrote to in `dest` within HALL_AFFINITY_MS, still a member with the same folder, or null.
 *  The same memory as hallAffinityFor's, for a channel whose replies it follows itself (Telegram). */
export function hallLastProp(dest: string, author: string, members: HallMember[], now: number): { member: HallMember; ago: number } | null {
  const a = hallAffinity.get(affinityKey(dest, author));
  if (!a || now < a.at || now - a.at > HALL_AFFINITY_MS) return null;
  const m = members.find((x) => x.address === a.address && x.project === a.project);
  return m ? { member: m, ago: now - a.at } : null;
}

/** One more command from `author` within the hour, or false when they are past HALL_COMMANDS_PER_HOUR. */
export function commandAllowed(author: string, now: number, times = commandTimes): boolean {
  const kept = (times.get(author) ?? []).filter((t) => t > now - 3_600_000 && t <= now);
  if (kept.length >= HALL_COMMANDS_PER_HOUR) { times.set(author, kept); return false; }
  kept.push(now);
  times.set(author, kept);
  return true;
}

/** The answer's words: PROMPIT's head, the body, no link, within HALL_ANSWER_MAX. */
export function hallAnswerText(body: string): string {
  // "www." too: the courier refuses an answer that goes without approval when it holds either (NOTIFY_LINK_RE), and a task's
  // first line in /status is words a person wrote.
  // deno-lint-ignore no-control-regex
  const clean = String(body ?? "").replace(/[a-z][a-z0-9+.-]*:\/\//gi, "").replace(/www\./gi, "www ").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  return (HALL_ANSWER_HEAD + clean).slice(0, HALL_ANSWER_MAX);
}

/** File one answer for the courier (approved/ under the operator's rule, else pending/ for OUTBOX), through a temp file and
 *  a rename, named by the command's message ID. */
export function fileHallAnswer(courierDir: string, dest: string, replyTo: string, text: string, auto: boolean, now = Date.now()): void {
  const dir = joinPath(joinPath(courierDir, HALL_OUT), auto ? "approved" : "pending");
  Deno.mkdirSync(dir, { recursive: true });
  const body = auto
    ? { kind: "reply", to: dest, reply_to: replyTo, text, decided: "approve", decided_by: "hall-auto", decided_at: new Date(now).toISOString() }
    : { kind: "reply", to: dest, reply_to: replyTo, text, at: new Date(now).toISOString() };
  writeFileAtomic(joinPath(dir, `${replyTo}.json`), JSON.stringify(body, null, 2) + "\n");
}

function stateWord(deps: HallDeps, project: string, st: PropState | undefined): string {
  if (!st) return "no Prop keeps this folder";
  if (deps.halted(project)) return "held (.prompit_halt)";
  const cur = deps.current(project);
  const q = st.queue.length;
  return (cur ? `working on #${cur.id}` : q ? "waiting" : "asleep") + (q ? ` · ${q} queued` : "");
}

/** The answer to one command, and what it changed (for the phone), or null when nothing changed. Never throws. */
/** `from`, v12.74: the chat and message the command came from, where an /image task's picture goes back; `to` in the
 *  result, the Prop an /image task went to, which its record and the phone name (not the default it was addressed to). */
export function runHallCommand(p: Extract<HallParse, { kind: "command" }>, read: ConnectorRead, deps: HallDeps, from?: TaskReply): { answer: string; changed: string | null; later?: Promise<string>; to?: HallMember } {
  const members = read.members ?? [];
  const dflt = members.find((m) => m.project === read.project) ?? members[0];
  const row = (m: HallMember) => { const name = projectOfKey(m.project); return { name, st: name ? deps.roster.find((r) => r.project === name)?.st : undefined }; };
  const line = (m: HallMember) => {
    const { name, st } = row(m);
    return `@${m.address}${m === dflt ? " (default)" : ""} — ${st ? st.name : name ?? "a folder no longer registered"}` +
      (st ? ` · profile ${st.profile ?? "none"} · ${stateWord(deps, name!, st)}` : name ? " · no Prop keeps this folder" : "");
  };
  const target = p.member;
  const { name: tName, st: tSt } = row(target);
  // Slack keeps a message that starts with / for its own slash commands and never sends it, so its answers name the ! forms.
  const c = hallCmdMark(from);
  switch (p.verb) {
    case "help":
      return { changed: null, answer: hallAnswerText(
        (c === "!"
          ? "Commands: !props, !status, !profile <name>, !load <name>, !stop, !help (Slack keeps / for its own commands). Put an address first to aim one at a Prop, as in @"
          : "Commands: /props, /status, /profile <name>, /load <name>, /stop, /image <description>, /video <description>, /help (or ! instead of /). Put an address first to aim one at a Prop, as in @") +
        `${target.address} ${c}stop. Without an address, a message goes to the Prop it replies to, or the one you last wrote to in the past 30 minutes, else to the default Prop.\nProps here: ${members.map((m) => "@" + m.address + (m === dflt ? " (default)" : "")).join(", ")}`) };
    case "props":
      return { changed: null, answer: hallAnswerText(`Props in this hall:\n${members.map(line).join("\n")}`) };
    case "status": {
      const e = deps.engine();
      const eng = e.loading ? "Engine: loading a profile" : e.up ? `Engine: running ${e.model ?? "a model"}`
        // v12.85: or for videos, or a prompt sent straight to either.
        : e.parked ? `Engine: ${e.parked} unloaded for pictures or videos; it loads again with the next task that needs it` : "Engine: stopped";
      const busy = members.map((m) => {
        const { name } = row(m);
        const cur = name ? deps.current(name) : null;
        return line(m) + (cur ? `\n   #${cur.id}: ${cur.goal.split("\n")[0].slice(0, 80)}` : "");
      });
      return { changed: null, answer: hallAnswerText(`${eng}\n${busy.join("\n")}`) };
    }
    case "profile": {
      if (!tName || !tSt) return { changed: null, answer: hallAnswerText(`@${target.address} has no Prop, so it has no profile.`) };
      const want = p.arg.trim();
      if (!want) return { changed: null, answer: hallAnswerText(`@${target.address} uses profile ${tSt.profile ?? "none"}. To change it: @${target.address} ${c}profile <name>, or ${c}profile none.`) };
      const clear = /^(none|off|clear)$/i.test(want);
      const prof = clear ? null : profileByName(want);
      if (!clear && !prof) return { changed: null, answer: hallAnswerText(`There is no engine profile named "${want.slice(0, 40)}". ${c}status lists what runs; the profiles are under PROPS, SETUP.`) };
      // v12.72: a Prop that answers here needs a chat model; an image profile would refuse every task this channel sends it.
      if (prof?.kind === "image") return { changed: null, answer: hallAnswerText(`Profile ${prof.name} makes images, and a Prop that answers messages here needs a chat model, so @${target.address} keeps profile ${tSt.profile ?? "none"}.`) };
      // v12.85: nor a video profile: /video sends such a Prop its videos, a chat message needs a text model.
      if (prof?.kind === "video") return { changed: null, answer: hallAnswerText(`Profile ${prof.name} makes videos, and a Prop that answers messages here needs a chat model, so @${target.address} keeps profile ${tSt.profile ?? "none"}.`) };
      if (prof) tSt.profile = prof.name; else delete tSt.profile;
      // v12.44 (the operator's "yes to h"): the Discord tasks already queued for this Prop move to it too.
      // v12.50: from Telegram, its Telegram tasks.
      const src = deps.source ?? "discord";
      const via = src === "telegram" ? "Telegram" : src === "slack" ? "Slack" : "Discord";
      let moved = 0;
      for (const t of tSt.queue) {
        if (t.src !== src) continue;
        if (prof) t.profile = prof.name; else delete t.profile;
        moved++;
      }
      deps.changed(tName);
      loopAudit(tName, "butler-profile", `default profile: ${prof ? prof.name : "cleared"} (by a command in ${via}${moved ? `; ${moved} queued ${via} task(s) moved` : ""})`);
      return {
        changed: `@${target.address}'s profile is now ${prof ? prof.name : "none"}`,
        answer: hallAnswerText(`@${target.address} now uses profile ${prof ? prof.name : "none"}, from its next task (the engine reloads before it, never during one)` +
          (moved ? `; ${moved} queued ${via} task(s) moved to it.` : ".")),
      };
    }
    case "load": {
      const want = p.arg.trim();
      const prof = want ? profileByName(want) : (tSt?.profile ? profileByName(tSt.profile) : null);
      if (!prof) return { changed: null, answer: hallAnswerText(want ? `There is no engine profile named "${want.slice(0, 40)}".` : `Name a profile: ${c}load <name>.`) };
      // v12.72: an image profile is never loaded ahead of time: sd-cli loads its files for each image and lets them go.
      if (prof.kind === "image") return { changed: null, answer: hallAnswerText(`Profile ${prof.name} makes images, so there is nothing to load: each image loads its own files and lets them go. A task on it makes its images when its turn comes.`) };
      // v12.85: nor a video profile, for the same reason.
      if (prof.kind === "video") return { changed: null, answer: hallAnswerText(`Profile ${prof.name} makes videos, so there is nothing to load: each video loads its own files and lets them go. A task on it makes its video when its turn comes.`) };
      // The approved scope: busy is said, never queued and never an interruption; a task on that profile loads it anyway.
      const busy = deps.busy();
      if (busy) return { changed: null, answer: hallAnswerText(`The engine is in use (${busy}), and ${c}load never interrupts it. A task on profile ${prof.name} loads it before it starts; ${c}status says when the engine is free.`) };
      const later = deps.load(prof);
      return {
        changed: `loading profile ${prof.name} (${prof.engine.model})`,
        answer: hallAnswerText(`Loading profile ${prof.name} (${prof.engine.model}) when the engine is free; a large model takes minutes. ${c}status says when it runs.`),
        later,
      };
    }
    case "stop": {
      if (!tName) return { changed: null, answer: hallAnswerText(`@${target.address}'s folder is not registered any more.`) };
      const id = deps.stop(tName);
      return id === null
        ? { changed: null, answer: hallAnswerText(`@${target.address} is not working on anything.`) }
        : { changed: `@${target.address}'s task #${id} stopped`, answer: hallAnswerText(`Stopped @${target.address}'s task #${id}.`) };
    }
    case "image":
      return makeCommand(IMAGE_COMMAND, p, members, row, deps, from);
    case "video":
      return makeCommand(VIDEO_COMMAND, p, members, row, deps, from);
  }
}

/** v12.85 (review, 31 October 2026): what /image and /video differ by. Everything else is one function (makeCommand), so a
 *  fix to one is a fix to both. `goes` is when its answer says it comes back: a picture or a video (8 December 2026) by
 *  the operator's rule for its connector when that sends it, otherwise once approved. */
interface MakeCommandKind {
  kind: "image" | "video";
  /** "pictures", "videos": what a Prop here makes. */
  plural: string;
  /** "picture", "video": one of them. */
  one: string;
  /** "No picture", "No video": the head of every refusal after the Prop is found. */
  none: string;
  profile: string;
  /** The words after the command in its example. */
  example: string;
  /** Where the model is set up, in the engine settings. */
  setUp: string;
  promptRefusal: (desc: string) => string | null;
  setupProblem: () => string | null;
  /** The file field of the probe made as the task's answer will be. */
  probe: { image: string } | { video: string };
  comesBack: (goes: boolean) => string;
}

/** v12.74: /image <description>, the operator's "pictures with no text model at all, routed by PROMPIT's own code". A
 *  task for the Prop here on Pictures (the one named first, or the only one), its words the description, its picture
 *  sent back to this chat: written into that Prop's outbox/ as a request, under the operator's rules for the connector
 *  (imageTaskReply). Refused in fixed words, nothing queued, when no Prop here makes pictures, when it is not clear
 *  which, when the description is one no picture may have (imagePromptRefusal), when the image model is not set up, or
 *  when this connector could not carry the picture back from that Prop (images off, not granted): a picture made where
 *  nobody asked for it to stay is no answer. A chat MESSAGE to a Prop on Pictures is still refused at its turn: it needs
 *  a text model to answer it. */
const IMAGE_COMMAND: MakeCommandKind = {
  kind: "image", plural: "pictures", one: "picture", none: "No picture", profile: PICTURES, example: "a lighthouse at dusk",
  setUp: "once the image model is set up under IMAGE in the engine settings", promptRefusal: imagePromptRefusal, setupProblem: imageSetupProblem,
  probe: { image: "images/x.jpg" }, comesBack: (goes) => `It comes back here ${goes ? "when it is done" : "once it is approved in PROMPIT's OUTBOX"}.`,
};

/** v12.85: /video <description>, as /image: a task for the Prop here on Videos, its video sent back to this chat as a
 *  request in that Prop's outbox/ (videoTaskReply). It goes the way its reply goes (8 December 2026): by the operator's
 *  rule where that sends it, otherwise once approved in OUTBOX. Refused as /image is, its connector's Videos switch among
 *  the reasons. */
const VIDEO_COMMAND: MakeCommandKind = {
  kind: "video", plural: "videos", one: "video", none: "No video", profile: VIDEOS, example: "waves on a beach at dawn",
  setUp: "once the video model is set up under VDO in the engine settings", promptRefusal: videoPromptRefusal, setupProblem: videoSetupProblem,
  probe: { video: "videos/x.webm" }, comesBack: (goes) => `A video takes many minutes; it comes back here ${goes ? "when it is done" : "once it is approved in PROMPIT's OUTBOX"}.`,
};

function makeCommand(k: MakeCommandKind, p: Extract<HallParse, { kind: "command" }>, members: HallMember[], row: (m: HallMember) => { name: string | null; st: PropState | undefined }, deps: HallDeps, from?: TaskReply): { answer: string; changed: string | null; to?: HallMember } {
  const onProfile = (m: HallMember) => { const st = row(m).st; return !!st?.profile && profileByName(st.profile)?.kind === k.kind; };
  const makers = members.filter(onProfile);
  const list = makers.map((m) => "@" + m.address).join(", ");
  const no = (body: string) => ({ changed: null, answer: hallAnswerText(body) });
  const verb = "/" + k.kind;
  // Slack takes text only for now: nothing could come back there, so nothing is made, whichever Prop is named.
  if (from?.via === "slack") return no(`${k.none}: Slack takes text only for now, so it could not be sent back here.`);
  let to: HallMember;
  if (p.named) {
    if (!onProfile(p.member)) return no(`@${p.member.address} does not make ${k.plural}${makers.length ? `; ${makers.length === 1 ? "the Prop here that does is" : "the Props here that do are"} ${list}` : ""}. A Prop makes them on the profile ${k.profile}, chosen under PROPS, SETUP.`);
    to = p.member;
  } else if (makers.length === 1) to = makers[0];
  else if (makers.length > 1) return no(`Several Props here make ${k.plural}: ${list}. Put the address first, as in @${makers[0].address} ${verb} ${k.example}.`);
  else return no(`No Prop here makes ${k.plural}. A Prop makes them on the profile ${k.profile}, chosen under PROPS, SETUP, ${k.setUp}.`);
  const { name, st } = row(to);
  if (!name || !st) return no(`@${to.address}'s folder is not registered any more.`);
  const desc = p.arg.trim();
  if (!desc) return no(`Describe the ${k.one} after the command, as in @${to.address} ${verb} ${k.example}.`);
  const bad = k.promptRefusal(desc);
  if (bad) return no(`${k.none}: ${bad}.`);
  const setup = k.setupProblem();
  if (setup) return no(`${k.none}: ${setup}.`);
  if (!from) return no(`${k.none}: PROMPIT could not tell where to send it back.`);
  // The same check the OUTBOX makes on the answer the task will write: one that could not come back is not made.
  const probe: OutboxItem = from.via === "telegram"
    ? { kind: "telegram", text: "-", reply_to: from.id, ...k.probe }
    : { kind: "message", to: from.to, text: "-", reply_to: from.id, ...k.probe };
  const g = connectorGrantsFor(state().connectors, to.project);
  const blocked = outboxGrantVerdict(probe, g);
  if (blocked) return no(`${k.none}: it could not be sent back here from @${to.address} (${blocked}).`);
  if (st.queue.length >= PROP_QUEUE_MAX) return no(`@${to.address}'s queue is full (${PROP_QUEUE_MAX} tasks); try again later.`);
  const id = st.seq++;
  st.queue.push({ id, goal: desc, src: k.kind, at: Date.now(), profile: st.profile, reply: from });
  deps.changed(name);
  const ahead = st.queue.length - 1 + (deps.current(name) ? 1 : 0);
  return {
    changed: `@${to.address} queued a ${k.one} (task #${id})`,
    to,
    answer: hallAnswerText(`@${to.address} makes the ${k.one} as task #${id}${ahead ? `, after ${ahead} task${ahead === 1 ? "" : "s"} ahead of it` : ""}. ${k.comesBack(outboxAutoSends(probe, g))}`),
  };
}

const keptSaid = new Set<string>();

/* ------------------------------ what ran, kept for a day ------------------------------ */

/** v12.50 hardening (scope-1250-hardening B10): every command PROMPIT ran, and every address question it answered, from a
 *  connector's message, by key ("hall:<message ID>", "tg:<update ID>"), for COMMANDS_RAN_MS, in a file beside the server
 *  (the _install record folder), never in a project. The courier can read a message twice (it stopped after writing the
 *  file and before saving where it got to), and a command read twice ran twice: a second /stop stops the NEXT task. Held
 *  in memory alone before, that lasted until PROMPIT restarted. RECORDED BEFORE IT RUNS: when the record cannot be written,
 *  the command does not run and its file stays for the next pass, because a command not run yet can still run, and one run
 *  twice cannot be taken back. */
export const COMMANDS_RAN_FILE = "commands-ran.json";
export const COMMANDS_RAN_MS = 24 * 3600_000;
export const COMMANDS_RAN_MAX = 5_000;
// v12.75 (review g5 K1b): a Telegram key may carry the courier's epoch, "tg:<epoch>:<update ID>" (prompit_telegram.ts): when the
// courier's numbering begins again, a new message with an old number is not "run already". The epoch is what
// prompit_support.ts COURIER_EPOCH_RE allows. The key with no epoch is what it was.
const COMMANDS_RAN_KEY = /^(hall|tg|sl):(?:[A-Za-z0-9_-]{4,40}:)?\d{1,20}$/;
let ranRecord: Map<string, number> | null = null;
let ranPathSet: string | null = null;
const commandsRanPath = () => ranPathSet ?? joinPath(loopDirFor("_install"), COMMANDS_RAN_FILE);

/** Where the record is kept, for the test suite only: a fresh file, read again on next use. */
export function commandsRanAt(path: string | null): void { ranPathSet = path; ranRecord = null; }

/** The record, read once a launch. Missing: empty. Unreadable: empty, and said in the record (it is written whole each
 *  time, by temp file and rename, so this is a disk fault, not a half-written file). */
function ranLoad(): Map<string, number> {
  if (ranRecord) return ranRecord;
  const m = new Map<string, number>();
  try {
    const o = JSON.parse(Deno.readTextFileSync(commandsRanPath()));
    const ran = o && typeof o === "object" && !Array.isArray(o) && o.ran && typeof o.ran === "object" && !Array.isArray(o.ran) ? o.ran as Record<string, unknown> : {};
    for (const [k, t] of Object.entries(ran)) if (COMMANDS_RAN_KEY.test(k) && typeof t === "number" && Number.isFinite(t)) m.set(k, t);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) loopAudit("_install", "commands-ran", `the record of commands run could not be read (${(e as Error).name}); it starts again empty`);
  }
  ranRecord = m;
  return m;
}

/** Whether a command (or an answer) with this key ran in the last COMMANDS_RAN_MS. A time after now (the clock moved back)
 *  still counts as recent. */
export function commandRan(key: string, now = Date.now()): boolean {
  const t = ranLoad().get(key);
  return t !== undefined && now - t < COMMANDS_RAN_MS;
}

/** Record a command as run, BEFORE running it. False when the record could not be written: then it must not run. */
export function recordCommandRan(key: string, now = Date.now()): boolean {
  if (!COMMANDS_RAN_KEY.test(key)) return false;
  const next = new Map([...ranLoad()].filter(([, t]) => now - t < COMMANDS_RAN_MS));
  next.delete(key);
  next.set(key, now);
  while (next.size > COMMANDS_RAN_MAX) next.delete(next.keys().next().value!);
  const p = commandsRanPath();
  try {
    Deno.mkdirSync(p.replace(/[\\/][^\\/]*$/, ""), { recursive: true });
    writeFileAtomic(p, JSON.stringify({ v: 1, ran: Object.fromEntries(next) }) + "\n");
  } catch { return false; }
  ranRecord = next;
  return true;
}

/** v12.75: the entries under one prefix taken out of the record, for a connector's RESET (a new Telegram bot numbers its
 *  messages afresh, so an entry of the old bot's could make a new message read as run already). Handed back so they are
 *  kept beside the rest of what the reset moved. Null when the record could not be written: nothing is taken then. */
export function forgetCommandsRan(prefix: "tg:" | "sl:"): Record<string, number> | null {
  const gone: Record<string, number> = {};
  const next = new Map<string, number>();
  for (const [k, t] of ranLoad()) { if (k.startsWith(prefix)) gone[k] = t; else next.set(k, t); }
  if (!Object.keys(gone).length) return gone;
  try { writeFileAtomic(commandsRanPath(), JSON.stringify({ v: 1, ran: Object.fromEntries(next) }) + "\n"); } catch { return null; }
  ranRecord = next;
  return gone;
}

/** Take what the courier wrote in hall-in/ (v12.44): route each message to its Prop's inbox/discord/, or run its command.
 *  A file is deleted once it is routed or answered; one whose hall is not configured now, or whose Prop's folder cannot be
 *  written, stays, said once a launch. Never throws for one bad file. */
export function hallIntake(courierDir: string, deps: HallDeps, now = Date.now()): { routed: number; commands: number; dropped: number } {
  const res = { routed: 0, commands: 0, dropped: 0 };
  const dir = joinPath(courierDir, HALL_IN);
  let names: string[] = [];
  try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && /^\d{17,20}\.json$/.test(e.name)).map((e) => e.name).sort(); } catch { return res; }
  // v12.53: an image whose message was taken away (a command, an answered address) goes too, once it is old enough.
  sweepOrphanImages(dir, now);
  if (!names.length) return res;
  const H = halls();
  const gone = (name: string, why: string) => {
    try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, name.slice(0, -5)); } catch { /* next time */ }
    loopAudit("_install", "hall-intake", `${name} dropped: ${why}`);
    res.dropped++;
  };
  const keep = (name: string, why: string) => {
    if (keptSaid.has(name)) return;
    keptSaid.add(name);
    loopAudit("_install", "hall-intake", `${name} kept: ${why}`);
  };
  for (const name of names) {
    let o: Record<string, unknown>;
    try {
      const p = joinPath(dir, name);
      if ((statSafe(p)?.size ?? 0) > 64_000) { gone(name, "larger than a message can be"); continue; }
      o = JSON.parse(Deno.readTextFileSync(p));
    } catch { gone(name, "not a readable message"); continue; }
    const id = String(o?.message_id ?? "");
    if (!o || typeof o !== "object" || o.from !== "discord" || o.mode !== "hall" || `${id}.json` !== name) { gone(name, "not a hall message"); continue; }
    const dest = String(o.destination ?? "");
    const read = H.get(dest);
    if (!read) { keep(name, `"${dest.slice(0, 32)}" is not a hall now (or Discord is off)`); continue; }
    const author = String(o.author_id ?? "");
    // The courier keeps only Who may write; checked again here, where it decides what a command may do.
    if (!DISCORD_ID_RE.test(author) || !read.allow_from.includes(author)) { gone(name, "its author is not under Who may write"); continue; }
    const parsed = parseHallMessage(typeof o.text === "string" ? o.text : "", read);
    if (!parsed) { keep(name, `the hall "${dest}" reaches no Prop`); continue; }
    const author_name = String(o.author_name ?? "?").slice(0, 64);
    // v12.48: no address: the Prop replied to, or the one this person last wrote to, before the default (hallAffinityFor).
    let via: { via: "reply" | "last"; ago: number } | null = null;
    // v12.74: not for /image, which goes to the Prop here on Pictures (makeCommand), never to the last one written to.
    // v12.85: nor /video, to the Prop here on Videos.
    if ((parsed.kind === "route" || (parsed.kind === "command" && !HALL_MAKE_VERBS.includes(parsed.verb))) && !parsed.named) {
      const dflt = parsed.member;
      const chosen = hallAffinityFor(read, dest, author, o.reply_to, now);
      if (chosen && !(chosen.member.address === dflt.address && chosen.member.project === dflt.project)) {
        parsed.member = chosen.member;
        via = { via: chosen.via, ago: chosen.ago };
      }
    }
    const why = (ago: number, v: "reply" | "last") => v === "reply" ? "the message replied to" : `the Prop this person last wrote to, ${Math.max(1, Math.round(ago / 60_000))} min ago`;
    // v12.47: an address that names no Prop gets PROMPIT's own question back and no task (hallUnknownAnswer). Anyone under
    // Who may write gets one, at most HALL_COMMANDS_PER_HOUR an hour of these (counted apart from commands); past that it
    // is dropped unanswered. Only someone under May command is told the Props' names, and only their answer may go
    // without approval under the operator's rule: before v12.47 nobody else could make PROMPIT post at all, and the rule
    // was given for answers to commands. Either way it is in the record.
    if (parsed.kind === "unknown") {
      // v12.50 hardening (B10): answered already (in the last day, across restarts): taken away, never answered again.
      if (commandRan("hall:" + id, now)) {
        try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch { /* still held; tried again next pass */ }
        continue;
      }
      const where = projectOfKey(read.project) ?? "_install";
      const addr = parsed.address.slice(0, 32);
      if (!commandAllowed(author, now, askBackTimes)) {
        loopAudit(where, "discord-route", `${id} from ${author_name} in ${dest}: @${addr} names no Prop; nothing queued, and no answer (past ${HALL_COMMANDS_PER_HOUR} such answers in an hour)`);
        gone(name, "an address that names no Prop, past the hourly limit for answers");
        continue;
      }
      if (!recordCommandRan("hall:" + id, now)) { keep(name, "the record of commands run could not be written, so it is not answered yet (it would be answered again after a restart); tried again next pass"); continue; }
      const commander = (read.may_command ?? []).includes(author);
      const auto = commander && !!read.answers_auto;
      let filed = "";
      try { fileHallAnswer(courierDir, dest, id, hallUnknownAnswer(parsed.address, read, commander), auto, now); }
      catch (e) { filed = `could not be filed (${(e as Error).name})`; }
      loopAudit(where, "discord-route", `${id} from ${author_name} in ${dest}: @${addr} names no Prop; nothing queued, asked back; answer ${filed || (auto ? "sent without approval" : "waits in OUTBOX")}`);
      try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch (e) {
        // Answered and not taken away: in the record already, so it is never answered twice.
        keep(name, `it was answered but could not be taken out of ${HALL_IN}/ (${(e as Error).name}); it is not answered again`);
      }
      res.dropped++;
      continue;
    }
    if (parsed.kind === "command") {
      // v12.50 hardening (B10): ran already (in the last day, across restarts): taken away, never run again.
      if (commandRan("hall:" + id, now)) {
        try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch { /* still held; tried again next pass */ }
        continue;
      }
      const where = projectOfKey(read.project) ?? "_install";
      if (!(read.may_command ?? []).includes(author)) {
        loopAudit(where, "discord-command", `${id} from ${author_name}: /${parsed.verb} refused, not under May command (no answer)`);
        gone(name, "a command from someone not under May command");
        continue;
      }
      if (!commandAllowed(author, now)) {
        loopAudit(where, "discord-command", `${id} from ${author_name}: /${parsed.verb} ignored, more than ${HALL_COMMANDS_PER_HOUR} commands in an hour (no answer)`);
        gone(name, "past the hourly limit for commands");
        continue;
      }
      if (!recordCommandRan("hall:" + id, now)) { keep(name, "the record of commands run could not be written, so it does not run yet (it would run again after a restart); tried again next pass"); continue; }
      const r = runHallCommand(parsed, read, deps, { via: "discord", to: dest, id });
      // The command has run, so its file goes whatever happens to the answer: kept, a /stop would stop the NEXT task too.
      let filed = "";
      try { fileHallAnswer(courierDir, dest, id, r.answer, !!read.answers_auto, now); }
      catch (e) { filed = `could not be filed (${(e as Error).name})`; }
      const target = projectOfKey((r.to ?? parsed.member).project) ?? where;
      // v12.48: a command aimed by an address, or by the person's last Prop, keeps that Prop as theirs.
      // v12.74: never /image: the Prop on Pictures cannot answer the plain messages that would follow it. v12.85: nor /video.
      if ((parsed.named || via) && !HALL_MAKE_VERBS.includes(parsed.verb)) rememberAffinity(dest, author, parsed.member, now);
      loopAudit(target, "discord-command", `${id} from ${author_name}: /${parsed.verb}${parsed.arg ? " " + redactSecrets(parsed.arg).slice(0, 200) : ""}${via ? ` (no address: @${parsed.member.address}, ${why(via.ago, via.via)})` : ""}${r.changed ? ` -> ${r.changed}` : ""}; answer ${filed || (read.answers_auto ? "sent without approval" : "waits in OUTBOX")}`);
      if (r.changed) appendAlert("discord-command", target, `${author_name} in ${dest}: ${r.changed}`, "info");
      if (r.later) {
        r.later.then(
          (done) => { loopAudit(target, "discord-command", `${id}: ${done}`); appendAlert("discord-command", target, `${done} (asked in ${dest})`, "info"); },
          (e) => { loopAudit(target, "discord-command", `${id}: the load did not happen: ${(e as Error).message ?? e}`); appendAlert("discord-command", target, `the profile asked for in ${dest} did not load: ${redactSecrets(String((e as Error).message ?? e)).slice(0, 200)}`, "warn"); },
        );
      }
      try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch (e) {
        // Not taken away (a scanner holding it): in the record, so a later pass only takes it away and never runs it again.
        keep(name, `it ran but could not be taken out of ${HALL_IN}/ (${(e as Error).name}); it is not run again`);
      }
      res.commands++;
      continue;
    }
    // A message for a Prop: into its folder's inbox/discord/, the address taken off, said where it came from.
    const pname = projectOfKey(parsed.member.project);
    const root = pname ? state().projects[pname] : null;
    const target = root ? safeTarget(root, `inbox/discord/${id}.json`) : null;
    if (!pname || !target) { keep(name, `@${parsed.member.address}'s folder is not registered or cannot take it`); continue; }
    let note = "";
    if (!isFile(target)) {
      try {
        Deno.mkdirSync(joinPath(root!, "inbox/discord"), { recursive: true });
        // v12.53: its images first (each checked again: the name, a plain file, the size, its own bytes), then the
        // message's own file, which is what a task is made from. The courier's own list of them is never copied.
        const inboxDir = safeTarget(root!, "inbox/discord");
        const carried = inboxDir ? carryImages(dir, id, inboxDir, id, messageAttachments(dir, id, o)) : [];
        const { images: _i, image_notes: _n, files: _f, file_notes: _fn, ...rest } = o;   // Files in: nor its list of text files
        writeFileAtomic(target, JSON.stringify({ ...rest, text: parsed.text, hall: dest, routed_to: parsed.member.address, ...(via ? { routed_by: via.via } : {}), ...routedImageFields(carried, o) }, null, 2) + "\n");
      } catch (e) { keep(name, `it could not be written into @${parsed.member.address}'s inbox/discord/ (${(e as Error).name})`); continue; }
      // v12.48: where it went, said once (only when this pass wrote the copy), within the same hourly count as an ask-back, and
      // under the same rule for going without approval: a May command person's under the operator's rule, anyone else's never.
      if (via) {
        if (!commandAllowed(author, now, askBackTimes)) note = "; no note (past the hourly limit for answers)";
        else {
          const auto = (read.may_command ?? []).includes(author) && !!read.answers_auto;
          try { fileHallAnswer(courierDir, dest, id, hallAffinityNote(parsed.member, via.via, via.ago), auto, now); note = auto ? "; said so without approval" : "; the note waits in OUTBOX"; }
          catch (e) { note = `; the note could not be filed (${(e as Error).name})`; }
        }
      }
    }
    if (parsed.named || via) rememberAffinity(dest, author, parsed.member, now);
    loopAudit(pname, "discord-route", `${id} from ${author_name} in ${dest}: to @${parsed.member.address}${parsed.named ? "" : via ? ` (${why(via.ago, via.via)})${note}` : " (the default)"}`);
    try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch { /* routed already: the copy is there, and is not written twice */ }
    res.routed++;
  }
  return res;
}

/** The courier's receipts for answers (v12.44): each read into the audit log of the hall's default Prop, then deleted. */
export function hallReceipts(courierDir: string): number {
  let n = 0;
  const H = halls();
  for (const folder of ["sent", "failed"] as const) {
    const dir = joinPath(joinPath(courierDir, HALL_OUT), folder);
    let names: string[] = [];
    // A reminder's receipt (rem-...) is the reminder's, read into its own Prop's audit (prompit_reminders.ts reminderReceipts).
    try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && /\.json$/.test(e.name) && !e.name.startsWith("rem-")).map((e) => e.name); } catch { continue; }
    for (const name of names) {
      let o: Record<string, unknown> = {};
      try { o = JSON.parse(Deno.readTextFileSync(joinPath(dir, name))); } catch { /* recorded as unreadable */ }
      const read = H.get(String(o?.to ?? ""));
      const where = (read && projectOfKey(read.project)) || "_install";
      const c = (o?.courier && typeof o.courier === "object" ? o.courier : {}) as Record<string, unknown>;
      loopAudit(where, "discord-command", `answer to ${redactSecrets(String(o?.reply_to ?? name)).slice(0, 25)} ${folder === "sent" ? "sent" : "NOT sent"}: ${redactSecrets(String(c.detail ?? c.outcome ?? "")).slice(0, 160)}`);
      try { Deno.removeSync(joinPath(dir, name)); n++; } catch { /* next time */ }
    }
  }
  return n;
}

/** The answers waiting for approval whose hall's default Prop is `project` (v12.44), for its OUTBOX. */
export function hallPendingRows(project: string, courierDir: string): { name: string; item: { kind: "message"; to: string; text: string }; bytes: number; at: number; hall: true }[] {
  const out: { name: string; item: { kind: "message"; to: string; text: string }; bytes: number; at: number; hall: true }[] = [];
  const key = chatKey(project);
  // Only the folder's reader lists them: a paired Prop's partner, on the same folder, does not.
  if (discordReaderOf(key) !== project) return out;
  const mine = new Set([...halls()].filter(([, r]) => r.project === key).map(([n]) => n));
  if (!mine.size) return out;
  const dir = joinPath(joinPath(courierDir, HALL_OUT), "pending");
  let names: string[] = [];
  try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && /^\d{17,20}\.json$/.test(e.name)).map((e) => e.name).sort(); } catch { return out; }
  for (const name of names) {
    try {
      const raw = Deno.readTextFileSync(joinPath(dir, name));
      const o = JSON.parse(raw);
      if (!o || o.kind !== "reply" || !mine.has(String(o.to))) continue;
      out.push({ name: `hall/${name}`, item: { kind: "message", to: String(o.to), text: String(o.text ?? "") }, bytes: raw.length, at: statSafe(joinPath(dir, name))?.mtime?.getTime() ?? 0, hall: true });
    } catch { /* not listed: unreadable */ }
  }
  return out;
}

/** The operator's decision on a waiting answer (v12.44): approved moves it to approved/ (decided by the operator, sent by the
 *  courier), rejected to rejected/. Only an answer of a hall whose default Prop is `project`. */
export function hallAnswerDecide(project: string, courierDir: string, key: string, decision: "approve" | "reject", now = Date.now()): { ok: boolean; error?: string; summary?: string } {
  const m = /^hall\/(\d{17,20}\.json)$/.exec(key);
  if (!m) return { ok: false, error: "not an answer to a command" };
  const base = joinPath(courierDir, HALL_OUT);
  const src = joinPath(joinPath(base, "pending"), m[1]);
  let o: Record<string, unknown>;
  try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { return { ok: false, error: "no such answer waiting" }; }
  const read = halls().get(String(o?.to ?? ""));
  if (!read || read.project !== chatKey(project) || discordReaderOf(read.project) !== project) return { ok: false, error: "that answer is not this project's to decide" };
  const folder = decision === "approve" ? "approved" : "rejected";
  const dir = joinPath(base, folder);
  try {
    Deno.mkdirSync(dir, { recursive: true });
    writeFileAtomic(joinPath(dir, m[1]), JSON.stringify({ ...o, decided: decision, decided_by: "operator", decided_at: new Date(now).toISOString() }, null, 2) + "\n");
    Deno.removeSync(src);
  } catch (e) { return { ok: false, error: `could not file the decision: ${(e as Error).message}` }; }
  return { ok: true, summary: `PROMPIT's answer in ${String(o.to)}` };
}
