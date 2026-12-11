/* PROMPIT courier — Slack: the operator's private chat with their Props, through an app of their own in their own workspace.
 *
 * Text only. Each pass, while connectors.json has Slack on:
 *   - checks the bot token once (auth.test: the workspace and the bot's own user ID), opens the DM between the bot and each
 *     person on the list (conversations.open, kept), and asks each DM for messages newer than the last one seen
 *     (conversations.history; the courier asks, nothing listens on this machine: no Events API, no request URL, no Socket
 *     Mode). Only plain messages from that person are kept, each written into the courier's OWN slack-in/, where PROMPIT
 *     routes it by the hall's rules (prompit_telegram.ts, shared with Telegram). Only listed people's DMs are ever opened,
 *     so nobody else's message is read. The first look at a DM starts after its newest message: older ones are never read;
 *   - sends PROMPIT's answers from its own slack-out/approved/, and a Prop's approved `slack` requests from that Prop's
 *     outbox/approved/ (or, under the operator's rule, straight from its outbox/, within the daily cap and never with a
 *     link), each with chat.postMessage to the person's DM, and files each as sent or failed with a receipt that names the
 *     message, never its text.
 *
 * The bot token lives only in courier.json (slack_bot_token), typed in through the courier's own window (setup.ts); PROMPIT
 * never reads it. It is sent only in the Authorization header to slack.com, and no error text this file makes holds it: it
 * is removed by value, with anything shaped like a Slack token. Plain text only: Slack's markup is switched off, &, < and >
 * are escaped as Slack asks (so no text can become a link, a mention or @channel), and no link preview is built.
 *
 * Show progress (26 November 2026, as Discord's and Telegram's, discord.ts "progress"; `progress` in connectors.json, off
 * until ticked): the seen mark, reactions.add with `eyes`, under each message this pass keeps from a person on the list, in
 * that person's kept DM; and one status line per task, posted into that DM with chat.postMessage as the courier's own
 * message (not in a thread) and edited with chat.update by the ts Slack's own answer gave. Both take only a kept DM's ID
 * and a ts from Slack (a message the courier read, or one it posted), never an ID read from a file. A Slack app made before
 * this lacks reactions:write: its messages and status lines still go, and the missing mark is reported (receipt_problem).
 */

import { NOTIFY_LINK_RE, reminderPass, receiptPath, stampClaim, scrubAddresses, keepsDay, RETRY_AFTER_MAX_MS, DISCORD_CLAIM_STALE_MS, FORMAT_CHARS_RE, newEpoch,
  RECEIPT_RETRY_MS, rateLimitHolds, statusPass, type StatusBook } from "./discord.ts";
import { namesImage, namesVideo, namesFile } from "./images.ts";
import { telegramText, withTokenPlaceholder } from "./telegram.ts";

export const SLACK_API = "https://slack.com/api";
/** The only host Slack needs (prompit_deploy.ts SLACK_NET_HOST; pinned by a test). Text only, so never files.slack.com. */
export const SLACK_HOST = "slack.com:443";
/** The courier's own folders: messages in, PROMPIT's answers out (prompit_telegram.ts SLACK_IN, SLACK_OUT; pinned). */
export const SLACK_IN_DIR = "slack-in";
export const SLACK_OUT_DIR = "slack-out";
export const SLACK_TOKEN_PLACEHOLDER = "PASTE-THE-SLACK-BOT-TOKEN";
/** A bot token as Slack gives it (Bot User OAuth Token): "xoxb-", then digits, letters and dashes. */
export const SLACK_TOKEN_RE = /^xoxb-[A-Za-z0-9-]{20,250}$/;
/** A Slack member ID (prompit_state.ts SLACK_ID_RE), a DM's channel ID, and a message's timestamp ID. */
export const SLACK_MEMBER_RE = /^[UW][A-Z0-9]{2,20}$/;
export const SLACK_DM_RE = /^D[A-Z0-9]{2,20}$/;
export const SLACK_TS_RE = /^\d{1,12}\.\d{1,8}$/;
/** The most people on the list (prompit_state.ts SLACK_ALLOW_MAX): five DMs read each pass stays well inside Slack's Tier 3
 *  (50+ calls a minute for conversations.history) at the courier's 15-second default. */
export const SLACK_ALLOW_MAX = 5;
/** The longest message kept from a person, and the longest sent (Slack advises 4,000 for a message's text). */
export const SLACK_TEXT_MAX = 4_000;
/** The most message references kept for replies. */
export const SLACK_REFS_MAX = 500;
/** A request rate-limited this many times is filed as failed, not retried for ever. */
export const SLACK_MAX_RETRIES = 5;
/** Messages asked for per page, and the most pages read from one DM in one pass. */
export const SLACK_PAGE = 50;
export const SLACK_PAGES_MAX = 4;
/** How long a checked token is taken as good before auth.test is asked again. */
export const SLACK_AUTH_MS = 10 * 60_000;

/** courier.json's Slack token, or "" when it is absent or still the placeholder. */
export function slackTokenFrom(raw: unknown): string {
  const t = String(raw ?? "").trim();
  return t && !/^PASTE-/i.test(t) ? t : "";
}

/** courier.json's Slack token, read again from its text, or null when the file will not parse. */
export function slackTokenFromText(text: string | null): string | null {
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    return slackTokenFrom(raw && typeof raw === "object" ? raw.slack_bot_token : undefined);
  } catch { return null; }
}

