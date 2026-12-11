/* PROMPIT courier — Telegram (v12.50): the operator's private channel to their Props, through a bot of their own.
 *
 * What it does, each pass, while connectors.json has Telegram on:
 *   - asks Telegram for new messages (getUpdates; the courier asks, nothing listens on this machine and there is no
 *     webhook address), keeps only PRIVATE chats from the people on the bot's list, and writes each kept text message into
 *     its OWN telegram-in/, where PROMPIT routes it by the hall's rules (prompit_telegram.ts). Anyone else is counted and
 *     listed by ID and first name for the pairing step, never by what they wrote;
 *   - sends PROMPIT's answers from its own telegram-out/approved/, and a Prop's approved `telegram` requests from that
 *     Prop's outbox/approved/ (or, under the operator's rule, straight from its outbox/, within the daily cap and never
 *     with a link), each filed as sent or failed with a receipt that names the message, never its text.
 *
 * The bot's token is in Telegram's web address, so no error text this file makes ever holds an address: it is removed by
 * value and every address is withheld. The token lives only in courier.json (telegram_bot_token), typed in through the
 * courier's own window (setup.ts); PROMPIT never reads it. Plain text only: no formatting is asked for, no link preview is
 * built.
 */

import { NOTIFY_LINK_RE, reminderPass, receiptPath, stampClaim, scrubAddresses, keepsDay, RETRY_AFTER_MAX_MS, DISCORD_CLAIM_STALE_MS, FORMAT_CHARS_RE,
  RECEIPT_EMOJI, RECEIPT_RETRY_MS, rateLimitHolds, statusPass, newEpoch, type StatusBook } from "./discord.ts";
import { takeImages, takeFiles, fetchCapped, telegramFileRef, fileInCap, IMAGE_MAX_BYTES, telegramImageRef, approvedImage, ruledImage, namesImage, imageForm, TELEGRAM_FILE_PATH_RE, type ImageFetch, type FrozenImage,
  approvedVideo, namesVideo, ruledVideo, TELEGRAM_VIDEO_MAX_BYTES, type FrozenVideo, approvedFile, ruledFile, namesFile, FILE_CAP_BYTES, type FrozenDoc } from "./images.ts";

export const TELEGRAM_API = "https://api.telegram.org";
/** The longest text sent WITH an image (v12.53): Telegram allows a caption 1,024 characters, and the courier puts a Prop's
 *  address in front of it (at most 35). PROMPIT refuses a longer one when it is written (OUTBOX_CAPTION_MAX; pinned by a
 *  test), and the courier refuses it again here: a caption is never cut to fit. */
export const TELEGRAM_CAPTION_TEXT_MAX = 950;
/** The courier's own folders: messages in, PROMPIT's answers out (prompit_telegram.ts TELEGRAM_IN, TELEGRAM_OUT; pinned). */
export const TELEGRAM_IN_DIR = "telegram-in";
export const TELEGRAM_OUT_DIR = "telegram-out";
export const TELEGRAM_TOKEN_PLACEHOLDER = "PASTE-THE-TELEGRAM-BOT-TOKEN";
/** A bot token as BotFather gives it: the bot's number, a colon, and its secret. */
export const TELEGRAM_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,50}$/;
/** The longest message kept from a person, and the longest sent (Telegram's own limit is 4,096). */
export const TELEGRAM_TEXT_MAX = 4_000;
/** The most message references kept for replies, and the most strangers listed for pairing. */
export const TELEGRAM_REFS_MAX = 500;
export const TELEGRAM_SEEN_MAX = 10;
/** A request rate-limited this many times is filed as failed, not retried for ever. */
export const TELEGRAM_MAX_RETRIES = 5;

/** courier.json's Telegram token, or "" when it is absent or still the placeholder. */
export function telegramTokenFrom(raw: unknown): string {
  const t = String(raw ?? "").trim();
  return t && !/^PASTE-/i.test(t) ? t : "";
}

/** courier.json's Telegram token, read again from its text, or null when the file will not parse. */
export function telegramTokenFromText(text: string | null): string | null {
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    return telegramTokenFrom(raw && typeof raw === "object" ? raw.telegram_bot_token : undefined);
  } catch { return null; }
}

/** Why a pasted value is not a bot token, or null. Fixed words that quote nothing of it. */
export function telegramTokenProblem(token: string): string | null {
  if (TELEGRAM_TOKEN_RE.test(token)) return null;
  if (/[\s\p{Cf}]/u.test(token)) return "there is a space, a line break or an invisible character in it";
  if (/:\/\//.test(token)) return "it is a web address, not a bot token: BotFather gives the token in its message";
  if (!token.includes(":")) return "a bot token is the bot's number, a colon, then about 35 letters; part of it is missing";
  return "it is not in the form of a Telegram bot token";
}

/** Telegram's settings from connectors.json, written by PROMPIT (prompit_deploy.ts connectorsPlan), or null when it is off. */
export interface TelegramSettings {
  allow_ids: string[];
  members: { address: string; project: string; outbox: string }[];
  default: string;
  daily_cap: number;
  auto_send: boolean;
  /** v12.50 hardening (B4): six digits PROMPIT makes when pairing is open, or "". A person not on the list who sends
   *  exactly this while pairing is open is marked in the pairing list, so DEPLOY offers **add** beside them and not beside
   *  a stranger who only took the operator's name. It lets no one in by itself. */
  pair_code: string;
  /** When the pairing window closes (ISO timestamp), or "". Past this time pairing is closed and unlisted senders are not
   *  stored in `seen`. */
  pair_until?: string;
  /** v12.53: the operator switched images on for Telegram. Off, a photo is ignored as before, and no image is sent. */
  images: boolean;
  /** v12.70: receipts and status lines go without approval (discord.ts, "progress"). Absent = off. */
  progress?: boolean;
  /** v12.85: the operator switched videos on for Telegram: a Prop's reply may carry one, which goes the way the reply goes
   *  (images.ts, approvedVideo and ruledVideo). Absent = off. */
  videos?: boolean;
  /** Files: the operator switched Files on for Telegram: a Prop's reply may carry one file, which goes the way the reply
   *  goes (images.ts, approvedFile and ruledFile). Absent = off. */
  files?: boolean;
}

export function parseTelegramSettings(raw: unknown): TelegramSettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  if (t.enabled !== true) return null;
  const allow_ids = [...new Set((Array.isArray(t.allow_ids) ? t.allow_ids : []).map((x) => String(x ?? "").trim()).filter((x) => /^\d{1,15}$/.test(x)))].slice(0, 10);
  const members: TelegramSettings["members"] = [];
  for (const x of Array.isArray(t.members) ? t.members : []) {
    if (!x || typeof x !== "object") continue;
    const m = x as Record<string, unknown>;
    const address = String(m.address ?? "").trim().toLowerCase(), project = String(m.project ?? ""), outbox = String(m.outbox ?? "");
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(address) || !project || !outbox || members.some((y) => y.address === address)) continue;
    members.push({ address, project, outbox });
  }
  // Nobody listed yet is pairing: messages are read only to list who wrote, and nothing is sent.
  if (!members.length) return null;
  const cap = Math.floor(Number(t.daily_cap));
  const pair = typeof t.pair_code === "string" && /^\d{6}$/.test(t.pair_code) ? t.pair_code : "";
  const pairUntil = pair && typeof t.pair_until === "string" && t.pair_until.length <= 40 && Number.isFinite(Date.parse(t.pair_until)) ? t.pair_until : "";
  return { allow_ids, members, default: String(t.default ?? members[0].project), daily_cap: Number.isFinite(cap) && cap >= 1 ? Math.min(200, cap) : 20, auto_send: t.auto_send === true,
    pair_code: pair, ...(pairUntil ? { pair_until: pairUntil } : {}), images: t.images === true, progress: t.progress === true, videos: t.videos === true, files: t.files === true };
}

