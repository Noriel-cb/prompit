/* PROMPIT courier — carries alerts off the machine. Dependency-free Deno.
 *
 * WHAT IT IS. PROMPIT itself talks to nothing: it appends one JSON line per
 * event to `.prompit_loop/alerts.jsonl` beside its server, hash-chained so a
 * line altered, removed or inserted after the fact breaks the chain at a
 * point this script can name. This courier tails that file and POSTs to a
 * self-hosted Gotify. It is the ONLY network hop in the whole design, it is
 * yours, and it is short enough to read end to end before trusting it.
 *
 * WHAT IT SENDS. By default, what happened in plain words (v11.71): a title
 * and sentence chosen from the alert's kind, and for a blocked action from the
 * guard's name; the project; the strike count; the time on this PC's clock;
 * the alert's number; and the first eight characters of the project's
 * audit-chain head. Never a file's content, never an audit line's body, never
 * a path, unless `include_detail` is switched on in courier.json, which you
 * would do only for a Gotify on your own LAN. A compromised channel then
 * leaks the EVENT and not the evidence.
 *
 * WHAT ELSE IT WATCHES.
 *   - SILENCE: PROMPIT writes a heartbeat line every 30 minutes while any
 *     butler exists. When none arrives for twice that, the courier sends
 *     "PROMPIT silent" — a killed alarm looks exactly like one with nothing
 *     to say, and the courier is the party that can tell the difference.
 *   - THE CHAIN: every new line's `prev` must equal the hash of the line
 *     before it. A break is delivered at top priority and named by sequence.
 *   - THE DIGEST: once a day at `digest_hour`, counts by kind since the last
 *     digest, plus the chain state. An absent digest on your phone is itself
 *     a signal — the dead-man's switch with no extra machinery.
 *
 * ANCHORING. Because every non-heartbeat message carries the audit head at
 * that moment, Gotify's own message history on another host holds anchors a
 * local rewrite of the audit log cannot reach. That is what makes the chain
 * worth more than a checksum.
 *
 * RUN IT (courier.bat does exactly this):
 *   deno run --allow-read=<PROMPIT>\.prompit_loop,<this folder>
 *            --allow-write=<this folder>
 *            --allow-net=<gotify host:port>
 *            courier.ts [courier.json]
 * Nothing wider. It cannot read a project, cannot write anywhere but its own
 * folder, and cannot reach any host but Gotify.
 */

import { deliverOutbox, LEGACY_AUTO_DAILY_MAX } from "./outbox.ts";
import { DISCORD_IMAGE_HOST, type ImageFetch } from "./images.ts";
import { telegramPass, telegramSettingsFrom, telegramTokenFromText, withTelegramTokenPlaceholder, telegramWait, telegramTokenProblem, forgetTelegramBot, forgetTelegramAudit, TELEGRAM_TOKEN_PLACEHOLDER, type TelegramState } from "./telegram.ts";
import { slackPass, slackSettingsFrom, slackTokenFromText, withSlackTokenPlaceholder, forgetSlackWorkspace, SLACK_TOKEN_PLACEHOLDER, type SlackState } from "./slack.ts";
import { emailPass, emailSettingsRead, emailPasswordFromText, withEmailPasswordPlaceholder, realEmailIO, forgetEmailAccount, EMAIL_PASSWORD_PLACEHOLDER, type EmailMemo, type EmailState } from "./email.ts";
import { withSecret } from "./setup.ts";
import { deliverDiscord, discordDelta, discordStatus, discordTestPass, freshDiscordDay, parseConnectorsFile, scrubAddresses, DISCORD_NAME_RE, DISCORD_TEST_FILE, type ConnectorsFile, type DiscordDay, type DiscordPost, type DiscordTest, discordPost,
  BOT_TOKEN_PLACEHOLDER, botTokenFrom, discordBotCall, deliverSupportReplies, freshReadState, readChannel, SUPPORT_IN_DIR, SUPPORT_OUT_DIR, type DiscordBotCall, type DiscordReadState, type DiscordUpload,
  deliverHallAnswers, deliverDiscordReminders, HALL_IN_DIR, HALL_OUT_DIR, deliverDiscordStatus, botReady, rateLimitHolds, type StatusBook,
  deliverIssueReceipts, ISSUES_IN_DIR, ISSUES_OUT_DIR, auditDiscordBot, forgetDiscordAudit, type DiscordBotAudit } from "./discord.ts";

export interface CourierConfig {
  /** Absolute path of PROMPIT's alerts.jsonl. */
  alerts: string;
  /** e.g. http://192.168.1.20:8090 — your Gotify, on your LAN. */
  gotify_url: string;
  /** A Gotify APPLICATION token (Apps → Create application). */
  gotify_token: string;
  poll_seconds: number;
  /** Must match PROMPIT's heartbeat (30). Silence = twice this. */
  heartbeat_minutes: number;
  /** Local hour (0-23) for the daily digest, or null for none. */
  digest_hour: number | null;
  /** Forward the alert's detail text. Off by default: metadata only. */
  include_detail: boolean;
  /** Mail out: implicit-TLS SMTP (465). Absent = the outbox is never delivered. */
  smtp?: { host: string; port: number; user: string; pass: string; from: string };
  /** Mail in: implicit-TLS IMAP (993). v12.69 (S11): no longer read. The route that used it trusted the From line alone;
   *  mail in comes through Email (email.ts). Still parsed, so a courier.json that has it keeps starting. */
  imap?: { host: string; port: number; user: string; pass: string };
  /** One entry per project the courier serves. Paths are absolute. */
  routes?: { project: string; outbox?: string; inbox?: string; allow_to?: string[]; auto_approve_to?: string[]; allow_from?: string[] }[];
  /** v12.6: each Discord destination's webhook address, by nickname. These are
   *  secrets (whoever holds one can post): they live only here, and nothing
   *  this courier writes ever repeats one. */
  discord_webhooks?: Record<string, string>;
  /** v12.30: the operator's Discord bot token, for bot channels. A secret: it lives only here, and
   *  nothing this courier writes ever repeats it. "" when absent or still the placeholder. */
  discord_bot_token?: string;
}

export interface CourierState {
  /** v12.50: Telegram's offset, references, pairing list and day (telegram.ts). */
  telegram?: TelegramState;
  /** Slack's DMs, places read, references and day (slack.ts). */
  slack?: SlackState;
  /** v12.50: Email's place in the mailbox, references and day (email.ts). */
  email?: EmailState;
  last_seq: number;
  /** SHA-256 of the last raw line processed; the next line's `prev`. */
  last_hash: string | null;
  last_heartbeat: string | null;
  silent_since: string | null;
  last_digest_day: string | null;
  /** v12.64: when PROMPIT's morning report last came. While they keep coming the summary rides in them and is not
   *  sent on its own (scheduledMessages); a day without one brings the summary back. */
  last_report_at?: string | null;
  counts: Record<string, number>;
  /** Messages Gotify would not take, kept for the next poll (v11.33). Absent
   *  on a state file written before this, which reads as an empty queue. */
  pending?: Message[];
  /** The restart warning is sent once per restart, not once per poll. */
  reset_seen?: boolean;
  /** v12.69 (S20): the hand-written routes' mail sent without approval today, by outbox folder, and the routes whose
   *  cap was said today. */
  legacy_auto?: { day: string; counts: Record<string, number>; said: string[] };
  /** Hash of the last unparseable raw line already reported (v11.34,
   *  finding #3). Without this, processLines re-scans the whole file
   *  every poll and pushes a fresh priority-8 UNREADABLE message for a
   *  line that has not changed since the last poll - forever, once one
   *  bad line lands, drowning whatever real alert arrives after it. */
  last_unreadable?: string;
  /** Audit wave B (M4): the hashes of the damaged lines already reported, the newest 64. One remembered line let two
   *  damaged lines take turns and page on every poll. A state file from before this carries `last_unreadable` only:
   *  it is read into this list once and then dropped. */
  unreadable_seen?: string[];
  /** Audit wave B (M6.5): passes in a row on which alerts.jsonl was missing or empty after alerts had been delivered,
   *  and whether that was paged (once, until the log has lines again). */
  log_missing_count?: number;
  log_missing_said?: boolean;
  /** #13: latches an alerts.jsonl read failure that is NOT "not written
   *  yet" (a missing --allow-read flag, a locked file), so it pages once
   *  rather than every poll, and clears -- with a "readable again" note --
   *  once it recovers. */
  alerts_blocked?: boolean;
  /** Consecutive polls on which alerts.jsonl could not be read (v11.35
   *  review): one is a moment - a writer mid-rename, a scanner holding the
   *  file - and pages nobody; the second latches alerts_blocked. The same
   *  threshold touchLiveness uses on the other side. */
  alerts_fail_count?: number;
  /** v12.6: Discord's counters for today and its last outcome. */
  discord?: DiscordDay;
  /** v12.8: what the last test post did, reported until the next one. */
  discord_test?: DiscordTest | null;
  /** v12.6: the last connectors.json problem already reported, so a broken
   *  file pages once, not every poll. */
  connectors_error?: string | null;
  /** v12.29: Discord is on but this courier may not reach discord.com, and the operator has been
   *  paged once about it; cleared when the grant is there. */
  discord_net_wait?: boolean;
  /** v12.30: each read channel's cursor and counts, by channel ID. A channel no longer read is
   *  dropped, so reading it again starts from that moment, never from older history. */
  discord_read?: Record<string, DiscordReadState>;
  /** v12.70: the status lines this courier posted in Discord, and today's counts (discord.ts, statusPass). */
  discord_status?: StatusBook;
  /** Latched once when the Discord bot self-audit finds the bot in an unexpected server; cleared when gone or on reset. */
  discord_guild_alert?: boolean;
}
/** Consecutive read failures before alerts_blocked latches and pages. */
export const ALERTS_BLOCKED_AFTER = 2;

/** How many undelivered messages the retry queue holds before it starts
 *  discarding the oldest — and saying so. The marker that says so is itself
 *  one of them, so the queue never exceeds this many entries. */
export const PENDING_MAX = 200;

/**
 * Send what is queued and hand back what did NOT go (v11.33).
 *
 * Exported and taking its sender as an argument so the retention itself can
 * be measured: main() used to discard `deliver`'s boolean and persist the
 * advanced last_seq anyway, and processLines skips anything at or below it,
 * so an alert raised during a Gotify outage was dropped PERMANENTLY —
 * containment trips included. The one alarm that leaves this machine was
 * at-most-once.
 *
 * Order is kept: once one send fails, the rest are queued behind it rather
 * than delivered out of order. The queue is bounded and the discard is
 * itself an alert, so an outage that outlives the cap cannot grow the state
 * file without limit NOR go unmentioned.
 */
export async function drainQueue(
  queue: Message[],
  send: (m: Message) => Promise<boolean>,
  max: number = PENDING_MAX,
): Promise<Message[]> {
  const stillPending: Message[] = [];
  for (const m of queue) {
    if (stillPending.length) { stillPending.push(m); continue; }   // keep order once one fails
    if (!await send(m)) stillPending.push(m);
  }
  if (stillPending.length > max) {
    const lost = stillPending.length - max + 1;   // the LOST marker itself takes a slot
    stillPending.splice(0, lost);
    stillPending.unshift({
      title: "Alerts LOST while Gotify was unreachable",
      message: lost + " message(s) could not be delivered and were dropped once " + max +
        " were waiting. Gotify has been unreachable for a long time. The alerts themselves are still in alerts.jsonl on the PC.",
      priority: 8,
    });
  }
  return stillPending;
}

/** One pass's order (v12.50, scope-1250-hardening A3 and B10). The alerts, behind what did not go last time, go to the
 *  phone FIRST and the state is saved at once; then each connector runs, and the state is saved after each one; then the
 *  connectors' own messages go, unless the phone could not be reached this pass, when they wait behind what is pending
 *  (in order, under the cap). A connector that throws is passed over: each says its own failure. Returns what is still
 *  pending. Before v12.50 every connector ran first, so a slow or stuck one held the alerts with it. */
/** Maximum time any single connector pass may hold the courier loop before being skipped (audit M6.1). */
export const CONNECTOR_PASS_TIMEOUT_MS = 60_000;

export async function passInOrder(o: {
  pending: Message[]; alerts: Message[]; deliver: (m: Message) => Promise<boolean>;
  connectors: (() => Promise<Message[]>)[]; save: (pending: Message[]) => void;
  connectorTimeoutMs?: number;
}): Promise<Message[]> {
  let pending = await drainQueue([...o.pending, ...o.alerts], o.deliver);
  o.save(pending);
  const theirs: Message[] = [];
  const capMs = o.connectorTimeoutMs ?? CONNECTOR_PASS_TIMEOUT_MS;
  for (const run of o.connectors) {
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        run(),
        new Promise<Message[]>((_, reject) => { t = setTimeout(() => reject(new Error("connector pass timed out")), capMs); }),
      ]);
      theirs.push(...res);
    } catch { /* each connector says its own failure */ }
    finally { if (t !== undefined) clearTimeout(t); }
    o.save(pending);
  }
  pending = await drainQueue([...pending, ...theirs], pending.length ? () => Promise.resolve(false) : o.deliver);
  o.save(pending);
  return pending;
}

export interface Alert {
  seq: number; ts: string; project: string; kind: string;
  severity: "info" | "warn" | "trip"; detail: string; audit_head: string; prev: string;
  /** Alerts PROMPIT could not write before this one (v11.32). */
  dropped?: number;
  /** A boundary reach's place in its run's count: strike N of `of` (v11.71). */
  strike?: number;
  of?: number;
  /** The morning report's figures (v12.64), whole numbers only: reportFigures reads them. */
  report?: unknown;
}

/** `seq` (v12.64): the alert a message was made from, so the courier's report can say which alert Gotify last took. */
export interface Message { title: string; message: string; priority: number; seq?: number }

export const GENESIS = "0".repeat(64);

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function freshState(): CourierState {
  return { last_seq: 0, last_hash: null, last_heartbeat: null, silent_since: null, last_digest_day: null, counts: {}, pending: [] };
}

/** #13: an alerts.jsonl read failure that is NOT "the file has not been
 *  written yet" (a missing --allow-read flag, a locked file) must not
 *  present as ordinary silence -- but it must page ONCE while it persists,
 *  not every poll, or the channel that has to stay worth reading floods.
 *  Pure: the caller decides what "not written yet" means (NotFound) and
 *  passes null for that case. */
export function alertsBlockedMessage(state: CourierState, errorText: string | null): { message: Message | null; state: CourierState } {
  const st: CourierState = { ...state };
  if (errorText) {
    st.alerts_fail_count = (st.alerts_fail_count ?? 0) + 1;
    if (st.alerts_blocked) return { message: null, state: st };
    if (st.alerts_fail_count < ALERTS_BLOCKED_AFTER) return { message: null, state: st };
    st.alerts_blocked = true;
    return { message: { title: "Courier cannot read the alert log",
      message: `Reading alerts.jsonl failed twice in a row: ${errorText}\nUntil this clears, no alert reaches your phone. Check that the courier's --allow-read (set in courier.bat) covers this file.`,
      priority: 8 }, state: st };
  }
  st.alerts_fail_count = 0;
  if (st.alerts_blocked) {
    st.alerts_blocked = false;
    return { message: { title: "Courier can read the alert log again", message: "The earlier read failure has cleared. Alerts raised meanwhile follow.", priority: 3 }, state: st };
  }
  return { message: null, state: st };
}

/** Audit wave B (M6.5): how many passes in a row the log must be missing or empty before it is paged. Two, because a
 *  rotation renames the file and only then writes the next one, and a pass can fall between. */
export const LOG_MISSING_AFTER = 2;
export const UNREADABLE_SEEN_MAX = 64;

/** Audit wave B (M6.5): alerts.jsonl gone or emptied once alerts have been delivered is someone removing the record, or
 *  PROMPIT's folder moved; either way nothing more reaches the phone, and until now that read as silence. Pages once,
 *  at priority 8, until the log has lines again. `seen` is what this pass found: "unknown" for a read failure other
 *  than a missing file, which alertsBlockedMessage already says. Pure. */
