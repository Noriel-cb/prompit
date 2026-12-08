/* PROMPIT courier — Email on Gmail (v12.50): a separate Gmail account for PROMPIT, its inbox read for the operator's
 * instructions and for support questions, and answers sent from it.
 *
 * What it does, while connectors.json has Email on:
 *   - every fourth pass (about a minute: mail is not instant, and a login every 15 seconds would be thousands a day) it
 *     reads the new mail in the account's INBOX over IMAP (imap.gmail.com:993) and sorts each message by its HEADERS:
 *       automated (Auto-Submitted other than "no", Precedence bulk/list/junk, a List-Id, an empty Return-Path, a
 *       mailer-daemon/postmaster/noreply sender): counted, never written, never answered;
 *       from one of the operator's own addresses AND authenticated by Gmail itself (the TOP Authentication-Results
 *       header is Gmail's, mx.google.com, and says dmarc=pass for the From domain): an instruction, written into this
 *       folder's email-in/, which PROMPIT routes to a Prop;
 *       anyone else, a "from you" Gmail did not authenticate included: a support question into support-in/, while
 *       support is on and within its daily intake cap; otherwise counted and left.
 *     A mailbox's backlog is never read: the first pass, and any pass after the mailbox's UIDVALIDITY changes, starts at
 *     the newest message.
 *   - every pass it sends PROMPIT's support answers from its own email-out/approved/ as replies (Re:, In-Reply-To,
 *     References, Auto-Submitted: auto-replied for an automatic one), and the Props' approved `email` requests from
 *     their outbox/approved/ (or, under the operator's rule, straight from outbox/, within the daily cap and never with
 *     a link), ONLY to the operator's own addresses, over SMTP (smtp.gmail.com:465). Each is filed as sent or failed with
 *     a receipt that names the message, never its text.
 *
 * The mailbox's app password lives only in courier.json (email_password), typed through setup.ts; PROMPIT never reads
 * it, and nothing this file reports or writes repeats it. Legacy `imap`/`smtp`/`routes` in courier.json keep working as
 * they did: while the legacy imap reads this same account the connector does not read (two readers would each take the
 * other's mail), and a Prop whose outbox a legacy route serves is left to that route.
 *
 * IMAP is read here as BYTES: a literal's {n} counts octets, and 8-bit mail decoded first would desynchronise the
 * framing (the legacy reader, retired in v12.69, decoded first). Nothing in a message is executed, followed or used as a path.
 */

import { NOTIFY_LINK_RE, SUPPORT_IN_DIR, receiptPath, stampClaim, scrubAddresses, keepsDay, newEpoch, DISCORD_CLAIM_STALE_MS, REMINDER_SEND_RE, parseReminderSend, type ReminderSend } from "./discord.ts";
import { connDeadlines, connectTimedOut, connectWithin, IMAP_LIMITS, SMTP_LIMITS, smtpSend, type Approved, type NetLimits, type SmtpConfig } from "./outbox.ts";
import { takeImages, takeFiles, fileInKind, fileInCap, type FileInExt, approvedImage, ruledImage, namesImage, base64Bytes, base64Lines, mb, IMAGE_MAX_BYTES, type FrozenImage,
  approvedVideo, namesVideo, ruledVideo, fileMime, EMAIL_VIDEO_MAX_BYTES, type FrozenVideo, approvedFile, ruledFile, namesFile, FILE_CAP_BYTES, type FrozenDoc } from "./images.ts";
import type { OfficeKind } from "./office.ts";

/** The courier's own folders: instructions in, support answers out (prompit_email.ts EMAIL_IN, EMAIL_OUT; pinned). */
export const EMAIL_IN_DIR = "email-in";
export const EMAIL_OUT_DIR = "email-out";
export const GMAIL_IMAP = { host: "imap.gmail.com", port: 993 };
export const GMAIL_SMTP = { host: "smtp.gmail.com", port: 465 };
/** The two hosts the permission line gains while Email is on (prompit_deploy.ts EMAIL_NET_HOSTS; pinned). */
export const EMAIL_NET_HOSTS = ["imap.gmail.com:993", "smtp.gmail.com:465"];
export const EMAIL_PASSWORD_PLACEHOLDER = "PASTE-THE-GMAIL-APP-PASSWORD";
/** The mailbox is read every this many passes. */
export const EMAIL_POLL_EVERY = 4;
/** At most this many new messages are read in one pass; the rest next time. */
export const EMAIL_FETCH_MAX = 20;
/** A message larger than this is not read; it is counted as too large. */
export const EMAIL_RAW_MAX = 5_000_000;
/** The longest text kept from a message, and the longest answer sent. */
export const EMAIL_TEXT_MAX = 20_000;
export const EMAIL_ANSWER_MAX = 20_000;
/** The most message references kept for replies. */
export const EMAIL_REFS_MAX = 500;
/** A send that fails for a passing reason (a 4xx, no connection) is tried again this many times, then filed as failed. */
export const EMAIL_MAX_RETRIES = 5;
/** v12.69 (S10): what an operator's mail must also be to be an instruction (instructionRefusal): at most this many a day,
 *  dated no older than this, and its Message-ID remembered this long (twice the age, so one forgotten is also too old)
 *  and at most this many of them. */
export const EMAIL_INSTRUCTIONS_PER_DAY = 100;
export const EMAIL_INSTRUCTION_MAX_AGE_MS = 7 * 86_400_000;
export const EMAIL_INSTRUCTION_FUTURE_MS = 86_400_000;
export const EMAIL_SEEN_KEEP_MS = 2 * EMAIL_INSTRUCTION_MAX_AGE_MS;
export const EMAIL_SEEN_MAX = 2000;

const EMAIL_RE = /^[^\s@<>,;"'()[\]\\]+@[^\s@<>,;"'()[\]\\]+\.[^\s@<>,;"'()[\]\\]+$/;
// deno-lint-ignore no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const FORMAT = /(?!\u200d)\p{Cf}/gu;

/* --------------------------------- settings --------------------------------- */

export interface EmailSettings {
  /** The PROMPIT account's own address: who signs in, and who mail is sent from. */
  address: string;
  /** The operator's own addresses: the only ones an instruction may come from, and the only ones a Prop may write to. */
  mine: string[];
  members: { address: string; project: string; outbox: string }[];
  default: string;
  daily_cap: number;
  auto_send: boolean;
  /** Support by email, or null: questions written per day at most, and automatic answers per day at most. */
  support: { daily_in: number; reply_daily_cap: number } | null;
  /** v12.53: the operator switched images on for Email: the images in their OWN mail are kept for the Prop, and a Prop's
   *  approved email to them may carry one. Never for a support question, whose attachments stay named and dropped. */
  images: boolean;
  /** v12.85: the operator switched videos on for Email: a Prop's email to them may carry one, attached, which goes the way
   *  the email goes (images.ts, approvedVideo and ruledVideo). Absent = off. */
  videos?: boolean;
  /** Files: the operator switched Files on for Email: a Prop's email to them may carry one file, attached, which goes the
   *  way the email goes (images.ts, approvedFile and ruledFile). Absent = off. */
  files?: boolean;
}

export function parseEmailSettings(raw: unknown): EmailSettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  if (t.enabled !== true) return null;
  const address = String(t.address ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(address)) return null;
  const mine = [...new Set((Array.isArray(t.mine) ? t.mine : []).map((x) => String(x ?? "").trim().toLowerCase()).filter((x) => EMAIL_RE.test(x) && x !== address))].slice(0, 5);
  const members: EmailSettings["members"] = [];
  for (const x of Array.isArray(t.members) ? t.members : []) {
    if (!x || typeof x !== "object") continue;
    const m = x as Record<string, unknown>;
    const a = String(m.address ?? "").trim().toLowerCase(), project = String(m.project ?? ""), outbox = String(m.outbox ?? "");
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(a) || !project || !outbox || members.some((y) => y.address === a)) continue;
    members.push({ address: a, project, outbox });
  }
  const s = t.support && typeof t.support === "object" && !Array.isArray(t.support) ? t.support as Record<string, unknown> : null;
  const num = (v: unknown, d: number, max: number) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 1 ? Math.min(max, n) : d; };
  // v12.50 hardening (B6): 30 questions and 20 automatic answers a day unless the operator sets more.
  const support = s ? { daily_in: num(s.daily_in, 30, 1000), reply_daily_cap: num(s.reply_daily_cap, 20, 500) } : null;
  if (!support && !(members.length && mine.length)) return null;
  return {
    address, mine, members: mine.length ? members : [], default: String(t.default ?? members[0]?.project ?? ""),
    daily_cap: num(t.daily_cap, 20, 200), auto_send: t.auto_send === true, support, images: t.images === true,
    videos: t.videos === true, files: t.files === true,
  };
}

/** Email's section of connectors.json, read again every pass, so switching it off applies at once (v12.75, review g5 C4:
 *  and whether connectors.json could be used at all). `usable` is false for a file that is
 *  there and cannot be read or parsed; a file that is absent, or says nothing of Email, or has it off, is usable (Email is off). */
export function emailSettingsRead(connectorsPath: string): { settings: EmailSettings | null; usable: boolean } {
  let text: string;
  try { text = Deno.readTextFileSync(connectorsPath); }
  catch (e) { return { settings: null, usable: e instanceof Deno.errors.NotFound }; }
  try {
    const o = JSON.parse(text);
    return { settings: parseEmailSettings(o && typeof o === "object" ? (o as Record<string, unknown>).email : null), usable: true };
  } catch { return { settings: null, usable: false }; }
}

/** courier.json's app password, spaces taken out (Google shows it in four groups), or "" when absent or the placeholder. */
export function emailPasswordFrom(raw: unknown): string {
  const t = String(raw ?? "").replace(/\s+/g, "");
  return t && !/^PASTE-/i.test(t) ? t : "";
}

/** The same, read again from courier.json's text, or null when the file will not parse. */
export function emailPasswordFromText(text: string | null): string | null {
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    return emailPasswordFrom(raw && typeof raw === "object" ? raw.email_password : undefined);
  } catch { return null; }
}

/** An `email` request (prompit_outbox.ts EmailItem): this file sends it only for a Prop of the connector. */
export function isEmailKind(raw: string): boolean {
  try { const o = JSON.parse(raw); return !!o && typeof o === "object" && o.kind === "email"; } catch { return false; }
}

/* ------------------------------ reading a message ------------------------------ */

const latin1 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };

function indexOfBytes(b: Uint8Array, pat: number[], from = 0): number {
  outer: for (let i = from; i <= b.length - pat.length; i++) {
    for (let k = 0; k < pat.length; k++) if (b[i + k] !== pat[k]) continue outer;
    return i;
  }
  return -1;
}

/** A charset label as a TextDecoder knows it, or utf-8. */
function decoderFor(charset: string): TextDecoder {
  try { return new TextDecoder(charset.trim().replace(/^["']|["']$/g, "") || "utf-8"); } catch { return new TextDecoder("utf-8"); }
}

/** RFC 2047 encoded words (=?charset?B|Q?...?=), adjacent ones joined, in any charset TextDecoder knows. */
export function decodeWords(v: string): string {
  const joined = v.replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?[^?]+\?[BbQq]\?)/g, "$1");
  return joined.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, cs: string, kind: string, data: string) => {
    try {
      const bytes = kind.toUpperCase() === "B"
        ? Uint8Array.from(atob(data.replace(/\s+/g, "")), (c) => c.charCodeAt(0))
        : Uint8Array.from(data.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))), (c) => c.charCodeAt(0));
      return decoderFor(cs.split("*")[0]).decode(bytes);
    } catch { return data; }
  }).replace(/\s+/g, " ").trim();
}