/** Telegram's section of connectors.json, read again every pass, so switching it off applies at once. */
export function telegramSettingsFrom(connectorsPath: string): TelegramSettings | null {
  try {
    const o = JSON.parse(Deno.readTextFileSync(connectorsPath));
    return parseTelegramSettings(o && typeof o === "object" ? (o as Record<string, unknown>).telegram : null);
  } catch { return null; }
}

/** A `telegram` request (prompit_outbox.ts TelegramItem), which only this file delivers. */
export function isTelegramKind(raw: string): boolean {
  try { const o = JSON.parse(raw); return !!o && typeof o === "object" && o.kind === "telegram"; } catch { return false; }
}

/** The text of a request or an answer: trimmed, carriage returns folded, no control character, within the limit. */
export function telegramText(v: unknown): { text: string } | { error: string } {
  const text = String(v ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return { error: "text is empty" };
  if (text.length > TELEGRAM_TEXT_MAX) return { error: `text longer than ${TELEGRAM_TEXT_MAX} characters` };
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return { error: "text holds a control character" };
  return { text };
}

export interface TelegramAnswer { status: number; body: unknown; retryAfterMs?: number; error?: string }
/** One call to Telegram's bot API. Injected in tests. v12.70: setMessageReaction is only ever the receipt, and
 *  editMessageText only ever the edit of a status line this courier sent. getMe and getWebhookInfo are read-only
 *  security self-audits (verified username, group-join flag, and confirming no webhook is set). */
export type TelegramCall = (method: "getUpdates" | "sendMessage" | "getFile" | "setMessageReaction" | "editMessageText" | "getMe" | "getWebhookInfo", token: string, body: Record<string, unknown>) => Promise<TelegramAnswer>;
/** One upload to Telegram's bot API (v12.53): a photo, or a file. Injected in tests. v12.85: or a video (sendVideo). */
export type TelegramUpload = (method: "sendPhoto" | "sendDocument" | "sendVideo", token: string, form: FormData) => Promise<TelegramAnswer>;
/** What a pass uses for images: the upload, and the download of a file Telegram named. A test hands in its own. */
export interface TelegramImageIO { upload?: TelegramUpload; fetch?: ImageFetch }

/** Every error text without the token and without any address: the token is part of the web address itself. */
export function scrubTelegram(s: string, token: string): string {
  const t = token.length >= 10 ? String(s ?? "").split(token).join("<token withheld>") : String(s ?? "");
  return scrubAddresses(t).replace(/bot\d{5,15}:\S+/g, "bot<token withheld>");
}

/** Telegram's answer to one request, read the same way for a call and for an upload. */
async function telegramAnswerOf(r: Response): Promise<TelegramAnswer> {
  const text = await r.text().catch(() => "");
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (r.status === 429) {
    const p = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).parameters : null;
    const ra = p && typeof p === "object" ? Number((p as Record<string, unknown>).retry_after) : NaN;
    const after = Number.isFinite(ra) && ra > 0 ? ra : 5;
    return { status: 429, body: parsed, retryAfterMs: Math.min(RETRY_AFTER_MAX_MS, Math.max(1_000, after * 1000)) };
  }
  return { status: r.status, body: parsed };
}

/** A request that never got an answer. Deno's own message and its cause both quote the address, which holds the token:
 *  neither leaves here unscrubbed. */
function telegramNoAnswer(e: unknown, token: string): TelegramAnswer {
  const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : "";
  const msg = e instanceof Error ? e.message : String(e);
  return { status: 0, body: null, error: scrubTelegram(cause ? `${msg}: ${cause}` : msg, token).slice(0, 300) };
}

export const telegramCall: TelegramCall = async (method, token, body) => {
  try {
    const r = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    return await telegramAnswerOf(r);
  } catch (e) { return telegramNoAnswer(e, token); }
};

/** v12.53: one image, as a form (the runtime writes the multipart body and its boundary). The same host, the same
 *  scrubbing, a longer wait: the bytes take time. */
export const telegramUpload: TelegramUpload = async (method, token, form) => {
  try {
    const r = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(60_000) });
    return await telegramAnswerOf(r);
  } catch (e) { return telegramNoAnswer(e, token); }
};

/** What a refused call means, in fixed words (never an address, never the token). */
export function telegramCallProblem(a: TelegramAnswer, token = ""): string {
  if (a.status === 0) return `could not reach Telegram: ${a.error ?? "no answer"}`;
  const d = a.body && typeof a.body === "object" ? String((a.body as Record<string, unknown>).description ?? "") : "";
  if (a.status === 401) return "Telegram refused the bot token: it was revoked or mistyped. Enter the current one (BotFather, /token)";
  if (a.status === 403) return "the person blocked the bot, or never opened it: they must open the bot and press Start";
  if (a.status === 409) return "another program is reading this bot's messages (a webhook or a second courier): only one may";
  return `Telegram answered ${a.status}${d ? `: ${scrubTelegram(d, token).slice(0, 120)}` : ""}`;
}

/** The courier's memory for Telegram, in courier.state.json. */
export interface TelegramState {
  /** The next update to ask for: every update below it has been written or set aside. */
  offset: number;
  /** A kept message's ID (its update ID) to its chat and message, for replies; the newest TELEGRAM_REFS_MAX. */
  refs: Record<string, [number, number]>;
  /** People who wrote and are not on the list: ID, first name, when. For the pairing step; never what they wrote.
   *  v12.50 hardening (B4): their @username when they have one, and `code` when a message of theirs was exactly the
   *  pairing code then current (the code, which PROMPIT made; never anything else they wrote). */
  seen: { id: string; name: string; at: string; username?: string; code?: string; guesses?: number; guess_code?: string }[];
  /** v12.69 (S19): wrong six-digit messages from people not on the list, for the pairing code then current (each
   *  person's are `guesses` beside `guess_code` in seen). Past TELEGRAM_PAIR_GUESSES nobody is marked until a new code. */
  pair_guesses?: { code: string; n: number };
  day: string; sent: number; failed: number; auto: number; ignored: number;
  /** v12.53: images taken in today (the day's limit is IMAGES_PER_DAY). */
  images: number;
  /** v12.85: videos sent today (the day's limit is VIDEOS_PER_DAY). Absent in a state from before: none. */
  videos?: number;
  /** Files: files sent today (the day's limit is FILES_PER_DAY). Absent in a state from before: none. */
  files?: number;
  /** Files in: text files taken in today, apart from images (the limit is FILES_IN_PER_DAY). Absent: none. */
  files_in?: number;
  retry_at: string | null; retries: Record<string, number>;
  last_ok: string | null; last_error: string | null;
  /** v12.70: the status lines sent in Telegram (discord.ts, statusPass); why the receipt could not be given, and when it
   *  is tried again. */
  status?: StatusBook;
  receipt_problem?: string | null;
  receipt_retry_at?: string | null;
  /** v12.75: the bot all of the above belongs to: its own ID, the digits before the colon in its token (Telegram shows it to
   *  anyone who opens the bot; never the token). Another bot's update IDs are another sequence, so an offset kept from one
   *  bot made the next one deaf. */
  bot?: string;
  /** v12.75 (review g5 K1): a random id for this run of the message numbering above, written into every message file handed to
   *  PROMPIT. New whenever the numbering starts from the beginning (a state made afresh, another bot, a reset): PROMPIT keeps
   *  where it had read to, and files a message of another epoch above that place and every name it has filed. */
  epoch?: string;
  /** Latched security alerts: paged once to Gotify until cleared. */
  alert_conflict?: boolean;
  alert_auth?: boolean;
  alert_webhook?: boolean;
  /** Unauthorized private messages received today while pairing is closed, and the day the phone was last alerted. */
  strangers_today?: number;
  stranger_alert_day?: string;
}

/** How long a bot security self-audit (getMe + getWebhookInfo) is cached in memory before re-checking. */
export const TELEGRAM_AUDIT_MS = 10 * 60_000;
/** Non-secret security metadata returned by Telegram's getMe and getWebhookInfo (never a webhook URL or token). */
export interface TelegramAudit {
  at: number;
  username?: string;
  can_join_groups?: boolean;
  supports_inline_queries?: boolean;
  webhook_set?: boolean;
}
const tgAudited = new Map<string, TelegramAudit>();
/** For the test suite: forget every cached Telegram bot self-audit. */
export function forgetTelegramAudit(): void { tgAudited.clear(); }

