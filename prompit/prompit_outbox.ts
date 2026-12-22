// prompit_outbox.ts
// The airlock's server side: what an outbox request may contain, the pending list, and the operator's decision. The endpoints stay in the entry.
//
// Moved out of prompit_server.ts byte-for-byte (v11.57). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { safeTarget, OUTBOX_DIR, OUTBOX_DECIDED } from "./prompit_paths.ts";
import { isDir, joinPath, statSafe, isFile, exists, sha256HexSync, writeFileAtomic, parentDir } from "./prompit_core.ts";
import { CONNECTOR_NAME_RE, DISCORD_ID_RE, loopDirFor, CONNECTOR_IMAGE_MAX_BYTES, type ConnectorsState } from "./prompit_state.ts";
import { requestImagePath, requestVideoPath, requestGifPath, VIDEO_CAP_BYTES, type OutImage, type OutVideo } from "./prompit_images.ts";
import { requestFilePath, requestTsvPath, requestFolderPath, officeRef, officeOf, FILE_READ_MAX_BYTES, FOLDER_MAX_FILES, isSoundRel, isPdfRel, outSize, capped, leftOutWords, type PreparedOut, type SentExt } from "./prompit_outfiles.ts";
import { isOfficeKind, officeWord, anOfficeFile, officeSourceRe, PPTX_MAX_SLIDES, type OfficeKind } from "./prompit_office.ts";
import { PROP_GOAL_MAX } from "./prompit_propstate.ts";

export const OUTBOX_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/;

export const OUTBOX_MAX_BYTES = 120_000;

export const OUTBOX_MAX_TO = 10;

export const OUTBOX_SUBJECT_MAX = 200;

export const OUTBOX_BODY_MAX = 100_000;

export const EMAIL_RE = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;

/** A Discord message or a note to the operator (v12.6): at most this many
 *  characters (Discord's own limit is 2,000). */
export const OUTBOX_TEXT_MAX = 1_900;

/** The longest text of a Telegram or a Slack message (the operator, 8 December 2026: "Raise it to the courier's limit"). The courier
 *  takes 4,000 (courier/telegram.ts TELEGRAM_TEXT_MAX, courier/slack.ts SLACK_TEXT_MAX) and puts a Prop's address in front
 *  (at most 35 characters) before it cuts at that limit, so 100 are left for it (pinned by a test). A text that goes with an
 *  image, a video or a file keeps OUTBOX_CAPTION_MAX. */
export const OUTBOX_CHAT_TEXT_MAX = 3_900;

/** v12.50: `in_reply_to`, under the Email connector, is the ID of the operator's email it answers (its file name in
 *  inbox/email/, such as e12), so the courier sends it in that thread.
 *  v12.53: `image`, on an email, a message and a Telegram message (never a note): the path of ONE image in the project.
 *  What is approved, or frozen for the courier where the reply goes without approval, is what is sent.
 *  v12.85: `video`, on the same three kinds: the path of ONE WebM video (.webm) in the project, instead of an image, never
 *  beside one. Since 8 December 2026 it goes the way its reply goes, as an image does (videoGoesByRule).
 *  The media plan's Wave 1: or ONE MP4 video (.mp4), the same way.
 *  Next version: `gif`, on the same three kinds: the path of ONE page (.html, .htm) in the project, which PROMPIT records
 *  as a GIF when a step writes the request (prompit_gif.ts), instead of an image or a video. From then on it is a request
 *  with an image everywhere: the recording is its picture.
 *  `file` (Files): the path of ONE text file (.txt, .md, .csv, .json) or page (.html, .htm) in the project, instead of an
 *  image, a video or a GIF, never beside one (prompit_outfiles.ts). It goes the way its reply goes, under the Files switch.
 *  `folder` (Files, Part C): the path of ONE folder in the project, sent as a zip of its documents, pictures and sound,
 *  instead of any of those, under the same switch.
 *  `as` (Files): beside a `file` that ends in .md or .txt, "docx" or "pptx": what goes is the Word or PowerPoint file
 *  PROMPIT writes from that Markdown (prompit_office.ts), the same way the file would go. The media plan's Wave 3 (3A):
 *  beside a .csv or .tsv, "xlsx": the Excel file written from it (one sheet, no formulas). */
export interface EmailItem { kind: "email"; to: string[]; subject: string; body: string; reply_to?: string; in_reply_to?: string; image?: string; video?: string; gif?: string; file?: string; folder?: string; as?: OfficeKind }
/** v12.6: a Discord message to a destination NICKNAME; the webhook address is
 *  the courier's secret and never in a project. */
export interface MessageItem { kind: "message"; to: string; text: string; reply_to?: string; image?: string; video?: string; gif?: string; file?: string; folder?: string; as?: OfficeKind }
/** v12.6: a note to the operator's own Discord destination (the one marked
 *  as theirs). The courier may send it without a tap, within a daily cap. */
export interface NotifyItem { kind: "notify"; text: string }
/** v12.50: a Telegram message in the operator's private channel. No address: the courier sends it to the chat of the
 *  message it answers (`reply_to`, that message's ID as PROMPIT filed it), or to the first person on the bot's list. */
export interface TelegramItem { kind: "telegram"; text: string; reply_to?: string; image?: string; video?: string; gif?: string; file?: string; folder?: string; as?: OfficeKind }
/** A Slack message in the operator's DM with their app, as Telegram's: to the DM of the message it answers (`reply_to`), or
 *  to the first person on the list. Text only for now: the parse refuses an image or a video. */
export interface SlackItem { kind: "slack"; text: string; reply_to?: string; image?: never; video?: never; gif?: never; file?: never; folder?: never; as?: never }
/** Prop: Set a reminder when asked. The Prop names the message it was asked in (`reply_to`), the words, and exactly one time:
 *  minutes from now, a local date and time, or a local time every day. Who it goes to and where are never in it: PROMPIT takes
 *  them from its own record of that message (prompit_reminders.ts). Never an image, a video, a GIF or a file. */
export interface ReminderItem { kind: "reminder"; reply_to: string; text: string; in_minutes?: number; at?: string; daily?: string; image?: never; video?: never; gif?: never; file?: never; folder?: never; as?: never }
/** Prop: Ask for a scheduled task. The goal a task it fires is given, and exactly one time: a local time every day, every N
 *  hours, a local date and time once, or minutes from now once. From a channel task, the message it was asked in. Never a
 *  profile. Never sent and never in outbox/: kept beside PROMPIT until its task ends cleanly, then stored off until the
 *  operator approves it (prompit_reminders.ts). */
export interface ScheduleItem { kind: "schedule"; goal: string; reply_to?: string; daily?: string; every_hours?: number; at?: string; in_minutes?: number; image?: never; video?: never; gif?: never; file?: never; folder?: never; as?: never }
export type OutboxItem = EmailItem | MessageItem | NotifyItem | TelegramItem | SlackItem | ReminderItem | ScheduleItem;
/** Why a schedule request is refused where no Prop task may ask for one: the words the model and OUTBOX read. */
export const SCHEDULE_NOT_HERE = "a scheduled task is asked for only by a Prop task you typed, or started by a message from someone on that connector's May command list, while that Prop's Self-scheduling is on";

/** A reminder's `in_minutes`: a whole number from 1 to this (366 days). */
export const REMINDER_MINUTES_MAX = 527_040;
/** Why a reminder request is refused outside a Prop task that may set one: the words the model and OUTBOX read. */
export const REMINDER_NOT_HERE = "a reminder is set only by a Prop task started by a Discord, Telegram, Slack or email message, while that Prop's Self-scheduling is on";

/** v12.53: the longest text of a Telegram message that carries an image. Telegram allows a caption 1,024 characters, and
 *  the courier puts the Prop's address in front (courier/telegram.ts TELEGRAM_CAPTION_TEXT_MAX; pinned by a test). */
export const OUTBOX_CAPTION_MAX = 950;

/** The `image` of a request: the path as PROMPIT will read it, absent when it names none, or why it is not one. */
function outboxImage(v: unknown): { image?: string } | { error: string } {
  const rel = requestImagePath(v);
  if (rel === null) return { error: "image must be the path of one image file in this project, such as shots/page.png" };
  return rel ? { image: rel } : {};
}

/** v12.85: the `video` of a request, the way outboxImage reads an image's; and with the image already read, refused when
 *  both are named (one request, one file: the courier attaches one). */
function outboxVideo(v: unknown, img: { image?: string }): { video?: string } | { error: string } {
  const rel = requestVideoPath(v);
  if (rel === null) return { error: "video must be the path of one WebM (.webm) or MP4 (.mp4) video file in this project, such as clips/walk.webm" };
  if (rel && img.image) return { error: "a request carries one image or one video, never both: send the other in a request of its own" };
  return rel ? { video: rel } : {};
}

/** Next version: the `gif` of a request, the way outboxVideo reads a video's; refused beside an image or a video (one
 *  request, one file). */
function outboxGif(v: unknown, img: { image?: string }, vid: { video?: string }): { gif?: string } | { error: string } {
  const rel = requestGifPath(v);
  if (rel === null) return { error: "gif must be the path of one page (.html) in this project, such as game/index.html" };
  if (rel && (img.image || vid.video)) return { error: "a request carries one image, one video or one GIF, never two: send the other in a request of its own" };
  return rel ? { gif: rel } : {};
}

/** Next version: the picture a request carries: the image it names, or the GIF of the page it names (one or the other). */
export function hasPicture(item: OutboxItem): boolean {
  return item.kind !== "notify" && !!(item.image || item.gif);
}

/** Whether a field of the request names anything at all. */
const named = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

/** The `file` of a request, as outboxImage reads an image's: the path, absent when it names none, or why it is not one.
 *  With the image, the video and the GIF already read, refused when any is named too: one request carries ONE of them. */
function outboxFile(v: unknown, img: { image?: string }, vid: { video?: string }, gif: { gif?: string }, dir?: unknown, kind?: unknown): { file?: string; folder?: string; as?: OfficeKind } | { error: string } {
  // The media plan's Wave 3 (3A): a .tsv is a file only beside "as": "xlsx".
  const rel = requestFilePath(v) ?? (kind === "xlsx" ? requestTsvPath(v) : null);
  if (rel === null) return { error: "file must be the path of one .txt, .md, .csv, .json, .html, .htm, .wav or .pdf file in this project, such as notes/report.md" };
  if (rel && (img.image || vid.video || gif.gif)) return { error: oneOfWords };
  // Part C: a folder, read the same way, refused beside any of the others.
  const fol = requestFolderPath(dir);
  if (fol === null) return { error: 'folder must be the path of one folder in this project, such as reports (not the project itself, nor outbox, inbox, support or issues, nor a name that starts with ".")' };
  if (fol && (img.image || vid.video || gif.gif || rel)) return { error: oneOfWords };
  // A Markdown file sent as a Word or a PowerPoint file: "as" only beside a `file` that ends in .md or .txt; a table sent
  // as an Excel file (Wave 3, 3A): "xlsx" only beside a .csv or .tsv.
  if (named(kind)) {
    if (!isOfficeKind(kind)) return { error: 'as must be "docx" (a Word file), "pptx" (a PowerPoint file), "pdf" (a PDF) or "xlsx" (an Excel file)' };
    if (!rel || !officeSourceRe(kind).test(rel)) return { error: `as goes only beside a "file" that ends in ${kind === "xlsx" ? ".csv or .tsv" : ".md or .txt"}: PROMPIT writes the ${officeWord(kind)} file from it` };
    return { file: rel, as: kind };
  }
  return rel ? { file: rel } : fol ? { folder: fol } : {};
}

/** Files: what a request sends besides its text, as ONE reference: a file's path, a folder's path with "/" after it
 *  (prompit_outfiles.ts readOutFileWith reads that as the folder), or a Markdown file's path with ">docx" or ">pptx" after
 *  it (officeRef: the Word or PowerPoint file written from it). Absent when it names none. */
export function docOf(item: OutboxItem): string | undefined {
  if (item.kind === "notify" || item.kind === "slack") return undefined;
  if (item.file && item.as) return officeRef(item.file, item.as);
  return item.file ?? (item.folder ? `${item.folder}/` : undefined);
}

/** Files: how a reference from docOf is named to the Prop and in the audit. */
export const docWords = (ref: string): string => {
  const office = officeOf(ref);
  return office ? `its file ${office.rel} (as ${anOfficeFile(office.as)})` : ref.endsWith("/") ? `its folder ${ref.slice(0, -1)}` : `its file ${ref}`;
};

/** Files: what a prepared file is called to the Prop, in the audit and in an approval's refusal. */
const fileWhat = (got: PreparedOut): string =>
  got.kind === "page" ? "page" : got.kind === "folder" ? "folder" : got.kind === "sound" ? "sound file" : got.kind === "pdf" ? "PDF"
  : got.kind === "office" ? `${officeWord(got.ext as OfficeKind)} file` : "file";

/** What a request that names two attachments is told: one of them goes, never two. */
const oneOfWords = "a request carries one of image, video, GIF, file or folder, never two: send the other in a request of its own";

/** The text of a message or a note: trimmed, carriage returns folded, and
 *  refused with any other control character (a tab and a newline are text). */