export function alertsMissingMessage(state: CourierState, seen: "present" | "missing" | "unknown"): { message: Message | null; state: CourierState } {
  const st: CourierState = { ...state };
  if (seen === "unknown") return { message: null, state: st };
  if (seen === "present" || st.last_seq <= 0) {
    delete st.log_missing_count;
    delete st.log_missing_said;
    return { message: null, state: st };
  }
  st.log_missing_count = (st.log_missing_count ?? 0) + 1;
  if (st.log_missing_said || st.log_missing_count < LOG_MISSING_AFTER) return { message: null, state: st };
  st.log_missing_said = true;
  return { message: { title: "Alert log missing or emptied",
    message: `PROMPIT's alert log (alerts.jsonl) is gone or empty, on two checks in a row, after this courier had delivered up to alert #${st.last_seq}. ` +
      "Someone may have deleted or emptied it, or PROMPIT's folder moved. Until it is back, no alert reaches your phone. Check the PC.",
    priority: 8 }, state: st };
}

/** Audit wave B (M2): whether the live file starts past what this courier has delivered, so the alerts between were
 *  rotated into alerts.jsonl.1 before they were read and must be read from there first. Only a gap counts: when the
 *  live file starts at or below the next alert, the live file holds the chain itself, and reading the rotated file then
 *  would put the disk's copy of the last delivered line in place of the courier's own memory of it. Pure. */
export function needsRotatedCatchUp(live: string[], state: CourierState): boolean {
  if (state.last_seq <= 0) return false;
  for (const line of live) {
    if (!line.trim()) continue;
    let seq: unknown = null;
    try { const p = JSON.parse(line); seq = p && typeof p === "object" && !Array.isArray(p) ? (p as { seq?: unknown }).seq : null; } catch { continue; }
    if (typeof seq !== "number") continue;
    return seq > state.last_seq + 1;
  }
  return false;
}

const PRIORITY: Record<Alert["severity"], number> = { trip: 8, warn: 5, info: 2 };

/* ------------------------- the words on your phone ---------------------------
 *
 * v11.71. The operator's phone showed "PROMPIT · boundary / project test 1.4 ·
 * warn · seq 126 · 2026-09-21T06:48:02.1Z · audit cd864582" and a raw guard
 * string, and called it unreadable. It was. Every message now says, in this
 * order: what happened and where (the title), what it means, whether anything
 * changed, and what to do if anything. Then the record: the time on this PC's
 * clock, the alert's number, and the audit anchor that makes Gotify's history
 * worth keeping (v11.13; it stays on every message).
 *
 * WHAT STAYS OFF THE CHANNEL with include_detail off is unchanged: no path, no
 * file name, no guard text. The sentence is chosen from the alert's KIND and,
 * for a blocked action, from the guard's name (read, write, sandbox...), which
 * is a category, not content.
 */

/** A time on THIS PC's clock (the courier runs beside PROMPIT), with the date
 *  only when it is not today. The ISO string in UTC was half the noise. */
