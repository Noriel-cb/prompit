/* PROMPIT courier — Discord (v12.6): a message or a note a butler asked to
 * send, delivered to a Discord webhook. Dependency-free: Deno's own fetch.
 *
 * THE SAME FOUR RULES as the mail airlock (outbox.ts), for a chat channel:
 *   1. The webhook ADDRESSES live in courier.json, in this folder, never in a
 *      project: an address is itself the credential (whoever has it can post),
 *      so a butler writes only a destination's NICKNAME and never sees one.
 *      Which projects may use which nickname is connectors.json, which PROMPIT
 *      writes from the operator's settings; it holds no secret.
 *   2. Only DECLARED fields are read (kind, to, text). Nothing in a file is
 *      executed; a filename is a filename.
 *   3. Content goes only where a person approved it to go. The one exception is
 *      a note (kind "notify") to the destination the operator marked as theirs,
 *      sent without a tap within a daily cap, and never when it holds a link: an
 *      auto-sent link is a way for text to reach a third party the operator did
 *      not see. Every message is sent with mentions off and link previews off.
 *   4. Destinations are an allowlist per project (connectors.json routes), and
 *      the process may reach discord.com only because its generated permission
 *      line says so.
 *
 * An address never leaves this module in any text: Deno's own network errors
 * quote the URL (in the error's `cause`, measured on 2.9.6), so every error is
 * scrubbed before it reaches a receipt (which
 * sits in the PROJECT, where the model can read it), the status file or a
 * Gotify message.
 */

import { discordCandidates, discordFileCandidates, takeFiles, takeImages, approvedImage, ruledImage, namesImage, imageForm, type ImageFetch, type FrozenImage,
  approvedVideo, namesVideo, ruledVideo, type FrozenVideo, DISCORD_VIDEO_MAX_BYTES, type FrozenFile, approvedFile, ruledFile, namesFile, FILE_CAP_BYTES, isDocExt, type FrozenDoc } from "./images.ts";

export const DISCORD_TEXT_MAX = 1_900;
/** The same rule as PROMPIT's CONNECTOR_NAME_RE (prompit_state.ts). */
export const DISCORD_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** A Discord webhook address, and nothing else: the only host this module may
 *  post to. */
export const DISCORD_WEBHOOK_RE = /^https:\/\/discord\.com\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,200}$/;
/** Sites that are Discord's but not the one this module posts to (v12.28): named by these fixed
 *  words when a pasted address uses one, never by the pasted text. */
const DISCORD_OTHER_HOSTS = ["ptb.discord.com", "canary.discord.com", "www.discord.com", "discordapp.com", "ptb.discordapp.com", "canary.discordapp.com", "www.discordapp.com"];

/** Why a pasted value is not a Discord webhook address, or null when DISCORD_WEBHOOK_RE accepts it
 *  (v12.28). The operator, 2 October 2026: an address copied from Discord was refused, DEPLOY said
 *  only "not a Discord webhook address", and nobody could tell which part was wrong without reading
 *  the secret. What is accepted does not change; this only names the part that fails, in fixed words
 *  that quote nothing of the value (the code after the number is the password). No text here holds
 *  "://": PROMPIT withholds every report string that does (readCourierStatus). */