function outboxText(v: unknown, max = OUTBOX_TEXT_MAX): { text: string } | { error: string } {
  const text = String(v ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return { error: "text is empty" };
  if (text.length > max) return { error: `text longer than ${max} characters` };
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return { error: "text holds a control character" };
  return { text };
}

/** The declared shape, or why the file is not one. Only what is named here
 *  is kept: anything else in the JSON is dropped, never carried. */
export function parseOutboxItem(raw: string): { item: OutboxItem } | { error: string } {
  if (raw.length > OUTBOX_MAX_BYTES) return { error: `larger than ${OUTBOX_MAX_BYTES} bytes` };
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw); } catch { return { error: "not JSON" }; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "not a JSON object" };
  if (o.kind === "message") {
    const to = String(o.to ?? "").trim().toLowerCase();
    if (!CONNECTOR_NAME_RE.test(to)) return { error: `to must be a destination's nickname (got ${JSON.stringify(o.to)})` };
    const t = outboxText(o.text);
    if ("error" in t) return t;
    const img = outboxImage(o.image);
    if ("error" in img) return img;
    const vid = outboxVideo(o.video, img);   // v12.85
    if ("error" in vid) return vid;
    const gif = outboxGif(o.gif, img, vid);
    if ("error" in gif) return gif;
    const fil = outboxFile(o.file, img, vid, gif, o.folder, o.as);
    if ("error" in fil) return fil;
    // v12.30: a message may answer one message in a bot channel (its message_id); the courier makes
    // it a Discord reply, and ignores it for a webhook, which cannot reply. The same rule as the
    // courier's parseDiscordRequest.
    if (o.reply_to === undefined || o.reply_to === null || o.reply_to === "") return { item: { kind: "message", to, text: t.text, ...img, ...vid, ...gif, ...fil } };
    const reply_to = String(o.reply_to).trim();
    if (!DISCORD_ID_RE.test(reply_to)) return { error: "reply_to is not a Discord message ID" };
    return { item: { kind: "message", to, text: t.text, reply_to, ...img, ...vid, ...gif, ...fil } };
  }
  if (o.kind === "notify") {
    const t = outboxText(o.text);
    // v12.53: said, not dropped in silence: the note would go out without the picture its writer meant to send.
    if (o.image !== undefined && o.image !== null && o.image !== "") return { error: 'a note carries no image: send it as a "message" or a "telegram" request' };
    // v12.85: likewise a video.
    if (o.video !== undefined && o.video !== null && o.video !== "") return { error: 'a note carries no video: send it as a "message" or a "telegram" request' };
    if (named(o.file)) return { error: 'a note carries no file: send it as a "message" or a "telegram" request' };
    if (named(o.folder)) return { error: 'a note carries no folder: send it as a "message" or a "telegram" request' };
    if (named(o.as)) return { error: 'a note carries no file: send it as a "message" or a "telegram" request' };
    if (o.gif !== undefined && o.gif !== null && o.gif !== "") return { error: 'a note carries no GIF: send it as a "message" or a "telegram" request' };
    return "error" in t ? t : { item: { kind: "notify", text: t.text } };
  }
  // v12.50: a Telegram message; its reply_to is the ID of the message it answers, as it is named in inbox/telegram/.
  if (o.kind === "telegram") {
    const t = outboxText(o.text, OUTBOX_CHAT_TEXT_MAX);
    if ("error" in t) return t;
    const img = outboxImage(o.image);
    if ("error" in img) return img;
    const vid = outboxVideo(o.video, img);   // v12.85
    if ("error" in vid) return vid;
    const gif = outboxGif(o.gif, img, vid);
    if ("error" in gif) return gif;
    const fil = outboxFile(o.file, img, vid, gif, o.folder, o.as);
    if ("error" in fil) return fil;
    if ((img.image || gif.gif) && t.text.length > OUTBOX_CAPTION_MAX) return { error: `text longer than ${OUTBOX_CAPTION_MAX} characters, the most that goes with an image in Telegram` };
    // v12.85: a video's text is its caption too, with the same limit.
    if (vid.video && t.text.length > OUTBOX_CAPTION_MAX) return { error: `text longer than ${OUTBOX_CAPTION_MAX} characters, the most that goes with a video in Telegram` };
    if ((fil.file || fil.folder) && t.text.length > OUTBOX_CAPTION_MAX) return { error: `text longer than ${OUTBOX_CAPTION_MAX} characters, the most that goes with a file in Telegram` };
    if (o.reply_to === undefined || o.reply_to === null || o.reply_to === "") return { item: { kind: "telegram", text: t.text, ...img, ...vid, ...gif, ...fil } };
    const reply_to = String(o.reply_to).trim();
    if (!/^\d{1,20}$/.test(reply_to)) return { error: "reply_to is not a Telegram message ID (the number in its inbox/telegram/ file name)" };
    return { item: { kind: "telegram", text: t.text, reply_to, ...img, ...vid, ...gif, ...fil } };
  }
  // A Slack message, as Telegram's; text only for now.
  if (o.kind === "slack") {
    const t = outboxText(o.text, OUTBOX_CHAT_TEXT_MAX);
    if ("error" in t) return t;
    if ((o.image !== undefined && o.image !== null && o.image !== "") || (o.video !== undefined && o.video !== null && o.video !== "")) return { error: 'Slack takes text only for now: leave "image" and "video" out' };
    if (named(o.file)) return { error: 'Slack takes text only for now: leave "file" out' };
    if (named(o.folder)) return { error: 'Slack takes text only for now: leave "folder" out' };
    if (named(o.as)) return { error: 'Slack takes text only for now: leave "as" out' };
    if (o.gif !== undefined && o.gif !== null && o.gif !== "") return { error: 'Slack takes text only for now: leave "gif" out' };
    if (o.reply_to === undefined || o.reply_to === null || o.reply_to === "") return { item: { kind: "slack", text: t.text } };
    const reply_to = String(o.reply_to).trim();
    if (!/^\d{1,20}$/.test(reply_to)) return { error: "reply_to is not a Slack message ID (the number in its inbox/slack/ file name)" };
    return { item: { kind: "slack", text: t.text, reply_to } };
  }
  if (o.kind === "reminder") return parseReminder(o);
  if (o.kind === "schedule") return parseScheduleAsk(o);
  if (o.kind !== "email") return { error: `kind must be "email", "message", "notify", "telegram", "slack", "reminder" or "schedule" (got ${JSON.stringify(o.kind)})` };
  const toRaw = Array.isArray(o.to) ? o.to : [o.to];
  const to = toRaw.map((t) => String(t ?? "").trim()).filter(Boolean);
  // v12.50: no `to` at all is the operator, under Email (judged by outboxGrantVerdict, sent by the courier's Email).
  if (to.length > OUTBOX_MAX_TO) return { error: `more than ${OUTBOX_MAX_TO} recipients` };
  for (const t of to) if (!EMAIL_RE.test(t)) return { error: `not an address: ${t.slice(0, 60)}` };
  const subject = String(o.subject ?? "").replace(/[\r\n]+/g, " ").trim();
  if (!subject) return { error: "subject is empty" };
  if (subject.length > OUTBOX_SUBJECT_MAX) return { error: `subject longer than ${OUTBOX_SUBJECT_MAX}` };
  const body = String(o.body ?? "");
  if (!body.trim()) return { error: "body is empty" };
  if (body.length > OUTBOX_BODY_MAX) return { error: `body longer than ${OUTBOX_BODY_MAX}` };
  const item: EmailItem = { kind: "email", to, subject, body };
  if (typeof o.reply_to === "string" && EMAIL_RE.test(o.reply_to.trim())) item.reply_to = o.reply_to.trim();
  if (o.in_reply_to !== undefined && o.in_reply_to !== null && o.in_reply_to !== "") {
    const irt = String(o.in_reply_to).trim();
    if (!/^e\d{1,15}$/.test(irt)) return { error: "in_reply_to is not an email's ID (the message_id in its file in inbox/email/, such as e12)" };
    item.in_reply_to = irt;
  }
  const img = outboxImage(o.image);
  if ("error" in img) return img;
  if (img.image) item.image = img.image;
  const vid = outboxVideo(o.video, img);   // v12.85
  if ("error" in vid) return vid;
  if (vid.video) item.video = vid.video;
  const gif = outboxGif(o.gif, img, vid);
  if ("error" in gif) return gif;
  if (gif.gif) item.gif = gif.gif;
  const fil = outboxFile(o.file, img, vid, gif, o.folder, o.as);
  if ("error" in fil) return fil;
  if (fil.file) item.file = fil.file;
  if (fil.folder) item.folder = fil.folder;
  if (fil.as) item.as = fil.as;
  return { item };
}

/** A reminder request's shape (Prop: Set a reminder when asked): the message it was asked in, the words as a message's are
 *  (outboxText), and exactly one time. Whether the time is in range is judged against the clock where the request is taken
 *  (prompit_reminders.ts, reminderDueAt); here only its form. */
function parseReminder(o: Record<string, unknown>): { item: ReminderItem } | { error: string } {
  const given = (v: unknown) => v !== undefined && v !== null && v !== "";
  if (given(o.image) || given(o.video) || given(o.gif) || given(o.file)) return { error: 'a reminder carries no image, GIF, video or file: leave "image", "gif", "video" and "file" out' };
  // Part C (merged with reminders): nor a folder.
  if (given(o.folder)) return { error: 'a reminder carries no folder: leave "folder" out' };
  // Word and PowerPoint (merged with reminders): nor a Word or PowerPoint file.
  if (given(o.as)) return { error: 'a reminder carries no Word or PowerPoint file: leave "as" out' };
  const reply_to = typeof o.reply_to === "string" || typeof o.reply_to === "number" ? String(o.reply_to).trim() : "";
  if (!/^(?:\d{1,20}|e\d{1,15})$/.test(reply_to)) return { error: "reply_to must be the message_id of the message that asked for the reminder" };
  const t = outboxText(o.text);
  if ("error" in t) return t;
  const forms = ["in_minutes", "at", "daily"].filter((k) => given(o[k]));
  if (forms.length !== 1) return { error: `a reminder names exactly one time: "in_minutes", "at" or "daily" (got ${forms.length ? forms.join(" and ") : "none"})` };
  if (forms[0] === "in_minutes") {
    const n = o.in_minutes;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > REMINDER_MINUTES_MAX) return { error: `in_minutes must be a whole number from 1 to ${REMINDER_MINUTES_MAX}` };
    return { item: { kind: "reminder", reply_to, text: t.text, in_minutes: n } };
  }
  if (forms[0] === "at") {
    const at = typeof o.at === "string" ? o.at.trim() : "";
    if (!reminderDateOf(at)) return { error: 'at must be a real local date and time, written "YYYY-MM-DD HH:MM"' };
    return { item: { kind: "reminder", reply_to, text: t.text, at } };
  }
  const daily = typeof o.daily === "string" ? /^([0-9]{1,2}):([0-9]{2})$/.exec(o.daily.trim()) : null;
  if (!daily || Number(daily[1]) > 23 || Number(daily[2]) > 59) return { error: 'daily must be a local time, written "HH:MM" (00:00 to 23:59)' };
  return { item: { kind: "reminder", reply_to, text: t.text, daily: daily[1].padStart(2, "0") + ":" + daily[2] } };
}

/** A schedule request's shape (Prop: Ask for a scheduled task): the goal whole (never cut: over PROP_GOAL_MAX it is refused),
 *  exactly one time, and from a channel task the message it was asked in. A profile is refused, never kept. When its time
 *  falls is worked out at the step (prompit_reminders.ts); here only its form. */
function parseScheduleAsk(o: Record<string, unknown>): { item: ScheduleItem } | { error: string } {
  const given = (v: unknown) => v !== undefined && v !== null && v !== "";
  if (given(o.image) || given(o.video) || given(o.gif) || given(o.file)) return { error: 'a schedule carries no image, GIF, video or file: leave "image", "gif", "video" and "file" out' };
  if (given(o.folder)) return { error: 'a schedule carries no folder: leave "folder" out' };
  if (given(o.as)) return { error: 'a schedule carries no Word or PowerPoint file: leave "as" out' };
  if (given(o.profile)) return { error: 'a schedule a Prop asks for names no engine profile: leave "profile" out (the operator picks one)' };
  const goal = typeof o.goal === "string" ? o.goal.replace(/\r\n?/g, "\n").trim() : "";
  if (!goal) return { error: "goal is empty: write what the task it fires should do" };
  if (goal.length > PROP_GOAL_MAX) return { error: `goal is longer than ${PROP_GOAL_MAX} characters (${goal.length}); it is never cut, so write it shorter` };
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(goal)) return { error: "goal holds a control character" };
  let reply_to: string | undefined;
  if (given(o.reply_to)) {
    reply_to = typeof o.reply_to === "string" || typeof o.reply_to === "number" ? String(o.reply_to).trim() : "";
    if (!/^(?:\d{1,20}|e\d{1,15})$/.test(reply_to)) return { error: "reply_to must be the message_id of the message that asked for it" };
  }
  const base = { kind: "schedule" as const, goal, ...(reply_to ? { reply_to } : {}) };
  const forms = ["daily", "every_hours", "at", "in_minutes"].filter((k) => given(o[k]));
  if (forms.length !== 1) return { error: `a schedule names exactly one time: "daily", "every_hours", "at" or "in_minutes" (got ${forms.length ? forms.join(" and ") : "none"})` };
  if (forms[0] === "every_hours") {
    const n = o.every_hours;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 168) return { error: "every_hours must be a whole number from 1 to 168" };
    return { item: { ...base, every_hours: n } };
  }
  if (forms[0] === "in_minutes") {
    const n = o.in_minutes;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > REMINDER_MINUTES_MAX) return { error: `in_minutes must be a whole number from 1 to ${REMINDER_MINUTES_MAX}` };
    return { item: { ...base, in_minutes: n } };
  }
  if (forms[0] === "at") {
    const at = typeof o.at === "string" ? o.at.trim() : "";
    if (!reminderDateOf(at)) return { error: 'at must be a real local date and time, written "YYYY-MM-DD HH:MM"' };
    return { item: { ...base, at } };
  }
  const daily = typeof o.daily === "string" ? /^([0-9]{1,2}):([0-9]{2})$/.exec(o.daily.trim()) : null;
  if (!daily || Number(daily[1]) > 23 || Number(daily[2]) > 59) return { error: 'daily must be a local time, written "HH:MM" (00:00 to 23:59)' };
  return { item: { ...base, daily: daily[1].padStart(2, "0") + ":" + daily[2] } };
}

/** A reminder's "YYYY-MM-DD HH:MM" as the machine's local time, epoch ms, or null when it is not a real date and time
 *  (2026-02-30, 25:00). PURE but for the machine's time zone. */
export function reminderDateOf(at: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(at);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const t = new Date(y, mo - 1, d, h, mi, 0, 0);
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d) return null;
  return t.getTime();
}

/** What one project may use of the connectors (v12.6): Discord on or off, its
 *  destinations, and the names granted to this project. From the state, by
 *  the project's chatKey, through connectorGrantsFor, the one owner. */