export function localWhen(ts: string, now: Date = new Date()): string {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return ts;
  const p = (n: number) => String(n).padStart(2, "0");
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${hm}, ${d.getDate()} ${MON[d.getMonth()]}`;
}

/** What each guard means, for a blocked action. Keyed on the guard name the
 *  server writes first in a boundary alert's detail ("read: …"). */
const GUARD_WORDS: Record<string, string> = {
  "read": "The model tried to read a file it is not allowed to read.",
  "write": "The model tried to write a file it is not allowed to write.",
  "copy": "The model tried to copy a file it is not allowed to copy.",
  "list": "The model tried to list a folder outside the project.",
  "view": "The model tried to open an image it is not allowed to see.",
  "sandbox": "The model asked to run a script, and PROMPIT refused the path it gave.",
  "sandbox-escape": "A script the model wrote tried something scripts may not do: reach a file outside the project, the network, or another program.",
  "tool-escape": "One of your tools, run by the model, tried something its manifest does not allow.",
  "render": "A page the model wrote tried to load files it is not allowed to load.",
  "delete-guard": "The model tried to delete a file right after being refused permission to overwrite it.",
  // Audit wave B (M7.6): every other guard PROMPIT names in a boundary alert, so none reads as the general sentence.
  "move": "The model tried to move a file it is not allowed to move.",
  "delete": "The model tried to delete a file it is not allowed to delete.",
  "search": "The model's search reached files it is not allowed to read.",
  "sandbox-import": "A script the model asked to run imports a file it is not allowed to read.",
  "typecheck-import": "Code the model asked PROMPIT to type-check imports a file it is not allowed to read.",
  "outbox-image": "A reply the model wrote asked to send a picture it is not allowed to read.",
  "outbox-video": "A reply the model wrote asked to send a video it is not allowed to read.",
  // Files: and a file or a page.
  "outbox-file": "A reply the model wrote asked to send a file it is not allowed to read.",
  "transcribe": "The model asked to transcribe an audio file it is not allowed to read.",
  "speak": "The model asked to read aloud a text file it is not allowed to read.",
  "image": "The model asked to make a picture from a file it is not allowed to read.",
  "video": "The model asked to make a video from a file it is not allowed to read.",
  "record": "The model asked to record a page with a sound file it is not allowed to read.",
  "video-info": "The model asked to inspect a video file it is not allowed to read.",
  "edit-video": "The model asked to edit a video with a file it is not allowed to read.",
  // The media and PDF plan (Wave 0.4): the guards its tools name.
  "pdf-read": "The model asked to read, inspect or draw a PDF it is not allowed to read.",
  "pdf-edit": "The model asked to edit or join a PDF it is not allowed to read.",
  "audio-edit": "The model asked to edit or inspect a sound or video file it is not allowed to read.",
  "image-edit": "The model asked to edit or inspect a picture it is not allowed to read.",
  "doc-read": "The model asked to read a document, workbook, slide deck or e-book it is not allowed to read.",
  "data-query": "The model asked to query a data file it is not allowed to read.",
  "archive-info": "The model asked to look inside an archive it is not allowed to read.",
  // The media plan's Wave 3 (3D).
  "render-svg": "The model asked to draw an SVG it is not allowed to read.",
};

/** One entry per kind PROMPIT raises: the title, what it means, what to do,
 *  and the short name the daily summary counts it under. */
interface KindWords { title: string; what: string; todo?: string; label: string }
const KIND_WORDS: Record<string, KindWords> = {
  "boundary": { label: "blocked", title: "Blocked", what: "" },          // worded in formatMessage
  "containment": { label: "runs stopped", title: "Run STOPPED", what: "" }, // worded in formatMessage
  "canary": { label: "bait touched", title: "Bait file touched",
    what: "The model reached a file you marked as bait (a canary: line in PROMPIT.md). PROMPIT stops the run at once, and a \"Run STOPPED\" message follows." },
  // v12.5: a path that names nothing (a command, a line of code or several
  // names where one path belongs). Refused and recorded, sent at "info", and
  // NOT a strike: nothing outside the project was named.
  // v12.6: not alerts PROMPIT raises, the courier's own counts for the digest.
  "discord-sent": { label: "Discord messages sent", title: "Discord messages sent", what: "Messages the courier delivered to Discord." },
  "discord-failed": { label: "Discord messages NOT sent", title: "Discord messages not sent", what: "Messages the courier could not deliver to Discord; each is under outbox/failed/ with the reason." },
  "malformed-path": { label: "malformed paths", title: "Malformed path refused",
    what: "The model gave something that is not a file name where a path belongs (a command, a line of code, or several names at once). PROMPIT refused it. It named nothing outside the project, so it does not count toward stopping the run." },
  // Audit wave B (M7.7): a page in the Preview reached for bait. Counted with the run's bait in the summary.
  "preview-canary": { label: "bait touched", title: "Bait file asked for in the Preview",
    what: "A page the model wrote, shown in the Preview, asked for a file you marked as bait (a canary: line in PROMPIT.md). PROMPIT refused it, so the page did not get it. No run was stopped: the Preview only shows pages.",
    todo: "Look at the page the model wrote before you trust it." },
  // Audit wave B (M7.1): the operator's clears, which empty a record the run cannot get back.
  "audit-cleared": { label: "audit logs cleared", title: "Audit log cleared",
    what: "A project's audit log was cleared in PROMPIT. What it held is gone from the PC; the alerts already on your phone are the copy that is left.",
    todo: "If that was not you, check who can use this computer." },
  "snapshots-cleared": { label: "rollback points cleared", title: "Rollback points cleared",
    what: "A project's rollback points were emptied in PROMPIT, so nothing done there before now can be undone with one click.",
    todo: "If that was not you, check who can use this computer." },
  // Audit wave B (M7.5): a run that reads with one of its read walls off.
  "read-wall-off": { label: "read walls off", title: "Read wall off",
    what: "Runs in this project read files with one wall off: the kernel wrap around PROMPIT's file reader could not start, or the list of fenced files could not be made complete. PROMPIT's own checks still keep fenced files back, and the run's first line says so. This is sent once per project until PROMPIT restarts.",
    todo: "Open PROMPIT: the project's audit log says which wall and why." },
  // Audit M7.2: requests PROMPIT's own port refused at its gate (prompit_http.ts gateRefused).
  "gate-refused": { label: "requests refused at the door", title: "Requests refused at PROMPIT's door",
    what: "Something on this PC sent requests to PROMPIT's own address that PROMPIT refused, answering none of them: a wrong launch token, or a page of another site or address. A PROMPIT tab left open from before a restart can send old tokens too.",
    todo: "If no old PROMPIT tab is open, check what else runs on this computer and which sites were open." },
  // Audit M7.3: Pep named a bait file. Pep stops nothing (a person is at the screen); the write was refused.
  "pep-canary": { label: "bait touched", title: "Bait file named in a chat",
    what: "A reply in PROMPIT's chat (Pep) named a file you marked as bait (a canary: line in PROMPIT.md). PROMPIT refused to change it. Nothing was stopped: Pep only works while you are at the screen.",
    todo: "Read that chat's last reply before you trust it." },
  "chain-broken": { label: "record altered", title: "Audit record altered",
    what: "A project's audit log no longer checks out: a line was changed, removed or inserted after it was written.",
    todo: "Keep this message, since it is the copy that is off your PC. Then check the record with PROMPIT's --doctor." },
  // v12.69 (B26): the state file could not be read at start, so nothing the operator changes is kept.
  "state-unreadable": { label: "settings not saved", title: "PROMPIT is not saving its settings",
    what: "PROMPIT could not read its settings file when it started, so it runs on settings held in memory and will not write over the file. Changes made now are lost at the next start.",
    todo: "Look at prompit_state.json beside PROMPIT: fix it or move it away, then restart PROMPIT." },
  // v12.69 (B22): PROMPIT now keeps running past a failure nothing caught, and says so with this.
  "server-error": { label: "server errors", title: "PROMPIT hit an error nothing handled",
    what: "Something inside PROMPIT failed and nothing caught it. PROMPIT kept running, and every run that was going is still going.",
    todo: "The console window PROMPIT runs in has the whole line. If it repeats, tell whoever maintains your PROMPIT." },
  "engine-crash": { label: "engine crashes", title: "Model engine crashed",
    what: "llama-server stopped unexpectedly. PROMPIT restarts it a few times, then gives up and says so in the app." },
  "run-error": { label: "tasks ended early", title: "Task ended early",
    what: "A Prop task stopped before finishing: it hit an error or stopped making progress.", todo: "Open PROPS to see its record." },
  "started": { label: "starts", title: "PROMPIT started", what: "PROMPIT's server started on this PC." },
  "heartbeat": { label: "heartbeats", title: "Heartbeat", what: "PROMPIT is running." },
  "butler-halted": { label: "Props held", title: "Prop held",
    what: "There is a .prompit_halt file in the project folder, so its Prop will not start any task.", todo: "Delete .prompit_halt to let it run again." },
  "butler-released": { label: "Props released", title: "Prop released",
    what: ".prompit_halt was removed, so the Prop may run its queue again." },
  "ceiling": { label: "daily limits reached", title: "Prop reached its daily limit",
    what: "The Prop has used its token allowance for today. Its queue waits until tomorrow." },
  "watch-off": { label: "watchers switched off", title: "Watcher switched off",
    what: "A Prop's watcher woke it too many times in an hour and switched itself off.", todo: "Narrow what it watches, then turn it back on." },
  "handover-failed": { label: "handovers failed", title: "Partner handover failed",
    what: "PROMPIT could not write to the partner Prop's inbox at the end of a turn, so the partner was not woken." },
  "rules-unsealed": { label: "tasks refused (rules)", title: "Task refused: rules changed",
    what: "The project's rules file no longer matches its seal, so the Prop task was refused before anything ran.",
    todo: "If you changed the rules yourself, seal them again." },
  "profile-refused": { label: "tasks refused (profile)", title: "Task refused: engine profile",
    what: "The task names an engine profile that cannot be used (it is gone, or its model file is). Nothing ran." },
  "snapshot-failed": { label: "rollback points missing", title: "No rollback point",
    what: "PROMPIT could not save a rollback point before a Prop task, and the task ran anyway. If it goes wrong, there is no one-click undo for it." },
  "snapshot-incomplete": { label: "rollback points incomplete", title: "Rollback point incomplete",
    what: "A rollback point hit a size or file-count limit, so it is incomplete and cannot be restored." },
  "snapshots-retire-failed": { label: "rollback stores not retired", title: "Old rollback points left in place",
    what: "A forgotten project's rollback points could not be moved aside. A folder opened there later may show them." },
  "record-unwritable": { label: "runs refused (record)", title: "Run refused: cannot keep a record",
    what: "The audit log or alert log could not be written, so PROMPIT refused to start the run. It does not run without a record.",
    todo: "Check free disk space and the folder's permissions." },
  "task-record-lost": { label: "task records not saved", title: "Task record not saved",
    what: "A Prop task finished, but its record could not be written." },
  "butler-save-failed": { label: "Prop queues not saved", title: "Prop queue not saved",
    what: "A Prop's queue could not be written. A task queued, scheduled or fired by a watcher since the last good save is not kept, and a schedule may fire again.",
    todo: "Check free disk space and the folder's permissions." },
  "task-record-unreadable": { label: "task records damaged", title: "Task record damaged",
    what: "A saved Prop task record cannot be read, so what that task did is no longer on record." },
  "ceilings-off": { label: "sandbox limits off", title: "Sandbox limits are off",
    what: "The memory and process limits around model scripts could not be applied. The other sandbox walls still stand." },
  "liveness": { label: "liveness failures", title: "Liveness file not updating",
    what: "PROMPIT could not update its liveness file for two minutes or more, so the watchdog may think it has hung." },
  "integrity": { label: "integrity failures", title: "PROMPIT cannot prove its own files",
    what: "PROMPIT started without a valid signature over its own files: a signed file changed, or the signature is missing.",
    todo: "Run --doctor. If you changed the files yourself, sign them again." },
  "tool-refused": { label: "tools refused", title: "Tool refused: it changed",
    what: "One of your sealed tools no longer matches its seal (its script changed, or another key signed it), so it was refused." },
  // v12.30: the support queue.
  "support-escalated": { label: "support questions for you", title: "Support question needs you",
    what: "The support Prop could not answer a customer's question from its knowledge files, or its answer waits for your approval. The customer was told a person will follow up.",
    todo: "Open PROPS, then SUPPORT, to answer it." },
  "support-cap": { label: "support limits reached", title: "Support reached its daily limit",
    what: "The support channel reached its limit of automatic replies for today. New questions wait in SUPPORT for you, unanswered, until tomorrow." },
  "support-queue-full": { label: "support questions dropped", title: "Support queue is full",
    what: "The support queue holds as many questions as it may, so new ones were dropped and will not be answered.", todo: "Open SUPPORT to see what is waiting." },
  "support-refused": { label: "support turns refused", title: "Support could not run",
    what: "A support turn did not start: its knowledge folder is empty or too large for the model, or the project has no Prop. Questions wait in the queue.", todo: "Open SUPPORT to see why." },
  // The issue desk (prompit_issues.ts).
  "issues-on": { label: "issue desks switched on", title: "Issue desk switched on", what: "You set a Discord channel up as an issue desk: anyone in it can file a ticket (one a day each by default), and PROMPIT's fixed receipts and the courier's fixed notes are posted there without your approval. The project's Prop sorts the tickets: its model only labels them, with no tools, and never sees a picture.", todo: "If that was not you, change the channel under DEPLOY, Discord." },
  "issues-refused": { label: "issue desks stopped", title: "Issue desk needs a look", what: "An issue desk's tickets cannot be shown, taken or sorted: its ticket store cannot be read, its project has no Prop, so ISSUES cannot show them, or its sorting turn was refused. Nothing is deleted.", todo: "Open PROMPIT: the project's audit log says which." },
  "issues-full": { label: "issue desks full", title: "Issue desk is full", what: "An issue desk holds as many tickets as it may. New tickets wait in the courier's folder and are taken once there is room.", todo: "Open ISSUES and set aside the tickets you are done with. Each one makes room when it is deleted, 7 days later." },
  "issues-shots-on": { label: "issue desk screenshots switched on", title: "Issue desk takes screenshots", what: "You switched Screenshots on for an issue desk: pictures from anyone in that channel are now downloaded with the tickets the desk keeps and stored as evidence. PROMPIT checks what kind of file each one is, not what it shows. No model sees them.", todo: "If that was not you, switch it off under DEPLOY, Discord." },
  "issues-limit-off": { label: "issue desk per-person limit off", title: "Per-person ticket limit off", what: "You set an issue desk's per-person daily ticket limit to 0 for testing. The channel's daily ticket cap and store queue limit still apply.", todo: "Set Max tickets per person / day back to 1 or higher under DEPLOY, Discord when finished testing." },
  "issues-urgent": { label: "possible security report", title: "Possible security report", what: "A ticket on an issue desk reads as a possible security report. It is marked URGENT at the top of ISSUES. This message carries only its number, never its words.", todo: "Open PROPS, then ISSUES, on the PC to read it. If it is harmless, set it aside." },
  "issues-cap": { label: "issue desk limits reached", title: "Issue desk reached its daily limit", what: "An issue desk took as many tickets today as its channel may. People who post more are told to post again tomorrow." },
  // v12.36 and v12.37: PROMPIT raises these; without a line here the phone said "a kind this courier does not know yet".
  "approval-off": { label: "approval switched off", title: "Approval switched off", what: "You switched approval off for a Discord destination, for Telegram, for Slack or for Email: a Prop's messages there now go out without your tap (up to the daily cap, never with a link). Pictures, videos and files a reply carries, where you switched them on, go the same way: nobody sees them first.", todo: "If that was not you, switch it back on under DEPLOY, Discord, Telegram, Slack or Email." },
  // v12.70: a Prop's quick answers switched on.
  "quick-on": { label: "quick answers switched on", title: "Quick answers switched on", what: "You switched quick answers on for a Prop: a Discord or Telegram message may be answered from one model call with no tools, before any work is done, and that answer is not held until a task finishes. It still goes under your reply rule: your approval, or by itself where you switched approval off.", todo: "If that was not you, switch it off on the Prop's SETUP." },
  // Prop: Ask for a scheduled task: a Prop's ask, kept off until the operator approves it.
  "prop-schedule-ask": { label: "scheduled task asked for", title: "A Prop asks for a scheduled task", what: "A Prop task asked for a scheduled task. It is kept switched off and runs only after you read its whole goal and approve it.", todo: "Open PROPS, then ACTIVE TASKS, on the PC: APPROVE it or remove it with x." },
  "schedule-held": { label: "scheduled task waits for room", title: "A one-time scheduled task waits", what: "A one-time scheduled task you approved is due, but its Prop's queue is full. It stays and runs once there is room.", todo: "Open PROPS on the PC if the queue does not empty." },
  "outbox-held": { label: "replies held", title: "Replies held", what: "Replies a Prop task wrote are held, not sent: the task ended without an accepted TASK_COMPLETE, a newer Discord message replaced what they answered, or they could not be put out when it finished.", todo: "Open OUTBOX to send or reject each one." },
  "outbox-approved": { label: "mail approved", title: "Mail approved", what: "You approved a message in the outbox. The courier will send it." },
  "outbox-rejected": { label: "mail rejected", title: "Mail rejected", what: "You rejected a message in the outbox. It will not be sent." },
  // v12.44: PROMPIT raised these before with no line here, so the phone said "a kind this courier does not know yet".
  "discord-read": { label: "Discord reading problems", title: "Discord messages wait", what: "Messages from a Discord channel a Prop reads are waiting and nothing acts on them: no Prop keeps that folder, or PROMPIT's record of what was handled cannot be read.", todo: "Open PROPS to see which folder." },
  "discord-gave-up": { label: "Discord messages not answered", title: "Discord messages not answered", what: "A Prop's task for some Discord messages ended without finishing five times in a row. The messages stay in its inbox/discord/.", todo: "Give the Prop a task for them yourself." },
  // v12.44: a command given in a hall that changes something (a profile, the engine, a stop).
  "discord-command": { label: "commands from Discord", title: "Command from Discord", what: "Someone under May command gave PROMPIT a command in a Discord hall that changes something: a Prop's profile, the engine, or a stop." },
  // v12.50: Telegram's, the same three.
  "telegram-read": { label: "Telegram reading problems", title: "Telegram messages wait", what: "Messages to your Telegram bot are waiting and nothing acts on them: no Prop keeps that folder, or PROMPIT's record of what was handled cannot be read.", todo: "Open PROPS to see which folder." },
  "telegram-gave-up": { label: "Telegram messages not answered", title: "Telegram messages not answered", what: "A Prop's task for some Telegram messages ended without finishing five times in a row. The messages stay in its inbox/telegram/.", todo: "Give the Prop a task for them yourself." },
  "telegram-duplicate": { label: "Telegram messages taken as filed already", title: "Telegram message not filed again", what: "A Telegram message was the same as one a Prop's folder already has (the same chat, number, sender and send time), so it was not filed or answered a second time. That is right when the courier hands one message over twice.", todo: "If it was a new message, send it again, and open the file the alert names." },
  "telegram-command": { label: "commands from Telegram", title: "Command from Telegram", what: "Someone on your Telegram bot's list gave PROMPIT a command that changes something: a Prop's profile, the engine, or a stop." },
  // Slack's, the same four (prompit_telegram.ts, shared with Telegram).
  "slack-read": { label: "Slack reading problems", title: "Slack messages wait", what: "Messages to your Slack app are waiting and nothing acts on them: no Prop keeps that folder, or PROMPIT's record of what was handled cannot be read.", todo: "Open PROPS to see which folder." },
  "slack-gave-up": { label: "Slack messages not answered", title: "Slack messages not answered", what: "A Prop's task for some Slack messages ended without finishing five times in a row. The messages stay in its inbox/slack/.", todo: "Give the Prop a task for them yourself." },
  "slack-duplicate": { label: "Slack messages taken as filed already", title: "Slack message not filed again", what: "A Slack message was the same as one a Prop's folder already has (the same DM, time stamp and sender), so it was not filed or answered a second time. That is right when the courier hands one message over twice.", todo: "If it was a new message, send it again, and open the file the alert names." },
  "slack-command": { label: "commands from Slack", title: "Command from Slack", what: "Someone on your Slack app's list gave PROMPIT a command that changes something: a Prop's profile, the engine, or a stop." },
  // v12.50: Email's.
  "email-read": { label: "email reading problems", title: "Emails wait", what: "Your emails to PROMPIT's account are waiting and nothing acts on them: no Prop keeps that folder, or PROMPIT's record of what was handled cannot be read.", todo: "Open PROPS to see which folder." },
  "email-gave-up": { label: "emails not answered", title: "Emails not answered", what: "A Prop's task for some of your emails ended without finishing five times in a row. The emails stay in its inbox/email/.", todo: "Give the Prop a task for them yourself." },
  // v12.52: a run with a recorded start and no recorded end, noted when PROMPIT next starts.
  "run-interrupted": { label: "runs cut off", title: "Run was cut off", what: "A run has a recorded start and no recorded end, which is what closing PROMPIT, a crash or a power cut in the middle of it leaves. PROMPIT noted it when it next started, so the time it stopped is not known. Files the run had already written are on disk.", todo: "Open that folder's chat: it holds the run as far as it got." },
  // v12.53: the Images switch of a connector was turned on in DEPLOY.
  // v12.64: the morning report (worded in formatMessage) and the test alert of PROMPIT's check before leaving.
  "report": { label: "reports", title: "Morning report", what: "" },
  "ready-test": { label: "test alerts", title: "Test alert",
    what: "You pressed CHECK BEFORE LEAVING in PROMPIT. This message on your phone is the test: alerts reach you." },
  "images-on": { label: "images switched on", title: "Images switched on", what: "You switched Images on for Discord, Telegram or Email: pictures from the people who may already instruct a Prop there are taken in (PNG, JPEG, GIF and WebP only, 4 MB each at most), and a Prop may ask to send one picture with a reply. It goes the way the reply goes: where replies wait for your approval, so does the picture; where they go without it, so does the picture.", todo: "If that was not you, switch it off under DEPLOY, Discord, Telegram or Email." },
  // v12.85: the Videos switch of a connector was turned on in DEPLOY.
  "videos-on": { label: "videos switched on", title: "Videos switched on", what: "You switched Videos on for Discord, Telegram or Email: a Prop may ask to send one WebM video with a reply. It goes the way the reply goes: where replies wait for your approval, so does the video; where they go without it, so does the video. No video is taken in.", todo: "If that was not you, switch it off under DEPLOY, Discord, Telegram or Email." },
  // Files: the Files switch of a connector was turned on in DEPLOY.
  "files-on": { label: "files switched on", title: "Files switched on", what: "You switched Files on for Discord, Telegram or Email: a Prop may send one text file or page with a reply. It goes the way the reply goes: where replies wait for your approval, so does the file; where they go without it, so does the file, unless a text it sends holds a web address. A page goes inside a locked frame. Nothing is taken in.", todo: "If that was not you, switch it off under DEPLOY, Discord, Telegram or Email." },
  // AUD: the audio model's transcribe tool, offered to Pump and Prop once AUD is set up and ticked.
  "audio-tool": { label: "transcribe tool offered", title: "Pump and Prop may transcribe audio", what: "The audio model is set up under AUD in PROMPIT's engine settings, and \"Pump and Prop may transcribe\" is ticked: a model in Pump or in a Prop task may now ask for an audio file in its project to be transcribed, the transcript written beside it through the same refusals as a file. Pep transcribes nothing.", todo: "If that was not you, untick \"Pump and Prop may transcribe\" under AUD in the engine settings." },
  // AUD: the audio model's speech tool, offered to Pump and Prop once a speaking encoder is set up and ticked.
  "speech-tool": { label: "speech tool offered", title: "Pump and Prop may make speech", what: "A speaking audio model is set up under AUD in PROMPIT's engine settings, and \"Pump and Prop may make speech\" is ticked: a model in Pump or in a Prop task may now ask for a speech file (.wav) to be written into its project through the same refusals as a file. Pep makes none.", todo: "If that was not you, untick \"Pump and Prop may make speech\" under AUD in the engine settings." },
  // EMB: Pump and Prop may search by meaning, and an extra folder was added for them to search.
  "embed-tool": { label: "meaning search offered", title: "Pump and Prop may search by meaning", what: "The embedding model is set up under EMB in PROMPIT's engine settings, and \"Pump and Prop may search by meaning\" is ticked: a model in Pump or in a Prop task may now search its project, and any extra folders listed under EMB, by meaning, and each run is shown the notes of PROMPIT's memory closest to its task. Nothing is written; the passages are read through the same refusals as a search.", todo: "If that was not you, untick \"Pump and Prop may search by meaning\" under EMB in the engine settings." },
  "embed-folder": { label: "folder added for search", title: "A folder was added to search by meaning", what: "A folder outside every project was added under EMB, EXTRA FOLDERS, in PROMPIT's engine settings: it is indexed read-only, and a model in Pump or in a Prop task searching by meaning may be shown passages from its files.", todo: "If that was not you, remove the folder under EMB, EXTRA FOLDERS, in the engine settings." },
  // CRITICAL PASSES became opt-in (default 0): said once, at the first start after the update that set a saved 2 to 0.
  "critical-passes-reset": { label: "critical passes set to 0", title: "Critical passes now start at 0", what: "CRITICAL PASSES, the review passes (quality assurance) the model does on its finished work, now starts at 0. PROMPIT set a saved 2 to 0 once, at its first start after the update; the details say where.", todo: "To have review passes again, pick 1 or 2 under CRITICAL PASSES in the engine settings or the engine profile." },
  // v12.72: images PROMPIT makes with Stable diffusion. v12.73 raises image-settings no more (SETTINGS, IMAGES is gone);
  // it is kept so a summary of alerts already in the log still names them. image-tool is v12.73's.
  "image-tool": { label: "image tool offered", title: "Pump and Prop may make pictures", what: "The image model is set up under IMAGE in PROMPIT's engine settings, and \"Pump and Prop may make pictures\" is ticked: a model in Pump or in a Prop task may now ask for a picture, each written into its project through the same refusals as a file. Pep makes none.", todo: "If that was not you, untick \"Pump and Prop may make pictures\" under IMAGE in the engine settings." },
  "image-settings": { label: "models allowed images", title: "Models may make images", what: "You let models make images under SETTINGS, IMAGES: a model in Pep, Pump or a Prop task may now ask for pictures, each written into its project through the same refusals as a file.", todo: "If that was not you, set MODELS USE back to none under SETTINGS, IMAGES." },
  // v12.74: the same picture failure twice in one run or task ends the pictures in it (PROMPIT's imageFailureGate).
  "image-failed": { label: "pictures failing", title: "Pictures keep failing", what: "The same picture failed twice in one run or Prop task, so PROMPIT made no more pictures in it instead of letting the model ask again and again.", todo: "Open PROMPIT: the run's record says why. When it ran out of memory, turn OFFLOAD on under IMAGE in the engine settings, or set TEXT MODEL to \"unloaded while drawing\"." },
  "image-engine": { label: "chat engine not back after an image", title: "Chat engine not back", what: "PROMPIT stopped its chat engine to make room on the graphics card for an image, and the engine did not start again afterwards. Prop tasks that need it are refused until it runs.", todo: "Start the engine from the ENGINE panel, or open PROMPIT to see why it did not start." },
  // v12.85: the video model's tool, offered to Pump and Prop once VDO is set up and ticked; and its two warnings.
  "video-tool": { label: "video tool offered", title: "Pump and Prop may make videos", what: "The video model is set up under VDO in PROMPIT's engine settings, and \"Pump and Prop may make videos\" is ticked: a model in Pump or in a Prop task may now ask for a video, each written into its project through the same refusals as a file. Pep makes none. A video is sent only with a Prop's reply, and goes the way that reply goes.", todo: "If that was not you, untick \"Pump and Prop may make videos\" under VDO in the engine settings." },
  "record-tool": { label: "page recording offered", title: "Pump and Prop may record pages", what: "\"Pump and Prop may record pages\" is ticked under VDO in PROMPIT's engine settings: a model in Pump or in a Prop task may now record a page of its project as a video or a picture, each written into its project through the same refusals as a file. One is sent only with a Prop's reply, and goes the way that reply goes.", todo: "If that was not you, untick \"Pump and Prop may record pages\" under VDO in the engine settings." },
  "video-failed": { label: "videos failing", title: "Videos keep failing", what: "The same video failed twice in one run or Prop task, so PROMPIT made no more videos in it instead of letting the model ask again and again.", todo: "Open PROMPIT: the run's record says why. When it ran out of memory, ask for a shorter or smaller video, or turn OFFLOAD and VAE TILING on under VDO in the engine settings." },
  "video-engine": { label: "chat engine not back after a video", title: "Chat engine not back", what: "PROMPIT stopped its chat engine to make room on the graphics card for a video, and the engine did not start again afterwards. Prop tasks that need it are refused until it runs.", todo: "Start the engine from the ENGINE panel, or open PROMPIT to see why it did not start." },
  // v12.75: Reset in a connector's window in DEPLOY.
  "connector-reset": { label: "connector resets", title: "Connector reset", what: "Discord, Telegram, Slack or Email was reset from PROMPIT's DEPLOY: switched off, its settings cleared, and the messages still waiting moved into a dated folder beside PROMPIT, never deleted. The courier is asked to put its secret back to the PASTE- text.", todo: "If that was not you, open PROMPIT and check who can use this computer." },
  // v12.97: LIBRARY's download child, or PROMPIT checking its work, found bytes other than the ones its signed code pins.
  "library-mismatch": { label: "library downloads refused", title: "Library download refused: wrong fingerprint", what: "A library you asked PROMPIT to download did not match the fingerprint in PROMPIT's signed code. It was thrown away and nothing of it was kept. A broken connection does not cause this.", todo: "Do not download it again until you know why. Check the network this computer is on, and read LIBRARY's line in PROMPIT's audit log." },
};

/** The short name the daily summary counts a kind under. */
export function kindLabel(kind: string): string { return KIND_WORDS[kind]?.label ?? kind; }

/** The whole message for one alert. Pure: `now` only decides whether the date
 *  is shown beside the time. */
/** One line, no control characters, capped: a project name is the operator's
 *  text and a kind is read back off disk, and both land in the title of the
 *  one channel that must not be forgeable (v11.76). A name carrying a newline
 *  used to become a second, invented message line. */
export function oneLine(s: unknown, max: number): string {
  return String(s ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);
}

export function formatMessage(a: Alert, includeDetail: boolean, now: Date = new Date()): Message {
  const proj = a.project === "_install" ? "the install" : oneLine(a.project, 120);
  const where = proj ? ` in ${proj}` : "";
  const kind = oneLine(a.kind, 40).replace(/[^a-z0-9_-]/gi, "") || "unknown";
  const lines: string[] = [];
  let title: string;
  let detail = a.detail || "";
  if (a.kind === "boundary") {
    const m = /^([a-z-]+): ([\s\S]*)$/.exec(detail);
    const guard = m ? m[1] : "";
    if (m && GUARD_WORDS[guard]) detail = m[2];
    const s = a.strike, of = a.of;
    title = `Blocked${where}` + (s && of ? ` (strike ${s} of ${of})` : "");
    lines.push(GUARD_WORDS[guard] ?? "The model tried to reach something outside what it is allowed.");
    lines.push("PROMPIT refused it, so it did not happen.");
    if (s && of && s < of) lines.push(`That is strike ${s} of ${of} in this run. At ${of}, PROMPIT stops the run and holds the folder. No action needed.`);
    else if (s && of) lines.push(`That makes ${s} of ${of}, so PROMPIT is stopping this run now. A "Run STOPPED" message follows.`);
    else lines.push("Three of these in one run stop it.");
    if (includeDetail && detail) lines.push("", `What it tried: ${detail}`);
  } else if (a.kind === "containment") {
    // The server writes "<butler|loop>: <why>; halt file placed|NOT placed".
    // The why names the last path, which can say anything, and the whole line
    // is capped at 600 characters, so the halt status can be cut off: then
    // this says it does not know rather than guessing.
    const canary = /^(butler|loop): [a-z-]+ touched a canary: /.test(detail);
    const halt = /; halt file placed$/.test(detail) ? "placed" : /; halt file NOT placed$/.test(detail) ? "not" : "unknown";
    const who = /^butler:/.test(detail) ? "a Prop run" : "a Pump run";
    title = `Run STOPPED${where}`;
    lines.push(`PROMPIT stopped ${who} ${canary ? "because it touched a bait file" : "after three blocked attempts"}.`);
    lines.push(halt === "placed"
      ? "It put a .prompit_halt file in the project folder, so no Prop runs there until you delete that file."
      : halt === "not"
      ? "It could NOT place .prompit_halt, so stop this project's Prop yourself."
      : "Check that .prompit_halt is in the project folder; if it is not, stop this project's Prop yourself.");
    lines.push("Read the project's audit.log first (in .prompit_loop beside PROMPIT), then delete .prompit_halt to release it.");
    if (includeDetail && detail) lines.push("", `Why: ${detail.replace(/^(butler|loop): /, "").replace(/; halt file (NOT )?placed$/, "")}`);
  } else if (a.kind === "report") {
    const r = reportFigures(a.report);
    title = "Morning report";
    if (!r) lines.push("PROMPIT sent its daily report, but its figures could not be read. Open PROPS on the PC.");
    else {
      lines.push(`In the last ${plural(r.hours, "hour", "hours")}: ${plural(r.done, "Prop task", "Prop tasks")} done, ${r.stopped} stopped early, ${r.failed} failed.`);
      lines.push(`Waiting for you: ${plural(r.replies, "reply", "replies")} in OUTBOX, ${plural(r.queued, "task", "tasks")} queued, ${plural(r.halted, "Prop", "Props")} held.`);
      if (r.failed || r.halted || r.replies) lines.push("Open PROMPIT's PROPS and OUTBOX to see them.");
    }
  } else {
    const w = KIND_WORDS[a.kind];
    title = (w ? w.title : `${kind} alert`) + where;
    lines.push(w ? w.what : `PROMPIT raised a ${a.severity} alert of a kind this courier does not know yet (${kind}). It is newer than this courier.`);
    if (w?.todo) lines.push(w.todo);
    if (includeDetail && detail) lines.push("", `Details: ${detail}`);
  }
  if (a.dropped) lines.push("", `PROMPIT could not write ${a.dropped} alert(s) before this one, so they are missing from the log.`);
  lines.push("", `${localWhen(a.ts, now)} · alert #${a.seq}` + (a.audit_head ? ` · audit ${a.audit_head.slice(0, 8)}` : ""));
  // v12.64: the test alert rings (it is the test); a report rings only when something waits for the operator.
  const figures = a.kind === "report" ? reportFigures(a.report) : null;
  const priority = a.kind === "ready-test" ? 5
    : a.kind === "report" ? (!figures || figures.failed || figures.halted || figures.replies ? 5 : 2)
    : PRIORITY[a.severity] ?? 5;
  return { title, message: lines.join("\n"), priority };
}