export function webhookProblem(url: string): string | null {
  if (DISCORD_WEBHOOK_RE.test(url)) return null;
  const whole = "paste the whole address that Copy Webhook URL gives";
  if (/[\s\p{Cf}]/u.test(url)) return "there is a space, a line break or an invisible character inside the quotes";
  if (/^[A-Za-z0-9_-]{20,200}$/.test(url)) return "only the code was pasted: " + whole;
  if (/^\d{5,25}\/[A-Za-z0-9_-]+$/.test(url)) return "the start of the address is missing: " + whole;
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([\s\S]*)$/.exec(url);
  if (!m) return "it is not a web address: " + whole;
  const scheme = m[1], host = m[2], rest = m[3];
  if (scheme.toLowerCase() === "http") return "it begins with http, not https";
  if (scheme.toLowerCase() !== "https") return "it is not a web address that begins with https: " + whole;
  if (scheme !== "https") return "https is written with capitals: write it in lower case";
  const h = host.toLowerCase();
  if (h !== "discord.com") {
    const other = DISCORD_OTHER_HOSTS.find((x) => x === h);
    return other ? `the site is ${other}, not discord.com: change only that part to discord.com` : "the site is not discord.com";
  }
  if (host !== "discord.com") return "discord.com is written with capitals: write it in lower case";
  if (/^\/channels\//i.test(rest)) return "it is a channel's link, not a webhook's: in the webhook's settings press Copy Webhook URL";
  if (/^\/api\/v\d+\/webhooks\//i.test(rest)) return "it has an API version in it (/api/v…/webhooks/): the courier takes /api/webhooks/ with no version";
  if (!rest.startsWith("/api/webhooks/")) return "after discord.com it does not read /api/webhooks/";
  const tail = rest.slice("/api/webhooks/".length);
  const slash = tail.indexOf("/");
  const id = slash === -1 ? tail : tail.slice(0, slash);
  if (!id) return "the number after /webhooks/ is missing";
  if (!/^\d+$/.test(id)) return "the number after /webhooks/ is not all digits";
  if (id.length < 5 || id.length > 25) return "the number after /webhooks/ is too short or too long: part of it may be cut off";
  const code = slash === -1 ? "" : tail.slice(slash + 1);
  if (!code) return "the code after the number is missing";
  const bad = code.search(/[^A-Za-z0-9_-]/);
  if (bad !== -1) {
    const c = code[bad];
    if (c === "/" && bad === code.length - 1) return "it ends with a / after the code: delete it";
    if (c === "/") return "there is more after the code (another /): delete everything after the code";
    if (c === "?" || c === "#") return `something follows the code (from a ${c} on): delete everything after the code`;
    return "the code has a character a webhook code never has";
  }
  if (code.length < 20) return "the code is too short: part of it may be cut off";
  if (code.length > 200) return "the code is too long";
  return "it is not in the form of a Discord webhook address";
}
/** The same test as PROMPIT's NOTIFY_LINK_RE (prompit_outbox.ts), pinned by a
 *  test: a note holding a link waits for the operator. */
export const NOTIFY_LINK_RE = /https?:\/\/|www\./i;
/** Discord's SUPPRESS_EMBEDS message flag: no link previews are built. */
export const SUPPRESS_EMBEDS = 4;
/** A claim older than this is abandoned (as CLAIM_STALE_MS in outbox.ts). */
export const DISCORD_CLAIM_STALE_MS = 5 * 60_000;

/** Where a receipt goes in `dir` (v12.29, the bug sweep): `name`, or, when a receipt of that name is
 *  already there (a request file name used again), the name with .2, .3 … before ".json". A receipt
 *  is never written over another; PROMPIT only counts them. */
export function receiptPath(dir: string, name: string): string {
  const free = (n: string) => { try { Deno.lstatSync(`${dir}/${n}`); return false; } catch { return true; } };
  if (free(name)) return `${dir}/${name}`;
  const stem = name.replace(/\.json$/i, "");
  for (let i = 2; i < 1000; i++) if (free(`${stem}.${i}.json`)) return `${dir}/${stem}.${i}.json`;
  return `${dir}/${stem}.${Date.now()}.json`;
}

/** Stamp a just-claimed file with the time of the claim (v12.29). Best effort: a claim that cannot be
 *  stamped still stands, aged as its request was. */
export function stampClaim(path: string, now: Date): void {
  try { Deno.utimeSync(path, now, now); } catch { /* aged as the request */ }
}
/** A request rate-limited this many times is filed as failed, not retried
 *  for ever. */
export const DISCORD_MAX_RETRIES = 5;

/* ------------------------------- the bot (v12.30) -------------------------------
 *
 * The operator's own Discord bot: one token in courier.json (discord_bot_token), never anywhere else,
 * never in any text this courier writes. It posts to a channel by ID, as a webhook would, and it can
 * READ a channel it was let into. Same host as the webhooks (discord.com:443), so the permission line
 * does not change for it. What a token can do is wider than what a webhook address can (every channel
 * the bot was added to), which is why the courier only ever names the channels in connectors.json.
 */
export const DISCORD_API = "https://discord.com/api/v10";
/** Discord asks HTTP clients to name themselves in this form. */
export const DISCORD_USER_AGENT = "DiscordBot (prompit-courier, 0.2.1)";
/** A Discord ID (a channel, a message, a user). */
export const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;
/** The first second of 2015, where Discord's IDs count from. */
export const DISCORD_EPOCH_MS = 1_420_070_400_000;
/** A bot token's form: three parts with dots between. */
export const DISCORD_BOT_TOKEN_RE = /^[A-Za-z0-9_-]{20,100}\.[A-Za-z0-9_-]{4,20}\.[A-Za-z0-9_-]{20,200}$/;
/** The placeholder courier.json holds until the token is pasted; the same words as PROMPIT's DEPLOY. */
export const BOT_TOKEN_PLACEHOLDER = "PASTE-THE-DISCORD-BOT-TOKEN";
/** A message read is kept to this many characters. */
export const DISCORD_READ_TEXT_MAX = 4_000;
/** Messages asked for per read. */
export const DISCORD_READ_PAGE = 100;
/** Where a support channel's messages wait for PROMPIT, and where PROMPIT puts the replies, both in
 *  the courier's own folder. */
export const SUPPORT_IN_DIR = "support-in";
export const SUPPORT_OUT_DIR = "support-out";
/** v12.44: where a hall's messages wait for PROMPIT to route them, and where PROMPIT puts its answers to the hall's
 *  commands, both in the courier's own folder (as support's). No model can write either. */
export const HALL_IN_DIR = "hall-in";
export const HALL_OUT_DIR = "hall-out";
/** An issue desk's tickets wait for PROMPIT here, and PROMPIT puts its fixed receipts here, both in the courier's own folder
 *  (as support's). No model can write either. */
export const ISSUES_IN_DIR = "issues-in";
export const ISSUES_OUT_DIR = "issues-out";
/** Defaults and ceilings for a read (the same numbers as PROMPIT's sanitizeConnectors). An issue desk's own three (tickets a
 *  person a rolling day, follow-ups a ticket, the account's least age in days, 0 = none) are read only in that mode, and so
 *  are the pictures a ticket may bring with its follow-ups when its Screenshots switch is on (at most IMAGES_PER_MESSAGE). */
export const READ_LIMITS = {
  butler: { per_author_hour: 30, daily_files: 300 },
  support: { per_author_hour: 5, daily_files: 500 },
  hall: { per_author_hour: 30, daily_files: 300 },
  issues: { per_author_hour: 5, daily_files: 50 },
  per_author_hour_max: 120, daily_files_max: 2000, reply_daily_cap: 200, reply_daily_cap_max: 1000,
  per_author_day: 1, per_author_day_max: 5, follow_ups: 3, follow_ups_max: 10, min_account_days: 7, min_account_days_max: 365,
  shots_per_ticket: 2, shots_per_ticket_max: 4,
};

/** The Discord ID for a moment: the courier starts reading from "now", never from older history. */
export function snowflakeAt(ms: number): string {
  return (BigInt(Math.max(0, Math.floor(ms) - DISCORD_EPOCH_MS)) << 22n).toString();
}

/** Is Discord ID `a` later than `b`? IDs grow with time; compared as numbers, never as text. */
export function snowflakeAfter(a: string, b: string): boolean {
  try { return BigInt(a) > BigInt(b); } catch { return false; }
}

/** Why a pasted value is not a bot token, or null (v12.30). Fixed words that quote nothing of it: the
 *  token is the bot's password. */
export function botTokenProblem(token: string): string | null {
  if (DISCORD_BOT_TOKEN_RE.test(token)) return null;
  if (/^bot\s/i.test(token)) return "it starts with Bot and a space: paste only the token";
  if (/[\s\p{Cf}]/u.test(token)) return "there is a space, a line break or an invisible character inside the quotes";
  if (/:\/\//.test(token)) return "it is a web address, not a bot token: in the Developer Portal open Bot and press Reset Token";
  if (/^\d{17,20}$/.test(token)) return "it is a number (an application, channel or user ID), not the bot token";
  if (/^[A-Za-z0-9_-]{32}$/.test(token)) return "it looks like the Client Secret from OAuth2, not the bot token: open Bot and press Reset Token";
  const parts = token.split(".");
  if (parts.length < 3) return "a bot token has three parts with dots between them, and part of it is missing";
  if (parts.length > 3) return "a bot token has three parts with dots between them, and this has more: something was pasted with it";
  return "it is not in the form of a Discord bot token";
}

/** courier.json's bot token, or "" when it is absent or still the placeholder. */
export function botTokenFrom(raw: unknown): string {
  const t = String(raw ?? "").trim();
  return t && !/^PASTE-/i.test(t) ? t : "";
}

/** The longest the courier ever waits on a Discord rate limit: Retry-After is capped here. */
export const RETRY_AFTER_MAX_MS = 3_600_000;

/** v12.39: does a stored rate-limit wait still hold? Only while it lies ahead by no more than RETRY_AFTER_MAX_MS; further ahead,
 *  the clock moved back after it was set (a machine that booted hours fast, 5 October 2026), and the wait is over. */
export function rateLimitHolds(at: string | null | undefined, now: Date): boolean {
  if (!at) return false;
  const t = Date.parse(at);
  return t > now.getTime() && t - now.getTime() <= RETRY_AFTER_MAX_MS;
}

export interface DiscordBotAnswer { status: number; body: unknown; retryAfterMs?: number; error?: string }
/** One call to Discord's API as the bot. Injected in tests. v12.70: PUT is only ever the receipt (botReact) and PATCH
 *  only ever the edit of a status line this courier posted (botEdit). */
export type DiscordBotCall = (method: "GET" | "POST" | "DELETE" | "PUT" | "PATCH", path: string, token: string, body?: unknown) => Promise<DiscordBotAnswer>;

/** Remove a Discord bot token (by value and by Discord's three-segment token pattern) plus any URLs from error strings. */
export function scrubDiscordToken(s: string, token = ""): string {
  return scrubAddresses(token.length >= 20 ? s.split(token).join("<token withheld>") : s)
    .replace(/[A-Za-z0-9_-]{20,100}\.[A-Za-z0-9_-]{4,20}\.[A-Za-z0-9_-]{20,200}/g, "<token withheld>");
}

export const discordBotCall: DiscordBotCall = async (method, path, token, body) => {
  // The token is never in a message: Deno's errors quote the URL (no token in it) and never the
  // headers; it is removed by value and by pattern as well, in case anything ever echoes it.
  const scrub = (s: string) => scrubDiscordToken(s, token);
  try {
    const r = await fetch(DISCORD_API + path, {
      method,
      headers: { "authorization": `Bot ${token}`, "user-agent": DISCORD_USER_AGENT, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text().catch(() => "");
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (r.status === 429) {
      let after = Number(r.headers.get("retry-after")) || 5;
      const ra = parsed && typeof parsed === "object" ? Number((parsed as Record<string, unknown>).retry_after) : NaN;
      if (Number.isFinite(ra) && ra > 0) after = ra;
      return { status: 429, body: parsed, retryAfterMs: Math.min(RETRY_AFTER_MAX_MS, Math.max(1_000, after * 1000)) };
    }
    return { status: r.status, body: parsed };
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : "";
    const msg = e instanceof Error ? e.message : String(e);
    return { status: 0, body: null, error: scrub(cause ? `${msg}: ${cause}` : msg).slice(0, 300) };
  }
};

/** What a refused bot call means, in fixed words (never "://": PROMPIT withholds such report lines). */
export function botCallProblem(a: DiscordBotAnswer, doing: "read" | "post"): string {
  if (a.status === 0) return `could not reach Discord: ${a.error ?? "no answer"}`;
  const code = a.body && typeof a.body === "object" ? Number((a.body as Record<string, unknown>).code) : NaN;
  const c = Number.isFinite(code) ? ` (Discord code ${code})` : "";
  if (a.status === 401) return "Discord refused the bot token: it was reset or mistyped. Paste the current one (Developer Portal, Bot, Reset Token)" + c;
  // v12.34: a person who does not accept direct messages from the bot, and opening them too fast.
  if (code === 50007) return "this person does not accept direct messages from the bot" + c;
  if (code === 40003) return "Discord says the bot is opening direct messages too fast" + c;
  if (a.status === 403 && code === 50001) return "the bot cannot see this channel: add the bot to the server and let it View Channel and Read Message History there" + c;
  if (a.status === 403) return (doing === "read" ? "the bot may not read this channel: give it View Channel and Read Message History" : "the bot may not post here: give it Send Messages (and Read Message History to reply)") + c;
  if (a.status === 404) return "there is no channel with this ID, or the bot is not in its server" + c;
  if (a.status === 429) return "rate limited by Discord";
  if (a.status === 400) return "Discord refused the request as malformed" + c;
  return `Discord answered ${a.status}` + c;
}

/** Post one message to a channel as the bot: mentions off, link previews off, and a reply to
 *  `replyTo` when given (Discord quotes it; a message that is gone is not an error). v12.34: `mention`
 *  lets that one person be pinged (the note to a member who cannot be messaged), and a refusal carries
 *  Discord's code. */
export async function botPost(call: DiscordBotCall, token: string, channel: string, content: string, replyTo?: string, mention?: string): Promise<{ ok: true; id: string } | { ok: false; retryAfterMs?: number; error: string; code?: number }> {
  const body: Record<string, unknown> = { content, allowed_mentions: { parse: [], ...(mention && DISCORD_SNOWFLAKE_RE.test(mention) ? { users: [mention] } : {}) }, flags: SUPPRESS_EMBEDS };
  if (replyTo && DISCORD_SNOWFLAKE_RE.test(replyTo)) body.message_reference = { message_id: replyTo, fail_if_not_exists: false };
  const a = await call("POST", `/channels/${channel}/messages`, token, body);
  if (a.status === 200 || a.status === 201) {
    const id = a.body && typeof a.body === "object" ? String((a.body as Record<string, unknown>).id ?? "") : "";
    return { ok: true, id: id.replace(/[^0-9]/g, "").slice(0, 25) };
  }
  if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs ?? 5_000, error: "rate limited by Discord" };
  const code = a.body && typeof a.body === "object" ? Number((a.body as Record<string, unknown>).code) : NaN;
  return { ok: false, error: botCallProblem(a, "post"), ...(Number.isFinite(code) ? { code } : {}) };
}

/** v12.70: the receipt, 👀 under a message the courier kept, in the path's own encoding. */
export const RECEIPT_EMOJI = "\u{1F440}";
export const RECEIPT_EMOJI_PATH = encodeURIComponent(RECEIPT_EMOJI);

/** v12.70: react with the receipt to one message, as the bot. Both IDs are checked as Discord IDs before they go into the
 *  path; nothing else can. */
export async function botReact(call: DiscordBotCall, token: string, channel: string, message: string): Promise<{ ok: true } | { ok: false; retryAfterMs?: number; error: string; refused?: boolean }> {
  if (!DISCORD_SNOWFLAKE_RE.test(channel) || !DISCORD_SNOWFLAKE_RE.test(message)) return { ok: false, error: "not a Discord message" };
  const a = await call("PUT", `/channels/${channel}/messages/${message}/reactions/${RECEIPT_EMOJI_PATH}/@me`, token);
  if (a.status === 204 || a.status === 200) return { ok: true };
  if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs ?? 5_000, error: "rate limited by Discord" };
  const code = a.body && typeof a.body === "object" ? Number((a.body as Record<string, unknown>).code) : NaN;
  // A missing permission is said and waited out (RECEIPT_RETRY_MS); anything else skips this one receipt only.
  if (a.status === 403) return { ok: false, refused: true, error: "the bot may not react in this channel: give it Add Reactions (and Read Message History)" + (Number.isFinite(code) ? ` (Discord code ${code})` : "") };
  return { ok: false, error: botCallProblem(a, "post") };
}

/** v12.70: replace the text of a status line this courier posted. `message` comes only from Discord's answer to the
 *  courier's own post (StatusPost), never from a file. Mentions and link previews off, as every post. */
export async function botEdit(call: DiscordBotCall, token: string, channel: string, message: string, content: string): Promise<{ ok: true } | { ok: false; retryAfterMs?: number; error: string; gone?: boolean }> {
  if (!DISCORD_SNOWFLAKE_RE.test(channel) || !DISCORD_SNOWFLAKE_RE.test(message)) return { ok: false, error: "not a Discord message", gone: true };
  const a = await call("PATCH", `/channels/${channel}/messages/${message}`, token, { content, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
  if (a.status === 200) return { ok: true };
  if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs ?? 5_000, error: "rate limited by Discord" };
  // Someone deleted the line: it is not posted again.
  if (a.status === 404) return { ok: false, error: "the status line was deleted in Discord", gone: true };
  return { ok: false, error: botCallProblem(a, "post") };
}

/* ------------------------------- progress (v12.70) -------------------------------
 *
 * The operator, 24 October 2026: a person writing to a Prop through a connector could not tell whether the message had
 * arrived or was being worked on, sometimes for 25 minutes. With the operator's switch on for a connector (`progress`,
 * off until ticked; this courier's own copy, from connectors.json), the courier reacts with a receipt to each message it
 * keeps from someone who may give a Prop instructions, and posts ONE status line per task, as a reply to its message,
 * editing that line as the task moves.
 *
 * The words are this courier's own. PROMPIT writes into status-out/ only a phase and whole numbers (statusLine has no
 * field that holds text), so no model's words, no file's and no message's can reach a status line. The courier edits
 * only a message it posted itself (its ID is kept here, from Discord's or Telegram's answer, never read from a file),
 * at most once every STATUS_EDIT_GAP_MS, STATUS_EDITS_MAX times, and posts at most STATUS_POSTS_PER_DAY lines a day.
 * Switched off, every status file is removed unsent: nothing goes, and nothing waits for approval.
 */
export const STATUS_OUT_DIR = "status-out";
export const STATUS_EDIT_GAP_MS = 20_000;
/** The last line of a task goes this soon after the one before it. */
export const STATUS_FINAL_GAP_MS = 3_000;
export const STATUS_EDITS_MAX = 40;
export const STATUS_POSTS_PER_DAY = 100;
/** A line not ended for this long is from a task PROMPIT no longer runs: removed, not posted. */
export const STATUS_STALE_MS = 6 * 3_600_000;
/** What the courier remembers of a line it posted, for later edits of the same task. */
export const STATUS_KEEP_MS = 48 * 3_600_000;
/** A connector that refused a receipt (no permission) is asked again after this. */
export const RECEIPT_RETRY_MS = 3_600_000;
/** The messages a channel's state remembers as kept, for checking what a status line answers. */
export const KEPT_MAX = 300;

export const STATUS_PHASES = ["queued", "waiting", "starting", "working", "checking", "done", "stopped", "retry", "gave_up"] as const;
export type StatusPhase = typeof STATUS_PHASES[number];
export interface StatusLine {
  via: "discord" | "telegram" | "slack"; to: string; reply_to: string; phase: StatusPhase;
  step: number; mins: number; retry_mins: number; outcome: "sent" | "approval" | "none" | ""; final: boolean;
}
const STATUS_KEYS = new Set(["kind", "via", "to", "reply_to", "phase", "step", "mins", "retry_mins", "outcome", "final", "at"]);
/** A status file's name: its connector and the message it answers. */
export const STATUS_NAME_RE = /^(discord|telegram|slack)-(\d{1,20})\.json$/;

/** One status file, strictly: every key known, every value of its kind; anything else is refused whole. */
export function parseStatusLine(raw: unknown, name: string): { item: StatusLine } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "not a status line" };
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!STATUS_KEYS.has(k)) return { error: "a status line holds only a phase and numbers" };
  const m = STATUS_NAME_RE.exec(name);
  if (!m || r.kind !== "status" || r.via !== m[1] || r.reply_to !== m[2]) return { error: "not a status line" };
  const phase = STATUS_PHASES.find((p) => p === r.phase);
  if (!phase) return { error: "a status line's phase is not known" };
  const int = (v: unknown, max: number) => v === undefined ? 0 : typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : NaN;
  const step = int(r.step, 100_000), mins = int(r.mins, 100_000), retry_mins = int(r.retry_mins, 10_000);
  if (![step, mins, retry_mins].every(Number.isFinite)) return { error: "a status line's numbers are not whole numbers in range" };
  const outcome = r.outcome === undefined ? "" : r.outcome === "sent" || r.outcome === "approval" || r.outcome === "none" ? r.outcome : null;
  if (outcome === null || (outcome && phase !== "done")) return { error: "a status line's outcome is not known" };
  if (r.final !== undefined && typeof r.final !== "boolean") return { error: "a status line's final is not true or false" };
  if (r.at !== undefined && (typeof r.at !== "string" || r.at.length > 40)) return { error: "a status line's time is not one" };
  const to = typeof r.to === "string" ? r.to : "";
  // Slack (26 November 2026): as Telegram, the fixed destination is the connector's own name.
  if (m[1] === "discord" ? !DISCORD_NAME_RE.test(to) : to !== m[1]) return { error: "a status line's destination is not one" };
  return { item: { via: m[1] as "discord" | "telegram" | "slack", to, reply_to: m[2], phase, step, mins, retry_mins, outcome, final: r.final === true } };
}

/** The courier's own words for a status line: a fixed sentence per phase, with the line's whole numbers. */
export function statusWords(s: StatusLine): string {
  const m = (n: number) => n < 1 ? "under a minute" : `${n} min`;
  const after = s.mins < 1 ? "" : ` after ${s.mins} min`;
  switch (s.phase) {
    case "queued": return "Got it. Starting soon.";
    case "waiting": return "Got it. Waiting its turn: another task is running.";
    case "starting": return "Working: starting the engine first.";
    case "working": return s.step > 0 ? `Working: step ${s.step}, ${m(s.mins)} in.` : `Working: ${m(s.mins)} in.`;
    case "checking": return `Working: checking its work, ${m(s.mins)} in.`;
    case "done": return `Done in ${m(s.mins)}. ` + (s.outcome === "sent" ? "The reply is on its way." : s.outcome === "approval" ? "The reply waits for the operator's approval." : "No reply was written.");
    case "stopped": return `Stopped${after}.`;
    case "retry": return `Stopped${after}. It will be tried again in ${m(Math.max(1, s.retry_mins))}.`;
    case "gave_up": return `Stopped${after}, and not tried again: the operator has the message.`;
  }
}

/** A status line the courier posted: where, its ID (from the connector's answer), what it says now, when it was last
 *  changed, and how many times it was edited. */
export interface StatusPost { where: string; id: string; text: string; at: number; edits: number }
/** The courier's memory of its status lines, per connector. */
export interface StatusBook {
  posts: Record<string, StatusPost>;
  day: string; posted: number; refused: number;
  last_refused: string | null; last_error: string | null; retry_at: string | null;
}
export function freshStatusBook(): StatusBook {
  return { posts: {}, day: "", posted: 0, refused: 0, last_refused: null, last_error: null, retry_at: null };
}
export type StatusSend = { ok: true; where?: string; id?: string } | { ok: false; error: string; retryAfterMs?: number; keep?: boolean; gone?: boolean };

/** One connector's status lines, from the courier's own status-out/ (`dir` ends in "/"). `on` is this courier's copy of
 *  the operator's switch; `check` says why a line may not go (its destination, the message it answers), `post` and
 *  `edit` talk to the connector. Every file is removed once it is done with: sent, refused, or switched off. */
export async function statusPass(o: {
  dir: string; via: "discord" | "telegram" | "slack"; on: boolean; book: StatusBook | undefined; now: Date; prefix: string;
  check: (s: StatusLine) => string | null;
  post: (s: StatusLine, text: string) => Promise<StatusSend>;
  edit: (p: StatusPost, s: StatusLine, text: string) => Promise<StatusSend>;
}): Promise<StatusBook> {
  const now = o.now.getTime();
  const b0 = { ...freshStatusBook(), ...(o.book ?? {}) };
  const today = localDay(o.now);
  const book: StatusBook = keepsDay(b0.day, today) ? { ...b0, day: today, posts: { ...b0.posts } } : { ...b0, day: today, posted: 0, refused: 0, posts: { ...b0.posts } };
  for (const [k, p] of Object.entries(book.posts)) if (!p || now - Math.min(Number(p.at) || 0, now) > STATUS_KEEP_MS) delete book.posts[k];
  const folder = o.dir + STATUS_OUT_DIR;
  let names: string[] = [];
  try { names = [...Deno.readDirSync(folder)].filter((e) => e.isFile && STATUS_NAME_RE.exec(e.name)?.[1] === o.via).map((e) => e.name).sort(); }
  catch { return book; }
  if (rateLimitHolds(book.retry_at, o.now)) return book;
  book.retry_at = null;
  const refuse = (why: string) => { book.refused++; book.last_refused = `${o.now.toISOString()} ${why}`.slice(0, 200); };
  for (const name of names) {
    const path = `${folder}/${name}`;
    let text: string, mtime = now;
    try { text = Deno.readTextFileSync(path); mtime = Deno.statSync(path).mtime?.getTime() ?? now; } catch { continue; }
    // Removed only while it still holds what was read: PROMPIT may have written the next line meanwhile.
    const remove = () => { try { if (Deno.readTextFileSync(path) === text) Deno.removeSync(path); } catch { /* gone, or next pass */ } };
    if (!o.on) { remove(); continue; }
    let raw: unknown = null;
    try { raw = JSON.parse(text); } catch { /* refused below */ }
    const p = parseStatusLine(raw, name);
    if ("error" in p) { refuse(p.error); remove(); continue; }
    const s = p.item;
    if (!s.final && now - mtime > STATUS_STALE_MS) { remove(); continue; }
    const why = o.check(s);
    if (why) { refuse(why); remove(); continue; }
    const words = o.prefix + statusWords(s);
    const key = name.slice(0, -".json".length);
    const had = Object.hasOwn(book.posts, key) ? book.posts[key] : null;
    let r: StatusSend;
    if (!had) {
      if (book.posted >= STATUS_POSTS_PER_DAY) { refuse(`today's ${STATUS_POSTS_PER_DAY} status lines went out already`); remove(); continue; }
      r = await o.post(s, words);
      if (r.ok && r.id && r.where) { book.posts[key] = { where: r.where, id: r.id, text: words, at: now, edits: 0 }; book.posted++; if (s.final) remove(); continue; }
    } else {
      if (had.text === words) { if (s.final) remove(); continue; }
      if (now - had.at < (s.final ? STATUS_FINAL_GAP_MS : STATUS_EDIT_GAP_MS)) continue;      // next pass
      if (!s.final && had.edits >= STATUS_EDITS_MAX) continue;                                 // only its last line now
      r = await o.edit(had, s, words);
      if (r.ok) { had.text = words; had.at = now; had.edits++; if (s.final) remove(); continue; }
    }
    if (r.ok) { book.last_error = "the connector did not say which message it posted"; remove(); continue; }
    if (r.retryAfterMs) { book.retry_at = new Date(now + r.retryAfterMs).toISOString(); break; }
    book.last_error = `${o.now.toISOString()} ${scrubAddresses(r.error)}`.slice(0, 200);
    if (r.keep) break;                      // no answer at all: everything waits for the next pass
    if (r.gone) delete book.posts[key];
    remove();
  }
  return book;
}

/** How a destination reaches its channel (v12.30): a webhook (post only) or the operator's bot (post,
 *  and read when `read` is set). Absent = webhook, as every destination was before v12.30. */
export type DiscordKind = "webhook" | "bot";
/** A bot channel the courier reads (v12.30). "butler": only the listed users, each kept message a file
 *  in the project's inbox/discord/ (`inbox`). "support": anyone in the channel, each kept message a
 *  file in the courier's own support-in/, which PROMPIT takes into its queue beside the server; the
 *  project never holds it. */
/** v12.44, "hall": one channel for several Props. Only the listed users, as a Prop channel, but each kept message is a file
 *  in the courier's own hall-in/, which PROMPIT routes to one Prop or takes as a command. The members (address and project
 *  NAME) are here only so a member's post goes out with its address in front: a Prop cannot sign as another. */
export interface DiscordRead {
  mode: "butler" | "support" | "hall" | "issues";
  /** The project's name, for messages and the report. */
  project: string;
  /** Prop mode: absolute path of the project's inbox/discord folder. */
  inbox?: string;
  /** Prop mode: the Discord user IDs whose messages are kept (at least one). */
  allow_from: string[];
  /** Messages kept per person per hour; the rest are dropped and counted. */
  per_author_hour: number;
  /** Messages kept per day from this channel; the rest are dropped and counted. */
  daily_files: number;
  /** support mode: automatic replies a day, counted here as well as in PROMPIT. */
  reply_daily_cap: number;
  /** support mode (v12.34): answered in private, in each person's direct messages. issues mode: tickets taken in private,
   *  each continued in the direct messages of the person who filed it. */
  private?: boolean;
  /** hall mode (v12.44): the Props it reaches, by address and project name. */
  members?: { address: string; project: string }[];
  /** hall mode: the operator's rule that PROMPIT's answers to commands go without approval. */
  answers_auto?: true;
  /** issues mode: tickets one person may file in a rolling 24 hours, follow-ups (replies) one ticket takes, and the least age
   *  of the author's Discord account in days (0 = none). Present only in that mode. */
  per_author_day?: number;
  follow_ups?: number;
  min_account_days?: number;
  /** issues mode: the operator's Screenshots switch (absent = off: attachments stay names only), and the pictures one ticket
   *  takes, counting its follow-ups. Pictures come from anyone in the channel, so only kept tickets bring them. */
  screenshots?: true;
  shots_per_ticket?: number;
  /** issues mode: the channel a question ticket's note may point to; a note naming any other channel is not posted. */
  questions_to?: string;
}
/** `auto_send` (v12.36): the operator switched approval off for this destination, which is the one they
 *  marked as theirs. A message to it goes out under the same rules as a note to the operator (the daily
 *  cap, no link, the length limit); a message to any other destination still waits for them. Only ever
 *  true on the destination marked `mine`: the parser drops it anywhere else. */
export interface DiscordDestination { name: string; mine: boolean; kind?: DiscordKind; channel?: string; read?: DiscordRead; auto_send?: true }
export interface DiscordRoute { project: string; outbox: string; allow: string[] }
export interface ConnectorsFile {
  /** `images` (v12.53): the operator switched images on for Discord. Absent = off: no attachment is ever fetched. */
  /** `progress` (v12.70): receipts and status lines go without approval, in the channels the bot reads for a Prop. */
  /** `videos` (v12.85): a message may carry one video, which goes the way the message goes (images.ts, approvedVideo and
   *  ruledVideo). Absent = off. */
  /** `files` (Files): a message may carry one file, which goes the way the message goes (images.ts, approvedFile and
   *  ruledFile). Absent = off. */
  discord: { enabled: boolean; destinations: DiscordDestination[]; mine_daily_cap: number; images?: true; progress?: true; videos?: true; files?: true };
  routes: DiscordRoute[];
}
export type DiscordItem = { kind: "message"; to: string; text: string; reply_to?: string } | { kind: "notify"; text: string };

/** Today's counters and the last outcome, kept in courier.state.json. */
export interface DiscordDay {
  day: string; sent: number; failed: number; auto: number;
  last_ok: string | null; last_error: string | null; retry_at: string | null;
  /** Rate-limit retries per request name, today. */
  retries: Record<string, number>;
  /** Test posts today (v12.8); optional, so a state file written before it still loads. */
  tests?: number;
  /** Automatic support replies sent today, per destination (v12.30). */
  support?: Record<string, number>;
  /** v12.44: PROMPIT's answers to a hall's commands sent today without approval, per destination. */
  hall?: Record<string, number>;
  /** An issue desk's receipts sent today, per destination (within its reply_daily_cap). */
  issues?: Record<string, number>;
  /** v12.33: the message IDs that got an automatic reply, newest last, kept across days (at most
   *  AUTO_DONE_MAX): a second automatic reply to the same message is refused. */
  auto_done?: string[];
  /** v12.85: videos sent today, every route together (the day's limit is VIDEOS_PER_DAY); optional, as `tests` is. */
  videos?: number;
  /** Files: files sent today, every route together (the day's limit is FILES_PER_DAY); optional, as `videos` is. */
  files?: number;
}

/** How many automatically answered message IDs the courier remembers (v12.33). */
export const AUTO_DONE_MAX = 2000;

export function freshDiscordDay(day = ""): DiscordDay {
  return { day, sent: 0, failed: 0, auto: 0, last_ok: null, last_error: null, retry_at: null, retries: {}, tests: 0 };
}

/** The file PROMPIT writes here to ask for one test post (v12.8); the same name as
 *  DISCORD_TEST_FILE in prompit_deploy.ts, pinned by a test. */
export const DISCORD_TEST_FILE = "discord-test.json";
/** The fixed line a test posts. PROMPIT's request names a nickname and nothing else. */
export const DISCORD_TEST_TEXT = "PROMPIT connection test: the courier can post to this channel.";
/** A test request older than this is refused rather than posted late. */
export const DISCORD_TEST_STALE_MS = 10 * 60_000;
/** At most this many test posts a day. */
export const DISCORD_TESTS_PER_DAY = 20;
/** What the last test did, kept in courier.state.json and reported in courier.status.json. */
export interface DiscordTest { id: string; to: string; at: string; outcome: "sent" | "failed"; detail: string; via?: "bot" | "webhook"; channel?: string }

/** What one pass added to the Discord counters, for the digest. The first
 *  pass of a new day starts them at zero, so it is counted from zero, not from
 *  yesterday's totals. */
export function discordDelta(before: DiscordDay | undefined, after: DiscordDay | undefined): { sent: number; failed: number } {
  if (!after) return { sent: 0, failed: 0 };
  const was = before && before.day === after.day ? before : null;
  return { sent: Math.max(0, after.sent - (was?.sent ?? 0)), failed: Math.max(0, after.failed - (was?.failed ?? 0)) };
}

/** Every address in a text, withheld. */
export function scrubAddresses(s: string): string {
  return String(s ?? "").replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<address withheld>");
}

/** A bot destination's read settings, strictly (v12.30). Numbers are clamped to READ_LIMITS. */
function parseRead(raw: unknown, name: string): DiscordRead | { error: string } {
  const bad = { error: `connectors.json: destination ${name}'s read settings are not usable` };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad;
  const r = raw as Record<string, unknown>;
  const mode = r.mode === "butler" || r.mode === "support" || r.mode === "hall" || r.mode === "issues" ? r.mode : null;
  if (!mode) return bad;
  const allow_from = [...new Set((Array.isArray(r.allow_from) ? r.allow_from : []).map((x) => String(x ?? "").trim()).filter((x) => DISCORD_SNOWFLAKE_RE.test(x)))].slice(0, 50);
  const inbox = String(r.inbox ?? "");
  if (mode === "butler" && (!/^([a-zA-Z]:[\\/]|\/)/.test(inbox) || !allow_from.length)) return bad;
  // v12.44: a hall needs who may write and at least one member, each with an address of its own.
  const members: { address: string; project: string }[] = [];
  if (mode === "hall") {
    if (!allow_from.length || !Array.isArray(r.members)) return bad;
    for (const x of r.members.slice(0, 12)) {
      const m = (x && typeof x === "object" && !Array.isArray(x) ? x : {}) as Record<string, unknown>;
      const address = String(m.address ?? "");
      if (!DISCORD_NAME_RE.test(address) || members.some((y) => y.address === address)) return bad;
      members.push({ address, project: String(m.project ?? "?").slice(0, 60) });
    }
    if (!members.length) return bad;
  }
  const num = (v: unknown, dflt: number, max: number) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 1 ? Math.min(max, n) : dflt;
  };
  const dflt = READ_LIMITS[mode];
  // An issue desk's numbers may be 0 where 0 means something (no follow-ups, no age floor): only a number that is not one
  // takes the default.
  const num0 = (v: unknown, d: number, max: number) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(max, Math.floor(v)) : d;
  return {
    mode, project: String(r.project ?? "?").slice(0, 60),
    ...(mode === "butler" ? { inbox } : {}),
    allow_from: mode === "butler" || mode === "hall" ? allow_from : [],
    per_author_hour: num(r.per_author_hour, dflt.per_author_hour, READ_LIMITS.per_author_hour_max),
    daily_files: num(r.daily_files, dflt.daily_files, READ_LIMITS.daily_files_max),
    reply_daily_cap: num(r.reply_daily_cap, READ_LIMITS.reply_daily_cap, READ_LIMITS.reply_daily_cap_max),
    // v12.34: only a support channel is answered in private, and an issue desk takes tickets in private; the key is there only
    // when it is.
    ...((mode === "support" || mode === "issues") && r.private === true ? { private: true } : {}),
    ...(mode === "hall" ? { members, ...(r.answers_auto === true ? { answers_auto: true as const } : {}) } : {}),
    ...(mode === "issues" ? {
      per_author_day: num0(r.per_author_day, READ_LIMITS.per_author_day, READ_LIMITS.per_author_day_max),
      follow_ups: num0(r.follow_ups, READ_LIMITS.follow_ups, READ_LIMITS.follow_ups_max),
      min_account_days: num0(r.min_account_days, READ_LIMITS.min_account_days, READ_LIMITS.min_account_days_max),
      shots_per_ticket: num(r.shots_per_ticket, READ_LIMITS.shots_per_ticket, READ_LIMITS.shots_per_ticket_max),
      ...(r.screenshots === true ? { screenshots: true as const } : {}),
      ...(typeof r.questions_to === "string" && DISCORD_SNOWFLAKE_RE.test(r.questions_to) ? { questions_to: r.questions_to } : {}),
    } : {}),
  };
}

/** v12.44: the address a hall puts in front of a member's post, or null: the route's project is not one of its Props. */
export function hallAddressOf(row: DiscordDestination | undefined, project: string): string | null {
  if (!row || row.kind !== "bot" || row.read?.mode !== "hall") return null;
  return row.read.members?.find((m) => m.project === project)?.address ?? null;
}

/** connectors.json, strictly: anything it does not name is dropped, and a
 *  file that does not hold together reads as Discord switched off. */
export function parseConnectorsFile(raw: string): ConnectorsFile | { error: string } {
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw); } catch { return { error: "connectors.json is not JSON" }; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "connectors.json is not a JSON object" };
  const d = (o.discord && typeof o.discord === "object" ? o.discord : {}) as Record<string, unknown>;
  const names = new Set<string>();
  const channels = new Set<string>();
  const destinations: DiscordDestination[] = [];
  let mine = false;
  for (const x of Array.isArray(d.destinations) ? d.destinations : []) {
    const r = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const name = String(r.name ?? "");
    if (!DISCORD_NAME_RE.test(name) || names.has(name) || destinations.length >= 16) return { error: `connectors.json: a destination name is not usable (${JSON.stringify(r.name)})` };
    if (r.mine === true && mine) return { error: "connectors.json: more than one destination is marked as the operator's" };
    if (r.mine === true) mine = true;
    names.add(name);
    // v12.30: a bot channel, and what the courier reads from it. A destination with no kind is a
    // webhook, as every destination was before, so an older connectors.json reads exactly as it did.
    // v12.36: approval switched off for the destination marked as the operator's, and for that one only.
    const auto = r.mine === true && r.auto_send === true ? { auto_send: true as const } : {};
    if (r.kind === undefined || r.kind === "webhook") { destinations.push({ name, mine: r.mine === true, ...auto }); continue; }
    if (r.kind !== "bot") return { error: `connectors.json: destination ${name} is of a kind this courier does not know` };
    const channel = String(r.channel ?? "");
    if (!DISCORD_SNOWFLAKE_RE.test(channel)) return { error: `connectors.json: destination ${name} has no usable channel ID` };
    if (channels.has(channel)) return { error: `connectors.json: two destinations name the same channel (${name})` };
    channels.add(channel);
    const read = r.read === undefined || r.read === null ? undefined : parseRead(r.read, name);
    if (read && "error" in read) return read;
    // v12.33: notes to the operator go out without a tap; on a support channel the public would read them.
    if (read && read.mode === "support" && r.mine === true) return { error: `connectors.json: ${name} is a support channel, so it cannot also be marked as the operator's` };
    // And an issue desk: anyone in it reads what is posted there.
    if (read && read.mode === "issues" && r.mine === true) return { error: `connectors.json: ${name} is an issue desk, so it cannot also be marked as the operator's` };
    destinations.push({ name, mine: r.mine === true, kind: "bot", channel, ...auto, ...(read ? { read } : {}) });
  }
  const cap = Number(d.mine_daily_cap);
  const routes: DiscordRoute[] = [];
  for (const x of Array.isArray(o.routes) ? o.routes : []) {
    const r = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const outbox = String(r.outbox ?? "");
    const allow = Array.isArray(r.allow) ? r.allow.map(String) : [];
    if (!/^([a-zA-Z]:[\\/]|\/)/.test(outbox) || !allow.length || allow.some((a) => !names.has(a))) return { error: `connectors.json: route ${JSON.stringify(String(r.project ?? "?").slice(0, 60))} is not usable` };
    routes.push({ project: String(r.project ?? "?").slice(0, 60), outbox, allow });
  }
  return {
    discord: { enabled: d.enabled === true, destinations, mine_daily_cap: Number.isFinite(cap) && cap >= 1 ? Math.min(200, Math.floor(cap)) : 20, ...(d.images === true ? { images: true as const } : {}), ...(d.progress === true ? { progress: true as const } : {}), ...(d.videos === true ? { videos: true as const } : {}), ...(d.files === true ? { files: true as const } : {}) },
    routes,
  };
}

