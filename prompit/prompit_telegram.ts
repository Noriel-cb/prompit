// prompit_telegram.ts
// Telegram (v12.50): the operator's private channel to their Props, through a bot of their own (the operator, 9 October
// 2026: "only private channel for now", then "hall rules"). The courier writes each private message a person on the bot's
// list sends into its own telegram-in/; this module takes it by the hall's rules (prompit_hall.ts): an @address sends it to
// that Prop, a command (/props /status /profile /load /stop /help, or "!") is PROMPIT's own business, anything else goes
// to the Prop the person replied to, or last wrote to, or the default. A routed message lands in the Prop's inbox/telegram/,
// where everything is as for a Discord Prop channel (prompit_support.ts, TELEGRAM_CH): the batch, the retries, the hand-over
// to a running task, the held replies, the settling. Everyone on the list may command: it is the operator's own channel.
// A command is read by PROMPIT's code here and never reaches a model, and no model can write telegram-in/ (outside every
// project) nor any inbox/telegram/. Answers are PROMPIT's fixed words, filed in the courier's telegram-out/: under approved/
// when the operator's rule for Telegram lets them go without approval, else under pending/, listed in the default Prop's
// OUTBOX. Nothing here may import from prompit_server.ts or the run core: the scheduler hands in what a command needs.
//
// Slack shares this path (the operator, 6 November 2026: "share", "text only first"). A private chat with the operator's
// own bot is one thing here, PrivateChat, and Telegram and Slack are its two entries: the same routing, commands, answers,
// receipts and OUTBOX rows, each in its own folders (slack-in/, slack-out/, inbox/slack/), its own keys ("tg:", "sl:") and
// its own words. What only Telegram has stays Telegram's: /start, replies that aim a message, pictures. Telegram's names
// below are what they always were.

import { state, chatKey, appendAlert, TELEGRAM_ID_RE, SLACK_ID_RE, CONNECTOR_READ_LIMITS, type ConnectorRead, type HallMember, type TelegramState, type SlackState } from "./prompit_state.ts";
import { loopAudit } from "./prompit_record.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { TELEGRAM_CH, SLACK_CH, courierEpochOf, takeCourierEpoch, inboxPlace, type ReadChannel } from "./prompit_support.ts";
import { joinPath, writeFileAtomic, statSafe } from "./prompit_core.ts";
import { safeTarget } from "./prompit_paths.ts";
import { messageAttachments, carryImages, routedImageFields, dropImagesOf, sweepOrphanImages } from "./prompit_images.ts";
import { discordReaderOf } from "./prompit_propstate.ts";
import { parseHallMessage, runHallCommand, hallUnknownAnswer, hallAffinityNote, hallCmdMark, hallLastProp, rememberAffinity, commandAllowed, commandRan, recordCommandRan, HALL_ANSWER_HEAD, HALL_COMMANDS_PER_HOUR, HALL_MAKE_VERBS, type HallDeps } from "./prompit_hall.ts";

/** The courier's folders for Telegram, in its own folder (courier/telegram.ts TELEGRAM_IN_DIR, TELEGRAM_OUT_DIR; pinned by a test). */
export const TELEGRAM_IN = "telegram-in";
export const TELEGRAM_OUT = "telegram-out";
/** What an answer opens with in Telegram, which shows no formatting: the hall's head without its stars. */
export const TELEGRAM_ANSWER_HEAD = "PROMPIT: ";
/** Slack's folders in the courier's (courier/slack.ts SLACK_IN_DIR, SLACK_OUT_DIR; pinned by a test). */
export const SLACK_IN = "slack-in";
export const SLACK_OUT = "slack-out";