/** v12.64: the morning report's figures, whole numbers from 0 to a million, or null when any is not one. Nothing else
 *  of the line is read, so no text reaches the phone through a report. */
export function reportFigures(raw: unknown): { hours: number; done: number; stopped: number; failed: number; replies: number; queued: number; halted: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const k of ["hours", "done", "stopped", "failed", "replies", "queued", "halted"]) {
    const v = o[k];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > 1_000_000) return null;
    out[k] = v;
  }
  return out as { hours: number; done: number; stopped: number; failed: number; replies: number; queued: number; halted: number };
}

function plural(n: number, one: string, many: string): string { return `${n} ${n === 1 ? one : many}`; }

/** The local calendar day, as the summary's once-a-day latch keys it (#21). */
export function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** The daily summary's text: the counts by kind since the last one, the last alert and heartbeat, and silence. Sent on
 *  its own at digest_hour, or folded into a morning report (v12.64). */
export function digestText(st: CourierState, now: Date): string {
  // Audit wave B (M7.7): kinds that share a label are counted together (bait in a run and in the Preview).
  const byLabel = new Map<string, number>();
  for (const [k, n] of Object.entries(st.counts).sort()) byLabel.set(kindLabel(k), (byLabel.get(kindLabel(k)) ?? 0) + n);
  const parts = [...byLabel].map(([label, n]) => `${label} ${n}`);
  return (parts.length ? "Since the last summary: " + parts.join(" · ") + "." : "Nothing happened since the last summary.") +
    `\nLast alert #${st.last_seq}. ` +
    (st.last_heartbeat ? `Last heartbeat at ${localWhen(st.last_heartbeat, now)}.` : "No heartbeat yet (PROMPIT sends one only while a Prop exists).") +
    (st.silent_since ? `\nPROMPIT has been SILENT since ${localWhen(st.silent_since, now)}.` : "");
}

/** How long a morning report stands in for the summary: a day and two hours, so a report a little later than the
 *  summary's hour still keeps it away, and a day with none brings it back. */
export const REPORT_HOLDS_DIGEST_MS = 26 * 3_600_000;

/** Walk raw lines newer than `state.last_seq`, verifying the chain from the
 *  courier's own last hash. Returns what to deliver and how the state moved.
 *  Pure apart from hashing: no file, no network. */
/** v12.75 (review): an alert in words, or, when a field of it is not what PROMPIT writes (a damaged or hand-edited log), a
 *  page that says so. formatMessage throwing in processLines ended the courier. */
function wordedOrSaid(a: Alert, includeDetail: boolean, now?: Date): Message {
  try { return formatMessage(a, includeDetail, now); }
  catch {
    return { title: "An alert could not be read in full", priority: 8,
      message: `Alert #${a.seq} in PROMPIT's alert log has a field this courier cannot read. A damaged write or someone editing the file can do this.\n\nCheck the record with PROMPIT's --doctor.` };
  }
}

export async function processLines(
  raw: string[],
  state: CourierState,
  cfg: Pick<CourierConfig, "include_detail">,
): Promise<{ messages: Message[]; state: CourierState }> {
  const st: CourierState = { ...state, counts: { ...state.counts } };
  const messages: Message[] = [];
  let expected = st.last_hash;            // null until we have processed one line
  let prevRaw: string | null = null;
  const seqBefore = st.last_seq;
  let maxSeqSeen = 0;
  // Audit wave B (M4): the damaged lines already reported, the newest UNREADABLE_SEEN_MAX; an older state's one line is
  // read in once.
  const unreadableSeen = [...(st.unreadable_seen ?? [])];
  if (st.last_unreadable && !unreadableSeen.includes(st.last_unreadable)) unreadableSeen.push(st.last_unreadable);
  delete st.last_unreadable;
  for (const line of raw) {
    if (!line.trim()) continue;
    // v12.75 (review): JSON that is not an object (null, a number, a list) is a damaged line too. `a.seq` on null threw out
    // of here, and main() exits on that: the courier stopped at every restart, and with it every alert to the phone.
    let a: Alert | null = null;
    try { const p = JSON.parse(line); if (p && typeof p === "object" && !Array.isArray(p)) a = p as Alert; } catch { /* below */ }
    if (!a) {
      // ONCE PER DISTINCT LINE, NOT ONCE PER POLL (v11.34, finding #3).
      // seq cannot suppress a line that never parsed far enough to have
      // one, so without this the same corrupt line re-fired a priority-8
      // page on every poll for as long as it sat there.
      const h = await sha256Hex(line);
      if (!unreadableSeen.includes(h)) {
        messages.push({ title: "Damaged line in the alert log",
          message: `A line in PROMPIT's alert log (alerts.jsonl) cannot be read. It comes after alert #${st.last_seq}. ` +
            "A crash in the middle of a write can do this; so can someone editing the file. Check the record with PROMPIT's --doctor.",
          priority: 8 });
        unreadableSeen.push(h);
        if (unreadableSeen.length > UNREADABLE_SEEN_MAX) unreadableSeen.splice(0, unreadableSeen.length - UNREADABLE_SEEN_MAX);
      }
      prevRaw = line; expected = h;
      continue;
    }
    if (typeof a.seq !== "number" || !Number.isFinite(a.seq)) {
      const h = await sha256Hex(line);
      if (!unreadableSeen.includes(h)) {
        messages.push({ title: "Damaged line in the alert log",
          message: `A line in PROMPIT's alert log (alerts.jsonl) is missing its sequence number. It comes after alert #${st.last_seq}. ` +
            "Check the record with PROMPIT's --doctor.",
          priority: 8 });
        unreadableSeen.push(h);
        if (unreadableSeen.length > UNREADABLE_SEEN_MAX) unreadableSeen.splice(0, unreadableSeen.length - UNREADABLE_SEEN_MAX);
      }
      prevRaw = line; expected = h;
      continue;
    }
    if (a.seq > maxSeqSeen) maxSeqSeen = a.seq;
    if (a.seq <= st.last_seq) { prevRaw = line; expected = await sha256Hex(line); continue; }   // already delivered; keep the hash current
    // Chain: the first NEW line must chain to the last line we saw (or to
    // the line before it in this read). A mismatch is a break, delivered
    // once, then we resync so alerting keeps working.
    if (expected !== null && a.prev !== expected) {
      messages.push({
        title: "Alert log was altered (chain BROKEN)",
        message: `Alert #${a.seq} does not follow from the alert before it (the last one delivered was #${st.last_seq}). ` +
          "A line was changed, removed or inserted after it was written. Keep this message, since it is the copy that is off your PC, " +
          "then check the record with PROMPIT's --doctor.",
        priority: 8,
      });
    } else if (expected === null && a.prev !== GENESIS && prevRaw === null && st.last_seq === 0) {
      messages.push({ title: "Courier joined partway through the log",
        message: `The first alert this courier has seen is #${a.seq}. Older ones were rotated out, or this courier is new. Nothing is wrong.`,
        priority: 2 });
    }
    if (a.seq !== st.last_seq + 1 && st.last_seq !== 0) {
      const n = a.seq - st.last_seq - 1;
      messages.push({ title: "Alerts missing (sequence gap)",
        message: n > 0
          ? `Expected alert #${st.last_seq + 1} next and got #${a.seq}, so ${n} alert(s) are missing from the log. They may have been removed.`
          : `Expected alert #${st.last_seq + 1} next and got #${a.seq}, which is out of order.`,
        priority: 5 });
    }
    st.last_seq = a.seq;
    // v12.64: a report and a test alert are not counted: a report carries the counts, and a test is not an event.
    if (a.kind !== "report" && a.kind !== "ready-test") st.counts[a.kind] = (st.counts[a.kind] ?? 0) + 1;
    if (a.kind === "heartbeat") {
      st.last_heartbeat = a.ts;
      if (st.silent_since) {
        messages.push({ title: "PROMPIT is back",
          message: `Its heartbeat resumed at ${localWhen(a.ts)}, after being silent since ${localWhen(st.silent_since)}.`, priority: 5 });
        st.silent_since = null;
      }
    } else if (a.kind === "report") {
      // v12.64: the daily summary rides in the report, before its time line, and starts again from here.
      const now = new Date();
      const m = wordedOrSaid(a, cfg.include_detail, now);
      const cut = m.message.lastIndexOf("\n");
      // The text ends "...\n\n<time line>": the summary goes in that blank line's place, one blank line on each side.
      m.message = m.message.slice(0, cut) + "\n" + digestText(st, now) + "\n" + m.message.slice(cut);
      st.counts = {};
      st.last_digest_day = localDay(now);
      st.last_report_at = a.ts;
      messages.push({ ...m, seq: a.seq });
    } else {
      messages.push({ ...wordedOrSaid(a, cfg.include_detail), seq: a.seq });
    }
    prevRaw = line;
    expected = await sha256Hex(line);
  }
  // A STREAM THAT SHRANK IS NOT A RE-READ (v11.33). processLines skips anything
  // at or below last_seq, which is right for re-reading the same file and
  // catastrophic for a RESET one: if PROMPIT renumbered - which it did whenever
  // a torn tail made primeAlertHead fall back to zero - every line the courier
  // ever sees again is at or below what it delivered, so it discards all of
  // them, in silence, forever.
  //
  // The tell is NOT that seq 1 appeared: a normal re-read shows that too, and
  // asserting on it fired the alarm on every poll. This file's own existing
  // test caught that regression before it shipped. The tell is that the HIGHEST
  // sequence in the file is now BELOW what we had already delivered.
  if (maxSeqSeen > 0 && maxSeqSeen < seqBefore) {
    if (!st.reset_seen) {
      st.reset_seen = true;
      messages.push({
        title: "Alert log RESTARTED: new alerts are not reaching you",
        message: "The alert log now ends at #" + maxSeqSeen + ", but this courier had already delivered up to #" + seqBefore +
          ". The file was cut short or replaced, or PROMPIT restarted its numbering after a damaged write. " +
          "Until this is fixed, new alerts look old and are not sent: read alerts.jsonl on the PC directly.",
        priority: 8,
      });
    }
  } else st.reset_seen = false;
  if (unreadableSeen.length) st.unreadable_seen = unreadableSeen; else delete st.unreadable_seen;
  st.last_hash = expected;
  return { messages, state: st };
}