/** Why a pasted value is not a bot token, or null. Fixed words that quote nothing of it. */
export function slackTokenProblem(token: string): string | null {
  if (SLACK_TOKEN_RE.test(token)) return null;
  if (/[\s\p{Cf}]/u.test(token)) return "there is a space, a line break or an invisible character in it";
  if (/:\/\//.test(token)) return "it is a web address, not a bot token";
  if (/^xoxp-/.test(token)) return "it is a user token (xoxp-): copy the Bot User OAuth Token, which starts with xoxb-";
  if (/^xapp-/.test(token)) return "it is an app-level token (xapp-): copy the Bot User OAuth Token, which starts with xoxb-";
  if (/^xox[a-z]-/.test(token)) return "it is not a bot token: copy the Bot User OAuth Token, which starts with xoxb-";
  return "it is not in the form of a Slack bot token, which starts with xoxb-";
}

/** Slack's settings from connectors.json, written by PROMPIT (prompit_deploy.ts connectorsPlan), or null when it is off. */
export interface SlackSettings {
  allow_ids: string[];
  members: { address: string; project: string; outbox: string }[];
  default: string;
  daily_cap: number;
  auto_send: boolean;
  /** The seen mark and status lines go without approval (Show progress). Absent = off. */
  progress?: boolean;
}

export function parseSlackSettings(raw: unknown): SlackSettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  if (t.enabled !== true) return null;
  const allow_ids = [...new Set((Array.isArray(t.allow_ids) ? t.allow_ids : []).map((x) => String(x ?? "").trim()).filter((x) => SLACK_MEMBER_RE.test(x)))].slice(0, SLACK_ALLOW_MAX);
  const members: SlackSettings["members"] = [];
  for (const x of Array.isArray(t.members) ? t.members : []) {
    if (!x || typeof x !== "object") continue;
    const m = x as Record<string, unknown>;
    const address = String(m.address ?? "").trim().toLowerCase(), project = String(m.project ?? ""), outbox = String(m.outbox ?? "");
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(address) || !project || !outbox || members.some((y) => y.address === address)) continue;
    members.push({ address, project, outbox });
  }
  // Nobody to read or no Prop to reach: nothing is asked of Slack.
  if (!members.length || !allow_ids.length) return null;
  const cap = Math.floor(Number(t.daily_cap));
  return { allow_ids, members, default: String(t.default ?? members[0].project), daily_cap: Number.isFinite(cap) && cap >= 1 ? Math.min(200, cap) : 20, auto_send: t.auto_send === true, progress: t.progress === true };
}

/** Slack's section of connectors.json, read again every pass, so switching it off applies at once. */
export function slackSettingsFrom(connectorsPath: string): SlackSettings | null {
  try {
    const o = JSON.parse(Deno.readTextFileSync(connectorsPath));
    return parseSlackSettings(o && typeof o === "object" ? (o as Record<string, unknown>).slack : null);
  } catch { return null; }
}

/** A `slack` request (prompit_outbox.ts SlackItem), which only this file delivers. */
export function isSlackKind(raw: string): boolean {
  try { const o = JSON.parse(raw); return !!o && typeof o === "object" && o.kind === "slack"; } catch { return false; }
}

/** Text as Slack's own: &, < and > are its control characters, escaped as its formatting rules ask, so nothing a Prop or
 *  PROMPIT writes can become a link, a mention, @channel or @here. Only those three; the rest is sent as it is. */
