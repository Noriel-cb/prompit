/* PROMPIT courier — the outbox half: what a butler asked to send, after a
 * person approved it, delivered by SMTP to an allowlist. Dependency-free.
 *
 * THE FOUR RULES, from the OpenAI/Hugging Face incident, in code:
 *   1. Config, allowlist and credentials live in THIS folder, never in a
 *      project: installing an app can never widen its own reach.
 *   2. Only DECLARED fields are read from an approved file (kind, to,
 *      subject, body, reply_to). Nothing in the file is ever executed or
 *      treated as a command; a filename is a filename.
 *   3. Metadata stays out of content channels; content goes ONLY where a
 *      person approved it to go.
 *   4. Allowlist-only recipients, and every send waited for a human tap in
 *      PROJECTS (auto-approve is an explicit per-recipient opt-in here).
 *
 * The airlock: <project>/outbox/<name>.json is a request; PROMPIT moves it to
 * outbox/approved/ when the operator taps APPROVE; this module delivers
 * approved/*.json and moves each to sent/ (with a receipt) or failed/ (with
 * the reason). The model can write none of those folders (refused, and
 * counted as a boundary reach).
 */

import { isDiscordKind, receiptPath, stampClaim, NOTIFY_LINK_RE } from "./discord.ts";
import { isTelegramKind } from "./telegram.ts";
import { isSlackKind } from "./slack.ts";
import { namesFile } from "./images.ts";

export interface OutboxRoute {
  /** Absolute path of the project's outbox folder. */
  outbox: string;
  /** The only addresses mail may go to. Exact, case-insensitive. */
  allow_to: string[];
  /** Addresses whose mail needs no APPROVE tap. Default none. */
  auto_approve_to?: string[];
  /** v12.69 (S20): how many more may go without the tap today (LEGACY_AUTO_DAILY_MAX less what went); absent, the
   *  whole day's worth. The rest wait in OUTBOX for the operator. */
  auto_left?: number;
}

/** v12.69 (S20): mail a hand-written route sends without approval in one day, per route, as Email's and Telegram's
 *  automatic sends have a daily cap (20 by default). Before there was none. */
export const LEGACY_AUTO_DAILY_MAX = 20;

export interface SmtpConfig {
  host: string;
  /** 465 (implicit TLS) is the only mode this client speaks. */
  port: number;
  user: string;
  pass: string;
  from: string;
  /** Test hook: plain TCP instead of TLS. Never set in production. */
  insecure_plain_tcp?: boolean;
}

export interface Approved {
  kind: "email"; to: string[]; subject: string; body: string; reply_to?: string;
  decided: string; decided_at: string; decided_by: string; request_sha256: string;
}

const EMAIL_RE = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;

/** Rule 2: the declared shape and nothing else. */
export function parseApproved(raw: string): { item: Approved } | { error: string } {
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw); } catch { return { error: "not JSON" }; }
  if (!o || typeof o !== "object") return { error: "not an object" };
  if (o.kind !== "email") return { error: `kind ${JSON.stringify(o.kind)} is not deliverable` };
  if (o.decided !== "approve" || o.decided_by !== "operator") return { error: "not approved by the operator" };
  // v12.53: an image goes only through the Email connector (to the operator's own addresses). A hand-written route
  // would send the text without it, and say nothing; refused instead.
  if ((o.image !== undefined && o.image !== null && o.image !== "") || "image_sha256" in o) return { error: "this request carries an image, which only the Email connector sends (DEPLOY, Email)" };
  // Next version: a GIF of a page likewise.
  if (o.gif !== undefined && o.gif !== null && o.gif !== "") return { error: "this request carries a GIF, which only the Email connector sends (DEPLOY, Email)" };
  // v12.85: a video likewise.
  if ((o.video !== undefined && o.video !== null && o.video !== "") || "video_sha256" in o) return { error: "this request carries a video, which only the Email connector sends (DEPLOY, Email)" };
  // Files: a file likewise.
  if (namesFile(o)) return { error: "this request carries a file, which only the Email connector sends (DEPLOY, Email)" };
  const to = (Array.isArray(o.to) ? o.to : [o.to]).map((t) => String(t ?? "").trim().toLowerCase()).filter(Boolean);
  if (!to.length || to.length > 10 || !to.every((t) => EMAIL_RE.test(t))) return { error: "recipients malformed" };
  const subject = String(o.subject ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
  const body = String(o.body ?? "");
  if (!subject || !body.trim() || body.length > 100_000) return { error: "subject or body malformed" };
  const item: Approved = {
    kind: "email", to, subject, body,
    decided: "approve", decided_at: String(o.decided_at ?? ""), decided_by: "operator", request_sha256: String(o.request_sha256 ?? ""),
  };
  if (typeof o.reply_to === "string" && EMAIL_RE.test(o.reply_to.trim())) item.reply_to = o.reply_to.trim();
  return { item };
}