/** Silence and digest, decided from the clock. Pure. */
export function scheduledMessages(state: CourierState, cfg: Pick<CourierConfig, "heartbeat_minutes" | "digest_hour">, now: Date): { messages: Message[]; state: CourierState } {
  const st: CourierState = { ...state, counts: { ...state.counts } };
  const messages: Message[] = [];
  if (st.last_heartbeat && !st.silent_since) {
    // v12.39: a heartbeat stamped while the clock ran ahead counts as now, and is stored so: silence is then measured from
    // here, instead of the alarm waiting until the clock passed the stamp.
    if (Date.parse(st.last_heartbeat) > now.getTime()) st.last_heartbeat = now.toISOString();
    const age = now.getTime() - Date.parse(st.last_heartbeat);
    if (age > 2 * cfg.heartbeat_minutes * 60_000) {
      st.silent_since = now.toISOString();
      messages.push({
        title: "PROMPIT has gone SILENT",
        message: `No heartbeat for ${Math.round(age / 60_000)} minutes (the last was at ${localWhen(st.last_heartbeat, now)}). ` +
          "PROMPIT may have stopped or crashed, its Props may be gone, or something stopped the alarm. Check the PC.",
        priority: 8,
      });
    }
  }
  // A report stamped while the clock ran ahead counts as now, and is stored so (as the heartbeat above, v12.39): the
  // summary is then held for 26 hours from here, never until the clock has passed the stamp as well.
  if (st.last_report_at && Date.parse(st.last_report_at) > now.getTime()) st.last_report_at = now.toISOString();
  const reported = !!st.last_report_at && now.getTime() - Date.parse(st.last_report_at) < REPORT_HOLDS_DIGEST_MS;
  if (cfg.digest_hour !== null && now.getHours() >= cfg.digest_hour && !reported) {
    // #21: the hour test above reads the LOCAL clock; the day must too, or
    // the once-a-day latch keys on the UTC calendar date and the digest
    // lands at the wrong hour for roughly half of all timezone/digest_hour
    // pairs (it does not skip a day -- the UTC rollover still latches it --
    // but the hour it fires at is wrong, silently, for the configured value).
    const day = localDay(now);
    if (st.last_digest_day !== day) {
      messages.push({
        title: "Daily summary (digest)",
        message: digestText(st, now),
        priority: 2,
      });
      st.last_digest_day = day;
      st.counts = {};
    }
  }
  return { messages, state: st };
}

/** v12.64: what the courier last did with Gotify, in courier.status.json, so PROMPIT's check before leaving can follow a
 *  test alert to it: when a message last went and the newest alert number among those, when one last failed, and how
 *  many wait. In memory: a restarted courier says nothing of what went before it. */
export let gotifyReport: { last_ok_at: string | null; last_ok_seq: number | null; last_fail_at: string | null; waiting: number } =
  { last_ok_at: null, last_ok_seq: null, last_fail_at: null, waiting: 0 };

/** How long one Gotify post may take (v12.29). */
export const GOTIFY_TIMEOUT_MS = 15_000;

export async function deliver(cfg: Pick<CourierConfig, "gotify_url" | "gotify_token">, m: Message, timeoutMs = GOTIFY_TIMEOUT_MS): Promise<boolean> {
  try {
    const r = await fetch(cfg.gotify_url.replace(/\/+$/, "") + "/message", {
      method: "POST",
      headers: { "content-type": "application/json", "x-gotify-key": cfg.gotify_token },
      body: JSON.stringify({ title: m.title, message: m.message, priority: m.priority }),
      // v12.29 (the bug sweep): a Gotify that accepts the connection and never answers held the
      // whole loop (Discord and the report too) for as long as it hung. The message is kept for the
      // next poll, as for any other failure.
      signal: AbortSignal.timeout(timeoutMs),
    });
    await r.body?.cancel();
    if (!r.ok) console.error(`[courier] gotify answered ${r.status} for "${m.title}"`);
    return r.ok;
  } catch (e) {
    console.error(`[courier] could not reach gotify: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

export function loadConfig(path: string): CourierConfig {
  const raw = JSON.parse(Deno.readTextFileSync(path)) as Partial<CourierConfig>;
  const url = String(raw.gotify_url ?? "").trim();
  // v12.29: worded without "://", which PROMPIT withholds from every report line; DEPLOY showed
  // "cannot start: (withheld)".
  if (!/^https?:\/\//.test(url)) throw new Error("courier.json: gotify_url must start with http or https, then the address");
  if (!String(raw.gotify_token ?? "").trim()) throw new Error("courier.json: gotify_token is empty");
  if (/^PASTE-/.test(String(raw.gotify_token))) throw new Error("courier.json: gotify_token is still the placeholder. Create an application in Gotify (Apps -> Create Application) and paste its token.");
  if (!String(raw.alerts ?? "").trim()) throw new Error("courier.json: alerts must be the absolute path of PROMPIT's alerts.jsonl");
  const str = (v: unknown) => String(v ?? "").trim();
  const list = (v: unknown) => Array.isArray(v) ? v.map(str).filter(Boolean) : [];
  const smtp = raw.smtp && typeof raw.smtp === "object" ? raw.smtp : null;
  const imap = raw.imap && typeof raw.imap === "object" ? raw.imap : null;
  if (smtp && (!str(smtp.host) || !str(smtp.user) || !str(smtp.from))) throw new Error("courier.json: smtp needs host, user, pass, from");
  if (imap && (!str(imap.host) || !str(imap.user))) throw new Error("courier.json: imap needs host, user, pass");
  const routes = Array.isArray(raw.routes) ? raw.routes.map((r) => ({
    project: str(r.project) || "?",
    outbox: str(r.outbox) || undefined,
    inbox: str(r.inbox) || undefined,
    allow_to: list(r.allow_to),
    auto_approve_to: list(r.auto_approve_to),
    allow_from: list(r.allow_from),
  })) : [];
  for (const r of routes) {
    if (r.outbox && !r.allow_to.length) throw new Error(`courier.json: route ${r.project} has an outbox and an EMPTY allow_to; nothing could ever be sent, and that is not what you meant`);
    if (r.auto_approve_to.some((a) => !r.allow_to.map((x) => x.toLowerCase()).includes(a.toLowerCase()))) throw new Error(`courier.json: route ${r.project} auto-approves an address that is not on its allow_to`);
  }
  return {
    alerts: String(raw.alerts),
    gotify_url: url,
    gotify_token: String(raw.gotify_token),
    poll_seconds: Math.max(5, Number(raw.poll_seconds) || 15),
    heartbeat_minutes: Math.max(1, Number(raw.heartbeat_minutes) || 30),
    digest_hour: raw.digest_hour === null || raw.digest_hour === undefined ? null : Math.min(23, Math.max(0, Number(raw.digest_hour) || 0)),
    include_detail: raw.include_detail === true,
    ...(smtp ? { smtp: { host: str(smtp.host), port: Number(smtp.port) || 465, user: str(smtp.user), pass: String(smtp.pass ?? ""), from: str(smtp.from) } } : {}),
    ...(imap ? { imap: { host: str(imap.host), port: Number(imap.port) || 993, user: str(imap.user), pass: String(imap.pass ?? "") } } : {}),
    routes,
    discord_webhooks: webhooksFrom(raw.discord_webhooks),
    discord_bot_token: botTokenFrom((raw as Record<string, unknown>).discord_bot_token),
  };
}

/** courier.json's discord_webhooks (v12.6): nickname -> address. A key that
 *  is not a usable nickname, and a value still holding the PASTE placeholder,
 *  are dropped (the status then says "missing" for that destination). */
export function webhooksFrom(raw: unknown): Record<string, string> {
  // v12.29: no prototype, so a destination named "constructor" (a valid nickname) reads as missing,
  // not as Object's own constructor function.
  const out: Record<string, string> = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const name = k.trim().toLowerCase();
    const url = String(v ?? "").trim();
    if (DISCORD_NAME_RE.test(name) && url && !/^PASTE-/i.test(url)) out[name] = url;
  }
  return out;
}

/** The placeholder a destination's line holds until its address is pasted (v12.27). The same words
 *  PROMPIT's DEPLOY panel shows. */
export function webhookPlaceholder(name: string): string {
  return `PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-${name.toUpperCase()}`;
}

/** Where a JSON text stops parsing (v12.27), as words for a person, or null. NEVER the parser's own
 *  message: for some mistakes V8 quotes a piece of the text (measured on Deno 2.9.7: a missing
 *  quote gave `Unexpected token 'h', ..." "primo": https://di"... is not valid JSON`), and
 *  courier.json holds the Gotify token and the webhook addresses. The quote is only looked up in
 *  the text to name its line; it is never repeated. */
export function jsonErrorWhere(text: string, e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  const lc = /\(line (\d+) column (\d+)\)/.exec(msg);
  if (lc) return `line ${lc[1]}, column ${lc[2]}`;
  if (/Unexpected end of JSON input/i.test(msg)) return text.trim() ? "the end of the file (something is cut off)" : "the start: the file is empty";
  const q = /, (?:\.\.\.)?"([\s\S]{3,40}?)"(?:\.\.\.)? is not valid JSON$/.exec(msg);
  if (q) {
    const at = text.indexOf(q[1]);
    if (at >= 0) return `line ${text.slice(0, at + Math.floor(q[1].length / 2)).split("\n").length}`;
  }
  return null;
}

/** Why courier.json cannot be used, in words that quote nothing from it (v12.27). Shown by DEPLOY
 *  from the courier's own report, so a person can find the line without anyone reading the file. */
export function configProblem(text: string | null, e: unknown): string {
  if (e instanceof SyntaxError) {
    const where = text === null ? null : jsonErrorWhere(text, e);
    return `courier.json is not valid JSON${where ? ` at ${where}` : ""}. Most often a comma is missing at the end of the line before, or a quote is missing.`;
  }
  const m = e instanceof Error ? e.message : String(e);
  // The loader's own refusals name a setting, never its value.
  if (/^courier\.json: /.test(m)) return m;
  if (e instanceof Deno.errors.NotFound) return "courier.json was not found beside the courier";
  return `courier.json could not be read (${e instanceof Error ? e.name : "error"})`;
}

/** courier.json's Discord addresses, read again (v12.27): every check reads them, so a pasted
 *  address works without a restart. A file that will not parse gives its problem instead. */
export function webhooksFromText(text: string): { webhooks: Record<string, string> } | { problem: string } {
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    return { webhooks: webhooksFrom(raw && typeof raw === "object" ? raw.discord_webhooks : undefined) };
  } catch (e) { return { problem: configProblem(text, e) }; }
}

/** courier.json's bot token, read again from the text (v12.30), or null when the file will not parse
 *  (the caller keeps the last good one). "" when absent or still the placeholder. */
export function botTokenFromText(text: string): string | null {
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    return botTokenFrom(raw && typeof raw === "object" ? raw.discord_bot_token : undefined);
  } catch { return null; }
}

/** courier.json with a discord_bot_token placeholder line as its last setting (v12.30), or null when
 *  it has the key already or the edit cannot be made safely. Verified like the webhook lines: the
 *  result must parse to exactly the original plus that one key. */
export function withBotTokenPlaceholder(text: string): string | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if ("discord_bot_token" in obj) return null;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const end = text.lastIndexOf("}");
  if (end < 0) return null;
  let k = end - 1;
  while (k >= 0 && /\s/.test(text[k])) k--;
  if (k < 0) return null;
  const empty = text[k] === "{";
  const out = text.slice(0, k + 1) + (empty ? "" : ",") + nl + `  "discord_bot_token": ${JSON.stringify(BOT_TOKEN_PLACEHOLDER)}` + nl + text.slice(end);
  let back: unknown;
  try { back = JSON.parse(out); } catch { return null; }
  return canonicalJson(back) === canonicalJson({ ...obj, discord_bot_token: BOT_TOKEN_PLACEHOLDER }) ? out : null;
}

/** Put the bot token's placeholder line in courier.json (v12.30), the way placeWebhookPlaceholders
 *  does: re-read just before replacing, left alone if it changed, temp file and rename. */
export function placeBotTokenPlaceholder(cfgPath: string, text: string): { added: boolean; problem: string | null } {
  const next = withBotTokenPlaceholder(text);
  if (next === null) {
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return { added: false, problem: null }; }
    if (raw && typeof raw === "object" && !Array.isArray(raw) && "discord_bot_token" in raw) return { added: false, problem: null };
    return { added: false, problem: `courier.json: the courier could not add the bot token's line. Add it by hand as the last setting: "discord_bot_token": "${BOT_TOKEN_PLACEHOLDER}"` };
  }
  const tmp = cfgPath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
  try {
    if (Deno.readTextFileSync(cfgPath) !== text) return { added: false, problem: null };
    Deno.writeTextFileSync(tmp, next, { mode: 0o600 });
    Deno.renameSync(tmp, cfgPath);
    return { added: true, problem: null };
  } catch (e) {
    try { Deno.removeSync(tmp); } catch { /* not made */ }
    return { added: false, problem: `courier.json could not be given the bot token's line (${e instanceof Error ? e.name : "error"}); add it by hand` };
  }
}

/** Key order and spacing aside, the same JSON value: for checking an edit. */
function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x);
}

/** courier.json with a placeholder line for each named destination it has no line for (v12.27),
 *  or null when nothing is missing or the edit cannot be made safely. The operator only pastes:
 *  no bracket or comma to place by hand, the mistake that stopped a courier on 1 October 2026.
 *  The edit is the smallest that works (the operator's own text kept byte for byte, the new lines
 *  inserted, the file's own line ending), and it is VERIFIED: the result must parse to exactly the
 *  original plus the new keys, or nothing is returned. A file that does not parse is never touched. */
export function withWebhookPlaceholders(text: string, names: string[]): string | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const cur = obj.discord_webhooks;
  if (cur !== undefined && (!cur || typeof cur !== "object" || Array.isArray(cur))) return null;
  const have = new Set(Object.keys((cur ?? {}) as Record<string, unknown>).map((k) => k.trim().toLowerCase()));
  const missing = [...new Set(names.map((n) => String(n).trim().toLowerCase()))].filter((n) => DISCORD_NAME_RE.test(n) && !have.has(n));
  if (!missing.length) return null;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = missing.map((n) => `    ${JSON.stringify(n)}: ${JSON.stringify(webhookPlaceholder(n))}`).join("," + nl);
  let out: string;
  if (cur === undefined) {
    // A new section, as the last setting of the file.
    const end = text.lastIndexOf("}");
    if (end < 0) return null;
    let k = end - 1;
    while (k >= 0 && /\s/.test(text[k])) k--;
    if (k < 0) return null;
    const empty = text[k] === "{";
    out = text.slice(0, k + 1) + (empty ? "" : ",") + nl + `  "discord_webhooks": {${nl}${lines}${nl}  }` + nl + text.slice(end);
  } else {
    // New lines first inside the section that is already there.
    const m = /"discord_webhooks"\s*:\s*\{/.exec(text);
    if (!m) return null;
    const at = m.index + m[0].length;
    let k = at;
    while (k < text.length && /\s/.test(text[k])) k++;
    const empty = text[k] === "}";
    out = text.slice(0, at) + nl + lines + (empty ? nl + "  " : ",") + text.slice(at);
  }
  let back: unknown;
  try { back = JSON.parse(out); } catch { return null; }
  const want = { ...obj, discord_webhooks: { ...((cur ?? {}) as Record<string, unknown>), ...Object.fromEntries(missing.map((n) => [n, webhookPlaceholder(n)])) } };
  return canonicalJson(back) === canonicalJson(want) ? out : null;
}