/** The headers, unfolded, in order, top first: [lower-cased name, value]. Header bytes are read as UTF-8 (plain ASCII
 *  reads the same; a header sent raw in UTF-8 reads right). */
export function headerList(head: Uint8Array): [string, string][] {
  // v12.50 hardening (A1): at most HEADERS_READ_MAX of the block, HEADERS_MAX headers, each value cut to HEADER_VALUE_MAX,
  // so no pattern below ever runs over an attacker's megabytes.
  const text = new TextDecoder().decode(head.subarray(0, HEADERS_READ_MAX)).replace(/\r?\n[ \t]+/g, " ");
  const out: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    if (out.length >= HEADERS_MAX) break;
    const m = /^([!-9;-~]+):[ \t]*(.*)$/.exec(line);
    if (m) out.push([m[1].toLowerCase(), m[2].slice(0, HEADER_VALUE_MAX)]);
  }
  return out;
}

/** The most of a header block read, the most headers kept, and the longest value kept (v12.50 hardening, A1). */
export const HEADERS_READ_MAX = 256 * 1024;
export const HEADERS_MAX = 1000;
export const HEADER_VALUE_MAX = 16 * 1024;

/** The address inside "Name <addr>" or a bare address, lower-cased; "" when there is none. */
export function addressIn(v: string): string {
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(v);
  // A comment in brackets, matched without rescanning (v12.50 hardening, A1).
  const a = (m ? m[1] : v.replace(/\([^()]*\)/g, "")).trim().toLowerCase();
  return EMAIL_RE.test(a) ? a : "";
}

/** v12.69 (S10): every address in an address list (To, Cc), lower-cased, at most 100. A quoted display name is never
 *  read as an address, so its own commas and brackets (`"Team <x@a.co>, more" <bot@…>`) neither split the list nor
 *  stand in for the address; nor does a comma in a (comment) or between angle brackets split it. A part with no address
 *  in it (a group's name, "undisclosed-recipients:;") gives none. */
export function addressesIn(v: string): string[] {
  const out: string[] = [];
  let part = "", quoted = false, escaped = false, angle = false, comment = 0;
  const take = () => { const a = addressIn(part); if (a && out.length < 100) out.push(a); part = ""; };
  for (const c of v.slice(0, HEADER_VALUE_MAX)) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"' && !angle) { quoted = true; continue; }
    if (c === "(") comment++;
    else if (c === ")" && comment > 0) comment--;
    else if (c === "<" && !comment) angle = true;
    else if (c === ">" && !comment) angle = false;
    if (c === "," && !angle && !comment) take(); else part += c;
  }
  take();
  return out;
}

/** v12.69 (S10): the mailbox an address delivers to, for comparing two. Gmail ignores the dots in its own addresses,
 *  everything after a "+", and googlemail.com for gmail.com; any other domain's address is compared as written. */
export function mailboxKey(a: string): string {
  const at = a.lastIndexOf("@");
  if (at < 1) return a;
  let local = a.slice(0, at), dom = a.slice(at + 1);
  if (dom === "googlemail.com") dom = "gmail.com";
  if (dom === "gmail.com") local = local.split("+")[0].replace(/\./g, "");
  return local + "@" + dom;
}

/** The display name of "Name <addr>", decoded, or "". */
export function nameIn(v: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*</.exec(decodeWords(v));
  return (m ? m[1] : "").replace(CONTROL, " ").replace(FORMAT, "").trim().slice(0, 64);
}

/** An Authentication-Results value with its comments and quoted strings taken out (v12.69, S22). RFC 8601 lets a comment
 *  stand anywhere, Gmail writes the envelope sender into one ("domain of ... designates"), and an address is the sender's
 *  to choose, so text such as "dmarc=pass header.from=..." could sit in Gmail's own header ahead of Gmail's verdict, and
 *  the first match won. Nested comments and backslash escapes are followed; a comment becomes a space and a quoted string
 *  an empty one; a comment or a string that never closes takes the rest with it. Pure. */
export function authResultsPlain(v: string): string {
  let out = "", depth = 0, quoted = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === "\\" && (depth > 0 || quoted)) { i++; continue; }
    if (quoted) { if (c === "\"") { quoted = false; out += "\""; } continue; }
    if (depth > 0) { if (c === "(") depth++; else if (c === ")") depth--; continue; }
    if (c === "(") { depth = 1; out += " "; continue; }
    if (c === "\"") { quoted = true; out += "\""; continue; }
    out += c;
  }
  return out;
}

type GmailResult = { method: string; result: string; props: Map<string, string> };

/** Gmail's own results read strictly (v12.69, S22), or null: when the top Authentication-Results is not mx.google.com's,
 *  or when anything in it is out of shape. Comments and quoted strings out (authResultsPlain), one result per ";", each
 *  "method=result" followed only by "ptype.property=value" or "reason=value"; no property twice in one result; no method
 *  twice except dkim (a message may carry several signatures); smtp properties only on spf, and only header ones on
 *  dkim, header or policy ones on dmarc. Text that escaped a comment or an address, the one way a sender could write
 *  into this header, leaves a stray word, a doubled result, or a property where it does not belong, and then nothing in
 *  the header proves anything. Out of shape only ever means unproven: held for the operator, never dropped. Pure.
 *  Exported for the tests: the rule against a property twice cannot be seen through the two verdicts, where the old
 *  reading takes a doubled property's first value and this one its last, and both must name the sender's domain. */
export function gmailResults(headers: [string, string][]): GmailResult[] | null {
  const first = headers.find(([n]) => n === "authentication-results");
  if (!first) return null;
  const parts = authResultsPlain(first[1]).split(";").map((p) => p.trim());
  if (/^(\S+)/.exec(parts[0] ?? "")?.[1]?.toLowerCase() !== "mx.google.com") return null;
  const out: GmailResult[] = [];
  const methods = new Set<string>();
  for (const p of parts.slice(1)) {
    if (!p) continue;
    const [head, ...rest] = p.split(/\s+/);
    const m = /^([a-z0-9-]+)=([a-z]+)$/i.exec(head);
    if (!m) return null;
    const method = m[1].toLowerCase();
    if (method !== "dkim" && methods.has(method)) return null;
    methods.add(method);
    const props = new Map<string, string>();
    for (const t of rest) {
      const pm = /^(?:([a-z0-9-]+)\.([a-z0-9_-]+)|reason)=(\S+)$/i.exec(t);
      if (!pm) return null;
      const ptype = (pm[1] ?? "reason").toLowerCase();
      const name = pm[1] ? ptype + "." + pm[2].toLowerCase() : "reason";
      if (props.has(name)) return null;
      if (ptype !== "reason") {
        if ((ptype === "smtp") !== (method === "spf")) return null;
        if (method === "dkim" && ptype !== "header") return null;
        if (method === "dmarc" && ptype !== "header" && ptype !== "policy") return null;
      }
      props.set(name, pm[3].toLowerCase());
    }
    out.push({ method, result: m[2].toLowerCase(), props });
  }
  return out;
}

/** The reading before v12.69, kept whole (S22): on the raw value, the first match wins. Every proof needs it AND the
 *  strict reading (gmailResults) to agree, so the strict one can only ever prove less than before, never more. Pure. */
function looseReading(v: string): { dmarcPass: boolean; dmarcFrom: string; dkimSigner: string; spfDomain: string } | null {
  if (/^\s*([^;\s]+)/.exec(v)?.[1]?.toLowerCase() !== "mx.google.com") return null;
  const m = /(?:^|[;\s])dmarc=(\w+)([^;]*)/i.exec(v);
  const dkim = /(?:^|[;\s])dkim=pass([^;]*)/i.exec(v);
  const d = dkim ? /header\.(?:d=([^\s;)]+)|i=@?([^\s;)]+))/i.exec(dkim[1]) : null;
  const spf = /(?:^|[;\s])spf=pass([^;]*)/i.exec(v);
  const mf = spf ? /smtp\.mailfrom=([^\s;)]+)/i.exec(spf[1])?.[1]?.toLowerCase() ?? "" : "";
  return {
    dmarcPass: !!m && m[1].toLowerCase() === "pass",
    dmarcFrom: (m ? /header\.from=([^\s;)]+)/i.exec(m[2])?.[1] : undefined)?.toLowerCase() ?? "",
    dkimSigner: (d?.[1] ?? d?.[2] ?? "").toLowerCase().replace(/^.*@/, ""),
    spfDomain: spf ? (mf.includes("@") ? mf.split("@")[1] : mf) : "",
  };
}

/** Gmail's own verdict: the TOP Authentication-Results header is mx.google.com's, and it says dmarc=pass for the From
 *  domain. A header the sender wrote sits BELOW Gmail's, so only the first one is read; one from anyone else, or one that
 *  names another domain, is not Gmail's word on this message. v12.69 (S22): read the old way and strictly, and both
 *  must agree (looseReading, gmailResults). */
export function gmailDmarcPass(headers: [string, string][], from: string): boolean {
  const first = headers.find(([n]) => n === "authentication-results");
  const domain = from.split("@")[1] ?? "";
  const loose = first ? looseReading(first[1]) : null;
  if (!domain || !loose || !loose.dmarcPass || loose.dmarcFrom !== domain) return false;
  const dmarc = gmailResults(headers)?.find((r) => r.method === "dmarc");
  return !!dmarc && dmarc.result === "pass" && dmarc.props.get("header.from") === domain;
}

/** Whether Gmail itself proved the sender's DOMAIN (v12.50 hardening, B6): its own top Authentication-Results says
 *  dmarc=pass for the From domain, or dkim=pass signed by that domain, or spf=pass for an envelope sender of that domain.
 *  Only a proven sender's question is answered by itself: an answer to a forged From would go to someone who never asked.
 *  Exact domains only (a subdomain is not proof): an unproven question is held for the operator, never dropped.
 *  v12.69 (S22): each proof read the old way and strictly, and both must agree (looseReading, gmailResults). */
export function gmailSenderProven(headers: [string, string][], from: string): boolean {
  if (gmailDmarcPass(headers, from)) return true;
  const first = headers.find(([n]) => n === "authentication-results");
  const domain = from.split("@")[1] ?? "";
  const loose = first ? looseReading(first[1]) : null;
  if (!domain || !loose) return false;
  const results = gmailResults(headers);
  if (!results) return false;
  if (loose.dkimSigner === domain) {
    const dk = results.find((r) => r.method === "dkim" && r.result === "pass");
    const signer = (dk?.props.get("header.d") ?? dk?.props.get("header.i") ?? "").replace(/^.*@/, "");
    if (signer === domain) return true;
  }
  if (loose.spfDomain === domain) {
    const sp = results.find((r) => r.method === "spf");
    const mf = sp?.result === "pass" ? sp.props.get("smtp.mailfrom") ?? "" : "";
    if ((mf.includes("@") ? mf.split("@")[1] : mf) === domain) return true;
  }
  return false;
}