/** The shape of a request, pending or approved: kind, to and text, nothing
 *  else. */
export function parseDiscordRequest(o: Record<string, unknown>): { item: DiscordItem } | { error: string } {
  const text = String(o.text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return { error: "text is empty" };
  if (text.length > DISCORD_TEXT_MAX) return { error: `text longer than ${DISCORD_TEXT_MAX} characters` };
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return { error: "text holds a control character" };
  if (o.kind === "notify") return { item: { kind: "notify", text } };
  if (o.kind !== "message") return { error: "not a Discord request" };
  const to = String(o.to ?? "").trim().toLowerCase();
  if (!DISCORD_NAME_RE.test(to)) return { error: "to is not a destination nickname" };
  // v12.30: a message may answer one message in a bot channel; Discord quotes it. Ignored for a
  // webhook, which cannot reply.
  if (o.reply_to === undefined || o.reply_to === null || o.reply_to === "") return { item: { kind: "message", to, text } };
  const reply_to = String(o.reply_to).trim();
  if (!DISCORD_SNOWFLAKE_RE.test(reply_to)) return { error: "reply_to is not a Discord message ID" };
  return { item: { kind: "message", to, text, reply_to } };
}

/** A support reply PROMPIT filed in the courier's support-out/approved/ (v12.30): to, reply_to, text,
 *  and who decided it. Never read from a project's outbox. */
export interface SupportReply { kind: "reply"; to: string; reply_to: string; text: string; decided_by: "support-auto" | "operator" }

export function parseSupportReply(o: Record<string, unknown>): { item: SupportReply } | { error: string } {
  if (o.kind !== "reply") return { error: "not a support reply" };
  if (o.decided !== "approve" || (o.decided_by !== "support-auto" && o.decided_by !== "operator")) return { error: "not approved" };
  const p = parseDiscordRequest({ kind: "message", to: o.to, text: o.text, reply_to: o.reply_to });
  if ("error" in p) return p;
  if (p.item.kind !== "message" || !p.item.reply_to) return { error: "reply_to is missing" };
  return { item: { kind: "reply", to: p.item.to, reply_to: p.item.reply_to, text: p.item.text, decided_by: o.decided_by } };
}

/** Is this raw file a Discord request (kind message or notify)? The mail pass
 *  asks, and leaves such a file for this module. */
export function isDiscordKind(raw: string): boolean {
  try { const o = JSON.parse(raw); return !!o && typeof o === "object" && (o.kind === "message" || o.kind === "notify"); } catch { return false; }
}

export type DiscordPost = (url: string, body: { content: string; allowed_mentions: { parse: string[] }; flags: number }) =>
  Promise<{ ok: true; id: string } | { ok: false; retryAfterMs?: number; error: string }>;

/** The one network call: POST to a webhook, wait for the message. */
export const discordPost: DiscordPost = async (url, body) => {
  try {
    const r = await fetch(url + "?wait=true", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text().catch(() => "");
    if (r.status === 429) {
      // v12.29 (the bug sweep): the header first, so a 429 whose body is not JSON (a proxy's HTML
      // page) still waits as long as it was told; the body's figure, when there is one, wins.
      let after = Number(r.headers.get("retry-after")) || 5;
      try { after = Number(JSON.parse(text).retry_after) || after; } catch { /* the header's, or 5 */ }
      return { ok: false, retryAfterMs: Math.min(RETRY_AFTER_MAX_MS, Math.max(1_000, after * 1000)), error: "rate limited by Discord" };
    }
    if (!r.ok) return { ok: false, error: `Discord answered ${r.status}: ${scrubAddresses(text).slice(0, 160)}` };
    let id = "";
    try { id = String(JSON.parse(text).id ?? ""); } catch { /* no body */ }
    return { ok: true, id: id.replace(/[^0-9]/g, "").slice(0, 25) };
  } catch (e) {
    // Deno 2.9.6 (measured): the message is only "fetch failed"; what went
    // wrong (refused, dns, tls) is in `cause`, and so is the whole address,
    // token and all. Both are kept, and scrubbed.
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : "";
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: scrubAddresses(cause ? `${msg}: ${cause}` : msg).slice(0, 300) };
  }
};

/** v12.53: one message WITH one image, to a webhook or as the bot. Injected in tests. v12.85: or with one video, attached
 *  the very same way. */
export type DiscordUpload = (
  target: { url: string } | { channel: string; token: string }, body: Record<string, unknown>, img: FrozenFile,
) => Promise<{ ok: true; id: string } | { ok: false; retryAfterMs?: number; error: string }>;

/** The upload, as Discord documents it: a form whose `payload_json` is the message and whose `files[0]` is the file the
 *  message's `attachments` names. The runtime writes the multipart body. Mentions and link previews stay off, as for
 *  every post; the error names no address and no token. */
export const discordUpload: DiscordUpload = async (target, body, img) => {
  const token = "token" in target ? target.token : "";
  const scrub = (s: string) => scrubDiscordToken(s, token);
  // v12.85: what the refusals call the file.
  const what = img.ext === "webm" || img.ext === "mp4" ? "video" : isDocExt(img.ext) ? "file" : "image";
  try {
    const form = imageForm({ payload_json: JSON.stringify({ ...body, attachments: [{ id: 0, filename: img.name }] }) }, "files[0]", img);
    const r = "url" in target
      ? await fetch(target.url + "?wait=true", { method: "POST", body: form, signal: AbortSignal.timeout(60_000) })
      : await fetch(`${DISCORD_API}/channels/${target.channel}/messages`, { method: "POST", headers: { "authorization": `Bot ${target.token}`, "user-agent": DISCORD_USER_AGENT }, body: form, signal: AbortSignal.timeout(60_000) });
    const text = await r.text().catch(() => "");
    if (r.status === 429) {
      let after = Number(r.headers.get("retry-after")) || 5;
      try { after = Number(JSON.parse(text).retry_after) || after; } catch { /* the header's, or 5 */ }
      return { ok: false, retryAfterMs: Math.min(RETRY_AFTER_MAX_MS, Math.max(1_000, after * 1000)), error: "rate limited by Discord" };
    }
    if (!r.ok) {
      let code = NaN;
      try { code = Number(JSON.parse(text).code); } catch { /* no body */ }
      // 40005: Discord's "request entity too large"; 50013: the bot may not attach files here.
      if (r.status === 413 || code === 40005) return { ok: false, error: `Discord refused the ${what} as too large for this channel` };
      if (r.status === 403) return { ok: false, error: `the bot may not post ${what === "image" ? "an image" : `a ${what}`} here: give it Send Messages and Attach Files` + (Number.isFinite(code) ? ` (Discord code ${code})` : "") };
      return { ok: false, error: `Discord answered ${r.status}` + (Number.isFinite(code) ? ` (Discord code ${code})` : "") };
    }
    let id = "";
    try { id = String(JSON.parse(text).id ?? ""); } catch { /* no body */ }
    return { ok: true, id: id.replace(/[^0-9]/g, "").slice(0, 25) };
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : "";
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: scrub(cause ? `${msg}: ${cause}` : msg).slice(0, 300) };
  }
};

/** Why the bot cannot post yet, or null (v12.30): fixed words, never the token. */
export function botReady(token: string): string | null {
  if (!token) return "no bot token is pasted in courier.json (discord_bot_token)";
  const why = botTokenProblem(token);
  return why ? `the bot token in courier.json is not usable: ${why}` : null;
}

function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** v12.39: does a count stamped with local day `stored` still count on `today`? The same day does. So does a day LATER than
 *  today, which only a clock that moved back after the stamp can leave: what was counted then is today's, so a daily cap is
 *  never started again by a clock change. The caller relabels it as today. An earlier day, or no day, starts a new one. */
export function keepsDay(stored: string | undefined, today: string): boolean {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  return stored === today || (typeof stored === "string" && re.test(stored) && re.test(today) && stored > today);
}

/** v12.75 (review g5 K1): a fresh epoch, a random id for one run of a connector's message numbering. Telegram's update numbers
 *  and Email's message numbers are the courier's, and they start again from the beginning when its state file is made afresh,
 *  the bot or the account changes, or the connector is reset; the epoch is what tells PROMPIT that "message 12" now is not the
 *  "message 12" of before. Random (never derived from a token or an address); written into every message file the courier
 *  hands PROMPIT for that connector. */