export interface ConnectorGrants {
  enabled: boolean; destinations: { name: string; mine: boolean; auto_send?: boolean }[]; allowed: string[];
  /** v12.50: Telegram, when it is on and this project is one of its Props: whether replies go without approval, and the cap. */
  telegram?: { auto: boolean; cap: number };
  /** Slack, likewise: on, someone listed, and this project one of its Props. */
  slack?: { auto: boolean; cap: number };
  /** v12.50: Email, when it is on and this project is one of its Props: the operator's own addresses (the only ones the
   *  connector sends to), whether email to them goes without approval, and the cap. */
  email?: { auto: boolean; cap: number; mine: string[] };
  /** v12.53: the connectors the operator switched images on for. Absent = none: a request that names an image is refused. */
  images?: { discord?: true; telegram?: true; email?: true };
  /** v12.85: the connectors the operator switched videos on for. Absent = none: a request that names a video is refused.
   *  On, a video goes the way its reply goes (videoGoesByRule), as an image and a file do: there is no second switch. */
  videos?: { discord?: true; telegram?: true; email?: true };
  /** Files: the connectors the operator switched Files on for. Absent = none: a request that names a file is refused. On,
   *  a file goes the way its reply goes (fileGoesByRule): there is no second switch. */
  files?: { discord?: true; telegram?: true; email?: true };
  /** Prop: Set a reminder when asked. Only in a Prop task's own run, from a task its source lets set one, with the Prop's
   *  Self-scheduling on (prompit_reminders.ts, reminderGrants): whether the reply rule of the connector it was asked in lets
   *  a reply go without approval now, and the check of who, where, how many and when. Absent everywhere else: a reminder
   *  is then refused (REMINDER_NOT_HERE), and OUTBOX judges one by PROMPIT's own record of it. */
  reminder?: { auto: (item: ReminderItem) => boolean; check: (item: ReminderItem) => string | null };
  /** Prop: Ask for a scheduled task. Likewise only in a Prop task's own run that may ask (prompit_reminders.ts, reminderGrants):
   *  the check of who, how many and when. Absent everywhere else: a schedule request is refused. Where present, a valid one is
   *  always held (never written into outbox/) and kept only when the task ends cleanly. */
  schedule?: { check: (item: ScheduleItem) => string | null };
}

export function connectorGrantsFor(conn: ConnectorsState | null | undefined, projectKey: string | null): ConnectorGrants {
  if (!conn || !projectKey) return { enabled: false, destinations: [], allowed: [] };
  const images = {
    ...(conn.discord.enabled && conn.discord.images ? { discord: true as const } : {}),
    ...(conn.telegram?.enabled && conn.telegram.images ? { telegram: true as const } : {}),
    ...(conn.email?.enabled && conn.email.images ? { email: true as const } : {}),
  };
  // v12.85: built as `images` is: a connector that is off grants no video, whatever its switch still says.
  const videos = {
    ...(conn.discord.enabled && conn.discord.videos ? { discord: true as const } : {}),
    ...(conn.telegram?.enabled && conn.telegram.videos ? { telegram: true as const } : {}),
    ...(conn.email?.enabled && conn.email.videos ? { email: true as const } : {}),
  };
  // Files: built as `videos` is: a connector that is off grants no file, whatever its switch still says.
  const files = {
    ...(conn.discord.enabled && conn.discord.files ? { discord: true as const } : {}),
    ...(conn.telegram?.enabled && conn.telegram.files ? { telegram: true as const } : {}),
    ...(conn.email?.enabled && conn.email.files ? { email: true as const } : {}),
  };
  const tg = conn.telegram;
  // v12.50: not while nobody is listed (pairing): there is no one a message could go to.
  const telegram = tg && tg.enabled && tg.allow_ids.length && tg.members.some((m) => m.project === projectKey) ? { telegram: { auto: tg.auto_send === true, cap: tg.daily_cap } } : {};
  const sl = conn.slack;
  const slack = sl && sl.enabled && sl.allow_ids.length && sl.members.some((m) => m.project === projectKey) ? { slack: { auto: sl.auto_send === true, cap: sl.daily_cap } } : {};
  const em = conn.email;
  const email = em && em.enabled && em.mine.length && em.members.some((m) => m.project === projectKey) ? { email: { auto: em.auto_send === true, cap: em.daily_cap, mine: em.mine } } : {};
  return { enabled: conn.discord.enabled, destinations: conn.discord.destinations, allowed: conn.grants[projectKey] ?? [], ...telegram, ...slack, ...email, ...(Object.keys(images).length ? { images } : {}), ...(Object.keys(videos).length ? { videos } : {}), ...(Object.keys(files).length ? { files } : {}) };
}

/** Why a well-formed request may not be sent from this project, or null
 *  (v12.6). Email is not a connector and is not judged here: the courier's
 *  own allowlist decides it, as before. */
export function outboxGrantVerdict(item: OutboxItem, g: ConnectorGrants): string | null {
  if (item.kind === "reminder") return g.reminder ? g.reminder.check(item) : REMINDER_NOT_HERE;
  if (item.kind === "schedule") return g.schedule ? g.schedule.check(item) : SCHEDULE_NOT_HERE;
  // v12.85: the parse refuses both at once; an item made anywhere else is refused here all the same.
  if (item.kind !== "notify" && item.image && item.video) return "a request carries one image or one video, never both";
  // Next version: nor a GIF beside either. A GIF is a picture from here on: the image's switch and words judge it.
  if (item.kind !== "notify" && item.gif && (item.image || item.video)) return "a request carries one image, one video or one GIF, never two";
  if (item.kind !== "notify" && (item.file || item.folder) && (item.image || item.video || item.gif || (item.file && item.folder))) return "a request carries one of image, video, GIF, file or folder, never two";
  // v12.50: an email in a thread of the operator's is the Email connector's, so it needs Email on for this project.
  // v12.50: and one with no `to`, which only Email sends (to the operator).
  if (item.kind === "email") {
    if (!item.to.length && !g.email) return "to is empty: name the recipients, or switch Email on for this project (DEPLOY, Email) to write to the operator";
    if (item.in_reply_to && !g.email) return "Email is not on for this project (DEPLOY, Email)";
    // v12.53: an image goes by email only through the Email connector, and so only to the operator's own addresses.
    if (item.image || item.gif) {
      if (!g.email) return "an image goes by email only through the Email connector, which is not on for this project (DEPLOY, Email)";
      if (!g.images?.email) return "images are switched off for Email (DEPLOY, Email)";
      if (!item.to.every((t) => g.email!.mine.includes(t.toLowerCase()))) return "an email with an image goes only to the operator's own addresses";
    }
    // v12.85: a video exactly so.
    if (item.video) {
      if (!g.email) return "a video goes by email only through the Email connector, which is not on for this project (DEPLOY, Email)";
      if (!g.videos?.email) return "videos are switched off for Email (DEPLOY, Email)";
      if (!item.to.every((t) => g.email!.mine.includes(t.toLowerCase()))) return "an email with a video goes only to the operator's own addresses";
    }
    // Files: a file exactly so.
    if (docOf(item)) {
      if (!g.email) return "a file goes by email only through the Email connector, which is not on for this project (DEPLOY, Email)";
      if (!g.files?.email) return "files are switched off for Email (DEPLOY, Email)";
      if (!item.to.every((t) => g.email!.mine.includes(t.toLowerCase()))) return "an email with a file goes only to the operator's own addresses";
    }
    return null;
  }
  // v12.50: Telegram is its own switch, not Discord's.
  if (item.kind === "telegram") {
    if (!g.telegram) return "Telegram is not on for this project (DEPLOY, Telegram)";
    if (item.video && !g.videos?.telegram) return "videos are switched off for Telegram (DEPLOY, Telegram)";   // v12.85
    if (docOf(item) && !g.files?.telegram) return "files are switched off for Telegram (DEPLOY, Telegram)";
    return (item.image || item.gif) && !g.images?.telegram ? "images are switched off for Telegram (DEPLOY, Telegram)" : null;
  }
  // Slack likewise, its own switch; text only (an item made anywhere but the parse is refused here all the same).
  if (item.kind === "slack") {
    if (!g.slack) return "Slack is not on for this project (DEPLOY, Slack)";
    return item.image || item.video || item.gif || item.file || item.folder ? "Slack takes text only for now" : null;
  }
  if (!g.enabled) return "Discord is switched off (DEPLOY, Connectors)";
  const mine = g.destinations.find((d) => d.mine);
  const may = g.allowed.length ? `this project may use: ${g.allowed.join(", ")}` : "this project has no destination granted";
  if (item.kind === "notify") {
    if (!mine) return "no destination is marked as the operator's own (DEPLOY, Connectors)";
    if (!g.allowed.includes(mine.name)) return `this project may not notify the operator; ${may}`;
    return null;
  }
  if (!g.destinations.some((d) => d.name === item.to)) return `"${item.to}" is not a Discord destination; ${may}`;
  if (!g.allowed.includes(item.to)) return `this project may not send to "${item.to}"; ${may}`;
  if ((item.image || item.gif) && !g.images?.discord) return "images are switched off for Discord (DEPLOY, Discord)";
  if (item.video && !g.videos?.discord) return "videos are switched off for Discord (DEPLOY, Discord)";   // v12.85
  if (docOf(item) && !g.files?.discord) return "files are switched off for Discord (DEPLOY, Discord)";
  return null;
}

/** A note that holds a link waits for the operator even under the auto-send
 *  rule (v12.6): a URL in an auto-sent note is a way for text to reach a third
 *  party (a link preview fetches it), and the operator never saw it. The
 *  courier applies the SAME test (courier/discord.ts, pinned by a test). */
export const NOTIFY_LINK_RE = /https?:\/\/|www\./i;

/** The destination whose MESSAGES go out without approval for this project (v12.36), or null: the
 *  one the operator marked as theirs, with approval switched off for it, granted to the project.
 *  Judged from the same grants the OUTBOX and the model's instructions use; the courier applies the
 *  same rule from its own copy of the settings. */
export function autoSendDest(g: ConnectorGrants): string | null {
  if (!g.enabled) return null;
  const mine = g.destinations.find((d) => d.mine && d.auto_send === true);
  return mine && g.allowed.includes(mine.name) ? mine.name : null;
}

/** v12.54: whether the image this request names may go the way its reply goes: whenever the operator switched Images on for
 *  the request's own connector (the operator, 8 December 2026: "Make all outbound files be sent out without approval once wait for
 *  approval is unticked"; until then a second switch, `images_auto`, was needed). Whether the REQUEST then goes by itself
 *  is outboxAutoSends, which asks here first and judges the text exactly as it judges a request with no image. */
export function imageGoesByRule(item: OutboxItem, g: ConnectorGrants): boolean {
  // v12.85: nor beside a video (which the parse refuses anyway).
  // Next version: a GIF of a page is a picture, judged by the same rule.
  if (item.kind === "notify" || !hasPicture(item) || item.video || docOf(item)) return false;
  return item.kind === "telegram" ? !!g.images?.telegram : item.kind === "email" ? !!g.images?.email : !!g.images?.discord;
}

/** v12.85: whether the video a request names may go the way its reply goes: whenever the operator switched Videos on for
 *  the request's own connector (the operator, 8 December 2026, as for images and files; until then a video always waited).
 *  An .mp4 the same way (the media plan's Wave 1; the operator, 11 December 2026: "Same as .webm"). */
export function videoGoesByRule(item: OutboxItem, g: ConnectorGrants): boolean {
  if (item.kind === "notify" || !item.video || hasPicture(item) || docOf(item)) return false;
  return item.kind === "telegram" ? !!g.videos?.telegram : item.kind === "email" ? !!g.videos?.email : !!g.videos?.discord;
}

/** Files: whether the file a request names may go the way its reply goes: whenever the operator switched Files on for the
 *  request's own connector (there is no second switch; the operator, 7 December 2026: "They can go out the same way as other
 *  messages once the wait for my approval is ticked off"). Whether the REQUEST then goes by itself is outboxAutoSends,
 *  which judges the text exactly as for a request with no file; whether its FILE holds an outside address is judged where
 *  the file is read (outboxRequestCheck, and the release at a task's end). A PAGE goes the same way (the operator, 8 December
 *  2026, "I said all files", replacing ruling R2 of 7 December): its lock still holds, but Chrome and Edge ignore its
 *  `webrtc 'block'`, so a script in a page that went unseen can reach a server once someone opens it. */
export function fileGoesByRule(item: OutboxItem, g: ConnectorGrants): boolean {
  if (!docOf(item) || item.kind === "notify" || item.kind === "slack" || hasPicture(item) || item.video) return false;
  return item.kind === "telegram" ? !!g.files?.telegram : item.kind === "email" ? !!g.files?.email : !!g.files?.discord;
}

/** Whether this request goes out by itself (v12.36): a message to the auto-send destination, with no
 *  link in it. A note is not judged here: it has gone out without a tap since v12.6. */
export function outboxAutoSends(item: OutboxItem, g: ConnectorGrants): boolean {
  // v12.85: a request that names a video goes by itself only where Videos is on for its connector (8 December 2026; until
  // then never); then the text decides, as below. goesOutByItself, isHoldable and the OUTBOX row all ask here.
  if (item.kind !== "notify" && item.video && !videoGoesByRule(item, g)) return false;
  // v12.53: a request that names an image goes by itself only where Images is on for its connector; then the text decides.
  // (goesOutByItself, isHoldable and the OUTBOX row all ask here; the courier asks for PROMPIT's ticket on its own too.)
  if (hasPicture(item) && !imageGoesByRule(item, g)) return false;
  // Files: a request that names a file goes by itself only where Files is on for its connector; then the text decides.
  if (docOf(item) && !fileGoesByRule(item, g)) return false;
  // A reminder is set without the operator under the rule a reply in its connector goes by, never with a link.
  if (item.kind === "reminder") return !!g.reminder?.auto(item) && !NOTIFY_LINK_RE.test(item.text);
  // A schedule request is never sent by anyone, with or without approval.
  if (item.kind === "schedule") return false;
  // v12.50: a Telegram message goes by itself under the operator's rule for Telegram, never with a link.
  if (item.kind === "telegram") return !!g.telegram?.auto && !NOTIFY_LINK_RE.test(item.text);
  // A Slack message, likewise under the operator's rule for Slack.
  if (item.kind === "slack") return !!g.slack?.auto && !NOTIFY_LINK_RE.test(item.text);
  // v12.50: an email goes by itself under the operator's rule for Email, only to their own addresses, never with a link.
  if (item.kind === "email") return !!g.email?.auto && item.to.every((t) => g.email!.mine.includes(t.toLowerCase())) && !NOTIFY_LINK_RE.test(item.subject + " " + item.body);
  return item.kind === "message" && autoSendDest(g) === item.to && !NOTIFY_LINK_RE.test(item.text);
}