/** Why a message is a machine's, never answered, or null. */
export function automatedWhy(headers: [string, string][], from: string): string | null {
  const h = (n: string) => headers.find(([k]) => k === n)?.[1]?.trim() ?? null;
  const as = h("auto-submitted");
  if (as !== null && as.toLowerCase().split(/[;\s]/)[0] !== "no") return "Auto-Submitted";
  const prec = h("precedence");
  if (prec && /^(bulk|list|junk|auto_reply)$/i.test(prec)) return `Precedence ${prec.toLowerCase()}`;
  if (h("list-id") !== null) return "a mailing list (List-Id)";
  if (h("x-autoreply") !== null || h("x-autorespond") !== null) return "an auto-reply";
  const rp = h("return-path");
  if (rp !== null && /^<\s*>$/.test(rp)) return "a bounce (empty Return-Path)";
  const local = from.split("@")[0] ?? "";
  if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?)$/i.test(local)) return `a ${local.toLowerCase()} sender`;
  return null;
}

/** The most HTML read from one message (v12.50 hardening, A1): an instruction or a question never needs more, and nothing
 *  past it is scanned at all. */
export const HTML_READ_MAX = 256 * 1024;

/** The value of one attribute in a tag's text, by name, read left to right once: quoted, single-quoted or bare. "" when
 *  absent. Linear in the tag's length. */
function attrOf(tag: string, name: string): string {
  const low = tag.toLowerCase();
  const ws = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
  for (let k = low.indexOf(name); k >= 0; k = low.indexOf(name, k + name.length)) {
    if (k > 0 && !ws(low[k - 1])) continue;
    let j = k + name.length;
    while (j < tag.length && ws(tag[j])) j++;
    if (tag[j] !== "=") continue;
    j++;
    while (j < tag.length && ws(tag[j])) j++;
    const q = tag[j];
    if (q === "\"" || q === "'") { const e = tag.indexOf(q, j + 1); return tag.slice(j + 1, e < 0 ? tag.length : e); }
    let e = j;
    while (e < tag.length && !ws(tag[e]) && tag[e] !== ">") e++;
    return tag.slice(j, e);
  }
  return "";
}

/** HTML as plain text: script and style dropped, line breaks kept, a link kept as "text (address)" and never followed,
 *  tags stripped, entities decoded. v12.50 hardening (A1): ONE left-to-right scan, never a pattern that rescans the rest
 *  of the text from each tag, over at most HTML_READ_MAX characters, said when cut. The patterns this replaced took 48 s
 *  on 875 KB of unclosed links (measured on 9 October 2026); any time spent here is the courier's, and the courier is
 *  what sends the alerts. */
export function htmlToText(html: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", copy: "©", reg: "®", hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·", euro: "€" };
  const ent = (t: string) => t.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n < 0x110000 && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
    }
    return named[e.toLowerCase()] ?? m;
  });
  const cut = html.length > HTML_READ_MAX;
  const src = cut ? html.slice(0, HTML_READ_MAX) : html;
  const low = src.toLowerCase();
  const out: string[] = [];
  let link: { href: string; at: number } | null = null;
  const BREAKS = new Set(["br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table"]);
  const SKIP = new Set(["script", "style", "head", "title"]);
  const closeLink = () => {
    if (!link) return;
    const label = out.splice(link.at).join("").trim();
    const href = ent(link.href).trim();
    out.push(/^(https?:|mailto:)/i.test(href) && ent(label) !== href.replace(/^mailto:/i, "") ? `${label} (${href})` : label);
    link = null;
  };
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) { out.push(src.slice(i)); break; }
    if (lt > i) out.push(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const e = src.indexOf("-->", lt + 4);
      out.push(" ");
      i = e < 0 ? src.length : e + 3;
      continue;
    }
    const gt = src.indexOf(">", lt + 1);
    // No ">" anywhere after this "<": nothing after it is a tag, so the rest is text.
    if (gt < 0) { out.push(src.slice(lt)); break; }
    i = gt + 1;
    const tag = src.slice(lt + 1, gt);
    let k = 0;
    while (k < tag.length && (tag[k] === " " || tag[k] === "\t" || tag[k] === "\n" || tag[k] === "\r")) k++;
    const close = tag[k] === "/";
    if (close) k++;
    let e = k;
    while (e < tag.length && /[A-Za-z0-9]/.test(tag[e])) e++;
    const name = tag.slice(k, e).toLowerCase();
    if (!name || !/^[a-z]/.test(name)) continue;   // a declaration, a stray "<": dropped as before
    if (!close && SKIP.has(name)) {
      // Skipped to its own closing tag, searched once from here; with none, to the end.
      const c = low.indexOf("</" + name, i);
      const g = c < 0 ? -1 : src.indexOf(">", c);
      out.push(" ");
      i = g < 0 ? src.length : g + 1;
      continue;
    }
    if (name === "a") {
      if (close) { closeLink(); continue; }
      closeLink();
      link = { href: attrOf(tag, "href"), at: out.length };
      continue;
    }
    if (name === "li" && !close) { out.push("\n• "); continue; }
    if (BREAKS.has(name) && (close || name === "br")) out.push("\n");
  }
  closeLink();
  let t = ent(out.join("")).replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (cut) t += "\n\n[the rest of this message's HTML was not read]";
  return t;
}

/** A part's body bytes, transfer-decoded. */
function transferDecode(body: Uint8Array, cte: string): Uint8Array {
  const enc = cte.trim().toLowerCase();
  if (enc === "base64") {
    try { return Uint8Array.from(atob(latin1(body).replace(/[^A-Za-z0-9+/=]/g, "")), (c) => c.charCodeAt(0)); } catch { return body; }
  }
  if (enc === "quoted-printable") {
    const s = latin1(body).replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
    return Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
  }
  return body;
}