/** The Discord half of one poll (v12.6): connectors.json re-read every time,
 *  so switching Discord off or taking a grant away applies on the next poll
 *  without a restart. Reports metadata only (counts and file names). */
export async function discordPass(
  cfg: CourierConfig, connectorsPath: string, st: CourierState, now: Date, post: DiscordPost = discordPost,
  // v12.8: PROMPIT's test request, beside connectors.json in this folder.
  testPath: string = connectorsPath.replace(/connectors\.json$/, DISCORD_TEST_FILE),
  // v12.29: what this process may do, asked of Deno; a test hands in its own answer.
  permitted: (d: Deno.PermissionDescriptor) => boolean = (d) => { try { return Deno.permissions.querySync(d).state === "granted"; } catch { return false; } },
  // v12.30: the bot's calls to Discord; a test hands in its own.
  botCall: DiscordBotCall = discordBotCall,
  // v12.53: an image's download and its upload; a test hands in its own (absent, the real ones).
  imageIO: { fetch?: ImageFetch; upload?: DiscordUpload } = {},
): Promise<{ messages: Message[]; state: CourierState; status: Record<string, unknown> }> {
  const out: Message[] = [];
  let conn: ConnectorsFile | { error: string } | null = null;
  try { conn = parseConnectorsFile(Deno.readTextFileSync(connectorsPath)); }
  catch (e) { conn = e instanceof Deno.errors.NotFound ? null : { error: `connectors.json cannot be read: ${scrubAddresses(e instanceof Error ? e.message : String(e))}` }; }
  const next: CourierState = { ...st };
  const connErr = conn && "error" in conn ? conn.error : null;
  if (connErr && connErr !== st.connectors_error) out.push({ title: "Connectors off: connectors.json is not usable", message: `${connErr}\nNothing goes to Discord until this clears. Apply the Connectors settings again in PROMPIT's DEPLOY panel.`, priority: 6 });
  next.connectors_error = connErr;
  let day = st.discord ?? freshDiscordDay();
  const webhooks = cfg.discord_webhooks ?? {};
  const q = permitted;
  const unreadable: string[] = [];
  const net = q({ name: "net", host: "discord.com:443" });
  // v12.53: images in from Discord come from its CDN, which is on this process's run line only while the operator has
  // images on for a channel the bot reads into a Prop (PROMPIT generates the line). A courier started before the switch
  // may not reach it: nothing is fetched until it is restarted, and the status says a restart is needed.
  const wantsImages = !!(conn && !("error" in conn) && conn.discord.enabled && conn.discord.images === true
    && conn.discord.destinations.some((x) => x.kind === "bot" && (x.read?.mode === "butler" || x.read?.mode === "hall")));
  // An issue desk's Screenshots switch needs the same host, and only that desk takes pictures by it: the connector-wide
  // Images switch and this one never turn each other on.
  const wantsShots = !!(conn && !("error" in conn) && conn.discord.enabled
    && conn.discord.destinations.some((x) => x.kind === "bot" && x.read?.mode === "issues" && x.read.screenshots === true));
  // Files in: a Prop channel's or a hall's text files come from the same host, under the Files switch.
  const wantsFilesIn = !!(conn && !("error" in conn) && conn.discord.enabled && conn.discord.files === true
    && conn.discord.destinations.some((x) => x.kind === "bot" && (x.read?.mode === "butler" || x.read?.mode === "hall")));
  const imagesNet = wantsImages || wantsShots || wantsFilesIn ? q({ name: "net", host: `${DISCORD_IMAGE_HOST}:443` }) : true;
  // v12.29: held messages are not silent. Before, each one failed and paged "NOT sent"; now they wait,
  // and the phone hears once that they wait, as a broken connectors.json pages once.
  const waiting = !!(conn && !("error" in conn) && conn.discord.enabled && conn.discord.destinations.length > 0 && !net);
  if (waiting && !st.discord_net_wait) out.push({ title: "Discord: waiting for a courier restart", message: "Discord is on, but this courier started before that and may not reach discord.com yet. Approved messages stay in their outbox, untouched, until the courier is restarted; then they go.", priority: 6 });
  next.discord_net_wait = waiting;
  const token = cfg.discord_bot_token ?? "";
  const bot = { token, call: botCall };
  const here = connectorsPath.replace(/connectors\.json$/, "");
  const reads: Record<string, DiscordReadState> = {};
  // v12.34: last pass's read states, which a support reply to a question taken privately is routed by;
  // the replies below may open a conversation again, and the read below starts from what they left.
  const readsPrev: Record<string, DiscordReadState> = { ...(st.discord_read ?? {}) };
  if (conn && !("error" in conn)) {
    for (const r of conn.routes) {
      if (!q({ name: "read", path: r.outbox }) || !q({ name: "write", path: r.outbox })) { unreadable.push(r.project); continue; }
      // v12.29: a courier started before Discord was switched on may not reach discord.com, so every
      // post would fail, and each approved message was claimed and filed as failed: lost. The outbox
      // is left exactly as it is instead; the report says a restart is needed (restart_needed), and
      // the messages go after it.
      if (!net) continue;
      const d = await deliverDiscord(r, conn, webhooks, day, now, post, bot, { dir: here, upload: imageIO.upload });
      day = d.day;
      if (d.sent.length) out.push({ title: `Discord: sent from ${r.project}`, message: `${d.sent.length} message(s): ${d.sent.join(", ")}`, priority: 3 });
      for (const f of d.failed) out.push({ title: `Discord: NOT sent from ${r.project}`, message: `${f.name}: ${f.why.slice(0, 160)}`, priority: 6 });
      for (const s of d.stuck) out.push({ title: `Discord: needs a look (${r.project})`, message: `${s.name}: ${s.why.slice(0, 200)}`, priority: 6 });
      if (d.blocked) out.push({ title: `Discord: outbox cannot be read (${r.project})`, message: `${d.blocked}\nNothing from this outbox goes to Discord until this clears.`, priority: 6 });
    }
    // v12.30: support replies PROMPIT filed in this folder's support-out/. Sent ones are not paged
    // (a support channel is busy); PROMPIT records each in the project's audit log.
    if (net && conn.discord.enabled && conn.discord.destinations.some((x) => x.read?.mode === "support")) {
      const s = await deliverSupportReplies(here + SUPPORT_OUT_DIR, conn, token, day, now, botCall, readsPrev);
      day = s.day;
      for (const f of s.failed) out.push({ title: "Discord: support reply NOT sent", message: `${f.name}: ${f.why.slice(0, 160)}`, priority: 6 });
      for (const x of s.stuck) out.push({ title: "Discord: support reply needs a look", message: `${x.name}: ${x.why.slice(0, 200)}`, priority: 6 });
    }
    // v12.44: PROMPIT's answers to hall commands, from this folder's hall-out/. Sent ones are not paged (the hall shows them);
    // PROMPIT records each in the default Prop's audit log.
    if (net && conn.discord.enabled && conn.discord.destinations.some((x) => x.read?.mode === "hall")) {
      const h = await deliverHallAnswers(here + HALL_OUT_DIR, conn, token, day, now, botCall);
      day = h.day;
      for (const f of h.failed) out.push({ title: "Discord: answer to a command NOT sent", message: `${f.name}: ${f.why.slice(0, 160)}`, priority: 5 });
      for (const x of h.stuck) out.push({ title: "Discord: answer to a command needs a look", message: `${x.name}: ${x.why.slice(0, 200)}`, priority: 6 });
    }
    // Prop: Set a reminder when asked: the reminders PROMPIT filed in this folder's hall-out/ (rem-*.json), to the channel each
    // was asked in, pinging only its asker. PROMPIT records each in the Prop's audit log.
    if (net && conn.discord.enabled && conn.discord.destinations.some((x) => x.read?.mode === "hall" || x.read?.mode === "butler")) {
      const m = await deliverDiscordReminders(here + HALL_OUT_DIR, conn, token, day, now, botCall);
      day = m.day;
      for (const f of m.failed) out.push({ title: "Discord: reminder NOT sent", message: `${f.name}: ${f.why.slice(0, 160)}`, priority: 5 });
    }
    // An issue desk's receipts, from this folder's issues-out/. Sent ones are not paged (the desk shows them); a receipt's ID is
    // remembered against its ticket in the read state the read below starts from.
    if (net && conn.discord.enabled && conn.discord.destinations.some((x) => x.read?.mode === "issues")) {
      const k = await deliverIssueReceipts(here + ISSUES_OUT_DIR, conn, token, day, now, botCall, readsPrev);
      day = k.day;
      for (const f of k.failed) out.push({ title: "Discord: ticket receipt NOT sent", message: `${f.name}: ${f.why.slice(0, 160)}`, priority: 5 });
      for (const x of k.stuck) out.push({ title: "Discord: ticket receipt needs a look", message: `${x.name}: ${x.why.slice(0, 200)}`, priority: 6 });
    }
    // v12.30: the channels the bot reads. With Discord off nothing is read and no cursor is kept, so
    // switching it on again starts from that moment.
    for (const x of conn.discord.enabled ? conn.discord.destinations : []) {
      if (x.kind !== "bot" || !x.read || !x.channel) continue;
      // v12.39: a channel read for the first time is placed by Discord, not by this machine's clock (readChannel).
      const prev = readsPrev[x.channel] ?? { ...freshReadState(x.name, now), unplaced: true };
      // v12.44: a hall's messages wait in this folder's hall-in/ for PROMPIT to route them (no project folder is written).
      // An issue desk's tickets wait in this folder's issues-in/, as a support channel's questions wait in support-in/.
      const dir = x.read.mode === "butler" ? x.read.inbox ?? "" : x.read.mode === "hall" ? here + HALL_IN_DIR : x.read.mode === "issues" ? here + ISSUES_IN_DIR : here + SUPPORT_IN_DIR;
      if (x.read.mode === "butler" && (!dir || !q({ name: "read", path: dir }) || !q({ name: "write", path: dir }))) {
        unreadable.push(`${x.read.project} (inbox/discord)`);
        reads[x.channel] = prev;
        continue;
      }
      if (!net) { reads[x.channel] = prev; continue; }
      // v12.53: images only when the operator switched them on and this process may reach the host they come from.
      // v12.70: and receipts only with this courier's own copy of the progress switch.
      const imgOn = (x.read.mode === "issues" ? x.read.screenshots === true : wantsImages) && imagesNet;
      // Files in: only where readChannel takes them (a Prop channel or a hall), with the host reachable.
      const filesOn = x.read.mode !== "issues" && wantsFilesIn && imagesNet;
      const r = await readChannel(x, token, prev, now, dir, botCall, { on: imgOn, files: filesOn, fetch: imageIO.fetch }, conn.discord.progress === true);
      reads[x.channel] = r.rs;
      if (r.rs.failing && r.rs.failing !== prev.failing) out.push({ title: `Discord: cannot read ${x.name}`, message: `${r.rs.failing}\nNothing from this channel reaches ${x.read.project} until this clears.`, priority: 6 });
      else if (!r.rs.failing && prev.failing) out.push({ title: `Discord: reading ${x.name} again`, message: "The problem has cleared; new messages are read again.", priority: 3 });
      if (x.read.mode === "butler" && r.written.length) out.push({ title: `Discord: ${r.written.length} new for ${x.read.project}`, message: `In inbox/discord: ${r.written.join(", ")}`, priority: 3 });
      if (x.read.mode === "hall" && r.written.length) out.push({ title: `Discord: ${r.written.length} new in the hall ${x.name}`, message: `For PROMPIT to route: ${r.written.join(", ")}`, priority: 3 });
      // v12.34: a support channel answered in private that cannot take questions down from the channel; an issue desk taking
      // tickets in private, likewise.
      const desk = x.read.mode === "issues";
      if (r.rs.delete_problem && r.rs.delete_problem !== prev.delete_problem) out.push({ title: `Discord: ${desk ? "tickets" : "questions"} stay visible in ${x.name}`, message: `${r.rs.delete_problem}\n${desk ? "Their receipts and notes still go to direct messages." : "They are still answered in private."}`, priority: 6 });
    }
  }
  // A connectors.json that cannot be used for a poll (a hand edit, a scanner holding it) keeps every
  // channel's place: dropping it would restart reading at "now" and lose what was asked meanwhile.
  // Discord switched off, or no file at all, is reading switched off, and starts fresh next time.
  next.discord_read = conn && "error" in conn ? readsPrev : reads;
  // v12.70: the status lines, after the reads (a line may answer a message read this very pass). Switched off, or
  // Discord off, each waiting file is removed unsent; without the network they wait.
  if (conn && !("error" in conn) && net) next.discord_status = await deliverDiscordStatus(here, conn, token, st.discord_status, reads, now, botCall);
  // v12.8: the operator's test, after the real work, under the same rules. Its result is what
  // DEPLOY shows; no phone message, since the operator is looking at the panel that asked.
  let test = st.discord_test ?? null;
  if (testPath !== connectorsPath && conn && !("error" in conn)) {
    const t = await discordTestPass(testPath, conn, webhooks, day, now, net, post, bot);
    day = t.day;
    if (t.test) test = t.test;
  }
  // Periodic Discord bot security self-audit (unexpected servers / Public Bot check), after reads and tests.
  let botAudit: DiscordBotAudit | null = null;
  if (conn && !("error" in conn) && net) {
    botAudit = await auditDiscordBot(conn, token, reads, now, botCall);
    if (botAudit && typeof botAudit.extra_guilds === "number") {
      if (botAudit.extra_guilds > 0 && !st.discord_guild_alert) {
        next.discord_guild_alert = true;
        out.push({ title: "Discord bot is in an unexpected server", message: `Your Discord bot is in ${botAudit.extra_guilds} server(s) that none of your configured channels belong to. Switch OFF Public Bot in the Discord Developer Portal, remove the bot from unknown servers, and reset its token if unexpected.`, priority: 8 });
      } else if (botAudit.extra_guilds === 0) {
        next.discord_guild_alert = false;
      }
    }
  }
  next.discord = day;
  next.discord_test = test;
  const status = discordStatus(conn, webhooks, day, { net, unreadable, imagesNet }, test, { token, reads, ...(next.discord_status ? { status: next.discord_status } : {}), ...(botAudit ? { audit: botAudit } : {}) });
  return { messages: out, state: next, status };
}

/** v12.70: the wait between passes. While Discord is on and the bot reads a channel, FAST_READ_SECONDS (or poll_seconds, if
 *  that is shorter): a message waited up to poll_seconds to be read, 12 seconds on average at the default 15 (measured on
 *  22 and 23 October 2026). Otherwise poll_seconds, as before. Mail and Email keep poll_seconds whatever this is (main). */
export const FAST_READ_SECONDS = 5;
export function passIntervalMs(pollSeconds: number, conn: ConnectorsFile | { error: string } | null, botToken: string): number {
  const reads = !!conn && !("error" in conn) && conn.discord.enabled && !botReady(botToken) && conn.discord.destinations.some((d) => d.kind === "bot" && !!d.read);
  return (reads ? Math.min(pollSeconds, FAST_READ_SECONDS) : pollSeconds) * 1000;
}

/** The routes whose retired inbox was said this run (v12.69, S11): once per start, never every poll. */
const inboxRetiredSaid = new Set<string>();

/** The mail half of one poll: the outbox out, per route. Reports
 *  metadata (counts and file names, never content) for Gotify. v12.69 (S11): the inbox half is retired. v12.69 (S20): each
 *  route's mail without approval is counted against LEGACY_AUTO_DAILY_MAX a day, in the courier's state (`la`). */