/** What a private chat with the operator's own bot differs by. Everything else below is one path for both. */
export interface PrivateChat {
  dest: "telegram" | "slack";
  label: "Telegram" | "Slack";
  inDir: string;
  outDir: string;
  /** The Props' folder the messages are routed into. */
  inbox: string;
  /** What the hourly counts and the record of commands run key a person's and a message's entries by. */
  key: "tg" | "sl";
  authorRe: RegExp;
  /** The list, in the words the record uses. */
  list: string;
  settings: () => TelegramState | SlackState | undefined;
  ch: ReadChannel;
  /** Telegram sends /start when a person first opens the bot. */
  start: boolean;
  /** The member a reply aims at, where the chat has replies that name a message (Telegram). */
  replyMember?: (members: HallMember[], ref: string, epoch: string | null) => HallMember | undefined;
  same: (a: Record<string, unknown>, b: Record<string, unknown>) => boolean;
}

/** Telegram's settings as a hall's read (v12.50), while it is on, or null. Everyone on the list may write; only those under
 *  may_command may give commands (v12.50 hardening, B3: nobody until the operator ticks them, as in a Discord hall). */
export function telegramRead(): ConnectorRead | null { return chatRead(TELEGRAM); }
function chatRead(c: PrivateChat): ConnectorRead | null {
  const tg = c.settings();
  if (!tg || !tg.enabled || !tg.members.length || !tg.allow_ids.length) return null;
  const L = CONNECTOR_READ_LIMITS;
  return {
    mode: "hall", project: tg.project, allow_from: tg.allow_ids, may_command: tg.may_command.filter((x) => tg.allow_ids.includes(x)), members: tg.members,
    per_author_hour: L.hall.per_author_hour, daily_files: L.hall.daily_files, reply_daily_cap: tg.daily_cap,
    queue_max: L.queue_max, answer_max: L.answer_max, batch: L.batch,
    ...(tg.auto_send ? { answers_auto: true as const } : {}),
  };
}

/** The answer's words for Telegram: the hall's, with Telegram's plain head. */
export function telegramAnswerText(hallText: string): string {
  return hallText.startsWith(HALL_ANSWER_HEAD) ? TELEGRAM_ANSWER_HEAD + hallText.slice(HALL_ANSWER_HEAD.length) : hallText;
}

/** File one answer for the courier (approved/ under the operator's rule, else pending/ for OUTBOX), through a temp file and
 *  a rename, named by the message it answers. */
function fileChatAnswer(c: PrivateChat, courierDir: string, replyTo: string, text: string, auto: boolean, now: number): void {
  const dir = joinPath(joinPath(courierDir, c.outDir), auto ? "approved" : "pending");
  Deno.mkdirSync(dir, { recursive: true });
  const body = auto
    ? { kind: "reply", to: c.dest, reply_to: replyTo, text, decided: "approve", decided_by: `${c.dest}-auto`, decided_at: new Date(now).toISOString() }
    : { kind: "reply", to: c.dest, reply_to: replyTo, text, at: new Date(now).toISOString() };
  writeFileAtomic(joinPath(dir, `${replyTo}.json`), JSON.stringify(body, null, 2) + "\n");
}

/** The member whose folder holds the Telegram message `ref` ("<chat>:<message>", as the courier names one), routed to it
 *  (waiting or settled), or whose courier receipt in outbox/sent/ names it as the Telegram message it posted. Read through
 *  safeTarget; nothing is written. The same lookup as a Discord hall's (hallReplyMember), for Telegram's IDs.
 *  v12.76: `epoch` is the courier's numbering the reply came in (courierEpochOf). With one, only a message file or a receipt
 *  of that same numbering counts: after a reset or another bot the chat's message numbers start again, and an old message
 *  or an old post in one Prop's folder took a reply meant for another. A receipt from a courier before v12.76 says no
 *  numbering and no longer counts then (the reply goes to the Prop last written to, or the default). With none (a courier
 *  before v12.75), as before. */