const param = (v: string, name: string) => {
  const m = new RegExp(`(?:^|;)\\s*${name}\\*?=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i").exec(v);
  const raw = m ? (m[1] ?? m[2] ?? "") : "";
  // RFC 2231 charset''value
  const ext = /^([^']*)'[^']*'(.*)$/.exec(raw);
  if (ext) { try { return decoderFor(ext[1] || "utf-8").decode(Uint8Array.from(decodeURIComponent(ext[2]).split("").map((c) => c.charCodeAt(0)))); } catch { return ext[2]; } }
  return decodeWords(raw);
};

/** An image part of a message (v12.53): the `omitted` line it was given, and its bytes when asked for (null when they are
 *  not base64 as mail writes an attachment, or would be larger than an image may be; decided before anything is decoded).
 *  Nothing is decoded unless the courier takes the image: only from the operator's own mail, with images on. */
export interface MailImage { note: string; get: () => Uint8Array | null }
/** At most this many image parts are listed for one message (four are taken; the rest are said). */
export const MAIL_IMAGES_LISTED = 8;

/** Whether a part is offered as an image: by the type its sender gave it, or by its name. What it IS is decided by its
 *  bytes, by whoever takes it. */
function looksLikeImage(type: string, filename: string): boolean {
  return /^image\/(png|jpe?g|gif|webp)$/.test(type) || /\.(png|jpe?g|gif|webp)$/i.test(filename);
}

/** Files in: a text attachment of a message: the `omitted` line it was given, which of the four its name says, and its
 *  bytes when asked for, or why not. Kept only when the part names UTF-8 or US-ASCII as its charset, or none; transfer-
 *  decoded as mail writes a file (base64 within the cap, decided before decoding; quoted-printable; or as it is). Nothing
 *  is decoded unless the courier takes it: only from the operator's own mail, with Files on. A .docx or .pptx (`office`)
 *  is decoded the same way up to its own cap, whatever character set the part names, and only its words are kept. */
export interface MailFile { note: string; ext: FileInExt; office?: OfficeKind; get: () => { bytes: Uint8Array } | { error: string } }
/** At most this many text parts are listed for one message (four are taken; the rest are said). */
export const MAIL_FILES_LISTED = 8;

function mailFile(note: string, kind: { ext: FileInExt; office?: OfficeKind }, body: Uint8Array, cte: string, charset: string): MailFile {
  // A Word or PowerPoint file is read for its words (images.ts takeFiles), up to its own cap; a character set is the text's.
  const cap = fileInCap(kind);
  return {
    note, ...kind,
    get: () => {
      const cs = charset.trim().replace(/^["']|["']$/g, "").toLowerCase();
      if (!kind.office && cs && cs !== "utf-8" && cs !== "utf8" && cs !== "us-ascii") return { error: `its character set is ${cs.replace(/[^a-z0-9._-]/g, "_").slice(0, 30)}, not UTF-8` };
      const enc = cte.trim().toLowerCase();
      const too = { error: `it is larger than ${mb(cap)}, or not encoded the way mail encodes a file` };
      // An empty file is written as no base64 at all: its own bytes (none), so the note says it is empty.
      if (enc === "base64") { const t = latin1(body); if (!t.trim()) return { bytes: new Uint8Array(0) }; const b = base64Bytes(t, cap); return b ? { bytes: b } : too; }
      if (enc === "quoted-printable") {
        // Decoded is never longer than written, so a body within three times the cap is all that is decoded.
        if (body.length > cap * 3 + 4096) return too;
        const b = transferDecode(body, cte);
        return b.length > cap ? too : { bytes: b };
      }
      if (enc === "7bit" || enc === "8bit" || enc === "binary" || enc === "") return body.length > cap ? too : { bytes: body.slice() };
      return too;
    },
  };
}

function mailImage(note: string, body: Uint8Array, cte: string): MailImage {
  return {
    note,
    get: () => {
      const enc = cte.trim().toLowerCase();
      if (enc === "base64") return base64Bytes(latin1(body), IMAGE_MAX_BYTES);
      if (enc === "quoted-printable") return null;
      return body.length > IMAGE_MAX_BYTES ? null : body;
    },
  };
}

/** The text of a message: its text/plain parts, or, with none, its HTML as text; attachments named and dropped. v12.53:
 *  the parts offered as images are listed too (`images`), still named in `omitted` exactly as before: what a caller does
 *  not take stays said as omitted. */
export function messageText(raw: Uint8Array, depth = 0): { text: string; html: boolean; omitted: string[]; images: MailImage[]; files: MailFile[] } {
  const noHead = raw[0] === 13 && raw[1] === 10 ? 2 : raw[0] === 10 ? 1 : 0;
  const sep = noHead ? -1 : indexOfBytes(raw, [13, 10, 13, 10]);
  const sepLf = noHead || sep >= 0 ? -1 : indexOfBytes(raw, [10, 10]);
  const headEnd = noHead ? 0 : sep >= 0 ? sep : sepLf >= 0 ? sepLf : raw.length;
  const bodyStart = noHead ? noHead : sep >= 0 ? sep + 4 : sepLf >= 0 ? sepLf + 2 : raw.length;
  const hs = headerList(raw.subarray(0, headEnd));
  const h = (n: string) => hs.find(([k]) => k === n)?.[1] ?? "";
  const ct = h("content-type") || "text/plain";
  const type = ct.split(";")[0].trim().toLowerCase();
  const cte = h("content-transfer-encoding") || "7bit";
  const disp = h("content-disposition");
  const filename = param(disp, "filename") || param(ct, "name");
  const body = raw.subarray(bodyStart);
  if (/^attachment/i.test(disp.trim()) || (filename && !type.startsWith("multipart/"))) {
    const note = `attachment omitted: ${filename.slice(0, 120) || "(no name)"}`;
    const isImage = !type.startsWith("multipart/") && looksLikeImage(type, filename);
    const kind = !type.startsWith("multipart/") && !isImage ? fileInKind(filename) : null;
    return { text: "", html: false, omitted: [note], images: isImage ? [mailImage(note, body, cte)] : [], files: kind ? [mailFile(note, kind, body, cte, param(ct, "charset"))] : [] };
  }
  if (type.startsWith("multipart/") && depth < 6) {
    const boundary = param(ct, "boundary");
    // Printable ASCII, at most 200 characters (RFC 2046 says 70; some mailers write longer). Anything else is not searched for (v12.50 hardening, A1).
    if (!boundary || boundary.length > 200 || !/^[\x20-\x7e]+$/.test(boundary)) return { text: "", html: false, omitted: ["a multipart part with an unusable boundary omitted"], images: [], files: [] };
    // Searched in the body read as Latin-1, where a character is a byte: the engine's own search, never a byte-by-byte rescan.
    const marker = "--" + boundary;
    const bt = latin1(body);
    const parts: Uint8Array[] = [];
    let at = bt.indexOf(marker);
    while (at >= 0 && parts.length < 50) {
      let start = at + marker.length;
      if (bt.charCodeAt(start) === 45 && bt.charCodeAt(start + 1) === 45) break;   // "--" closes
      while (start < bt.length && (bt.charCodeAt(start) === 32 || bt.charCodeAt(start) === 9)) start++;
      if (bt.charCodeAt(start) === 13) start++;
      if (bt.charCodeAt(start) === 10) start++;
      const next = bt.indexOf(marker, start);
      let end = next < 0 ? bt.length : next;
      if (end > start && bt.charCodeAt(end - 1) === 10) end--;
      if (end > start && bt.charCodeAt(end - 1) === 13) end--;
      parts.push(body.subarray(start, end));
      at = next;
    }
    const sub = parts.map((p) => messageText(p, depth + 1));
    const omitted = sub.flatMap((x) => x.omitted);
    const images = sub.flatMap((x) => x.images).slice(0, MAIL_IMAGES_LISTED);
    const files = sub.flatMap((x) => x.files).slice(0, MAIL_FILES_LISTED);
    const plain = sub.filter((x) => x.text && !x.html).map((x) => x.text);
    if (plain.length && type === "multipart/alternative") return { text: plain[0], html: false, omitted, images, files };
    if (plain.length) return { text: plain.join("\n\n"), html: false, omitted, images, files };
    const html = sub.filter((x) => x.text && x.html).map((x) => x.text);
    return { text: html.join("\n\n"), html: html.length > 0, omitted, images, files };
  }
  if (type === "text/plain" || type === "text" || !/^[a-z]+\//.test(type)) {
    return { text: decoderFor(param(ct, "charset") || "utf-8").decode(transferDecode(body, cte)), html: false, omitted: [], images: [], files: [] };
  }
  if (type === "text/html") {
    return { text: htmlToText(decoderFor(param(ct, "charset") || "utf-8").decode(transferDecode(body, cte))), html: true, omitted: [], images: [], files: [] };
  }
  const note = `${type} omitted`;
  return { text: "", html: false, omitted: [note], images: looksLikeImage(type, "") ? [mailImage(note, body, cte)] : [], files: [] };
}

export interface ParsedMail {
  from: string; from_name: string; subject: string; message_id: string; references: string; date: string;
  /** v12.69 (S10): the addresses in the To header, and how many To headers there were (RFC 5322 allows one). */
  to: string[]; to_headers: number;
  /** dmarc=pass by Gmail for the From domain: required for an instruction. */
  authenticated: boolean;
  /** Gmail proved the From domain in any way (gmailSenderProven): required for an automatic support answer. */
  proven: boolean;
  automated: string | null; text: string; html: boolean; omitted: string[];
  /** v12.53: the parts offered as images, each still named in `omitted`. */
  images: MailImage[];
  /** Files in: the parts offered as text files, each still named in `omitted`. */
  files: MailFile[];
}

/** One message, as the courier sorts it. Pure. */
export function parseMail(raw: Uint8Array): ParsedMail {
  const sep = indexOfBytes(raw, [13, 10, 13, 10]);
  const headEnd = sep >= 0 ? sep : (() => { const l = indexOfBytes(raw, [10, 10]); return l >= 0 ? l : raw.length; })();
  const hs = headerList(raw.subarray(0, headEnd));
  const h = (n: string) => hs.find(([k]) => k === n)?.[1] ?? "";
  // A From longer than any real one is cut before it is read (v12.50 hardening, A1).
  const fromV = h("from").slice(0, 2048);
  const from = addressIn(fromV);
  const mid = (/<[^<>\s]{1,250}>/.exec(h("message-id"))?.[0] ?? "");
  const refs = (h("references").match(/<[^<>\s]{1,250}>/g) ?? []).slice(-10).join(" ");
  const inReply = /<[^<>\s]{1,250}>/.exec(h("in-reply-to"))?.[0] ?? "";
  const body = messageText(raw);
  const clean = (s: string) => s.replace(/\r\n?/g, "\n").replace(CONTROL, " ").replace(FORMAT, "");
  return {
    from, from_name: nameIn(fromV), subject: clean(decodeWords(h("subject"))).replace(/\n/g, " ").slice(0, 300),
    message_id: mid, references: (refs || inReply), date: clean(h("date")).slice(0, 80),
    to: addressesIn(hs.filter(([k]) => k === "to").map(([, v]) => v).join(",")), to_headers: hs.filter(([k]) => k === "to").length,
    authenticated: !!from && gmailDmarcPass(hs, from), proven: !!from && gmailSenderProven(hs, from), automated: automatedWhy(hs, from),
    text: clean(body.text).trim(), html: body.html, omitted: body.omitted.slice(0, 20), images: body.images, files: body.files,
  };
}

/* ------------------------------------- IMAP ------------------------------------- */

export interface ImapAccount { host: string; port: number; user: string; pass: string; insecure_plain_tcp?: boolean }

/** New mail since `next_uid` in INBOX, framed by BYTES: a literal's {n} octets are taken as they come, never decoded first
 *  and never searched for a terminator. With no place yet, or the mailbox's UIDVALIDITY changed, it only notes where the
 *  newest message is, so a backlog is never read. Each message fetched is marked seen. */
export async function imapFetch(acct: ImapAccount, from: { uidvalidity: string | null; next_uid: number }, max = EMAIL_FETCH_MAX, limits: NetLimits = IMAP_LIMITS):
  Promise<{ uidvalidity: string; next_uid: number; messages: { uid: number; raw: Uint8Array }[]; started?: boolean; too_large: number } | { error: string; auth?: boolean }> {
  let conn: Deno.Conn;
  try {
    // v12.50 hardening (A2): within IMAP_LIMITS, as every other connection the courier makes.
    conn = await connectWithin(() => acct.insecure_plain_tcp ? Deno.connect({ hostname: acct.host, port: acct.port }) : Deno.connectTls({ hostname: acct.host, port: acct.port }), limits.connectMs);
  } catch (e) {
    return { error: connectTimedOut(e) ? `timed out: the mailbox did not open a connection within ${Math.round(limits.connectMs / 1000)} s` : `could not reach the mailbox (${e instanceof Error ? e.name : "error"})` };
  }
  const dl = connDeadlines(conn, limits, "the mailbox");
  const began = Date.now();
  const enc = new TextEncoder();
  // What has arrived and not been taken yet: store[0..len), grown by doubling.
  let store = new Uint8Array(65536), len = 0;
  const chunk = new Uint8Array(65536);
  const more = async () => {
    const n = await conn.read(chunk);
    if (n === null) throw new Error("the mailbox closed the connection");
    dl.step();
    if (len + n > store.length) { const g = new Uint8Array(Math.max(len + n, store.length * 2)); g.set(store.subarray(0, len)); store = g; }
    store.set(chunk.subarray(0, n), len);
    len += n;
  };
  /** One response up to its tagged completion: the lines outside literals as text, and each literal's bytes. A line
   *  ending in {n} is followed by exactly n octets, taken as they are; the line goes on after them. */
  const response = async (tag: string | null): Promise<{ lines: string[]; literals: Uint8Array[] }> => {
    const lines: string[] = [], literals: Uint8Array[] = [];
    let i = 0, scanned = 0, total = 0;
    for (;;) {
      const nl = indexOfBytes(store.subarray(0, len), [13, 10], Math.max(i, scanned));
      if (nl < 0) { scanned = Math.max(i, len - 1); await more(); continue; }
      const line = latin1(store.subarray(i, nl));
      const lit = /\{(\d{1,10})\}$/.exec(line);
      if (lit) {
        const n = Number(lit[1]);
        total += n;
        if (total > EMAIL_RAW_MAX * (max + 1)) throw new Error("a response far larger than any message");
        while (len < nl + 2 + n) await more();
        lines.push(line);
        literals.push(store.slice(nl + 2, nl + 2 + n));
        i = scanned = nl + 2 + n;
        continue;
      }
      lines.push(line);
      i = scanned = nl + 2;
      if (tag === null ? /^\* (OK|PREAUTH|BYE)/.test(line) : line.startsWith(tag + " ")) {
        store.copyWithin(0, i, len);
        len -= i;
        return { lines, literals };
      }
    }
  };
  let n = 0;
  const cmd = async (text: string, secret = false): Promise<{ lines: string[]; literals: Uint8Array[] }> => {
    dl.step();
    const tag = `E${String(++n).padStart(3, "0")}`;
    await conn.write(enc.encode(`${tag} ${text}\r\n`));
    const r = await response(tag);
    const done = r.lines[r.lines.length - 1] ?? "";
    if (!done.startsWith(`${tag} OK`)) {
      const said = done.slice(tag.length + 1).replace(/^(NO|BAD)\s*/, "").slice(0, 160);
      const e = new Error(secret ? `sign-in refused: ${said}` : `${text.split(" ").slice(0, 2).join(" ")}: ${said}`);
      (e as Error & { auth?: boolean }).auth = secret;
      throw e;
    }
    return r;
  };
  try {
    dl.step();
    const greet = await response(null);
    if (!/^\* (OK|PREAUTH)/.test(greet.lines[greet.lines.length - 1] ?? "")) throw new Error("no IMAP greeting");
    const q = (s: string) => `"${s.replace(/(["\\])/g, "\\$1")}"`;
    await cmd(`LOGIN ${q(acct.user)} ${q(acct.pass)}`, true);
    const sel = await cmd("SELECT INBOX");
    const uidvalidity = /\[UIDVALIDITY (\d+)\]/i.exec(sel.lines.join("\n"))?.[1] ?? "";
    const uidnext = Number(/\[UIDNEXT (\d+)\]/i.exec(sel.lines.join("\n"))?.[1] ?? "0");
    if (!uidvalidity) throw new Error("the mailbox did not say its UIDVALIDITY");
    if (from.uidvalidity !== uidvalidity || from.next_uid <= 0) {
      let next = uidnext;
      if (!next) {
        // No UIDNEXT: the newest message's UID, plus one.
        const s = await cmd("UID SEARCH ALL");
        const all = (/^\* SEARCH([ \d]*)/m.exec(s.lines.join("\n"))?.[1] ?? "").trim().split(/\s+/).filter(Boolean).map(Number);
        next = all.reduce((m, u) => (Number.isSafeInteger(u) && u > m ? u : m), 0) + 1;
      }
      try { await cmd("LOGOUT"); } catch { /* polite */ }
      return { uidvalidity, next_uid: next, messages: [], started: true, too_large: 0 };
    }
    const s = await cmd(`UID SEARCH UID ${from.next_uid}:*`);
    // "n:*" also names the newest message when its UID is below n: only UIDs at or above n are new.
    const uids = (/^\* SEARCH([ \d]*)/m.exec(s.lines.join("\n"))?.[1] ?? "").trim().split(/\s+/).filter(Boolean).map(Number)
      .filter((u) => Number.isSafeInteger(u) && u >= from.next_uid).sort((a, b) => a - b).slice(0, max);
    const messages: { uid: number; raw: Uint8Array }[] = [];
    let next = from.next_uid, tooLarge = 0;
    for (const uid of uids) {
      if (next > from.next_uid && Date.now() - began > limits.sessionMs / 2) break;
      const size = await cmd(`UID FETCH ${uid} (RFC822.SIZE)`);
      const bytes = Number(/RFC822\.SIZE (\d+)/i.exec(size.lines.join("\n"))?.[1] ?? "0");
      if (bytes > EMAIL_RAW_MAX) { tooLarge++; await cmd(`UID STORE ${uid} +FLAGS (\\Seen)`); next = uid + 1; continue; }
      const r = await cmd(`UID FETCH ${uid} (BODY.PEEK[])`);
      if (r.literals.length) messages.push({ uid, raw: r.literals[0] });
      await cmd(`UID STORE ${uid} +FLAGS (\\Seen)`);
      next = uid + 1;
    }
    try { await cmd("LOGOUT"); } catch { /* polite */ }
    return { uidvalidity, next_uid: next, messages, too_large: tooLarge };
  } catch (e) {
    if (dl.why()) return { error: dl.why() };
    const msg = (e instanceof Error ? e.message : String(e)).split(acct.pass).join("<withheld>");
    return { error: scrubAddresses(msg).slice(0, 240), ...((e as { auth?: boolean }).auth ? { auth: true } : {}) };
  } finally {
    dl.stop();
    try { conn.close(); } catch { /* closed */ }
  }
}