export function newEpoch(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

/** One pass over one route: approved messages and notes, and the operator's
 *  own notes under the auto-send rule (v12.36: and a message to the destination they marked as theirs,
 *  when they switched approval off for it; the same cap, the same link rule). Claims before sending (as the mail
 *  pass does), files each as sent or failed with a receipt, never with an
 *  address in it. A rate limit puts the request back and stops the pass. */
export async function deliverDiscord(
  route: DiscordRoute, conn: ConnectorsFile, webhooks: Record<string, string>, dayIn: DiscordDay, now: Date, post: DiscordPost = discordPost,
  // v12.30: a bot destination posts through the bot, with the token from courier.json.
  bot: { token: string; call: DiscordBotCall } = { token: "", call: discordBotCall },
  // v12.53: the courier's own folder, where PROMPIT froze an approved request's image, and what uploads one.
  img: { dir: string; upload?: DiscordUpload } | null = null,
): Promise<{ sent: string[]; failed: { name: string; why: string }[]; stuck: { name: string; why: string }[]; blocked: string | null; day: DiscordDay }> {
  const sent: string[] = []; const failed: { name: string; why: string }[] = []; const stuck: { name: string; why: string }[] = [];
  let blocked: string | null = null;
  const today = localDay(now);
  // v12.39: a day stamped later than today (the clock moved back since) keeps its counts, relabelled as today (keepsDay).
  const day: DiscordDay = keepsDay(dayIn.day, today) ? { ...dayIn, day: today, retries: { ...dayIn.retries } } : { ...freshDiscordDay(today), last_ok: dayIn.last_ok, last_error: dayIn.last_error, ...(dayIn.auto_done ? { auto_done: dayIn.auto_done } : {}) };
  if (!conn.discord.enabled) return { sent, failed, stuck, blocked, day };
  if (rateLimitHolds(day.retry_at, now)) return { sent, failed, stuck, blocked, day };
  day.retry_at = null;
  const nameOk = (n: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/.test(n);
  const approvedDir = `${route.outbox}/approved`;
  const mine = conn.discord.destinations.find((d) => d.mine) ?? null;
  const file = (folder: "sent" | "failed", name: string, base: Record<string, unknown>, extra: Record<string, unknown>) => {
    Deno.mkdirSync(`${route.outbox}/${folder}`, { recursive: true });
    Deno.writeTextFileSync(receiptPath(`${route.outbox}/${folder}`, name), JSON.stringify({ ...base, ...extra }, null, 2) + "\n");
  };
  // A claim left by a pass that died between sending and filing: filed once as
  // failed with the honest outcome, never sent again.
  try {
    for (const e of Deno.readDirSync(approvedDir)) {
      if (!e.isFile || !/\.json\.sending$/.test(e.name)) continue;
      const name = e.name.slice(0, -".sending".length);
      if (!nameOk(name)) continue;
      const src = `${approvedDir}/${e.name}`;
      let age = Infinity; try { const m = Deno.statSync(src).mtime; if (m) age = now.getTime() - m.getTime(); } catch { continue; }
      if (age < DISCORD_CLAIM_STALE_MS) continue;
      let base: Record<string, unknown> = {};
      try { const o = JSON.parse(Deno.readTextFileSync(src)); if (o && typeof o === "object" && !Array.isArray(o)) base = o; } catch { /* kept empty */ }
      try {
        file("failed", name, base, { courier: { at: now.toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether it reached Discord is UNKNOWN - look in the channel before sending it again" } });
        Deno.removeSync(src);
        stuck.push({ name, why: "interrupted between send and filing on an earlier pass; whether it was sent is UNKNOWN. Filed under failed/" });
      } catch { /* still there next pass */ }
    }
  } catch { /* approved/ absent: normal */ }
  // The work: approved Discord requests, then the operator's own notes.
  const work: { name: string; src: string; claimed: string; o: Record<string, unknown>; auto: boolean; ruled?: { img: FrozenImage; sha256: string }; ruledDoc?: { file: FrozenDoc; sha256: string }; ruledVid?: { video: FrozenVideo; sha256: string } }[] = [];
  try {
    for (const e of Deno.readDirSync(approvedDir)) {
      if (!e.isFile || !nameOk(e.name)) continue;
      const src = `${approvedDir}/${e.name}`;
      let o: Record<string, unknown>;
      try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
      if (!o || typeof o !== "object" || (o.kind !== "message" && o.kind !== "notify")) continue;
      work.push({ name: e.name, src, claimed: `${src}.sending`, o, auto: false });
    }
  } catch (err) { if (!(err instanceof Deno.errors.NotFound)) blocked = `cannot read ${approvedDir}: ${scrubAddresses(err instanceof Error ? err.message : String(err))}`; }
  if (mine && route.allow.includes(mine.name)) {
    try {
      for (const e of Deno.readDirSync(route.outbox)) {
        if (!e.isFile || !nameOk(e.name)) continue;
        const src = `${route.outbox}/${e.name}`;
        let o: Record<string, unknown>, bytes: Uint8Array;
        try { bytes = Deno.readFileSync(src); o = JSON.parse(new TextDecoder().decode(bytes)); } catch { continue; }
        if (!o || typeof o !== "object" || "decided" in o) continue;
        if (o.kind !== "notify" && o.kind !== "message") continue;
        const p = parseDiscordRequest(o);
        if ("error" in p) continue;
        // v12.36: a MESSAGE goes the way a note does only to the destination the operator marked as theirs, and
        // only when they switched approval off for it (`auto_send`); a message to any other destination, or
        // to theirs with the switch on, waits in OUTBOX for them, exactly as before.
        if (p.item.kind === "message" && !(mine.auto_send === true && p.item.to === mine.name)) continue;
        if (NOTIFY_LINK_RE.test(p.item.text)) continue;   // for a person, in OUTBOX
        // v12.85: a video waits for a person. 8 December 2026: unless it is a MESSAGE, Discord's Videos switch is on in this
        // courier's own copy, and PROMPIT left a ticket for exactly this request (images.ts, ruledVideo).
        let ruledVid: { video: FrozenVideo; sha256: string } | null = null;
        if (namesVideo(o)) {
          // Every request this pass that names one counts toward today's limit, approved ones too (they go first).
          const going = work.filter((w) => namesVideo(w.o)).length;
          ruledVid = p.item.kind === "message" && img ? await ruledVideo(img.dir, conn.discord.videos === true, route.project, e.name, bytes, o, DISCORD_VIDEO_MAX_BYTES, "Discord", (day.videos ?? 0) + going) : null;
          if (!ruledVid) continue;
        }
        // v12.53: an image waits for a person, unless Discord's images are on, it is a MESSAGE (a note carries none), and
        // PROMPIT left a ticket for exactly this request (images.ts, ruledImage).
        let ruled: { img: FrozenImage; sha256: string } | null = null;
        if (namesImage(o)) {
          ruled = p.item.kind === "message" && img ? await ruledImage(img.dir, conn.discord.images === true, route.project, e.name, bytes, o) : null;
          if (!ruled) continue;
        }
        // Files: a file waits for a person unless it is a MESSAGE, Discord's Files switch is on in this courier's own copy,
        // and PROMPIT left a ticket for exactly this request (images.ts, ruledFile). Never the words alone.
        let ruledDoc: { file: FrozenDoc; sha256: string } | null = null;
        if (namesFile(o)) {
          // Every request this pass that names one counts toward today's limit, approved ones too (they go first).
          const going = work.filter((w) => namesFile(w.o)).length;
          ruledDoc = p.item.kind === "message" && img ? await ruledFile(img.dir, conn.discord.files === true, route.project, e.name, bytes, o, FILE_CAP_BYTES.discord, "Discord", (day.files ?? 0) + going) : null;
          if (!ruledDoc) continue;
        }
        if (day.auto + work.filter((w) => w.auto).length >= conn.discord.mine_daily_cap) break;
        try { Deno.mkdirSync(approvedDir, { recursive: true }); } catch { /* exists */ }
        work.push({ name: e.name, src, claimed: `${approvedDir}/${e.name}.sending`, o, auto: true, ...(ruled ? { ruled } : {}), ...(ruledDoc ? { ruledDoc } : {}), ...(ruledVid ? { ruledVid } : {}) });
      }
    } catch (err) { if (!blocked && !(err instanceof Deno.errors.NotFound)) blocked = `cannot read ${route.outbox}: ${scrubAddresses(err instanceof Error ? err.message : String(err))}`; }
  }
  for (const w of work) {
    try { Deno.renameSync(w.src, w.claimed); } catch { continue; }
    // v12.29 (the bug sweep): a rename keeps the request's own time, so a claim made now looked as old
    // as the request, and a second courier could take a live claim for a dead one. Stamped now.
    stampClaim(w.claimed, now);
    const p = parseDiscordRequest(w.o);
    const approved = w.auto || (w.o.decided === "approve" && w.o.decided_by === "operator");
    const dest = "item" in p ? (p.item.kind === "message" ? p.item.to : mine?.name ?? "") : "";
    const destRow = conn.discord.destinations.find((d) => d.name === dest);
    const isBot = destRow?.kind === "bot";
    const url = isBot ? "" : webhooks[dest] ?? "";
    const why0 = "error" in p ? p.error
      : !approved ? "not approved by the operator"
      : !dest ? "no destination is marked as the operator's"
      : !destRow ? `"${dest}" is not a Discord destination`
      : !route.allow.includes(dest) ? `this project may not send to "${dest}"`
      : isBot ? botReady(bot.token)
      : !url ? `no webhook address is pasted for "${dest}" in courier.json`
      : !DISCORD_WEBHOOK_RE.test(url) ? `the address pasted for "${dest}" is not a Discord webhook address: ${webhookProblem(url)}`
      : null;
    // v12.53: the image an approved MESSAGE carries, from the courier's own folder (never a note's). v12.54: from the
    // auto path only the picture a ticket named when the request was taken (ruled); one without is refused here still.
    let pic: FrozenImage | null = null;
    let why = why0;
    if (!why && namesImage(w.o)) {
      const got: null | { img: FrozenImage } | { error: string } = "item" in p && p.item.kind !== "message" ? { error: "a note carries no image: send a message" }
        : w.auto ? (w.ruled ? { img: w.ruled.img } : { error: "an image never goes without the operator's approval" })
        : !img ? { error: "this courier was not told where approved images are kept" }
        : await approvedImage(img.dir, w.o, conn.discord.images === true, "Discord");
      if (got && "error" in got) why = got.error; else if (got) pic = got.img;
    }
    // v12.85: the video an approved MESSAGE carries, from the courier's own folder (never a note's), checked again against
    // what Discord takes for a file and today's count; attached exactly as an image is. By the auto path, only the bytes a
    // ticket named when the request was taken (ruledVid).
    let clip: FrozenFile | null = null;
    if (!why && namesVideo(w.o)) {
      const got: { video: FrozenFile } | { error: string } | null = "item" in p && p.item.kind !== "message" ? { error: "a note carries no video: send a message" }
        : w.auto ? (w.ruledVid ? { video: w.ruledVid.video } : { error: "a video goes without the operator's approval only with PROMPIT's ticket" })
        : !img ? { error: "this courier was not told where approved videos are kept" }
        : await approvedVideo(img.dir, w.o, conn.discord.videos === true, "Discord", DISCORD_VIDEO_MAX_BYTES, day.videos ?? 0);
      if (got && "error" in got) why = got.error; else if (got) clip = got.video;
    }
    // Files: the file a MESSAGE carries: by approval, the bytes PROMPIT froze then; by the auto path, only the bytes a ticket
    // named when the request was taken (ruledDoc). Attached as an image is. A request that names one never goes without it.
    let doc: FrozenFile | null = null;
    if (!why && namesFile(w.o)) {
      const got: { file: FrozenFile } | { error: string } | null = "item" in p && p.item.kind !== "message" ? { error: "a note carries no file: send a message" }
        : w.auto ? (w.ruledDoc ? { file: w.ruledDoc.file } : { error: "a file goes without the operator's approval only with PROMPIT's ticket" })
        : !img ? { error: "this courier was not told where approved files are kept" }
        : await approvedFile(img.dir, w.o, conn.discord.files === true, "Discord", FILE_CAP_BYTES.discord, day.files ?? 0);
      if (got && "error" in got) why = got.error; else if (got) doc = got.file;
    }
    const attached = pic ?? clip ?? doc;
    let outcome: { ok: true; id: string } | { ok: false; retryAfterMs?: number; error: string };
    if (why) outcome = { ok: false, error: why };
    else {
      const item = (p as { item: DiscordItem }).item;
      // v12.44: in a hall every post says who wrote it, put there by the courier from the outbox it came from, never by the
      // model: a member by its address, any other project granted the hall by its name. So no Prop can sign as another, nor
      // as PROMPIT, whose answers come only from the courier's own hall-out/.
      const hallRow = item.kind === "message" && destRow?.kind === "bot" && destRow.read?.mode === "hall";
      const who = hallRow ? (hallAddressOf(destRow, route.project) ?? route.project.replace(/[*_`~|\\]/g, "").slice(0, 60)) : "";
      const content = item.kind === "notify" ? `[${route.project.slice(0, 60)}] ${item.text}` : hallRow ? hallPostText(who, item.text) : item.text;
      const replyTo = item.kind === "message" ? item.reply_to : undefined;
      outcome = attached
        ? await (img!.upload ?? discordUpload)(isBot ? { channel: destRow!.channel!, token: bot.token } : { url }, {
          content, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS,
          ...(isBot && replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
        }, attached)
        : isBot
        ? await botPost(bot.call, bot.token, destRow!.channel!, content, replyTo)
        : await post(url, { content, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    }
    if (!outcome.ok && outcome.retryAfterMs) {
      const tries = (day.retries[w.name] ?? 0) + 1;
      day.retries[w.name] = tries;
      if (tries < DISCORD_MAX_RETRIES) {
        // Put it back exactly where it was, and wait out the limit.
        try { Deno.renameSync(w.claimed, w.src); } catch { stuck.push({ name: w.name, why: "rate limited, and could not be put back; it is still claimed" }); }
        day.retry_at = new Date(now.getTime() + outcome.retryAfterMs).toISOString();
        day.last_error = outcome.error;
        break;
      }
      outcome = { ok: false, error: `rate limited by Discord ${tries} times; not retried again` };
    }
    const receipt = {
      ...(w.auto ? { decided: "approve", decided_by: "auto-send", decided_at: now.toISOString() } : {}),
      courier: { at: now.toISOString(), outcome: outcome.ok ? "sent" : "failed", detail: outcome.ok ? `Discord message ${outcome.id || "(no id)"}` : scrubAddresses(outcome.error), ...(w.ruled ? { image_sha256: w.ruled.sha256, image_by: "rule" } : {}), ...(w.ruledDoc ? { file_sha256: w.ruledDoc.sha256, file_by: "rule" } : {}), ...(w.ruledVid ? { video_sha256: w.ruledVid.sha256, video_by: "rule" } : {}) },
    };
    try {
      file(outcome.ok ? "sent" : "failed", w.name, w.o, receipt);
      Deno.removeSync(w.claimed);
    } catch (err) {
      const msg = scrubAddresses(err instanceof Error ? err.message : String(err));
      if (outcome.ok) stuck.push({ name: w.name, why: `sent, but could not be filed (${msg}); the claimed copy is still in approved/` });
      else failed.push({ name: w.name, why: `could not file the receipt: ${msg}` });
      continue;
    }
    if (outcome.ok) { sent.push(w.name); day.sent++; if (w.auto) day.auto++; if (clip) day.videos = (day.videos ?? 0) + 1; if (doc) day.files = (day.files ?? 0) + 1; day.last_ok = now.toISOString(); }
    else { failed.push({ name: w.name, why: scrubAddresses(outcome.error) }); day.failed++; day.last_error = scrubAddresses(outcome.error); }
  }
  return { sent, failed, stuck, blocked, day };
}

/** Take PROMPIT's test request, if there is one, and post the FIXED line to that destination under
 *  every rule a real post meets: Discord on, a destination that exists, an address pasted that is
 *  a Discord webhook, the courier permitted to reach discord.com, no rate limit in force, and at
 *  most DISCORD_TESTS_PER_DAY a day (v12.8). The request is removed BEFORE anything is posted, so a
 *  test goes at most once; one that cannot be removed waits for the next poll. Tests are not
 *  counted as sent messages. */
export async function discordTestPass(
  path: string, conn: ConnectorsFile, webhooks: Record<string, string>, dayIn: DiscordDay, now: Date, permittedNet: boolean, post: DiscordPost = discordPost,
  bot: { token: string; call: DiscordBotCall } = { token: "", call: discordBotCall },
): Promise<{ test: DiscordTest | null; day: DiscordDay }> {
  let raw: string;
  try { raw = Deno.readTextFileSync(path); } catch { return { test: null, day: dayIn }; }
  try { Deno.removeSync(path); } catch { return { test: null, day: dayIn }; }
  let o: Record<string, unknown> | null = null;
  try { const v = JSON.parse(raw); if (v && typeof v === "object" && !Array.isArray(v)) o = v; } catch { /* stays null */ }
  const id = typeof o?.id === "string" && /^[0-9a-f-]{1,40}$/i.test(o.id) ? o.id : "?";
  const to = String(o?.to ?? "").trim().toLowerCase();
  const today = localDay(now);
  // v12.39: a day stamped later than today (the clock moved back since) keeps its counts, relabelled as today (keepsDay).
  const day: DiscordDay = keepsDay(dayIn.day, today) ? { ...dayIn, day: today, retries: { ...dayIn.retries } } : { ...freshDiscordDay(today), last_ok: dayIn.last_ok, last_error: dayIn.last_error, ...(dayIn.auto_done ? { auto_done: dayIn.auto_done } : {}) };
  // v12.31: which way the test went, once that is known, so PROMPIT counts a test for the bot only
  // when it went through the bot.
  // v12.33: and, for a bot, the channel it went to, so a later channel under the same nickname does not inherit it.
  const way: { via?: "bot" | "webhook"; channel?: string } = {};
  const done = (outcome: "sent" | "failed", detail: string) =>
    ({ test: { id, to: DISCORD_NAME_RE.test(to) ? to : "?", at: now.toISOString(), outcome, detail: scrubAddresses(detail).slice(0, 300), ...way }, day });
  if (!o || !DISCORD_NAME_RE.test(to)) return done("failed", "the test request could not be read");
  const at = Date.parse(String(o.requested_at ?? ""));
  if (!Number.isFinite(at) || now.getTime() - at > DISCORD_TEST_STALE_MS) return done("failed", "the test request is older than 10 minutes; ask again");
  if (!conn.discord.enabled) return done("failed", "Discord is switched off");
  const row = conn.discord.destinations.find((d) => d.name === to);
  if (!row) return done("failed", `"${to}" is not a Discord destination`);
  // v12.30: a bot channel is tested through the bot.
  const isBot = row.kind === "bot";
  way.via = isBot ? "bot" : "webhook";
  if (isBot && row.channel) way.channel = row.channel;
  const url = isBot ? "" : webhooks[to] ?? "";
  if (isBot) { const not = botReady(bot.token); if (not) return done("failed", not); }
  else {
    if (!url) return done("failed", `no webhook address is pasted for "${to}" in courier.json`);
    if (!DISCORD_WEBHOOK_RE.test(url)) return done("failed", `the address pasted for "${to}" is not a Discord webhook address: ${webhookProblem(url)}`);
  }
  if (!permittedNet) return done("failed", "this courier may not reach discord.com yet: restart it so it reads its new permission line");
  if (rateLimitHolds(day.retry_at, now)) return done("failed", "Discord asked the courier to wait (a rate limit); try again in a minute");
  if ((day.tests ?? 0) >= DISCORD_TESTS_PER_DAY) return done("failed", `the limit of ${DISCORD_TESTS_PER_DAY} tests a day is reached`);
  day.tests = (day.tests ?? 0) + 1;
  const r = isBot
    ? await botPost(bot.call, bot.token, row.channel!, `${DISCORD_TEST_TEXT} (${to})`)
    : await post(url, { content: `${DISCORD_TEST_TEXT} (${to})`, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
  if (r.ok) return done("sent", `Discord message ${r.id || "(no id)"}`);
  if (r.retryAfterMs) day.retry_at = new Date(now.getTime() + r.retryAfterMs).toISOString();
  return done("failed", r.error);
}

/* ---------------------------- reading a channel (v12.30) ----------------------------
 *
 * Every check the courier asks Discord for the messages after the last one it saw, in each channel it
 * was told to read, and writes each one it keeps as a file: a butler channel's into the project's
 * inbox/discord/, a support channel's into its own support-in/. Nothing in a message is run, opened or
 * used as a path: the message's ID names the file. Bots and webhooks are never kept (the courier's
 * own posts must not come back as questions), nor anything a person did not write (joins, pins).
 */

/** One channel's reading, kept in courier.state.json by CHANNEL ID, so a renamed destination resumes
 *  where it was and a different channel starts fresh. */
export interface DiscordReadState {
  dest: string;
  /** Messages after this ID are new. "Now" when the channel is first read: no older history. */
  after: string;
  since: string;
  day: string;
  written: number; dropped: number; capped: number; empty: number;
  last_ok: string | null;
  last_error: string | null;
  /** Why reading does not work now, or null. The courier pages once when it starts, once when it ends. */
  failing: string | null;
  retry_at: string | null;
  /** When each person's kept messages arrived in the last hour (ms), for the per-person cap. */
  authors: Record<string, number[]>;
  /** v12.31: a person's message WITH its text has been read here at least once: the proof that
   *  Message Content Intent is on (an empty channel proves only that the bot can see it). */
  text_seen?: boolean;
  /** v12.33: today's messages dropped because their author is not under Who may write (Prop mode). */
  not_allowed?: number;
  /** v12.33: the bot user the proofs above were made with (from the token's first part, which is
   *  the bot's public user ID, never the secret). A new bot starts unproven. */
  bot_id?: string;
  /** v12.34, a support channel answered in private: each person's conversation (its channel, where
   *  reading it stands, when it was last active), at most DM_ACTIVE_MAX. */
  dms?: Record<string, { ch: string; after: string; last: number }>;
  /** v12.34: each question taken privately, by message ID: who asked (the only person a reply to it
   *  goes to) and whether it was written in the conversation (only those are quoted by a reply). */
  asked?: Record<string, { a: string; dm: boolean; t: number }>;
  /** v12.34: questions taken privately that are still to be taken down from the channel. */
  to_delete?: string[];
  /** v12.34: why questions cannot be taken down from the channel now, or null. */
  delete_problem?: string | null;
  /** v12.34: who was told today, in the channel, that they cannot be messaged privately. */
  noted?: Record<string, string>;
  /** v12.34: today's members who could not be messaged privately. */
  closed_today?: number;
  /** v12.53: images taken today from this channel's messages (the day's limit is IMAGES_PER_DAY). */
  images?: number;
  /** Files in: text files taken today from this channel's messages, apart from images (the limit is FILES_IN_PER_DAY). */
  files_in?: number;
  /** v12.39: not placed yet. The courier's own pass makes a channel's first state with this set, and the first read
   *  places `after` at the channel's newest message (Discord's numbering, not this machine's clock) before reading. */
  unplaced?: boolean;
  /** v12.70, while progress is on: the messages kept here, newest last (at most KEPT_MAX), the only ones a status line
   *  may answer; why the receipt could not be given, and when it is tried again. */
  kept?: string[];
  receipt_problem?: string | null;
  receipt_retry_at?: string | null;
  /** An issue desk: the tickets kept here, by message ID: author, the ticket's time (ms, from its ID: Discord's time, not this
   *  machine's), follow-ups taken, and the courier's receipt's message ID once it is posted. A ticket counts toward its
   *  author's daily limit, and takes follow-ups, for ISSUE_WINDOW_MS after its time; past that it is forgotten. At most
   *  ISSUE_TICKETS_MAX, the oldest forgotten first. */
  tickets?: Record<string, IssueTicketMark>;
  /** An issue desk: today's counts (the local day, as `written`): follow-ups taken, follow-ups past a ticket's cap, tickets
   *  refused by the person's limit, by the account's age, and by the channel's day; receipts are counted in DiscordDay. */
  issue_day?: IssueDay;
  /** The Discord server (guild) ID this channel belongs to, learned when placing the channel. Used by the bot self-audit. */
  guild_id?: string;
}

/** How long a Discord bot security self-audit (/users/@me + /users/@me/guilds) is cached in memory before re-checking. */
export const DISCORD_AUDIT_MS = 10 * 60_000;
/** Non-secret security metadata from Discord's bot self-audit. */
export interface DiscordBotAudit {
  at: number;
  channels_sig: string;
  username?: string;
  guild_count?: number;
  extra_guilds?: number;
}
const dcAudited = new Map<string, DiscordBotAudit>();
/** How long a self-audit that got no answer waits before it is asked again: never on every pass, which would add two
 *  calls a pass while Discord is rate limiting the bot or cannot be reached. */
export const DISCORD_AUDIT_RETRY_MS = 60_000;
const dcAuditFailed = new Map<string, number>();
/** For the test suite: forget every cached Discord bot self-audit. */
export function forgetDiscordAudit(): void { dcAudited.clear(); dcAuditFailed.clear(); }

/** Periodic Discord bot self-audit: verifies the bot's username and checks whether the bot is in any server beyond the
 *  guild(s) of the configured bot channels (catches Public Bot abuse or token compromise). Cached in memory for
 *  DISCORD_AUDIT_MS; fails open on transient errors and never blocks message delivery. */
export async function auditDiscordBot(
  conn: ConnectorsFile, token: string, reads: Record<string, DiscordReadState>, now: Date, call: DiscordBotCall = discordBotCall,
): Promise<DiscordBotAudit | null> {
  if (!conn.discord.enabled || botReady(token)) return null;
  const botChs = [...new Set(conn.discord.destinations.filter((d) => d.kind === "bot" && d.channel && DISCORD_SNOWFLAKE_RE.test(d.channel)).map((d) => d.channel!))].sort();
  if (!botChs.length) return null;
  const sig = botChs.join(",");
  const cached = dcAudited.get(token);
  if (cached && cached.channels_sig === sig && now.getTime() - cached.at < DISCORD_AUDIT_MS && now.getTime() >= cached.at) return cached;
  const failedAt = dcAuditFailed.get(token);
  if (failedAt !== undefined && now.getTime() >= failedAt && now.getTime() - failedAt < DISCORD_AUDIT_RETRY_MS) return null;
  const next: DiscordBotAudit = { at: now.getTime(), channels_sig: sig };
  let gotAny = false;
  const me = await call("GET", "/users/@me", token);
  if (me.status === 200 && me.body && typeof me.body === "object" && !Array.isArray(me.body)) {
    const u = cleanLine((me.body as Record<string, unknown>).username, 64);
    if (u) { next.username = u; gotAny = true; }
  }
  const gs = await call("GET", "/users/@me/guilds?limit=200", token);
  if (gs.status === 200 && Array.isArray(gs.body)) {
    const guilds = [...new Set((gs.body as unknown[]).map((g) => g && typeof g === "object" ? String((g as Record<string, unknown>).id ?? "") : "").filter((id) => DISCORD_SNOWFLAKE_RE.test(id)))];
    next.guild_count = guilds.length;
    gotAny = true;
    // Resolve the guild of each configured bot channel (reusing guild_id already learned during placement).
    const expected = new Set<string>();
    let allResolved = true;
    for (const ch of botChs) {
      const known = reads[ch]?.guild_id;
      if (known && DISCORD_SNOWFLAKE_RE.test(known)) { expected.add(known); continue; }
      const c = await call("GET", `/channels/${ch}`, token);
      const gid = c.status === 200 && c.body && typeof c.body === "object" && !Array.isArray(c.body) ? String((c.body as Record<string, unknown>).guild_id ?? "") : "";
      if (DISCORD_SNOWFLAKE_RE.test(gid)) expected.add(gid);
      else { allResolved = false; break; }
    }
    if (allResolved && expected.size > 0) {
      next.extra_guilds = guilds.filter((g) => !expected.has(g)).length;
    }
  }
  if (!gotAny) { dcAuditFailed.set(token, now.getTime()); return null; }
  dcAuditFailed.delete(token);
  dcAudited.set(token, next);
  return next;
}

/** What the courier keeps of one ticket on an issue desk: its author, its time, its follow-ups, the receipt's ID, and the
 *  pictures it and its follow-ups brought (`s`). A ticket taken in private: the ID of its note in the person's conversation
 *  (`n`), which a reply there adds to as it does to the receipt. */
export interface IssueTicketMark { a: string; t: number; f: number; r?: string; s?: number; n?: string }
export interface IssueDay { follow_ups: number; follow_over: number; limited: number; too_new: number; over_cap: number }

/* ---- an issue desk ---------------------------------------------------------------------------------------------------
 * Anyone in the channel files a ticket, at most `per_author_day` in a rolling 24 hours, judged by Discord's own times (the
 * message's ID and the account's ID), never by this machine's clock: a backlog read after downtime is judged by when people
 * posted. A reply to one's own ticket, or to the receipt on it, within those 24 hours adds to it (`follow_ups` at most). Any
 * other reply is no ticket: it is not kept, not answered, and uses nothing of anyone's allowance, so the operator can answer
 * people in the channel. A ticket refused gets one fixed note a person a day, which never repeats what they wrote. The bot
 * deletes nothing, unless the operator switched on "Take tickets in private" (`private`): then each ticket is taken as a
 * support question in private is (takePrivately, deletePending, readIssueDms), and its receipt and notes go to the person's
 * direct messages. */
/** How long a ticket counts toward its author's limit and takes follow-ups. */
export const ISSUE_WINDOW_MS = 24 * 3_600_000;
/** Tickets remembered per channel (each is a few numbers). */
export const ISSUE_TICKETS_MAX = 4000;
/** A Discord ID's time in ms, or NaN. */
export function snowflakeMs(id: string): number {
  try { return Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS; } catch { return NaN; }
}
/** The courier's fixed notes on an issue desk: none repeats anything the person wrote. */
export function issueLimitNote(perDay: number, nextMs: number): string {
  return `You can file ${perDay === 1 ? "one ticket" : `${perDay} tickets`} a day here. You can file a new one after <t:${Math.floor(nextMs / 1000)}:f>. To add detail to your ticket, reply to it.`;
}
export function issueTooNewNote(days: number): string {
  return `This desk takes tickets from Discord accounts at least ${days} day${days === 1 ? "" : "s"} old, so it cannot take yours yet.`;
}
export const ISSUE_FULL_NOTE = "This desk has taken all the tickets it can today. Please post again tomorrow.";
/** PROMPIT's receipt on a ticket: the ticket's number and nothing else. With the notes and the fixed post below, the only
 *  words it may post on an issue desk. */
export const ISSUE_RECEIPT_RE = /^PROMPIT: ticket T-[1-9]\d{0,8} received\.$/;
/** PROMPIT's outcome note on a ticket (one a ticket) and its post that an issue is fixed (one an issue), in fixed words with
 *  numbers, the operator's version and the desk's question channel only. The same patterns as prompit_issues.ts (a test
 *  pins them equal). */
const NUM = "[1-9]\\d{0,8}", VER = "v?\\d{1,6}(?:\\.\\d{1,6}){0,3}(?:[-+][0-9A-Za-z.]{1,16})?";
export const ISSUE_NOTE_RE = new RegExp(`^PROMPIT: ticket T-${NUM} (?:needs more detail\\. Reply (?:to your ticket|here) with what you did, what happened and any error message\\.|matches known issue I-${NUM}\\.|matches issue I-${NUM}, fixed in version ${VER}\\. Please update\\.|reads as a question\\.(?: Please ask it in <#\\d{17,20}>\\.)?)$`);
export const ISSUE_POST_RE = new RegExp(`^PROMPIT: issue I-${NUM} is fixed in version ${VER}\\.$`);
/** The "needs more detail" note's two wordings: "Reply here" goes only to a private conversation, "Reply to your ticket" only
 *  to the channel. */
const ISSUE_DETAIL_DM_RE = /^PROMPIT: ticket T-\d+ needs more detail\. Reply here /;
const ISSUE_DETAIL_CHANNEL_RE = /^PROMPIT: ticket T-\d+ needs more detail\. Reply to your ticket /;

type IssueVerdict =
  | { kind: "ticket" } | { kind: "follow_up"; of: string }
  | { kind: "follow_over" } | { kind: "other_reply" }
  | { kind: "too_new"; note: string } | { kind: "limited"; note: string } | { kind: "over_cap"; note: string };

/** How an issue desk takes one person's message (type 0 or 19), in the brief's order. Pure: changes nothing. */
export function issueVerdict(read: DiscordRead, rs: DiscordReadState, id: string, authorId: string, type: number, ref: string): IssueVerdict {
  const t = snowflakeMs(id);
  const tickets = rs.tickets ?? {};
  if (type === 19) {
    // A reply: to the author's own ticket, or to the courier's receipt on it, while the ticket is within its day.
    let of = "";
    if (DISCORD_SNOWFLAKE_RE.test(ref)) {
      if (Object.hasOwn(tickets, ref) && tickets[ref].a === authorId) of = ref;
      else of = Object.keys(tickets).find((k) => tickets[k].r === ref && tickets[k].a === authorId) ?? "";
    }
    const mark = of ? tickets[of] : null;
    if (!mark || !(t - mark.t < ISSUE_WINDOW_MS)) return { kind: "other_reply" };
    return mark.f < (read.follow_ups ?? READ_LIMITS.follow_ups) ? { kind: "follow_up", of } : { kind: "follow_over" };
  }
  const minDays = read.min_account_days ?? READ_LIMITS.min_account_days;
  if (minDays > 0 && !(t - snowflakeMs(authorId) >= minDays * 86_400_000)) return { kind: "too_new", note: issueTooNewNote(minDays) };
  const perDay = read.per_author_day ?? READ_LIMITS.per_author_day;
  const mine = Object.values(tickets).filter((x) => x.a === authorId && x.t <= t && t - x.t < ISSUE_WINDOW_MS).map((x) => x.t).sort((x, y) => x - y);
  if (perDay > 0 && mine.length >= perDay) return { kind: "limited", note: issueLimitNote(perDay, mine[mine.length - perDay] + ISSUE_WINDOW_MS) };
  if (rs.written >= read.daily_files) return { kind: "over_cap", note: ISSUE_FULL_NOTE };
  return { kind: "ticket" };
}

/** Forget tickets past their day (measured from the newest one kept) and the oldest past ISSUE_TICKETS_MAX. */
function pruneTickets(rs: DiscordReadState): void {
  const tk = rs.tickets;
  if (!tk) return;
  const keys = Object.keys(tk);
  const newest = keys.reduce((m, k) => Math.max(m, tk[k].t), 0);
  for (const k of keys) if (!(newest - tk[k].t < ISSUE_WINDOW_MS)) delete tk[k];
  const left = Object.keys(tk).sort((x, y) => tk[x].t - tk[y].t);
  for (const k of left.slice(0, Math.max(0, left.length - ISSUE_TICKETS_MAX))) delete tk[k];
}

/** One note a person a day on an issue desk, of any kind, as a reply to the refused message (no one is pinged); at most
 *  NOTED_MAX people a day. A rate limit leaves the person un-noted, so the next refusal may say it. */
async function noteIssue(dest: DiscordDestination, token: string, rs: DiscordReadState, call: DiscordBotCall, author: string, today: string, text: string, replyTo: string): Promise<void> {
  const noted = rs.noted ?? (rs.noted = {});
  for (const [k, d] of Object.entries(noted)) { if (!keepsDay(d, today)) delete noted[k]; else noted[k] = today; }
  if (noted[author] === today) return;
  if (Object.keys(noted).length >= NOTED_MAX) return;
  const r = await botPost(call, token, dest.channel!, text, replyTo);
  if (r.ok || !r.retryAfterMs) noted[author] = today;
}

/** The bot's user ID from its token's first part (base64 of the ID), or null. Public, not secret. */
export function botIdOf(token: string): string | null {
  const first = String(token ?? "").split(".")[0] ?? "";
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(first)) return null;
  try {
    const b64 = first.replace(/-/g, "+").replace(/_/g, "/");
    const id = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    return DISCORD_SNOWFLAKE_RE.test(id) ? id : null;
  } catch { return null; }
}

export function freshReadState(dest: string, now: Date): DiscordReadState {
  return { dest, after: snowflakeAt(now.getTime()), since: now.toISOString(), day: localDay(now), written: 0, dropped: 0, capped: 0, empty: 0, last_ok: null, last_error: null, failing: null, retry_at: null, authors: {} };
}

/** What the courier says when every message a person wrote arrives with no text: Discord hides the
 *  text from a bot without this setting. */
export const INTENT_OFF = "messages arrive with no text: switch on Message Content Intent (Developer Portal, Bot, Privileged Gateway Intents)";

/** One line of a person's text, no control characters, capped. */
/** What Discord takes in one message's content. */
export const DISCORD_POST_MAX = 2_000;

/** A Prop's post in a hall as Discord shows it (v12.69, S18): the author's tag, put there by the courier, then the Prop's
 *  text with every line after the first in a block quote. PROMPIT's own answers (from hall-out/, "**PROMPIT:** ...") never
 *  start with one, so a line a Prop writes as "**PROMPIT:** Task stopped." still reads as quoted inside its own post, where
 *  before it read as a second message of PROMPIT's (Discord runs one bot's messages together). Past what one message holds,
 *  the lines are joined with spaces instead, which no line can step out of either. */
export function hallPostText(who: string, text: string): string {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  const quoted = `**${who}:** ` + [lines[0], ...lines.slice(1).map((l) => "> " + l)].join("\n");
  return quoted.length <= DISCORD_POST_MAX ? quoted : `**${who}:** ` + lines.join(" ");
}

/** v12.33: Unicode format characters (bidi overrides, zero-width, tag characters) a reader cannot
 *  see but a model reads. The zero-width joiner stays: emoji sequences are built with it. */
export const FORMAT_CHARS_RE = /(?!\u200d)\p{Cf}/gu;

function cleanLine(v: unknown, max: number): string {
  // deno-lint-ignore no-control-regex
  return String(v ?? "").replace(FORMAT_CHARS_RE, "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);
}

/** A message's text as data: line breaks kept, other control characters dropped, capped. */
function cleanText(v: unknown): string {
  // deno-lint-ignore no-control-regex
  const t = String(v ?? "").replace(/\r\n?/g, "\n").replace(FORMAT_CHARS_RE, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  return t.length > DISCORD_READ_TEXT_MAX ? t.slice(0, DISCORD_READ_TEXT_MAX) + "\n[truncated]" : t;
}

/** Write `name` in `dir` only if it is not there yet, through a temp file and a rename. */
function writeNew(dir: string, name: string, text: string): "written" | "exists" | { error: string } {
  try {
    Deno.mkdirSync(dir, { recursive: true });
    try { Deno.lstatSync(`${dir}/${name}`); return "exists"; } catch { /* free */ }
    const tmp = `${dir}/.${name}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    Deno.writeTextFileSync(tmp, text);
    try { Deno.renameSync(tmp, `${dir}/${name}`); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return "written";
  } catch (e) { return { error: scrubAddresses(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 200) }; }
}

/** What is left of a ticket's picture allowance for one message on an issue desk (`of`: the ticket a follow-up adds to). */
function ticketShotCap(read: DiscordRead, rs: DiscordReadState, of: string): { max: number; why: string } {
  const per = read.shots_per_ticket ?? READ_LIMITS.shots_per_ticket;
  const used = of && rs.tickets && Object.hasOwn(rs.tickets, of) ? rs.tickets[of].s ?? 0 : 0;
  return { max: Math.max(0, per - used), why: `this ticket's ${per} picture${per === 1 ? "" : "s"} ${per === 1 ? "is" : "are"} taken already` };
}

/** Read one bot channel once: new messages since the last read, the kept ones written into `dir`.
 *  The cursor moves past every message looked at, kept or not, except one whose file could not be
 *  written: that one is tried again next time. */
export async function readChannel(
  dest: DiscordDestination, token: string, rsIn: DiscordReadState, now: Date, dir: string, call: DiscordBotCall = discordBotCall,
  // v12.53: whether the operator switched images on for Discord, and what downloads one (a test hands in its own).
  // Files in: `files`, whether text files are taken (this courier's copy of the Files switch, and the CDN reachable).
  img: { on: boolean; files?: boolean; fetch?: ImageFetch } = { on: false },
  // v12.70: this courier's copy of the operator's progress switch for Discord.
  progress = false,
): Promise<{ rs: DiscordReadState; written: string[] }> {
  const rs: DiscordReadState = {
    ...rsIn, dest: dest.name, authors: { ...rsIn.authors },
    ...(rsIn.kept ? { kept: [...rsIn.kept] } : {}),
    // v12.34: its own copies, so a pass that is thrown away changes nothing the last one kept.
    ...(rsIn.dms ? { dms: Object.fromEntries(Object.entries(rsIn.dms).map(([k, v]) => [k, { ...v }])) } : {}),
    ...(rsIn.asked ? { asked: { ...rsIn.asked } } : {}),
    ...(rsIn.to_delete ? { to_delete: [...rsIn.to_delete] } : {}),
    ...(rsIn.noted ? { noted: { ...rsIn.noted } } : {}),
    ...(rsIn.tickets ? { tickets: Object.fromEntries(Object.entries(rsIn.tickets).map(([k, v]) => [k, { ...v }])) } : {}),
    ...(rsIn.issue_day ? { issue_day: { ...rsIn.issue_day } } : {}),
  };
  const today = localDay(now);
  // v12.39: a day stamped later than today (the clock moved back since) keeps its counts, relabelled as today (keepsDay).
  if (!keepsDay(rs.day, today)) { rs.written = 0; rs.dropped = 0; rs.capped = 0; rs.empty = 0; rs.not_allowed = 0; rs.closed_today = 0; rs.images = 0; rs.files_in = 0; delete rs.issue_day; }
  rs.day = today;
  const written: string[] = [];
  const read = dest.read;
  if (!read || dest.kind !== "bot" || !dest.channel) return { rs, written };
  const not = botReady(token);
  if (not) { rs.failing = not; return { rs, written }; }
  // v12.33: a different bot (a new application's token) has proven nothing yet about its intent.
  const bid = botIdOf(token);
  if (bid && rs.bot_id !== bid) { if (rs.bot_id) rs.text_seen = false; rs.bot_id = bid; }
  if (rateLimitHolds(rs.retry_at, now)) return { rs, written };
  rs.retry_at = null;
  // v12.39: a channel read for the first time starts after the newest message Discord says it holds (the channel's
  // last_message_id), not at this machine's clock. A clock running hours ahead put the start hours in the future, and Discord
  // was asked only for messages after it, so nothing written until the clock caught up was ever read. Until it is placed, the
  // channel is not read. (Not the newest message from the list: a bot without Read Message History is given an empty list,
  // which would look like an empty channel and start at the beginning of its history once the permission came.)
  if (rs.unplaced) {
    const c = await call("GET", `/channels/${dest.channel}`, token);
    if (c.status === 429) { rs.retry_at = new Date(now.getTime() + (c.retryAfterMs ?? 5_000)).toISOString(); return { rs, written }; }
    const body = c.status === 200 && c.body && typeof c.body === "object" && !Array.isArray(c.body) ? c.body as Record<string, unknown> : null;
    const last = body && Object.hasOwn(body, "last_message_id") ? body.last_message_id : undefined;
    if (!body || (last !== null && !(typeof last === "string" && DISCORD_SNOWFLAKE_RE.test(last)))) {
      const why = c.status === 200 ? "Discord did not say where the channel stands (its newest message)" : botCallProblem(c, "read");
      rs.failing = why; rs.last_error = why;
      return { rs, written };
    }
    // No message ever: every message from now on is after "0".
    rs.after = last === null ? "0" : last as string;
    if (typeof body.guild_id === "string" && DISCORD_SNOWFLAKE_RE.test(body.guild_id)) rs.guild_id = body.guild_id;
    delete rs.unplaced;
  }
  const a = await call("GET", `/channels/${dest.channel}/messages?after=${rs.after}&limit=${DISCORD_READ_PAGE}`, token);
  if (a.status === 429) { rs.retry_at = new Date(now.getTime() + (a.retryAfterMs ?? 5_000)).toISOString(); return { rs, written }; }
  if (a.status !== 200 || !Array.isArray(a.body)) {
    const why = a.status === 200 ? "Discord's answer was not a list of messages" : botCallProblem(a, "read");
    rs.failing = why; rs.last_error = why;
    return { rs, written };
  }
  rs.last_ok = now.toISOString();
  const hourAgo = now.getTime() - 3_600_000;
  for (const [k, v] of Object.entries(rs.authors)) {
    // v12.39: a message taken while the clock ran ahead is dated now when noticed, so the hourly limit counts it for an hour
    // from here, never until the clock catches up.
    const kept = (Array.isArray(v) ? v : []).map((t) => Math.min(Number(t), now.getTime())).filter((t) => t > hourAgo);
    if (kept.length) rs.authors[k] = kept; else delete rs.authors[k];
  }
  const msgs = (a.body as unknown[])
    .filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m))
    .map((m) => ({ m, id: String(m.id ?? "") }))
    .filter((x) => DISCORD_SNOWFLAKE_RE.test(x.id) && snowflakeAfter(x.id, rs.after))
    .sort((x, y) => (snowflakeAfter(x.id, y.id) ? 1 : -1));
  // v12.33: `diag` counts only the messages that can say whether the intent is on: a person's text or
  // attachment proves it, a message with none of them and nothing else is Discord withholding them.
  // A sticker, embed, poll or forward proves neither, and nor does a message the app may read without
  // the intent: one that mentions a bot, a role or everyone, or a reply.
  let diag = 0, emptyNow = 0, writeFailed = false;
  for (const { m, id } of msgs) {
    const before = rs.after;
    rs.after = id;
    const author = (m.author && typeof m.author === "object" ? m.author : {}) as Record<string, unknown>;
    const type = Number(m.type);
    // A bot (this one included), a webhook, or something no person wrote (a join, a pin).
    if (author.bot === true || author.system === true || m.webhook_id || (type !== 0 && type !== 19)) continue;
    const authorId = String(author.id ?? "");
    if (!DISCORD_SNOWFLAKE_RE.test(authorId)) continue;
    const content = typeof m.content === "string" ? m.content : "";
    const attachments = (Array.isArray(m.attachments) ? m.attachments : [])
      .map((x) => cleanLine(x && typeof x === "object" ? (x as Record<string, unknown>).filename : "", 120).replace(/[\\/]/g, "_"))
      .filter(Boolean).slice(0, 10);
    // A sticker, an embed or a poll is a message with no text of its own; anything else empty is
    // Discord withholding the text. A forward (message_snapshots) carries no text of its own either.
    const other = (Array.isArray(m.sticker_items) && m.sticker_items.length > 0) || (Array.isArray(m.embeds) && m.embeds.length > 0) || !!m.poll ||
      (Array.isArray(m.message_snapshots) && m.message_snapshots.length > 0);
    const privileged = (Array.isArray(m.mentions) && m.mentions.some((u) => !!u && typeof u === "object" && (u as Record<string, unknown>).bot === true)) ||
      (Array.isArray(m.mention_roles) && m.mention_roles.length > 0) || m.mention_everyone === true || !!m.message_reference;
    if (!privileged) {
      if (content.trim() || attachments.length) { diag++; if (content.trim()) rs.text_seen = true; }
      else if (!other) { diag++; emptyNow++; }
    }
    // v12.44: a hall is read as a Prop channel is: only the people under Who may write.
    if ((read.mode === "butler" || read.mode === "hall") && !read.allow_from.includes(authorId)) { rs.dropped++; rs.not_allowed = (rs.not_allowed ?? 0) + 1; continue; }
    if (!content.trim() && !attachments.length) {
      if (other) rs.dropped++; else rs.empty++;
      continue;
    }
    const ref = m.message_reference && typeof m.message_reference === "object" ? String((m.message_reference as Record<string, unknown>).message_id ?? "") : "";
    // An issue desk takes a message by its own rules (issueVerdict), in place of the hourly limit below.
    let followUpOf = "";
    if (read.mode === "issues") {
      const v = issueVerdict(read, rs, id, authorId, type, ref);
      const c = rs.issue_day ?? (rs.issue_day = { follow_ups: 0, follow_over: 0, limited: 0, too_new: 0, over_cap: 0 });
      if (v.kind === "follow_up") followUpOf = v.of;
      else if (v.kind !== "ticket") {
        if (v.kind === "other_reply") rs.dropped++;
        else c[v.kind]++;
        if ("note" in v) await noteIssue(dest, token, rs, call, authorId, today, v.note, id);
        // A desk taking tickets in private takes a refused ticket or follow-up down too (its note stays); a reply to
        // someone else is no ticket, and stays.
        if (read.private === true && ISSUE_PRIVATE_TAKES_DOWN_REFUSED && v.kind !== "other_reply") queueDelete(rs, id);
        continue;
      }
    }
    if (read.mode !== "issues" && rs.written >= read.daily_files) { rs.capped++; continue; }
    const times = rs.authors[authorId] ?? [];
    if (read.mode !== "issues" && times.length >= read.per_author_hour) { rs.capped++; continue; }
    // v12.34: a support channel answered in private. The person is messaged first (that opens the
    // conversation, and proves they accept one); only then is the question taken, and taken down from the
    // channel. A rate limit or a network failure leaves it, untouched, for the next pass. An issue desk taking tickets in
    // private does the same with a ticket or a follow-up its own rules took (above), in its own fixed words.
    const deskPriv = read.mode === "issues" && read.private === true;
    const priv = (read.mode === "support" || deskPriv) && read.private === true;
    if (priv) {
      const p = await takePrivately(rs, token, call, authorId, now, deskPriv ? ISSUE_DM_ACK_TEXT : DM_ACK_TEXT);
      if (typeof p === "object") {
        rs.after = before;
        if ("retryAfterMs" in p) rs.retry_at = new Date(now.getTime() + p.retryAfterMs).toISOString();
        else { rs.failing = `a private conversation could not be opened: ${p.error}`; rs.last_error = rs.failing; }
        writeFailed = true;
        break;
      }
      if (p === "closed") {
        await noteClosed(dest, token, rs, call, authorId, today, deskPriv ? issueDmClosedNote(authorId) : dmClosedNote(authorId));
        queueDelete(rs, id);
        rs.closed_today = (rs.closed_today ?? 0) + 1;
        continue;
      }
    }
    const file = {
      from: "discord", destination: dest.name, mode: read.mode, channel_id: dest.channel,
      message_id: id, author_id: authorId,
      author_name: cleanLine(author.global_name ?? author.username, 64) || "?",
      at: cleanLine(m.timestamp, 40),
      text: cleanText(content),
      ...(attachments.length ? { attachments } : {}),
      ...(DISCORD_SNOWFLAKE_RE.test(ref) ? { reply_to: ref } : {}),
      ...(followUpOf ? { follow_up_of: followUpOf } : {}),
      ...(priv ? { private: true, via: "channel" } : {}),
      read_at: now.toISOString(),
    } as Record<string, unknown>;
    // v12.53: the images that came with it, when the operator switched images on. Only in a Prop channel or a hall,
    // where the author is under Who may write (checked above); a support channel's askers are strangers, and their
    // attachments stay named and dropped. Written BEFORE the message's own file, which is what PROMPIT acts on; a
    // message already written (a second pass over it) takes nothing again.
    // An issue desk with its Screenshots switch on takes the pictures of a message it KEPT (a ticket or a follow-up, checked
    // above; a refused one never gets here): anyone may post there, so only what the desk's own limits let through brings
    // pictures, at most `shots_per_ticket` for a ticket and its follow-ups together. One Discord says is not an image is
    // never downloaded. With the switch off its attachments stay names only.
    const deskShots = img.on && read.mode === "issues" && read.screenshots === true;
    // Files in: with Files on, a Prop channel's or a hall's text files are taken as its pictures are, from the same people.
    // Never a support channel's or an issue desk's: their writers are strangers.
    const takesFiles = img.files === true && (read.mode === "butler" || read.mode === "hall");
    const takesPics = (img.on && (read.mode === "butler" || read.mode === "hall")) || deskShots;
    let shots = 0;
    if ((takesPics || takesFiles) && attachments.length) {
      let there = false;
      try { Deno.lstatSync(`${dir}/${id}.json`); there = true; } catch { /* not written yet */ }
      if (!there && takesPics) {
        const cap = deskShots ? ticketShotCap(read, rs, followUpOf) : undefined;
        const took = await takeImages(dir, id, discordCandidates(m.attachments, img.fetch, deskShots, takesFiles), rs.images ?? 0, cap);
        rs.images = (rs.images ?? 0) + took.taken;
        shots = took.images.length;
        if (took.images.length) file.images = took.images;
        if (took.notes.length) file.image_notes = took.notes;
      }
      if (!there && takesFiles) {
        const took = await takeFiles(dir, id, discordFileCandidates(m.attachments, img.fetch), rs.files_in ?? 0);
        rs.files_in = (rs.files_in ?? 0) + took.taken;
        if (took.files.length) file.files = took.files;
        if (took.notes.length) file.file_notes = took.notes;
      }
    }
    const w = writeNew(dir, `${id}.json`, JSON.stringify(file, null, 2) + "\n");
    if (w === "written" && read.mode === "issues") {
      // A ticket counts toward the channel's day and its author's; a follow-up only toward its ticket's. Its pictures count
      // toward its ticket's allowance.
      written.push(id);
      const tk = rs.tickets ?? (rs.tickets = {});
      if (followUpOf) {
        if (Object.hasOwn(tk, followUpOf)) { tk[followUpOf].f++; if (shots) tk[followUpOf].s = (tk[followUpOf].s ?? 0) + shots; }
        rs.issue_day!.follow_ups++;
      }
      else { rs.written++; tk[id] = { a: authorId, t: snowflakeMs(id), f: 0, ...(shots ? { s: shots } : {}) }; }
      // Taken in private: who filed a ticket (the only person its receipt and notes go to), and the message comes down.
      if (priv) { if (!followUpOf) setAsked(rs, id, authorId, false, now.getTime(), true); queueDelete(rs, id); }
    }
    else if (w === "written") {
      written.push(id); rs.written++; rs.authors[authorId] = [...times, now.getTime()];
      if (priv) { setAsked(rs, id, authorId, false, now.getTime()); queueDelete(rs, id); }
      // v12.70: with progress on, a kept message of someone under Who may write (a Prop channel or a hall, never a support
      // channel's stranger) gets the receipt, after its file is written; and it is remembered as one a status line may
      // answer. A refused receipt is said once and asked again after RECEIPT_RETRY_MS; a rate limit only skips this one.
      if (progress && (read.mode === "butler" || read.mode === "hall")) {
        rs.kept = [...(rs.kept ?? []).filter((k) => k !== id), id].slice(-KEPT_MAX);
        if (!rateLimitHolds(rs.receipt_retry_at, now)) {
          const r = await botReact(call, token, dest.channel, id);
          if (r.ok) { rs.receipt_problem = null; rs.receipt_retry_at = null; }
          else if (r.refused) { rs.receipt_problem = r.error; rs.receipt_retry_at = new Date(now.getTime() + RECEIPT_RETRY_MS).toISOString(); }
          // v12.75 (review g5 C10): a rate limit's own wait (botReact carries it; it was dropped here) is the receipt's wait too,
          // so the next messages of this pass, and the passes that follow within Discord's time, do not ask into the limit
          // again. Not a refusal: nothing is said as a problem. The wait is Discord's own (already held to RETRY_AFTER_MAX_MS by
          // discordBotCall, and rateLimitHolds ignores one further ahead than that).
          else if (r.retryAfterMs !== undefined) rs.receipt_retry_at = new Date(now.getTime() + r.retryAfterMs).toISOString();
        }
      }
    }
    else if (w !== "exists") {
      // Not lost: the cursor goes back to before it, and it is tried again next time.
      rs.after = before;
      rs.failing = `a message could not be written: ${w.error}`;
      rs.last_error = rs.failing;
      writeFailed = true;
      break;
    }
  }
  if (read.mode === "issues") pruneTickets(rs);
  if (!writeFailed) {
    if (diag > 0 && emptyNow === diag) rs.failing = INTENT_OFF;
    else if (diag > emptyNow) rs.failing = null;
    else rs.failing = rs.failing === INTENT_OFF ? INTENT_OFF : null;
  }
  // v12.34: what was taken privately comes down from the channel, and each conversation is read. An issue desk's: only
  // the conversations of people whose ticket is within its day, only for follow-ups to it.
  if ((read.mode === "support" || read.mode === "issues") && read.private === true && !rateLimitHolds(rs.retry_at, now)) {
    await deletePending(dest, token, rs, call);
    if (read.mode === "issues") await readIssueDms(dest, token, rs, now, dir, call, written, img);
    else await readDms(dest, token, rs, now, dir, call, written);
  }
  return { rs, written };
}

/** Deliver the replies PROMPIT filed in the courier's support-out/approved/ (v12.30): only to a bot
 *  channel read in support mode, only with the bot, and automatic ones only within that channel's
 *  daily cap, counted here as well as in PROMPIT. Claimed before posting and filed after, as the
 *  outbox's messages are; a rate limit puts the reply back. */
export async function deliverSupportReplies(
  dir: string, conn: ConnectorsFile, token: string, dayIn: DiscordDay, now: Date, call: DiscordBotCall = discordBotCall,
  // v12.34: the channels' read states, by channel ID: who asked each question taken privately, and their
  // conversations. Changed in place when a conversation is opened again or used.
  reads: Record<string, DiscordReadState> = {},
): Promise<{ sent: string[]; failed: { name: string; why: string }[]; stuck: { name: string; why: string }[]; day: DiscordDay }> {
  const sent: string[] = []; const failed: { name: string; why: string }[] = []; const stuck: { name: string; why: string }[] = [];
  const today = localDay(now);
  // v12.39: a day stamped later than today keeps its counts, relabelled as today (keepsDay).
  const day: DiscordDay = keepsDay(dayIn.day, today) ? { ...dayIn, day: today, retries: { ...dayIn.retries }, support: { ...(dayIn.support ?? {}) } } : { ...freshDiscordDay(today), last_ok: dayIn.last_ok, last_error: dayIn.last_error, ...(dayIn.auto_done ? { auto_done: dayIn.auto_done } : {}) };
  day.support = day.support ?? {};
  if (!conn.discord.enabled) return { sent, failed, stuck, day };
  if (rateLimitHolds(day.retry_at, now)) return { sent, failed, stuck, day };
  day.retry_at = null;
  const nameOk = (n: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/.test(n);
  const approvedDir = `${dir}/approved`;
  // v12.33: through a temp file and a rename, so PROMPIT never reads half a receipt.
  const file = (folder: "sent" | "failed", name: string, body: Record<string, unknown>) => {
    Deno.mkdirSync(`${dir}/${folder}`, { recursive: true });
    const target = receiptPath(`${dir}/${folder}`, name);
    const tmp = `${target}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    Deno.writeTextFileSync(tmp, JSON.stringify(body, null, 2) + "\n");
    try { Deno.renameSync(tmp, target); } catch (e) { try { Deno.removeSync(tmp); } catch { /* gone */ } throw e; }
  };
  day.auto_done = [...(day.auto_done ?? [])];
  let names: string[] = [];
  try { names = [...Deno.readDirSync(approvedDir)].filter((e) => e.isFile).map((e) => e.name).sort(); } catch { return { sent, failed, stuck, day }; }
  for (const n of names) {
    if (!/\.json\.sending$/.test(n)) continue;
    const name = n.slice(0, -".sending".length);
    if (!nameOk(name)) continue;
    const src = `${approvedDir}/${n}`;
    let age = Infinity; try { const m = Deno.statSync(src).mtime; if (m) age = now.getTime() - m.getTime(); } catch { continue; }
    if (age < DISCORD_CLAIM_STALE_MS) continue;
    let base: Record<string, unknown> = {};
    try { const o = JSON.parse(Deno.readTextFileSync(src)); if (o && typeof o === "object" && !Array.isArray(o)) base = o; } catch { /* kept empty */ }
    try {
      file("failed", name, { ...base, courier: { at: now.toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether it reached Discord is UNKNOWN - look in the channel before answering again" } });
      Deno.removeSync(src);
      stuck.push({ name, why: "interrupted between send and filing; whether it was sent is UNKNOWN" });
    } catch { /* still there next pass */ }
  }
  for (const name of names) {
    if (!nameOk(name)) continue;
    const src = `${approvedDir}/${name}`;
    let o: Record<string, unknown>;
    try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const claimed = `${src}.sending`;
    try { Deno.renameSync(src, claimed); } catch { continue; }
    stampClaim(claimed, now);
    const p = parseSupportReply(o);
    const row = "item" in p ? conn.discord.destinations.find((d) => d.name === p.item.to) : undefined;
    const auto = "item" in p && p.item.decided_by === "support-auto";
    const used = row && Object.hasOwn(day.support!, row.name) ? day.support![row.name] : 0;
    // v12.33: one automatic reply per message, ever. A second can only come from a fault on PROMPIT's
    // side (a queue it could not save); the person was answered once already.
    const twice = auto && "item" in p && day.auto_done!.includes(p.item.reply_to);
    const why = "error" in p ? p.error
      : !row || row.kind !== "bot" || row.read?.mode !== "support" ? `"${p.item.to}" is not a support channel`
      : twice ? "an automatic reply to this message went out already; it is not sent twice"
      : botReady(token)
      ?? (auto && used >= row.read.reply_daily_cap ? `over the daily cap of ${row.read.reply_daily_cap} automatic replies (the courier's count)` : null);
    let outcome: { ok: true; id: string } | { ok: false; retryAfterMs?: number; error: string };
    if (why) outcome = { ok: false, error: why };
    else {
      const item = (p as { item: SupportReply }).item;
      // v12.34: a question taken privately is answered in that person's conversation, whatever the channel's
      // setting says now, and quoted only when it was written there; a channel answered in private posts
      // nothing in public.
      const rs = reads[row!.channel!];
      const asked = rs?.asked && Object.hasOwn(rs.asked, item.reply_to) ? rs.asked[item.reply_to] : null;
      if (rs && asked) {
        const dm = await dmFor(rs, token, call, asked.a, now);
        if ("error" in dm) outcome = { ok: false, error: `the private conversation could not be opened: ${dm.error}`, ...(dm.retryAfterMs ? { retryAfterMs: dm.retryAfterMs } : {}) };
        else {
          outcome = await botPost(call, token, dm.ch, item.text, asked.dm ? item.reply_to : undefined);
          if (outcome.ok) { const e = rs.dms?.[asked.a]; if (e) e.last = now.getTime(); }
        }
      } else if (row!.read!.private) outcome = { ok: false, error: "this question was not taken privately, and the channel is answered only in private: answer it yourself in Discord" };
      else outcome = await botPost(call, token, row!.channel!, item.text, item.reply_to);
    }
    if (!outcome.ok && outcome.retryAfterMs) {
      const tries = (day.retries[name] ?? 0) + 1;
      day.retries[name] = tries;
      if (tries < DISCORD_MAX_RETRIES) {
        try { Deno.renameSync(claimed, src); } catch { stuck.push({ name, why: "rate limited, and could not be put back; it is still claimed" }); }
        day.retry_at = new Date(now.getTime() + outcome.retryAfterMs).toISOString();
        day.last_error = outcome.error;
        break;
      }
      outcome = { ok: false, error: `rate limited by Discord ${tries} times; not retried again` };
    }
    try {
      file(outcome.ok ? "sent" : "failed", name, { ...o, courier: { at: now.toISOString(), outcome: outcome.ok ? "sent" : twice ? "duplicate" : "failed", detail: outcome.ok ? `Discord message ${outcome.id || "(no id)"}` : scrubAddresses(outcome.error) } });
      Deno.removeSync(claimed);
    } catch (err) {
      const msg = scrubAddresses(err instanceof Error ? err.message : String(err));
      if (outcome.ok) stuck.push({ name, why: `sent, but could not be filed (${msg}); the claimed copy is still in approved/` });
      else failed.push({ name, why: `could not file the receipt: ${msg}` });
      continue;
    }
    if (outcome.ok) {
      sent.push(name); day.sent++; day.last_ok = now.toISOString();
      if (auto && row) {
        day.support![row.name] = used + 1;
        day.auto_done!.push((p as { item: SupportReply }).item.reply_to);
        if (day.auto_done!.length > AUTO_DONE_MAX) day.auto_done = day.auto_done!.slice(-AUTO_DONE_MAX);
      }
    } else { failed.push({ name, why: scrubAddresses(outcome.error) }); day.failed++; day.last_error = scrubAddresses(outcome.error); }
  }
  return { sent, failed, stuck, day };
}

/** v12.44: PROMPIT's answer to a hall's command, filed in the courier's hall-out/approved/: to, reply_to (the command), the
 *  text, and who let it go ("hall-auto", the operator's rule for that hall; or "operator", approved in OUTBOX). Never read
 *  from a project's outbox. */
export interface HallAnswer { kind: "reply"; to: string; reply_to: string; text: string; decided_by: "hall-auto" | "operator" }

export function parseHallAnswer(o: Record<string, unknown>): { item: HallAnswer } | { error: string } {
  if (o.kind !== "reply") return { error: "not an answer to a command" };
  if (o.decided !== "approve" || (o.decided_by !== "hall-auto" && o.decided_by !== "operator")) return { error: "not approved" };
  const p = parseDiscordRequest({ kind: "message", to: o.to, text: o.text, reply_to: o.reply_to });
  if ("error" in p) return p;
  if (p.item.kind !== "message" || !p.item.reply_to) return { error: "reply_to is missing" };
  return { item: { kind: "reply", to: p.item.to, reply_to: p.item.reply_to, text: p.item.text, decided_by: o.decided_by } };
}

/* ---- Prop: Set a reminder when asked ----------------------------------------------------------------------------------
 *
 * PROMPIT files a reminder that is due in the out folder its own answers use for that connector (hall-out/, telegram-out/,
 * slack-out/, email-out/), under approved/, named rem-<prop>-<id>-<due>.json: the place it was asked in (`to`), the one
 * person it is for (`person`), its words, and who let it go ("operator", approved in OUTBOX; or "rule", the connector's reply
 * rule). This kind is taken only from those folders and only by that name: one in a Prop's outbox/ is never sent by any pass
 * (each takes only its own kinds there). Each connector checks the person against its own copy of the list, as for a reply;
 * one let go by the rule goes only while that rule is on, never with a link, and within its daily cap. */
export const REMINDER_SEND_RE = /^rem-[0-9a-f]{8}-\d{1,9}-\d{1,15}\.json$/;
/** The longest words a reminder send carries: PROMPIT's head, 1,900 of the Prop's, and the late mark. */
export const REMINDER_SEND_MAX = 1_950;
export interface ReminderSend { to: string; person: string; text: string; by: "operator" | "rule" }

export function parseReminderSend(o: Record<string, unknown>): { item: ReminderSend } | { error: string } {
  if (o.kind !== "reminder") return { error: "not a reminder" };
  if (o.decided !== "approve" || (o.decided_by !== "operator" && o.decided_by !== "rule")) return { error: "not approved" };
  const text = typeof o.text === "string" ? o.text.replace(/\r\n?/g, "\n").trim() : "";
  if (!text) return { error: "text is empty" };
  if (text.length > REMINDER_SEND_MAX) return { error: `text longer than ${REMINDER_SEND_MAX} characters` };
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return { error: "text holds a control character" };
  const to = typeof o.to === "string" ? o.to.trim() : "", person = typeof o.person === "string" ? o.person.trim() : "";
  if (!to || to.length > 254 || !person || person.length > 254) return { error: "it names no place or no person" };
  return { item: { to, person, text, by: o.decided_by } };
}

/** Send the reminders PROMPIT filed in `dir`/approved/ (one connector's out folder), oldest name first, each claimed, handed to
 *  `send` (the connector's own checks and post), and filed with a receipt in sent/ or failed/. A rate limit puts it back and
 *  ends the pass. A claim left by a pass that stopped between sending and filing is filed as failed, never sent again. */
export async function reminderPass(
  dir: string, now: Date,
  send: (r: ReminderSend) => Promise<{ ok: true; detail: string } | { ok: false; retryAfterMs?: number; error: string }>,
): Promise<{ sent: string[]; failed: { name: string; why: string }[]; retryAfterMs?: number }> {
  const sent: string[] = [], failed: { name: string; why: string }[] = [];
  const approved = `${dir}/approved`;
  const file = (folder: "sent" | "failed", name: string, body: Record<string, unknown>) => {
    Deno.mkdirSync(`${dir}/${folder}`, { recursive: true });
    const target = receiptPath(`${dir}/${folder}`, name);
    const tmp = `${target}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try { Deno.writeTextFileSync(tmp, JSON.stringify(body, null, 2) + "\n"); Deno.renameSync(tmp, target); }
    catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
  };
  let names: string[] = [];
  try { names = [...Deno.readDirSync(approved)].filter((e) => e.isFile).map((e) => e.name).sort(); } catch { return { sent, failed }; }
  for (const n of names) {
    if (!n.endsWith(".json.sending") || !REMINDER_SEND_RE.test(n.slice(0, -".sending".length))) continue;
    const src = `${approved}/${n}`;
    let age = Infinity; try { const m = Deno.statSync(src).mtime; if (m) age = now.getTime() - m.getTime(); } catch { continue; }
    if (age < DISCORD_CLAIM_STALE_MS) continue;
    let base: Record<string, unknown> = {};
    try { const o = JSON.parse(Deno.readTextFileSync(src)); if (o && typeof o === "object" && !Array.isArray(o)) base = o; } catch { /* kept empty */ }
    try {
      file("failed", n.slice(0, -".sending".length), { ...base, courier: { at: now.toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether it was sent is UNKNOWN" } });
      Deno.removeSync(src);
    } catch { /* still there next pass */ }
  }
  for (const name of names) {
    if (!REMINDER_SEND_RE.test(name)) continue;
    const src = `${approved}/${name}`, claimed = `${src}.sending`;
    let o: Record<string, unknown>;
    try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    try { Deno.renameSync(src, claimed); } catch { continue; }
    stampClaim(claimed, now);
    const p = parseReminderSend(o);
    let out: { ok: true; detail: string } | { ok: false; retryAfterMs?: number; error: string };
    try { out = "error" in p ? { ok: false, error: p.error } : await send(p.item); }
    catch (e) { out = { ok: false, error: scrubAddresses(e instanceof Error ? e.message : String(e)) }; }
    if (!out.ok && out.retryAfterMs !== undefined) {
      try { Deno.renameSync(claimed, src); } catch { /* filed as interrupted once stale */ }
      return { sent, failed, retryAfterMs: out.retryAfterMs };
    }
    try {
      file(out.ok ? "sent" : "failed", name, { ...o, courier: { at: now.toISOString(), outcome: out.ok ? "sent" : "failed", detail: out.ok ? out.detail : scrubAddresses(out.error) } });
      Deno.removeSync(claimed);
    } catch { failed.push({ name, why: out.ok ? "sent, but could not be filed; the claimed copy is still in approved/" : "could not file the receipt" }); continue; }
    if (out.ok) sent.push(name); else failed.push({ name, why: scrubAddresses(out.error) });
  }
  return { sent, failed };
}

/** Discord's reminder sends (reminderPass): only to a bot channel read for a Prop (a Prop channel or a hall), only to a person
 *  under its Who may write, pinging that one person and no one else (their mention in front, the only ID allowed to ping).
 *  One let go by the rule only while that channel is the operator's own with approval off, never with a link, within the
 *  daily cap for what goes without approval (counted here). */
export async function deliverDiscordReminders(dir: string, conn: ConnectorsFile, token: string, dayIn: DiscordDay, now: Date, call: DiscordBotCall = discordBotCall): Promise<{ sent: string[]; failed: { name: string; why: string }[]; day: DiscordDay }> {
  const day: DiscordDay = { ...dayIn };
  if (!conn.discord.enabled || rateLimitHolds(day.retry_at, now)) return { sent: [], failed: [], day };
  const r = await reminderPass(dir, now, async (x) => {
    const row = conn.discord.destinations.find((d) => d.name === x.to);
    const rd = row && row.kind === "bot" && row.channel ? row.read : undefined;
    if (!rd || (rd.mode !== "butler" && rd.mode !== "hall")) return { ok: false, error: `"${x.to}" is not a channel the bot reads for a Prop` };
    if (!DISCORD_SNOWFLAKE_RE.test(x.person) || !rd.allow_from.includes(x.person)) return { ok: false, error: "the person is not under that channel's Who may write" };
    if (x.by === "rule") {
      if (!(row!.mine && row!.auto_send === true)) return { ok: false, error: "approval is on for that channel now; a reminder set by the rule waits for it" };
      if (NOTIFY_LINK_RE.test(x.text)) return { ok: false, error: "a reminder that goes without approval may not hold a link" };
      if (day.auto >= conn.discord.mine_daily_cap) return { ok: false, error: `over the daily cap of ${conn.discord.mine_daily_cap} sends without approval` };
    }
    const ready = botReady(token);
    if (ready) return { ok: false, error: ready };
    const res = await botPost(call, token, row!.channel!, `<@${x.person}> ${x.text}`, undefined, x.person);
    if (!res.ok) return res.retryAfterMs ? { ok: false, retryAfterMs: res.retryAfterMs, error: res.error } : { ok: false, error: res.error };
    if (x.by === "rule") day.auto++;
    day.sent++; day.last_ok = now.toISOString();
    return { ok: true, detail: `Discord message ${res.id || "(no id)"}` };
  });
  if (r.retryAfterMs !== undefined) day.retry_at = new Date(now.getTime() + r.retryAfterMs).toISOString();
  day.failed += r.failed.length;
  return { sent: r.sent, failed: r.failed, day };
}

/** Deliver PROMPIT's answers to hall commands from the courier's hall-out/approved/ (v12.44): only to a bot channel read as
 *  a hall, only with the bot, as a reply to the command. One that goes without approval ("hall-auto") goes only while the
 *  operator's rule for that hall is on, within its daily cap (counted here), never with a link, and at most once per
 *  command. Claimed before posting and filed after; a rate limit puts it back. */
export async function deliverHallAnswers(
  dir: string, conn: ConnectorsFile, token: string, dayIn: DiscordDay, now: Date, call: DiscordBotCall = discordBotCall,
): Promise<{ sent: string[]; failed: { name: string; why: string }[]; stuck: { name: string; why: string }[]; day: DiscordDay }> {
  const sent: string[] = []; const failed: { name: string; why: string }[] = []; const stuck: { name: string; why: string }[] = [];
  const today = localDay(now);
  const day: DiscordDay = keepsDay(dayIn.day, today) ? { ...dayIn, day: today, retries: { ...dayIn.retries }, hall: { ...(dayIn.hall ?? {}) } } : { ...freshDiscordDay(today), last_ok: dayIn.last_ok, last_error: dayIn.last_error, ...(dayIn.auto_done ? { auto_done: dayIn.auto_done } : {}) };
  day.hall = day.hall ?? {};
  if (!conn.discord.enabled) return { sent, failed, stuck, day };
  if (rateLimitHolds(day.retry_at, now)) return { sent, failed, stuck, day };
  day.retry_at = null;
  const nameOk = (n: string) => /^\d{17,20}\.json$/.test(n);
  const approvedDir = `${dir}/approved`;
  const file = (folder: "sent" | "failed", name: string, body: Record<string, unknown>) => {
    Deno.mkdirSync(`${dir}/${folder}`, { recursive: true });
    const target = receiptPath(`${dir}/${folder}`, name);
    const tmp = `${target}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    Deno.writeTextFileSync(tmp, JSON.stringify(body, null, 2) + "\n");
    try { Deno.renameSync(tmp, target); } catch (e) { try { Deno.removeSync(tmp); } catch { /* gone */ } throw e; }
  };
  day.auto_done = [...(day.auto_done ?? [])];
  let names: string[] = [];
  try { names = [...Deno.readDirSync(approvedDir)].filter((e) => e.isFile).map((e) => e.name).sort(); } catch { return { sent, failed, stuck, day }; }
  // A claim left by a courier that stopped between posting and filing: whether it went is unknown, so it is never posted again.
  for (const n of names) {
    if (!/\.json\.sending$/.test(n)) continue;
    const name = n.slice(0, -".sending".length);
    if (!nameOk(name)) continue;
    const src = `${approvedDir}/${n}`;
    let age = Infinity; try { const m = Deno.statSync(src).mtime; if (m) age = now.getTime() - m.getTime(); } catch { continue; }
    if (age < DISCORD_CLAIM_STALE_MS) continue;
    let base: Record<string, unknown> = {};
    try { const o = JSON.parse(Deno.readTextFileSync(src)); if (o && typeof o === "object" && !Array.isArray(o)) base = o; } catch { /* kept empty */ }
    try {
      file("failed", name, { ...base, courier: { at: now.toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether it reached Discord is UNKNOWN" } });
      Deno.removeSync(src);
      stuck.push({ name, why: "interrupted between send and filing; whether it was sent is UNKNOWN" });
    } catch { /* still there next pass */ }
  }
  for (const name of names) {
    if (!nameOk(name)) continue;
    const src = `${approvedDir}/${name}`;
    let o: Record<string, unknown>;
    try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const claimed = `${src}.sending`;
    try { Deno.renameSync(src, claimed); } catch { continue; }
    stampClaim(claimed, now);
    const p = parseHallAnswer(o);
    const row = "item" in p ? conn.discord.destinations.find((d) => d.name === p.item.to) : undefined;
    const auto = "item" in p && p.item.decided_by === "hall-auto";
    const used = row && Object.hasOwn(day.hall!, row.name) ? day.hall![row.name] : 0;
    const twice = auto && "item" in p && day.auto_done!.includes(p.item.reply_to);
    const why = "error" in p ? p.error
      : !row || row.kind !== "bot" || row.read?.mode !== "hall" ? `"${p.item.to}" is not a hall`
      : auto && !row.read.answers_auto ? "answers to commands in this hall wait for approval now; approve it in OUTBOX"
      : auto && NOTIFY_LINK_RE.test(p.item.text) ? "an answer that goes without approval may not hold a link"
      : twice ? "an answer to this command went out already; it is not sent twice"
      : botReady(token)
      ?? (auto && used >= row.read.reply_daily_cap ? `over the daily cap of ${row.read.reply_daily_cap} answers without approval (the courier's count)` : null);
    let outcome: { ok: true; id: string } | { ok: false; retryAfterMs?: number; error: string };
    if (why) outcome = { ok: false, error: why };
    else {
      const item = (p as { item: HallAnswer }).item;
      outcome = await botPost(call, token, row!.channel!, item.text, item.reply_to);
    }
    if (!outcome.ok && outcome.retryAfterMs) {
      const tries = (day.retries[name] ?? 0) + 1;
      day.retries[name] = tries;
      if (tries < DISCORD_MAX_RETRIES) {
        try { Deno.renameSync(claimed, src); } catch { stuck.push({ name, why: "rate limited, and could not be put back; it is still claimed" }); }
        day.retry_at = new Date(now.getTime() + outcome.retryAfterMs).toISOString();
        day.last_error = outcome.error;
        break;
      }
      outcome = { ok: false, error: `rate limited by Discord ${tries} times; not retried again` };
    }
    try {
      file(outcome.ok ? "sent" : "failed", name, { ...o, courier: { at: now.toISOString(), outcome: outcome.ok ? "sent" : twice ? "duplicate" : "failed", detail: outcome.ok ? `Discord message ${outcome.id || "(no id)"}` : scrubAddresses(outcome.error) } });
      Deno.removeSync(claimed);
    } catch (err) {
      const msg = scrubAddresses(err instanceof Error ? err.message : String(err));
      if (outcome.ok) stuck.push({ name, why: `sent, but could not be filed (${msg}); the claimed copy is still in approved/` });
      else failed.push({ name, why: `could not file the receipt: ${msg}` });
      continue;
    }
    if (outcome.ok) {
      sent.push(name); day.sent++; day.last_ok = now.toISOString();
      if (auto && row) {
        day.hall![row.name] = used + 1;
        day.auto_done!.push((p as { item: HallAnswer }).item.reply_to);
        if (day.auto_done!.length > AUTO_DONE_MAX) day.auto_done = day.auto_done!.slice(-AUTO_DONE_MAX);
      }
    } else { failed.push({ name, why: scrubAddresses(outcome.error) }); day.failed++; day.last_error = scrubAddresses(outcome.error); }
  }
  return { sent, failed, stuck, day };
}

/** What PROMPIT posts on an issue desk, from the courier's issues-out/approved/, sent without approval ("issues-auto"): the
 *  receipt (a reply to the ticket, ISSUE_RECEIPT_RE), an outcome note (a reply to the ticket, ISSUE_NOTE_RE), or the fixed
 *  post (no reply, ISSUE_POST_RE). `key`: what the courier sends once, ever: the ticket's message for a receipt (as before),
 *  "note:" and that message for a note, "post:", the desk and the issue's number for a post. */
/** `private`: PROMPIT's mark that the ticket was taken in private, so it never goes to the channel, even when the courier no
 *  longer knows who filed it. */
export interface IssueReceipt { kind: "reply" | "post"; to: string; reply_to?: string; text: string; decided_by: "issues-auto"; key: string; private?: true }

export function parseIssueReceipt(o: Record<string, unknown>): { item: IssueReceipt } | { error: string } {
  if (o.kind !== "reply" && o.kind !== "post") return { error: "not a receipt, note or post on an issue desk" };
  if (o.decided !== "approve" || o.decided_by !== "issues-auto") return { error: "not a receipt PROMPIT filed" };
  const text = typeof o.text === "string" ? o.text : "";
  if (o.kind === "post") {
    const m = ISSUE_POST_RE.test(text) ? /I-(\d+)/.exec(text) : null;
    if (!m) return { error: "not the fixed words of a post that an issue is fixed" };
    const p = parseDiscordRequest({ kind: "message", to: o.to, text });
    if ("error" in p) return p;
    if (p.item.kind !== "message") return { error: "not a post to a destination" };
    return { item: { kind: "post", to: p.item.to, text: p.item.text, decided_by: "issues-auto", key: `post:${p.item.to}:${m[1]}` } };
  }
  const note = ISSUE_NOTE_RE.test(text);
  if (!note && !ISSUE_RECEIPT_RE.test(text)) return { error: "not the fixed words of a receipt or a note" };
  const p = parseDiscordRequest({ kind: "message", to: o.to, text, reply_to: o.reply_to });
  if ("error" in p) return p;
  if (p.item.kind !== "message" || !p.item.reply_to) return { error: "reply_to is missing" };
  return { item: { kind: "reply", to: p.item.to, reply_to: p.item.reply_to, text: p.item.text, decided_by: "issues-auto", key: note ? `note:${p.item.reply_to}` : p.item.reply_to, ...(o.private === true ? { private: true as const } : {}) } };
}

/** Deliver PROMPIT's receipts, outcome notes and fixed posts on issue desks from the courier's issues-out/approved/: only to a
 *  bot channel read as an issue desk, only with the bot, receipts and notes as a reply to the ticket, all within the desk's
 *  reply_daily_cap (counted here), each at most once (its `key`). A note that names a question channel goes only when that is
 *  this desk's own `questions_to`. The receipt's own message ID is remembered against its ticket (in `reads`, changed in
 *  place), so a reply to the receipt adds to the ticket. Claimed before posting and filed after; a rate limit puts it back. */
export async function deliverIssueReceipts(
  dir: string, conn: ConnectorsFile, token: string, dayIn: DiscordDay, now: Date, call: DiscordBotCall = discordBotCall,
  reads: Record<string, DiscordReadState> = {},
): Promise<{ sent: string[]; failed: { name: string; why: string }[]; stuck: { name: string; why: string }[]; day: DiscordDay }> {
  const sent: string[] = []; const failed: { name: string; why: string }[] = []; const stuck: { name: string; why: string }[] = [];
  const today = localDay(now);
  const day: DiscordDay = keepsDay(dayIn.day, today) ? { ...dayIn, day: today, retries: { ...dayIn.retries }, issues: { ...(dayIn.issues ?? {}) } } : { ...freshDiscordDay(today), last_ok: dayIn.last_ok, last_error: dayIn.last_error, ...(dayIn.auto_done ? { auto_done: dayIn.auto_done } : {}) };
  day.issues = day.issues ?? {};
  if (!conn.discord.enabled) return { sent, failed, stuck, day };
  if (rateLimitHolds(day.retry_at, now)) return { sent, failed, stuck, day };
  day.retry_at = null;
  // A receipt, a note (<message id>.note.json) or a fixed post (post-<desk>-<issue>.json).
  const nameOk = (n: string) => /^(?:\d{17,20}(?:\.note)?|post-[a-z0-9][a-z0-9_-]{0,31}-[1-9]\d{0,8})\.json$/.test(n);
  const approvedDir = `${dir}/approved`;
  const file = (folder: "sent" | "failed", name: string, body: Record<string, unknown>) => {
    Deno.mkdirSync(`${dir}/${folder}`, { recursive: true });
    const target = receiptPath(`${dir}/${folder}`, name);
    const tmp = `${target}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    Deno.writeTextFileSync(tmp, JSON.stringify(body, null, 2) + "\n");
    try { Deno.renameSync(tmp, target); } catch (e) { try { Deno.removeSync(tmp); } catch { /* gone */ } throw e; }
  };
  day.auto_done = [...(day.auto_done ?? [])];
  let names: string[] = [];
  try { names = [...Deno.readDirSync(approvedDir)].filter((e) => e.isFile).map((e) => e.name).sort(); } catch { return { sent, failed, stuck, day }; }
  // A claim left by a courier that stopped between posting and filing: whether it went is unknown, so it is never posted again.
  for (const n of names) {
    if (!/\.json\.sending$/.test(n)) continue;
    const name = n.slice(0, -".sending".length);
    if (!nameOk(name)) continue;
    const src = `${approvedDir}/${n}`;
    let age = Infinity; try { const m = Deno.statSync(src).mtime; if (m) age = now.getTime() - m.getTime(); } catch { continue; }
    if (age < DISCORD_CLAIM_STALE_MS) continue;
    let base: Record<string, unknown> = {};
    try { const o = JSON.parse(Deno.readTextFileSync(src)); if (o && typeof o === "object" && !Array.isArray(o)) base = o; } catch { /* kept empty */ }
    try {
      file("failed", name, { ...base, courier: { at: now.toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether it reached Discord is UNKNOWN" } });
      Deno.removeSync(src);
      stuck.push({ name, why: "interrupted between send and filing; whether it was sent is UNKNOWN" });
    } catch { /* still there next pass */ }
  }
  for (const name of names) {
    if (!nameOk(name)) continue;
    const src = `${approvedDir}/${name}`;
    let o: Record<string, unknown>;
    try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const claimed = `${src}.sending`;
    try { Deno.renameSync(src, claimed); } catch { continue; }
    stampClaim(claimed, now);
    const p = parseIssueReceipt(o);
    const row = "item" in p ? conn.discord.destinations.find((d) => d.name === p.item.to) : undefined;
    const used = row && Object.hasOwn(day.issues!, row.name) ? day.issues![row.name] : 0;
    const twice = "item" in p && day.auto_done!.includes(p.item.key);
    const mentions = "item" in p ? [...p.item.text.matchAll(/<#(\d{17,20})>/g)].map((m) => m[1]) : [];
    const what = "item" in p ? (p.item.kind === "post" ? "a post that this issue is fixed" : p.item.key.startsWith("note:") ? "a note on this ticket" : "a receipt on this ticket") : "";
    const why = "error" in p ? p.error
      : !row || row.kind !== "bot" || row.read?.mode !== "issues" ? `"${p.item.to}" is not an issue desk`
      : twice ? `${what} went out already; it is not sent twice`
      : mentions.some((c) => c !== row.read!.questions_to) ? "the note names a channel that is not this desk's question channel"
      : botReady(token)
      ?? (used >= row.read.reply_daily_cap ? `over the daily cap of ${row.read.reply_daily_cap} receipts, notes and posts (the courier's count)` : null);
    let outcome: { ok: true; id: string } | { ok: false; retryAfterMs?: number; error: string };
    // A ticket taken in private: its receipt and notes go to the conversation of the person who filed it (the courier's own
    // record, never a name or an ID PROMPIT writes), whatever the desk's switch says now, and never to the channel. The fixed
    // post holds no one's words and stays in the channel.
    const rsDesk = row ? reads[row.channel ?? ""] : undefined;
    const itemNow = "item" in p ? p.item : null;
    const asked = itemNow?.kind === "reply" && rsDesk?.asked && Object.hasOwn(rsDesk.asked, itemNow.reply_to!) ? rsDesk.asked[itemNow.reply_to!] : null;
    let dmCh = "";
    if (why) outcome = { ok: false, error: why };
    else if (itemNow!.kind === "reply" && !asked && itemNow!.private) outcome = { ok: false, error: "this ticket was taken in private, and the courier no longer knows who filed it: it is not posted in the channel" };
    else if (asked && ISSUE_DETAIL_CHANNEL_RE.test(itemNow!.text)) outcome = { ok: false, error: "this note's words are the channel's, and this ticket was taken in private" };
    else if (!asked && ISSUE_DETAIL_DM_RE.test(itemNow!.text)) outcome = { ok: false, error: "this note's words are for a private conversation, and this ticket was not taken in private" };
    else if (asked) {
      const dm = await dmFor(rsDesk!, token, call, asked.a, now);
      if ("error" in dm) outcome = { ok: false, error: `the private conversation could not be opened: ${dm.error}`, ...(dm.retryAfterMs ? { retryAfterMs: dm.retryAfterMs } : {}) };
      else {
        dmCh = dm.ch;
        outcome = await botPost(call, token, dm.ch, itemNow!.text);
        if (outcome.ok) { const e = rsDesk!.dms?.[asked.a]; if (e) e.last = now.getTime(); }
      }
    }
    else outcome = await botPost(call, token, row!.channel!, itemNow!.text, itemNow!.kind === "reply" ? itemNow!.reply_to : undefined);
    if (!outcome.ok && outcome.retryAfterMs) {
      const tries = (day.retries[name] ?? 0) + 1;
      day.retries[name] = tries;
      if (tries < DISCORD_MAX_RETRIES) {
        try { Deno.renameSync(claimed, src); } catch { stuck.push({ name, why: "rate limited, and could not be put back; it is still claimed" }); }
        day.retry_at = new Date(now.getTime() + outcome.retryAfterMs).toISOString();
        day.last_error = outcome.error;
        break;
      }
      outcome = { ok: false, error: `rate limited by Discord ${tries} times; not retried again` };
    }
    // Counted and remembered before filing: a receipt that went out is never sent again, even if it cannot be filed.
    if (outcome.ok) {
      const item = (p as { item: IssueReceipt }).item;
      day.issues![row!.name] = used + 1;
      day.auto_done!.push(item.key);
      if (day.auto_done!.length > AUTO_DONE_MAX) day.auto_done = day.auto_done!.slice(-AUTO_DONE_MAX);
      // Only the receipt's ID: a reply to the receipt adds to the ticket (a reply to a note does not).
      const tk = reads[row!.channel!]?.tickets;
      if (item.key === item.reply_to && tk && Object.hasOwn(tk, item.reply_to) && DISCORD_SNOWFLAKE_RE.test(outcome.id)) tk[item.reply_to].r = outcome.id;
      // In a private conversation a reply to the ticket's note adds to it as well.
      else if (dmCh && item.key === `note:${item.reply_to}` && tk && Object.hasOwn(tk, item.reply_to!) && DISCORD_SNOWFLAKE_RE.test(outcome.id)) tk[item.reply_to!].n = outcome.id;
    }
    try {
      file(outcome.ok ? "sent" : "failed", name, { ...o, courier: { at: now.toISOString(), outcome: outcome.ok ? "sent" : twice ? "duplicate" : "failed", detail: outcome.ok ? `Discord message ${outcome.id || "(no id)"}` : scrubAddresses(outcome.error) } });
      Deno.removeSync(claimed);
    } catch (err) {
      const msg = scrubAddresses(err instanceof Error ? err.message : String(err));
      if (outcome.ok) stuck.push({ name, why: `sent, but could not be filed (${msg}); the claimed copy is still in approved/` });
      else failed.push({ name, why: `could not file the receipt: ${msg}` });
      continue;
    }
    if (outcome.ok) { sent.push(name); day.sent++; day.last_ok = now.toISOString(); }
    else { failed.push({ name, why: scrubAddresses(outcome.error) }); day.failed++; day.last_error = scrubAddresses(outcome.error); }
  }
  return { sent, failed, stuck, day };
}

/* ---- a support channel answered in private (v12.34) ------------------------
 * The operator, 3 October 2026: "How can I allow any channel member to ask queries to a butler-bot but make
 * that conversation only visible to the user and the bot, like a standard user-to-user chat?" and then "Go
 * with A". A member writes once in the support channel. The courier opens a direct message with them
 * (POST /users/@me/channels) and says there that the question was received; only then is the question
 * taken, and taken down from the channel (the bot needs Manage Messages there). Answers, holding replies and
 * the operator's own answers go to that conversation, and what the member writes in it is read and queued
 * like a question, for DM_QUIET_MS after the last word. A member who does not accept direct messages gets
 * one short note in the channel a day, which never repeats the question. Discord's API only, on
 * discord.com; no gateway. The conversation a reply goes to comes from the courier's own record of who
 * asked, never from a name or an ID PROMPIT writes. */
/** Conversations followed at once per channel, and how long one is followed after its last word. */
export const DM_ACTIVE_MAX = 50;
export const DM_QUIET_MS = 24 * 3_600_000;
/** Questions taken privately that are remembered per channel, and for how long: a reply needs it. */
export const ASKED_MAX = 1000;
export const ASKED_KEEP_MS = 14 * 24 * 3_600_000;
/** Public messages still to be taken down, and people told today that they cannot be messaged. */
export const TO_DELETE_MAX = 200;
export const NOTED_MAX = 200;
/** The fixed line that opens a private conversation. */
export const DM_ACK_TEXT = "Your question was received. The answer will come here, in this private conversation; you can add to your question here too.";
/** The fixed note for a member who does not accept direct messages. It never repeats the question. */
export function dmClosedNote(author: string): string {
  return `<@${author}> I could not send you a private message, so your question was taken down and not answered. Allow direct messages from this server's members (this server's Privacy Settings), then ask again.`;
}

/** An issue desk taking tickets in private: the fixed line that opens the conversation, and the fixed note for someone who
 *  does not accept direct messages. Neither repeats anything the person wrote. */
export const ISSUE_DM_ACK_TEXT = "Your ticket was received. Updates will come here, in this private conversation; you can add to your ticket here too.";
export function issueDmClosedNote(author: string): string {
  return `<@${author}> I could not send you a private message, so your ticket was taken down and not filed. Allow direct messages from this server's members (this server's Privacy Settings), then file it again.`;
}
/** A private desk takes down, as well as refuses, a message its own limits refuse (the person's day, the account's age, the
 *  channel's day, a ticket's follow-ups); its fixed refusal note stays in the channel as before. The operator's pick
 *  (2026-11-29, "Take them down too"); false would leave such a message in the channel, as the support queue does. */
export const ISSUE_PRIVATE_TAKES_DOWN_REFUSED = true;

/** Keep a person's conversation, the least recently active dropped past DM_ACTIVE_MAX. */
function setDm(rs: DiscordReadState, author: string, e: { ch: string; after: string; last: number }): void {
  const dms = rs.dms ?? (rs.dms = {});
  dms[author] = e;
  const keys = Object.keys(dms);
  if (keys.length > DM_ACTIVE_MAX) for (const k of keys.sort((a, b) => dms[a].last - dms[b].last).slice(0, keys.length - DM_ACTIVE_MAX)) delete dms[k];
}

/** Remember who asked a question taken privately, and whether it was written in the conversation itself. An issue desk's
 *  tickets (`ageless`) are kept past ASKED_KEEP_MS, since a note that a ticket's issue is fixed can come weeks later; the count
 *  bound holds for both. */
function setAsked(rs: DiscordReadState, id: string, author: string, dm: boolean, t: number, ageless = false): void {
  const asked = rs.asked ?? (rs.asked = {});
  asked[id] = { a: author, dm, t };
  if (!ageless) for (const [k, v] of Object.entries(asked)) if (t - v.t > ASKED_KEEP_MS) delete asked[k];
  const keys = Object.keys(asked);
  if (keys.length > ASKED_MAX) for (const k of keys.sort((a, b) => asked[a].t - asked[b].t).slice(0, keys.length - ASKED_MAX)) delete asked[k];
}

/** A public message to take down from the channel, once the bot may. */
function queueDelete(rs: DiscordReadState, id: string): void {
  rs.to_delete = [...(rs.to_delete ?? []).filter((x) => x !== id), id].slice(-TO_DELETE_MAX);
}

/** Open a direct message with a person, or the one already open and active. A rate limit or a network
 *  failure is worth another try; anything else Discord refuses is not, for this person. */
async function dmFor(rs: DiscordReadState, token: string, call: DiscordBotCall, author: string, now: Date): Promise<{ ch: string; fresh: boolean } | { error: string; retryAfterMs?: number; again: boolean }> {
  const have = rs.dms && Object.hasOwn(rs.dms, author) ? rs.dms[author] : null;
  if (have && now.getTime() - have.last < DM_QUIET_MS) return { ch: have.ch, fresh: false };
  const a = await call("POST", "/users/@me/channels", token, { recipient_id: author });
  // "Opening direct messages too fast" (40003) is a rate limit whatever status it comes with: tried again later, never
  // taken for a person who does not accept direct messages.
  const code = a.body && typeof a.body === "object" ? Number((a.body as Record<string, unknown>).code) : NaN;
  if (a.status === 429 || code === 40003) return { error: "rate limited by Discord", retryAfterMs: a.retryAfterMs ?? 60_000, again: true };
  const ch = a.status === 200 && a.body && typeof a.body === "object" ? String((a.body as Record<string, unknown>).id ?? "") : "";
  if (DISCORD_SNOWFLAKE_RE.test(ch)) {
    setDm(rs, author, { ch, after: have?.ch === ch ? have.after : snowflakeAt(now.getTime()), last: now.getTime() });
    return { ch, fresh: true };
  }
  return { error: botCallProblem(a, "post"), again: a.status === 0 || a.status === 401 || a.status >= 500 };
}

/** The first step of a question taken privately: the conversation open, and the person told there.
 *  "ok": take the question. "closed": they cannot be messaged. Otherwise try again next pass. */
async function takePrivately(rs: DiscordReadState, token: string, call: DiscordBotCall, author: string, now: Date, ackText = DM_ACK_TEXT): Promise<"ok" | "closed" | { retryAfterMs: number } | { error: string }> {
  const dm = await dmFor(rs, token, call, author, now);
  if ("error" in dm) return dm.retryAfterMs ? { retryAfterMs: dm.retryAfterMs } : dm.again ? { error: dm.error } : "closed";
  if (!dm.fresh) return "ok";
  const ack = await botPost(call, token, dm.ch, ackText);
  if (ack.ok) { const e = rs.dms![author]; if (DISCORD_SNOWFLAKE_RE.test(ack.id)) e.after = ack.id; return "ok"; }
  // Not said, so not open: the next try opens it again and says it then.
  delete rs.dms![author];
  if (ack.retryAfterMs) return { retryAfterMs: ack.retryAfterMs };
  return ack.code === 50007 || ack.code === 50001 || ack.code === 50013 ? "closed" : { error: ack.error };
}

/** One note a person a day, in the channel, for a member who cannot be messaged. */
async function noteClosed(dest: DiscordDestination, token: string, rs: DiscordReadState, call: DiscordBotCall, author: string, today: string, text = dmClosedNote(author)): Promise<void> {
  const noted = rs.noted ?? (rs.noted = {});
  // v12.39: a note stamped on a day later than today (the clock moved back since) counts as today's (keepsDay).
  for (const [k, d] of Object.entries(noted)) { if (!keepsDay(d, today)) delete noted[k]; else noted[k] = today; }
  if (noted[author] === today) return;
  if (Object.keys(noted).length >= NOTED_MAX) return;
  const r = await botPost(call, token, dest.channel!, text, undefined, author);
  if (r.ok || !r.retryAfterMs) noted[author] = today;
}

/** Take down what was taken privately. Without Manage Messages the reason is kept, and the questions
 *  wait to be taken down once the bot may. */
async function deletePending(dest: DiscordDestination, token: string, rs: DiscordReadState, call: DiscordBotCall): Promise<void> {
  const left: string[] = [];
  let stop = false;
  for (const id of rs.to_delete ?? []) {
    if (stop) { left.push(id); continue; }
    const a = await call("DELETE", `/channels/${dest.channel}/messages/${id}`, token);
    // Gone already (the person deleted it) is as good as done.
    if (a.status === 204 || a.status === 200 || a.status === 404) { rs.delete_problem = null; continue; }
    left.push(id);
    stop = true;
    if (a.status === 429) continue;
    const code = a.body && typeof a.body === "object" ? Number((a.body as Record<string, unknown>).code) : NaN;
    rs.delete_problem = a.status === 403
      ? `the bot may not take ${dest.read?.mode === "issues" ? "tickets" : "questions"} down in this channel: give it Manage Messages there` + (Number.isFinite(code) ? ` (Discord code ${code})` : "")
      : botCallProblem(a, "post");
  }
  rs.to_delete = left.slice(-TO_DELETE_MAX);
}

/** Read what each person wrote in their private conversation, as questions. */
async function readDms(dest: DiscordDestination, token: string, rs: DiscordReadState, now: Date, dir: string, call: DiscordBotCall, written: string[]): Promise<void> {
  const read = dest.read!;
  const t = now.getTime();
  for (const [author, dm] of Object.entries(rs.dms ?? {})) {
    if (t - dm.last >= DM_QUIET_MS) { delete rs.dms![author]; continue; }
    const a = await call("GET", `/channels/${dm.ch}/messages?after=${dm.after}&limit=${DISCORD_READ_PAGE}`, token);
    if (a.status === 429) { rs.retry_at = new Date(t + (a.retryAfterMs ?? 5_000)).toISOString(); return; }
    // The conversation is gone: no longer followed. The person can ask again in the channel.
    if (a.status === 403 || a.status === 404) { delete rs.dms![author]; continue; }
    if (a.status !== 200 || !Array.isArray(a.body)) continue;
    const msgs = (a.body as unknown[])
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m))
      .map((m) => ({ m, id: String(m.id ?? "") }))
      .filter((x) => DISCORD_SNOWFLAKE_RE.test(x.id) && snowflakeAfter(x.id, dm.after))
      .sort((x, y) => (snowflakeAfter(x.id, y.id) ? 1 : -1));
    for (const { m, id } of msgs) {
      const before = dm.after;
      dm.after = id;
      const au = (m.author && typeof m.author === "object" ? m.author : {}) as Record<string, unknown>;
      // Only the person's own words: never the bot's, never anything else.
      if (au.bot === true || au.system === true || String(au.id ?? "") !== author) continue;
      const content = typeof m.content === "string" ? m.content : "";
      const attachments = (Array.isArray(m.attachments) ? m.attachments : [])
        .map((x) => cleanLine(x && typeof x === "object" ? (x as Record<string, unknown>).filename : "", 120).replace(/[\\/]/g, "_"))
        .filter(Boolean).slice(0, 10);
      if (!content.trim() && !attachments.length) { rs.empty++; continue; }
      if (rs.written >= read.daily_files) { rs.capped++; continue; }
      const times = rs.authors[author] ?? [];
      if (times.length >= read.per_author_hour) { rs.capped++; continue; }
      const file = {
        from: "discord", destination: dest.name, mode: read.mode, channel_id: dest.channel,
        message_id: id, author_id: author,
        author_name: cleanLine(au.global_name ?? au.username, 64) || "?",
        at: cleanLine(m.timestamp, 40),
        text: cleanText(content),
        ...(attachments.length ? { attachments } : {}),
        private: true, via: "dm",
        read_at: now.toISOString(),
      };
      const w = writeNew(dir, `${id}.json`, JSON.stringify(file, null, 2) + "\n");
      if (w === "written") { written.push(id); rs.written++; rs.authors[author] = [...times, t]; setAsked(rs, id, author, true, t); dm.last = t; }
      else if (w !== "exists") {
        dm.after = before;
        rs.failing = `a message could not be written: ${w.error}`;
        rs.last_error = rs.failing;
        return;
      }
    }
  }
}

/** An issue desk taking tickets in private: what each person who filed a ticket writes in their conversation, read as
 *  follow-ups under the desk's rules. Only a person with a ticket the courier still holds (within its day) is read, and only
 *  their own words. A reply to the receipt or the note of one of their tickets adds to that ticket, anything else to their
 *  latest one; a message older than that ticket, past its day, or past its follow-ups is not kept. Pictures as in the channel. */
async function readIssueDms(dest: DiscordDestination, token: string, rs: DiscordReadState, now: Date, dir: string, call: DiscordBotCall, written: string[], img: { on: boolean; fetch?: ImageFetch }): Promise<void> {
  const read = dest.read!;
  const t = now.getTime();
  const tk = rs.tickets ?? {};
  const cap = read.follow_ups ?? READ_LIMITS.follow_ups;
  const deskShots = img.on && read.screenshots === true;
  for (const [author, dm] of Object.entries(rs.dms ?? {})) {
    if (t - dm.last >= DM_QUIET_MS) { delete rs.dms![author]; continue; }
    const theirs = Object.keys(tk).filter((k) => tk[k].a === author);
    if (!theirs.length) continue;
    const a = await call("GET", `/channels/${dm.ch}/messages?after=${dm.after}&limit=${DISCORD_READ_PAGE}`, token);
    if (a.status === 429) { rs.retry_at = new Date(t + (a.retryAfterMs ?? 5_000)).toISOString(); return; }
    // The conversation is gone: no longer followed. A note to come opens it again.
    if (a.status === 403 || a.status === 404) { delete rs.dms![author]; continue; }
    if (a.status !== 200 || !Array.isArray(a.body)) continue;
    const msgs = (a.body as unknown[])
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m))
      .map((m) => ({ m, id: String(m.id ?? "") }))
      .filter((x) => DISCORD_SNOWFLAKE_RE.test(x.id) && snowflakeAfter(x.id, dm.after))
      .sort((x, y) => (snowflakeAfter(x.id, y.id) ? 1 : -1));
    for (const { m, id } of msgs) {
      const before = dm.after;
      dm.after = id;
      const au = (m.author && typeof m.author === "object" ? m.author : {}) as Record<string, unknown>;
      const type = Number(m.type);
      // Only the person's own words: never the bot's, never anything no person wrote.
      if (au.bot === true || au.system === true || String(au.id ?? "") !== author || (type !== 0 && type !== 19)) continue;
      const content = typeof m.content === "string" ? m.content : "";
      const attachments = (Array.isArray(m.attachments) ? m.attachments : [])
        .map((x) => cleanLine(x && typeof x === "object" ? (x as Record<string, unknown>).filename : "", 120).replace(/[\\/]/g, "_"))
        .filter(Boolean).slice(0, 10);
      if (!content.trim() && !attachments.length) { rs.empty++; continue; }
      const mt = snowflakeMs(id);
      const ref = type === 19 && m.message_reference && typeof m.message_reference === "object" ? String((m.message_reference as Record<string, unknown>).message_id ?? "") : "";
      const named = DISCORD_SNOWFLAKE_RE.test(ref) ? theirs.find((k) => tk[k].r === ref || tk[k].n === ref) : undefined;
      const of = named ?? theirs.filter((k) => tk[k].t <= mt).sort((x, y) => tk[y].t - tk[x].t)[0] ?? "";
      const mark = of ? tk[of] : null;
      const c = rs.issue_day ?? (rs.issue_day = { follow_ups: 0, follow_over: 0, limited: 0, too_new: 0, over_cap: 0 });
      if (!mark || !(mt >= mark.t && mt - mark.t < ISSUE_WINDOW_MS)) { rs.dropped++; continue; }
      if (mark.f >= cap) { c.follow_over++; continue; }
      const file: Record<string, unknown> = {
        from: "discord", destination: dest.name, mode: read.mode, channel_id: dest.channel,
        message_id: id, author_id: author,
        author_name: cleanLine(au.global_name ?? au.username, 64) || "?",
        at: cleanLine(m.timestamp, 40),
        text: cleanText(content),
        ...(attachments.length ? { attachments } : {}),
        follow_up_of: of,
        private: true, via: "dm",
        read_at: now.toISOString(),
      };
      let shots = 0;
      if (deskShots && attachments.length) {
        let there = false;
        try { Deno.lstatSync(`${dir}/${id}.json`); there = true; } catch { /* not written yet */ }
        if (!there) {
          const took = await takeImages(dir, id, discordCandidates(m.attachments, img.fetch, true), rs.images ?? 0, ticketShotCap(read, rs, of));
          rs.images = (rs.images ?? 0) + took.taken;
          shots = took.images.length;
          if (took.images.length) file.images = took.images;
          if (took.notes.length) file.image_notes = took.notes;
        }
      }
      const w = writeNew(dir, `${id}.json`, JSON.stringify(file, null, 2) + "\n");
      if (w === "written") { written.push(id); mark.f++; if (shots) mark.s = (mark.s ?? 0) + shots; c.follow_ups++; dm.last = t; }
      else if (w !== "exists") {
        dm.after = before;
        rs.failing = `a message could not be written: ${w.error}`;
        rs.last_error = rs.failing;
        return;
      }
    }
  }
}

/** One read channel in the report (v12.30): whether reading works and, if not, exactly why; today's
 *  counts. Never a message, a name or the token. */
/** v12.70: Discord's status lines (statusPass): only in a bot channel read for a Prop (a Prop channel or a hall), only as a
 *  reply to a message this courier kept there while progress was on, and only with the bot. An edit goes to the channel
 *  and the message the courier's own post was answered with. */
export async function deliverDiscordStatus(
  dir: string, conn: ConnectorsFile, token: string, book: StatusBook | undefined, reads: Record<string, DiscordReadState>, now: Date, call: DiscordBotCall = discordBotCall,
): Promise<StatusBook> {
  const rowOf = (to: string) => conn.discord.destinations.find((d) => d.name === to && d.kind === "bot" && !!d.channel && (d.read?.mode === "butler" || d.read?.mode === "hall"));
  const unreachable = (error: string) => /^could not reach Discord/.test(error) ? { keep: true } : {};
  return await statusPass({
    dir, via: "discord", on: conn.discord.enabled && conn.discord.progress === true, book, now, prefix: "**PROMPIT:** ",
    check: (s) => {
      const row = rowOf(s.to);
      if (!row) return `"${s.to}" is not a channel the bot reads for a Prop`;
      if (!(reads[row.channel!]?.kept ?? []).includes(s.reply_to)) return "it answers no message this courier kept in that channel";
      return botReady(token);
    },
    post: async (s, text) => {
      const channel = rowOf(s.to)!.channel!;
      const r = await botPost(call, token, channel, text, s.reply_to);
      return r.ok ? { ok: true, where: channel, id: r.id } : { ok: false, error: r.error, ...(r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {}), ...unreachable(r.error) };
    },
    edit: async (p, _s, text) => {
      const r = await botEdit(call, token, p.where, p.id, text);
      return r.ok ? { ok: true } : { ok: false, error: r.error, ...(r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {}), ...(r.gone ? { gone: true } : {}), ...unreachable(r.error) };
    },
  });
}

function readStatus(d: DiscordDestination, rs: DiscordReadState | null, day: DiscordDay, imagesNet?: boolean): Record<string, unknown> {
  const r = d.read!;
  return {
    mode: r.mode, project: r.project, per_author_hour: r.per_author_hour, daily_files: r.daily_files,
    ...(r.mode === "butler" ? { allow_from: r.allow_from.length }
      // v12.44: a hall: who may write, its Props, and PROMPIT's answers sent today without approval.
      : r.mode === "hall" ? { allow_from: r.allow_from.length, members: (r.members ?? []).map((m) => m.address), answers_auto: !!r.answers_auto, answers_today: day.hall && Object.hasOwn(day.hall, d.name) ? day.hall[d.name] : 0 }
      // An issue desk: its own limits, the receipts sent today, and today's counts (never a message, a name or an ID).
      : r.mode === "issues" ? {
        per_author_day: r.per_author_day, follow_ups: r.follow_ups, min_account_days: r.min_account_days, reply_daily_cap: r.reply_daily_cap,
        receipts_today: day.issues && Object.hasOwn(day.issues, d.name) ? day.issues[d.name] : 0,
        issues_today: { taken: rs?.written ?? 0, follow_ups: rs?.issue_day?.follow_ups ?? 0, follow_over: rs?.issue_day?.follow_over ?? 0, limited: rs?.issue_day?.limited ?? 0, too_new: rs?.issue_day?.too_new ?? 0, over_cap: rs?.issue_day?.over_cap ?? 0 },
        // Its Screenshots switch as THIS courier reads it, whether it may reach the host pictures come from yet, and today's.
        ...(r.screenshots ? { screenshots: true, screenshots_net: imagesNet !== false, shots_per_ticket: r.shots_per_ticket, images_today: rs?.images ?? 0 } : {}),
      }
      : { reply_daily_cap: r.reply_daily_cap, replies_today: day.support && Object.hasOwn(day.support, d.name) ? day.support[d.name] : 0 }),
    since: rs?.since ?? null,
    ok: !!rs && !rs.failing && !!rs.last_ok,
    // v12.31: whether a person's message with its text has been read (the intent's proof).
    text_seen: !!rs?.text_seen,
    reason: rs?.failing ? scrubAddresses(rs.failing) : null,
    last_ok: rs?.last_ok ?? null,
    retry_at: rs?.retry_at ?? null,
    today: rs ? { written: rs.written, dropped: rs.dropped, capped: rs.capped, empty: rs.empty, not_allowed: rs.not_allowed ?? 0 } : { written: 0, dropped: 0, capped: 0, empty: 0, not_allowed: 0 },
    // v12.34: a support channel answered in private: the conversations it follows, today's members who
    // could not be messaged, and why questions cannot be taken down from the channel, if they cannot.
    // An issue desk taking tickets in private reports the same.
    ...((r.mode === "support" || r.mode === "issues") && r.private ? { private: true, conversations: rs?.dms ? Object.keys(rs.dms).length : 0, closed_today: rs?.closed_today ?? 0, delete_problem: rs?.delete_problem ? scrubAddresses(rs.delete_problem) : null } : {}),
    // v12.70: why the receipt cannot be given in this channel, while it cannot.
    ...(rs?.receipt_problem ? { receipt_problem: scrubAddresses(rs.receipt_problem) } : {}),
  };
}

/** What the courier tells PROMPIT about Discord (courier.status.json): names,
 *  whether an address is pasted, counts and times, the last test. Never an address. */
export function discordStatus(
  // v12.53: `imagesNet` is false only when images are on for a channel the bot reads (or an issue desk's Screenshots switch
  // is on) and this process may not reach the host they are downloaded from (it started before the switch).
  conn: ConnectorsFile | { error: string } | null, webhooks: Record<string, string>, day: DiscordDay, permitted: { net: boolean; unreadable: string[]; imagesNet?: boolean }, test: DiscordTest | null = null,
  // v12.30: the bot token's state (never the token) and each read channel's state. v12.70: and the status lines' book.
  bot: { token: string; reads: Record<string, DiscordReadState>; status?: StatusBook; audit?: DiscordBotAudit | null } = { token: "", reads: {} },
): Record<string, unknown> {
  if (!conn) return { enabled: false, connectors: "no connectors.json yet (PROMPIT writes it when you apply the Connectors settings)" };
  if ("error" in conn) return { enabled: false, connectors: conn.error };
  const tokenState = !bot.token ? "missing" : botTokenProblem(bot.token) ? "not a bot token" : "pasted";
  const anyBot = conn.discord.destinations.some((d) => d.kind === "bot");
  return {
    enabled: conn.discord.enabled,
    // v12.28: a refused address also says why (webhookProblem: fixed words, never the address).
    destinations: conn.discord.destinations.map((d) => d.kind === "bot"
      ? {
        name: d.name, mine: d.mine, kind: "bot", channel: d.channel, token: tokenState,
        // v12.36: said only when on, so PROMPIT's window can show what THIS courier does, not what it was asked.
        ...(d.auto_send ? { auto_send: true } : {}),
        ...(d.read ? { read: readStatus(d, bot.reads[d.channel ?? ""] ?? null, day, permitted.imagesNet) } : {}),
      }
      : {
        name: d.name, mine: d.mine,
        ...(d.auto_send ? { auto_send: true } : {}),
        webhook: !webhooks[d.name] ? "missing" : DISCORD_WEBHOOK_RE.test(webhooks[d.name]) ? "pasted" : "not a Discord webhook address",
        ...(webhooks[d.name] && !DISCORD_WEBHOOK_RE.test(webhooks[d.name]) ? { why: webhookProblem(webhooks[d.name]) } : {}),
      }),
    ...(anyBot ? { bot_token: tokenState, ...(bot.token && botTokenProblem(bot.token) ? { bot_token_why: botTokenProblem(bot.token) } : {}) } : {}),
    ...(anyBot && bot.audit ? { audit: { ...(bot.audit.username ? { username: bot.audit.username } : {}), ...(bot.audit.guild_count !== undefined ? { guild_count: bot.audit.guild_count } : {}), ...(bot.audit.extra_guilds !== undefined ? { extra_guilds: bot.audit.extra_guilds } : {}) } } : {}),
    routes: conn.routes.map((r) => ({ project: r.project, allow: r.allow })),
    mine_daily_cap: conn.discord.mine_daily_cap,
    today: { day: day.day, sent: day.sent, failed: day.failed, auto: day.auto },
    last_ok: day.last_ok, last_error: day.last_error ? scrubAddresses(day.last_error) : null, retry_at: day.retry_at,
    // What this process may actually do. Permissions are fixed when it starts,
    // so a route added since needs a restart; the panel says so. Since v12.8 the
    // host is granted whenever Discord is on with a destination, so a courier
    // started before that needs a restart even with no project routed.
    permitted_net: permitted.net,
    restart_needed: (conn.discord.enabled && conn.discord.destinations.length > 0 && !permitted.net) || permitted.unreadable.length > 0 || permitted.imagesNet === false,
    // v12.53: what THIS courier does with images: on, and whether it may download them yet.
    ...(conn.discord.images ? { images: true, images_net: permitted.imagesNet !== false } : {}),
    // v12.85: what THIS courier does with videos, and how many it sent today (VIDEOS_PER_DAY at most).
    ...(conn.discord.videos ? { videos: true, videos_today: day.videos ?? 0 } : {}),
    // Files: what THIS courier does with files, and how many it sent today (FILES_PER_DAY at most).
    ...(conn.discord.files ? { files: true, files_today: day.files ?? 0 } : {}),
    // v12.70: what THIS courier does with receipts and status lines, and what became of the lines today.
    ...(conn.discord.progress ? { progress: true, status_today: { posted: bot.status?.posted ?? 0, refused: bot.status?.refused ?? 0 }, status_last_refused: bot.status?.last_refused ? scrubAddresses(bot.status.last_refused) : null, status_last_error: bot.status?.last_error ? scrubAddresses(bot.status.last_error) : null } : {}),
    unreadable: permitted.unreadable,
    test: test ? { ...test, detail: scrubAddresses(test.detail) } : null,
  };
}