export function telegramReplyMember(members: HallMember[], ref: string, epoch: string | null = null): HallMember | undefined {
  if (!/^\d{1,20}:\d{1,12}$/.test(ref)) return undefined;
  const said = `Telegram message ${ref}`;
  const ours = (x: unknown) => !epoch || (!!x && typeof x === "object" && !Array.isArray(x) && courierEpochOf(x as Record<string, unknown>) === epoch);
  for (const m of members) {
    const pname = discordReaderOf(m.project);
    const root = pname ? state().projects[pname] : null;
    if (!root) continue;
    for (const folder of ["inbox/telegram", "inbox/telegram/settled"]) {
      const dir = safeTarget(root, folder);
      if (!dir) continue;
      let names: string[] = [];
      try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && /^\d{1,20}\.json$/.test(e.name)).map((e) => e.name); } catch { continue; }
      for (const n of names) {
        try { const x = JSON.parse(Deno.readTextFileSync(joinPath(dir, n))); if (x?.tg_ref === ref && ours(x)) return m; } catch { /* not a message */ }
      }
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
      try { const c = JSON.parse(text)?.courier; if ((c?.detail ?? "") === said && ours(c)) return m; } catch { /* not a receipt */ }
    }
  }
  return undefined;
}

/** v12.76: whether a message file in a Prop's inbox/telegram/ (or its settled/) is the message the courier hands over now: the
 *  same chat and message number, the same sender and the same time Telegram gives the message, as Email's check is
 *  (prompit_email.ts). The chat and number alone repeat: another bot numbers a private chat's messages from the start, and an
 *  old settled file holding that number took the new message for itself, which was then deleted unfiled and unanswered (the
 *  Linux VM, 28 October 2026, after a reset: every other message). The same message handed over twice, by a courier pass that
 *  died or by Telegram again after a reset, carries the same send time, so it is still filed once. The courier's own check of
 *  telegram-in/ is the same rule (courier/telegram.ts sameTelegramMessage; a test holds the two equal). */
export function sameTelegramMessage(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return ["tg_ref", "author_id", "at"].every((k) => a[k] !== undefined && a[k] === b[k]);
}

/** Slack's rule, the same: the DM and the message's ts, the sender, and the time (courier/slack.ts sameSlackMessage; a test
 *  holds the two equal). */
export function sameSlackMessage(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return ["sl_ref", "author_id", "at"].every((k) => a[k] !== undefined && a[k] === b[k]);
}

const TELEGRAM: PrivateChat = {
  dest: "telegram", label: "Telegram", inDir: TELEGRAM_IN, outDir: TELEGRAM_OUT, inbox: "inbox/telegram", key: "tg",
  authorRe: TELEGRAM_ID_RE, list: "the bot's list", settings: () => state().connectors?.telegram, ch: TELEGRAM_CH, start: true,
  replyMember: telegramReplyMember, same: sameTelegramMessage,
};
const SLACK: PrivateChat = {
  dest: "slack", label: "Slack", inDir: SLACK_IN, outDir: SLACK_OUT, inbox: "inbox/slack", key: "sl",
  authorRe: SLACK_ID_RE, list: "the app's list", settings: () => state().connectors?.slack, ch: SLACK_CH, start: false,
  same: sameSlackMessage,
};

const keptSaid = new Set<string>();
/** The hourly counts, kept apart from a Discord hall's (and keyed apart: "tg:" and the Telegram user ID, "sl:" and the Slack
 *  member ID). */
const commandTimes = new Map<string, number[]>();
const askBackTimes = new Map<string, number[]>();

/** Take what the courier wrote in telegram-in/ (v12.50): route each message to its Prop's inbox/telegram/, or run its
 *  command, by the hall's rules. A file is deleted once it is routed or answered; one that cannot be placed now stays, said
 *  once a launch. Never throws for one bad file. */