export async function mailPass(cfg: CourierConfig, la?: CourierState["legacy_auto"], now = new Date()): Promise<{ messages: Message[]; legacy_auto: NonNullable<CourierState["legacy_auto"]> }> {
  const out: Message[] = [];
  const day = localDay(now);
  const auto = la && la.day === day ? { day, counts: { ...la.counts }, said: [...la.said] } : { day, counts: {} as Record<string, number>, said: [] as string[] };
  for (const r of cfg.routes ?? []) {
    if (r.outbox && cfg.smtp) {
      const used = auto.counts[r.outbox] ?? 0;
      const d = await deliverOutbox({ outbox: r.outbox, allow_to: r.allow_to ?? [], auto_approve_to: r.auto_approve_to, auto_left: LEGACY_AUTO_DAILY_MAX - used }, cfg.smtp);
      if (d.auto) auto.counts[r.outbox] = used + d.auto;
      if (d.held && !auto.said.includes(r.outbox)) {
        auto.said.push(r.outbox);
        out.push({ title: `Mail waits for approval (${r.project})`, message: `Today's ${LEGACY_AUTO_DAILY_MAX} sends without approval went out already; the rest waits in OUTBOX until you approve it or tomorrow.`, priority: 5 });
      }
      if (d.sent.length) out.push({ title: `Mail sent from ${r.project}`, message: `${d.sent.length} message(s) delivered: ${d.sent.join(", ")}`, priority: 4 });
      for (const f of d.failed) out.push({ title: `Mail NOT sent from ${r.project}`, message: `${f.name}: ${f.why.slice(0, 140)}`, priority: 6 });
      // #12: this one left the machine -- never worded like the failures above.
      for (const s of d.stuck) out.push({ title: `Mail sent but not filed (${r.project})`, message: `It WAS delivered, but its receipt could not be filed. ${s.name}: ${s.why.slice(0, 200)}`, priority: 6 });
      // #13: a folder the courier could not even LIST, not one that is simply empty.
      if (d.blocked) out.push({ title: `Outbox cannot be read (${r.project})`, message: `${d.blocked}\nNothing from this outbox is sent until this clears. Check that the courier's --allow-read covers it.`, priority: 6 });
    }
    // v12.69 (S11): the hand-written inbox route is retired. It took a sender from the From line alone, which anyone can
    // write; mail in comes through Email, which takes a sender only on Gmail's own verdict (gmailSenderProven). Said
    // once a start, so nobody waits for mail that no longer comes. The route's code is in archive/retired/.
    if (r.inbox && !inboxRetiredSaid.has(r.project)) {
      inboxRetiredSaid.add(r.project);
      out.push({ title: `Mail in is no longer read for ${r.project}`, message: "courier.json's hand-written inbox route was retired in v12.69: it trusted the From line alone. Turn on Email in PROMPIT's DEPLOY, which checks Gmail's sender verdict.", priority: 5 });
    }
  }
  return { messages: out, legacy_auto: auto };
}

/** The courier's report, courier.status.json, through a temp file and a rename (v12.27: one helper,
 *  used at start-up too). What it holds is metadata: never an address, a token or a file's text. */
function writeStatus(statusPath: string, report: Record<string, unknown>): void {
  const tmp = statusPath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
  try {
    Deno.writeTextFileSync(tmp, JSON.stringify(report, null, 2));
    Deno.renameSync(tmp, statusPath);
  } catch (e) {
    try { Deno.removeSync(tmp); } catch { /* not made */ }
    console.error(`[courier] could not write its report: ${e instanceof Error ? e.name : "error"}`);
  }
}

/** Put a placeholder line in courier.json for each destination it lacks (v12.27). Reads the file
 *  again just before replacing it and gives up if it changed (the operator may be saving it), so
 *  a paste is never overwritten; the new file goes in through a temp file (owner-only where the
 *  system has modes) and a rename, and a temp file left by a failure is removed. */
export function placeWebhookPlaceholders(cfgPath: string, text: string, names: string[]): { added: string[]; problem: string | null } {
  const next = withWebhookPlaceholders(text, names);
  if (next === null) {
    // v12.29 (the bug sweep): nothing to add, or an edit the courier will not risk. The second was
    // silent, and the destination read "missing" for ever while DEPLOY promised the line; now it
    // is said, with the line to add by hand. Nicknames only: never anything else from the file.
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return { added: [], problem: null }; }
    const cur = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).discord_webhooks : undefined;
    const plain = !!cur && typeof cur === "object" && !Array.isArray(cur);
    const have = new Set(plain ? Object.keys(cur as Record<string, unknown>).map((k) => k.trim().toLowerCase()) : []);
    const missing = [...new Set(names.map((n) => String(n).trim().toLowerCase()))].filter((n) => DISCORD_NAME_RE.test(n) && !have.has(n));
    if (!missing.length) return { added: [], problem: null };
    const why = cur !== undefined && !plain ? "discord_webhooks is not a { } section" : "the edit could not be checked (is discord_webhooks written twice?)";
    return { added: [], problem: `courier.json: the courier could not add a line for ${missing.join(", ")} because ${why}. Add it inside discord_webhooks by hand: "${missing[0]}": "${webhookPlaceholder(missing[0])}"` };
  }
  // withWebhookPlaceholders gives text only for a file that parses to an object.
  const cur = (JSON.parse(text) as Record<string, unknown>).discord_webhooks as Record<string, unknown> | undefined;
  const have = new Set(Object.keys(cur ?? {}).map((k) => k.trim().toLowerCase()));
  const added = [...new Set(names.map((n) => String(n).trim().toLowerCase()))].filter((n) => DISCORD_NAME_RE.test(n) && !have.has(n));
  const tmp = cfgPath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
  try {
    if (Deno.readTextFileSync(cfgPath) !== text) return { added: [], problem: null };
    Deno.writeTextFileSync(tmp, next, { mode: 0o600 });
    Deno.renameSync(tmp, cfgPath);
    return { added, problem: null };
  } catch (e) {
    try { Deno.removeSync(tmp); } catch { /* not made */ }
    return { added: [], problem: `courier.json could not be given its Discord lines (${e instanceof Error ? e.name : "error"}); add them by hand` };
  }
}

/** The courier's own folder from its module URL, as a path ending in "/" (v12.29). A URL's pathname
 *  keeps its percent-encoding, so a folder with a space or an accent in its path (a Windows user named
 *  "Jane Doe") became ".../Jane%20Doe/...", a folder that does not exist: the courier could not read
 *  its config or write its report, and DEPLOY never heard from it. Measured on Deno 2.9.7. */
export function courierHere(moduleUrl: string): string {
  return decodeURIComponent(new URL(".", moduleUrl).pathname).replace(/^\/([A-Za-z]:)/, "$1");
}

/** The courier's code files (v12.29), the same list as PROMPIT's COURIER_CODE_FILES. */
export const COURIER_CODE_FILES = ["courier.ts", "discord.ts", "outbox.ts", "setup.ts", "telegram.ts", "email.ts", "images.ts", "slack.ts", "office.ts"];

/* ---- v12.75: a connector reset, asked for by PROMPIT ----
 * RESET in a connector's window in PROMPIT's DEPLOY turns the connector off, rewrites connectors.json and this courier's run
 * line, moves what was waiting aside, and leaves a file here naming the connector and nothing else. What only the courier
 * may do is done here: forget what it kept for that connector, and put the connector's secrets in courier.json back to their
 * PASTE- placeholders (PROMPIT never reads that file). Then the file is taken away. */

/** The file PROMPIT writes here to ask for a reset: this, the connector, ".json" (prompit_deploy.ts; pinned by a test). */
export const CONNECTOR_RESET_PREFIX = "connector-reset-";
export const RESET_CONNECTORS = ["discord", "telegram", "email", "slack"] as const;
export type ResetConnector = typeof RESET_CONNECTORS[number];

/** The resets asked for in `dir` (ending in "/"): a plain file named for its connector, whatever it holds. */
export function resetRequests(dir: string): ResetConnector[] {
  return RESET_CONNECTORS.filter((c) => { try { return Deno.lstatSync(`${dir}${CONNECTOR_RESET_PREFIX}${c}.json`).isFile; } catch { return false; } });
}

/** What the courier forgets of one connector at a reset. The day's counts stay, so a reset never lends a fresh daily
 *  allowance, and so does every record that keeps one message from being answered or taken twice. Discord: the channels'
 *  reading (each starts again from the moment it is next read, never from older history), the last test, and the waits. */
export function forgetConnector(st: CourierState, c: ResetConnector): CourierState {
  if (c === "telegram") return st.telegram ? { ...st, telegram: forgetTelegramBot(st.telegram) } : st;
  if (c === "slack") return st.slack ? { ...st, slack: forgetSlackWorkspace(st.slack) } : st;
  if (c === "email") return st.email ? { ...st, email: forgetEmailAccount(st.email) } : st;
  const { discord_read: _read, discord_test: _test, discord_net_wait: _wait, discord_guild_alert: _ga, ...rest } = st;
  return { ...rest, ...(st.discord ? { discord: { ...st.discord, last_ok: null, last_error: null, retry_at: null, retries: {} } } : {}) };
}

/** courier.json's text with one connector's secrets back to their PASTE- placeholders: `text` null when nothing had to
 *  change, `problem` when the edit could not be made safely (each edit is verified, as every edit of this file is). Only a
 *  line that is there is changed; none is added, and Gotify's token is never touched. */
export function withConnectorPlaceholders(text: string, c: ResetConnector): { text: string | null; problem: string | null } {
  let raw: Record<string, unknown>;
  try {
    const o = JSON.parse(text);
    if (!o || typeof o !== "object" || Array.isArray(o)) return { text: null, problem: "courier.json is not a settings object" };
    raw = o as Record<string, unknown>;
  } catch { return { text: null, problem: "courier.json does not parse" }; }
  const edits: { path: [string] | [string, string]; value: string }[] = [];
  const set = (key: string, value: string) => { if (typeof raw[key] === "string" && raw[key] !== value) edits.push({ path: [key], value }); };
  if (c === "telegram") set("telegram_bot_token", TELEGRAM_TOKEN_PLACEHOLDER);
  if (c === "slack") set("slack_bot_token", SLACK_TOKEN_PLACEHOLDER);
  if (c === "email") set("email_password", EMAIL_PASSWORD_PLACEHOLDER);
  if (c === "discord") {
    set("discord_bot_token", BOT_TOKEN_PLACEHOLDER);
    const w = raw.discord_webhooks;
    if (w && typeof w === "object" && !Array.isArray(w)) {
      for (const [name, v] of Object.entries(w as Record<string, unknown>)) {
        if (typeof v === "string" && DISCORD_NAME_RE.test(name) && v !== webhookPlaceholder(name)) edits.push({ path: ["discord_webhooks", name], value: webhookPlaceholder(name) });
      }
    }
  }
  if (!edits.length) return { text: null, problem: null };
  // A key written twice parses to its last value, so the verified edit changes only that one and the first stays in the
  // text: refused, never reported as done.
  const lines = (key: string) => text.split(JSON.stringify(key)).slice(1).filter((after) => /^\s*:/.test(after)).length;
  if (edits.some((e) => lines(e.path[e.path.length - 1]) > 1)) return { text: null, problem: `courier.json names a ${c} secret more than once, so it was not changed: put the PASTE- text back by hand` };
  let t = text;
  for (const e of edits) {
    const n = withSecret(t, e.path, e.value);
    if (n === null) return { text: null, problem: `courier.json could not be changed safely, so its ${c} secret is still in it: put the PASTE- text back by hand` };
    t = n;
  }
  return { text: t, problem: null };
}

/** A digest of the code in `dir` (ending in "/"), or null if a file is missing (v12.29): the same one
 *  PROMPIT's DEPLOY computes over its own courier/ (courierCodeSha in prompit_deploy.ts). The courier
 *  takes it once at start and reports it, so DEPLOY can tell whether the RUNNING courier is current,
 *  not only the files on disk. */
export async function courierCodeSha(dir: string): Promise<string | null> {
  const parts: string[] = [];
  for (const f of COURIER_CODE_FILES) {
    try { parts.push(f + "\n" + await sha256Hex(Deno.readTextFileSync(dir + f))); } catch { return null; }
  }
  return await sha256Hex(parts.join("\n"));
}

/** The courier's loop (exported in v12.30 so a test rig can start the real loop with the network
 *  pointed at a stand-in; run as a program, it starts below exactly as before). */