/** Rule 4: every recipient on the allowlist, or the whole message fails. */
export function allowlistVerdict(to: string[], allow: string[]): string | null {
  const ok = new Set(allow.map((a) => a.trim().toLowerCase()));
  const bad = to.filter((t) => !ok.has(t));
  return bad.length ? `recipient(s) not on the allowlist: ${bad.join(", ")}` : null;
}

/** RFC 5322 text, 7-bit safe via base64 for the body. `from` is the
 *  courier's own identity, never anything from the file. */
/** Base64 of a string's UTF-8, built in pieces (v12.69, B35). One spread of every byte into fromCharCode overflows
 *  the call stack well inside the 100,000-character body parseApproved allows, and it threw after the file was claimed. */
export function utf8Base64(s: string): string {
  const b = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function buildMime(item: Approved, from: string, messageId: string): string {
  const b64 = utf8Base64(item.body).replace(/(.{76})/g, "$1\r\n");
  const subj = /^[\x20-\x7e]*$/.test(item.subject) ? item.subject : `=?UTF-8?B?${utf8Base64(item.subject)}?=`;
  const lines = [
    `From: ${from}`,
    `To: ${item.to.join(", ")}`,
    `Subject: ${subj}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${messageId}>`,
    ...(item.reply_to ? [`Reply-To: ${item.reply_to}`] : []),
    `X-PROMPIT-Request: ${item.request_sha256.slice(0, 16)}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: base64`,
    ``,
    b64,
  ];
  return lines.join("\r\n") + "\r\n";
}

/* ------------------------- time limits on a mail connection ------------------------- */

/** How long a mail connection may take (v12.50 hardening, A2): to open; for one step, a command and its answer, with the
 *  step's clock started again by every chunk that arrives, so a long message that is still coming is not cut; and for the
 *  whole session. When one passes, the connection is closed, which ends the read or write waiting on it, and the call
 *  fails with "timed out", tried again next pass. Discord and Gotify already gave up after 15 s and Telegram after 20 s;
 *  the mail connections (Gmail's, and the hand-written routes') waited for ever, so a half-open one held the courier, and
 *  the phone's alerts with it, for as long as it lasted. */
export interface NetLimits { connectMs: number; stepMs: number; sessionMs: number }
export const SMTP_LIMITS: NetLimits = { connectMs: 10_000, stepMs: 30_000, sessionMs: 60_000 };
export const IMAP_LIMITS: NetLimits = { connectMs: 10_000, stepMs: 30_000, sessionMs: 120_000 };
const TIMED_OUT_CONNECTING = "timed out connecting";
const span = (ms: number) => ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`;

/** A connection opened within `ms`, or an Error "timed out connecting". One that opens after the deadline is closed. */
export async function connectWithin(open: () => Promise<Deno.Conn>, ms: number): Promise<Deno.Conn> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const p = open();
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(TIMED_OUT_CONNECTING)), ms); })]);
  } catch (e) {
    p.then((c) => { try { c.close(); } catch { /* closed */ } }, () => { /* never opened */ });
    throw e;
  } finally { clearTimeout(timer); }
}

/** Whether an error is connectWithin's deadline. */
export function connectTimedOut(e: unknown): boolean {
  return e instanceof Error && e.message === TIMED_OUT_CONNECTING;
}

/** The clocks on an open connection: `step()` starts the step's clock again, `why()` is "" or which one passed, and
 *  `stop()` clears both (in `finally`). Each closes the connection when it passes. */
export function connDeadlines(conn: Deno.Conn, limits: NetLimits, what: string): { step: () => void; why: () => string; stop: () => void } {
  let why = "", step: ReturnType<typeof setTimeout> | undefined;
  const expire = (w: string) => { if (!why) why = w; try { conn.close(); } catch { /* closed */ } };
  const session = setTimeout(() => expire(`timed out: ${what} took longer than ${span(limits.sessionMs)} in all`), limits.sessionMs);
  return {
    step: () => { clearTimeout(step); if (!why) step = setTimeout(() => expire(`timed out: ${what} did not answer within ${span(limits.stepMs)}`), limits.stepMs); },
    why: () => why,
    stop: () => { clearTimeout(session); clearTimeout(step); },
  };
}

/** A minimal SMTP client: EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, DATA, QUIT,
 *  over implicit TLS on 465. No STARTTLS, no extensions, no retries: the
 *  courier's poll loop is the retry. v12.50: within `limits` (connectWithin, connDeadlines). */
export async function smtpSend(cfg: SmtpConfig, item: Approved, mime: string, limits: NetLimits = SMTP_LIMITS): Promise<{ ok: true; reply: string } | { ok: false; error: string; after_data?: true }> {
  let conn: Deno.Conn;
  try {
    conn = await connectWithin(() => cfg.insecure_plain_tcp
      ? Deno.connect({ hostname: cfg.host, port: cfg.port })
      : Deno.connectTls({ hostname: cfg.host, port: cfg.port }), limits.connectMs);
  } catch (e) { return { ok: false, error: `connect: ${e instanceof Error ? e.message : String(e)}` }; }
  const dl = connDeadlines(conn, limits, "the mail server");
  const enc = new TextEncoder(), dec = new TextDecoder();
  let buf = "";
  const readReply = async (): Promise<string> => {
    // A reply is one or more "NNN-..." lines ending with "NNN ..." .
    const chunk = new Uint8Array(4096);
    for (let guard = 0; guard < 200; guard++) {
      const m = /^(\d{3})([ -])(.*)$/m.exec(buf);
      const lines = buf.split("\r\n");
      const done = lines.findIndex((l) => /^\d{3} /.test(l));
      if (m && done >= 0) { const reply = lines.slice(0, done + 1).join("\r\n"); buf = lines.slice(done + 1).join("\r\n"); return reply; }
      const n = await conn.read(chunk);
      if (n === null) throw new Error("server closed the connection");
      dl.step();
      buf += dec.decode(chunk.subarray(0, n));
    }
    throw new Error("reply too long");
  };
  // v12.75 (review g5 C9): whether the message body (the DATA part, ended by the dot line) has been written to the server and
  // its answer has not come yet. An error in that window is the one that cannot say whether the mail went: the server may
  // have queued it and the connection ended before it said so. Marked in the result (after_data), so nothing sends it again.
  let bodyOut = false;
  const send = async (line: string, expect: RegExp, body = false): Promise<string> => {
    dl.step();
    // v12.53: every byte, in as many writes as it takes. One write may take only part of what it is given, which a
    // message of a few lines never met and a message carrying an image would. Each part written starts the step's clock
    // again, so a long message that is still going is not cut.
    const bytes = enc.encode(line + "\r\n");
    for (let at = 0; at < bytes.length;) { at += await conn.write(bytes.subarray(at)); dl.step(); }
    if (body) bodyOut = true;
    const r = await readReply();
    if (body) bodyOut = false;   // answered: a refusal now is the server's own "no", and the mail certainly did not go
    if (!expect.test(r)) throw new Error(`${line.split(" ")[0]}: ${r.split("\r\n").pop()}`);
    return r;
  };
  try {
    dl.step();
    const greet = await readReply();
    if (!/^220/.test(greet)) throw new Error(`greeting: ${greet}`);
    await send(`EHLO prompit-courier`, /^250/);
    const plain = btoa(`\0${cfg.user}\0${cfg.pass}`);
    await send(`AUTH PLAIN ${plain}`, /^235/);
    await send(`MAIL FROM:<${cfg.from}>`, /^250/);
    for (const t of item.to) await send(`RCPT TO:<${t}>`, /^25[01]/);
    await send(`DATA`, /^354/);
    // Dot-stuffing, then the terminator.
    const body = mime.replace(/\r\n\./g, "\r\n..");
    const reply = await send(body + ".", /^250/, true);
    try { await send(`QUIT`, /^221/); } catch { /* polite, not required */ }
    return { ok: true, reply: reply.split("\r\n").pop() ?? reply };
  } catch (e) {
    return { ok: false, error: dl.why() || (e instanceof Error ? e.message : String(e)), ...(bodyOut ? { after_data: true as const } : {}) };
  } finally {
    dl.stop();
    try { conn.close(); } catch { /* */ }
  }
}

/** A PENDING request (no decision fields yet) whose every recipient is on
 *  the route's auto-approve list: the explicit per-recipient opt-out from
 *  the human tap (rule 4). Anything else pending is left for a person. */
function autoApprovable(raw: string, auto: string[]): { item: Approved } | null {
  if (!auto.length) return null;
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw); } catch { return null; }
  if (!o || typeof o !== "object" || o.kind !== "email" || "decided" in o) return null;
  // v12.53: a request that names an image always waits for a person.
  if ((o.image !== undefined && o.image !== null && o.image !== "") || "image_sha256" in o) return null;
  // Next version: and one that names a GIF.
  if (o.gif !== undefined && o.gif !== null && o.gif !== "") return null;
  // v12.85: and one that names a video, whatever the route's list says.
  if ((o.video !== undefined && o.video !== null && o.video !== "") || "video_sha256" in o) return null;
  // Files: and one that names a file.
  if (namesFile(o)) return null;
  const to = (Array.isArray(o.to) ? o.to : [o.to]).map((t) => String(t ?? "").trim().toLowerCase()).filter(Boolean);
  const ok = new Set(auto.map((a) => a.trim().toLowerCase()));
  if (!to.length || !to.every((t) => ok.has(t))) return null;
  // v12.69 (S20): a link waits for a person, as in every other automatic send (NOTIFY_LINK_RE).
  if (NOTIFY_LINK_RE.test(String(o.subject ?? "") + " " + String(o.body ?? ""))) return null;
  const stamped = { ...o, to, decided: "approve", decided_at: new Date().toISOString(), decided_by: "operator", request_sha256: "auto-approve" };
  const parsed = parseApproved(JSON.stringify(stamped));
  if ("error" in parsed) return null;
  parsed.item.decided_by = "auto-approve" as never;
  return parsed;
}

/** One pass over one route: deliver approved/*.json (and auto-approvable
 *  pending ones), file each as sent or failed. Returns what happened, for
 *  the courier to report as metadata. */
/** How old a `.claiming` file must be before it is treated as abandoned
 *  (v11.35 review, MEDIUM). A second courier polling the same outbox - two
 *  scheduled tasks, or a hand-started copy beside the service - would
 *  otherwise file a sibling's IN-FLIGHT send as "interrupted" while the
 *  mail was actually delivered, and the two receipts contradict. An SMTP
 *  send is seconds; five minutes is abandonment. */
export const CLAIM_STALE_MS = 5 * 60_000;

export async function deliverOutbox(route: OutboxRoute, smtp: SmtpConfig, send = smtpSend): Promise<{ sent: string[]; failed: { name: string; why: string }[]; stuck: { name: string; why: string }[]; blocked: string | null; auto: number; held: number }> {
  const sent: string[] = []; const failed: { name: string; why: string }[] = [];
  // #12: mail that WAS sent but could not be filed must never be reported as
  // simply failed -- it left the machine. Kept apart so mailPass can say so.
  const stuck: { name: string; why: string }[] = [];
  // #13: a folder that cannot be LISTED (a permission problem, most often a
  // missing --allow-read) must not read the same as one that does not exist
  // yet. The first is a misconfiguration worth a message; the second is normal.
  let blocked: string | null = null;
  const approvedDir = `${route.outbox}/approved`;
  const work: { name: string; src: string; raw: string; parsed: { item: Approved } | { error: string } }[] = [];
  const nameOk = (n: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,118}\.json$/.test(n);
  const autoLeft = Math.max(0, route.auto_left ?? LEGACY_AUTO_DAILY_MAX);
  let autoTaken = 0, held = 0;
  // A `.claiming` file left over from a poll that died between the SMTP send
  // and the receipt write (#12, amendment). nameOk() rightly never picks it
  // up again - but nothing reported it either, so a person was never told a
  // send may or may not have left the machine. Filed ONCE under failed/ with
  // the honest outcome, and said once through `stuck`; after that it is out
  // of approved/ and out of every future poll.
  try {
    for (const e of Deno.readDirSync(approvedDir)) {
      if (!e.isFile || !/\.json\.claiming$/.test(e.name)) continue;
      const name = e.name.slice(0, -".claiming".length);
      if (!nameOk(name)) continue;
      const src = `${approvedDir}/${e.name}`;
      // Younger than the floor: a live poll may own it. Left for next time.
      let ageMs = Infinity;
      try { const m = Deno.statSync(src).mtime; if (m) ageMs = Date.now() - m.getTime(); } catch { continue; }
      if (ageMs < CLAIM_STALE_MS) continue;
      let raw = ""; try { raw = Deno.readTextFileSync(src); } catch { continue; }
      let base: Record<string, unknown>;
      try { base = JSON.parse(raw); if (!base || typeof base !== "object" || Array.isArray(base)) base = { original: raw.slice(0, 4000) }; }
      catch { base = { original: raw.slice(0, 4000) }; }
      const receipt = { ...base, courier: { at: new Date().toISOString(), outcome: "interrupted", detail: "the courier stopped between sending and filing; whether the mail left this machine is UNKNOWN - check the mailbox's sent folder before re-approving" } };
      try {
        Deno.mkdirSync(`${route.outbox}/failed`, { recursive: true });
        Deno.writeTextFileSync(receiptPath(`${route.outbox}/failed`, name), JSON.stringify(receipt, null, 2) + "\n");
        Deno.removeSync(src);
        stuck.push({ name, why: "interrupted between send and filing on an earlier poll; whether it was sent is UNKNOWN. Filed under failed/ - check the mailbox before re-approving" });
      } catch { /* still there next poll; it is at least named below if listing works */ }
    }
  } catch { /* approved/ absent or unlistable: reported by the block below */ }
  try {
    for (const e of Deno.readDirSync(approvedDir)) {
      if (!e.isFile || !nameOk(e.name)) continue;
      const src = `${approvedDir}/${e.name}`;
      let raw = ""; try { raw = Deno.readTextFileSync(src); } catch { continue; }
      // v12.6: a Discord request is the Discord pass's (discord.ts), not mail:
      // left where it is, never filed here as a malformed email.
      if (isDiscordKind(raw)) continue;
      // v12.50: a Telegram request is telegram.ts's likewise.
      if (isTelegramKind(raw)) continue;
      // A Slack request is slack.ts's likewise.
      if (isSlackKind(raw)) continue;
      work.push({ name: e.name, src, raw, parsed: parseApproved(raw) });
    }
  } catch (err) { if (!(err instanceof Deno.errors.NotFound)) blocked = `cannot read ${approvedDir}: ${err instanceof Error ? err.message : String(err)}`; }
  try {
    for (const e of Deno.readDirSync(route.outbox)) {
      if (!e.isFile || !nameOk(e.name)) continue;
      const src = `${route.outbox}/${e.name}`;
      let raw = ""; try { raw = Deno.readTextFileSync(src); } catch { continue; }
      const auto = autoApprovable(raw, route.auto_approve_to ?? []);
      // v12.69 (S20): only as many as today's cap has left; the rest stay where they are, for the operator.
      if (auto && autoTaken < autoLeft) { work.push({ name: e.name, src, raw, parsed: auto }); autoTaken++; }
      else if (auto) held++;
    }
  } catch (err) { if (!blocked && !(err instanceof Deno.errors.NotFound)) blocked = `cannot read ${route.outbox}: ${err instanceof Error ? err.message : String(err)}`; }
  for (const { name, src, raw, parsed } of work) {
    const e = { name };
    // #12: claim the file BEFORE sending. A crash, or a failed receipt write,
    // between the SMTP send and filing used to leave the source in approved/
    // to be sent again next poll -- an at-most-once send became at-least-once.
    // The claimed name does not match nameOk, so a leftover from a crash is
    // never picked up again; it is reported below as stuck, for a person to
    // resolve by hand, which is the honest outcome, not a silent resend.
    const claimed = `${src}.claiming`;
    try { Deno.renameSync(src, claimed); } catch { continue; }
    // v12.29 (the bug sweep): a rename keeps the request's own time; the claim is stamped now, so a
    // second courier never reads a live claim as a dead one.
    stampClaim(claimed, new Date());
    const why = "error" in parsed ? parsed.error : allowlistVerdict(parsed.item.to, route.allow_to);
    let outcome: { ok: true; reply: string } | { ok: false; error: string };
    if (why) outcome = { ok: false, error: why };
    else {
      const item = (parsed as { item: Approved }).item;
      const messageId = `${crypto.randomUUID()}@prompit.local`;
      // v12.69 (B35): nothing thrown here leaves the file claimed. A throw used to end the pass with the file still
      // `.claiming`, filed five minutes later as "interrupted, whether it was sent is UNKNOWN" about a mail that was
      // never built. Built first: a mail that could not be built was certainly not sent.
      let mime: string | null = null, buildErr = "";
      try { mime = buildMime(item, smtp.from, messageId); }
      catch (err) { buildErr = err instanceof Error ? err.message : String(err); }
      if (mime === null) outcome = { ok: false, error: `could not be built, so it was not sent: ${buildErr}` };
      else {
        try {
          const r = await send(smtp, item, mime);
          outcome = r.ok ? { ok: true, reply: `${messageId} · ${r.reply}` } : r;
        } catch (err) {
          outcome = { ok: false, error: `the send failed part way (${err instanceof Error ? err.message : String(err)}); whether it left this machine is UNKNOWN, check the mailbox's sent folder before approving it again` };
        }
      }
    }
    const folder = outcome.ok ? "sent" : "failed";
    try { Deno.mkdirSync(`${route.outbox}/${folder}`, { recursive: true }); } catch { /* exists */ }
    const decidedBy = "item" in parsed ? parsed.item.decided_by : "operator";
    // The receipt carries the original as data. A malformed original (the
    // reason it failed, possibly) is kept as text rather than re-parsed —
    // the first version threw here and left the file in approved/ for ever.
    let base: Record<string, unknown>;
    try { base = JSON.parse(raw); if (!base || typeof base !== "object" || Array.isArray(base)) base = { original: raw.slice(0, 4000) }; }
    catch { base = { original: raw.slice(0, 4000) }; }
    const receipt = { ...base, ...(decidedBy === "auto-approve" ? { decided: "approve", decided_by: "auto-approve", decided_at: new Date().toISOString() } : {}), courier: { at: new Date().toISOString(), outcome: outcome.ok ? "sent" : "failed", detail: outcome.ok ? outcome.reply : outcome.error } };
    try {
      // v12.29 (the bug sweep): never over an earlier receipt of the same name.
      Deno.writeTextFileSync(receiptPath(`${route.outbox}/${folder}`, e.name), JSON.stringify(receipt, null, 2) + "\n");
      Deno.removeSync(claimed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // #12: the send already happened if outcome.ok -- this must never read
      // as "NOT sent" to whoever reads the courier's messages.
      if (outcome.ok) stuck.push({ name: e.name, why: `sent, but could not be filed (${msg}); the claimed copy is at ${claimed} -- delete it by hand once you confirm the send` });
      else failed.push({ name: e.name, why: `could not file the receipt: ${msg}` });
      continue;
    }
    if (outcome.ok) sent.push(e.name); else failed.push({ name: e.name, why: outcome.error });
  }
  return { sent, failed, stuck, blocked, auto: autoTaken, held };
}