/** Whether the pairing window in `settings` is open at `now`. Pure. */
export function telegramPairingOpen(settings: Pick<TelegramSettings, "pair_code" | "pair_until">, now: Date): boolean {
  if (!settings.pair_code) return false;
  if (!settings.pair_until) return true;
  const until = Date.parse(settings.pair_until);
  return Number.isFinite(until) && until > now.getTime();
}

/** v12.75: a bot's own ID from its token, or null. */
export function telegramBotId(token: string): string | null {
  const m = /^(\d{1,20}):/.exec(token);
  return m ? m[1] : null;
}

/** v12.75: what is forgotten when the bot changes, or Telegram is reset from PROMPIT's DEPLOY: where it was reading, the
 *  messages it can reply to, the people who wrote to the old bot, and the waits. The day's counts stay, so neither lends a
 *  fresh daily allowance; so do the status lines' book and the pairing-guess count (kept by pairing code). */
export function forgetTelegramBot(st: TelegramState): TelegramState {
  // v12.75 (review g5 K1): and a new epoch, since the numbering starts from the beginning.
  return { ...st, offset: 0, refs: {}, seen: [], retry_at: null, retries: {}, last_ok: null, last_error: null, receipt_problem: null, receipt_retry_at: null, bot: undefined, epoch: newEpoch(), alert_conflict: false, alert_auth: false, alert_webhook: false };
}

/** v12.69 (S19): wrong codes one person may send for one pairing code, and wrong codes from everyone together, before a
 *  message that is the code no longer marks anyone. The code is six digits (a million): three tries each and thirty in all
 *  leave a stranger about one chance in thirty thousand, where before there was no limit at all. A new save in PROMPIT's
 *  DEPLOY makes a new code and opens it again. */
export const TELEGRAM_PAIR_TRIES = 3;
export const TELEGRAM_PAIR_GUESSES = 30;

export function freshTelegramState(): TelegramState {
  // v12.75 (review g5 K1): a state made afresh numbers from the beginning, in an epoch of its own. A state read from disk
  // that has none (an older courier's) keeps its numbering and takes this one: the numbers it goes on with are this epoch's.
  return { offset: 0, refs: {}, seen: [], day: "", sent: 0, failed: 0, auto: 0, ignored: 0, images: 0, retry_at: null, retries: {}, last_ok: null, last_error: null, epoch: newEpoch() };
}

/** v12.75 (review g5 C1b): how far past the highest number in use a message is numbered when its own is taken in telegram-in/ by
 *  another message. Telegram's update numbers go up by one, so the next real ones are close above the highest in use; a number
 *  this far on is not one they reach soon. */
export const TELEGRAM_RENAME_GAP = 1_000_000;

/** v12.76: whether a file in telegram-in/ is the message this update brings: the same chat and message number, the same sender
 *  and the same time Telegram gives the message. The chat and number alone repeat with another bot, which numbers a private
 *  chat's messages from the start; the same message asked for again carries the same time. PROMPIT's check of a Prop's inbox
 *  is the same rule (prompit_telegram.ts sameTelegramMessage; a test holds the two equal). */
export function sameTelegramMessage(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return ["tg_ref", "author_id", "at"].every((k) => a[k] !== undefined && a[k] === b[k]);
}

/** v12.75 (review g5 C1b): the number a message takes when `uid` is taken in `inDir` by ANOTHER message: above every number in
 *  telegram-in/ and every reference kept, by TELEGRAM_RENAME_GAP, and free. It is the file's name, its message_id and the key
 *  of the reference a reply to it is found by, all one number, as for any message. */
export function freeTelegramNumber(inDir: string, refs: Record<string, unknown>, uid: number): string {
  let top = uid;
  try {
    for (const e of Deno.readDirSync(inDir)) {
      const m = e.isFile ? /^(\d{1,15})\.json$/.exec(e.name) : null;
      if (m) top = Math.max(top, Number(m[1]));
    }
  } catch { /* not there yet */ }
  for (const k of Object.keys(refs)) if (/^\d{1,15}$/.test(k)) top = Math.max(top, Number(k));
  let n = top + TELEGRAM_RENAME_GAP;
  for (;;) {
    try { Deno.lstatSync(`${inDir}/${n}.json`); n++; } catch { return String(n); }
  }
}

function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