export function telegramIntake(courierDir: string, deps: HallDeps, now = Date.now()): { routed: number; commands: number; dropped: number } {
  return chatIntake(TELEGRAM, courierDir, deps, now);
}
/** Slack's slack-in/, by the same rules, into each Prop's inbox/slack/. */
export function slackIntake(courierDir: string, deps: HallDeps, now = Date.now()): { routed: number; commands: number; dropped: number } {
  return chatIntake(SLACK, courierDir, deps, now);
}
function chatIntake(c: PrivateChat, courierDir: string, deps: HallDeps, now: number): { routed: number; commands: number; dropped: number } {
  const res = { routed: 0, commands: 0, dropped: 0 };
  const dir = joinPath(courierDir, c.inDir);
  let names: string[] = [];
  try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && /^\d{1,20}\.json$/.test(e.name)).map((e) => e.name).sort((a, b) => Number(BigInt(a.slice(0, -5)) - BigInt(b.slice(0, -5)))); } catch { return res; }
  // v12.53: an image whose message was taken away (a command, an answered address) goes too, once it is old enough.
  sweepOrphanImages(dir, now);
  if (!names.length) return res;
  const read = chatRead(c);
  const gone = (name: string, why: string) => {
    try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, name.slice(0, -5)); } catch { /* next time */ }
    loopAudit("_install", `${c.dest}-intake`, `${name} dropped: ${why}`);
    res.dropped++;
  };
  const keep = (name: string, why: string) => {
    if (keptSaid.has(`${c.dest}/${name}`)) return;
    keptSaid.add(`${c.dest}/${name}`);
    loopAudit("_install", `${c.dest}-intake`, `${name} kept: ${why}`);
  };
  const tdeps: HallDeps = { ...deps, source: c.dest };
  for (const name of names) {
    if (!read) { keep(name, `${c.label} is off, or reaches no Prop`); continue; }
    let o: Record<string, unknown>;
    try {
      const p = joinPath(dir, name);
      if ((statSafe(p)?.size ?? 0) > 64_000) { gone(name, "larger than a message can be"); continue; }
      o = JSON.parse(Deno.readTextFileSync(p));
    } catch { gone(name, "not a readable message"); continue; }
    const id = String(o?.message_id ?? "");
    if (!o || typeof o !== "object" || o.from !== c.dest || `${id}.json` !== name) { gone(name, `not a ${c.label} message`); continue; }
    const author = String(o.author_id ?? "");
    // The courier keeps only the bot's list; checked again here, where it decides what a command may do.
    if (!c.authorRe.test(author) || !read.allow_from.includes(author)) { gone(name, `its author is not on ${c.list}`); continue; }
    const counted = `${c.key}:` + author;
    // v12.75 (review g5 K1b): a command is "run already" by its number AND the courier's epoch: when the courier's numbering
    // begins again, the next day's message 77 is not the message 77 that ran before, and was taken away unrun in silence. A file
    // with no epoch (an older courier) is keyed as before.
    const epoch = courierEpochOf(o);
    const ranKey = (epoch ? `${c.key}:${epoch}:` : `${c.key}:`) + id;
    const author_name = String(o.author_name ?? "?").slice(0, 64);
    // Telegram sends /start when a person first opens the bot: it is answered as /help, never queued as a task.
    const text = typeof o.text === "string" ? (c.start && /^\/start(@\w+)?\s*$/i.test(o.text.trim()) ? "/help" : o.text) : "";
    const parsed = parseHallMessage(text, read);
    if (!parsed) { keep(name, `${c.label} reaches no Prop`); continue; }
    // No address: the Prop replied to, or the one this person last wrote to, before the default (the hall's rule).
    let via: { via: "reply" | "last"; ago: number } | null = null;
    // v12.74: not for /image, which goes to the Prop here on Pictures (makeCommand), never to the last one written to.
    // v12.85: nor /video, to the Prop here on Videos.
    if ((parsed.kind === "route" || (parsed.kind === "command" && !HALL_MAKE_VERBS.includes(parsed.verb))) && !parsed.named) {
      const dflt = parsed.member;
      const ref = typeof o.reply_to === "string" ? o.reply_to : "";
      const byReply = ref && c.replyMember ? c.replyMember(read.members ?? [], ref, epoch) : undefined;
      const chosen = byReply ? { member: byReply, via: "reply" as const, ago: 0 } : (() => { const l = hallLastProp(c.dest, counted, read.members ?? [], now); return l ? { member: l.member, via: "last" as const, ago: l.ago } : null; })();
      if (chosen && !(chosen.member.address === dflt.address && chosen.member.project === dflt.project)) {
        parsed.member = chosen.member;
        via = { via: chosen.via, ago: chosen.ago };
      }
    }
    const why = (ago: number, v: "reply" | "last") => v === "reply" ? "the message replied to" : `the Prop this person last wrote to, ${Math.max(1, Math.round(ago / 60_000))} min ago`;
    const auto = !!read.answers_auto;
    if (parsed.kind === "unknown") {
      // v12.50 hardening (B10): answered already (in the last day, across restarts): taken away, never answered again.
      // v12.75 (review g5 K1): and the removal is in the record (a silent one is how a new message with an old number was lost).
      if (commandRan(ranKey, now)) { try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); loopAudit(discordReaderOf(read.project) ?? "_install", `${c.dest}-route`, `${id}: answered already in the last day (the same number and epoch); the courier's copy is taken away and it is not answered again`); } catch { /* next pass */ } continue; }
      const where = discordReaderOf(read.project) ?? "_install";
      const addr = parsed.address.slice(0, 32);
      if (!commandAllowed(counted, now, askBackTimes)) {
        loopAudit(where, `${c.dest}-route`, `${id} from ${author_name}: @${addr} names no Prop; nothing queued, and no answer (past ${HALL_COMMANDS_PER_HOUR} such answers in an hour)`);
        gone(name, "an address that names no Prop, past the hourly limit for answers");
        continue;
      }
      if (!recordCommandRan(ranKey, now)) { keep(name, "the record of commands run could not be written, so it is not answered yet (it would be answered again after a restart); tried again next pass"); continue; }
      // B3, as in a hall: only someone under May command is told the Props' names, and only their answer may go without
      // approval under the operator's rule.
      const commander = (read.may_command ?? []).includes(author);
      const autoU = commander && auto;
      let filed = "";
      try { fileChatAnswer(c, courierDir, id, telegramAnswerText(hallUnknownAnswer(parsed.address, read, commander, hallCmdMark({ via: c.dest }))), autoU, now); }
      catch (e) { filed = `could not be filed (${(e as Error).name})`; }
      loopAudit(where, `${c.dest}-route`, `${id} from ${author_name}: @${addr} names no Prop; nothing queued, asked back; answer ${filed || (autoU ? "sent without approval" : "waits in OUTBOX")}`);
      try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch (e) {
        keep(name, `it was answered but could not be taken out of ${c.inDir}/ (${(e as Error).name}); it is not answered again`);
      }
      res.dropped++;
      continue;
    }
    if (parsed.kind === "command") {
      // v12.50 hardening (B10): ran already (in the last day, across restarts): taken away, never run again.
      // v12.75 (review g5 K1): and the removal is in the record, as above.
      if (commandRan(ranKey, now)) { try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); loopAudit(discordReaderOf(read.project) ?? "_install", `${c.dest}-command`, `${id}: ran already in the last day (the same number and epoch); the courier's copy is taken away and it is not run again`); } catch { /* next pass */ } continue; }
      const where = discordReaderOf(read.project) ?? "_install";
      // B3: a command only from someone under May command, as in a Discord hall; anyone else on the list may still write.
      if (!(read.may_command ?? []).includes(author)) {
        loopAudit(where, `${c.dest}-command`, `${id} from ${author_name}: /${parsed.verb} refused, not under May command (no answer)`);
        gone(name, "a command from someone not under May command");
        continue;
      }
      if (!commandAllowed(counted, now, commandTimes)) {
        loopAudit(where, `${c.dest}-command`, `${id} from ${author_name}: /${parsed.verb} ignored, more than ${HALL_COMMANDS_PER_HOUR} commands in an hour (no answer)`);
        gone(name, "past the hourly limit for commands");
        continue;
      }
      if (!recordCommandRan(ranKey, now)) { keep(name, "the record of commands run could not be written, so it does not run yet (it would run again after a restart); tried again next pass"); continue; }
      const r = runHallCommand(parsed, read, tdeps, { via: c.dest, to: c.dest, id });
      // The command has run, so its file goes whatever happens to the answer: kept, a /stop would stop the NEXT task too.
      let filed = "";
      try { fileChatAnswer(c, courierDir, id, telegramAnswerText(r.answer), auto, now); }
      catch (e) { filed = `could not be filed (${(e as Error).name})`; }
      const target = discordReaderOf((r.to ?? parsed.member).project) ?? where;
      // v12.74: never /image: the Prop on Pictures cannot answer the plain messages that would follow it. v12.85: nor /video.
      if ((parsed.named || via) && !HALL_MAKE_VERBS.includes(parsed.verb)) rememberAffinity(c.dest, counted, parsed.member, now);
      loopAudit(target, `${c.dest}-command`, `${id} from ${author_name}: /${parsed.verb}${parsed.arg ? " " + redactSecrets(parsed.arg).slice(0, 200) : ""}${via ? ` (no address: @${parsed.member.address}, ${why(via.ago, via.via)})` : ""}${r.changed ? ` -> ${r.changed}` : ""}; answer ${filed || (auto ? "sent without approval" : "waits in OUTBOX")}`);
      if (r.changed) appendAlert(`${c.dest}-command`, target, `${author_name} in ${c.label}: ${r.changed}`, "info");
      if (r.later) {
        r.later.then(
          (done) => { loopAudit(target, `${c.dest}-command`, `${id}: ${done}`); appendAlert(`${c.dest}-command`, target, `${done} (asked in ${c.label})`, "info"); },
          (e) => { loopAudit(target, `${c.dest}-command`, `${id}: the load did not happen: ${(e as Error).message ?? e}`); appendAlert(`${c.dest}-command`, target, `the profile asked for in ${c.label} did not load: ${redactSecrets(String((e as Error).message ?? e)).slice(0, 200)}`, "warn"); },
        );
      }
      try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch (e) {
        keep(name, `it ran but could not be taken out of ${c.inDir}/ (${(e as Error).name}); it is not run again`);
      }
      res.commands++;
      continue;
    }
    // A message for a Prop: into its folder's inbox/telegram/, the address taken off, said where it came from.
    const pname = discordReaderOf(parsed.member.project);
    const root = pname ? state().projects[pname] : null;
    if (!pname || !root || !safeTarget(root, `${c.inbox}/${id}.json`)) { keep(name, `@${parsed.member.address}'s folder is not registered or cannot take it`); continue; }
    // v12.75 (review g5 K1): which run of the courier's numbering this number is in, against the place this Prop's folder
    // reads from (takeCourierEpoch); a batch of the old numbering still being worked holds it back.
    const took = takeCourierEpoch(c.ch, pname, epoch, now);
    if (!took.ok) { keep(name, took.why); continue; }
    // v12.75 (review g5 K1a): and its name in the inbox. A name taken in the inbox or its settled/ by ANOTHER message (the old
    // numbering's, or another bot's) was read as "routed already": the new message was audited as routed and deleted unfiled.
    // It is filed under a free name now, said in the audit; the same message handed over again is still taken once. With an epoch
    // the names also rise in arrival order (a number in a gap of the old numbering, or below a batch in flight, is filed above
    // them): the place kept is the highest settled, and a lower name arriving later would be skipped for good.
    const place = inboxPlace(c.ch, root, pname, id, (ex) => c.same(ex, o), !!epoch, now);
    const target = place ? safeTarget(root, `${c.inbox}/${place.name}.json`) : null;
    if (!place || !target) { keep(name, `its number is taken in @${parsed.member.address}'s ${c.inbox}/ by another message, and a free one cannot be settled now (the record of where it reads from cannot be read)`); continue; }
    let note = "";
    if (!place.again) {
      try {
        Deno.mkdirSync(joinPath(root, c.inbox), { recursive: true });
        // v12.53: its image first (checked again: the name, a plain file, the size, its own bytes), then the message's
        // own file, which is what a task is made from. The courier's own list is never copied.
        const inboxDir = safeTarget(root, c.inbox);
        const carried = inboxDir ? carryImages(dir, id, inboxDir, place.name, messageAttachments(dir, id, o)) : [];
        const { images: _i, image_notes: _n, files: _f, file_notes: _fn, ...rest } = o;   // Files in: nor its list of text files
        writeFileAtomic(target, JSON.stringify({ ...rest, text: parsed.text, routed_to: parsed.member.address, ...(via ? { routed_by: via.via } : {}), ...routedImageFields(carried, o) }, null, 2) + "\n");
      } catch (e) { keep(name, `it could not be written into @${parsed.member.address}'s ${c.inbox}/ (${(e as Error).name})`); continue; }
      // Where it went, said once (only when this pass wrote the copy), within the hourly count for answers, under the rule.
      if (via) {
        if (!commandAllowed(counted, now, askBackTimes)) note = "; no note (past the hourly limit for answers)";
        else {
          // v12.75 (review g5 K5): the note went without approval for ANYONE on the list when the operator's rule was on, where a
          // Discord hall's goes so only for someone under May command (prompit_hall.ts) and an ask-back above does the same.
          // Now Telegram's is the hall's: anyone else's waits in OUTBOX.
          const noteAuto = (read.may_command ?? []).includes(author) && auto;
          try { fileChatAnswer(c, courierDir, id, telegramAnswerText(hallAffinityNote(parsed.member, via.via, via.ago, hallCmdMark({ via: c.dest }))), noteAuto, now); note = noteAuto ? "; said so without approval" : "; the note waits in OUTBOX"; }
          catch (e) { note = `; the note could not be filed (${(e as Error).name})`; }
        }
      }
    }
    if (parsed.named || via) rememberAffinity(c.dest, counted, parsed.member, now);
    loopAudit(pname, `${c.dest}-route`, `${id} from ${author_name}: to @${parsed.member.address}${parsed.named ? "" : via ? ` (${why(via.ago, via.via)})${note}` : " (the default)"}${place.again ? `; filed already as ${c.inbox}/${place.name}.json, not written twice` : place.renamed ? `; its number was taken by another message, or is not above the place already read, so it is filed as ${c.inbox}/${place.name}.json` : ""}`);
    // v12.76: a message taken as one already filed is said, not only in the audit: it is not filed or answered again, and a
    // wrong match is how two messages were lost without a word.
    if (place.again) appendAlert(`${c.dest}-duplicate`, pname, `a ${c.label} message from ${author_name}${typeof o.at === "string" ? ` (sent ${o.at})` : ""} is the one already filed as ${c.inbox}/${place.name}.json (the same chat, number, sender and send time), so it was not filed or answered again; if it was a new message, send it again`, "info");
    try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch { /* routed already: the copy is there, and is not written twice */ }
    res.routed++;
  }
  return res;
}