/* --------------------------------- sending --------------------------------- */

const b64 = (s: string) => { const b = new TextEncoder().encode(s); let out = ""; for (let i = 0; i < b.length; i += 8192) out += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(out); };
const headerText = (s: string) => /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;

/** A plain-text message from the PROMPIT account, its threading headers when it answers one. `fromName` is the
 *  courier's own label (a Prop's @address), never anything a model wrote. */
export function buildMail(o: { from: string; fromName?: string; to: string[]; subject: string; body: string; messageId: string; inReplyTo?: string; references?: string; auto?: boolean; date?: Date;
  /** v12.53: one image the operator approved, sent as an attachment beside the text. Its name is the courier's
   *  (image.png), never a model's; `boundary` is for a test, and is otherwise random. */
  image?: FrozenImage; boundary?: string;
  /** v12.85: or one video the operator approved, attached the same way as video/webm (video.webm). Never both. */
  video?: FrozenVideo;
  /** Files: or one file, attached the same way under the name the request gave it (held to [A-Za-z0-9._-]). */
  doc?: FrozenDoc }): string {
  const name = o.fromName ? `"${o.fromName.replace(/["\\\r\n]/g, "")}" ` : "";
  const file = o.image ?? o.video ?? o.doc;
  // A boundary no line of base64 can be: base64 has no "=" before its end and no "_".
  const boundary = file ? (o.boundary ?? `=_prompit_${crypto.randomUUID().replace(/-/g, "")}`) : "";
  const text = b64(o.body).replace(/(.{76})/g, "$1\r\n");
  const content = file ? [
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    text,
    `--${boundary}`,
    `Content-Type: ${fileMime(file)}; name="${file.name}"`,
    "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${file.name}"`,
    "",
    base64Lines(file.bytes),
    `--${boundary}--`,
  ] : null;
  const lines = [
    `From: ${name}<${o.from}>`,
    `To: ${o.to.join(", ")}`,
    `Subject: ${headerText(o.subject.replace(/[\r\n]+/g, " ").slice(0, 300))}`,
    `Date: ${(o.date ?? new Date()).toUTCString()}`,
    `Message-ID: <${o.messageId}>`,
    ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`, `References: ${[o.references ?? "", o.inReplyTo].join(" ").trim()}`] : []),
    // RFC 3834: an automatic answer says so, so another machine never answers it back.
    ...(o.auto ? ["Auto-Submitted: auto-replied"] : []),
    "MIME-Version: 1.0",
    ...(content ?? [
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      text,
    ]),
  ];
  return lines.join("\r\n") + "\r\n";
}

export type MailSend = (cfg: SmtpConfig, to: string[], mime: string) => Promise<{ ok: true; reply: string } | { ok: false; error: string; after_data?: true }>;
/** v12.53: a message carrying an image is megabytes, where every other is a few lines: its whole session may take longer
 *  (each step still has its own clock, started again by every part that goes). */
export const SMTP_IMAGE_SESSION_MS = 5 * 60_000;
/** v12.85: one carrying a video is up to about 24.6 MB (EMAIL_VIDEO_MAX_BYTES in base64), five times an image's, so its
 *  session may take longer still: at 512 kbit/s it takes about six and a half minutes. A session cut while the message is
 *  going is one whose fate is UNKNOWN (after_data), and is never sent twice, so a clock too short would lose it; a clock
 *  too long holds the courier's other work (the phone's alerts among it) for as long. Ten minutes: about 340 kbit/s. */
export const SMTP_VIDEO_SESSION_MS = 10 * 60_000;
export const sendMail: MailSend = (cfg, to, mime) => smtpSend(cfg, { kind: "email", to, subject: "", body: "", decided: "approve", decided_at: "", decided_by: "operator", request_sha256: "" } as Approved, mime,
  mime.length > 6_000_000 ? { ...SMTP_LIMITS, sessionMs: SMTP_VIDEO_SESSION_MS } : mime.length > 500_000 ? { ...SMTP_LIMITS, sessionMs: SMTP_IMAGE_SESSION_MS } : SMTP_LIMITS);

/** A send that may work next time: no connection, or a 4xx answer. */
function passing(err: string): boolean {
  return /^connect:|closed the connection|timed out/i.test(err) || /:\s*4\d\d\b/.test(err);
}

/* ---------------------------------- state ---------------------------------- */

export interface EmailState {
  uidvalidity: string | null; next_uid: number; next_id: number; pass_n: number;
  /** An email's ID to where its answer goes and how it threads; the newest EMAIL_REFS_MAX. */
  refs: Record<string, { to: string; msgid: string; subject: string; references: string; proven?: boolean }>;
  day: string; instructions: number; support: number; support_capped: number; automated: number; ignored: number; too_large: number; unauth_mine: number;
  /** v12.69 (S10): the operator's own mail, authenticated, that was still no instruction today (instructionRefusal),
   *  the last reason, and whether the phone was told today. */
  mine_refused: number; refused_why: string; refused_said: boolean;
  /** v12.69 (S10): the Message-IDs taken as instructions, to when, kept EMAIL_SEEN_KEEP_MS: one is never taken twice. */
  seen: Record<string, number>;
  sent: number; failed: number; auto: number; support_auto: number; retries: Record<string, number>;
  /** v12.53: images taken in today (the day's limit is IMAGES_PER_DAY). */
  images: number;
  /** v12.85: videos sent today (the day's limit is VIDEOS_PER_DAY). Absent in a state from before: none. */
  videos?: number;
  /** Files: files sent today (the day's limit is FILES_PER_DAY). Absent in a state from before: none. */
  files?: number;
  /** Files in: text files taken in today, apart from images (the limit is FILES_IN_PER_DAY). Absent: none. */
  files_in?: number;
  auto_done: string[]; capped_said: boolean;
  last_ok: string | null; last_error: string | null;
  /** v12.75: the account the place above is in (PROMPIT's Gmail address, as connectors.json gives it). Another account's
   *  mailbox can give the same UIDVALIDITY, so a place kept from the old one skipped the new one's mail. */
  account?: string;
  /** v12.75 (review g5 K1): a random id for this run of the message numbering (next_id), written into every email file and
   *  support question handed to PROMPIT. New whenever the numbering starts from the beginning (a state made afresh, another
   *  account, a reset): PROMPIT keeps where it had read to, and files a message of another epoch above that place and every
   *  name it has filed, since "e1" is not the "e1" of before. */
  epoch?: string;
}

/** v12.75: what is forgotten when the account changes, or Email is reset from PROMPIT's DEPLOY: the place in the mailbox
 *  (the next pass notes where the mailbox ends and reads nothing older, as a first pass does), the mail it can answer, and
 *  the waits. The day's counts, the Message-IDs taken as instructions, the automatic answers given and the ID counter stay:
 *  none of them may start again. */
export function forgetEmailAccount(st: EmailState): EmailState {
  // v12.75 (review g5 K1): and a new epoch. The message counter stays (above), but PROMPIT is told the numbering is another.
  return { ...st, uidvalidity: null, next_uid: 0, refs: {}, retries: {}, last_ok: null, last_error: null, account: undefined, epoch: newEpoch() };
}

export function freshEmailState(): EmailState {
  // v12.75 (review g5 K1): a state made afresh numbers its mail e1, e2 ... again, in an epoch of its own. A state read from disk that has none
  // (an older courier's) keeps its numbers and takes this one.
  return { uidvalidity: null, next_uid: 0, next_id: 1, pass_n: 0, refs: {}, day: "", instructions: 0, support: 0, support_capped: 0, automated: 0, ignored: 0, too_large: 0, unauth_mine: 0,
    mine_refused: 0, refused_why: "", refused_said: false, seen: {},
    sent: 0, failed: 0, auto: 0, support_auto: 0, retries: {}, images: 0, auto_done: [], capped_said: false, last_ok: null, last_error: null, epoch: newEpoch() };
}

function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export interface EmailIO { fetch: typeof imapFetch; send: MailSend }

/** A sign-in Gmail refused (v12.50 hardening, A4), held by the courier in MEMORY only, never written: the password it was
 *  refused with and when. While it is the password in courier.json and less than EMAIL_SIGNIN_WAIT_MS has passed, Email
 *  neither reads nor sends: a wrong or revoked app password tried every minute all day can get the account locked. */
export interface EmailMemo {
  refused?: { password: string; at: number };
  /** v12.75 (review g5 C4): this pass's connectors.json could not be read or parsed, so "no settings" is not "Email off" (set
   *  by the loop from emailSettingsRead before each pass). */
  connectors_unusable?: boolean;
}
export const EMAIL_SIGNIN_WAIT_MS = 30 * 60_000;
export const realEmailIO: EmailIO = { fetch: imapFetch, send: sendMail };

/** What the legacy settings in courier.json touch: the account its imap reads, and the outboxes its routes serve. */
/** v12.69 (S11): `inboxRetired`, the routes whose hand-written inbox is no longer read. */
export interface EmailLegacy { imapUser: string | null; routeOutboxes: string[]; routeProjects: string[]; inboxRetired?: string[] }

/* ---------------------------------- the pass ---------------------------------- */

/** v12.69 (S10): why the operator's own mail, authenticated by Gmail, is still no instruction, or null when it is one.
 *  A From and a DMARC pass prove who WROTE a mail, not that they wrote it to PROMPIT, nor that it is new: anyone who ever
 *  received a mail from the operator could send that same mail, signature intact, to PROMPIT's account as a new task, as
 *  often as they liked. So it must be written To PROMPIT's address (DKIM signs To; one To header, as RFC 5322 allows),
 *  never taken before (its Message-ID), recent (its Date), and within the day's limit. Pure. */