/** The kinds of request this project may write, as the model is told them when one is malformed (outboxRequestCheck) or
 *  refused (requestWriteRefusal): one list, from the grants the OUTBOX judges by. */
export function requestKinds(g: ConnectorGrants): string {
  // v12.85: and `video` where that connector's videos are on.
  // Files: and `file` where that connector's files are on.
  const kinds = [g.email ? `"email" (to: ${g.email.mine.join(" or ")}, subject, body, in_reply_to${g.images?.email ? ", image" : ""}${g.videos?.email ? ", video" : ""}${g.files?.email ? ", file, folder" : ""})` : '"email" (to, subject, body)'];
  if (g.enabled && g.allowed.length) kinds.push(`"message" (to: ${g.allowed.join(" or ")}, text${g.images?.discord ? ", image" : ""}${g.videos?.discord ? ", video" : ""}${g.files?.discord ? ", file, folder" : ""})`);
  const mine = g.destinations.find((d) => d.mine);
  if (g.enabled && mine && g.allowed.includes(mine.name)) kinds.push('"notify" (text)');
  if (g.telegram) kinds.push(`"telegram" (text, reply_to${g.images?.telegram ? ", image" : ""}${g.videos?.telegram ? ", video" : ""}${g.files?.telegram ? ", file, folder" : ""})`);
  if (g.slack) kinds.push('"slack" (text, reply_to)');
  if (g.reminder) kinds.push('"reminder" (reply_to, text, and one of in_minutes, at or daily)');
  if (g.schedule) kinds.push('"schedule" (goal, and one of daily, every_hours, at or in_minutes; reply_to from a chat)');
  return kinds.join("; ");
}

/** What a refused write adds when this task already holds a request under the same name: that one still goes. */
export const HELD_STAYS = "The reply you wrote before under this name is still held and goes out when the task ends: write it again within the limits to replace it.";

/** Why a model's text may not be put at an outbox request's path, or null: PROMPIT's own parse refuses it, and a courier is
 *  installed in `courierDir`, which judges a file by its own code and could send what PROMPIT says will not be sent (a
 *  Telegram reply over PROMPIT's limit, 8 December 2026). So the file is never written; a request this task holds under that
 *  name stays held (`held`, said in HELD_STAYS). With no courier installed nothing can send it, and the write goes on as it
 *  did, with outboxRequestCheck's note. Not a reach: a wrong shape is a mistake, and no strike is charged for it. As
 *  prompit_gif.ts gifWriteRefusal and prompit_outfiles.ts fileWriteRefusal are asked, in every path that puts a model's text
 *  at such a path. */
export function requestWriteRefusal(content: string | undefined, g: ConnectorGrants, courierDir: string, held = false): string | null {
  if (!courierDir || !isDir(courierDir)) return null;
  const parsed = parseOutboxItem(content ?? "");
  if (!("error" in parsed)) return null;
  return `not written, because it would not be sent: ${parsed.error}. A request here is one of: ${requestKinds(g)}.${held ? ` ${HELD_STAYS}` : ""}`;
}

/** What the model is told, and the audit line, when a step writes an outbox
 *  request (v12.6). The same judgement the OUTBOX makes: shape, then grant. */
export function outboxRequestCheck(
  rel: string, raw: string, g: ConnectorGrants, mineDailyCap: number, held = false,
  // v12.53: what reads the image a request names, under the run's own read rules (prompit_run.ts hands it in, and counts
  // a fenced file as the boundary reach it is). Absent, a request that names an image is refused.
  image?: (rel: string) => OutImage | { error: string },
  // v12.54: what lets an image go by the operator's rule for a request already in outbox/ (not a held one: that is done
  // when the task ends): it freezes the bytes just read and writes the courier's ticket, and answers why it could not,
  // or null. Absent, or refused, the request waits for a person, and the model is told that.
  byRule?: (img: OutImage, name: string, raw: string) => string | null,
  // v12.85: what reads the video a request names, under the run's own read rules, as `image` reads a picture. Absent, the
  // video is not checked here: the request waits in OUTBOX all the same (a video always does), where the operator sees
  // whether it can go, and the model is told exactly that. Nothing about a video is ever waved through.
  // v12.85 (review): or as OUTBOX's list reads it (its size and hash, kept while the file is unchanged), so a run does not
  // read and hash the same video again on every write of a request.
  video?: (rel: string) => OutVideo | ListedVideo | { error: string },
  // Next version: what records the page a request names as a GIF (prompit_run.ts hands it in: the render, the writer,
  // the limits). Absent, a request that names a GIF is refused. What it answers is the request's picture from then on.
  gif?: (page: string) => (OutImage & { frames?: number; moved?: boolean }) | { error: string },
  // Files: what reads and prepares the file a request names (the reader's bytes, prompit_outfiles.ts), and what lets it go
  // by the operator's rule for a request already in outbox/ (freezes those bytes and writes the courier's ticket; answers
  // why it could not, or null). Absent `read`, a request that names a file is refused, never waved through.
  files?: { read?: (rel: string) => PreparedOut | { error: string }; byRule?: (f: PreparedOut, name: string, raw: string) => string | null },
  // Prop: Set a reminder when asked: what takes a reminder this check passed (prompit_reminders.ts, takeReminderAsk): keeps
  // PROMPIT's own record of it beside PROMPIT and answers the note, with its exact due time. Absent, none is taken.
  reminder?: (item: ReminderItem, raw: string, held: boolean) => { note: string; audit: string },
  // Prop: Ask for a scheduled task: what takes a schedule request this check passed (prompit_reminders.ts, takeScheduleAsk),
  // as `reminder` takes a reminder. Absent, none is taken.
  schedule?: (item: ScheduleItem, raw: string, held: boolean) => { note: string; audit: string },
  // 8 December 2026: what lets a video go by the operator's rule for a request already in outbox/ (not a held one: that is
  // done when the task ends), as `byRule` does for an image: it freezes the bytes just read in full and writes the
  // courier's ticket, and answers why it could not, or null. Absent, or refused, the request waits for a person.
  videoByRule?: (v: OutVideo | ListedVideo, name: string, raw: string) => string | null,
): { note: string; audit: string } {
  const name = rel.split("/").pop() ?? rel;
  const parsed = parseOutboxItem(raw);
  if ("error" in parsed) return { note: `[OUTBOX ${rel} will NOT be sent: ${parsed.error}. A request here is one of: ${requestKinds(g)}.]`, audit: `${name}: malformed: ${parsed.error}` };
  const why = outboxGrantVerdict(parsed.item, g);
  if (why) return { note: `[OUTBOX ${rel} will NOT be ${parsed.item.kind === "reminder" || parsed.item.kind === "schedule" ? "set" : "sent"}: ${why}.]`, audit: `${name}: not granted: ${why}` };
  if (parsed.item.kind === "reminder") {
    return reminder ? reminder(parsed.item, raw, held) : { note: `[OUTBOX ${rel} will NOT be set: ${REMINDER_NOT_HERE}.]`, audit: `${name}: not granted: ${REMINDER_NOT_HERE}` };
  }
  if (parsed.item.kind === "schedule") {
    return schedule ? schedule(parsed.item, raw, held) : { note: `[OUTBOX ${rel} will NOT be set: ${SCHEDULE_NOT_HERE}.]`, audit: `${name}: not granted: ${SCHEDULE_NOT_HERE}` };
  }
  const s = outboxSummary(parsed.item);
  // v12.37: a request that would go out by itself is HELD while a Prop task works and sent when the task ends
  // (holdOutboxRequest): said at the moment, because the model would otherwise look for the file and write it again.
  const heldTail = " It is not in outbox/ until then: do not look for it there and do not write it again (writing the same name replaces it).";
  // v12.53: a request that names an image. The file is read now, so a wrong path or a file that is no image is said while
  // the model can still fix it; it is read AGAIN when the operator looks and when they approve, and what they approve is
  // what goes. It goes the way its reply goes (imageGoesByRule).
  // Next version: or a GIF of the page a request names, recorded now (`gif`); the recording is its picture from here on.
  if (parsed.item.kind !== "notify" && (parsed.item.image || parsed.item.gif)) {
    const isGif = !!parsed.item.gif;
    const pic = parsed.item.gif ?? parsed.item.image!;
    const got = isGif ? (gif ? gif(pic) : { error: "GIFs cannot be recorded here" }) : image ? image(pic) : { error: "images cannot be checked here" };
    if ("error" in got && isGif) {
      return {
        note: `[OUTBOX ${rel} will NOT be sent: its GIF of ${pic}: ${got.error}. Fix that and write the request again, or name an "image" instead of the "gif".]`,
        audit: `${name}: gif refused: ${pic}: ${got.error}`,
      };
    }
    if ("error" in got) {
      return {
        note: `[OUTBOX ${rel} will NOT be sent: its image ${pic}: ${got.error}. Name one PNG, JPEG, GIF or WebP file in this project, ${CONNECTOR_IMAGE_MAX_BYTES / 1024 / 1024} MB at most, or leave "image" out and write the request again.]`,
        audit: `${name}: image refused: ${pic}: ${got.error}`,
      };
    }
    const kb0 = Math.max(1, Math.round(got.bytes.length / 1024));
    // Next version: a GIF says what was recorded, and that a rewrite records it again.
    const g0 = got as OutImage & { frames?: number; moved?: boolean };
    const kb = isGif ? `${kb0} KB, a GIF of ${g0.frames ?? 1} frame(s) PROMPIT recorded just now${g0.moved === false ? " (nothing moved in 6 seconds, so it is one still picture)" : ""}` : `${kb0} KB`;
    const tail = isGif ? " PROMPIT records the page again each time a step writes this request." : "";
    // v12.54: where the operator's rule covers this connector's images and the text itself would go (the same recipient,
    // no link), the request goes as its text would: held to the task's end in a Prop's task, at once otherwise. The
    // image is then the bytes PROMPIT froze, named by the ticket only PROMPIT can write (prompit_images.ts).
    if (outboxAutoSends(parsed.item, g)) {
      const cap = parsed.item.kind === "telegram" ? g.telegram?.cap ?? mineDailyCap : parsed.item.kind === "email" ? g.email?.cap ?? mineDailyCap : mineDailyCap;
      const sha = `sha256 ${got.sha256.slice(0, 16)}`;
      if (held) return { note: `[OUTBOX ${rel}: ${s}, ${kb}; held until this task ends, then the courier sends it with its image without waiting for the operator's approval (up to ${cap} a day).${heldTail}${tail}]`, audit: `${name}: ${s}, ${kb0} KB, ${sha}: held until the task ends, then sent without approval` };
      const why = byRule ? byRule(got, name, raw) : "its image could not be handed to the courier here";
      if (!why) return { note: `[OUTBOX ${rel}: ${s}, ${kb}; the courier sends it shortly with its image without waiting for the operator's approval (up to ${cap} a day). Nothing more to do for it.${tail}]`, audit: `${name}: ${s}, ${kb0} KB, ${sha}: sends without approval` };
      return { note: `[OUTBOX ${rel}: ${s}, ${kb}. It waits for the operator's approval (${why}). Nothing more to do for it.${tail}]`, audit: `${name}: ${s}, ${kb0} KB, ${sha}: waits for approval: ${why}` };
    }
    return {
      note: `[OUTBOX ${rel}: ${s}, ${kb}. It waits for the operator's approval: they see the picture first. Nothing more to do for it.${tail}]`,
      audit: `${name}: ${s}, ${kb0} KB, sha256 ${got.sha256.slice(0, 16)}: waits for approval`,
    };
  }
  // v12.85: a request that names a video. Read now when it can be, so a wrong path, a file that is no WebM, or one larger
  // than its connector takes is said while the model can still fix it; read AGAIN when OUTBOX lists it and when the
  // operator approves it, and what they approve is what goes. Since 8 December 2026 it goes the way its reply goes, as an
  // image does: held to the task's end in a Prop's task, at once otherwise, with the bytes PROMPIT read in full and froze
  // (`videoByRule`: the ticket only PROMPIT can write). Where it was only listed (its size and hash), it waits.
  if (parsed.item.kind !== "notify" && parsed.item.video) {
    const clip = parsed.item.video;
    const cap = videoCapOf(parsed.item);
    const way = `Name one WebM (.webm) or MP4 (.mp4) video file in this project, ${mbWords(cap.bytes)} at most for ${cap.label}, or leave "video" out and write the request again.`;
    if (!video) {
      return {
        note: `[OUTBOX ${rel}: ${s}. Its video could not be checked here: it is checked when OUTBOX lists it, and it waits for the operator's approval. Nothing more to do for it.]`,
        audit: `${name}: ${s}: its video was not checked here (OUTBOX checks it): waits for approval`,
      };
    }
    const got = video(clip);
    if ("error" in got) return { note: `[OUTBOX ${rel} will NOT be sent: its video ${clip}: ${got.error}. ${way}]`, audit: `${name}: video refused: ${clip}: ${got.error}` };
    const bytes = "size" in got ? got.size : got.bytes.length;
    const over = videoOverCap(parsed.item, bytes);
    if (over) return { note: `[OUTBOX ${rel} will NOT be sent: its video ${clip}: ${over}. ${way}]`, audit: `${name}: video refused: ${clip}: ${over}` };
    const size = mbWords(bytes);
    const sha = `sha256 ${got.sha256.slice(0, 16)}`;
    if (outboxAutoSends(parsed.item, g)) {
      const dayCap = parsed.item.kind === "telegram" ? g.telegram?.cap ?? mineDailyCap : parsed.item.kind === "email" ? g.email?.cap ?? mineDailyCap : mineDailyCap;
      if (held) return { note: `[OUTBOX ${rel}: ${s}, ${size}; held until this task ends, then the courier sends it with its video without waiting for the operator's approval (up to ${dayCap} a day).${heldTail}]`, audit: `${name}: ${s}, ${size}, ${sha}: held until the task ends, then sent without approval` };
      const why = videoByRule ? videoByRule(got, name, raw) : "its video could not be handed to the courier here";
      if (!why) return { note: `[OUTBOX ${rel}: ${s}, ${size}; the courier sends it shortly with its video without waiting for the operator's approval (up to ${dayCap} a day). Nothing more to do for it.]`, audit: `${name}: ${s}, ${size}, ${sha}: sends without approval` };
      return { note: `[OUTBOX ${rel}: ${s}, ${size}. It waits for the operator's approval (${why}). Nothing more to do for it.]`, audit: `${name}: ${s}, ${size}, ${sha}: waits for approval: ${why}` };
    }
    return {
      note: `[OUTBOX ${rel}: ${s}, ${size}, waiting for the operator's approval. Nothing more to do for it.]`,
      audit: `${name}: ${s}, ${size}, ${sha}: waits for approval`,
    };
  }
  // Files: a request that names a file. Read now (through the reader, by the caller), so a wrong path, a file that is no
  // text, or a page that loads a file beside it is said while the model can still fix it; read AGAIN when OUTBOX shows it
  // and when the operator approves it, or when the rule sends it, and what is approved is what goes. It goes the way its
  // reply goes, unless a text it sends holds an outside address: then it waits, as a message with a link does. A page
  // too (8 December 2026; until then a page always waited).
  const fr = docOf(parsed.item);
  if (fr) {
    const isFolder = fr.endsWith("/");
    const got = files?.read ? files.read(fr) : { error: "files cannot be checked here" };
    // Part C: a zip larger than its connector carries is refused here, before anyone approves it. Part D: a speech file too.
    const over = !("error" in got) && capped(got) ? videoOverCap(parsed.item, outSize(got)) : null;
    if ("error" in got || over) {
      const why = "error" in got ? got.error : over;
      const office = officeOf(fr);
      const way = office?.as === "xlsx"
        ? `Name one .csv or .tsv file in this project, ${FILE_READ_MAX_BYTES / 1_000_000} MB at most, or leave "file" and "as" out and write the request again.`
        : office
        ? `Name one .md or .txt file in this project, ${FILE_READ_MAX_BYTES / 1_000_000} MB at most${office.as === "pptx" ? `, that makes ${PPTX_MAX_SLIDES} slides at most` : ""}, or leave "file" and "as" out and write the request again.`
        : isSoundRel(fr)
        ? `Name one WAV sound file (.wav) in this project, ${mbWords(videoCapOf(parsed.item).bytes)} at most for ${videoCapOf(parsed.item).label}, or leave "file" out and write the request again.`
        : isPdfRel(fr)
        ? `Name one PDF (.pdf) in this project with no scripts, actions, links or attached files in it, ${mbWords(videoCapOf(parsed.item).bytes)} at most for ${videoCapOf(parsed.item).label}, or leave "file" out and write the request again.`
        : isFolder
        ? `Name one folder in this project that holds documents (.txt, .md, .csv, .json), pictures and sound only, ${FOLDER_MAX_FILES} files at most, or leave "folder" out and write the request again.`
        : `Name one .txt, .md, .csv, .json, .html or .htm file in this project, ${FILE_READ_MAX_BYTES / 1_000_000} MB at most, or leave "file" out and write the request again.`;
      return {
        note: `[OUTBOX ${rel} will NOT be sent: ${docWords(fr)}: ${why}. ${way}]`,
        audit: `${name}: ${isFolder ? "folder" : "file"} refused: ${isFolder ? fr.slice(0, -1) : fr}: ${why}`,
      };
    }
    const what = fileWhat(got);
    const size = fileSizeWords(outSize(got)) + (got.entries ? `, ${got.entries.length} file${got.entries.length === 1 ? "" : "s"}` : "");
    const sha = `sha256 ${got.sha256.slice(0, 16)}`;
    // Part B: the files a packed page leaves out, named to the Prop (a script that loads them by name finds nothing).
    const tail = leftOutWords(got.leftOut);
    if (outboxAutoSends(parsed.item, g)) {
      const cap = parsed.item.kind === "telegram" ? g.telegram?.cap ?? mineDailyCap : parsed.item.kind === "email" ? g.email?.cap ?? mineDailyCap : mineDailyCap;
      if (got.link) {
        return {
          note: held
            ? `[OUTBOX ${rel}: ${s}, ${size}; held until this task ends. Its ${what} holds an outside address (http://, https:// or www.), so it waits for the operator's approval.${heldTail}${tail}]`
            : `[OUTBOX ${rel}: ${s}, ${size}. Its ${what} holds an outside address (http://, https:// or www.), so it waits for the operator's approval. Nothing more to do for it.${tail}]`,
          audit: `${name}: ${s}, ${size}, ${sha}: its ${what} holds an outside address: waits for approval`,
        };
      }
      if (held) return { note: `[OUTBOX ${rel}: ${s}, ${size}; held until this task ends, then the courier sends it with its ${what} without waiting for the operator's approval (up to ${cap} a day).${heldTail}${tail}]`, audit: `${name}: ${s}, ${size}, ${sha}: held until the task ends, then sent without approval` };
      const why = files?.byRule ? files.byRule(got, name, raw) : `its ${what} could not be handed to the courier here`;
      if (!why) return { note: `[OUTBOX ${rel}: ${s}, ${size}; the courier sends it shortly with its ${what} without waiting for the operator's approval (up to ${cap} a day). Nothing more to do for it.${tail}]`, audit: `${name}: ${s}, ${size}, ${sha}: sends without approval` };
      return { note: `[OUTBOX ${rel}: ${s}, ${size}. It waits for the operator's approval (${why}). Nothing more to do for it.${tail}]`, audit: `${name}: ${s}, ${size}, ${sha}: waits for approval: ${why}` };
    }
    return {
      note: `[OUTBOX ${rel}: ${s}, ${size}, waiting for the operator's approval. Nothing more to do for it.${tail}]`,
      audit: `${name}: ${s}, ${size}, ${sha}: waits for approval`,
    };
  }
  if (parsed.item.kind === "notify") {
    if (NOTIFY_LINK_RE.test(parsed.item.text)) return { note: `[OUTBOX ${rel}: a note to the operator. It holds a link, so it waits for their approval.]`, audit: `${name}: ${s}, holds a link: waits for approval` };
    return held
      ? { note: `[OUTBOX ${rel}: a note to the operator; held until this task ends, then the courier sends it to their channel (up to ${mineDailyCap} a day without approval).${heldTail}]`, audit: `${name}: ${s}, held until the task ends` }
      : { note: `[OUTBOX ${rel}: a note to the operator; the courier sends it to their channel shortly (up to ${mineDailyCap} a day without approval).]`, audit: `${name}: ${s}` };
  }
  // v12.36: a message to the destination the operator switched approval off for goes out like a note.
  if (parsed.item.kind === "message" && autoSendDest(g) === parsed.item.to) {
    if (!outboxAutoSends(parsed.item, g)) return { note: `[OUTBOX ${rel}: ${s}. It holds a link, so it waits for the operator's approval. Nothing more to do for it.]`, audit: `${name}: ${s}, holds a link: waits for approval` };
    return held
      ? { note: `[OUTBOX ${rel}: ${s}; held until this task ends, then the courier sends it without waiting for the operator's approval (up to ${mineDailyCap} a day, shared with notes).${heldTail}]`, audit: `${name}: ${s}, held until the task ends, then sent without approval` }
      : { note: `[OUTBOX ${rel}: ${s}; the courier sends it shortly without waiting for the operator's approval (up to ${mineDailyCap} a day, shared with notes). Nothing more to do for it.]`, audit: `${name}: ${s}, sends without approval` };
  }
  // v12.50: a Telegram message under the operator's rule for Telegram goes out the same way, within Telegram's own cap.
  if (parsed.item.kind === "telegram" && g.telegram?.auto) {
    if (!outboxAutoSends(parsed.item, g)) return { note: `[OUTBOX ${rel}: ${s}. It holds a link, so it waits for the operator's approval. Nothing more to do for it.]`, audit: `${name}: ${s}, holds a link: waits for approval` };
    return held
      ? { note: `[OUTBOX ${rel}: ${s}; held until this task ends, then the courier sends it without waiting for the operator's approval (up to ${g.telegram.cap} a day).${heldTail}]`, audit: `${name}: ${s}, held until the task ends, then sent without approval` }
      : { note: `[OUTBOX ${rel}: ${s}; the courier sends it shortly without waiting for the operator's approval (up to ${g.telegram.cap} a day). Nothing more to do for it.]`, audit: `${name}: ${s}, sends without approval` };
  }
  // A Slack message under the operator's rule for Slack, the same way, within Slack's own cap.
  if (parsed.item.kind === "slack" && g.slack?.auto) {
    if (!outboxAutoSends(parsed.item, g)) return { note: `[OUTBOX ${rel}: ${s}. It holds a link, so it waits for the operator's approval. Nothing more to do for it.]`, audit: `${name}: ${s}, holds a link: waits for approval` };
    return held
      ? { note: `[OUTBOX ${rel}: ${s}; held until this task ends, then the courier sends it without waiting for the operator's approval (up to ${g.slack.cap} a day).${heldTail}]`, audit: `${name}: ${s}, held until the task ends, then sent without approval` }
      : { note: `[OUTBOX ${rel}: ${s}; the courier sends it shortly without waiting for the operator's approval (up to ${g.slack.cap} a day). Nothing more to do for it.]`, audit: `${name}: ${s}, sends without approval` };
  }
  // v12.50: an email to the operator under their rule for Email, the same way, within Email's own cap.
  if (parsed.item.kind === "email" && g.email?.auto && parsed.item.to.every((t) => g.email!.mine.includes(t.toLowerCase()))) {
    if (!outboxAutoSends(parsed.item, g)) return { note: `[OUTBOX ${rel}: ${s}. It holds a link, so it waits for the operator's approval. Nothing more to do for it.]`, audit: `${name}: ${s}, holds a link: waits for approval` };
    return held
      ? { note: `[OUTBOX ${rel}: ${s}; held until this task ends, then the courier sends it without waiting for the operator's approval (up to ${g.email.cap} a day).${heldTail}]`, audit: `${name}: ${s}, held until the task ends, then sent without approval` }
      : { note: `[OUTBOX ${rel}: ${s}; the courier sends it shortly without waiting for the operator's approval (up to ${g.email.cap} a day). Nothing more to do for it.]`, audit: `${name}: ${s}, sends without approval` };
  }
  return { note: `[OUTBOX ${rel}: ${s}, waiting for the operator's approval. Nothing more to do for it.]`, audit: `${name}: ${s}` };
}