/** The courier's receipts for answers (v12.50): each read into the audit log of Telegram's default Prop, then deleted. */
export function telegramReceipts(courierDir: string): number { return chatReceipts(TELEGRAM, courierDir); }
/** Slack's, the same way. */
export function slackReceipts(courierDir: string): number { return chatReceipts(SLACK, courierDir); }
function chatReceipts(c: PrivateChat, courierDir: string): number {
  let n = 0;
  const tg = c.settings();
  const where = (tg && discordReaderOf(tg.project)) || "_install";
  for (const folder of ["sent", "failed"] as const) {
    const dir = joinPath(joinPath(courierDir, c.outDir), folder);
    let names: string[] = [];
    // A reminder's receipt (rem-...) is the reminder's, read into its own Prop's audit (prompit_reminders.ts reminderReceipts).
    try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && /\.json$/.test(e.name) && !e.name.startsWith("rem-")).map((e) => e.name); } catch { continue; }
    for (const name of names) {
      let o: Record<string, unknown> = {};
      try { o = JSON.parse(Deno.readTextFileSync(joinPath(dir, name))); } catch { /* recorded as unreadable */ }
      const rc = (o?.courier && typeof o.courier === "object" ? o.courier : {}) as Record<string, unknown>;
      loopAudit(where, `${c.dest}-command`, `answer to ${redactSecrets(String(o?.reply_to ?? name)).slice(0, 25)} ${folder === "sent" ? "sent" : "NOT sent"}: ${redactSecrets(String(rc.detail ?? rc.outcome ?? "")).slice(0, 160)}`);
      try { Deno.removeSync(joinPath(dir, name)); n++; } catch { /* next time */ }
    }
  }
  return n;
}