export function slackEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A message's text as PROMPIT reads it: Slack's three escapes undone (&amp; last, so "&amp;lt;" stays "&lt;"), line breaks
 *  kept, format and other control characters dropped (as Telegram's, Discord's and Email's are). A mention stays as Slack
 *  writes it, <@U…>. */
// deno-lint-ignore no-control-regex
export const slackInText = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\r\n?/g, "\n").replace(FORMAT_CHARS_RE, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

export interface SlackAnswer { status: number; body: unknown; retryAfterMs?: number; error?: string }
/** One call to Slack's Web API. Injected in tests. These six, and nothing else, are ever called. reactions.add is only ever
 *  the seen mark (slackReact) and chat.update only ever the edit of a status line this courier posted (slackStatusEdit). */
export type SlackMethod = "auth.test" | "conversations.open" | "conversations.history" | "chat.postMessage" | "reactions.add" | "chat.update";
export type SlackCall = (method: SlackMethod, token: string, args: Record<string, string>) => Promise<SlackAnswer>;

/** Every error text without the token, without anything shaped like a Slack token, and without any address. */
export function scrubSlack(s: string, token: string): string {
  const t = token.length >= 10 ? String(s ?? "").split(token).join("<token withheld>") : String(s ?? "");
  return scrubAddresses(t).replace(/xox[a-z]-[A-Za-z0-9-]+/g, "<token withheld>");
}

/** Slack's answer to one request. A rate limit is HTTP 429 with Retry-After in seconds. */
async function slackAnswerOf(r: Response): Promise<SlackAnswer> {
  const text = await r.text().catch(() => "");
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (r.status === 429) {
    const ra = Number(r.headers.get("retry-after"));
    const after = Number.isFinite(ra) && ra > 0 ? ra : 5;
    return { status: 429, body: parsed, retryAfterMs: Math.min(RETRY_AFTER_MAX_MS, Math.max(1_000, after * 1000)) };
  }
  return { status: r.status, body: parsed };
}

/** The real call: a form POST to slack.com, the token only in the Authorization header. */
export const slackCall: SlackCall = async (method, token, args) => {
  try {
    const r = await fetch(`${SLACK_API}/${method}`, {
      method: "POST",
      headers: { "authorization": `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: new URLSearchParams(args).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    return await slackAnswerOf(r);
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : "";
    const msg = e instanceof Error ? e.message : String(e);
    return { status: 0, body: null, error: scrubSlack(cause ? `${msg}: ${cause}` : msg, token).slice(0, 300) };
  }
};

/** Slack's own error name in an answer, when it gave one in its form, or "". */
function slackError(a: SlackAnswer): string {
  const e = a.body && typeof a.body === "object" ? (a.body as Record<string, unknown>).error : "";
  return typeof e === "string" && /^[a-z0-9_]{1,60}$/.test(e) ? e : "";
}

/** Whether Slack said yes. */
function slackOk(a: SlackAnswer): Record<string, unknown> | null {
  return a.status === 200 && a.body && typeof a.body === "object" && (a.body as Record<string, unknown>).ok === true ? a.body as Record<string, unknown> : null;
}

/** The answers that mean the token itself is no good: Slack is not asked anything more this pass. */
const TOKEN_REFUSED = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "not_allowed_token_type", "team_access_not_granted"]);

/** What a refused call means, in fixed words (never an address, never the token). */
export function slackCallProblem(a: SlackAnswer): string {
  if (a.status === 0) return `could not reach Slack: ${a.error ?? "no answer"}`;
  const e = slackError(a);
  if (TOKEN_REFUSED.has(e)) return "Slack refused the bot token: it was revoked, mistyped or is not a bot token. Enter the current Bot User OAuth Token";
  if (e === "missing_scope") return "the Slack app lacks a permission: create it again from the manifest PROMPIT shows, then install it again";
  if (e === "messages_tab_disabled") return "the app's Messages tab is off: switch it on under App Home, or create the app again from PROMPIT's manifest";
  if (e === "user_not_found" || e === "user_not_visible") return "a member ID on the list is not a person in this workspace";
  if (e === "channel_not_found" || e === "cannot_dm_bot") return "Slack could not find that person's DM with the bot";
  return `Slack answered ${a.status}${e ? `: ${e}` : ""}`;
}

/** The courier's memory for Slack, in courier.state.json. */
export interface SlackState {
  /** The workspace and the bot all of the below belong to (auth.test's team_id and user_id; neither is a secret). */
  team?: string;
  team_name?: string;
  bot_user?: string;
  /** Each listed person's DM with the bot (conversations.open). */
  dms: Record<string, string>;
  /** Each DM's newest message seen (its ts): only newer ones are asked for. */
  oldest: Record<string, string>;
  /** A kept message's number to its DM and ts, for replies; the newest SLACK_REFS_MAX. */
  refs: Record<string, [string, string]>;
  /** The next message number to hand to PROMPIT. Slack's own IDs (ts) are not numbers PROMPIT's inbox takes. */
  next: number;
  day: string; sent: number; failed: number; auto: number; ignored: number;
  retry_at: string | null; retries: Record<string, number>;
  last_ok: string | null; last_error: string | null;
  /** A random id for this run of the numbering above, written into every message file (prompit_support.ts epochs). */
  epoch?: string;
  /** Show progress: the status lines posted in Slack (discord.ts, statusPass); why the seen mark could not be given, and
   *  when it is tried again. */
  status?: StatusBook;
  receipt_problem?: string | null;
  receipt_retry_at?: string | null;
  /** Latched once when Slack refuses the bot token; cleared when auth.test succeeds or on reset. */
  alert_auth?: boolean;
}

export function freshSlackState(): SlackState {
  return { dms: {}, oldest: {}, refs: {}, next: 1, day: "", sent: 0, failed: 0, auto: 0, ignored: 0, retry_at: null, retries: {}, last_ok: null, last_error: null, epoch: newEpoch() };
}

/** What is forgotten when the workspace changes, or Slack is reset from PROMPIT's DEPLOY: the DMs, where each was read to,
 *  the messages it can reply to, and the waits; the numbering starts again in a new epoch. The day's counts stay, so
 *  neither lends a fresh daily allowance. */
export function forgetSlackWorkspace(st: SlackState): SlackState {
  return { ...st, team: undefined, team_name: undefined, bot_user: undefined, dms: {}, oldest: {}, refs: {}, next: 1, retry_at: null, retries: {}, last_ok: null, last_error: null, receipt_problem: null, receipt_retry_at: null, epoch: newEpoch(), alert_auth: false };
}

/** A token checked by auth.test, kept in memory only (never written): its workspace, and when it was checked. */
const authed = new Map<string, { team: string; team_name: string; bot_user: string; at: number }>();
/** For the test suite: forget every checked token. */
export function forgetSlackAuth(): void { authed.clear(); }

/** Two message timestamps in order. */
export function slackTsCompare(a: string, b: string): number {
  const [as, af = ""] = a.split("."), [bs, bf = ""] = b.split(".");
  const s = Number(as) - Number(bs);
  if (s) return s < 0 ? -1 : 1;
  const f = Number(af.padEnd(8, "0")) - Number(bf.padEnd(8, "0"));
  return f < 0 ? -1 : f > 0 ? 1 : 0;
}

/** Whether a file in slack-in/ is the message this one is: the same DM and ts, the same sender, the same time. PROMPIT's check
 *  of a Prop's inbox is the same rule (prompit_telegram.ts sameSlackMessage; a test holds the two equal). */
export function sameSlackMessage(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return ["sl_ref", "author_id", "at"].every((k) => a[k] !== undefined && a[k] === b[k]);
}

/** The seen mark's name in Slack (👀, discord.ts RECEIPT_EMOJI). */
export const SLACK_RECEIPT_NAME = "eyes";
/** Why the seen mark is refused when the app was made before Show progress (Slack's missing_scope): the app lacks
 *  reactions:write. Reported as it is, and as `receipt_missing_scope`, which lights the window's "Update the app" step. */
export const SLACK_RECEIPT_SCOPE_PROBLEM = "the Slack app may not add reactions (reactions:write): in the app's settings open App Manifest, paste PROMPIT's manifest, save, then open Install App and allow it";

/** The seen mark under one message, in one DM. Both are checked again here (a kept DM's ID, a ts Slack gave), so nothing
 *  else can be named: never a channel, a thread or an ID from a file. */
export async function slackReact(call: SlackCall, token: string, channel: string, ts: string): Promise<{ ok: true } | { ok: false; retryAfterMs?: number; error: string; refused?: boolean }> {
  if (!SLACK_DM_RE.test(channel) || !SLACK_TS_RE.test(ts)) return { ok: false, error: "not a message in a kept DM" };
  const a = await call("reactions.add", token, { channel, timestamp: ts, name: SLACK_RECEIPT_NAME });
  if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs ?? 5_000, error: "rate-limited by Slack" };
  if (slackOk(a) || slackError(a) === "already_reacted") return { ok: true };
  // No answer at all skips this one mark only; a refusal is said and waited out (RECEIPT_RETRY_MS).
  if (a.status === 0) return { ok: false, error: slackCallProblem(a) };
  return { ok: false, refused: true, error: slackError(a) === "missing_scope" ? SLACK_RECEIPT_SCOPE_PROBLEM : `the seen mark was refused: ${slackCallProblem(a)}`.slice(0, 200) };
}

/** Replace the text of a status line this courier posted: `channel` and `ts` come only from Slack's answer to the courier's
 *  own post (StatusPost), and `channel` must still be a kept DM of someone on the list (`kept`). Plain text, escaped, and
 *  parse "none" (chat.update's own default is "client"). */
export async function slackStatusEdit(call: SlackCall, token: string, channel: string, ts: string, text: string, kept: (ch: string) => boolean): Promise<{ ok: true } | { ok: false; retryAfterMs?: number; error: string; gone?: boolean; keep?: boolean }> {
  if (!SLACK_DM_RE.test(channel) || !SLACK_TS_RE.test(ts) || !kept(channel)) return { ok: false, error: "not a status line this courier posted in a kept DM", gone: true };
  const a = await call("chat.update", token, { channel, ts, text: slackEscape(text), parse: "none" });
  if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs ?? 5_000, error: "rate-limited by Slack" };
  if (a.status === 0) return { ok: false, error: slackCallProblem(a), keep: true };
  if (slackOk(a)) return { ok: true };
  const e = slackError(a);
  // Deleted in Slack, or no longer editable: not posted again.
  if (e === "message_not_found" || e === "cant_update_message" || e === "edit_window_closed" || e === "channel_not_found" || e === "is_inactive") return { ok: false, error: "the status line was deleted in Slack, or can no longer be edited", gone: true };
  return { ok: false, error: slackCallProblem(a) };
}

function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** One pass. `dir` is the courier's own folder (ending in "/"). Returns the new state, what goes to the phone, and the status
 *  for courier.status.json (names, counts and times, never a token or a message's text). */
export async function slackPass(
  dir: string, settings: SlackSettings | null, token: string, stIn: SlackState | undefined, now: Date,
  call: SlackCall = slackCall,
  permitted: (d: Deno.PermissionDescriptor) => boolean = (d) => { try { return Deno.permissions.querySync(d).state === "granted"; } catch { return false; } },
): Promise<{ state: SlackState; messages: { title: string; message: string; priority: number }[]; status: Record<string, unknown> }> {
  const st0 = { ...freshSlackState(), ...(stIn ?? {}) };
  const today = localDay(now);
  const copy = { dms: { ...st0.dms }, oldest: { ...st0.oldest }, refs: { ...st0.refs } };
  const st: SlackState = keepsDay(st0.day, today) ? { ...st0, ...copy, day: today, retries: { ...st0.retries } }
    : { ...st0, ...copy, day: today, sent: 0, failed: 0, auto: 0, ignored: 0, retries: {} };
  if (!Number.isSafeInteger(st.next) || st.next < 1) st.next = 1;
  const messages: { title: string; message: string; priority: number }[] = [];
  const tokenState = !token ? "missing" : slackTokenProblem(token) ? "not a token" : "pasted";
  const status: Record<string, unknown> = {
    enabled: !!settings, token: tokenState, ...(tokenState === "not a token" ? { token_why: slackTokenProblem(token) } : {}),
    ...(st.team_name ? { team: st.team_name } : {}), today: { sent: st.sent, failed: st.failed }, last_ok: st.last_ok, last_error: st.last_error,
  };
  if (!settings) return { state: st, messages, status };
  if (!permitted({ name: "net", host: SLACK_HOST })) {
    status.restart_needed = true;
    return { state: st, messages, status };
  }
  // A Prop added since this courier started: its outbox is outside the permission line until a restart.
  const unreadable = settings.members.filter((m) => !permitted({ name: "read", path: m.outbox }) || !permitted({ name: "write", path: m.outbox })).map((m) => m.project);
  if (unreadable.length) { status.restart_needed = true; status.unreadable = unreadable; }
  if (tokenState !== "pasted") return { state: st, messages, status };
  if (st.retry_at && Date.parse(st.retry_at) > now.getTime() && Date.parse(st.retry_at) - now.getTime() <= RETRY_AFTER_MAX_MS) return { state: st, messages, status };
  st.retry_at = null;
  const fail = (why: string) => { st.last_error = `${now.toISOString()} ${why}`.slice(0, 300); status.last_error = st.last_error; };
  const limited = (a: SlackAnswer) => { st.retry_at = new Date(now.getTime() + (a.retryAfterMs ?? 5_000)).toISOString(); };

  const authRefused = () => {
    if (st.alert_auth) return;
    st.alert_auth = true;
    messages.push({ title: "Slack refused bot token", message: "Slack rejected your bot token (revoked, expired, or mistyped). Check your Slack app and enter the current Bot User OAuth Token in PROMPIT DEPLOY.", priority: 8 });
  };

  // ---- the token: which workspace and bot, checked again every SLACK_AUTH_MS ----
  let who = authed.get(token);
  if (!who || now.getTime() - who.at >= SLACK_AUTH_MS || now.getTime() < who.at) {
    const a = await call("auth.test", token, {});
    if (a.status === 429) { limited(a); return { state: st, messages, status }; }
    const ok = slackOk(a);
    const team = ok && typeof ok.team_id === "string" && /^[TE][A-Z0-9]{2,20}$/.test(ok.team_id) ? ok.team_id : "";
    const bot = ok && typeof ok.user_id === "string" && SLACK_MEMBER_RE.test(ok.user_id) ? ok.user_id : "";
    if (!team || !bot) {
      authed.delete(token);
      if (TOKEN_REFUSED.has(slackError(a))) authRefused();
      fail(ok ? "Slack's answer to the token check named no workspace or bot" : slackCallProblem(a));
      status.reading = false;
      return { state: st, messages, status };
    }
    st.alert_auth = false;
    // The workspace's name is the operator's own words, shown in DEPLOY: one line, no control character, short.
    // deno-lint-ignore no-control-regex
    const name = (typeof ok!.team === "string" ? ok!.team : "").replace(FORMAT_CHARS_RE, "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 80);
    who = { team, team_name: name, bot_user: bot, at: now.getTime() };
    authed.set(token, who);
  }
  // Another workspace's token (or another app's bot): what was kept for the old one means nothing here.
  if ((st.team && st.team !== who.team) || (st.bot_user && st.bot_user !== who.bot_user)) {
    Object.assign(st, forgetSlackWorkspace(st));
    status.team_changed = true;
    messages.push({ title: "Slack workspace or app changed", message: "Your Slack bot token now points to a different workspace or app, so previous DM cursors were reset. If you did not switch apps, revoke the token in Slack and check courier.json.", priority: 8 });
  }
  st.team = who.team; st.team_name = who.team_name; st.bot_user = who.bot_user;
  status.team = who.team_name || who.team;
  // Only the DMs of people on the list are kept: someone taken off it is never read again.
  for (const k of Object.keys(st.dms)) if (!settings.allow_ids.includes(k)) { delete st.oldest[st.dms[k]]; delete st.dms[k]; }

  // ---- in: each listed person's DM ----
  const inDir = dir + SLACK_IN_DIR;
  let stop = false;
  let reading = true;
  for (const person of settings.allow_ids) {
    if (stop) break;
    let ch = st.dms[person];
    if (!ch || !SLACK_DM_RE.test(ch)) {
      const o = await call("conversations.open", token, { users: person });
      if (o.status === 429) { limited(o); stop = true; break; }
      const ok = slackOk(o);
      const c = ok && ok.channel && typeof ok.channel === "object" ? String((ok.channel as Record<string, unknown>).id ?? "") : "";
      if (!SLACK_DM_RE.test(c)) {
        fail(`${person}: ${ok ? "Slack opened no DM" : slackCallProblem(o)}`);
        if (TOKEN_REFUSED.has(slackError(o))) { authed.delete(token); authRefused(); stop = true; reading = false; }
        continue;
      }
      ch = c;
      st.dms[person] = ch;
    }
    // The first look: only where the DM ends now, so nothing older is ever read.
    if (!st.oldest[ch] || !SLACK_TS_RE.test(st.oldest[ch])) {
      const h = await call("conversations.history", token, { channel: ch, limit: "1" });
      if (h.status === 429) { limited(h); stop = true; break; }
      const ok = slackOk(h);
      const list = ok && Array.isArray(ok.messages) ? ok.messages as Record<string, unknown>[] : null;
      if (!list) { fail(`${person}: ${slackCallProblem(h)}`); if (TOKEN_REFUSED.has(slackError(h))) { authed.delete(token); authRefused(); stop = true; reading = false; } continue; }
      const top = list.map((m) => String(m?.ts ?? "")).filter((t) => SLACK_TS_RE.test(t)).sort(slackTsCompare).pop();
      st.oldest[ch] = top ?? `${Math.floor(now.getTime() / 1000)}.000000`;
      continue;
    }
    // Newer than the last seen, newest first in each page; up to SLACK_PAGES_MAX pages, then read oldest first.
    const got: Record<string, unknown>[] = [];
    let cursor = "";
    let more = false;
    let broke = false;
    for (let page = 0; page < SLACK_PAGES_MAX; page++) {
      const h = await call("conversations.history", token, { channel: ch, oldest: st.oldest[ch], inclusive: "false", limit: String(SLACK_PAGE), ...(cursor ? { cursor } : {}) });
      if (h.status === 429) { limited(h); stop = true; broke = true; break; }
      const ok = slackOk(h);
      const list = ok && Array.isArray(ok.messages) ? ok.messages as unknown[] : null;
      if (!list) { fail(`${person}: ${slackCallProblem(h)}`); if (TOKEN_REFUSED.has(slackError(h))) { authed.delete(token); authRefused(); stop = true; reading = false; } broke = true; break; }
      for (const m of list) if (m && typeof m === "object" && !Array.isArray(m)) got.push(m as Record<string, unknown>);
      const meta = ok!.response_metadata && typeof ok!.response_metadata === "object" ? ok!.response_metadata as Record<string, unknown> : {};
      cursor = typeof meta.next_cursor === "string" ? meta.next_cursor : "";
      more = ok!.has_more === true;
      if (!more || !cursor) break;
    }
    if (broke) continue;
    // More than the pages read waited: the oldest of them are not read. Said, never silent.
    if (more) fail(`more than ${SLACK_PAGE * SLACK_PAGES_MAX} messages waited in a DM (${person}); the oldest of them were skipped`);
    const msgs = got.filter((m) => typeof m.ts === "string" && SLACK_TS_RE.test(m.ts) && slackTsCompare(m.ts, st.oldest[ch!]) > 0)
      .sort((a, b) => slackTsCompare(a.ts as string, b.ts as string));
    let upto = st.oldest[ch];
    for (const m of msgs) {
      const ts = m.ts as string;
      // Written by this pass (not found from an earlier one), so its seen mark is given once.
      let fresh = false;
      // Plain messages from this person only: not the bot's own, not an edit, a join or any other subtype, and (text only for
      // now) not one with a file. Each skipped one is counted and stepped over.
      const plain = m.type === "message" && m.subtype === undefined && m.bot_id === undefined && m.user === person && typeof m.text === "string" && m.files === undefined;
      if (!plain || !String(m.text).trim()) { st.ignored++; upto = ts; continue; }
      const file: Record<string, unknown> = {
        from: "slack", message_id: "", sl_ref: `${ch}:${ts}`, author_id: person, author_name: person,
        at: new Date(Math.floor(Number(ts.split(".")[0]) * 1000)).toISOString(),
        text: slackInText(String(m.text)).slice(0, SLACK_TEXT_MAX),
        ...(st.epoch ? { epoch: st.epoch } : {}),
      };
      // Asked again after a pass that died before saving its place: written once.
      const known = Object.entries(st.refs).find(([, r]) => r[0] === ch && r[1] === ts);
      if (known) { upto = ts; continue; }
      try {
        Deno.mkdirSync(inDir, { recursive: true });
        let mine: string | null = null;
        for (const e of Deno.readDirSync(inDir)) {
          const n = e.isFile ? /^(\d{1,15})\.json$/.exec(e.name) : null;
          if (!n) continue;
          try { const x = JSON.parse(Deno.readTextFileSync(`${inDir}/${e.name}`)); if (x && typeof x === "object" && !Array.isArray(x) && sameSlackMessage(x, file)) { mine = n[1]; break; } } catch { /* not a message */ }
        }
        let id = mine;
        if (id === null) {
          // The next number, past any name already taken in slack-in/ (a state lost, a numbering begun again).
          let n = st.next;
          for (;;) { try { Deno.lstatSync(`${inDir}/${n}.json`); n++; } catch { break; } }
          id = String(n);
          file.message_id = id;
          const p = `${inDir}/${id}.json`;
          const tmp = p + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
          Deno.writeTextFileSync(tmp, JSON.stringify(file, null, 2) + "\n");
          Deno.renameSync(tmp, p);
          st.next = n + 1;
          fresh = true;
        }
        st.refs[id] = [ch, ts];
      } catch (e) { fail(`could not write into ${SLACK_IN_DIR}/ (${e instanceof Error ? e.name : "error"})`); stop = true; break; }
      upto = ts;
      // Show progress: the seen mark, once, under a message written by this pass, from this person, in their kept DM. A
      // refusal (an app without reactions:write) is said and asked again after RECEIPT_RETRY_MS; a rate limit waits the time
      // Slack names; no answer only skips this one. Never a stop: the message is already filed.
      if (settings.progress && fresh && !rateLimitHolds(st.receipt_retry_at, now)) {
        const r = await slackReact(call, token, ch, ts);
        if (r.ok) { st.receipt_problem = null; st.receipt_retry_at = null; }
        else if (r.retryAfterMs !== undefined) st.receipt_retry_at = new Date(now.getTime() + r.retryAfterMs).toISOString();
        else if (r.refused) { st.receipt_problem = r.error; st.receipt_retry_at = new Date(now.getTime() + RECEIPT_RETRY_MS).toISOString(); }
      }
    }
    // The place moves only past what was written or stepped over, so a message that could not be written is asked again.
    st.oldest[ch] = upto;
  }
  const keys = Object.keys(st.refs).sort((a, b) => Number(a) - Number(b));
  for (const k of keys.slice(0, Math.max(0, keys.length - SLACK_REFS_MAX))) delete st.refs[k];
  status.reading = reading;
  if (st.retry_at) status.rate_limited_until = st.retry_at;
  if (reading && !stop) st.last_ok = now.toISOString();
  status.last_ok = st.last_ok;
  if (!reading || st.retry_at) return { state: st, messages, status };

  // ---- out: PROMPIT's answers, then the Props' messages ----
  // An answer goes to the DM of the message it answers, and only while that person is still on the list; a message that
  // answers nothing goes to the first person on the list. Never a guess.
  const dmOf = (ch: string) => Object.entries(st.dms).find(([p, c]) => c === ch && settings.allow_ids.includes(p));
  const chatFor = (replyTo: unknown): { channel: string } | { error: string } => {
    if (typeof replyTo === "string" && replyTo) {
      const ref = Object.hasOwn(st.refs, replyTo) ? st.refs[replyTo] : null;
      if (!ref) return { error: `the message it answers is no longer remembered (the courier keeps the newest ${SLACK_REFS_MAX}), so its DM is unknown` };
      if (!dmOf(ref[0])) return { error: "the person it answers is no longer on the list" };
      return { channel: ref[0] };
    }
    const first = st.dms[settings.allow_ids[0]];
    return first ? { channel: first } : { error: "the DM of the first person on the list is not open yet" };
  };
  const send = async (text: string, replyTo: unknown): Promise<{ ok: true; ref: string } | { ok: false; retryAfterMs?: number; error: string }> => {
    const where = chatFor(replyTo);
    if ("error" in where) return { ok: false, error: where.error };
    const a = await call("chat.postMessage", token, { channel: where.channel, text: slackEscape(text), mrkdwn: "false", unfurl_links: "false", unfurl_media: "false" });
    if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs, error: "rate-limited by Slack" };
    const ok = slackOk(a);
    const ts = ok && typeof ok.ts === "string" && SLACK_TS_RE.test(ok.ts) ? ok.ts : "";
    if (!ts) return { ok: false, error: slackCallProblem(a) };
    return { ok: true, ref: `${where.channel}:${ts}` };
  };
  const nameOk = (n: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/.test(n);
  // A folder's work: approved requests (and, under the rule, a Prop's own straight from its outbox), each claimed, sent, and
  // filed with a receipt. `prefix` labels a Prop's post with its address, put there by the courier, never the model.
  const pass = async (base: string, kind: "reply" | "slack", prefix: string, autoFrom: string | null): Promise<boolean> => {
    const approved = `${base}/approved`;
    const file = (folder: "sent" | "failed", name: string, o: Record<string, unknown>, extra: Record<string, unknown>) => {
      Deno.mkdirSync(`${base}/${folder}`, { recursive: true });
      const target = receiptPath(`${base}/${folder}`, name);
      const tmp = `${target}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      try {
        Deno.writeTextFileSync(tmp, JSON.stringify({ ...o, ...extra }, null, 2) + "\n");
        Deno.renameSync(tmp, target);
      } catch (e) {
        try { Deno.removeSync(tmp); } catch { /* not made */ }
        throw e;
      }
    };
    // A claim left by a pass that died between sending and filing: filed once as failed, never sent again.
    try {
      for (const e of Deno.readDirSync(approved)) {
        if (!e.isFile || !/\.json\.sending$/.test(e.name)) continue;
        const name = e.name.slice(0, -".sending".length);
        if (!nameOk(name)) continue;
        const src = `${approved}/${e.name}`;
        let age = Infinity; try { const m = Deno.statSync(src).mtime; if (m) age = now.getTime() - m.getTime(); } catch { continue; }
        if (age < DISCORD_CLAIM_STALE_MS) continue;
        let o: Record<string, unknown> = {};
        try { const x = JSON.parse(Deno.readTextFileSync(src)); if (x && typeof x === "object" && !Array.isArray(x)) o = x; } catch { /* kept empty */ }
        try {
          file("failed", name, o, { courier: { at: now.toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether it reached Slack is UNKNOWN - look in the DM before sending it again" } });
          Deno.removeSync(src);
        } catch { /* still there next pass */ }
      }
    } catch { /* approved/ absent: normal */ }
    const work: { name: string; src: string; claimed: string; o: Record<string, unknown>; auto: boolean }[] = [];
    const sorted = (d: string) => [...Deno.readDirSync(d)].sort((x, y) => x.name < y.name ? -1 : x.name > y.name ? 1 : 0);
    try {
      for (const e of sorted(approved)) {
        if (!e.isFile || !nameOk(e.name)) continue;
        const src = `${approved}/${e.name}`;
        let o: Record<string, unknown>;
        try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
        if (!o || typeof o !== "object" || o.kind !== kind) continue;
        work.push({ name: e.name, src, claimed: `${src}.sending`, o, auto: false });
      }
    } catch { /* absent */ }
    if (autoFrom !== null && settings.auto_send) {
      try {
        // In name order, so the cap takes the oldest first (a Prop names its files in order).
        for (const e of sorted(autoFrom)) {
          if (!e.isFile || !nameOk(e.name)) continue;
          const src = `${autoFrom}/${e.name}`;
          let o: Record<string, unknown>;
          try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
          if (!o || typeof o !== "object" || "decided" in o || o.kind !== "slack") continue;
          const t = telegramText(o.text);
          if ("error" in t || NOTIFY_LINK_RE.test(t.text)) continue;   // for a person, in OUTBOX
          // Text only: a request naming a picture or a video is never taken here (PROMPIT refuses it when it is written).
          if (namesImage(o) || namesVideo(o) || namesFile(o)) continue;
          if (st.auto + work.filter((w) => w.auto).length >= settings.daily_cap) break;
          try { Deno.mkdirSync(approved, { recursive: true }); } catch { /* exists */ }
          work.push({ name: e.name, src, claimed: `${approved}/${e.name}.sending`, o, auto: true });
        }
      } catch { /* absent */ }
    }
    for (const w of work) {
      try { Deno.renameSync(w.src, w.claimed); } catch { continue; }
      stampClaim(w.claimed, now);
      const ok = w.auto || (w.o.decided === "approve" && (w.o.decided_by === "operator" || (kind === "reply" && w.o.decided_by === "slack-auto")));
      const t = telegramText(w.o.text);
      const why = !ok ? "not approved by the operator" : "error" in t ? t.error : (kind === "reply" && w.o.to !== "slack") ? "not an answer in Slack"
        : namesImage(w.o) || namesVideo(w.o) ? "Slack takes text only for now: no picture or video is sent"
        : namesFile(w.o) ? "Slack takes text only for now: no file is sent"
        : null;
      const out = why ? { ok: false as const, error: why } : await send((prefix + (t as { text: string }).text).slice(0, SLACK_TEXT_MAX), w.o.reply_to);
      if (!out.ok && out.retryAfterMs !== undefined) {
        // Rate-limited: put back, the pass stops, tried again after the wait (a few times, then failed).
        const n = (st.retries[w.name] ?? 0) + 1;
        st.retries[w.name] = n;
        if (n < SLACK_MAX_RETRIES) {
          try { Deno.renameSync(w.claimed, w.auto ? w.src : `${approved}/${w.name}`); } catch { /* filed below next pass */ }
          st.retry_at = new Date(now.getTime() + out.retryAfterMs).toISOString();
          return false;
        }
      }
      const stamp = { at: now.toISOString(), ...(st.epoch ? { epoch: st.epoch } : {}) };
      try {
        if (out.ok) {
          file("sent", w.name, w.o, { courier: { ...stamp, outcome: "sent", detail: `Slack message ${out.ref}`, ...(w.auto ? { auto: true } : {}) } });
          st.sent++; if (w.auto) st.auto++;
          st.last_ok = now.toISOString();
        } else {
          file("failed", w.name, w.o, { courier: { ...stamp, outcome: "failed", detail: out.error } });
          st.failed++;
          fail(out.error);
          messages.push({ title: "Slack message NOT sent", message: `${w.name}: ${out.error}`.slice(0, 200), priority: 5 });
        }
        Deno.removeSync(w.claimed);
        delete st.retries[w.name];
      } catch (e) { fail(`could not file ${w.name} (${e instanceof Error ? e.name : "error"})`); }
    }
    return true;
  };
  if (await pass(dir + SLACK_OUT_DIR, "reply", "", null)) {
    for (const m of settings.members) {
      if (unreadable.includes(m.project)) continue;
      if (!(await pass(m.outbox, "slack", `@${m.address}: `, m.outbox))) break;
    }
  }
  // Prop: Set a reminder when asked: the reminders PROMPIT filed in slack-out/ (discord.ts reminderPass), each in the app's DM with
  // the one person it is for, the DM this courier keeps for them, only while they are on the list. One let go by the rule only
  // while approval is off for Slack, never with a link, within the daily cap.
  if (!st.retry_at) {
    const rr = await reminderPass(dir + SLACK_OUT_DIR, now, async (x) => {
      if (x.to !== "slack") return { ok: false, error: "not a reminder in Slack" };
      if (!settings.allow_ids.includes(x.person)) return { ok: false, error: "the person is no longer on the list" };
      const channel = Object.hasOwn(st.dms, x.person) ? st.dms[x.person] : "";
      if (!channel) return { ok: false, error: "the app's DM with that person is not open" };
      if (x.by === "rule") {
        if (!settings.auto_send) return { ok: false, error: "approval is on for Slack now; a reminder set by the rule waits for it" };
        if (NOTIFY_LINK_RE.test(x.text)) return { ok: false, error: "a reminder that goes without approval may not hold a link" };
        if (st.auto >= settings.daily_cap) return { ok: false, error: `over the daily cap of ${settings.daily_cap} sends without approval` };
      }
      const a = await call("chat.postMessage", token, { channel, text: slackEscape(x.text.slice(0, SLACK_TEXT_MAX)), mrkdwn: "false", unfurl_links: "false", unfurl_media: "false" });
      if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs ?? 5_000, error: "rate-limited by Slack" };
      const ok = slackOk(a);
      const ts = ok && typeof ok.ts === "string" && SLACK_TS_RE.test(ok.ts) ? ok.ts : "";
      if (!ts) return { ok: false, error: slackCallProblem(a) };
      st.sent++; if (x.by === "rule") st.auto++;
      st.last_ok = now.toISOString();
      return { ok: true, detail: `Slack message ${channel}:${ts}` };
    });
    if (rr.retryAfterMs !== undefined) st.retry_at = new Date(now.getTime() + rr.retryAfterMs).toISOString();
    for (const f of rr.failed) { st.failed++; fail(f.why); messages.push({ title: "Slack reminder NOT sent", message: `${f.name}: ${f.why}`.slice(0, 200), priority: 5 }); }
  }
  // Show progress: the status lines (discord.ts, statusPass), each its own message in the DM of the message it answers, while
  // that person is still on the list. A line names only the courier's own number for that message; the DM and ts are this
  // courier's own (refs), and an edit goes to the DM and ts Slack answered the courier's own post with.
  st.status = await statusPass({
    dir, via: "slack", on: settings.progress === true, book: st.status, now, prefix: "PROMPIT: ",
    check: (s) => {
      const ref = Object.hasOwn(st.refs, s.reply_to) ? st.refs[s.reply_to] : null;
      if (!ref || !SLACK_DM_RE.test(ref[0]) || !SLACK_TS_RE.test(ref[1])) return `it answers no message this courier kept (it keeps the newest ${SLACK_REFS_MAX})`;
      if (!dmOf(ref[0])) return "the person it answers is no longer on the list";
      return null;
    },
    post: async (s, text) => {
      const ref = st.refs[s.reply_to];
      const a = await call("chat.postMessage", token, { channel: ref[0], text: slackEscape(text), mrkdwn: "false", unfurl_links: "false", unfurl_media: "false" });
      if (a.status === 429) return { ok: false, error: "rate-limited by Slack", retryAfterMs: a.retryAfterMs ?? 5_000 };
      if (a.status === 0) return { ok: false, error: slackCallProblem(a), keep: true };
      const ok = slackOk(a);
      if (!ok) return { ok: false, error: slackCallProblem(a) };
      return { ok: true, where: ref[0], id: typeof ok.ts === "string" && SLACK_TS_RE.test(ok.ts) ? ok.ts : "" };
    },
    edit: (p, _s, text) => slackStatusEdit(call, token, p.where, p.id, text, (c) => !!dmOf(c)),
  });
  if (settings.progress) {
    status.progress = true;
    status.status_today = { posted: st.status.posted, refused: st.status.refused };
    status.status_last_refused = st.status.last_refused;
    status.status_last_error = st.status.last_error;
    status.receipt_problem = st.receipt_problem ?? null;
    if (st.receipt_problem === SLACK_RECEIPT_SCOPE_PROBLEM) status.receipt_missing_scope = true;
  }
  status.today = { sent: st.sent, failed: st.failed };
  status.last_ok = st.last_ok;
  return { state: st, messages, status };
}

/** courier.json with a slack_bot_token placeholder line as its last setting, or null when it has the key already or the
 *  edit cannot be made safely (telegram.ts withTokenPlaceholder, verified the same way). */
export function withSlackTokenPlaceholder(text: string): string | null {
  return withTokenPlaceholder(text, "slack_bot_token", SLACK_TOKEN_PLACEHOLDER);
}