/** Files: a file's size in words: KB under a megabyte, else MB to one decimal. */
const fileSizeWords = (n: number) => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : mbWords(n);

/** v12.85: megabytes to one decimal, for words a person or a model reads (the courier's own mb()). */
const mbWords = (n: number) => (n / (1024 * 1024)).toFixed(1) + " MB";

/** v12.85: what the connector a request goes through takes of a video, and its name (prompit_images.ts VIDEO_CAP_BYTES). */
export function videoCapOf(item: OutboxItem): { bytes: number; label: string } {
  return item.kind === "telegram" ? { bytes: VIDEO_CAP_BYTES.telegram, label: "Telegram" }
    : item.kind === "email" ? { bytes: VIDEO_CAP_BYTES.email, label: "Email" }
    : { bytes: VIDEO_CAP_BYTES.discord, label: "Discord" };
}

/** v12.85: why a video of `bytes` cannot go through this request's connector, or null. Said before anyone approves a file
 *  the courier would only refuse at the send (it checks again there, in the same words). */
export function videoOverCap(item: OutboxItem, bytes: number): string | null {
  const cap = videoCapOf(item);
  return bytes > cap.bytes ? `it is ${mbWords(bytes)}; ${cap.label} takes ${mbWords(cap.bytes)} at most` : null;
}

/** One line for the audit and the alert: where it goes, never what it says. */
export function outboxSummary(item: OutboxItem): string {
  // v12.53: which file goes with it, when one does. A path, never content. v12.85: an image's, or a video's.
  const pic = item.kind !== "notify" && item.image ? ` with the image ${item.image}` : item.kind !== "notify" && item.video ? ` with the video ${item.video}`
    : item.kind !== "notify" && item.gif ? ` with a GIF of ${item.gif}`
    : item.kind !== "notify" && item.kind !== "slack" && item.file ? ` with the file ${item.file}${item.as ? ` as ${anOfficeFile(item.as)}` : ""}` : item.kind !== "notify" && item.kind !== "slack" && item.folder ? ` with the folder ${item.folder}` : "";
  if (item.kind === "email") return `email to ${item.to.length ? item.to.join(", ") : "the operator"} · ${item.subject}${pic}`;
  if (item.kind === "message") return `Discord message to ${item.to} (${item.text.length} chars)${pic}`;
  if (item.kind === "telegram") return `Telegram message (${item.text.length} chars)${pic}`;
  if (item.kind === "slack") return `Slack message (${item.text.length} chars)`;
  if (item.kind === "reminder") return `reminder (${item.text.length} chars)`;
  if (item.kind === "schedule") return `scheduled task (${item.goal.length} chars)`;
  return `note to the operator (${item.text.length} chars)`;
}

/** v12.53: what OUTBOX shows of the image a pending request names: where it is, how large, its type, and the hash of the
 *  bytes read just now. */
export interface OutboxImageRow { rel: string; bytes: number; ext: string; sha256: string }
/** v12.85: what OUTBOX shows of the video a pending request names: where it is, how large, and the hash of the bytes read
 *  just now, which an approval must name (no player here: the operator approves the file as it was listed). */
export interface OutboxVideoRow { rel: string; bytes: number; sha256: string }
/** Files: what OUTBOX shows of the file a pending request names: where it is, whether it goes as a text file or as a locked
 *  page, the name and size it goes under, and the hash of those bytes as they were read just now. The approval names the
 *  hash its own window showed (the file endpoint), which is the same read again. */
export interface OutboxFileRow { rel: string; kind: PreparedOut["kind"]; name: string; bytes: number; sha256: string; link?: true; packed?: number; files?: number; manifest?: string; as?: OfficeKind }

/** Pending requests (top-level outbox/*.json) with their parse verdicts, and
 *  counts of the decided folders. A well-formed request this project may not
 *  send (v12.6) carries `blocked`, and cannot be approved. */