export function instructionRefusal(p: ParsedMail, address: string, st: Pick<EmailState, "seen" | "instructions">, now: Date): string | null {
  if (p.to_headers !== 1) return p.to_headers ? "it has more than one To header" : "it has no To header";
  if (!p.to.some((a) => mailboxKey(a) === mailboxKey(address))) return "it was not written To PROMPIT's own address (a copy by Cc or Bcc is not taken)";
  if (!p.message_id) return "it has no Message-ID, so a second copy could not be told from it";
  if (Object.hasOwn(st.seen, p.message_id)) return "it was taken once already (the same Message-ID)";
  const at = Date.parse(p.date);
  if (!Number.isFinite(at)) return "its Date cannot be read";
  if (now.getTime() - at > EMAIL_INSTRUCTION_MAX_AGE_MS) return "it is dated more than 7 days ago";
  if (at - now.getTime() > EMAIL_INSTRUCTION_FUTURE_MS) return "it is dated more than a day ahead";
  if (st.instructions >= EMAIL_INSTRUCTIONS_PER_DAY) return `today's ${EMAIL_INSTRUCTIONS_PER_DAY} email instructions were taken already`;
  return null;
}

/** The Message-IDs still remembered at `now`: none older than EMAIL_SEEN_KEEP_MS, at most EMAIL_SEEN_MAX, newest kept. */
export function keptSeen(seen: Record<string, number>, now: Date): Record<string, number> {
  const fresh = Object.entries(seen ?? {}).filter(([k, t]) => typeof k === "string" && Number.isFinite(t) && now.getTime() - t <= EMAIL_SEEN_KEEP_MS);
  fresh.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(fresh.slice(0, EMAIL_SEEN_MAX));
}

/** One pass (v12.50). `dir` is the courier's own folder (ending in "/"). Returns the new state, what goes to the phone,
 *  and the status for courier.status.json (counts, times and names, never a password, a message's text or an asker's
 *  address). */