/** The answers waiting for approval, for the OUTBOX of Telegram's default Prop (its folder's reader). */
export function telegramPendingRows(project: string, courierDir: string): ChatPendingRow<"telegram">[] {
  return chatPendingRows(TELEGRAM, project, courierDir) as ChatPendingRow<"telegram">[];
}
/** Slack's, for the OUTBOX of Slack's default Prop. */
export function slackPendingRows(project: string, courierDir: string): ChatPendingRow<"slack">[] {
  return chatPendingRows(SLACK, project, courierDir) as ChatPendingRow<"slack">[];
}
export interface ChatPendingRow<K extends "telegram" | "slack"> { name: string; item: { kind: K; text: string }; bytes: number; at: number; hall: true }
function chatPendingRows(c: PrivateChat, project: string, courierDir: string): ChatPendingRow<"telegram" | "slack">[] {
  const out: ChatPendingRow<"telegram" | "slack">[] = [];
  const tg = c.settings();
  if (!tg || !tg.enabled || tg.project !== chatKey(project) || discordReaderOf(tg.project) !== project) return out;
  const dir = joinPath(joinPath(courierDir, c.outDir), "pending");
  let names: string[] = [];
  try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && /^\d{1,20}\.json$/.test(e.name)).map((e) => e.name).sort(); } catch { return out; }
  for (const name of names) {
    try {
      const raw = Deno.readTextFileSync(joinPath(dir, name));
      const o = JSON.parse(raw);
      if (!o || o.kind !== "reply" || o.to !== c.dest) continue;
      out.push({ name: `${c.dest}/${name}`, item: { kind: c.dest, text: String(o.text ?? "") }, bytes: raw.length, at: statSafe(joinPath(dir, name))?.mtime?.getTime() ?? 0, hall: true });
    } catch { /* not listed: unreadable */ }
  }
  return out;
}