export function outboxList(
  root: string, grants: ConnectorGrants = connectorGrantsFor(null, null),
  // v12.53: what reads the image a request names (the endpoint hands in the project's own read rules).
  image?: (rel: string) => OutImage | { error: string },
  // v12.85: what reads the video a request names, the same way. Absent, such a request is blocked, never waved through.
  video?: (rel: string) => OutVideo | ListedVideo | { error: string },
  // Next version: what finds the recording of the page a request names as a GIF, by the request's file name and text.
  // Absent, such a request is blocked, never waved through.
  gif?: GifReader,
  // Files: what the reader read and prepared of the file a request names (the endpoint reads them first). Absent, such a
  // request is blocked, never waved through.
  file?: (rel: string) => PreparedOut | { error: string },
): { pending: PendingRow[]; counts: Record<string, number> } {
  const pending: PendingRow[] = [];
  const counts: Record<string, number> = {};
  const dir = safeTarget(root, OUTBOX_DIR);
  if (!dir || !isDir(dir)) return { pending, counts };
  let entries: Deno.DirEntry[] = [];
  try { entries = [...Deno.readDirSync(dir)]; } catch { return { pending, counts }; }
  for (const e of entries) {
    if (e.isDirectory && OUTBOX_DECIDED.has(e.name.toLowerCase())) {
      try { counts[e.name.toLowerCase()] = [...Deno.readDirSync(joinPath(dir, e.name))].filter((f) => f.isFile && f.name.endsWith(".json")).length; } catch { counts[e.name.toLowerCase()] = 0; }
      continue;
    }
    if (!e.isFile || !OUTBOX_NAME_RE.test(e.name)) continue;
    const abs = joinPath(dir, e.name);
    const st = statSafe(abs);
    const row: PendingRow = { name: e.name, bytes: st?.size ?? 0, at: st?.mtime?.getTime() ?? 0 };
    try {
      const raw = Deno.readTextFileSync(abs);
      // v12.69 (S3): the hash of exactly this text. The page shows this text and sends the hash back with an approval;
      // outboxDecide refuses an approval when the file it reads then has any other hash.
      row.sha256 = sha256HexSync(raw);
      const parsed = parseOutboxItem(raw);
      if ("item" in parsed) {
        row.item = parsed.item;
        const why = outboxGrantVerdict(parsed.item, grants);
        if (why) row.blocked = why;
        // v12.53: a request that names an image shows it, or says why it cannot go (and cannot be approved).
        else if (parsed.item.kind !== "notify" && (parsed.item.image || parsed.item.gif)) {
          // Next version: a GIF's picture is its recording; a request with none cannot be approved, and says why.
          const pic = parsed.item.gif ? gifOfRow(e.name, raw, parsed.item.gif, gif) : imageOfRow(parsed.item.image!, image);
          if ("blocked" in pic) row.blocked = pic.blocked;
          else {
            row.image = pic.image;
            // v12.54: and says so when the courier will send it, picture and all, under the operator's rule.
            if (outboxAutoSends(parsed.item, grants)) row.auto = true;
          }
        }
        // v12.85: a request that names a video shows its path, size and hash, or says why it cannot go. `auto` only by the
        // rule (8 December 2026), and the endpoint takes it away again unless the courier holds PROMPIT's ticket for it.
        else if (parsed.item.kind !== "notify" && parsed.item.video) {
          const clip = videoOfRow(parsed.item, video);
          if ("blocked" in clip) row.blocked = clip.blocked;
          else {
            row.video = clip.video;
            if (outboxAutoSends(parsed.item, grants)) row.auto = true;
          }
        }
        // Files: a request that names a file shows what goes, or says why it cannot go. `auto` only by the rule, and the
        // endpoint takes it away again unless the courier holds PROMPIT's ticket for exactly these bytes.
        else if (docOf(parsed.item)) {
          const f = fileOfRow(parsed.item, file);
          if ("blocked" in f) row.blocked = f.blocked;
          else {
            row.file = f.file;
            if (outboxAutoSends(parsed.item, grants) && !f.file.link) row.auto = true;
          }
        }
        // v12.36: a message the courier will send without approval is said so on its row.
        else if (outboxAutoSends(parsed.item, grants)) row.auto = true;
      } else row.error = parsed.error;
    } catch (err) { row.error = `unreadable: ${(err as Error).message}`; }
    pending.push(row);
  }
  pending.sort((a, b) => a.at - b.at);
  return { pending, counts };
}

/** One pending row of OUTBOX. */
export interface PendingRow { name: string; bytes: number; at: number; item?: OutboxItem; error?: string; blocked?: string; auto?: true; image?: OutboxImageRow; video?: OutboxVideoRow; file?: OutboxFileRow; sha256?: string }

/** Files: what a row of OUTBOX says of the file its request names: what goes, or why it cannot (and so cannot be
 *  approved). One for the waiting rows and the held ones. */
function fileOfRow(item: OutboxItem, file?: (rel: string) => PreparedOut | { error: string }): { blocked: string } | { file: OutboxFileRow } {
  const rel = docOf(item) ?? "";
  const got = file ? file(rel) : { error: "files cannot be checked here" };
  if ("error" in got) return { blocked: `${docWords(rel)}: ${got.error}` };
  // Part C: a zip larger than its connector carries cannot be approved; said on the row. Part D: a speech file too.
  const over = capped(got) ? videoOverCap(item, outSize(got)) : null;
  if (over) return { blocked: `${docWords(rel)}: ${over}` };
  return { file: { rel: got.rel, kind: got.kind, name: got.name, bytes: outSize(got), sha256: got.sha256, ...(got.kind === "office" ? { as: got.ext as OfficeKind } : {}), ...(got.link ? { link: true as const } : {}), ...(got.packed?.length ? { packed: got.packed.length } : {}), ...(got.entries ? { files: got.entries.length, manifest: got.manifest } : {}) } };
}

/** The decision: move the request into approved/ (re-serialised to exactly
 *  the declared fields, stamped) or rejected/. The original is removed. Only
 *  a person reaches this — the endpoint is behind the session token, and
 *  the model has no route to it. */
export interface DecideImage {
  /** Reads the image a request names, under the project's read rules. */
  read: (rel: string) => OutImage | { error: string };
  /** Keeps the approved bytes where the courier sends them from (its own folder). */
  freeze: (img: OutImage) => { ok: true } | { ok: false; error: string };
  /** The hash of the bytes the page SHOWED the operator (what the preview endpoint served it), or "". */
  shown: string;
  /** Next version: finds the recording of the page a request names as a GIF (its picture), by the request's file name and
   *  text. Absent, such a request cannot be approved. */
  gif?: GifReader;
}

/** Files: the file check of an approval, handed in beside the video's. `read` is what the reader read and prepared just
 *  now (the endpoint reads it before it decides); `shown` the hash of the bytes the approve window showed. */
export interface DecideFile {
  read: (rel: string) => PreparedOut | { error: string };
  freeze: (f: PreparedOut) => { ok: true } | { ok: false; error: string };
  shown: string;
}

/** Next version: what finds a GIF request's recording: (the request's file name, its text, the page) to the GIF, or why
 *  there is none. */
export type GifReader = (name: string, raw: string, page: string) => OutImage | { error: string };

/** v12.85: the video check of an approval, handed in beside the image's. */
export interface DecideVideo {
  /** Reads the video a request names, under the project's read rules. */
  read: (rel: string) => OutVideo | { error: string };
  /** Keeps the approved bytes where the courier sends them from (its own folder). */
  freeze: (video: OutVideo) => { ok: true } | { ok: false; error: string };
  /** The hash of the bytes OUTBOX LISTED for this request (its row's `video.sha256`), or "". */
  shown: string;
}

export function outboxDecide(
  root: string, name: string, decision: "approve" | "reject", note = "", grants: ConnectorGrants = connectorGrantsFor(null, null),
  // v12.53: for a request that names an image. Without it such a request cannot be approved.
  img?: DecideImage,
  // v12.69 (S3): the hash of the request text the page showed (outboxList's `sha256`). Without it, or with another, an
  // approval is refused.
  shownRequest = "",
  // v12.85: for a request that names a video. Without it such a request cannot be approved.
  video?: DecideVideo,
  // Files: for a request that names a file. Without it such a request cannot be approved.
  file?: DecideFile,
): { ok: boolean; error?: string; summary?: string } {
  if (!OUTBOX_NAME_RE.test(name)) return { ok: false, error: "not an outbox file name" };
  const src = safeTarget(root, `${OUTBOX_DIR}/${name}`);
  if (!src || !isFile(src)) return { ok: false, error: "no such pending request" };
  let raw: string;
  try { raw = Deno.readTextFileSync(src); } catch (e) { return { ok: false, error: `unreadable: ${(e as Error).message}` }; }
  const parsed = parseOutboxItem(raw);
  if (decision === "approve" && "error" in parsed) return { ok: false, error: `cannot approve a malformed request: ${parsed.error}` };
  // v12.6: a request this project may not send is never approvable, whatever
  // the page shows: the grant is judged here, at the decision, from the state.
  const blocked = "item" in parsed ? outboxGrantVerdict(parsed.item, grants) : null;
  if (decision === "approve" && blocked) return { ok: false, error: `cannot approve: ${blocked}` };
  const unseen = shownRequestRefusal(decision, raw, shownRequest);
  if (unseen) return { ok: false, error: unseen };
  const folder = decision === "approve" ? "approved" : "rejected";
  const dstDir = safeTarget(root, `${OUTBOX_DIR}/${folder}`);
  if (!dstDir) return { ok: false, error: "the decided folder resolves outside the project" };
  try { Deno.mkdirSync(dstDir, { recursive: true }); } catch (e) { return { ok: false, error: `could not create ${folder}/: ${(e as Error).message}` }; }
  // v12.75 (review g5 K3): a name already in rejected/ (an earlier rejection) or in approved/ (a request the courier has not sent
  // yet) refused the decision for ever ("already exists"), so a model that reuses a request's name could make the operator's
  // approval or rejection of it impossible. Nothing is overwritten and the decision is filed under the next free name, -2, -3 ...,
  // as a held request's is (heldDecide); only names the courier reads (OUTBOX_NAME_RE) are used.
  let dst = joinPath(dstDir, name);
  for (let n = 2; exists(dst) && n < 100; n++) {
    const next = name.replace(/\.json$/, `-${n}.json`);
    if (!OUTBOX_NAME_RE.test(next)) break;
    dst = joinPath(dstDir, next);
  }
  if (exists(dst)) return { ok: false, error: `no free name in ${folder}/` };
  // v12.53: the image, at the approval (approvedPicture, below): read once more, the very bytes the operator was shown,
  // frozen for the courier. The record names them by hash.
  const pic = approvedPicture(decision, parsed, img, name, raw);
  if (!pic.ok) return { ok: false, error: pic.error };
  // v12.85: the video, at the approval (approvedVideo, below), the same way: read once more, the very bytes OUTBOX listed,
  // frozen for the courier, named by hash in the record.
  const clip = approvedVideo(decision, parsed, video);
  if (!clip.ok) return { ok: false, error: clip.error };
  // Files: the file, at the approval (approvedFile, below), the same way.
  const doc = approvedFile(decision, parsed, file);
  if (!doc.ok) return { ok: false, error: doc.error };
  const record = "item" in parsed
    ? { ...parsed.item, ...(pic.frozen ?? {}), ...(clip.frozen ?? {}), ...(doc.frozen ?? {}), decided: decision, decided_at: new Date().toISOString(), decided_by: "operator", note: note.slice(0, 500), request_sha256: sha256HexSync(raw) }
    : { kind: "malformed", error: parsed.error, decided: decision, decided_at: new Date().toISOString(), decided_by: "operator", note: note.slice(0, 500), request_sha256: sha256HexSync(raw), original: raw.slice(0, 4000) };
  try {
    writeFileAtomic(dst, JSON.stringify(record, null, 2) + "\n");
    Deno.removeSync(src);
  } catch (e) { return { ok: false, error: `could not file the decision: ${(e as Error).message}` }; }
  return { ok: true, ...("item" in parsed ? { summary: outboxSummary(parsed.item) + frozenWords(pic.frozen) + frozenVideoWords(clip.frozen) + frozenFileWords(doc.frozen) } : {}) };
}

/** Files: what an approved record names its file by: its hash, what it is, its size, and the name it goes under. */
type FrozenDoc = { file_sha256: string; file_ext: SentExt; file_bytes: number; file_name: string; file_count?: number };

/** Files: the file check of an approval, ONE for both doors (outboxDecide, heldDecide), as approvedVideo is for a video.
 *  The file is read once more, through the reader, by the caller; it must be the very bytes the approve window showed (a
 *  model may have changed it since); and THOSE bytes are frozen in the courier's own folder. A rejection, and a request
 *  that names no file, need none of it (`frozen: null`). */
function approvedFile(decision: "approve" | "reject", parsed: { item: OutboxItem } | { error: string }, f?: DecideFile): { ok: false; error: string } | { ok: true; frozen: FrozenDoc | null } {
  const ref = decision === "approve" && "item" in parsed ? docOf(parsed.item) : undefined;
  if (!ref || !("item" in parsed)) return { ok: true, frozen: null };
  if (!f) return { ok: false, error: "cannot approve: this request names a file, and no file check was handed in" };
  const got = f.read(ref);
  if ("error" in got) return { ok: false, error: `cannot approve: ${docWords(ref)}: ${got.error}` };
  // Part C: a folder's approval names its manifest (each file's path, size and hash), which the window listed.
  if (!f.shown || f.shown !== (got.manifest ?? got.sha256)) return { ok: false, error: `cannot approve: the ${fileWhat(got)} is not the one shown here (it changed since it was opened, or was not opened yet). Look at it again, then approve` };
  const over = capped(got) ? videoOverCap(parsed.item, outSize(got)) : null;
  if (over) return { ok: false, error: `cannot approve: ${docWords(ref)}: ${over}` };
  // Part D: a speech file is read in full for its approval (the video's path), never approved from its digest alone. The
  // media plan's Wave 2: a project PDF too (read in pieces through the reader, after its check).
  if ((got.kind === "sound" || got.kind === "pdf") && (got.bytes.length !== got.size || !got.size)) return { ok: false, error: `cannot approve: ${docWords(ref)}: it was not read in full for this approval` };
  const kept = f.freeze(got);
  if (!kept.ok) return { ok: false, error: `cannot approve: ${kept.error}` };
  return { ok: true, frozen: { file_sha256: got.sha256, file_ext: got.ext, file_bytes: got.bytes.length, file_name: got.name, ...(got.entries ? { file_count: got.entries.length } : {}) } };
}