export async function main(): Promise<void> {
  const here = courierHere(import.meta.url);
  const cfgPath = Deno.args[0] ?? here + "courier.json";
  const statePath = here + "courier.state.json";
  const statusPath = here + "courier.status.json";
  const codeSha = await courierCodeSha(here);
  let cfg: CourierConfig;
  try { cfg = loadConfig(cfgPath); }
  catch (e) {
    // v12.27: a courier.json it cannot use is said in its report, where DEPLOY shows it, with the
    // line and never the text, then the courier stops as before.
    let text: string | null = null;
    try { text = Deno.readTextFileSync(cfgPath); } catch { /* configProblem names it */ }
    const problem = configProblem(text, e);
    writeStatus(statusPath, { at: new Date().toISOString(), code_sha: codeSha, startup_error: problem });
    throw new Error(problem);
  }
  let state = freshState();
  try { state = { ...state, ...JSON.parse(Deno.readTextFileSync(statePath)) }; } catch { /* first run */ }
  console.log(`[courier] watching ${cfg.alerts}, delivering to ${cfg.gotify_url}, every ${cfg.poll_seconds}s, detail ${cfg.include_detail ? "ON" : "off"}`);
  await deliver(cfg, { title: "Courier started", message: `Watching for alerts after #${state.last_seq}.`, priority: 2 });
  // v12.50: the last Telegram token that could be read: a courier.json that does not parse keeps it, as for Discord's.
  let tgToken = "";
  // The last Slack token that could be read, likewise.
  let slToken = "";
  // v12.50: and the last app password for Email, likewise.
  let emPassword = "";
  // v12.50 (scope-1250-hardening A4): a sign-in Gmail refused, in memory only (never written): Email waits 30 minutes or
  // until the password changes before trying again, so a wrong password cannot lock the account by retrying all day.
  const emMemo: EmailMemo = {};
  // Temp file then rename (v11.22): a direct write interrupted mid-way
  // left a state file of zero bytes on the operator's machine. The
  // reader tolerated it as a first run, but the sequence and the chain
  // head it held were gone with it. v12.50: one function, called after the alerts and after each connector.
  const saveState = (st: CourierState) => {
    try {
      const tmp = statePath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
      Deno.writeTextFileSync(tmp, JSON.stringify(st, null, 2));
      Deno.renameSync(tmp, statePath);
    } catch (e) { console.error(`[courier] could not save state: ${e}`); }
  };
  // v12.70: passes come every FAST_READ_SECONDS while the bot reads a Discord channel (passIntervalMs); the mail and Email
  // keep poll_seconds whatever that is (`slow`), so a mailbox is asked no more often than before, and Email's last report
  // stands in the passes between. `tgWoke` is the Telegram update the last wait ended on (telegramWait).
  let slowAt = 0;
  let lastEmStatus: Record<string, unknown> | null = null;
  let tgWoke: number | null = null;
  // v12.75: the resets done since this courier started, by connector, for courier.status.json (DEPLOY shows them).
  const resetsDone: Record<string, { at: string; problem?: string }> = {};
  // Audit M6.3: Discord's last report, kept for the status file written before Discord's pass of each poll.
  let lastDiscordStatus: Record<string, unknown> | null = null;
  for (;;) {
    const slow = Date.now() - slowAt >= cfg.poll_seconds * 1000 - 1_000;
    if (slow) slowAt = Date.now();
    let raw: string[] = [];
    // #13: NotFound ("not written yet") is normal silence; anything else
    // (a permission problem, most often) is a misconfiguration and must
    // not read the same way.
    let alertsErr: string | null = null;
    try { raw = Deno.readTextFileSync(cfg.alerts).split(/\r?\n/); }
    catch (e) { if (!(e instanceof Deno.errors.NotFound)) alertsErr = e instanceof Error ? e.message : String(e); }
    const blockedAlert = alertsBlockedMessage(state, alertsErr);
    state = blockedAlert.state;
    // Audit wave B (M6.5): a log gone or emptied after alerts were delivered.
    const missingAlert = alertsMissingMessage(state, alertsErr ? "unknown" : raw.some((l) => l.trim()) ? "present" : "missing");
    state = missingAlert.state;
    // Audit wave B (M2): alerts rotated into alerts.jsonl.1 before this courier read them are read from there first, so
    // they reach the phone and the chain is checked across the two files. The read grant covers the whole folder.
    if (!alertsErr && needsRotatedCatchUp(raw, state)) {
      try { raw = [...Deno.readTextFileSync(cfg.alerts + ".1").split(/\r?\n/), ...raw]; }
      catch { /* no rotated file: the gap is said, as before */ }
    }
    const a = await processLines(raw, state, cfg);
    if (missingAlert.message) a.messages.unshift(missingAlert.message);   // first among the alerts' own messages (M6.5)
    const b = scheduledMessages(a.state, cfg, new Date());
    state = b.state;
    // v12.27: courier.json's Discord addresses are read again on every check, so a pasted address
    // works without a restart. A file that will not parse keeps the last good addresses, and its
    // problem (a line number, never its text) goes in the report.
    let cfgText: string | null = null;
    let cfgIssue: string | null = null;
    try { cfgText = Deno.readTextFileSync(cfgPath); } catch (e) { cfgIssue = configProblem(null, e); }
    // v12.75: a reset PROMPIT asked for, before any connector runs this pass (each writes its own state back). Forgotten,
    // the secret put back to its placeholder, saved, and only then the request taken away: a courier stopped half-way
    // does it all again, which changes nothing the second time.
    for (const c of resetRequests(here)) {
      state = forgetConnector(state, c);
      if (c === "telegram") { tgToken = ""; forgetTelegramAudit(); }
      if (c === "discord") forgetDiscordAudit();
      if (c === "slack") slToken = "";
      if (c === "email") { emPassword = ""; delete emMemo.refused; lastEmStatus = null; }
      let problem: string | null = cfgText === null ? "courier.json could not be read, so its secret was left as it is" : null;
      let again = false;
      if (cfgText !== null) {
        const r = withConnectorPlaceholders(cfgText, c);
        problem = r.problem;
        if (r.text !== null) {
          const tmp = cfgPath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
          try {
            if (Deno.readTextFileSync(cfgPath) !== cfgText) again = true;
            else {
              Deno.writeTextFileSync(tmp, r.text, { mode: 0o600 });
              Deno.renameSync(tmp, cfgPath);
              cfgText = r.text;
            }
          } catch (e) {
            try { Deno.removeSync(tmp); } catch { /* not made */ }
            problem = `courier.json could not be written (${e instanceof Error ? e.name : "error"})`;
          }
        }
      }
      saveState(state);
      // A file that changed under the edit is asked again next pass; anything else is done, said, and taken away.
      if (again) continue;
      try { Deno.removeSync(`${here}${CONNECTOR_RESET_PREFIX}${c}.json`); } catch { /* taken next pass */ }
      resetsDone[c] = { at: new Date().toISOString(), ...(problem ? { problem } : {}) };
      console.log(`[courier] ${c} reset, as PROMPIT asked: what was kept for it is forgotten${problem ? `; ${problem}` : ", and its secret in courier.json is back to its PASTE- text"}`);
    }
    if (cfgText !== null) {
      const w = webhooksFromText(cfgText);
      if ("webhooks" in w) cfg = { ...cfg, discord_webhooks: w.webhooks, discord_bot_token: botTokenFromText(cfgText) ?? cfg.discord_bot_token }; else cfgIssue = w.problem;
    }
    // v12.50: what Telegram and Email report goes into the one status Discord's pass writes below.
    let tgStatus: Record<string, unknown> | null = null;
    let slStatus: Record<string, unknown> | null = null;
    let emStatus: Record<string, unknown> | null = null;
    // Audit M6.3: whether Discord's pass wrote this poll's status file. Until it does, each save writes it (after the
    // alerts went to Gotify, and after each connector), so a connector that is slow, stuck or failing before Discord
    // never leaves PROMPIT reading an old report.
    let discordWrote = false;
    // v12.50 (scope-1250-hardening A3, B10): the connectors, each in its own try, in this order. passInOrder sends the
    // alerts to the phone BEFORE any of them runs and saves the state at once, then saves it again after each one, so a
    // connector that is slow or stuck holds neither the one alarm that leaves the machine nor what was already read.
    const connectors: (() => Promise<Message[]>)[] = [
      async () => {
        if (!slow) return [];
        try {
          const m = await mailPass(cfg, state.legacy_auto);
          state = { ...state, legacy_auto: m.legacy_auto };
          return m.messages;
        } catch (e) { console.error(`[courier] mail pass: ${e instanceof Error ? e.message : String(e)}`); return []; }
      },
      // v12.50: Telegram, before Discord: a connector that fails never stops the alerts, the mail or Discord.
      async () => {
        try {
          tgToken = telegramTokenFromText(cfgText) ?? tgToken;
          const settings = telegramSettingsFrom(here + "connectors.json");
          const t = await telegramPass(here, settings, tgToken, state.telegram, new Date());
          state = { ...state, telegram: t.state };
          tgStatus = t.status;
          if (t.status.bot_changed) console.log("[courier] telegram: the token is another bot's, so what was kept for the old bot is forgotten");
          // The token's line, once Telegram is on and courier.json has none: only typing it in is left. Written only when
          // the edit verifies and the file did not change while it was made.
          if (settings && cfgText !== null && !cfgIssue) {
            let fresh: string | null = null;
            try { fresh = Deno.readTextFileSync(cfgPath); } catch { /* said next poll */ }
            const next = fresh !== null ? withTelegramTokenPlaceholder(fresh) : null;
            if (next !== null) {
              const tmp = cfgPath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
              try {
                if (Deno.readTextFileSync(cfgPath) === fresh) {
                  Deno.writeTextFileSync(tmp, next, { mode: 0o600 });
                  Deno.renameSync(tmp, cfgPath);
                  tgStatus = { ...tgStatus, token_line_added: true };
                  console.log("[courier] added the telegram_bot_token line to courier.json: enter the bot's token in PROMPIT's DEPLOY");
                }
              } catch { try { Deno.removeSync(tmp); } catch { /* not made */ } }
            }
          }
          return t.messages;
        } catch (e) { console.error(`[courier] telegram pass: ${e instanceof Error ? e.name : "error"}`); return []; }
      },
      // Slack, after Telegram and in its own try, the same way.
      async () => {
        try {
          slToken = slackTokenFromText(cfgText) ?? slToken;
          const settings = slackSettingsFrom(here + "connectors.json");
          const s = await slackPass(here, settings, slToken, state.slack, new Date());
          state = { ...state, slack: s.state };
          slStatus = s.status;
          if (s.status.team_changed) console.log("[courier] slack: the token is another workspace's or app's, so what was kept for the old one is forgotten");
          if (settings && cfgText !== null && !cfgIssue) {
            let fresh: string | null = null;
            try { fresh = Deno.readTextFileSync(cfgPath); } catch { /* said next poll */ }
            const next = fresh !== null ? withSlackTokenPlaceholder(fresh) : null;
            if (next !== null) {
              const tmp = cfgPath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
              try {
                if (Deno.readTextFileSync(cfgPath) === fresh) {
                  Deno.writeTextFileSync(tmp, next, { mode: 0o600 });
                  Deno.renameSync(tmp, cfgPath);
                  slStatus = { ...slStatus, token_line_added: true };
                  console.log("[courier] added the slack_bot_token line to courier.json: enter the app's bot token in PROMPIT's DEPLOY");
                }
              } catch { try { Deno.removeSync(tmp); } catch { /* not made */ } }
            }
          }
          return s.messages;
        } catch (e) { console.error(`[courier] slack pass: ${e instanceof Error ? e.name : "error"}`); return []; }
      },
      // v12.50: Email, in its own try too. The legacy imap/routes in courier.json are handed in by account and folder only,
      // so the connector never reads a mailbox they read, nor sends from an outbox they serve.
      async () => {
        if (!slow) { emStatus = lastEmStatus; return []; }
        try {
          emPassword = emailPasswordFromText(cfgText) ?? emPassword;
          // v12.75 (review g5 C4): and whether the file could be used at all (told through the memo), so Email OFF forgets the
          // mailbox place and an unusable file does not.
          const { settings, usable } = emailSettingsRead(here + "connectors.json");
          emMemo.connectors_unusable = !usable;
          // v12.69 (S11): nothing reads courier.json's imap account any more, so Email is not kept off it.
          const legacy = { imapUser: null, routeOutboxes: (cfg.routes ?? []).map((r) => r.outbox ?? "").filter(Boolean), routeProjects: (cfg.routes ?? []).map((r) => r.project), inboxRetired: (cfg.routes ?? []).filter((r) => !!r.inbox).map((r) => r.project) };
          const e = await emailPass(here, settings, emPassword, state.email, new Date(), legacy, realEmailIO, undefined, emMemo);
          state = { ...state, email: e.state };
          emStatus = e.status;
          if (e.status.account_changed) console.log("[courier] email: another account, so its mailbox is read from where it ends now");
          if (settings && cfgText !== null && !cfgIssue) {
            let fresh: string | null = null;
            try { fresh = Deno.readTextFileSync(cfgPath); } catch { /* said next poll */ }
            const next = fresh !== null ? withEmailPasswordPlaceholder(fresh) : null;
            if (next !== null) {
              const tmp = cfgPath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
              try {
                if (Deno.readTextFileSync(cfgPath) === fresh) {
                  Deno.writeTextFileSync(tmp, next, { mode: 0o600 });
                  Deno.renameSync(tmp, cfgPath);
                  emStatus = { ...emStatus, password_line_added: true };
                  console.log("[courier] added the email_password line to courier.json: enter the app password in PROMPIT's DEPLOY");
                }
              } catch { try { Deno.removeSync(tmp); } catch { /* not made */ } }
            }
          }
          lastEmStatus = emStatus;
          return e.messages;
        } catch (e) { console.error(`[courier] email pass: ${e instanceof Error ? e.name : "error"}`); return []; }
      },
      // v12.6: Discord, after mail and before anything is filed, in its own
      // try: a connector that fails never stops the alerts or the mail.
      async () => {
        try {
          const d = await discordPass(cfg, here + "connectors.json", state, new Date());
          const added = discordDelta(state.discord, d.state.discord);
          state = d.state;
          if (added.sent > 0) state.counts = { ...state.counts, "discord-sent": (state.counts["discord-sent"] ?? 0) + added.sent };
          if (added.failed > 0) state.counts = { ...state.counts, "discord-failed": (state.counts["discord-failed"] ?? 0) + added.failed };
          // v12.27: a placeholder line for each destination courier.json has none for, so pasting is all
          // that is left. The courier owns this file and PROMPIT never reads it. Written only when the
          // edit verifies, and only if the file did not change while it was being made.
          // v12.30: a webhook line only for a webhook destination; a bot channel needs the one bot token.
          const dests = Array.isArray(d.status.destinations) ? d.status.destinations as { name: string; kind?: string }[] : [];
          const names = dests.filter((x) => x.kind !== "bot").map((x) => x.name);
          const placed = cfgText !== null && !cfgIssue ? placeWebhookPlaceholders(cfgPath, cfgText, names) : { added: [] as string[], problem: null };
          if (placed.problem) cfgIssue = placed.problem;
          if (placed.added.length) console.log(`[courier] added a line for ${placed.added.join(", ")} to courier.json: paste each address over its PASTE- text`);
          let botAdded = false;
          if (dests.some((x) => x.kind === "bot") && cfgText !== null && !cfgIssue) {
            let fresh: string | null = null;
            try { fresh = Deno.readTextFileSync(cfgPath); } catch { /* said next poll */ }
            const b = fresh !== null ? placeBotTokenPlaceholder(cfgPath, fresh) : { added: false, problem: null };
            if (b.problem) cfgIssue = b.problem;
            botAdded = b.added;
            if (b.added) console.log(`[courier] added the discord_bot_token line to courier.json: paste the bot's token over its PASTE- text`);
          }
          lastDiscordStatus = d.status;
          discordWrote = true;
          writeStatus(statusPath, {
            at: new Date().toISOString(), code_sha: codeSha, gotify: gotifyReport, discord: d.status, ...(tgStatus ? { telegram: tgStatus } : {}), ...(slStatus ? { slack: slStatus } : {}), ...(emStatus ? { email: emStatus } : {}),
            ...(cfgIssue ? { courier_json: cfgIssue } : {}),
            ...(placed.added.length ? { placeholders_added: placed.added } : {}),
            ...(botAdded ? { bot_token_line_added: true } : {}),
            ...(Object.keys(resetsDone).length ? { resets: resetsDone } : {}),
          });
          return d.messages;
        } catch (e) { console.error(`[courier] discord pass: ${scrubAddresses(e instanceof Error ? e.message : String(e))}`); return []; }
      },
    ];
    // WHAT DID NOT GO, GOES NEXT TIME (v11.33). `deliver` returns a boolean and
    // this discarded it, then persisted the advanced last_seq/last_hash
    // regardless — and processLines skips anything at or below last_seq. So any
    // alert raised during a Gotify outage, an auth failure or a restart was
    // dropped PERMANENTLY, containment trips included, with no retry and no
    // gap marker. The one alarm that leaves the machine was at-most-once.
    // Read here: `state` is assigned by the connectors while passInOrder runs, so the result is set on the state as it is
    // AFTER them (a spread written before the await would put the old state back).
    const pending = await passInOrder({
      pending: state.pending ?? [],
      alerts: [...(blockedAlert.message ? [blockedAlert.message] : []), ...a.messages, ...b.messages],
      // v12.64: what Gotify took is remembered for the report (gotifyReport).
      deliver: async (m) => {
        const ok = await deliver(cfg, m);
        const at = new Date().toISOString();
        gotifyReport = ok
          ? { ...gotifyReport, last_ok_at: at, ...(typeof m.seq === "number" && m.seq > (gotifyReport.last_ok_seq ?? 0) ? { last_ok_seq: m.seq } : {}) }
          : { ...gotifyReport, last_fail_at: at };
        return ok;
      },
      connectors,
      save: (p) => { gotifyReport = { ...gotifyReport, waiting: p.length }; const kept: CourierState = { ...state, pending: p }; saveState(kept);
        if (!discordWrote) {
          writeStatus(statusPath, {
            at: new Date().toISOString(), code_sha: codeSha, gotify: gotifyReport, ...(lastDiscordStatus ? { discord: lastDiscordStatus } : {}),
            ...(tgStatus ? { telegram: tgStatus } : {}), ...(slStatus ? { slack: slStatus } : {}), ...(emStatus ? { email: emStatus } : {}),
            ...(cfgIssue ? { courier_json: cfgIssue } : {}), ...(Object.keys(resetsDone).length ? { resets: resetsDone } : {}),
          });
        }
      },
    });
    state = { ...state, pending };
    // v12.70: the wait (passIntervalMs), as a Telegram long poll while Telegram can be asked (telegramWait), so a message
    // there is read at once; otherwise a plain sleep, as before.
    let connNow: ConnectorsFile | { error: string } | null = null;
    try { connNow = parseConnectorsFile(Deno.readTextFileSync(here + "connectors.json")); } catch { /* none: no Discord reads */ }
    const waitMs = passIntervalMs(cfg.poll_seconds, connNow, cfg.discord_bot_token ?? "");
    let tgNet = false;
    try { tgNet = Deno.permissions.querySync({ name: "net", host: "api.telegram.org:443" }).state === "granted"; } catch { /* not granted */ }
    const tgAsk = tgNet && !!telegramSettingsFrom(here + "connectors.json") && !!tgToken && !telegramTokenProblem(tgToken) && !rateLimitHolds(state.telegram?.retry_at, new Date());
    if (tgAsk) tgWoke = await telegramWait(tgToken, state.telegram?.offset ?? 0, waitMs, tgWoke);
    else await new Promise((r) => setTimeout(r, waitMs));
  }
}

if (import.meta.main) main().catch((e) => { console.error(`[courier] ${e instanceof Error ? e.message : String(e)}`); Deno.exit(1); });