/** The operator's decision on a waiting answer: approved moves it to approved/ (decided by the operator, sent by the
 *  courier), rejected to rejected/. Only Telegram's default Prop decides. */
export function telegramAnswerDecide(project: string, courierDir: string, key: string, decision: "approve" | "reject", now = Date.now()): { ok: boolean; error?: string; summary?: string } {
  return chatAnswerDecide(TELEGRAM, project, courierDir, key, decision, now);
}
/** Slack's, the same way: only Slack's default Prop decides. */
export function slackAnswerDecide(project: string, courierDir: string, key: string, decision: "approve" | "reject", now = Date.now()): { ok: boolean; error?: string; summary?: string } {
  return chatAnswerDecide(SLACK, project, courierDir, key, decision, now);
}
function chatAnswerDecide(c: PrivateChat, project: string, courierDir: string, key: string, decision: "approve" | "reject", now: number): { ok: boolean; error?: string; summary?: string } {
  const m = new RegExp(`^${c.dest}/(\\d{1,20}\\.json)$`).exec(key);
  if (!m) return { ok: false, error: `not an answer in ${c.label}` };
  const tg = c.settings();
  if (!tg || tg.project !== chatKey(project) || discordReaderOf(tg.project) !== project) return { ok: false, error: "that answer is not this project's to decide" };
  const base = joinPath(courierDir, c.outDir);
  const src = joinPath(joinPath(base, "pending"), m[1]);
  let o: Record<string, unknown>;
  try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { return { ok: false, error: "no such answer waiting" }; }
  const folder = decision === "approve" ? "approved" : "rejected";
  const dir = joinPath(base, folder);
  try {
    Deno.mkdirSync(dir, { recursive: true });
    writeFileAtomic(joinPath(dir, m[1]), JSON.stringify({ ...o, decided: decision, decided_by: "operator", decided_at: new Date(now).toISOString() }, null, 2) + "\n");
    Deno.removeSync(src);
  } catch (e) { return { ok: false, error: `could not file the decision: ${(e as Error).message}` }; }
  return { ok: true, summary: `PROMPIT's answer in ${c.label}` };
}