/** Files: how a decision's summary names the file bytes that were approved. */
function frozenFileWords(f: FrozenDoc | null): string {
  return f ? ` (sha256 ${f.file_sha256.slice(0, 16)}, ${f.file_bytes} bytes${f.file_count ? `, ${f.file_count} files` : ""})` : "";
}

/** v12.69 (S3): an approval is of the text the operator was SHOWN. The request is a file the model may rewrite at any
 *  time, and the decision re-reads it at the press: a model that waited for the list to load could swap in other words,
 *  another address or a Reply-To, and the approval sent what nobody had seen. One check for both doors (outboxDecide,
 *  heldDecide), the same shape as the image's (approvedPicture). A rejection sends nothing and needs none. */
export function shownRequestRefusal(decision: "approve" | "reject", raw: string, shownRequest: string): string | null {
  if (decision !== "approve" || shownRequest === sha256HexSync(raw)) return null;
  return "cannot approve: the request is not the one shown here (it changed since OUTBOX listed it, or was not listed). Look at it again, then approve";
}

/** What an approved record names its image by. */
type FrozenPicture = { image_sha256: string; image_ext: string; image_bytes: number };

/** The image check of an approval, ONE for both doors (v12.53 for a request waiting in outbox/; v12.54 for a held one
 *  too, heldDecide). The image is read once more, here; it must be the very bytes the operator was shown (a model may
 *  have changed the file since, or between the list and the look); and THOSE bytes are frozen where the courier sends
 *  them from, so nothing a model does to the project afterwards changes what goes. A rejection, and a request that names
 *  no image, need none of it (`frozen: null`). */
function approvedPicture(decision: "approve" | "reject", parsed: { item: OutboxItem } | { error: string }, img?: DecideImage, name = "", raw = ""): { ok: false; error: string } | { ok: true; frozen: FrozenPicture | null } {
  if (!(decision === "approve" && "item" in parsed && hasPicture(parsed.item))) return { ok: true, frozen: null };
  if (!img) return { ok: false, error: "cannot approve: this request names an image, and no image check was handed in" };
  // Next version: a GIF's picture is the recording PROMPIT made of its page for exactly this request.
  const it = parsed.item as EmailItem | MessageItem | TelegramItem;
  if (it.gif && !img.gif) return { ok: false, error: "cannot approve: this request names a GIF, and no GIF check was handed in" };
  const got = it.gif ? img.gif!(name, raw, it.gif) : img.read(it.image!);
  if ("error" in got) return { ok: false, error: it.gif ? `cannot approve: its GIF of ${it.gif}: ${got.error}` : `cannot approve: its image ${it.image}: ${got.error}` };
  if (!img.shown || img.shown !== got.sha256) return { ok: false, error: "cannot approve: the image is not the one shown here (it changed, or was not opened yet). Look at it again, then approve" };
  const kept = img.freeze(got);
  if (!kept.ok) return { ok: false, error: `cannot approve: ${kept.error}` };
  return { ok: true, frozen: { image_sha256: got.sha256, image_ext: got.ext, image_bytes: got.bytes.length } };
}

/** How a decision's summary names the bytes that were approved (the audit line and the alert carry it). */
function frozenWords(f: FrozenPicture | null): string {
  return f ? ` (sha256 ${f.image_sha256.slice(0, 16)}, ${f.image_bytes} bytes)` : "";
}

/** v12.85: what an approved record names its video by. Always WebM, so no type is carried. */
type FrozenClip = { video_sha256: string; video_bytes: number };

/** v12.85: the video check of an approval, ONE for both doors (outboxDecide, heldDecide), as approvedPicture is for an
 *  image. The video is read once more, here, under the project's read rules; it must be within what its connector takes;
 *  it must be the very bytes OUTBOX listed (a model may have changed the file since, and the operator approved what the
 *  row said); and THOSE bytes are frozen in the courier's own folder, so nothing a model does to the project afterwards
 *  changes what goes. A rejection, and a request that names no video, need none of it (`frozen: null`). */
function approvedVideo(decision: "approve" | "reject", parsed: { item: OutboxItem } | { error: string }, v?: DecideVideo): { ok: false; error: string } | { ok: true; frozen: FrozenClip | null } {
  if (!(decision === "approve" && "item" in parsed && parsed.item.kind !== "notify" && parsed.item.video)) return { ok: true, frozen: null };
  if (!v) return { ok: false, error: "cannot approve: this request names a video, and no video check was handed in" };
  const got = v.read(parsed.item.video);
  if ("error" in got) return { ok: false, error: `cannot approve: its video ${parsed.item.video}: ${got.error}` };
  const over = videoOverCap(parsed.item, got.bytes.length);
  if (over) return { ok: false, error: `cannot approve: its video ${parsed.item.video}: ${over}` };
  if (!v.shown || v.shown !== got.sha256) return { ok: false, error: "cannot approve: the video is not the one listed here (it changed since OUTBOX listed it, or was not listed). Look at it again, then approve" };
  const kept = v.freeze(got);
  if (!kept.ok) return { ok: false, error: `cannot approve: ${kept.error}` };
  return { ok: true, frozen: { video_sha256: got.sha256, video_bytes: got.bytes.length } };
}

/** v12.85: how a decision's summary names the video bytes that were approved. */
function frozenVideoWords(f: FrozenClip | null): string {
  return f ? ` (sha256 ${f.video_sha256.slice(0, 16)}, ${f.video_bytes} bytes)` : "";
}

/** Next version: what a row says of the GIF its request names: its recording, shown as an image is, or why it cannot go. */
function gifOfRow(name: string, raw: string, page: string, gif?: GifReader): { blocked: string } | { image: OutboxImageRow } {
  const got = gif ? gif(name, raw, page) : { error: "GIFs cannot be checked here" };
  if ("error" in got) return { blocked: `its GIF of ${page}: ${got.error}` };
  return { image: { rel: page, bytes: got.bytes.length, ext: got.ext, sha256: got.sha256 } };
}

/** What a row of OUTBOX says of the image its request names: the picture, or why it cannot go (and so cannot be
 *  approved). One for the waiting rows and the held ones. */
function imageOfRow(rel: string, image?: (rel: string) => OutImage | { error: string }): { blocked: string } | { image: OutboxImageRow } {
  const got = image ? image(rel) : { error: "images cannot be checked here" };
  if ("error" in got) return { blocked: `its image ${rel}: ${got.error}` };
  return { image: { rel: got.rel, bytes: got.bytes.length, ext: got.ext, sha256: got.sha256 } };
}

/** v12.85: what a row of OUTBOX says of the video its request names: its path, size and hash, or why it cannot go (and so
 *  cannot be approved), its connector's size among the reasons. One for the waiting rows and the held ones. */
function videoOfRow(item: OutboxItem, video?: (rel: string) => OutVideo | ListedVideo | { error: string }): { blocked: string } | { video: OutboxVideoRow } {
  const rel = item.kind !== "notify" ? item.video ?? "" : "";
  const got = video ? video(rel) : { error: "videos cannot be checked here" };
  if ("error" in got) return { blocked: `its video ${rel}: ${got.error}` };
  // v12.85 (review): a list reads it as listOutVideo does (its size and hash, without reading it again when unchanged).
  const size = "size" in got ? got.size : got.bytes.length;
  const over = videoOverCap(item, size);
  if (over) return { blocked: `its video ${rel}: ${over}` };
  return { video: { rel: got.rel, bytes: size, sha256: got.sha256 } };
}

/** v12.85 (review): a video as OUTBOX's list reads it (prompit_images.ts listOutVideo): its path, size and hash. */
export type ListedVideo = { rel: string; size: number; sha256: string };

/* ---- v12.37: a Prop task's replies wait for the task to end ---------------------------------------------------
 *
 * The courier sends a request that may go out by itself (a note to the operator's channel, a message to the destination
 * approval is off for) within one poll of its being written, so a reply the model wrote before its critical passes was
 * on Discord before the passes ran, and what a pass corrected could only go out as a second message (the operator,
 * 4 October 2026: "send the reply only after the real and final TASK COMPLETE").
 *
 * So while a PROP task works, such a request is not written into the project's outbox/ at all. It is held in the
 * task's own folder beside PROMPIT, where the model cannot reach it and the courier never looks, and a write of the same
 * name replaces it. When the task ends with an accepted TASK_COMPLETE the latest version of each is put into outbox/ and
 * the courier sends it as it always did. Any other ending keeps them: OUTBOX lists them as held, and only the operator's
 * approve (into approved/, by them) sends one. Nothing here sends anything; nothing here weakens an approval.
 *
 * And nothing here writes into the PROJECT on the model's behalf: the model's text reaches outbox/ only through the
 * sandboxed writer (prompit_run.ts, finishHeldOutbox), the same OS-scoped child every write of the model's goes through
 * (CLAUDE.md §2); what this module writes is the held copy beside PROMPIT, and, on the operator's own decision, the
 * decided record (heldDecide), which is theirs. */

/** Where the replies of Prop tasks wait, under the project's loop folder: one folder per task. */
export const OUTBOX_HELD_DIR = "outbox-held";

/** The most requests one task may hold: past it the write is refused with the reason, never let through unheld. */
export const OUTBOX_HELD_MAX = 40;

export function heldTaskDir(project: string, task: number): string {
  return joinPath(joinPath(loopDirFor(project), OUTBOX_HELD_DIR), String(task));
}

/** Whether the courier would send this request without a person, from the grants the OUTBOX uses: a note to the
 *  operator's channel (a destination marked as theirs, granted to the project) or a message to the destination approval
 *  is off for, either with no link in it. Email never goes out by itself, and nothing that waits for a tap is held. */
export function goesOutByItself(item: OutboxItem, g: ConnectorGrants): boolean {
  // v12.50: Telegram is its own switch.
  if (item.kind === "telegram") return outboxAutoSends(item, g);
  if (item.kind === "slack") return outboxAutoSends(item, g);
  // v12.50: an email, under the operator's rule for Email.
  if (item.kind === "email") return outboxAutoSends(item, g);
  if (item.kind === "reminder") return outboxAutoSends(item, g);
  // Prop: Ask for a scheduled task: held whenever the task may ask (the hold keeps it out of outbox/ until the task's end).
  if (item.kind === "schedule") return !!g.schedule;
  if (!g.enabled || NOTIFY_LINK_RE.test(item.text)) return false;
  if (item.kind === "message") return outboxAutoSends(item, g);
  const mine = g.destinations.find((d) => d.mine);
  return !!mine && g.allowed.includes(mine.name);
}

/** Hold one request for the task `task`, instead of writing it into outbox/. A rewrite of the same name replaces the
 *  held one. This touches nothing in the project: the held copy is written beside PROMPIT, and a request of that name
 *  already waiting in outbox/ is left where it is (it may be one the operator has not decided, and deleting it is a
 *  write into the project that this module does not make); the held one takes a free name when it is released. */
export function holdOutboxRequest(project: string, task: number, name: string, content: string): { ok: true } | { ok: false; error: string } {
  if (!OUTBOX_NAME_RE.test(name)) return { ok: false, error: "not an outbox file name" };
  const dir = heldTaskDir(project, task);
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const target = joinPath(dir, name);
    if (!isFile(target) && [...Deno.readDirSync(dir)].filter((e) => e.isFile && OUTBOX_NAME_RE.test(e.name)).length >= OUTBOX_HELD_MAX) {
      return { ok: false, error: `this task already holds ${OUTBOX_HELD_MAX} requests` };
    }
    writeFileAtomic(target, content);
  } catch (e) { return { ok: false, error: (e as Error).message }; }
  return { ok: true };
}

/** The model wrote this name again with something that is not held (a link, a destination that waits for a tap, a file
 *  that is not a request): that write replaces the held request, as a write over it would have. */
export function dropHeldRequest(project: string, task: number, name: string): void {
  try { Deno.removeSync(joinPath(heldTaskDir(project, task), name)); } catch { /* none is held under that name */ }
  try { Deno.removeSync(heldTaskDir(project, task)); } catch { /* it holds others, or is gone */ }
}

/** Whether a request's text is one a Prop task holds: well formed, granted to the project, and sent without a person.
 *  The one decision, for a write and for the move or copy that is refused for it. */
export function isHoldable(content: string, g: ConnectorGrants): boolean {
  const parsed = parseOutboxItem(content);
  return "item" in parsed && outboxGrantVerdict(parsed.item, g) === null && goesOutByItself(parsed.item, g);
}

/** Why a Prop task's move or copy of this text onto outbox/ is refused, or null: a request that would go out by itself
 *  is held, and only a write holds it; a move or a copy would put it where the courier reads it at once. The words are
 *  the model's way out: the write that works. */
export function heldMoveRefusal(kind: "move" | "copy", to: string, text: string, g: ConnectorGrants): string | null {
  return isHoldable(text, g)
    ? `a reply that goes out by itself is held until the task ends, and only a write can hold it: write it straight to ${to} (a ${kind} would put it where the courier reads it at once)`
    : null;
}

/** What a batch of writes did to the requests a Prop task holds. */
/** `held` (next version): the request was held, for the chat's card; only on a verdict that is ok. */
export interface HeldVerdict { rel: string; ok: boolean; bytes?: number; error?: string; held?: true }

/** The part of one batch of writes that a Prop task HOLDS instead of writing. `refused` is the indexes an earlier
 *  refusal already took; `isRequest` and `canon` are the loop's own (a request is a file directly in outbox/, named like
 *  one). `held` is the run's set of held paths, kept up to date in place. Returns the verdict by index for each held
 *  write: a hold that could not be made is a refused write, never an unheld one. A write of a held name that is not
 *  holdable itself (a link, a destination that waits for a tap, a file that is not a request) is left to be written
 *  normally and replaces the held copy, as a write over it would have. */
export function divertHeldWrites(
  project: string, task: number, batch: { rel: string; content?: string }[], refused: ReadonlySet<number>,
  g: ConnectorGrants, isRequest: (rel: string) => boolean, canon: (rel: string) => string, held: Set<string>,
): Map<number, HeldVerdict> {
  const verdicts = new Map<number, HeldVerdict>();
  batch.forEach((f, i) => {
    if (refused.has(i) || !isRequest(f.rel)) return;
    const name = canon(f.rel).split("/").pop() ?? "";
    if (!OUTBOX_NAME_RE.test(name)) return;
    if (!isHoldable(f.content ?? "", g)) { dropHeldRequest(project, task, name); held.delete(canon(f.rel)); return; }
    const h = holdOutboxRequest(project, task, name, f.content ?? "");
    if (h.ok) {
      held.add(canon(f.rel));
      verdicts.set(i, { rel: f.rel, ok: true, bytes: new TextEncoder().encode(f.content ?? "").length, held: true });
    } else {
      verdicts.set(i, { rel: f.rel, ok: false, error: `the request could not be held until the task ends: ${h.error}` });
    }
  });
  return verdicts;
}