// deno-lint-ignore no-control-regex
// v12.69 (S17): and the format characters a reader cannot see but a model reads (bidi overrides, zero-width, tag characters),
// as Discord's, Email's and the support queue's text already lose them. The zero-width joiner stays: emoji are built with it.
const clean = (s: unknown, n: number) => String(s ?? "").replace(FORMAT_CHARS_RE, "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, n);
/** A message's text as data (v12.69, S17): line breaks kept, format and other control characters dropped. */
// deno-lint-ignore no-control-regex
export const telegramInText = (s: string) => s.replace(/\r\n?/g, "\n").replace(FORMAT_CHARS_RE, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

/** One pass (v12.50). `dir` is the courier's own folder (ending in "/"). Returns the new state, what goes to the phone,
 *  and the status for courier.status.json (names, counts and times, never a token, an address or a message's text). */
export async function telegramPass(
  dir: string, settings: TelegramSettings | null, token: string, stIn: TelegramState | undefined, now: Date,
  call: TelegramCall = telegramCall,
  permitted: (d: Deno.PermissionDescriptor) => boolean = (d) => { try { return Deno.permissions.querySync(d).state === "granted"; } catch { return false; } },
  // v12.53: what sends and fetches an image; a test hands in its own.
  io: TelegramImageIO = {},
): Promise<{ state: TelegramState; messages: { title: string; message: string; priority: number }[]; status: Record<string, unknown> }> {
  const st0 = { ...freshTelegramState(), ...(stIn ?? {}) };
  const today = localDay(now);
  // A day stamped later than today (the clock moved back since) keeps its counts, relabelled as today (keepsDay).
  const st: TelegramState = keepsDay(st0.day, today) ? { ...st0, day: today, refs: { ...st0.refs }, seen: [...st0.seen], retries: { ...st0.retries } }
    : { ...st0, day: today, sent: 0, failed: 0, auto: 0, ignored: 0, images: 0, videos: 0, files: 0, files_in: 0, strangers_today: 0, refs: { ...st0.refs }, seen: [...st0.seen], retries: {} };
  const upload = io.upload ?? telegramUpload;
  const messages: { title: string; message: string; priority: number }[] = [];
  const tokenState = !token ? "missing" : telegramTokenProblem(token) ? "not a token" : "pasted";
  const status: Record<string, unknown> = {
    enabled: !!settings, token: tokenState, ...(tokenState === "not a token" ? { token_why: telegramTokenProblem(token) } : {}),
    seen: st.seen, today: { sent: st.sent, failed: st.failed }, last_ok: st.last_ok, last_error: st.last_error,
  };
  if (!settings) return { state: st, messages, status };
  if (!permitted({ name: "net", host: "api.telegram.org:443" })) {
    status.restart_needed = true;
    return { state: st, messages, status };
  }
  // A Prop added since this courier started: its outbox is outside the permission line until a restart. Said, and left
  // alone until then; the others go on.
  const unreadable = settings.members.filter((m) => !permitted({ name: "read", path: m.outbox }) || !permitted({ name: "write", path: m.outbox })).map((m) => m.project);
  if (unreadable.length) { status.restart_needed = true; status.unreadable = unreadable; }
  if (tokenState !== "pasted") return { state: st, messages, status };
  // v12.75: a token of another bot: what was kept for the old one is forgotten before Telegram is asked anything (an offset
  // from the old bot would confirm and skip the new one's messages). A state from before v12.75 names no bot: it is taken as
  // this one's; RESET in PROMPIT's DEPLOY starts it fresh.
  const bot = telegramBotId(token);
  if (bot && st.bot && st.bot !== bot) {
    Object.assign(st, forgetTelegramBot(st));
    tgAudited.clear();
    status.bot_changed = true;
    status.seen = st.seen;
  }
  if (bot) st.bot = bot;
  if (st.retry_at && Date.parse(st.retry_at) > now.getTime() && Date.parse(st.retry_at) - now.getTime() <= RETRY_AFTER_MAX_MS) return { state: st, messages, status };
  st.retry_at = null;
  const fail = (why: string) => { st.last_error = `${now.toISOString()} ${why}`.slice(0, 300); status.last_error = st.last_error; };

  const pairOpen = telegramPairingOpen(settings, now);
  if (!pairOpen && st.seen.length) { st.seen = []; status.seen = st.seen; }
  status.pairing_open = pairOpen;
  if (pairOpen && settings.pair_until) status.pair_until = settings.pair_until;

  // ---- in: new messages ----
  const up = await call("getUpdates", token, { offset: st.offset, timeout: 0, limit: 50, allowed_updates: ["message"] });
  if (up.status === 429) { st.retry_at = new Date(now.getTime() + (up.retryAfterMs ?? 5_000)).toISOString(); return { state: st, messages, status }; }
  const result = up.status === 200 && up.body && typeof up.body === "object" && Array.isArray((up.body as Record<string, unknown>).result) ? (up.body as { result: unknown[] }).result : null;
  const freshConflict = up.status === 409 && !st.alert_conflict;
  if (!result) {
    fail(telegramCallProblem(up, token));
    status.reading = false;
    if (up.status === 409 && !st.alert_conflict) {
      st.alert_conflict = true;
      messages.push({ title: "Telegram bot conflict (409)", message: "Another program or webhook is reading your Telegram bot's messages. PROMPIT never sets a webhook. If you did not start a second courier, revoke the bot token in @BotFather (/revoke) and enter a new one.", priority: 8 });
    } else if (up.status === 401 && !st.alert_auth) {
      st.alert_auth = true;
      messages.push({ title: "Telegram refused bot token (401)", message: "Telegram rejected your bot token (revoked or mistyped). Enter the current token in PROMPIT DEPLOY or check @BotFather.", priority: 8 });
    }
  } else {
    status.reading = true;
    st.alert_conflict = false;
    st.alert_auth = false;
    const inDir = dir + TELEGRAM_IN_DIR;
    let next = st.offset;
    for (const u of result) {
      if (!u || typeof u !== "object") continue;
      const uid = Number((u as Record<string, unknown>).update_id);
      if (!Number.isSafeInteger(uid) || uid < 0) continue;
      const m = (u as Record<string, unknown>).message as Record<string, unknown> | undefined;
      const chat = m && typeof m.chat === "object" ? m.chat as Record<string, unknown> : null;
      const from = m && typeof m.from === "object" ? m.from as Record<string, unknown> : null;
      const fromId = from ? String(from.id ?? "") : "";
      if (!m || !chat || !from || chat.type !== "private" || from.is_bot === true || !/^\d{1,15}$/.test(fromId) || String(chat.id ?? "") !== fromId) { st.ignored++; next = Math.max(next, uid + 1); continue; }
      if (!settings.allow_ids.includes(fromId)) {
        if (!pairOpen) {
          // Pairing is closed: drop unlisted senders without storing their profile in seen, count them, and alert Gotify once a day.
          st.strangers_today = (st.strangers_today ?? 0) + 1;
          if (st.stranger_alert_day !== today) {
            st.stranger_alert_day = today;
            messages.push({ title: "Unknown Telegram user messaged your bot", message: "An unlisted Telegram account messaged your private bot while pairing is closed. Its message was ignored and not stored. Check that your bot username is unguessable and /setjoingroups is disabled in @BotFather.", priority: 5 });
          }
          st.ignored++;
          next = Math.max(next, uid + 1);
          continue;
        }
        // Pairing is open: list who wrote (never what). B4: a message that is exactly the current code marks them, and the
        // mark stays through their later messages while pairing stays open; a mark from an older code no longer matches.
        const prev = st.seen.find((s) => s.id === fromId);
        // v12.69 (S19): a code is taken only while this person and everyone together have guessed fewer times than the
        // limits allow; any other six digits are a guess, counted for the current code only.
        const said = typeof m.text === "string" ? m.text.trim() : "";
        const mine = prev && prev.guess_code === settings.pair_code ? prev.guesses ?? 0 : 0;
        const all = st.pair_guesses && st.pair_guesses.code === settings.pair_code ? st.pair_guesses.n : 0;
        const sentCode = !!settings.pair_code && said === settings.pair_code && mine < TELEGRAM_PAIR_TRIES && all < TELEGRAM_PAIR_GUESSES;
        const guessed = !!settings.pair_code && /^\d{6}$/.test(said) && !sentCode;
        if (guessed) st.pair_guesses = { code: settings.pair_code, n: all + 1 };
        const guesses = mine + (guessed ? 1 : 0);
        const code = sentCode ? settings.pair_code : prev?.code;
        const username = typeof from!.username === "string" && /^[A-Za-z0-9_]{5,32}$/.test(from!.username) ? from!.username : "";
        const holds = (x: { code?: string }) => !!settings.pair_code && x.code === settings.pair_code;
        const list = [{ id: fromId, name: clean(from!.first_name, 40) || "?", at: now.toISOString(), ...(username ? { username } : {}), ...(code ? { code } : {}), ...(guesses ? { guesses, guess_code: settings.pair_code } : {}) },
          ...st.seen.filter((x) => x.id !== fromId)];
        // Past the cap the oldest goes, but never one holding the current code while another does not: a crowd of
        // strangers writing to the bot cannot push the operator off the list.
        while (list.length > TELEGRAM_SEEN_MAX) {
          const k = list.findLastIndex((x) => !holds(x));
          list.splice(k < 0 ? list.length - 1 : k, 1);
        }
        st.seen = list;
        st.ignored++;
        next = Math.max(next, uid + 1);
        continue;
      }
      // v12.53: with images on, a photo (or a file sent as an image) from someone on the list is a message too, its caption
      // its text. Off, it is ignored as every message without text always was. A stranger never reaches this line.
      const pic = settings.images ? telegramImageRef(m) : null;
      // Files in: with Files on, a text document is a message too, as a photo is (one with no caption goes where a photo
      // without one goes). A document already taken as a picture is not a file as well.
      const doc = settings.files && !pic ? telegramFileRef(m) : null;
      if (typeof m.text !== "string" && !pic && !doc) { st.ignored++; next = Math.max(next, uid + 1); continue; }
      const chatId = Number(chat.id), msgId = Number(m.message_id);
      const rep = m.reply_to_message && typeof m.reply_to_message === "object" ? Number((m.reply_to_message as Record<string, unknown>).message_id) : NaN;
      const said = typeof m.text === "string" ? m.text : typeof m.caption === "string" ? m.caption : "";
      const file: Record<string, unknown> = {
        from: "telegram", message_id: String(uid), tg_ref: `${chatId}:${msgId}`, author_id: fromId,
        author_name: clean(from!.first_name, 64) || "?", at: new Date((Number(m.date) || now.getTime() / 1000) * 1000).toISOString(),
        text: telegramInText(String(said)).slice(0, TELEGRAM_TEXT_MAX), ...(Number.isSafeInteger(rep) ? { reply_to: `${chatId}:${rep}` } : {}),
        // v12.75 (review g5 K1): which run of the numbering this number belongs to (TelegramState.epoch).
        ...(st.epoch ? { epoch: st.epoch } : {}),
      };
      // v12.70: written by this pass (not found from an earlier one), so its receipt is given once.
      let fresh = false;
      // v12.75 (review g5 C1b): the number this message is filed under. It is the update's own, unless that name is taken in
      // telegram-in/ by ANOTHER message (another bot's numbering, not yet taken by PROMPIT): the file was taken for "this message
      // again" and the new one silently dropped. Then it takes a free number, which is its name, its message_id and its
      // reference key together, so PROMPIT reads it and a reply to it finds its chat.
      let id = String(uid);
      try {
        Deno.mkdirSync(inDir, { recursive: true });
        let p = `${inDir}/${id}.json`;
        // Asked again after a pass that died before saving its offset: written once.
        let have = false; try { Deno.lstatSync(p); have = true; } catch { /* new */ }
        if (have) {
          let there: Record<string, unknown> | null = null;
          try { const x = JSON.parse(Deno.readTextFileSync(p)); if (x && typeof x === "object" && !Array.isArray(x)) there = x; } catch { /* unreadable: not this message */ }
          if (!there || !sameTelegramMessage(there, file)) {
            // Not the file of this update: this message may already be there under a number of its own (a pass that died).
            let mine: string | null = null;
            for (const e of Deno.readDirSync(inDir)) {
              const m2 = e.isFile ? /^(\d{1,15})\.json$/.exec(e.name) : null;
              if (!m2) continue;
              try {
                const x = JSON.parse(Deno.readTextFileSync(`${inDir}/${e.name}`));
                if (x && typeof x === "object" && !Array.isArray(x) && sameTelegramMessage(x, file)) { mine = m2[1]; break; }
              } catch { /* not a message */ }
            }
            if (mine === null) { id = freeTelegramNumber(inDir, st.refs, uid); have = false; } else id = mine;
            file.message_id = id;
            p = `${inDir}/${id}.json`;
          }
        }
        if (!have) {
          // The image first, then the message's own file, which is what PROMPIT acts on. Telegram is asked where the file is
          // (getFile), and it is fetched from Telegram's own host: the path it answered is checked before it goes into an
          // address, which holds the bot's token and is never in a note or an error.
          const download = async (fileId: string, cap: number) => {
            const f = await call("getFile", token, { file_id: fileId });
            const res = f.status === 200 && f.body && typeof f.body === "object" ? (f.body as Record<string, unknown>).result as Record<string, unknown> | undefined : undefined;
            const path = res && typeof res.file_path === "string" ? res.file_path : "";
            if (!TELEGRAM_FILE_PATH_RE.test(path) || path.includes("..")) return { error: "Telegram did not say where it is" };
            return await fetchCapped(`${TELEGRAM_API}/file/bot${token}/${path}`, cap, io.fetch);
          };
          if (pic) {
            const took = await takeImages(inDir, id, [{
              ...(pic.declared !== undefined ? { declared: pic.declared } : {}),
              get: () => download(pic.file_id, IMAGE_MAX_BYTES),
            }], st.images);
            st.images += took.taken;
            if (took.images.length) file.images = took.images;
            if (took.notes.length) file.image_notes = took.notes;
          }
          // Files in: the document, by the same getFile, path check and host, read up to its own cap.
          if (doc) {
            const took = await takeFiles(inDir, id, [{ ext: doc.ext, ...(doc.office ? { office: doc.office } : {}), ...(doc.declared !== undefined ? { declared: doc.declared } : {}), get: () => download(doc.file_id, fileInCap(doc)) }], st.files_in ?? 0);
            st.files_in = (st.files_in ?? 0) + took.taken;
            if (took.files.length) file.files = took.files;
            if (took.notes.length) file.file_notes = took.notes;
          }
          const tmp = p + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
          Deno.writeTextFileSync(tmp, JSON.stringify(file, null, 2) + "\n");
          Deno.renameSync(tmp, p);
          fresh = true;
        }
      } catch (e) { fail(`could not write ${TELEGRAM_IN_DIR}/${id}.json (${e instanceof Error ? e.name : "error"})`); break; }
      st.refs[id] = [chatId, msgId];
      next = Math.max(next, uid + 1);
      // v12.70: with progress on, the receipt under a message from someone on the list, once its file is written. A
      // refusal (reactions off in the chat, a bad request) is said and asked again after RECEIPT_RETRY_MS; no answer only
      // skips this one. v12.75 (review g5): a rate limit waits the time Telegram names, as Discord's receipt does. It only
      // skipped this one, and the next message in the same pass asked again at once.
      if (settings.progress && fresh && Number.isSafeInteger(chatId) && Number.isSafeInteger(msgId) && !rateLimitHolds(st.receipt_retry_at, now)) {
        const r = await call("setMessageReaction", token, { chat_id: chatId, message_id: msgId, reaction: [{ type: "emoji", emoji: RECEIPT_EMOJI }] });
        if (r.status === 200) { st.receipt_problem = null; st.receipt_retry_at = null; }
        else if (r.status === 400 || r.status === 403) { st.receipt_problem = `the receipt was refused: ${telegramCallProblem(r, token)}`.slice(0, 200); st.receipt_retry_at = new Date(now.getTime() + RECEIPT_RETRY_MS).toISOString(); }
        else if (r.status === 429) st.receipt_retry_at = new Date(now.getTime() + (r.retryAfterMs ?? 5_000)).toISOString();
      }
    }
    // The offset moves only past what was written or set aside, so a message that could not be written is asked again.
    st.offset = next;
    const keys = Object.keys(st.refs).sort((a, b) => Number(a) - Number(b));
    for (const k of keys.slice(0, Math.max(0, keys.length - TELEGRAM_REFS_MAX))) delete st.refs[k];
    st.last_ok = now.toISOString();
  }

  // ---- out: PROMPIT's answers, then the Props' messages ----
  // A reply goes to the chat of the message it answers, and only while that person is still on the list; a message that
  // answers nothing goes to the first person on the list. Never a guess: an answer whose message is no longer remembered
  // is not sent to someone else instead.
  const chatFor = (replyTo: unknown): { chat: number; reply?: number } | { error: string } => {
    if (typeof replyTo === "string" && replyTo) {
      const ref = st.refs[replyTo];
      if (!ref) return { error: "the message it answers is no longer remembered (the courier keeps the newest 500), so its chat is unknown" };
      if (!settings.allow_ids.includes(String(ref[0]))) return { error: "the person it answers is no longer on the bot's list" };
      return { chat: ref[0], reply: ref[1] };
    }
    if (!settings.allow_ids.length) return { error: "nobody is on the bot's list yet" };
    return { chat: Number(settings.allow_ids[0]) };
  };
  const send = async (text: string, replyTo: unknown, img: FrozenImage | null = null, clip: FrozenVideo | null = null, doc: FrozenDoc | null = null): Promise<{ ok: true; ref: string } | { ok: false; retryAfterMs?: number; error: string }> => {
    const where = chatFor(replyTo);
    if ("error" in where) return { ok: false, error: where.error };
    const reply = where.reply ? { reply_parameters: { message_id: where.reply, allow_sending_without_reply: true } } : {};
    let a: TelegramAnswer;
    if (doc) {
      // Files: the file that goes, as the Bot API's sendDocument, its text as the caption. Nothing else is tried.
      a = await upload("sendDocument", token, imageForm({
        chat_id: String(where.chat), caption: text,
        ...(where.reply ? { reply_parameters: JSON.stringify(reply.reply_parameters) } : {}),
      }, "document", doc));
    } else if (clip) {
      // v12.85: the video the operator approved, as the Bot API's sendVideo, its text as the caption. Nothing else is tried
      // when Telegram refuses it: the refusal is the receipt's, and the phone's.
      a = await upload("sendVideo", token, imageForm({
        chat_id: String(where.chat), caption: text,
        ...(where.reply ? { reply_parameters: JSON.stringify(reply.reply_parameters) } : {}),
      }, "video", clip));
    } else if (img) {
      // v12.53: the image the operator approved, its text as the caption. A GIF goes as a file (sendPhoto takes no
      // animation); a photo Telegram will not take as one (its limits on width and height are its own) goes as a file too.
      const form = (field: "photo" | "document") => imageForm({
        chat_id: String(where.chat), caption: text,
        ...(where.reply ? { reply_parameters: JSON.stringify(reply.reply_parameters) } : {}),
      }, field, img);
      a = img.ext === "gif" ? await upload("sendDocument", token, form("document")) : await upload("sendPhoto", token, form("photo"));
      if (a.status === 400 && img.ext !== "gif") a = await upload("sendDocument", token, form("document"));
    } else {
      a = await call("sendMessage", token, { chat_id: where.chat, text, link_preview_options: { is_disabled: true }, ...reply });
    }
    if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs, error: "rate-limited by Telegram" };
    const res = a.status === 200 && a.body && typeof a.body === "object" ? (a.body as Record<string, unknown>).result as Record<string, unknown> | undefined : undefined;
    if (!res || !Number.isSafeInteger(Number(res.message_id))) return { ok: false, error: telegramCallProblem(a, token) };
    return { ok: true, ref: `${where.chat}:${Number(res.message_id)}` };
  };
  const nameOk = (n: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/.test(n);
  // A folder's work: approved requests (and, under the rule, a Prop's own straight from its outbox), each claimed, sent,
  // and filed with a receipt. `prefix` labels a Prop's post with its address, put there by the courier, never the model.
  const pass = async (base: string, kind: "reply" | "telegram", prefix: string, autoFrom: string | null, project = ""): Promise<boolean> => {
    const approved = `${base}/approved`;
    const file = (folder: "sent" | "failed", name: string, o: Record<string, unknown>, extra: Record<string, unknown>) => {
      Deno.mkdirSync(`${base}/${folder}`, { recursive: true });
      // v12.75 (review g5 K7): through a temp file and a rename, as Email's and Discord's are. PROMPIT reads these receipts and
      // deletes each, and a write straight to the name could be read half done: an unreadable receipt, deleted, recorded as
      // "unreadable" in the audit instead of what became of the answer.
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
          file("failed", name, o, { courier: { at: now.toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether it reached Telegram is UNKNOWN - look in the chat before sending it again" } });
          Deno.removeSync(src);
        } catch { /* still there next pass */ }
      }
    } catch { /* approved/ absent: normal */ }
    const work: { name: string; src: string; claimed: string; o: Record<string, unknown>; auto: boolean; ruled?: { img: FrozenImage; sha256: string }; ruledDoc?: { file: FrozenDoc; sha256: string }; ruledVid?: { video: FrozenVideo; sha256: string } }[] = [];
    try {
      for (const e of [...Deno.readDirSync(approved)].sort((x, y) => x.name < y.name ? -1 : x.name > y.name ? 1 : 0)) {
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
        for (const e of [...Deno.readDirSync(autoFrom)].sort((x, y) => x.name < y.name ? -1 : x.name > y.name ? 1 : 0)) {
          if (!e.isFile || !nameOk(e.name)) continue;
          const src = `${autoFrom}/${e.name}`;
          let o: Record<string, unknown>, bytes: Uint8Array;
          try { bytes = Deno.readFileSync(src); o = JSON.parse(new TextDecoder().decode(bytes)); } catch { continue; }
          if (!o || typeof o !== "object" || "decided" in o || o.kind !== "telegram") continue;
          const t = telegramText(o.text);
          if ("error" in t || NOTIFY_LINK_RE.test(t.text)) continue;   // for a person, in OUTBOX
          // v12.85: a video waits for a person. 8 December 2026: unless Videos is on in this courier's own copy and PROMPIT
          // left a ticket for exactly this request (images.ts, ruledVideo): then it goes with the video PROMPIT froze.
          let ruledVid: { video: FrozenVideo; sha256: string } | null = null;
          if (namesVideo(o)) {
            // Every request this pass that names one counts toward today's limit, approved ones too (they go first).
            const going = work.filter((w) => namesVideo(w.o)).length;
            ruledVid = await ruledVideo(dir, settings.videos === true, project, e.name, bytes, o, TELEGRAM_VIDEO_MAX_BYTES, "Telegram", (st.videos ?? 0) + going);
            if (!ruledVid) continue;
          }
          // v12.53: an image waits for a person, unless Telegram's images are on and PROMPIT left a ticket for exactly this
          // request (images.ts, ruledImage): then it goes with the picture PROMPIT froze.
          let ruled: { img: FrozenImage; sha256: string } | null = null;
          if (namesImage(o)) { ruled = await ruledImage(dir, settings.images, project, e.name, bytes, o); if (!ruled) continue; }
          // Files: a file waits for a person unless Files is on in this courier's own copy and PROMPIT left a ticket for
          // exactly this request (images.ts, ruledFile). Never the words alone.
          let ruledDoc: { file: FrozenDoc; sha256: string } | null = null;
          if (namesFile(o)) {
            // Every request this pass that names one counts toward today's limit, approved ones too (they go first).
            const going = work.filter((w) => namesFile(w.o)).length;
            ruledDoc = await ruledFile(dir, settings.files === true, project, e.name, bytes, o, FILE_CAP_BYTES.telegram, "Telegram", (st.files ?? 0) + going);
            if (!ruledDoc) continue;
          }
          if (st.auto + work.filter((w) => w.auto).length >= settings.daily_cap) break;
          try { Deno.mkdirSync(approved, { recursive: true }); } catch { /* exists */ }
          work.push({ name: e.name, src, claimed: `${approved}/${e.name}.sending`, o, auto: true, ...(ruled ? { ruled } : {}), ...(ruledDoc ? { ruledDoc } : {}), ...(ruledVid ? { ruledVid } : {}) });
        }
      } catch { /* absent */ }
    }
    for (const w of work) {
      try { Deno.renameSync(w.src, w.claimed); } catch { continue; }
      stampClaim(w.claimed, now);
      const ok = w.auto || (w.o.decided === "approve" && (w.o.decided_by === "operator" || (kind === "reply" && w.o.decided_by === "telegram-auto")));
      const t = telegramText(w.o.text);
      // v12.53: the image an approved request of a Prop's carries, from this courier's own folder. Never with one of
      // PROMPIT's own answers (they are fixed words). v12.54: from the auto path only the picture a ticket named when the
      // request was taken (ruled); an auto request that names an image and has none is refused here, as before.
      const pic: null | { img: FrozenImage } | { error: string } = w.auto ? (w.ruled ? { img: w.ruled.img } : namesImage(w.o) ? { error: "an image never goes without the operator's approval" } : null)
        : kind === "telegram" && ok ? await approvedImage(dir, w.o, settings.images, "Telegram") : namesImage(w.o) ? { error: "an image goes only with a Prop's message the operator approved" } : null;
      // v12.85: the video an approved request of a Prop's carries, from this courier's own folder, checked again against
      // what Telegram takes and today's count; by the auto path only the bytes a ticket named when the request was taken
      // (ruledVid). Never with one of PROMPIT's own answers.
      const clip: null | { video: FrozenVideo } | { error: string } = !namesVideo(w.o) ? null
        : w.auto ? (w.ruledVid ? { video: w.ruledVid.video } : { error: "a video goes without the operator's approval only with PROMPIT's ticket" })
        : kind === "telegram" && ok ? await approvedVideo(dir, w.o, settings.videos === true, "Telegram", TELEGRAM_VIDEO_MAX_BYTES, st.videos ?? 0)
        : { error: "a video goes only with a Prop's message the operator approved" };
      // Files: the file a Prop's request carries: by approval the bytes PROMPIT froze then, by the auto path only those a
      // ticket named when the request was taken. Never with one of PROMPIT's own answers.
      const docGot: null | { file: FrozenDoc } | { error: string } = !namesFile(w.o) ? null
        : w.auto ? (w.ruledDoc ? { file: w.ruledDoc.file } : { error: "a file goes without the operator's approval only with PROMPIT's ticket" })
        : kind === "telegram" && ok ? await approvedFile(dir, w.o, settings.files === true, "Telegram", FILE_CAP_BYTES.telegram, st.files ?? 0)
        : { error: "a file goes only with a Prop's message" };
      const why = !ok ? "not approved by the operator" : "error" in t ? t.error : (kind === "reply" && w.o.to !== "telegram") ? "not an answer in Telegram"
        : docGot && "error" in docGot ? docGot.error
        : docGot && t.text.length > TELEGRAM_CAPTION_TEXT_MAX ? `text longer than ${TELEGRAM_CAPTION_TEXT_MAX} characters, the most that goes with a file`
        : clip && "error" in clip ? clip.error
        : pic && "error" in pic ? pic.error
        : pic && t.text.length > TELEGRAM_CAPTION_TEXT_MAX ? `text longer than ${TELEGRAM_CAPTION_TEXT_MAX} characters, the most that goes with an image`
        : clip && t.text.length > TELEGRAM_CAPTION_TEXT_MAX ? `text longer than ${TELEGRAM_CAPTION_TEXT_MAX} characters, the most that goes with a video`
        : null;
      const video = clip && "video" in clip ? clip.video : null;
      const sentDoc = docGot && "file" in docGot ? docGot.file : null;
      const out = why ? { ok: false as const, error: why } : await send((prefix + (t as { text: string }).text).slice(0, TELEGRAM_TEXT_MAX), w.o.reply_to, pic && "img" in pic ? pic.img : null, video, sentDoc);
      if (!out.ok && out.retryAfterMs !== undefined) {
        // Rate-limited: put back, the pass stops, tried again after the wait (a few times, then failed).
        const n = (st.retries[w.name] ?? 0) + 1;
        st.retries[w.name] = n;
        if (n < TELEGRAM_MAX_RETRIES) {
          try { Deno.renameSync(w.claimed, w.auto ? w.src : `${approved}/${w.name}`); } catch { /* filed below next pass */ }
          st.retry_at = new Date(now.getTime() + out.retryAfterMs).toISOString();
          return false;
        }
      }
      // v12.76: which run of the numbering it went out in, so PROMPIT takes a reply to this post as one only within it.
      const stamp = { at: now.toISOString(), ...(st.epoch ? { epoch: st.epoch } : {}) };
      try {
        if (out.ok) {
          file("sent", w.name, w.o, { courier: { ...stamp, outcome: "sent", detail: `Telegram message ${out.ref}`, ...(w.auto ? { auto: true } : {}), ...(w.ruled ? { image_sha256: w.ruled.sha256, image_by: "rule" } : {}), ...(w.ruledDoc ? { file_sha256: w.ruledDoc.sha256, file_by: "rule" } : {}), ...(w.ruledVid ? { video_sha256: w.ruledVid.sha256, video_by: "rule" } : {}) } });
          st.sent++; if (w.auto) st.auto++;
          if (video) st.videos = (st.videos ?? 0) + 1;   // v12.85: today's count of videos
          if (sentDoc) st.files = (st.files ?? 0) + 1;   // Files: today's count of files
          st.last_ok = now.toISOString();
        } else {
          file("failed", w.name, w.o, { courier: { ...stamp, outcome: "failed", detail: out.error } });
          st.failed++;
          fail(out.error);
          messages.push({ title: "Telegram message NOT sent", message: `${w.name}: ${out.error}`.slice(0, 200), priority: 5 });
        }
        Deno.removeSync(w.claimed);
        delete st.retries[w.name];
      } catch (e) { fail(`could not file ${w.name} (${e instanceof Error ? e.name : "error"})`); }
    }
    return true;
  };
  if (await pass(dir + TELEGRAM_OUT_DIR, "reply", "", null)) {
    for (const m of settings.members) {
      if (unreadable.includes(m.project)) continue;
      if (!(await pass(m.outbox, "telegram", `@${m.address}: `, m.outbox, m.project))) break;
    }
  }
  // Prop: Set a reminder when asked: the reminders PROMPIT filed in telegram-out/ (discord.ts reminderPass), each to the private
  // chat of the one person it is for (a private chat's ID is that person's), only while they are on the bot's list. One let go
  // by the rule only while approval is off for Telegram, never with a link, within the daily cap.
  if (!st.retry_at) {
    const rr = await reminderPass(dir + TELEGRAM_OUT_DIR, now, async (x) => {
      if (x.to !== "telegram") return { ok: false, error: "not a reminder in Telegram" };
      if (!/^\d{1,15}$/.test(x.person) || !settings.allow_ids.includes(x.person)) return { ok: false, error: "the person is no longer on the bot's list" };
      if (x.by === "rule") {
        if (!settings.auto_send) return { ok: false, error: "approval is on for Telegram now; a reminder set by the rule waits for it" };
        if (NOTIFY_LINK_RE.test(x.text)) return { ok: false, error: "a reminder that goes without approval may not hold a link" };
        if (st.auto >= settings.daily_cap) return { ok: false, error: `over the daily cap of ${settings.daily_cap} sends without approval` };
      }
      const a = await call("sendMessage", token, { chat_id: Number(x.person), text: x.text.slice(0, TELEGRAM_TEXT_MAX), link_preview_options: { is_disabled: true } });
      if (a.status === 429) return { ok: false, retryAfterMs: a.retryAfterMs ?? 5_000, error: "rate-limited by Telegram" };
      const res = a.status === 200 && a.body && typeof a.body === "object" ? (a.body as Record<string, unknown>).result as Record<string, unknown> | undefined : undefined;
      if (!res || !Number.isSafeInteger(Number(res.message_id))) return { ok: false, error: telegramCallProblem(a) };
      st.sent++; if (x.by === "rule") st.auto++;
      st.last_ok = now.toISOString();
      return { ok: true, detail: `Telegram message ${x.person}:${Number(res.message_id)}` };
    });
    if (rr.retryAfterMs !== undefined) st.retry_at = new Date(now.getTime() + rr.retryAfterMs).toISOString();
    for (const f of rr.failed) { st.failed++; fail(f.why); messages.push({ title: "Telegram reminder NOT sent", message: `${f.name}: ${f.why}`.slice(0, 200), priority: 5 }); }
  }
  // v12.70: the status lines (discord.ts, statusPass), each a reply to a message from someone still on the list, in that
  // person's chat. An edit goes to the chat and the message Telegram answered the courier's own send with.
  const answerOf = (a: TelegramAnswer): { ok: true; id: string } | { ok: false; error: string; retryAfterMs?: number; keep?: boolean } => {
    if (a.status === 429) return { ok: false, error: "rate-limited by Telegram", retryAfterMs: a.retryAfterMs ?? 5_000 };
    if (a.status === 0) return { ok: false, error: telegramCallProblem(a, token), keep: true };
    const res = a.status === 200 && a.body && typeof a.body === "object" ? (a.body as Record<string, unknown>).result : undefined;
    const id = res && typeof res === "object" ? Number((res as Record<string, unknown>).message_id) : NaN;
    return a.status === 200 ? { ok: true, id: Number.isSafeInteger(id) ? String(id) : "" } : { ok: false, error: telegramCallProblem(a, token) };
  };
  st.status = await statusPass({
    dir, via: "telegram", on: settings.progress === true, book: st.status, now, prefix: "PROMPIT: ",
    check: (s) => {
      const ref = Object.hasOwn(st.refs, s.reply_to) ? st.refs[s.reply_to] : null;
      if (!ref) return "it answers no message this courier kept (it keeps the newest 500)";
      if (!settings.allow_ids.includes(String(ref[0]))) return "the person it answers is no longer on the bot's list";
      return null;
    },
    post: async (s, text) => {
      const ref = st.refs[s.reply_to];
      const r = answerOf(await call("sendMessage", token, { chat_id: ref[0], text, link_preview_options: { is_disabled: true }, reply_parameters: { message_id: ref[1], allow_sending_without_reply: true } }));
      return r.ok ? { ok: true, where: String(ref[0]), id: r.id } : r;
    },
    edit: async (p, _s, text) => {
      if (!/^\d{1,15}$/.test(p.where) || !/^\d{1,15}$/.test(p.id)) return { ok: false, error: "not a message this courier sent", gone: true };
      const a = await call("editMessageText", token, { chat_id: Number(p.where), message_id: Number(p.id), text, link_preview_options: { is_disabled: true } });
      const d = a.body && typeof a.body === "object" ? String((a.body as Record<string, unknown>).description ?? "") : "";
      // The same words already (a second courier pass after a lost answer) is no failure; a line deleted in the chat is not sent again.
      if (a.status === 400 && /not modified/i.test(d)) return { ok: true };
      if (a.status === 400 && /not found|can't be edited/i.test(d)) return { ok: false, error: "the status line was deleted in Telegram", gone: true };
      const r = answerOf(a);
      return r.ok ? { ok: true } : r;
    },
  });
  if (settings.progress) {
    status.progress = true;
    status.status_today = { posted: st.status.posted, refused: st.status.refused };
    status.status_last_refused = st.status.last_refused;
    status.status_last_error = st.status.last_error;
    status.receipt_problem = st.receipt_problem ?? null;
  }
  status.today = { sent: st.sent, failed: st.failed, ...(settings.images ? { images: st.images } : {}), ...(settings.videos ? { videos: st.videos ?? 0 } : {}), ...(settings.files ? { files: st.files ?? 0 } : {}) };
  // v12.53: what THIS courier does with images, so DEPLOY shows the running courier's answer and not what it was asked.
  if (settings.images) status.images = true;
  if (settings.videos) status.videos = true;   // v12.85, and its count today above
  if (settings.files) status.files = true;   // Files, and its count today above
  // Periodic bot security self-audit (getMe + getWebhookInfo, cached in memory for TELEGRAM_AUDIT_MS): runs after
  // messages and answers so it never delays delivery, and fails open on transient errors. Never records a webhook URL.
  if (result || up.status === 409) {
    let audit = tgAudited.get(token);
    if (!audit || now.getTime() - audit.at >= TELEGRAM_AUDIT_MS || now.getTime() < audit.at || freshConflict) {
      const nextAudit: TelegramAudit = { at: now.getTime() };
      const me = await call("getMe", token, {});
      const meRes = me.status === 200 && me.body && typeof me.body === "object" ? (me.body as Record<string, unknown>).result as Record<string, unknown> | undefined : undefined;
      if (meRes && typeof meRes === "object") {
        if (typeof meRes.username === "string" && /^[A-Za-z0-9_]{3,64}$/.test(meRes.username)) nextAudit.username = meRes.username;
        if (typeof meRes.can_join_groups === "boolean") nextAudit.can_join_groups = meRes.can_join_groups;
        if (typeof meRes.supports_inline_queries === "boolean") nextAudit.supports_inline_queries = meRes.supports_inline_queries;
      }
      const wh = await call("getWebhookInfo", token, {});
      const whRes = wh.status === 200 && wh.body && typeof wh.body === "object" ? (wh.body as Record<string, unknown>).result as Record<string, unknown> | undefined : undefined;
      if (whRes && typeof whRes === "object" && typeof whRes.url === "string") {
        nextAudit.webhook_set = whRes.url.trim().length > 0;
      }
      if (meRes || (whRes && typeof whRes.url === "string")) {
        audit = nextAudit;
        tgAudited.set(token, audit);
      }
    }
    if (audit) {
      if (audit.webhook_set === true && !st.alert_webhook) {
        st.alert_webhook = true;
        messages.push({ title: "Telegram bot has an active webhook", message: "Your Telegram bot has a webhook configured. PROMPIT never uses webhooks, so another program may be intercepting messages. Revoke the bot token in @BotFather (/revoke) and enter a new one.", priority: 8 });
      } else if (audit.webhook_set === false) {
        st.alert_webhook = false;
      }
      const pub: Record<string, unknown> = {};
      if (audit.username) pub.username = audit.username;
      if (audit.can_join_groups !== undefined) pub.can_join_groups = audit.can_join_groups;
      if (audit.supports_inline_queries !== undefined) pub.supports_inline_queries = audit.supports_inline_queries;
      if (audit.webhook_set !== undefined) pub.webhook_set = audit.webhook_set;
      if (Object.keys(pub).length) status.audit = pub;
    }
  }
  status.seen = st.seen;
  if (st.strangers_today) status.strangers_today = st.strangers_today;
  // v12.69 (S19): the current code was guessed at too often, so it marks nobody until the next save makes a new one.
  if (pairOpen && settings.pair_code && st.pair_guesses?.code === settings.pair_code && st.pair_guesses.n >= TELEGRAM_PAIR_GUESSES) status.pair_closed = true;
  status.last_ok = st.last_ok;
  return { state: st, messages, status };
}

/** v12.70: the longest one wait asks Telegram to hold its answer, in seconds: well inside telegramCall's 20-second limit. */
export const TELEGRAM_WAIT_MAX_S = 10;

/** v12.70: the courier's wait between passes while Telegram is on: a long poll that ends as soon as a message waits, so a
 *  message is read within a second or two instead of up to poll_seconds later (12 s on average, measured 22-23 October
 *  2026). It asks with the SAME offset the pass keeps and never moves it, so it confirms nothing: the pass that follows
 *  reads the message exactly as before, and nothing else is ever done with what this sees. `woke` is the update the last
 *  wait ended on: met again, the pass could not take it (a file it could not write), so the rest of the wait is slept
 *  instead of asking again at once. Any refusal or failure sleeps the rest too. Returns the update it ended on, or null. */
export async function telegramWait(
  token: string, offset: number, ms: number, woke: number | null, call: TelegramCall = telegramCall,
  sleep: (ms: number) => Promise<void> = (n) => new Promise((r) => setTimeout(r, n)), clock: () => number = Date.now,
): Promise<number | null> {
  const end = clock() + ms;
  const rest = async () => { const left = end - clock(); if (left > 0) await sleep(left); return null; };
  for (;;) {
    const left = end - clock();
    if (left < 1_000) return await rest();
    const t0 = clock();
    const a = await call("getUpdates", token, { offset, timeout: Math.min(TELEGRAM_WAIT_MAX_S, Math.floor(left / 1_000)), limit: 1, allowed_updates: ["message"] });
    const result = a.status === 200 && a.body && typeof a.body === "object" && Array.isArray((a.body as Record<string, unknown>).result) ? (a.body as { result: unknown[] }).result : null;
    if (!result) return await rest();
    // Nothing, answered at once instead of held: not a long poll after all, so it is not asked again in a loop.
    if (!result.length) { if (clock() - t0 < 500) return await rest(); continue; }
    const u = result[0];
    const uid = u && typeof u === "object" ? Number((u as Record<string, unknown>).update_id) : NaN;
    if (!Number.isSafeInteger(uid) || uid === woke) return await rest();
    return uid;
  }
}

/** courier.json with a telegram_bot_token placeholder line as its last setting, or null when it has the key already or the
 *  edit cannot be made safely: the courier's own kind of edit (withBotTokenPlaceholder), verified the same way. */
export function withTelegramTokenPlaceholder(text: string): string | null {
  return withTokenPlaceholder(text, "telegram_bot_token", TELEGRAM_TOKEN_PLACEHOLDER);
}

/** courier.json with a `key` placeholder line as its last setting, or null when it has the key already or the edit cannot be
 *  made safely: the edit is verified by parsing it back and comparing it with the settings plus that one key. Shared by
 *  Telegram's and Slack's token lines. */
export function withTokenPlaceholder(text: string, key: string, placeholder: string): string | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (key in obj) return null;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const end = text.lastIndexOf("}");
  if (end < 0) return null;
  let k = end - 1;
  while (k >= 0 && /\s/.test(text[k])) k--;
  if (k < 0) return null;
  const out = text.slice(0, k + 1) + (text[k] === "{" ? "" : ",") + nl + `  ${JSON.stringify(key)}: ${JSON.stringify(placeholder)}` + nl + text.slice(end);
  let back: unknown;
  try { back = JSON.parse(out); } catch { return null; }
  const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, (x as Record<string, unknown>)[key]])) : x);
  return canon(back) === canon({ ...obj, [key]: placeholder }) ? out : null;
}