export async function emailPass(
  dir: string, settings: EmailSettings | null, password: string, stIn: EmailState | undefined, now: Date,
  legacy: EmailLegacy = { imapUser: null, routeOutboxes: [], routeProjects: [] },
  io: EmailIO = realEmailIO,
  permitted: (d: Deno.PermissionDescriptor) => boolean = (d) => { try { return Deno.permissions.querySync(d).state === "granted"; } catch { return false; } },
  memo: EmailMemo = {},
): Promise<{ state: EmailState; messages: { title: string; message: string; priority: number }[]; status: Record<string, unknown> }> {
  const st0 = { ...freshEmailState(), ...(stIn ?? {}) };
  const today = localDay(now);
  const st: EmailState = keepsDay(st0.day, today)
    ? { ...st0, day: today, refs: { ...st0.refs }, retries: { ...st0.retries }, auto_done: [...st0.auto_done], seen: keptSeen(st0.seen, now) }
    : { ...st0, day: today, instructions: 0, support: 0, support_capped: 0, automated: 0, ignored: 0, too_large: 0, unauth_mine: 0, mine_refused: 0, refused_why: "", refused_said: false, sent: 0, failed: 0, auto: 0, support_auto: 0, images: 0, videos: 0, files: 0, files_in: 0, retries: {}, auto_done: [...st0.auto_done], capped_said: false, refs: { ...st0.refs }, seen: keptSeen(st0.seen, now) };
  const messages: { title: string; message: string; priority: number }[] = [];
  const sameMailbox = !!settings && !!legacy.imapUser && legacy.imapUser.trim().toLowerCase() === settings.address;
  const today_ = () => ({ instructions: st.instructions, support: st.support, support_capped: st.support_capped, automated: st.automated, ignored: st.ignored, too_large: st.too_large, unauth_mine: st.unauth_mine, ...(st.mine_refused ? { mine_refused: st.mine_refused, refused_why: st.refused_why } : {}), sent: st.sent, failed: st.failed, ...(settings?.images ? { images: st.images } : {}) });
  const status: Record<string, unknown> = {
    enabled: !!settings, password: !password ? "missing" : /^[A-Za-z]{16}$/.test(password) ? "pasted" : "not 16 letters", legacy_routes: legacy.routeProjects.slice(0, 20),
    ...(sameMailbox ? { legacy_same_mailbox: true } : {}), ...(legacy.inboxRetired?.length ? { legacy_inbox_retired: legacy.inboxRetired.slice(0, 20) } : {}),
    today: today_(), last_ok: st.last_ok, last_error: st.last_error,
  };
  if (!settings) {
    // v12.75 (review g5 C4): Email off kept next_uid, so switching it on weeks later read the whole backlog (a support question
    // has no age check). The place is forgotten, as Discord's reading is when it is off: the next pass notes where the mailbox
    // ends and reads nothing older. The message numbers, the threads and the day's counts stay: none of them may start again.
    // With no settings because connectors.json could not be used (a hand edit, a scanner holding it: memo.connectors_unusable),
    // the place is kept, as Discord keeps its channels' places: forgetting it would skip the mail that came meanwhile.
    if (!memo.connectors_unusable) { st.uidvalidity = null; st.next_uid = 0; }
    return { state: st, messages, status };
  }
  // v12.75: another account: its mailbox is read from where it ends now, never from the old account's place.
  if (st.account && st.account !== settings.address) {
    Object.assign(st, forgetEmailAccount(st));
    status.account_changed = true;
  }
  st.account = settings.address;
  if (!EMAIL_NET_HOSTS.every((host) => permitted({ name: "net", host }))) {
    status.restart_needed = true;
    return { state: st, messages, status };
  }
  const served = new Set(legacy.routeOutboxes.map((p) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()));
  const legacyHeld = settings.members.filter((m) => served.has(m.outbox.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase())).map((m) => m.project);
  if (legacyHeld.length) status.legacy_outboxes = legacyHeld;
  const unreadable = settings.members.filter((m) => !legacyHeld.includes(m.project) && (!permitted({ name: "read", path: m.outbox }) || !permitted({ name: "write", path: m.outbox }))).map((m) => m.project);
  if (unreadable.length) { status.restart_needed = true; status.unreadable = unreadable; }
  if (!password) return { state: st, messages, status };
  const fail = (why: string) => { st.last_error = `${now.toISOString()} ${why}`.slice(0, 300); status.last_error = st.last_error; };
  // A4: after a refused sign-in, nothing until the password changes or EMAIL_SIGNIN_WAIT_MS passes.
  const SIGNIN = "Gmail refused the sign-in: use an app password (Google Account, Security, App passwords), never the account's own password";
  if (memo.refused && memo.refused.password !== password) delete memo.refused;
  if (memo.refused && now.getTime() - memo.refused.at < EMAIL_SIGNIN_WAIT_MS) {
    status.signin_refused_at = new Date(memo.refused.at).toISOString();
    status.signin_retry_at = new Date(memo.refused.at + EMAIL_SIGNIN_WAIT_MS).toISOString();
    return { state: st, messages, status };
  }
  let refusedNow = false;
  const refused = () => {
    refusedNow = true;
    const first = !memo.refused;
    memo.refused = { password, at: now.getTime() };
    status.signin_refused_at = now.toISOString();
    status.signin_retry_at = new Date(now.getTime() + EMAIL_SIGNIN_WAIT_MS).toISOString();
    fail(SIGNIN);
    if (first) messages.push({ title: "Email: Gmail refused the sign-in", message: "Enter the account's app password again in PROMPIT's DEPLOY, Email. The courier tries again in 30 minutes, or as soon as the password changes.", priority: 6 });
  };
  const acct = { host: GMAIL_IMAP.host, port: GMAIL_IMAP.port, user: settings.address, pass: password };
  const smtp: SmtpConfig = { host: GMAIL_SMTP.host, port: GMAIL_SMTP.port, user: settings.address, pass: password, from: settings.address };

  // ---- in: every EMAIL_POLL_EVERY passes, unless the legacy imap reads this same account ----
  const turn = st.pass_n % EMAIL_POLL_EVERY === 0;
  st.pass_n = (st.pass_n + 1) % 1_000_000;
  if (turn && !sameMailbox) {
    const r = await io.fetch(acct, { uidvalidity: st.uidvalidity, next_uid: st.next_uid });
    if ("error" in r) {
      // "[UNAVAILABLE]" is Gmail saying it is down for a moment, not that the password is wrong.
      if (r.auth && !/\[UNAVAILABLE\]/i.test(r.error)) refused(); else fail(r.error);
      status.reading = false;
    } else {
      delete memo.refused;
      status.reading = true;
      if (r.started) status.started_at_newest = true;
      st.uidvalidity = r.uidvalidity;
      st.too_large += r.too_large;
      let next = r.started ? r.next_uid : st.next_uid;
      // v12.75 (review g5): a number a file in either folder already carries is not used again. With the state lost
      // (made afresh, so counting from e1), the next mail was renamed over a message PROMPIT had not taken yet, and an
      // image left beside that one was taken as the new mail's own.
      const used = new Set<number>();
      for (const sub of [EMAIL_IN_DIR, SUPPORT_IN_DIR]) {
        try {
          for (const e of Deno.readDirSync(dir + sub)) { const n = /^e(\d+)[.-]/.exec(e.name); if (n) used.add(Number(n[1])); }
        } catch { /* not made yet */ }
      }
      for (const m of r.messages) {
        const p = parseMail(m.raw);
        while (used.has(st.next_id)) st.next_id++;
        const id = `e${st.next_id}`;
        const write = (sub: string, body: Record<string, unknown>): boolean => {
          try {
            Deno.mkdirSync(dir + sub, { recursive: true });
            const target = `${dir}${sub}/${id}.json`;
            const tmp = target + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
            Deno.writeTextFileSync(tmp, JSON.stringify(body, null, 2) + "\n");
            Deno.renameSync(tmp, target);
            return true;
          } catch (e) { fail(`could not write ${sub}/${id}.json (${e instanceof Error ? e.name : "error"})`); return false; }
        };
        const text = p.text.slice(0, EMAIL_TEXT_MAX);
        const omitted = p.omitted.length ? "\n\n" + p.omitted.map((o) => `[${o}]`).join("\n") : "";
        if (!p.from) { st.ignored++; next = Math.max(next, m.uid + 1); continue; }
        if (p.automated) { st.automated++; next = Math.max(next, m.uid + 1); continue; }
        const fromMine = settings.mine.includes(p.from) && p.authenticated;
        // From one of your addresses, but not authenticated by Gmail: counted apart, so DEPLOY can say why it was no
        // instruction (a domain with no DMARC record, most often).
        if (settings.mine.includes(p.from) && !p.authenticated) st.unauth_mine++;
        // v12.69 (S10): and authenticated, but not written to PROMPIT, not new, too old, or past the day's limit. Counted
        // with its reason for DEPLOY, the phone told once a day, and never handed to the support queue either.
        const refusal = fromMine && settings.members.length ? instructionRefusal(p, settings.address, st, now) : null;
        const mine = fromMine && !refusal;
        if (refusal) {
          st.mine_refused++;
          st.refused_why = refusal;
          if (!st.refused_said) {
            st.refused_said = true;
            messages.push({ title: "Email: your mail was not taken as an instruction", message: `A mail from your address reached PROMPIT's account, and ${refusal}. Nothing was handed to a Prop. An instruction is a new mail written To PROMPIT's address. More today are counted in DEPLOY, Email, without another message.`, priority: 5 });
          }
        }
        let wrote = false, kept = true;
        if (mine && settings.members.length) {
          // v12.53: the images in the operator's own mail (authenticated above), when they switched images on. Written
          // beside the message before its own file; one that is taken is no longer said to be omitted.
          // Files in: and its text attachments, the same way, with Files on. One that is taken (either kind) is no longer
          // said to be omitted; the rest are said as before.
          let said = omitted;
          let pics: Record<string, unknown> = {};
          const left = [...p.omitted];
          const taken = (note: string | undefined) => { const at = note === undefined ? -1 : left.indexOf(note); if (at >= 0) left.splice(at, 1); };
          if (settings.images && p.images.length) {
            const took = await takeImages(dir + EMAIL_IN_DIR, id, p.images.map((im) => ({
              get: () => { const b = im.get(); return Promise.resolve(b ? { bytes: b } : { error: `it is larger than ${mb(IMAGE_MAX_BYTES)}, or not encoded the way mail encodes a file` }); },
            })), st.images);
            st.images += took.taken;
            for (const name of took.images) taken(p.images[Number(/-(\d+)\.[a-z]+$/.exec(name)?.[1] ?? "0") - 1]?.note);
            pics = { ...(took.images.length ? { images: took.images } : {}), ...(took.notes.length ? { image_notes: took.notes } : {}) };
          }
          if (settings.files && p.files.length) {
            const took = await takeFiles(dir + EMAIL_IN_DIR, id, p.files.map((f) => ({ ext: f.ext, ...(f.office ? { office: f.office } : {}), get: () => Promise.resolve(f.get()) })), st.files_in ?? 0);
            st.files_in = (st.files_in ?? 0) + took.taken;
            for (const name of took.files) taken(p.files[Number(/-f(\d+)\.[a-z]+$/.exec(name)?.[1] ?? "0") - 1]?.note);
            pics = { ...pics, ...(took.files.length ? { files: took.files } : {}), ...(took.notes.length ? { file_notes: took.notes } : {}) };
          }
          if (left.length !== p.omitted.length) said = left.length ? "\n\n" + left.map((o) => `[${o}]`).join("\n") : "";
          wrote = write(EMAIL_IN_DIR, {
            from: "email", message_id: id, author: p.from, author_name: p.from_name || p.from.split("@")[0], at: now.toISOString(), date: p.date,
            subject: p.subject, text: text + said, ...(p.html ? { was_html: true } : {}), ...pics,
            ...(st.epoch ? { epoch: st.epoch } : {}),   // v12.75 (review g5 K1): which run of the numbering "e<n>" is in
          });
          if (wrote) { st.instructions++; if (p.message_id) st.seen[p.message_id] = now.getTime(); }
        } else if (!fromMine && settings.support) {
          if (st.support >= settings.support.daily_in) {
            st.support_capped++;
            kept = false;
            if (!st.capped_said) {
              st.capped_said = true;
              messages.push({ title: "Support mail past today's cap", message: `${settings.support.daily_in} support questions came by email today; the ones after them stay in the mailbox and are not answered.`, priority: 5 });
            }
          } else {
            wrote = write(SUPPORT_IN_DIR, {
              from: "email", destination: "email", mode: "support", message_id: id, author_id: p.from, author_name: p.from_name || p.from.split("@")[0],
              // B6: whether Gmail proved the sender's domain. PROMPIT holds an unproven question for the operator.
              at: now.toISOString(), read_at: now.toISOString(), subject: p.subject, proven: p.proven,
              text: (p.subject ? `Subject: ${p.subject}\n\n` : "") + text + omitted,
              ...(st.epoch ? { epoch: st.epoch } : {}),   // v12.75 (review g5 K1)
            });
            if (wrote) st.support++;
          }
        } else { st.ignored++; kept = false; }
        if (wrote) {
          st.refs[id] = { to: p.from, msgid: p.message_id, subject: p.subject, references: p.references, proven: p.proven };
          st.next_id++;
        } else if (kept) break;   // not written: read again next time
        next = Math.max(next, m.uid + 1);
      }
      st.next_uid = next;
      const keys = Object.keys(st.refs).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
      for (const k of keys.slice(0, Math.max(0, keys.length - EMAIL_REFS_MAX))) delete st.refs[k];
      st.last_ok = now.toISOString();
    }
  }
  if (refusedNow) {
    status.today = today_();
    return { state: st, messages, status };
  }

  // ---- out: PROMPIT's support answers, then the Props' email ----
  const nameOk = (n: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/.test(n);
  const sorted = (d: string) => { try { return [...Deno.readDirSync(d)].filter((e) => e.isFile).map((e) => e.name).sort(); } catch { return [] as string[]; } };
  const fileIn = (base: string, folder: "sent" | "failed", name: string, o: Record<string, unknown>, extra: Record<string, unknown>) => {
    Deno.mkdirSync(`${base}/${folder}`, { recursive: true });
    const target = receiptPath(`${base}/${folder}`, name);
    const tmp = `${target}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    Deno.writeTextFileSync(tmp, JSON.stringify({ ...o, ...extra }, null, 2) + "\n");
    Deno.renameSync(tmp, target);
  };
  const staleClaims = (base: string) => {
    const approved = `${base}/approved`;
    for (const n of sorted(approved)) {
      if (!/\.json\.sending$/.test(n)) continue;
      const name = n.slice(0, -".sending".length);
      if (!nameOk(name)) continue;
      const src = `${approved}/${n}`;
      let age = Infinity; try { const t = Deno.statSync(src).mtime; if (t) age = now.getTime() - t.getTime(); } catch { continue; }
      if (age < DISCORD_CLAIM_STALE_MS) continue;
      let o: Record<string, unknown> = {};
      try { const x = JSON.parse(Deno.readTextFileSync(src)); if (x && typeof x === "object" && !Array.isArray(x)) o = x; } catch { /* kept empty */ }
      try {
        fileIn(base, "failed", name, o, { courier: { at: now.toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether the mail went is UNKNOWN - look in the account's Sent folder before sending it again" } });
        Deno.removeSync(src);
      } catch { /* still there next pass */ }
    }
  };
  /** Send one claimed request; false when the pass should stop (a passing failure, tried again next pass). */
  const deliver = async (base: string, name: string, claimed: string, o: Record<string, unknown>, back: string, why: string | null, mail: () => { to: string[]; mime: string; id: string }, auto: boolean, onSent: () => void, ruledSha = "", ruledFileSha = "", ruledVideoSha = ""): Promise<boolean> => {
    const out = why ? { ok: false as const, error: why } : await (async () => { const m = mail(); const r = await io.send(smtp, m.to, m.mime); return r.ok ? { ok: true as const, id: m.id } : r; })();
    // A permanent refusal (5xx) waits; a temporary one (4xx) is retried like any passing failure.
    if (!out.ok && !why && /^AUTH:\s*5\d\d\b/.test(out.error)) {
      try { Deno.renameSync(claimed, back); } catch { /* filed next pass as interrupted */ }
      refused();
      return false;
    }
    // v12.75 (review g5 C9): not an error that came after the message body went out (smtpSend's after_data): the server may have
    // queued the mail before the connection ended, and a second send would be a duplicate. It is filed below as failed, saying so.
    if (!out.ok && !why && !out.after_data && passing(out.error)) {
      const n = (st.retries[name] ?? 0) + 1;
      st.retries[name] = n;
      if (n < EMAIL_MAX_RETRIES) {
        try { Deno.renameSync(claimed, back); } catch { /* filed next pass as interrupted */ }
        fail(out.error.split(password).join("<withheld>"));
        return false;
      }
    }
    try {
      if (out.ok) {
        // v12.54: a picture that went by the rule is named in the receipt, as Telegram's and Discord's are.
        fileIn(base, "sent", name, o, { courier: { at: now.toISOString(), outcome: "sent", detail: `Email message ${out.id}`, ...(auto ? { auto: true } : {}), ...(ruledSha ? { image_sha256: ruledSha, image_by: "rule" } : {}), ...(ruledFileSha ? { file_sha256: ruledFileSha, file_by: "rule" } : {}), ...(ruledVideoSha ? { video_sha256: ruledVideoSha, video_by: "rule" } : {}) } });
        st.sent++; onSent();
        delete memo.refused;
        st.last_ok = now.toISOString();
      } else {
        // v12.75 (review g5 C9): the UNKNOWN wording of a claim the courier stopped under (staleClaims), first so the phone keeps it.
        const base0 = scrubAddresses(out.error.split(password).join("<withheld>"));
        const said = (out.after_data ? `the connection ended after the message was sent; whether the mail went is UNKNOWN - look in the account's Sent folder before sending it again (${base0})` : base0).slice(0, 240);
        fileIn(base, "failed", name, o, { courier: { at: now.toISOString(), outcome: "failed", detail: said } });
        st.failed++;
        fail(said);
        messages.push({ title: "Email NOT sent", message: `${name}: ${said}`.slice(0, 200), priority: 5 });
      }
      Deno.removeSync(claimed);
      delete st.retries[name];
    } catch (e) { fail(`could not file ${name} (${e instanceof Error ? e.name : "error"})`); }
    return true;
  };
  const answerText = (v: unknown): { text: string } | { error: string } => {
    const t = String(v ?? "").replace(/\r\n?/g, "\n").trim();
    if (!t) return { error: "text is empty" };
    if (t.length > EMAIL_ANSWER_MAX) return { error: `text longer than ${EMAIL_ANSWER_MAX} characters` };
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(t)) return { error: "text holds a control character" };
    return { text: t };
  };
  const re = (s: string) => /^re:/i.test(s.trim()) ? s.trim() : `Re: ${s.trim() || "your message"}`;
  const newId = () => `${crypto.randomUUID()}@prompit.courier`;
  let going = true;

  // PROMPIT's support answers.
  const outBase = dir + EMAIL_OUT_DIR;
  staleClaims(outBase);
  for (const name of sorted(`${outBase}/approved`)) {
    // A reminder (rem-*.json) is sent below, by its own rules, never as an answer.
    if (!going || !nameOk(name) || REMINDER_SEND_RE.test(name)) continue;
    const src = `${outBase}/approved/${name}`;
    let o: Record<string, unknown>;
    try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const claimed = `${src}.sending`;
    try { Deno.renameSync(src, claimed); } catch { continue; }
    stampClaim(claimed, now);
    const id = String(o.reply_to ?? "");
    const ref = /^e\d{1,15}$/.test(id) ? st.refs[id] : undefined;
    const auto = o.decided_by === "support-auto";
    const t = answerText(o.text);
    const why = o.kind !== "reply" || o.to !== "email" ? "not an answer by email"
      : o.decided !== "approve" || (o.decided_by !== "operator" && !auto) ? "not approved"
      : !settings.support ? "support by email is off"
      : !ref ? "the message it answers is no longer remembered (the courier keeps the newest 500), so where to send it is unknown"
      : "error" in t ? t.error
      : auto && ref.proven !== true ? "the sender's address was not proven by Gmail, so only your own answer goes to it"
      : auto && st.auto_done.includes(id) ? "an automatic answer to this message went out already; it is not sent twice"
      : auto && st.support_auto >= settings.support.reply_daily_cap ? `today's ${settings.support.reply_daily_cap} automatic answers went out already`
      : null;
    going = await deliver(outBase, name, claimed, o, src, why, () => {
      const mid = newId();
      return { to: [ref!.to], id: mid, mime: buildMail({ from: settings.address, to: [ref!.to], subject: re(ref!.subject), body: (t as { text: string }).text, messageId: mid, inReplyTo: ref!.msgid || undefined, references: ref!.references, auto, date: now }) };
    }, auto, () => { if (auto) { st.support_auto++; st.auto_done = [...st.auto_done, id].slice(-EMAIL_REFS_MAX); } });
  }

  // Prop: Set a reminder when asked: the reminders PROMPIT filed in email-out/ (rem-*.json), each only to the operator's own
  // address the asking email came from (`to`, the same as `person`), and only while it is one of theirs. One let go by the rule
  // only while approval is off for Email, never with a link, within the daily cap. Subject "Reminder", the words as the body.
  for (const name of sorted(`${outBase}/approved`)) {
    if (!going || !REMINDER_SEND_RE.test(name)) continue;
    const src = `${outBase}/approved/${name}`;
    let o: Record<string, unknown>;
    try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const claimed = `${src}.sending`;
    try { Deno.renameSync(src, claimed); } catch { continue; }
    stampClaim(claimed, now);
    const p = parseReminderSend(o);
    const rule = "item" in p && p.item.by === "rule";
    const to = "item" in p ? p.item.to.toLowerCase() : "";
    const why = "error" in p ? p.error
      : to !== p.item.person.toLowerCase() || !settings.mine.includes(to) ? "a reminder goes only to your own address it was asked from (DEPLOY, Email); this one is not among them"
      : rule && !settings.auto_send ? "approval is on for Email now; a reminder set by the rule waits for it"
      : rule && NOTIFY_LINK_RE.test(p.item.text) ? "a reminder that goes without approval may not hold a link"
      : rule && st.auto >= settings.daily_cap ? `over the daily cap of ${settings.daily_cap} sends without approval`
      : null;
    going = await deliver(outBase, name, claimed, o, src, why, () => {
      const mid = newId();
      return { to: [to], id: mid, mime: buildMail({ from: settings.address, to: [to], subject: "Reminder", body: (p as { item: ReminderSend }).item.text, messageId: mid, auto: rule, date: now }) };
    }, rule, () => { if (rule) st.auto++; });
  }

  // The Props' email, only to the operator's own addresses.
  for (const m of settings.members) {
    if (!going || legacyHeld.includes(m.project) || unreadable.includes(m.project)) continue;
    staleClaims(m.outbox);
    const approved = `${m.outbox}/approved`;
    const work: { name: string; src: string; claimed: string; o: Record<string, unknown>; auto: boolean; ruled?: { img: FrozenImage; sha256: string }; ruledDoc?: { file: FrozenDoc; sha256: string }; ruledVid?: { video: FrozenVideo; sha256: string } }[] = [];
    for (const name of sorted(approved)) {
      if (!nameOk(name)) continue;
      const src = `${approved}/${name}`;
      let o: Record<string, unknown>;
      try { o = JSON.parse(Deno.readTextFileSync(src)); } catch { continue; }
      if (!o || typeof o !== "object" || o.kind !== "email") continue;
      work.push({ name, src, claimed: `${src}.sending`, o, auto: false });
    }
    if (settings.auto_send) {
      for (const name of sorted(m.outbox)) {
        if (!nameOk(name)) continue;
        const src = `${m.outbox}/${name}`;
        let o: Record<string, unknown>, bytes: Uint8Array;
        try { bytes = Deno.readFileSync(src); o = JSON.parse(new TextDecoder().decode(bytes)); } catch { continue; }
        if (!o || typeof o !== "object" || "decided" in o || o.kind !== "email") continue;
        const to = (Array.isArray(o.to) ? o.to : o.to === undefined || o.to === null ? [] : [o.to]).map((x) => String(x ?? "").trim().toLowerCase()).filter(Boolean);
        const t = answerText(o.body);
        if (!to.every((x) => settings.mine.includes(x)) || "error" in t || NOTIFY_LINK_RE.test(t.text + " " + String(o.subject ?? ""))) continue;   // for a person, in OUTBOX
        // v12.85: a video waits for a person. 8 December 2026: unless Videos is on in this courier's own copy and PROMPIT left
        // a ticket for exactly this request (images.ts, ruledVideo): then it goes with the video PROMPIT froze.
        let ruledVid: { video: FrozenVideo; sha256: string } | null = null;
        if (namesVideo(o)) {
          // Every request this pass that names one counts toward today's limit, approved ones too (they go first).
          const goingVids = work.filter((w) => namesVideo(w.o)).length;
          ruledVid = await ruledVideo(dir, settings.videos === true, m.project, name, bytes, o, EMAIL_VIDEO_MAX_BYTES, "Email", (st.videos ?? 0) + goingVids);
          if (!ruledVid) continue;
        }
        // v12.53: an image waits for a person, unless Email's images are on and PROMPIT left a ticket for exactly this
        // request (images.ts, ruledImage): then it goes with the picture PROMPIT froze.
        let ruled: { img: FrozenImage; sha256: string } | null = null;
        if (namesImage(o)) { ruled = await ruledImage(dir, settings.images, m.project, name, bytes, o); if (!ruled) continue; }
        // Files: a file waits for a person unless Files is on in this courier's own copy and PROMPIT left a ticket for
        // exactly this request (images.ts, ruledFile). Never the words alone.
        let ruledDoc: { file: FrozenDoc; sha256: string } | null = null;
        if (namesFile(o)) {
          // Every request this pass that names one counts toward today's limit, approved ones too (they go first).
          const goingDocs = work.filter((w) => namesFile(w.o)).length;
          ruledDoc = await ruledFile(dir, settings.files === true, m.project, name, bytes, o, FILE_CAP_BYTES.email, "Email", (st.files ?? 0) + goingDocs);
          if (!ruledDoc) continue;
        }
        if (st.auto + work.filter((w) => w.auto).length >= settings.daily_cap) break;
        try { Deno.mkdirSync(approved, { recursive: true }); } catch { /* exists */ }
        work.push({ name, src, claimed: `${approved}/${name}.sending`, o, auto: true, ...(ruled ? { ruled } : {}), ...(ruledDoc ? { ruledDoc } : {}), ...(ruledVid ? { ruledVid } : {}) });
      }
    }
    for (const w of work) {
      if (!going) break;
      try { Deno.renameSync(w.src, w.claimed); } catch { continue; }
      stampClaim(w.claimed, now);
      const named = (Array.isArray(w.o.to) ? w.o.to : w.o.to === undefined || w.o.to === null ? [] : [w.o.to]).map((x) => String(x ?? "").trim().toLowerCase()).filter(Boolean);
      const subject = String(w.o.subject ?? "").replace(/[\r\n]+/g, " ").trim();
      const t = answerText(w.o.body);
      const irt = typeof w.o.in_reply_to === "string" ? w.o.in_reply_to : "";
      const ref = /^e\d{1,15}$/.test(irt) ? st.refs[irt] : undefined;
      // No `to`: the operator, as the author of the email it answers, else their first address.
      const to = named.length ? named : ref ? [ref.to] : settings.mine.slice(0, 1);
      const ok = w.auto || (w.o.decided === "approve" && w.o.decided_by === "operator");
      const why0 = !ok ? "not approved by the operator"
        : !to.length || to.length > 5 ? "no recipient, or too many"
        : !to.every((x) => settings.mine.includes(x)) ? "the connector sends only to your own addresses (DEPLOY, Email); this one is not among them"
        : !subject ? "subject is empty"
        : "error" in t ? t.error
        : irt && !ref ? "the message it answers is no longer remembered (the courier keeps the newest 500)"
        : null;
      // v12.53: the image an approved email carries, from this courier's own folder. v12.54: by the auto path only the
      // picture a ticket named when the request was taken (ruled); one without is refused here, as before.
      const pic: null | { img: FrozenImage } | { error: string } = why0 ? null : w.auto ? (w.ruled ? { img: w.ruled.img } : namesImage(w.o) ? { error: "an image never goes without the operator's approval" } : null) : await approvedImage(dir, w.o, settings.images, "Email");
      // v12.85: the video an approved email carries, from this courier's own folder, checked again against what an email
      // carries and today's count; attached as an image is. By the auto path only the bytes a ticket named (ruledVid).
      const clip: null | { video: FrozenVideo } | { error: string } = why0 || !namesVideo(w.o) ? null
        : w.auto ? (w.ruledVid ? { video: w.ruledVid.video } : { error: "a video goes without the operator's approval only with PROMPIT's ticket" })
        : await approvedVideo(dir, w.o, settings.videos === true, "Email", EMAIL_VIDEO_MAX_BYTES, st.videos ?? 0);
      // Files: the file an email carries: by approval the bytes PROMPIT froze then, by the auto path only those a ticket
      // named when the request was taken; attached as an image is.
      const docGot: null | { file: FrozenDoc } | { error: string } = why0 || !namesFile(w.o) ? null
        : w.auto ? (w.ruledDoc ? { file: w.ruledDoc.file } : { error: "a file goes without the operator's approval only with PROMPIT's ticket" })
        : await approvedFile(dir, w.o, settings.files === true, "Email", FILE_CAP_BYTES.email, st.files ?? 0);
      const why = why0 ?? (docGot && "error" in docGot ? docGot.error : null) ?? (clip && "error" in clip ? clip.error : null) ?? (pic && "error" in pic ? pic.error : null);
      const image = pic && "img" in pic ? pic.img : undefined;
      const video = clip && "video" in clip ? clip.video : undefined;
      const doc = docGot && "file" in docGot ? docGot.file : undefined;
      going = await deliver(m.outbox, w.name, w.claimed, w.o, w.auto ? w.src : `${approved}/${w.name}`, why, () => {
        const mid = newId();
        return { to, id: mid, mime: buildMail({ from: settings.address, fromName: `PROMPIT @${m.address}`, to, subject, body: (t as { text: string }).text, messageId: mid, inReplyTo: ref?.msgid || undefined, references: ref?.references, date: now, image, video, doc }) };
      }, w.auto, () => { if (w.auto) st.auto++; if (video) st.videos = (st.videos ?? 0) + 1; if (doc) st.files = (st.files ?? 0) + 1; }, w.ruled && image ? w.ruled.sha256 : "", w.ruledDoc && doc ? w.ruledDoc.sha256 : "", w.ruledVid && video ? w.ruledVid.sha256 : "");
    }
  }
  status.today = { ...today_(), ...(settings.videos ? { videos: st.videos ?? 0 } : {}), ...(settings.files ? { files: st.files ?? 0 } : {}) };
  status.last_ok = st.last_ok;
  // v12.53: what THIS courier does with images, so DEPLOY shows the running courier and not what it was asked.
  if (settings.images) status.images = true;
  if (settings.videos) status.videos = true;   // v12.85, and its count today above
  if (settings.files) status.files = true;   // Files, and its count today above
  return { state: st, messages, status };
}

/** courier.json with an email_password placeholder line as its last setting, or null when it has the key already or the
 *  edit cannot be made safely (the courier's own kind of edit, verified the same way). */
export function withEmailPasswordPlaceholder(text: string): string | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if ("email_password" in obj) return null;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const end = text.lastIndexOf("}");
  if (end < 0) return null;
  let k = end - 1;
  while (k >= 0 && /\s/.test(text[k])) k--;
  if (k < 0) return null;
  const out = text.slice(0, k + 1) + (text[k] === "{" ? "" : ",") + nl + `  "email_password": ${JSON.stringify(EMAIL_PASSWORD_PLACEHOLDER)}` + nl + text.slice(end);
  let back: unknown;
  try { back = JSON.parse(out); } catch { return null; }
  const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, (x as Record<string, unknown>)[key]])) : x);
  return canon(back) === canon({ ...obj, email_password: EMAIL_PASSWORD_PLACEHOLDER }) ? out : null;
}