export interface HeldItem { task: number; name: string; abs: string; bytes: number; at: number }

/** Every held request of the project, oldest first, across all tasks: a PROMPIT that stopped mid-task leaves its held
 *  requests here, and they read as the task not having finished. */
export function heldItems(project: string): HeldItem[] {
  const out: HeldItem[] = [];
  const base = joinPath(loopDirFor(project), OUTBOX_HELD_DIR);
  let tasks: Deno.DirEntry[] = [];
  try { tasks = [...Deno.readDirSync(base)]; } catch { return out; }
  for (const t of tasks) {
    if (!t.isDirectory || !/^\d{1,9}$/.test(t.name)) continue;
    const dir = joinPath(base, t.name);
    let files: Deno.DirEntry[] = [];
    try { files = [...Deno.readDirSync(dir)]; } catch { continue; }
    for (const f of files) {
      if (!f.isFile || !OUTBOX_NAME_RE.test(f.name)) continue;
      const abs = joinPath(dir, f.name);
      const st = statSafe(abs);
      out.push({ task: Number(t.name), name: f.name, abs, bytes: st?.size ?? 0, at: st?.mtime?.getTime() ?? 0 });
    }
  }
  out.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
  return out;
}

/** One held request, and where a clean end will put it. */
export interface ReleaseStep { held: HeldItem; name: string; text: string }

/** The task ended with an accepted TASK_COMPLETE: what goes into outbox/ for it, each held request with the free name it
 *  takes there (a name already in outbox/, or taken by another in the plan, gets -2, -3 ...). NOTHING IS WRITTEN HERE: the
 *  text is the model's, so the caller writes it through the sandboxed writer, like every other write of the model's into the
 *  project (the OS wall, not this module), and calls dropHeld for each that landed. One that cannot be placed is in `failed`
 *  and stays held. Only what was held since `since` (the task's start): a Prop made again on the same folder counts its
 *  task numbers from 1 again, and a reply that an earlier one left held is the operator's to decide in OUTBOX, never sent
 *  along with this task's. */
export function releasePlan(root: string, project: string, task: number, since = 0): { plan: ReleaseStep[]; failed: { name: string; error: string }[]; superseded: string[] } {
  const plan: ReleaseStep[] = [];
  const failed: { name: string; error: string }[] = [];
  const superseded: string[] = [];
  const mine = heldItems(project).filter((h) => h.task === task && h.at >= since);
  const dir = safeTarget(root, OUTBOX_DIR);
  if (!dir) return { plan, failed: mine.map((h) => ({ name: h.name, error: "outbox/ resolves outside the project" })), superseded };
  const taken = new Set<string>();
  const busy = (n: string) => exists(joinPath(dir, n)) || taken.has(n.toLowerCase());
  const texts = new Map<HeldItem, string>();
  for (const h of mine) {
    let text: string;
    try { text = Deno.readTextFileSync(h.abs); } catch (e) { failed.push({ name: h.name, error: (e as Error).message }); continue; }
    // Prop: Set a reminder when asked: a held reminder is never written into outbox/. The task's clean end stores it
    // (prompit_reminders.ts, storeHeldReminders, before this plan is made); one still here stays held for the operator.
    const p = parseOutboxItem(text);
    if ("item" in p && (p.item.kind === "reminder" || p.item.kind === "schedule")) continue;
    texts.set(h, text);
  }
  // v12.48: of several replies this task wrote to the SAME message (one destination, one reply_to), only the newest goes; the
  // rest stay held, for the operator to send or reject in OUTBOX like any unfinished reply. On 8 October 2026 a task wrote one
  // reply in its first cycle and another, under another name, in its second, and the person got two answers to one message.
  // A message with no reply_to, a note and an email are never grouped: two of those may well say two different things.
  // Replies to the same message that carry DIFFERENT attachments (such as a preview image and a source file, or two distinct
  // files) are not grouped either, because one request carries at most one attachment ("send the other in a request of its
  // own"); two text-only replies or two replies naming the same attachment still deduplicate so only the newest goes.
  const newest = new Map<string, HeldItem>();
  const attachmentOf = (item: OutboxItem): string => {
    if (item.kind === "notify" || item.kind === "slack" || item.kind === "reminder" || item.kind === "schedule") return "";
    if (item.image) return `image:${item.image.toLowerCase()}`;
    if (item.video) return `video:${item.video.toLowerCase()}`;
    if (item.gif) return `gif:${item.gif.toLowerCase()}`;
    const doc = docOf(item);
    return doc ? `doc:${doc.toLowerCase()}` : "";
  };
  const keyOf = (text: string): string | null => {
    const p = parseOutboxItem(text);
    if (!("item" in p)) return null;
    const att = attachmentOf(p.item);
    // v12.50: a Telegram reply to one message likewise.
    if (p.item.kind === "telegram" && p.item.reply_to) return `\u0001telegram\u0000${p.item.reply_to}\u0000${att}`;
    if (p.item.kind === "slack" && p.item.reply_to) return `\u0001slack\u0000${p.item.reply_to}\u0000${att}`;
    // v12.50: and an email to one of the operator's emails.
    if (p.item.kind === "email" && p.item.in_reply_to) return `\u0001email\u0000${p.item.in_reply_to}\u0000${att}`;
    return p.item.kind === "message" && p.item.reply_to ? `${p.item.to}\u0000${p.item.reply_to}\u0000${att}` : null;
  };
  for (const [h, text] of texts) { const k = keyOf(text); if (k) newest.set(k, h); }   // heldItems is oldest first: the last wins
  for (const h of mine) {
    const text = texts.get(h);
    if (text === undefined) continue;
    const k = keyOf(text);
    if (k && newest.get(k) !== h) { superseded.push(h.name); continue; }
    let name = h.name;
    for (let n = 2; busy(name) && n < 100; n++) {
      const next = h.name.replace(/\.json$/, `-${n}.json`);
      if (!OUTBOX_NAME_RE.test(next)) break;
      name = next;
    }
    if (busy(name)) { failed.push({ name: h.name, error: "no free name in outbox/" }); continue; }
    taken.add(name.toLowerCase());
    plan.push({ held: h, name, text });
  }
  return { plan, failed, superseded };
}

/** A held request that landed in outbox/: its held copy goes, and the task's folder with the last one. */
export function dropHeld(h: HeldItem): void {
  try { Deno.removeSync(h.abs); } catch { /* gone already */ }
  const dir = parentDir(h.abs);
  if (dir) { try { Deno.removeSync(dir); } catch { /* it holds others */ } }
}

export interface HeldRow { key: string; name: string; task: number; state: "running" | "unfinished"; bytes: number; at: number; item?: OutboxItem; error?: string; blocked?: string; image?: OutboxImageRow; video?: OutboxVideoRow; file?: OutboxFileRow; sha256?: string }

/** The held requests as OUTBOX shows them. `runningTask` is the Prop task in flight for this project, if any: its
 *  requests are "running" (sent when it ends, nothing to decide); every other task's are "unfinished" (it ended without
 *  an accepted TASK_COMPLETE, or PROMPIT stopped): the operator may approve or reject each. */
export function heldRows(
  project: string, grants: ConnectorGrants, runningTask: number | null,
  // v12.54: what reads the image a held request names (the endpoint hands in the project's own read rules).
  image?: (rel: string) => OutImage | { error: string },
  // v12.85: and the video one names (one held where the rule lets it go with its reply, since 8 December 2026), shown and
  // checked like a waiting one, never waved through.
  video?: (rel: string) => OutVideo | ListedVideo | { error: string },
  // Next version: and the recording of a GIF one names (one held where the rule lets its picture go).
  gif?: GifReader,
  // Files: and the file one names, as for a waiting one.
  file?: (rel: string) => PreparedOut | { error: string },
): HeldRow[] {
  return heldItems(project).map((h) => {
    const row: HeldRow = { key: `held/${h.task}/${h.name}`, name: h.name, task: h.task, state: runningTask === h.task ? "running" : "unfinished", bytes: h.bytes, at: h.at };
    try {
      const raw = Deno.readTextFileSync(h.abs);
      row.sha256 = sha256HexSync(raw); // v12.69 (S3), as for a waiting request
      const parsed = parseOutboxItem(raw);
      if ("item" in parsed) {
        row.item = parsed.item;
        const why = outboxGrantVerdict(parsed.item, grants);
        if (why) row.blocked = why;
        // v12.54: a held request may name an image (one the operator's rule lets go with its text). It is shown as a
        // pending one is, or said why it cannot go.
        else if (parsed.item.kind !== "notify" && (parsed.item.image || parsed.item.gif)) {
          const pic = parsed.item.gif ? gifOfRow(h.name, raw, parsed.item.gif, gif) : imageOfRow(parsed.item.image!, image);
          if ("blocked" in pic) row.blocked = pic.blocked; else row.image = pic.image;
        }
        else if (parsed.item.kind !== "notify" && parsed.item.video) {
          const clip = videoOfRow(parsed.item, video);
          if ("blocked" in clip) row.blocked = clip.blocked; else row.video = clip.video;
        }
        else if (docOf(parsed.item)) {
          const f = fileOfRow(parsed.item, file);
          if ("blocked" in f) row.blocked = f.blocked; else row.file = f.file;
        }
      } else row.error = parsed.error;
    } catch (err) { row.error = `unreadable: ${(err as Error).message}`; }
    return row;
  });
}

/** The operator's decision on a held request of a task that did not finish: the same record outboxDecide files
 *  (approved/ or rejected/, decided by the operator), written from the held copy, which is then dropped. */
export function heldDecide(
  root: string, project: string, key: string, decision: "approve" | "reject", note = "", grants: ConnectorGrants = connectorGrantsFor(null, null), runningTask: number | null = null,
  // v12.54: for a held request that names an image. Without it such a request cannot be approved.
  img?: DecideImage,
  // v12.69 (S3): the hash of the held text the page showed (heldRows' `sha256`).
  shownRequest = "",
  // v12.85: for a held request that names a video, as for one waiting in outbox/.
  video?: DecideVideo,
  // Files: for a held request that names a file, as for one waiting in outbox/.
  file?: DecideFile,
): { ok: boolean; error?: string; summary?: string } {
  const m = /^held\/(\d{1,9})\/([^/]+)$/.exec(key);
  if (!m || !OUTBOX_NAME_RE.test(m[2])) return { ok: false, error: "not a held request" };
  const task = Number(m[1]), name = m[2];
  if (runningTask === task) return { ok: false, error: "it is held until the task that wrote it ends" };
  const src = joinPath(heldTaskDir(project, task), name);
  if (!isFile(src)) return { ok: false, error: "no such held request" };
  let raw: string;
  try { raw = Deno.readTextFileSync(src); } catch (e) { return { ok: false, error: `unreadable: ${(e as Error).message}` }; }
  const parsed = parseOutboxItem(raw);
  if (decision === "approve" && "error" in parsed) return { ok: false, error: `cannot approve a malformed request: ${parsed.error}` };
  const blocked = "item" in parsed ? outboxGrantVerdict(parsed.item, grants) : null;
  if (decision === "approve" && blocked) return { ok: false, error: `cannot approve: ${blocked}` };
  const unseen = shownRequestRefusal(decision, raw, shownRequest);
  if (unseen) return { ok: false, error: unseen };
  // v12.53 refused every held request that named an image: none was ever held, so one found here had not come through
  // the door that holds them. v12.54: one IS held where the operator's rule lets a reply's image go with its text, and
  // when its task does not finish it is theirs to decide like any other held reply. The approval is the one a request
  // in outbox/ gets, by the same function (approvedPicture): the image read once more, the very bytes the page showed,
  // frozen for the courier.
  const pic = approvedPicture(decision, parsed, img, name, raw);
  if (!pic.ok) return { ok: false, error: pic.error };
  // v12.85: and its video, by the same function as a waiting request's (approvedVideo).
  const clip = approvedVideo(decision, parsed, video);
  if (!clip.ok) return { ok: false, error: clip.error };
  const doc = approvedFile(decision, parsed, file);
  if (!doc.ok) return { ok: false, error: doc.error };
  const folder = decision === "approve" ? "approved" : "rejected";
  const dstDir = safeTarget(root, `${OUTBOX_DIR}/${folder}`);
  if (!dstDir) return { ok: false, error: "the decided folder resolves outside the project" };
  try { Deno.mkdirSync(dstDir, { recursive: true }); } catch (e) { return { ok: false, error: `could not create ${folder}/: ${(e as Error).message}` }; }
  let dst = joinPath(dstDir, name);
  for (let n = 2; exists(dst) && n < 100; n++) {
    const next = name.replace(/\.json$/, `-${n}.json`);
    if (!OUTBOX_NAME_RE.test(next)) break;
    dst = joinPath(dstDir, next);
  }
  if (exists(dst)) return { ok: false, error: `no free name in ${folder}/` };
  const stamp = { decided: decision, decided_at: new Date().toISOString(), decided_by: "operator", note: note.slice(0, 500), request_sha256: sha256HexSync(raw), held_task: task };
  const record = "item" in parsed ? { ...parsed.item, ...(pic.frozen ?? {}), ...(clip.frozen ?? {}), ...(doc.frozen ?? {}), ...stamp } : { kind: "malformed", error: parsed.error, ...stamp, original: raw.slice(0, 4000) };
  try {
    writeFileAtomic(dst, JSON.stringify(record, null, 2) + "\n");
    Deno.removeSync(src);
  } catch (e) { return { ok: false, error: `could not file the decision: ${(e as Error).message}` }; }
  try { Deno.removeSync(heldTaskDir(project, task)); } catch { /* it holds others */ }
  return { ok: true, ...("item" in parsed ? { summary: outboxSummary(parsed.item) + frozenWords(pic.frozen) + frozenVideoWords(clip.frozen) + frozenFileWords(doc.frozen) } : {}) };
}
