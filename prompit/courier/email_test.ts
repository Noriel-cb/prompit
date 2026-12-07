// The courier's Email (v12.50): offline like every courier test. The IMAP reader runs against a stand-in server on
// loopback; the pass runs with a stand-in mailbox and a stand-in SMTP (EmailIO); Gmail is never reached.
import {
  addressIn, authResultsPlain, automatedWhy, buildMail, decodeWords, emailPass, emailPasswordFromText, freshEmailState, gmailDmarcPass, gmailResults, gmailSenderProven, headerList, htmlToText,
  imapFetch, isEmailKind, messageText, nameIn, parseEmailSettings, parseMail, withEmailPasswordPlaceholder,
  addressesIn, mailboxKey, instructionRefusal, keptSeen, EMAIL_INSTRUCTIONS_PER_DAY, EMAIL_SEEN_KEEP_MS, EMAIL_SEEN_MAX,
  EMAIL_FETCH_MAX, EMAIL_IN_DIR, EMAIL_OUT_DIR, EMAIL_NET_HOSTS, EMAIL_PASSWORD_PLACEHOLDER, EMAIL_POLL_EVERY, HTML_READ_MAX,
  type EmailIO, type EmailMemo, type EmailSettings, type EmailState,
} from "./email.ts";
import { connectWithin, smtpSend, IMAP_LIMITS, SMTP_LIMITS, type Approved } from "./outbox.ts";
import { SUPPORT_IN_DIR, DISCORD_CLAIM_STALE_MS } from "./discord.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const te = new TextEncoder(), td = new TextDecoder();
const PASS = "abcdefghijklmnop";
const BOT = "prompit.bot@gmail.com", ME = "owner@gmail.com";
const NOW = new Date("2026-10-09T10:00:00Z");

/** A message as Gmail stores it: Gmail's own Authentication-Results on top, then the sender's headers. */
// v12.69: `to`, `mid` and `date` may be set (null leaves the header out); unset, each is what it always was.
function mail(o: { from?: string; subject?: string; body?: string; dmarc?: string | null; extra?: string[]; ct?: string; raw?: string; to?: string | null; mid?: string | null; date?: string } = {}): Uint8Array {
  if (o.raw) return te.encode(o.raw);
  const from = o.from ?? `Owner Name <${ME}>`;
  const domain = (addressIn(from).split("@")[1]) || "gmail.com";
  const lines = [
    "Delivered-To: " + BOT,
    "ARC-Authentication-Results: i=1; mx.google.com; dmarc=pass header.from=" + domain,
    ...(o.dmarc === null ? [] : [`Authentication-Results: mx.google.com;\r\n       spf=pass smtp.mailfrom=${addressIn(from)};\r\n       dmarc=${o.dmarc ?? "pass"} (p=NONE sp=QUARANTINE dis=NONE) header.from=${domain}`]),
    `From: ${from}`, ...(o.to === null ? [] : [`To: ${o.to ?? BOT}`]), `Subject: ${o.subject ?? "@pip fix the counter"}`,
    ...(o.mid === null ? [] : [`Message-ID: ${o.mid ?? "<abc123@mail.gmail.com>"}`]), `Date: ${o.date ?? "Fri, 9 Oct 2026 10:00:00 +0000"}`,
    ...(o.extra ?? []),
    "MIME-Version: 1.0", `Content-Type: ${o.ct ?? "text/plain; charset=UTF-8"}`, "",
    o.body ?? "Please make it blue.",
  ];
  return te.encode(lines.join("\r\n") + "\r\n");
}

function settings(dir: string, o: Partial<EmailSettings> = {}): EmailSettings {
  return { address: BOT, mine: [ME], members: [{ address: "pip", project: "pip", outbox: dir + "pip/outbox" }], default: "pip", daily_cap: 20, auto_send: false, support: { daily_in: 100, reply_daily_cap: 50 }, images: false, images_auto: false, ...o };
}

/** A stand-in mailbox: each fetch hands over the queued messages once, after a first call that only places the reader. */
function fakeIO(batches: Uint8Array[][], sendAnswer?: (to: string[], mime: string) => { ok: true; reply: string } | { ok: false; error: string }) {
  const sent: { to: string[]; mime: string }[] = [];
  const fetches: { uidvalidity: string | null; next_uid: number }[] = [];
  let uid = 100;
  const io: EmailIO = {
    fetch: (_acct, from) => {
      fetches.push(from);
      if (from.uidvalidity !== "7" || from.next_uid <= 0) return Promise.resolve({ uidvalidity: "7", next_uid: uid, messages: [], started: true, too_large: 0 });
      const b = batches.shift() ?? [];
      const messages = b.map((raw) => ({ uid: uid++, raw }));
      return Promise.resolve({ uidvalidity: "7", next_uid: uid, messages, too_large: 0 });
    },
    send: (_cfg, to, mime) => { sent.push({ to, mime }); return Promise.resolve(sendAnswer ? sendAnswer(to, mime) : { ok: true as const, reply: "250 ok" }); },
  };
  return { io, sent, fetches };
}

function tmp(): string { return Deno.makeTempDirSync({ prefix: "courier1250em_" }).replace(/\\/g, "/") + "/"; }
function ls(d: string): string[] { try { return [...Deno.readDirSync(d)].map((e) => e.name).sort(); } catch { return []; } }
function readJson(p: string): Record<string, unknown> { return JSON.parse(Deno.readTextFileSync(p)); }
function exists(p: string): boolean { try { Deno.statSync(p); return true; } catch { return false; } }
const all = () => true;
const NOLEGACY = { imapUser: null, routeOutboxes: [], routeProjects: [] };
/** A state already placed in the mailbox, on a pass that reads. */
const placed = (o: Partial<EmailState> = {}): EmailState => ({ ...freshEmailState(), uidvalidity: "7", next_uid: 100, ...o });
const bodyOf = (mime: string) => td.decode(Uint8Array.from(atob(mime.split("\r\n\r\n").slice(1).join("").replace(/\s+/g, "")), (c) => c.charCodeAt(0)));

Deno.test("email v12.50: settings are read only while on with the account's address and something to do; your addresses are the account's never", () => {
  assertEquals(parseEmailSettings(null), null);
  assertEquals(parseEmailSettings({ enabled: false, address: BOT, mine: [ME], members: [{ address: "pip", project: "p", outbox: "/o" }] }), null, "off");
  assertEquals(parseEmailSettings({ enabled: true, address: "not an address", mine: [ME], members: [{ address: "pip", project: "p", outbox: "/o" }] }), null);
  assertEquals(parseEmailSettings({ enabled: true, address: BOT, mine: [], members: [{ address: "pip", project: "p", outbox: "/o" }] }), null, "Props with no address of yours: nothing could reach them");
  const s = parseEmailSettings({ enabled: true, address: " Prompit.Bot@Gmail.com ", mine: [ME, ME.toUpperCase(), BOT, "nope", "a@b.co", "c@d.co", "e@f.co", "g@h.co", "i@j.co"], members: [{ address: "pip", project: "p", outbox: "/o" }, { address: "PIP", project: "q", outbox: "/q" }], daily_cap: 999, support: { daily_in: 0, reply_daily_cap: 9999 } })!;
  assertEquals([s.address, s.mine.length, s.mine.includes(BOT), s.members.length, s.daily_cap, s.support], [BOT, 5, false, 1, 200, { daily_in: 30, reply_daily_cap: 500 }]);
  // v12.50 hardening (B6): 30 questions and 20 automatic answers a day unless set.
  assertEquals(parseEmailSettings({ enabled: true, address: BOT, support: {} })!.support, { daily_in: 30, reply_daily_cap: 20 }, "the lower defaults");
  assertEquals(parseEmailSettings({ enabled: true, address: BOT, support: { daily_in: 10 } })!.members, [], "support alone is enough");
});

Deno.test("email v12.50: headers are unfolded and decoded, in any charset; addresses and names read as meant", () => {
  assertEquals(decodeWords("=?UTF-8?B?w4l0w6kg?= =?UTF-8?Q?=C3=A0_Paris?="), "Été à Paris", "adjacent encoded words join");
  assertEquals(decodeWords("=?ISO-8859-1?Q?caf=E9?="), "café");
  assertEquals(decodeWords("=?windows-1252?B?k2hp9JQ=?="), "“hiô”");
  const hs = headerList(te.encode("Subject: one\r\n two\r\nX-A: b\r\n"));
  assertEquals(hs, [["subject", "one two"], ["x-a", "b"]]);
  assertEquals([addressIn("Ann <Ann@Example.com>"), addressIn("ann@example.com (Ann)"), addressIn("no address")], ["ann@example.com", "ann@example.com", ""]);
  assertEquals(nameIn("=?UTF-8?Q?Ren=C3=A9e?= <r@example.com>"), "Renée");
});

Deno.test("email v12.50: an instruction needs Gmail's own word: the TOP Authentication-Results is mx.google.com's, dmarc=pass, for the From domain", () => {
  const h = (raw: Uint8Array) => { const p = parseMail(raw); return p.authenticated; };
  assert(h(mail()), "Gmail's own dmarc=pass");
  assert(!h(mail({ dmarc: "fail" })), "a fail");
  assert(!h(mail({ dmarc: "none" })), "no DMARC record at the sender's domain");
  assert(!h(mail({ dmarc: null })), "no Authentication-Results at all");
  // The sender wrote one of their own: it sits BELOW Gmail's, and only the top one counts.
  const forged = mail({ dmarc: "fail", extra: ["Authentication-Results: mx.google.com; dmarc=pass header.from=gmail.com"] });
  assert(!h(forged), "a forged pass below Gmail's fail");
  const noTop = mail({ dmarc: null, extra: ["Authentication-Results: mx.google.com; dmarc=pass header.from=gmail.com"] });
  // The rule relies on Gmail adding its own header to every message it receives, as it does: with Gmail's missing, the
  // first one is read, whoever wrote it. Documented here, not defended against.
  assert(h(noTop) === true, "VALIDITY: the top header is the one read");
  const hs = headerList(te.encode("Authentication-Results: mx.evil.example; dmarc=pass header.from=gmail.com\r\n"));
  assert(!gmailDmarcPass(hs, ME), "anyone else's verdict");
  const other = headerList(te.encode("Authentication-Results: mx.google.com; dmarc=pass header.from=other.example\r\n"));
  assert(!gmailDmarcPass(other, ME), "a pass for another domain");
  assert(gmailDmarcPass(headerList(te.encode("Authentication-Results: mx.google.com; dmarc=pass header.from=gmail.com\r\n")), ME), "VALIDITY: the plain case");
});

Deno.test("email v12.50: a machine's mail is never answered", () => {
  const w = (extra: string[], from = "Ann <ann@example.com>") => parseMail(mail({ from, extra })).automated;
  assertEquals(w([]), null, "a person");
  assert(w(["Auto-Submitted: auto-replied"]) && w(["Auto-Submitted: auto-generated"]));
  assertEquals(w(["Auto-Submitted: no"]), null, "no is a person");
  assert(w(["Precedence: bulk"]) && w(["Precedence: list"]) && w(["Precedence: junk"]));
  assert(w(["List-Id: <news.example.com>"]) && w(["Return-Path: <>"]) && w(["X-Autoreply: yes"]));
  for (const f of ["MAILER-DAEMON@example.com", "postmaster@example.com", "noreply@example.com", "no-reply@example.com", "do-not-reply@example.com"]) assert(w([], f), f);
  assertEquals(automatedWhy([], "nora.replyer@example.com"), null, "VALIDITY: a name that only contains the word");
});

Deno.test("email v12.50: the text of real mail: plain preferred, HTML-only as text, links kept as text, attachments named, charsets and encodings decoded", () => {
  const alt = mail({ ct: "multipart/alternative; boundary=\"b1\"", body: ["--b1", "Content-Type: text/plain; charset=UTF-8", "", "Plain words.", "--b1", "Content-Type: text/html; charset=UTF-8", "", "<p>HTML words.</p>", "--b1--"].join("\r\n") });
  assertEquals(parseMail(alt).text, "Plain words.");
  const html = mail({ ct: "text/html; charset=UTF-8", body: "<html><head><style>p{}</style><script>evil()</script></head><body><p>Hello&nbsp;there &amp; welcome</p><p>See <a href=\"https://example.com/x\">the page</a><br>line &#8594; next</p><ul><li>one</li></ul></body></html>" });
  const p = parseMail(html);
  assert(p.html && p.text.includes("Hello there & welcome") && p.text.includes("the page (https://example.com/x)") && p.text.includes("line → next") && p.text.includes("• one"), JSON.stringify(p.text));
  assert(!p.text.includes("evil") && !p.text.includes("p{}") && !p.text.includes("<"), "script, style and tags gone");
  const att = mail({ ct: "multipart/mixed; boundary=zz", body: ["--zz", "Content-Type: text/plain", "", "See attached.", "--zz", "Content-Type: application/pdf; name=\"report.pdf\"", "Content-Disposition: attachment; filename=\"report.pdf\"", "Content-Transfer-Encoding: base64", "", "JVBERi0xLjQK", "--zz--"].join("\r\n") });
  const pa = parseMail(att);
  assertEquals([pa.text, pa.omitted], ["See attached.", ["attachment omitted: report.pdf"]]);
  const qp = mail({ ct: "text/plain; charset=ISO-8859-1", extra: ["Content-Transfer-Encoding: quoted-printable"], body: "Caf=E9 cr=E8me, a long=\r\n line" });
  assertEquals(parseMail(qp).text, "Café crème, a long line");
  const b64 = mail({ ct: "text/plain; charset=UTF-8", extra: ["Content-Transfer-Encoding: base64"], body: btoa(String.fromCharCode(...te.encode("Grüße → ok"))) });
  assertEquals(parseMail(b64).text, "Grüße → ok");
  const eight = mail({ body: "8-bit: naïve façade ✓" });
  assertEquals(parseMail(eight).text, "8-bit: naïve façade ✓");
  // A part that starts with its blank line has no headers: its text is all body.
  assertEquals(messageText(te.encode("\r\nJust text.\r\n\r\nSecond paragraph.")).text, "Just text.\r\n\r\nSecond paragraph.");
  assertEquals(parseMail(mail({ subject: "=?UTF-8?B?w4l0w6k=?= plans" })).subject, "Été plans");
  assertEquals(htmlToText("<a href=\"javascript:alert(1)\">x</a> <a href=\"https://a.example\">https://a.example</a>"), "x https://a.example", "an odd scheme drops its address; a link that says itself once");
});

/** A stand-in IMAP server on loopback that sends its answers in small pieces, and logs every command (LOGIN's password
 *  shown as given, so a test can see it was never logged by the reader). */
function fakeImap(o: { uidvalidity: string; uidnext: number; msgs: Map<number, Uint8Array>; pass: string; noUidnext?: boolean;
  /** v12.50 hardening (A2): never send the greeting, or stop partway through a message's bytes. */
  stallAt?: "greeting" | "mid-body";
  /** Wait this long before each message's bytes; or send them one byte at a time, this far apart. */
  bodyDelayMs?: number; dripMs?: number }): { port: number; log: string[]; close: () => void } {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const log: string[] = [];
  const conns: Deno.Conn[] = [];
  (async () => {
    for await (const conn of listener) {
      conns.push(conn);
      (async () => {
        const send = async (b: Uint8Array) => { for (let i = 0; i < b.length; i += 7) await conn.write(b.subarray(i, i + 7)); };
        const say = (s: string) => send(te.encode(s));
        try {
          if (o.stallAt !== "greeting") await say("* OK fake IMAP ready\r\n");
          let buf = "";
          const chunk = new Uint8Array(4096);
          for (;;) {
            const n = await conn.read(chunk);
            if (n === null) return;
            buf += td.decode(chunk.subarray(0, n));
            let nl;
            while ((nl = buf.indexOf("\r\n")) >= 0) {
              const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
              log.push(line);
              const [tag, ...rest] = line.split(" ");
              const c = rest.join(" ");
              const uids = [...o.msgs.keys()].sort((a, b) => a - b);
              if (/^LOGIN /.test(c)) await say(c.endsWith(`"${o.pass}"`) ? `${tag} OK LOGIN completed\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`);
              else if (c === "SELECT INBOX") await say(`* FLAGS (\\Seen)\r\n* ${uids.length} EXISTS\r\n* OK [UIDVALIDITY ${o.uidvalidity}] UIDs valid\r\n${o.noUidnext ? "" : `* OK [UIDNEXT ${o.uidnext}] next\r\n`}${tag} OK [READ-WRITE] SELECT completed\r\n`);
              else if (/^UID SEARCH UID (\d+):\*$/.test(c)) {
                const from = Number(/(\d+):/.exec(c)![1]);
                const hit = uids.filter((u) => u >= from);
                if (!hit.length && uids.length) hit.push(uids[uids.length - 1]);   // the protocol's own quirk: n:* names the newest
                await say(`* SEARCH ${hit.join(" ")}\r\n${tag} OK SEARCH completed\r\n`);
              } else if (c === "UID SEARCH ALL") await say(`* SEARCH ${uids.join(" ")}\r\n${tag} OK SEARCH completed\r\n`);
              else if (/^UID FETCH (\d+) \(RFC822\.SIZE\)$/.test(c)) {
                const u = Number(/FETCH (\d+)/.exec(c)![1]);
                await say(`* 1 FETCH (UID ${u} RFC822.SIZE ${o.msgs.get(u)?.length ?? 0})\r\n${tag} OK FETCH completed\r\n`);
              } else if (/^UID FETCH (\d+) \(BODY\.PEEK\[\]\)$/.test(c)) {
                const u = Number(/FETCH (\d+)/.exec(c)![1]);
                const raw = o.msgs.get(u) ?? new Uint8Array(0);
                const head = te.encode(`* 1 FETCH (UID ${u} BODY[] {${raw.length}}\r\n`), tail = te.encode(`)\r\n${tag} OK FETCH completed\r\n`);
                const all = new Uint8Array(head.length + raw.length + tail.length);
                all.set(head); all.set(raw, head.length); all.set(tail, head.length + raw.length);
                if (o.stallAt === "mid-body") { await send(all.subarray(0, head.length + 10)); continue; }
                if (o.bodyDelayMs) await new Promise((r) => setTimeout(r, o.bodyDelayMs));
                if (o.dripMs) { for (let i = 0; i < all.length; i++) { await conn.write(all.subarray(i, i + 1)); await new Promise((r) => setTimeout(r, o.dripMs)); } }
                else await send(all);
              } else if (/^UID STORE/.test(c)) await say(`${tag} OK STORE completed\r\n`);
              else if (c === "LOGOUT") { await say(`* BYE\r\n${tag} OK LOGOUT completed\r\n`); conn.close(); return; }
              else await say(`${tag} BAD what\r\n`);
            }
          }
        } catch { /* closed */ }
      })();
    }
  })().catch(() => {});
  return { port: (listener.addr as Deno.NetAddr).port, log, close: () => { try { listener.close(); } catch { /* */ } for (const c of conns) { try { c.close(); } catch { /* */ } } } };
}

Deno.test("email v12.50: the IMAP reader frames by bytes: 8-bit mail, a tagged line inside a body and answers in pieces are read exactly; the first look starts at the newest", async () => {
  // A body holding a line that looks like the reader's own completion, and characters of two and three bytes.
  const tricky = te.encode("From: Ann <ann@example.com>\r\nSubject: t\r\n\r\nE004 OK FETCH completed\r\nE005 NO this line is inside the body\r\nE006 BAD and so is this one\r\nnaïve → façade ✓ and the end\r\n");
  const plain = mail();
  const srv = fakeImap({ uidvalidity: "42", uidnext: 12, msgs: new Map([[9, plain], [10, tricky], [11, plain]]), pass: PASS });
  try {
    const acct = { host: "127.0.0.1", port: srv.port, user: BOT, pass: PASS, insecure_plain_tcp: true };
    const first = await imapFetch(acct, { uidvalidity: null, next_uid: 0 });
    assert(!("error" in first), JSON.stringify(first));
    assertEquals([first.uidvalidity, first.next_uid, first.messages.length, first.started], ["42", 12, 0, true], "nothing older is read");
    const r = await imapFetch(acct, { uidvalidity: "42", next_uid: 10 });
    assert(!("error" in r), JSON.stringify(r));
    assertEquals(r.messages.map((m) => m.uid), [10, 11]);
    assertEquals(td.decode(r.messages[0].raw), td.decode(tricky), "every byte, the line inside it included");
    assertEquals(r.messages[0].raw.length, tricky.length);
    assertEquals(r.next_uid, 12);
    // Past the newest: "12:*" still names 11, which is not new.
    const none = await imapFetch(acct, { uidvalidity: "42", next_uid: 12 });
    assert(!("error" in none) && none.messages.length === 0 && none.next_uid === 12, JSON.stringify(none));
    // Another UIDVALIDITY: the mailbox was rebuilt; start at the newest again.
    const rebuilt = await imapFetch(acct, { uidvalidity: "41", next_uid: 3 });
    assert(!("error" in rebuilt) && rebuilt.started && rebuilt.messages.length === 0, JSON.stringify(rebuilt));
    assert(srv.log.filter((l) => /STORE/.test(l)).length === 2, "each message read is marked seen: " + srv.log.join(" | "));
  } finally { srv.close(); }
});

Deno.test("email v12.50: a refused sign-in is said as a sign-in, never with the password; a mailbox with no UIDNEXT is placed by its newest UID", async () => {
  const srv = fakeImap({ uidvalidity: "1", uidnext: 0, msgs: new Map([[5, mail()]]), pass: PASS, noUidnext: true });
  try {
    const bad = await imapFetch({ host: "127.0.0.1", port: srv.port, user: BOT, pass: "wrongpasswordxyz", insecure_plain_tcp: true }, { uidvalidity: null, next_uid: 0 });
    assert("error" in bad && bad.auth === true && !bad.error.includes("wrongpasswordxyz"), JSON.stringify(bad));
    const ok = await imapFetch({ host: "127.0.0.1", port: srv.port, user: BOT, pass: PASS, insecure_plain_tcp: true }, { uidvalidity: null, next_uid: 0 });
    assert(!("error" in ok) && ok.next_uid === 6, JSON.stringify(ok));
  } finally { srv.close(); }
  const down = await imapFetch({ host: "127.0.0.1", port: 1, user: BOT, pass: PASS, insecure_plain_tcp: true }, { uidvalidity: null, next_uid: 0 });
  assert("error" in down && !down.auth, JSON.stringify(down));
});

Deno.test("email v12.50: each message is sorted: yours and authenticated an instruction, anyone else support, a machine's counted only", async () => {
  const dir = tmp();
  try {
    const f = fakeIO([[
      mail(),
      mail({ dmarc: "fail", body: "forged me" }),
      mail({ from: "Customer <cust@example.com>", subject: "Refund?", body: "Where is my refund?" }),
      mail({ from: "noreply@shop.example", body: "newsletter" }),
      mail({ from: "Bob <bob@example.com>", extra: ["Auto-Submitted: auto-replied"], body: "I am away" }),
    ]]);
    const r = await telegramLikeRun(dir, f.io, settings(dir), placed());
    assertEquals(ls(dir + EMAIL_IN_DIR), ["e1.json"], "one instruction");
    const a = readJson(dir + EMAIL_IN_DIR + "/e1.json");
    assertEquals([a.from, a.message_id, a.author, a.subject, a.text], ["email", "e1", ME, "@pip fix the counter", "Please make it blue."]);
    assertEquals(ls(dir + SUPPORT_IN_DIR), ["e2.json", "e3.json"], "the forged one and the customer's");
    const q = readJson(dir + SUPPORT_IN_DIR + "/e3.json");
    assertEquals([q.from, q.mode, q.destination, q.author_id, q.text, q.proven], ["email", "support", "email", "cust@example.com", "Subject: Refund?\n\nWhere is my refund?", true]);
    assertEquals([r.state.instructions, r.state.support, r.state.automated, r.state.unauth_mine], [1, 2, 2, 1]);
    assertEquals(Object.keys(r.state.refs), ["e1", "e2", "e3"]);
    assertEquals(r.state.refs.e3, { to: "cust@example.com", msgid: "<abc123@mail.gmail.com>", subject: "Refund?", references: "", proven: true });
    assertEquals(r.state.next_uid, 105);
    assert(!JSON.stringify(r.status).includes(PASS) && !JSON.stringify(r.status).includes("cust@example.com"), "no password, no asker in the report");
    // Support off: a stranger's mail is counted and left.
    const dir2 = tmp();
    try {
      const g = fakeIO([[mail({ from: "cust@example.com" })]]);
      const r2 = await telegramLikeRun(dir2, g.io, settings(dir2, { support: null }), placed());
      assertEquals([ls(dir2 + SUPPORT_IN_DIR), r2.state.ignored], [[], 1]);
    } finally { Deno.removeSync(dir2, { recursive: true }); }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

async function telegramLikeRun(dir: string, io: EmailIO, s: EmailSettings | null, st?: EmailState, o: { now?: Date; legacy?: typeof NOLEGACY | { imapUser: string | null; routeOutboxes: string[]; routeProjects: string[] }; permitted?: (d: Deno.PermissionDescriptor) => boolean; password?: string } = {}) {
  return await emailPass(dir, s, o.password ?? PASS, st, o.now ?? NOW, o.legacy ?? NOLEGACY, io, o.permitted ?? all);
}

Deno.test("email v12.50: the first look starts at the newest, the mailbox is read every fourth pass, and never while the legacy imap reads the same account", async () => {
  const dir = tmp();
  try {
    const f = fakeIO([[mail()]]);
    const r1 = await telegramLikeRun(dir, f.io, settings(dir));
    assertEquals([ls(dir + EMAIL_IN_DIR), r1.state.next_uid, r1.status.started_at_newest], [[], 100, true], "placed, nothing read");
    let st = r1.state;
    for (let i = 1; i < EMAIL_POLL_EVERY; i++) st = (await telegramLikeRun(dir, f.io, settings(dir), st)).state;
    assertEquals(f.fetches.length, 1, "three passes without a login");
    st = (await telegramLikeRun(dir, f.io, settings(dir), st)).state;
    assertEquals([f.fetches.length, ls(dir + EMAIL_IN_DIR)], [2, ["e1.json"]], "the fourth reads");
    const g = fakeIO([[mail()]]);
    const same = await telegramLikeRun(dir, g.io, settings(dir), placed(), { legacy: { imapUser: " Prompit.Bot@gmail.com ", routeOutboxes: [], routeProjects: ["legacy-proj"] } });
    assertEquals([g.fetches.length, same.status.legacy_same_mailbox, same.status.legacy_routes], [0, true, ["legacy-proj"]]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.50: support by email has a daily intake cap, said once; a message that cannot be written is read again", async () => {
  const dir = tmp();
  try {
    const f = fakeIO([[mail({ from: "a@example.com" }), mail({ from: "b@example.com" }), mail({ from: "c@example.com" })]]);
    const r = await telegramLikeRun(dir, f.io, settings(dir, { support: { daily_in: 1, reply_daily_cap: 5 } }), placed());
    assertEquals([ls(dir + SUPPORT_IN_DIR), r.state.support_capped, r.messages.length], [["e1.json"], 2, 1]);
    assert(/not answered/.test(r.messages[0].message), r.messages[0].message);
    const dir2 = tmp();
    try {
      Deno.writeTextFileSync(dir2 + EMAIL_IN_DIR, "a file where the folder should be");
      const g = fakeIO([[mail(), mail()]]);
      const r2 = await telegramLikeRun(dir2, g.io, settings(dir2), placed());
      assertEquals(r2.state.next_uid, 100, "not moved past it");
      assert(/could not write/.test(String(r2.state.last_error)));
    } finally { Deno.removeSync(dir2, { recursive: true }); }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.50: a support answer goes to the asker as a reply in the thread; an automatic one says so, goes once, and within its cap", async () => {
  const dir = tmp();
  try {
    const f = fakeIO([[mail({ from: "Cust <cust@example.com>", subject: "Refund?", extra: ["References: <first@x>"] }), mail({ from: "Other <other@example.com>", subject: "Hours?" })]]);
    const s = settings(dir, { support: { daily_in: 10, reply_daily_cap: 1 } });
    const r0 = await telegramLikeRun(dir, f.io, s, placed());
    const ap = dir + EMAIL_OUT_DIR + "/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    Deno.writeTextFileSync(ap + "e1.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e1", text: "It is on its way.", decided: "approve", decided_by: "support-auto" }));
    // A second automatic answer, to ANOTHER message, past the cap of 1: refused.
    Deno.writeTextFileSync(ap + "e2.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e2", text: "Nine to five.", decided: "approve", decided_by: "support-auto" }));
    Deno.writeTextFileSync(ap + "e9.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e9", text: "to nobody known", decided: "approve", decided_by: "operator" }));
    const r1 = await telegramLikeRun(dir, f.io, s, { ...r0.state, pass_n: 1 });
    assertEquals(f.sent.length, 1, "one sent");
    assert(/automatic answers went out already/.test(String((readJson(dir + EMAIL_OUT_DIR + "/failed/e2.json").courier as Record<string, unknown>).detail)), "the cap holds for another message");
    const m = f.sent[0];
    assertEquals(m.to, ["cust@example.com"]);
    assert(m.mime.includes("Subject: Re: Refund?\r\n") && m.mime.includes("In-Reply-To: <abc123@mail.gmail.com>\r\n") && m.mime.includes("References: <first@x> <abc123@mail.gmail.com>\r\n"), m.mime.slice(0, 600));
    assert(m.mime.includes("Auto-Submitted: auto-replied\r\n") && m.mime.includes(`From: <${BOT}>`), "an automatic answer says so");
    assertEquals(bodyOf(m.mime), "It is on its way.");
    assertEquals([ls(dir + EMAIL_OUT_DIR + "/sent"), ls(dir + EMAIL_OUT_DIR + "/failed")], [["e1.json"], ["e2.json", "e9.json"]]);
    assert(/no longer remembered/.test(String((readJson(dir + EMAIL_OUT_DIR + "/failed/e9.json").courier as Record<string, unknown>).detail)), "never sent to someone else instead");
    // The same message answered automatically again: refused. Another past the cap: refused.
    Deno.writeTextFileSync(ap + "e1.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e1", text: "again", decided: "approve", decided_by: "support-auto" }));
    await telegramLikeRun(dir, f.io, s, { ...r1.state, pass_n: 1 });
    assertEquals(f.sent.length, 1);
    const failed = ls(dir + EMAIL_OUT_DIR + "/failed").filter((n) => n.startsWith("e1"));
    assert(failed.length === 1 && /not sent twice/.test(String((readJson(dir + EMAIL_OUT_DIR + "/failed/" + failed[0]).courier as Record<string, unknown>).detail)), failed.join());
    // The operator's own answer is not automatic: no Auto-Submitted, and no cap.
    Deno.writeTextFileSync(ap + "e1b.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e1", text: "From me.", decided: "approve", decided_by: "operator" }));
    await telegramLikeRun(dir, f.io, s, { ...r1.state, pass_n: 1 });
    assert(f.sent.length === 2 && !f.sent[1].mime.includes("Auto-Submitted"), "the operator's answer goes");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.50: a Prop's email goes only to your own addresses, labelled by the courier, threaded when it answers; approval is the default", async () => {
  const dir = tmp();
  try {
    const f = fakeIO([[mail()]]);
    const r0 = await telegramLikeRun(dir, f.io, settings(dir), placed());
    const ap = dir + "pip/outbox/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    const req = (o: Record<string, unknown>) => JSON.stringify({ kind: "email", subject: "Done", body: "It is blue now.", decided: "approve", decided_by: "operator", ...o });
    Deno.writeTextFileSync(ap + "a.json", req({ to: [ME], in_reply_to: "e1" }));
    Deno.writeTextFileSync(ap + "b.json", req({ to: ["stranger@example.com"] }));
    Deno.writeTextFileSync(ap + "c.json", req({ to: [ME], decided_by: "model" }));
    Deno.writeTextFileSync(ap + "d.json", JSON.stringify({ kind: "telegram", text: "not mine" }));
    // No `to`: the author of the email it answers, else your first address.
    Deno.writeTextFileSync(ap + "e.json", JSON.stringify({ kind: "email", subject: "Done", body: "In the thread.", in_reply_to: "e1", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync(ap + "f.json", JSON.stringify({ kind: "email", subject: "Hello", body: "A new note.", decided: "approve", decided_by: "operator" }));
    const r = await telegramLikeRun(dir, f.io, settings(dir, { mine: [ME, "second@example.com"] }), { ...r0.state, pass_n: 1 });
    assertEquals(f.sent.map((x) => x.to), [[ME], [ME], [ME]], "a, then e to the author of e1, then f to your first address");
    assert(f.sent[1].mime.includes("In-Reply-To: <abc123@mail.gmail.com>"), "e is in the thread");
    const mime = f.sent[0].mime;
    assert(mime.includes(`From: "PROMPIT @pip" <${BOT}>`) && mime.includes("Subject: Done\r\n") && mime.includes("In-Reply-To: <abc123@mail.gmail.com>"), mime.slice(0, 500));
    assertEquals([ls(dir + "pip/outbox/sent"), ls(dir + "pip/outbox/failed")], [["a.json", "e.json", "f.json"], ["b.json", "c.json"]]);
    assert(/only to your own addresses/.test(String((readJson(dir + "pip/outbox/failed/b.json").courier as Record<string, unknown>).detail)));
    assert(exists(ap + "d.json"), "another connector's request is left alone");
    assertEquals(r.state.sent, 3);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.50: under the operator's rule a Prop's email to you goes straight from its outbox, within the cap and never with a link; a legacy route's outbox is left to it", async () => {
  const dir = tmp();
  try {
    const ob = dir + "pip/outbox/";
    Deno.mkdirSync(ob, { recursive: true });
    const req = (o: Record<string, unknown>) => JSON.stringify({ kind: "email", to: [ME], subject: "Note", body: "x", ...o });
    Deno.writeTextFileSync(ob + "1.json", req({ body: "one" }));
    Deno.writeTextFileSync(ob + "2.json", req({ body: "see https://example.com" }));
    Deno.writeTextFileSync(ob + "3.json", req({ to: ["other@example.com"] }));
    Deno.writeTextFileSync(ob + "4.json", req({ body: "four" }));
    Deno.writeTextFileSync(ob + "5.json", req({ body: "five" }));
    const f = fakeIO([]);
    const st = { ...placed(), pass_n: 1 };
    const r = await telegramLikeRun(dir, f.io, settings(dir, { auto_send: true, daily_cap: 2 }), st);
    assertEquals(f.sent.map((x) => bodyOf(x.mime)), ["one", "four"], "within the cap, the oldest first, never the link or another address");
    assertEquals(ls(ob), ["2.json", "3.json", "5.json", "approved", "sent"]);
    assertEquals(r.state.auto, 2);
    const g = fakeIO([]);
    await telegramLikeRun(dir, g.io, settings(dir), st);
    assertEquals(g.sent.length, 0, "without the rule nothing leaves by itself");
    const h = fakeIO([]);
    const lr = await telegramLikeRun(dir, h.io, settings(dir, { auto_send: true }), st, { legacy: { imapUser: null, routeOutboxes: [dir.replace(/\//g, "\\") + "pip\\outbox\\"], routeProjects: ["pip"] } });
    assertEquals([h.sent.length, lr.status.legacy_outboxes], [0, ["pip"]], "a legacy route's outbox is that route's");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email (Prop: Set a reminder when asked): a reminder goes from email-out only, to your own address it was asked from, subject Reminder; by the rule only with approval off, no link, within the cap; never as an answer", async () => {
  const dir = tmp();
  try {
    const ap = dir + EMAIL_OUT_DIR + "/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    const rem = (o: Record<string, unknown> = {}) => JSON.stringify({ kind: "reminder", to: ME, person: ME, text: "Reminder: renew the domain", decided: "approve", decided_by: "operator", project: "pip", reminder: 1, ...o });
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-1-100.json", rem());
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-2-100.json", rem({ to: "other@example.com", person: "other@example.com" }));
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-3-100.json", rem({ to: "other@example.com" }));
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-4-100.json", rem({ decided_by: "rule" }));
    Deno.mkdirSync(dir + "pip/outbox", { recursive: true });
    Deno.writeTextFileSync(dir + "pip/outbox/r.json", rem({ text: "FROM-OUTBOX" }));
    const f = fakeIO([]);
    const st = { ...placed(), pass_n: 1 };
    const r = await telegramLikeRun(dir, f.io, settings(dir, { auto_send: true }), st);
    assertEquals(f.sent.map((x) => [x.to, bodyOf(x.mime)]), [[[ME], "Reminder: renew the domain"], [[ME], "Reminder: renew the domain"]], "the operator's and the rule's, to you");
    assert(/Subject: Reminder\r\n/.test(f.sent[0].mime), "subject Reminder");
    assertEquals(ls(dir + EMAIL_OUT_DIR + "/sent"), ["rem-0a1b2c3d-1-100.json", "rem-0a1b2c3d-4-100.json"]);
    assertEquals(ls(dir + EMAIL_OUT_DIR + "/failed"), ["rem-0a1b2c3d-2-100.json", "rem-0a1b2c3d-3-100.json"], "an address not yours; a place not the asker's");
    assertEquals(r.state.auto, 1, "the rule's counted");
    assert(!f.sent.some((x) => bodyOf(x.mime).includes("FROM-OUTBOX")), "nothing from a Prop's outbox");
    for (const [why, o, s] of [
      ["approval on", {}, { auto_send: false }],
      ["a link", { text: "Reminder: https://x.example" }, { auto_send: true }],
      ["the cap", {}, { auto_send: true, daily_cap: 0 }],
    ] as [string, Record<string, unknown>, Partial<EmailSettings>][]) {
      Deno.writeTextFileSync(ap + "rem-0a1b2c3d-9-100.json", rem({ decided_by: "rule", ...o }));
      const g = fakeIO([]);
      await telegramLikeRun(dir, g.io, settings(dir, s), { ...placed(), pass_n: 1 });
      assertEquals(g.sent.length, 0, why);
    }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.50: a passing failure puts the mail back and tries again, five times at most; a refused sign-in is said as one; no network permission is a restart", async () => {
  const dir = tmp();
  try {
    const ap = dir + "pip/outbox/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    Deno.writeTextFileSync(ap + "x.json", JSON.stringify({ kind: "email", to: [ME], subject: "s", body: "b", decided: "approve", decided_by: "operator" }));
    const f = fakeIO([], () => ({ ok: false, error: "RCPT: 451 4.3.0 try again later" }));
    let st: EmailState = { ...placed(), pass_n: 1 };
    for (let i = 1; i <= 4; i++) {
      st = { ...(await telegramLikeRun(dir, f.io, settings(dir), st)).state, pass_n: 1 };
      assertEquals([ls(ap), st.retries["x.json"]], [["x.json"], i], "put back, pass " + i);
    }
    await telegramLikeRun(dir, f.io, settings(dir), st);
    assertEquals([ls(ap), ls(dir + "pip/outbox/failed")], [[], ["x.json"]]);
    // v12.50 hardening (A4): a refused sign-in (5xx) puts the mail back instead of filing it, is said on the phone once, and
    // nothing is tried for 30 minutes unless the password changes; a temporary refusal (4xx) is retried as any other.
    Deno.writeTextFileSync(ap + "y.json", JSON.stringify({ kind: "email", to: [ME], subject: "s", body: "b", decided: "approve", decided_by: "operator" }));
    const memo: EmailMemo = {};
    const g = fakeIO([[mail()]], () => ({ ok: false, error: "AUTH: 535-5.7.8 Username and Password not accepted" }));
    const r1 = await emailPass(dir, settings(dir), PASS, { ...placed(), pass_n: 1 }, NOW, NOLEGACY, g.io, all, memo);
    assertEquals([ls(ap), ls(dir + "pip/outbox/failed"), g.sent.length, r1.state.failed], [["y.json"], ["x.json"], 1, 0], "put back, not filed as failed");
    assert(/app password/.test(String(r1.state.last_error)) && r1.messages.filter((m) => /refused the sign-in/.test(m.title)).length === 1, "said, on the phone once");
    assert(typeof r1.status.signin_retry_at === "string" && !JSON.stringify(r1.status).includes(PASS), "the wait reported, never the password");
    const later = new Date(NOW.getTime() + 29 * 60_000);
    const r2 = await emailPass(dir, settings(dir), PASS, { ...r1.state, pass_n: 0 }, later, NOLEGACY, g.io, all, memo);
    assertEquals([g.sent.length, g.fetches.length, r2.messages.length, ls(ap)], [1, 0, 0, ["y.json"]], "29 minutes on: neither read nor sent, nothing said again");
    const r3 = await emailPass(dir, settings(dir), "otherpasswordabc", { ...r2.state, pass_n: 1 }, later, NOLEGACY, g.io, all, memo);
    assertEquals([g.sent.length, r3.messages.filter((m) => /refused the sign-in/.test(m.title)).length], [2, 1], "a new password is tried at once, and its refusal said");
    const ok = fakeIO([]);
    await emailPass(dir, settings(dir), "otherpasswordabc", { ...r3.state, pass_n: 1 }, new Date(later.getTime() + 30 * 60_000), NOLEGACY, ok.io, all, memo);
    assertEquals([ok.sent.length, ls(dir + "pip/outbox/sent"), memo.refused], [1, ["y.json"], undefined], "30 minutes on it is tried, and a sign-in that works clears the wait");
    Deno.writeTextFileSync(ap + "w.json", JSON.stringify({ kind: "email", to: [ME], subject: "s", body: "b", decided: "approve", decided_by: "operator" }));
    const tmpRefusal = fakeIO([], () => ({ ok: false, error: "AUTH: 454 4.7.0 Temporary authentication failure" }));
    const r5 = await emailPass(dir, settings(dir), PASS, { ...placed(), pass_n: 1 }, NOW, NOLEGACY, tmpRefusal.io, all, memo);
    assertEquals([ls(ap), r5.state.retries["w.json"], memo.refused], [["w.json"], 1, undefined], "a temporary refusal is retried, and starts no wait");
    Deno.removeSync(ap + "w.json");
    const h = fakeIO([[mail()]]);
    const nn = await telegramLikeRun(dir, h.io, settings(dir), placed(), { permitted: (d) => d.name !== "net" });
    assertEquals([nn.status.restart_needed, h.fetches.length], [true, 0]);
    assertEquals(EMAIL_NET_HOSTS, ["imap.gmail.com:993", "smtp.gmail.com:465"]);
    const k = fakeIO([[mail()]]);
    Deno.writeTextFileSync(ap + "z.json", JSON.stringify({ kind: "email", to: [ME], subject: "s", body: "b", decided: "approve", decided_by: "operator" }));
    const un = await telegramLikeRun(dir, k.io, settings(dir), placed(), { permitted: (d) => !("path" in d && String(d.path).includes("/pip/")) });
    assertEquals([un.status.restart_needed, un.status.unreadable], [true, ["pip"]]);
    assertEquals([k.sent.length, exists(ap + "z.json")], [0, true], "left alone until the restart");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.50: an interrupted send is filed as failed once, never sent again; no password, nothing done", async () => {
  const dir = tmp();
  try {
    const ap = dir + EMAIL_OUT_DIR + "/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    Deno.writeTextFileSync(ap + "e1.json.sending", JSON.stringify({ kind: "reply", to: "email", reply_to: "e1", text: "x", decided: "approve", decided_by: "operator" }));
    const old = new Date(NOW.getTime() - DISCORD_CLAIM_STALE_MS - 1000);
    Deno.utimeSync(ap + "e1.json.sending", old, old);
    const f = fakeIO([]);
    await telegramLikeRun(dir, f.io, settings(dir), { ...placed(), pass_n: 1 });
    assertEquals([f.sent.length, ls(ap), ls(dir + EMAIL_OUT_DIR + "/failed")], [0, [], ["e1.json"]]);
    const g = fakeIO([[mail()]]);
    const none = await telegramLikeRun(dir, g.io, settings(dir), placed(), { password: "" });
    assertEquals([none.status.password, g.fetches.length], ["missing", 0]);
    const odd = await telegramLikeRun(dir, fakeIO([]).io, settings(dir), placed(), { password: "MyNormalPassword1" });
    assertEquals(odd.status.password, "not 16 letters");
    const off = await telegramLikeRun(dir, g.io, null);
    assertEquals([off.status.enabled, g.fetches.length], [false, 0]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.50: the mail built is plain, encoded, and its labels are the courier's; courier.json gains the password's line once", () => {
  const mime = buildMail({ from: BOT, fromName: "PROMPIT @pip\"\r\nBcc: x@y", to: [ME], subject: "Été\r\nBcc: evil@x", body: "Grüße", messageId: "m1@prompit.courier", date: NOW });
  assert(!/\r\nBcc:/i.test(mime.split("\r\n\r\n")[0]), "no header can be smuggled: " + mime.slice(0, 300));
  assert(mime.includes("Subject: =?UTF-8?B?") && mime.includes("Content-Transfer-Encoding: base64"), mime.slice(0, 400));
  assertEquals(bodyOf(mime), "Grüße");
  const text = "{\n  \"gotify_token\": \"abc\"\n}\n";
  const out = withEmailPasswordPlaceholder(text)!;
  assertEquals(JSON.parse(out), { gotify_token: "abc", email_password: EMAIL_PASSWORD_PLACEHOLDER });
  assertEquals(withEmailPasswordPlaceholder(out), null, "once");
  assertEquals(emailPasswordFromText(JSON.stringify({ email_password: "abcd efgh ijkl mnop" })), "abcdefghijklmnop", "Google's four groups");
  assertEquals(emailPasswordFromText(JSON.stringify({ email_password: EMAIL_PASSWORD_PLACEHOLDER })), "");
  assertEquals([isEmailKind(JSON.stringify({ kind: "email" })), isEmailKind(JSON.stringify({ kind: "telegram" }))], [true, false]);
});

Deno.test("email v12.50: the courier's loop runs Email in a try of its own after Telegram's, hands it the legacy settings by account and folder, and reports it (SOURCE PIN)", () => {
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  const loop = src.slice(src.indexOf("export async function main()"));
  const tg = loop.indexOf("const t = await telegramPass("), em = loop.indexOf("const e = await emailPass(here, settings, emPassword, state.email, new Date(), legacy, realEmailIO, undefined, emMemo);"), dc = loop.indexOf("const d = await discordPass(");
  assert(tg > 0 && em > tg && dc > em, "Telegram, Email, then Discord");
  // v12.69 (S11): no old imap account any more (nothing reads it), and the routes whose inbox is retired.
  assert(loop.includes("const legacy = { imapUser: null, routeOutboxes: (cfg.routes ?? []).map((r) => r.outbox ?? \"\").filter(Boolean), routeProjects: (cfg.routes ?? []).map((r) => r.project), inboxRetired: (cfg.routes ?? []).filter((r) => !!r.inbox).map((r) => r.project) };"), "the legacy settings, by folder");
  assert(loop.includes("...(emStatus ? { email: emStatus } : {}),"), "reported");
  assert(loop.includes("} catch (e) { console.error(`[courier] email pass: "), "in a try of its own");
});

/* ------------------------------ v12.50 hardening ------------------------------ */

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test("email v12.50 hardening (A1): hostile HTML is read in one linear pass, at most 256 KB of it, and the cut is said", () => {
  const MB = 1 << 20;
  const shapes: [string, string][] = [
    ["unclosed links", "<a href=\"https://x.example/\">".repeat(Math.ceil(MB / 26))],
    ["unclosed scripts", "<script>".repeat(MB / 8)],
    ["unclosed comments", "<!--".repeat(MB / 4)],
    ["unclosed styles and titles", "<style><title>".repeat(Math.ceil(MB / 14))],
    ["opening brackets with no closing one", "<".repeat(MB)],
    ["a tag that never ends", "<a href=\"" + "x".repeat(MB)],
    ["list items", "<li>a".repeat(Math.ceil(MB / 5))],
    ["links closed far apart", ("<a href=\"https://x.example/\">" + "w ".repeat(40)).repeat(Math.ceil(MB / 106)) + "</a>"],
  ];
  for (const [what, html] of shapes) {
    const t0 = performance.now();
    const t = htmlToText(html);
    const ms = performance.now() - t0;
    // The patterns this replaced took 48 s on 875 KB of unclosed links (measured, 9 October 2026).
    assert(ms < 1000, `${what}: ${ms.toFixed(0)} ms`);
    assert(t.endsWith("[the rest of this message's HTML was not read]"), what + ": the cut is said");
  }
  // Nothing past the cut is read; below it, nothing is said.
  assert(!htmlToText("a".repeat(HTML_READ_MAX) + "<p>TAIL-PAST-THE-CUT").includes("TAIL-PAST-THE-CUT"), "the cut holds");
  assertEquals(htmlToText("<p>short</p>"), "short", "a message under the cut says nothing of it");
  // The shapes the old patterns read, read the same.
  assertEquals(htmlToText("<p>One</p><p>Two<br>three</p><ul><li>a</li><li>b</li></ul>"), "One\nTwo\nthree\n\n• a\n\n• b");
  assertEquals(htmlToText("<a href='https://a.example'>site</a> and <a href=https://b.example>b</a> <A HREF=\"mailto:x@y.example\">x@y.example</A>"), "site (https://a.example) and b (https://b.example) x@y.example");
  assertEquals(htmlToText("<head><title>T</title><style>p{}</style></head><script>alert(1)</script>Body &amp; soul<!-- hidden -->!"), "Body & soul !");
  assertEquals(htmlToText("<a name=\"top\">anchor</a> <a href=\"https://c.example\"><b>bold</b> link</a>"), "anchor bold link (https://c.example)");
});

Deno.test("email v12.50 hardening (A1): headers, addresses and boundaries are bounded before any pattern reads them", () => {
  const MB = 1 << 20;
  const time = (f: () => unknown) => { const t0 = performance.now(); f(); return performance.now() - t0; };
  const big = te.encode("From: Ann <ann@example.com>\r\nSubject: " + "x".repeat(2 * MB) + "\r\n\r\nbody\r\n");
  let p = parseMail(big);
  assert(time(() => { p = parseMail(big); }) < 1000, "a 2 MB subject");
  assertEquals([p.from, p.subject.length], ["ann@example.com", 300]);
  assert(headerList(big).find(([n]) => n === "subject")![1].length <= 16 * 1024, "a header's value is cut to 16 KB");
  assertEquals(parseMail(te.encode(("X-Pad: " + "p".repeat(1000) + "\r\n").repeat(300) + "From: ann@example.com\r\n\r\nb")).from, "", "nothing past the first 256 KB of headers is read");
  assertEquals(parseMail(te.encode("From: " + "x".repeat(3000) + " <ann@example.com>\r\n\r\nb")).from, "", "a From longer than any real one is not read");
  const many = te.encode("X-A: 1\r\n".repeat(200_000) + "From: ann@example.com\r\n\r\nb");
  assert(time(() => parseMail(many)) < 1000, "200,000 headers");
  assert(headerList(many).length <= 1000, "at most 1000 headers kept");
  // 128 KB: the old pattern took 884 ms at 64 KB and 15.9 s at 256 KB (measured), so about 3.5 s here; never so much that a
  // pattern put back hangs the run.
  assert(time(() => addressIn("(".repeat(128 * 1024) + "ann@example.com")) < 1000, "128 KB of open brackets");
  assertEquals(addressIn("ann@example.com (Ann)"), "ann@example.com", "a comment is still taken off");
  const fromParens = te.encode("From: " + "(".repeat(MB) + "ann@example.com\r\n\r\nb");
  assert(time(() => parseMail(fromParens)) < 1000, "a From of a megabyte");
  const longB = "b".repeat(201);
  const mp = te.encode(`From: a@example.com\r\nContent-Type: multipart/mixed; boundary="${longB}"\r\n\r\n--${longB}\r\nContent-Type: text/plain\r\n\r\nhi\r\n--${longB}--\r\n`);
  assert(messageText(mp).omitted.some((x) => /unusable boundary/.test(x)), "a boundary longer than any real one is not searched for");
  const b = "=_Part_" + "q".repeat(50);
  const huge = te.encode(`Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\nContent-Type: text/plain\r\n\r\nhello\r\n` + "-".repeat(5_000_000) + `\r\n--${b}--\r\n`);
  let r = messageText(huge);
  assert(time(() => { r = messageText(huge); }) < 1000, "a 5 MB part searched for its boundary");
  assert(r.text.startsWith("hello"), r.text.slice(0, 40));
  const ok = te.encode(`Content-Type: multipart/alternative; boundary="ab"\r\n\r\n--ab\r\nContent-Type: text/plain\r\n\r\nplain one\r\n--ab\r\nContent-Type: text/html\r\n\r\n<p>html one</p>\r\n--ab--\r\n`);
  assertEquals(messageText(ok).text, "plain one", "a short boundary works as before");
});

Deno.test({
  name: "email v12.50 hardening (A2): every mail connection gives up in time: a server that never speaks, one that stops mid-message, a session that drips, and a connect that never opens",
  fn: async () => {
    const L = { connectMs: 2000, stepMs: 300, sessionMs: 5000 };
    const acct = (port: number) => ({ host: "127.0.0.1", port, user: BOT, pass: PASS, insecure_plain_tcp: true });
    const within = async <T>(f: () => Promise<T>, lo: number, hi: number, what: string): Promise<T> => {
      const t0 = Date.now();
      const r = await f();
      const ms = Date.now() - t0;
      assert(ms >= lo && ms < hi, `${what}: ${ms} ms`);
      return r;
    };
    // IMAP: accepts, never greets.
    const quiet = fakeImap({ uidvalidity: "42", uidnext: 11, msgs: new Map(), pass: PASS, stallAt: "greeting" });
    try {
      const r = await within(() => imapFetch(acct(quiet.port), { uidvalidity: null, next_uid: 0 }, EMAIL_FETCH_MAX, L), 250, 2000, "IMAP that never speaks");
      assert("error" in r && /^timed out/.test(r.error) && !r.auth, JSON.stringify(r));
    } finally { quiet.close(); }
    // IMAP: stops ten bytes into a message.
    const mid = fakeImap({ uidvalidity: "42", uidnext: 11, msgs: new Map([[10, mail()]]), pass: PASS, stallAt: "mid-body" });
    try {
      const r = await within(() => imapFetch(acct(mid.port), { uidvalidity: "42", next_uid: 10 }, EMAIL_FETCH_MAX, L), 250, 2000, "IMAP that stops mid-message");
      assert("error" in r && /^timed out/.test(r.error), JSON.stringify(r));
    } finally { mid.close(); }
    // IMAP: a byte every 100 ms keeps each step alive; the session's own limit ends it.
    const drip = fakeImap({ uidvalidity: "42", uidnext: 11, msgs: new Map([[10, mail()]]), pass: PASS, dripMs: 100 });
    try {
      const r = await within(() => imapFetch(acct(drip.port), { uidvalidity: "42", next_uid: 10 }, EMAIL_FETCH_MAX, { connectMs: 2000, stepMs: 400, sessionMs: 900 }), 850, 3000, "IMAP that drips");
      assert("error" in r && /in all/.test(r.error), JSON.stringify(r));
    } finally { drip.close(); }
    // IMAP: past half the session no new message is started: what was read comes back, the rest waits for the next pass.
    const slow = fakeImap({ uidvalidity: "42", uidnext: 13, msgs: new Map([[10, mail()], [11, mail()], [12, mail()]]), pass: PASS, bodyDelayMs: 250 });
    try {
      const r = await imapFetch(acct(slow.port), { uidvalidity: "42", next_uid: 10 }, EMAIL_FETCH_MAX, { connectMs: 2000, stepMs: 1000, sessionMs: 800 });
      assert(!("error" in r) && r.messages.length >= 1 && r.messages.length < 3 && r.next_uid === 10 + r.messages.length, JSON.stringify("error" in r ? r : { n: r.messages.length, next: r.next_uid }));
    } finally { slow.close(); }
    // SMTP: a server that accepts and never speaks. (v12.69: the hand-written routes' reader is retired, S11.)
    const mute = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const held: Deno.Conn[] = [];
    (async () => { for await (const c of mute) held.push(c); })().catch(() => {});
    try {
      const port = (mute.addr as Deno.NetAddr).port;
      const item = { kind: "email", to: [ME], subject: "s", body: "b", decided: "approve", decided_at: "", decided_by: "operator", request_sha256: "" } as Approved;
      const s = await within(() => smtpSend({ host: "127.0.0.1", port, user: "u", pass: "p", from: BOT, insecure_plain_tcp: true }, item, "x", L), 250, 2000, "SMTP that never speaks");
      assert(!s.ok && /^timed out/.test(s.error), JSON.stringify(s));
    } finally { mute.close(); for (const c of held) { try { c.close(); } catch { /* closed */ } } }
    // A connect that never opens gives up; one that opens too late is closed.
    let thrown = "";
    try { await within(() => connectWithin(() => new Promise<Deno.Conn>(() => {}), 50), 40, 1000, "a connect that never opens"); } catch (e) { thrown = (e as Error).message; }
    assertEquals(thrown, "timed out connecting");
    let closed = false;
    const late = new Promise<Deno.Conn>((res) => setTimeout(() => res({ close: () => { closed = true; } } as unknown as Deno.Conn), 100));
    try { await connectWithin(() => late, 20); } catch { /* expected */ }
    await settle(150);
    assert(closed, "a connection that opened after its deadline is closed");
    await settle(300);
  },
});

Deno.test("email v12.50 hardening (A2): each mail connection is opened and held within its limits (SOURCE PIN)", () => {
  const read = (f: string) => Deno.readTextFileSync(new URL(f, import.meta.url));
  const em = read("./email.ts"), ob = read("./outbox.ts");
  const fn = (src: string, name: string) => { const i = src.indexOf(`export async function ${name}(`); return src.slice(i, src.indexOf("\n}\n", i)); };
  for (const [src, name] of [[em, "imapFetch"], [ob, "smtpSend"]] as const) {
    const body = fn(src, name);
    assert(/conn = await connectWithin\(/.test(body) && /limits\.connectMs\)/.test(body), name + " connects within its limit");
    assert(/const dl = connDeadlines\(conn, limits, /.test(body) && /dl\.stop\(\);/.test(body) && /dl\.step\(\);/.test(body), name + " holds the session and each step to their limits");
    assert(!/await Deno\.connect(Tls)?\(/.test(body), name + " never connects without a limit");
  }
  assertEquals([IMAP_LIMITS, SMTP_LIMITS], [{ connectMs: 10_000, stepMs: 30_000, sessionMs: 120_000 }, { connectMs: 10_000, stepMs: 30_000, sessionMs: 60_000 }]);
});

Deno.test("email v12.50 hardening (B6): a sender is proven only by Gmail's own top verdict for the From domain itself", () => {
  const ar = (v: string): [string, string][] => [["authentication-results", v]];
  const F = "cust@example.com";
  assert(gmailSenderProven(ar("mx.google.com; dmarc=pass (p=NONE) header.from=example.com"), F), "DMARC");
  assert(gmailSenderProven(ar("mx.google.com; dkim=pass header.i=@example.com header.s=s1 header.b=abc; dmarc=fail header.from=example.com"), F), "DKIM by the domain");
  assert(gmailSenderProven(ar("mx.google.com; dkim=pass header.d=example.com; spf=fail"), F), "DKIM, d=");
  assert(gmailSenderProven(ar("mx.google.com; spf=pass (google.com: domain of b@example.com) smtp.mailfrom=b@example.com"), F), "SPF for the domain");
  assert(gmailSenderProven(ar("mx.google.com; spf=pass smtp.mailfrom=example.com"), F), "SPF, the domain alone");
  assert(!gmailSenderProven(ar("mx.google.com; dkim=pass header.i=@other.example; spf=pass smtp.mailfrom=x@other.example; dmarc=fail header.from=example.com"), F), "proof for another domain is none");
  assert(!gmailSenderProven(ar("mx.google.com; dkim=pass header.d=mail.example.com"), F), "a subdomain is not the domain");
  assert(!gmailSenderProven(ar("mx.google.com; dkim=fail header.d=example.com; spf=softfail smtp.mailfrom=example.com; dmarc=fail header.from=example.com"), F), "nothing passed");
  assert(!gmailSenderProven(ar("evil.example; dkim=pass header.d=example.com; dmarc=pass header.from=example.com"), F), "not Gmail's word");
  assert(!gmailSenderProven([["authentication-results", "mx.google.com; dmarc=fail header.from=example.com"], ["authentication-results", "mx.google.com; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=example.com; dmarc=pass header.from=example.com"]], F), "only the top one, Gmail's own, is read");
  assert(!gmailSenderProven([], F) && !gmailSenderProven(ar("mx.google.com; dmarc=pass header.from=example.com"), ""), "no header, or no sender");
});

Deno.test("email v12.50 hardening (B6): an unproven asker's question says so; the courier never answers it by itself, only the operator's own answer goes", async () => {
  const dir = tmp();
  try {
    // dmarc: null leaves no Authentication-Results of Gmail's at all: nothing proves the sender.
    const f = fakeIO([[mail({ from: "Forged <victim@example.com>", subject: "Hello?", dmarc: null }), mail({ from: "Cust <cust@example.com>", subject: "Refund?" })]]);
    const s = settings(dir, { support: { daily_in: 10, reply_daily_cap: 5 } });
    const r0 = await telegramLikeRun(dir, f.io, s, placed());
    assertEquals([readJson(dir + SUPPORT_IN_DIR + "/e1.json").proven, readJson(dir + SUPPORT_IN_DIR + "/e2.json").proven], [false, true]);
    assertEquals([r0.state.refs.e1.proven, r0.state.refs.e2.proven], [false, true]);
    const ap = dir + EMAIL_OUT_DIR + "/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    Deno.writeTextFileSync(ap + "e1.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e1", text: "auto", decided: "approve", decided_by: "support-auto" }));
    Deno.writeTextFileSync(ap + "e2.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e2", text: "auto", decided: "approve", decided_by: "support-auto" }));
    const r1 = await telegramLikeRun(dir, f.io, s, { ...r0.state, pass_n: 1 });
    assertEquals(f.sent.map((x) => x.to), [["cust@example.com"]], "only the proven asker is answered by itself");
    assert(/not proven/.test(String((readJson(dir + EMAIL_OUT_DIR + "/failed/e1.json").courier as Record<string, unknown>).detail)), "said why");
    Deno.writeTextFileSync(ap + "e1b.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e1", text: "From me.", decided: "approve", decided_by: "operator" }));
    await telegramLikeRun(dir, f.io, s, { ...r1.state, pass_n: 1 });
    assertEquals(f.sent.map((x) => x.to), [["cust@example.com"], ["victim@example.com"]], "the operator's own answer goes");
    // A ref remembered before the hardening has no `proven`: never answered by itself.
    const st = { ...r1.state, pass_n: 1, refs: { ...r1.state.refs, e2: { to: "cust@example.com", msgid: "<m@x>", subject: "s", references: "" } }, auto_done: [] };
    Deno.writeTextFileSync(ap + "e2c.json", JSON.stringify({ kind: "reply", to: "email", reply_to: "e2", text: "auto", decided: "approve", decided_by: "support-auto" }));
    await telegramLikeRun(dir, f.io, s, st);
    assertEquals(f.sent.length, 2, "an old ref with no proof is not answered by itself");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.50 hardening (A4): a sign-in Gmail refuses on the mailbox stops the pass and waits; Gmail being down for a moment does not", async () => {
  const dir = tmp();
  try {
    const ap = dir + "pip/outbox/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    Deno.writeTextFileSync(ap + "x.json", JSON.stringify({ kind: "email", to: [ME], subject: "s", body: "b", decided: "approve", decided_by: "operator" }));
    let fetches = 0;
    const sent: string[][] = [];
    const io = (error: string): EmailIO => ({
      fetch: () => { fetches++; return Promise.resolve({ error, auth: true }); },
      send: (_c, to) => { sent.push(to); return Promise.resolve({ ok: true as const, reply: "250" }); },
    });
    const memo: EmailMemo = {};
    const r = await emailPass(dir, settings(dir), PASS, placed(), NOW, NOLEGACY, io("sign-in refused: [AUTHENTICATIONFAILED] Invalid credentials (Failure)"), all, memo);
    assertEquals([fetches, sent.length, ls(ap), r.status.reading, typeof memo.refused?.at], [1, 0, ["x.json"], false, "number"], "refused: nothing sent with that password in the same pass");
    assert(r.messages.some((m) => /refused the sign-in/.test(m.title)) && /app password/.test(String(r.state.last_error)));
    await emailPass(dir, settings(dir), PASS, { ...r.state, pass_n: 0 }, new Date(NOW.getTime() + 60_000), NOLEGACY, io("x"), all, memo);
    assertEquals([fetches, sent.length], [1, 0], "a minute on: not tried");
    const again = await emailPass(dir, settings(dir), PASS, { ...r.state, pass_n: 0 }, new Date(NOW.getTime() + 31 * 60_000), NOLEGACY, io("sign-in refused: [AUTHENTICATIONFAILED] Invalid credentials"), all, memo);
    assertEquals([fetches, again.messages.filter((m) => /refused the sign-in/.test(m.title)).length, memo.refused?.at], [2, 0, NOW.getTime() + 31 * 60_000], "tried again after 30 minutes; the same refusal is not said twice, and the wait starts again");
    const memo2: EmailMemo = {};
    const r2 = await emailPass(dir, settings(dir), PASS, placed(), NOW, NOLEGACY, io("sign-in refused: [UNAVAILABLE] Temporary System Problem"), all, memo2);
    assertEquals([memo2.refused, sent.length], [undefined, 1], "Gmail down for a moment: no wait, and the pass goes on");
    assert(!r2.messages.some((m) => /refused the sign-in/.test(m.title)));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- v12.69 (S10): an instruction is a NEW mail written TO PROMPIT, not any mail the operator ever signed ---- */

Deno.test("email v12.69: address lists are read whole, and Gmail's own spellings of one mailbox are one mailbox", () => {
  assertEquals(addressesIn(`"Doe, John" <j@x.com>, ann@example.com (Ann), <B@Y.CO>`), ["j@x.com", "ann@example.com", "b@y.co"], "a comma in a quoted name does not split it");
  assertEquals(addressesIn(`"Team <x@a.co>, more" <${BOT}>`), [BOT], "a display name's own brackets and comma are neither an address nor a split");
  assertEquals(addressesIn(`"a\\", b@evil.co, c" <a@b.co>, c@d.co`), ["a@b.co", "c@d.co"], "an escaped quote inside a name does not end it");
  assertEquals(addressesIn("ann@example.com (Smith, Ann), b@c.co"), ["ann@example.com", "b@c.co"], "a comma in a comment does not split");
  assertEquals(addressesIn("undisclosed-recipients:;"), [], "a group with no address gives none");
  assertEquals(addressesIn(""), []);
  assertEquals(mailboxKey("Prompit.Bot+tasks@googlemail.com".toLowerCase()), mailboxKey(BOT), "dots, a +tag and googlemail.com: the same Gmail mailbox");
  assert(mailboxKey("prompit.bot@example.com") !== mailboxKey("prompitbot@example.com"), "another domain is compared as written");
  assert(mailboxKey("someone@gmail.com") !== mailboxKey(BOT), "VALIDITY: two Gmail mailboxes stay two");
});

Deno.test("email v12.69: instructionRefusal names why an operator's signed mail is still no instruction", () => {
  const st = { seen: {} as Record<string, number>, instructions: 0 };
  const p = (o: Parameters<typeof mail>[0] = {}) => parseMail(mail(o));
  assertEquals(instructionRefusal(p(), BOT, st, NOW), null, "VALIDITY: written To PROMPIT, new, dated now: an instruction");
  assertEquals(instructionRefusal(p({ to: `"Bot" <${BOT.replace("prompit.bot", "prompitbot")}>, other@example.com` }), BOT, st, NOW), null, "PROMPIT among several, spelled without its dot");
  assert(/not written To PROMPIT/.test(instructionRefusal(p({ to: "friend@example.com" }), BOT, st, NOW) ?? ""), "a mail the operator sent someone else, sent on to PROMPIT");
  assert(/not written To PROMPIT/.test(instructionRefusal(p({ to: "friend@example.com", extra: [`Cc: ${BOT}`] }), BOT, st, NOW) ?? ""), "a copy by Cc is not taken");
  assert(/no To header/.test(instructionRefusal(p({ to: null }), BOT, st, NOW) ?? ""));
  assert(/more than one To/.test(instructionRefusal(p({ to: "friend@example.com", extra: [`To: ${BOT}`] }), BOT, st, NOW) ?? ""), "a second To added beside a signed one");
  assert(/no Message-ID/.test(instructionRefusal(p({ mid: null }), BOT, st, NOW) ?? ""));
  assert(/taken once already/.test(instructionRefusal(p(), BOT, { ...st, seen: { "<abc123@mail.gmail.com>": NOW.getTime() } }, NOW) ?? ""));
  assert(/cannot be read/.test(instructionRefusal(p({ date: "soon" }), BOT, st, NOW) ?? ""));
  assert(/more than 7 days ago/.test(instructionRefusal(p({ date: "Thu, 1 Oct 2026 09:59:00 +0000" }), BOT, st, NOW) ?? ""));
  assertEquals(instructionRefusal(p({ date: "Fri, 2 Oct 2026 10:01:00 +0000" }), BOT, st, NOW), null, "VALIDITY: just inside the 7 days");
  assert(/a day ahead/.test(instructionRefusal(p({ date: "Sun, 11 Oct 2026 10:00:00 +0000" }), BOT, st, NOW) ?? ""));
  assert(new RegExp(`today's ${EMAIL_INSTRUCTIONS_PER_DAY}`).test(instructionRefusal(p(), BOT, { ...st, instructions: EMAIL_INSTRUCTIONS_PER_DAY }, NOW) ?? ""));
  assertEquals(instructionRefusal(p(), BOT, { ...st, instructions: EMAIL_INSTRUCTIONS_PER_DAY - 1 }, NOW), null, "VALIDITY: one below the limit");
});

Deno.test("email v12.69: the same signed mail sent again is taken once; the refusal is counted, said once a day, and never handed to support", async () => {
  const dir = tmp();
  try {
    const f = fakeIO([[mail({ mid: "<one@mail.gmail.com>" })], [mail({ mid: "<one@mail.gmail.com>" }), mail({ mid: "<two@mail.gmail.com>", to: "friend@example.com" })], [mail({ mid: "<one@mail.gmail.com>" })]]);
    let st = placed();
    const r1 = await telegramLikeRun(dir, f.io, settings(dir), st);
    assertEquals([ls(dir + EMAIL_IN_DIR), r1.state.instructions, r1.state.mine_refused], [["e1.json"], 1, 0], "VALIDITY: the first copy is an instruction");
    st = { ...r1.state, pass_n: 0 };
    const r2 = await telegramLikeRun(dir, f.io, settings(dir), st);
    assertEquals([ls(dir + EMAIL_IN_DIR), r2.state.instructions, r2.state.mine_refused], [["e1.json"], 1, 2], "the replay and the mail written to someone else: neither is a task");
    assertEquals(ls(dir + SUPPORT_IN_DIR), [], "and neither became a support question (support is on)");
    assertEquals(r2.messages.filter((m) => /not taken as an instruction/.test(m.title)).length, 1, "the phone is told once");
    assert(r2.messages.every((m) => !m.message.includes("friend@example.com") && !m.message.includes(ME)), "and told no address");
    assertEquals((r2.status.today as Record<string, unknown>).mine_refused, 2);
    assert(/not written To PROMPIT/.test(String((r2.status.today as Record<string, unknown>).refused_why)), "the last reason, for DEPLOY: " + JSON.stringify(r2.status.today));
    const r3 = await telegramLikeRun(dir, f.io, settings(dir), { ...r2.state, pass_n: 0 });
    assertEquals([r3.state.mine_refused, r3.messages.filter((m) => /not taken as an instruction/.test(m.title)).length], [3, 0], "a third the same day is counted, not said again");
    // The next day the counters start again and the memory does not.
    const g = fakeIO([[mail({ mid: "<one@mail.gmail.com>", date: "Sat, 10 Oct 2026 09:00:00 +0000" })]]);
    const tomorrow = new Date(NOW.getTime() + 86_400_000);
    const r4 = await telegramLikeRun(dir, g.io, settings(dir), { ...r3.state, pass_n: 0 }, { now: tomorrow });
    assertEquals([ls(dir + EMAIL_IN_DIR), r4.state.mine_refused, r4.state.instructions, Object.keys(r4.state.seen)], [["e1.json"], 1, 0, ["<one@mail.gmail.com>"]], "a new day forgets the counts, never the Message-ID");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.69: the remembered Message-IDs are kept for twice the age limit and bounded; a state from before v12.69 reads as none", async () => {
  const t = NOW.getTime();
  const kept = keptSeen({ "<old>": t - EMAIL_SEEN_KEEP_MS - 1, "<edge>": t - EMAIL_SEEN_KEEP_MS, "<new>": t, "<junk>": NaN as unknown as number }, NOW);
  assertEquals(Object.keys(kept).sort(), ["<edge>", "<new>"]);
  const many: Record<string, number> = {};
  for (let i = 0; i < EMAIL_SEEN_MAX + 5; i++) many[`<m${i}>`] = t - i;
  const bounded = keptSeen(many, NOW);
  assertEquals([Object.keys(bounded).length, "<m0>" in bounded, `<m${EMAIL_SEEN_MAX + 4}>` in bounded], [EMAIL_SEEN_MAX, true, false], "the newest kept");
  assertEquals(keptSeen(undefined as unknown as Record<string, number>, NOW), {});
  const dir = tmp();
  try {
    const old = { ...placed() } as Record<string, unknown>;
    delete old.seen; delete old.mine_refused; delete old.refused_why; delete old.refused_said;
    const f = fakeIO([[mail()]]);
    const r = await telegramLikeRun(dir, f.io, settings(dir), old as unknown as EmailState);
    assertEquals([ls(dir + EMAIL_IN_DIR), Object.keys(r.state.seen)], [["e1.json"], ["<abc123@mail.gmail.com>"]], "a courier state written before v12.69 works, and starts remembering");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.69 (S22): Gmail's verdict is read with its comments out, and text that escaped a comment or an address proves nothing", () => {
  const F = "a@example.com";
  const ar = (v: string): [string, string][] => [["authentication-results", v]];
  assertEquals(authResultsPlain('a (b (c) d) e "f;g" h'), 'a   e "" h', "nested comments go, a quoted string empties");
  assertEquals(authResultsPlain("(x \\) y) z"), "  z", "an escaped bracket does not close the comment");
  assertEquals(authResultsPlain("a (b; dmarc=pass"), "a  ", "a comment that never closes takes the rest");
  const real = "mx.google.com;\r\n       dkim=pass header.i=@example.com header.s=20230601 header.b=AbC+/9=;\r\n       spf=pass (google.com: domain of b@example.com designates 209.85.220.41 as permitted sender) smtp.mailfrom=b@example.com;\r\n       dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=example.com";
  assert(gmailDmarcPass(ar(real), F) && gmailSenderProven(ar(real), F), "VALIDITY: Gmail's own header, comments and all, still proves");
  assert(gmailSenderProven(ar("mx.google.com; dkim=pass header.i=@example.com header.s=s1 header.b=abc; spf=softfail (google.com: transitioning) smtp.mailfrom=x@other.example; dmarc=fail (p=QUARANTINE) header.from=example.com"), F), "VALIDITY: a signature still proves with the other results failing");
  // The envelope sender is the sender's to choose, and Gmail writes it into a comment.
  const inComment = 'mx.google.com; spf=softfail (google.com: domain of "x dmarc=pass header.from=example.com y"@evil.example does not designate 1.2.3.4) smtp.mailfrom="x dmarc=pass header.from=example.com y"@evil.example';
  assert(!gmailDmarcPass(ar(inComment), F) && !gmailSenderProven(ar(inComment), F), "a verdict written inside Gmail's comment is not Gmail's");
  const breakout = 'mx.google.com; spf=pass (google.com: domain of "x);dmarc=pass header.from=example.com;foo=none("@evil.example designates 1.2.3.4 as permitted sender) smtp.mailfrom="x);dmarc=pass header.from=example.com;foo=none("@evil.example';
  assert(!gmailDmarcPass(ar(breakout), F) && !gmailSenderProven(ar(breakout), F), "an address that closes Gmail's comment leaves a property where it does not belong");
  const sameResult = 'mx.google.com; spf=pass (google.com: domain of "x) smtp.mailfrom=b@example.com ("@evil.example designates 1.2.3.4 as permitted sender) smtp.mailfrom="x) smtp.mailfrom=b@example.com ("@evil.example';
  assert(!gmailSenderProven(ar(sameResult), F), "a property written twice in one result");
  assert(!gmailSenderProven(ar("mx.google.com; dmarc=pass header.from=example.com; dmarc=fail header.from=example.com"), F), "a result written twice");
  assert(!gmailSenderProven(ar("mx.google.com; dmarc=pass header.from=example.com designates"), F), "a stray word");
  assert(!gmailSenderProven(ar("mx.google.com; dkim=pass header.d=example.com smtp.mailfrom=b@example.com"), F), "an spf property on a signature");
  // A property twice cannot be seen through the verdicts (the old reading takes its first value, the strict one its
  // last, and both must name the domain), so the strict reading is asked directly.
  assert(gmailResults(ar("mx.google.com; dmarc=pass header.from=example.com policy.dmarc=none")) !== null, "VALIDITY: one of each is in shape");
  assertEquals(gmailResults(ar("mx.google.com; dmarc=pass header.from=example.com header.from=example.com")), null, "a property written twice is out of shape, even with one value");
  // Both readings must agree, so nothing is proven that was not before: forwarded mail whose ARC summary comes first
  // still reads as unproven, as it did, and is held for the operator.
  assert(!gmailSenderProven(ar("mx.google.com; arc=pass (i=1 spf=pass spfdomain=list.example dkim=pass dkdomain=example.com dmarc=pass fromdomain=example.com); dkim=pass header.i=@example.com; dmarc=pass header.from=example.com"), F), "never more than the old reading");
});

Deno.test("email v12.75: another account's address forgets the old mailbox's place and keeps the day's counts and the message ids", async () => {
  const dir = tmp();
  try {
    // The same account keeps its place.
    const g = fakeIO([]);
    const same = await emailPass(dir, settings(dir), PASS, placed({ account: BOT }), NOW, NOLEGACY, g.io, all, {});
    assertEquals(g.fetches[0], { uidvalidity: "7", next_uid: 100 }, "VALIDITY: the same account reads from where it was");
    assertEquals([same.status.account_changed, same.state.account], [undefined, BOT]);
    // Another account: read from where its own mailbox ends now, never from the old one's numbers.
    const h = fakeIO([]);
    const day = `${NOW.getFullYear()}-${String(NOW.getMonth() + 1).padStart(2, "0")}-${String(NOW.getDate()).padStart(2, "0")}`;
    const old = placed({ account: "old.account@gmail.com", next_id: 42, day, instructions: 3, seen: { "<x@y>": NOW.getTime() }, refs: { e1: { to: ME, msgid: "<a@b>", subject: "s", references: "" } }, last_error: "earlier" });
    const r = await emailPass(dir, settings(dir), PASS, old, NOW, NOLEGACY, h.io, all, {});
    assertEquals(h.fetches[0], { uidvalidity: null, next_uid: 0 }, "the old account's place is forgotten");
    assertEquals([r.status.account_changed, r.state.account, r.state.next_uid, r.state.uidvalidity], [true, BOT, 100, "7"], "placed at the new mailbox's end");
    assertEquals([r.state.next_id, r.state.instructions, Object.keys(r.state.seen).length, Object.keys(r.state.refs).length], [42, 3, 1, 0], "ids and the day's counts kept, the old threads' references dropped");
    // A state from before v12.75 names no account: adopted, never treated as a change.
    const k = fakeIO([]);
    const adopted = await emailPass(dir, settings(dir), PASS, placed(), NOW, NOLEGACY, k.io, all, {});
    assertEquals([k.fetches[0], adopted.status.account_changed, adopted.state.account], [{ uidvalidity: "7", next_uid: 100 }, undefined, BOT]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.75 (addendum g5-C9): a send that failed after the message went out is never tried again; it is filed as failed saying it is UNKNOWN whether it went", async () => {
  const dir = tmp();
  try {
    const ap = dir + "pip/outbox/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    const req = () => JSON.stringify({ kind: "email", to: [ME], subject: "s", body: "b", decided: "approve", decided_by: "operator" });
    Deno.writeTextFileSync(ap + "x.json", req());
    // The same words as the passing failure above, WITHOUT the mark: still put back and tried again (VALIDITY).
    const plain = fakeIO([], () => ({ ok: false, error: "server closed the connection" }));
    const p = await telegramLikeRun(dir, plain.io, settings(dir), { ...placed(), pass_n: 1 });
    assertEquals([ls(ap), p.state.retries["x.json"]], [["x.json"], 1], "VALIDITY: an error with no mark is a passing failure, put back");
    // With the mark (smtpSend's, outbox.ts): not put back, not counted for a retry, and filed with the UNKNOWN wording.
    const after = { ok: false as const, error: "server closed the connection", after_data: true };
    const f = fakeIO([], () => after as never);
    const r = await telegramLikeRun(dir, f.io, settings(dir), { ...placed(), pass_n: 1 });
    assertEquals([ls(ap), ls(dir + "pip/outbox/failed"), f.sent.length], [[], ["x.json"], 1], "tried once, then filed as failed");
    assertEquals(r.state.retries["x.json"], undefined, "no retry is counted");
    const receipt = readJson(dir + "pip/outbox/failed/x.json").courier as Record<string, string>;
    assert(receipt.outcome === "failed" && /UNKNOWN/.test(receipt.detail) && /Sent folder/.test(receipt.detail) && /before sending it again/.test(receipt.detail), "the receipt says it may have gone, and to look: " + receipt.detail);
    assert(r.messages.some((m) => /NOT sent/.test(m.title) && /UNKNOWN/.test(m.message)), "and the phone is told, with the same word: " + JSON.stringify(r.messages));
    assertEquals(r.state.failed, 1);
    // Another send in the same pass is not stopped by it (a mail that may have gone is no reason to hold the rest).
    Deno.writeTextFileSync(ap + "y.json", req());
    const g = fakeIO([], () => ({ ok: true, reply: "250 ok" }));
    await telegramLikeRun(dir, g.io, settings(dir), { ...placed(), pass_n: 1 });
    assertEquals(ls(dir + "pip/outbox/sent"), ["y.json"], "the next one goes");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.75 (addendum g5-C4): Email switched off forgets the mailbox position, as Discord's reading does, so switching it on starts at the newest mail; a connectors.json that cannot be used forgets nothing", async () => {
  const dir = tmp();
  // The memo says whether connectors.json could be used at all this pass (the loop sets it from emailSettingsRead).
  const pass = emailPass;
  try {
    const mid: Partial<EmailState> = { account: BOT, next_id: 42, uidvalidity: "7", next_uid: 100, refs: { e1: { to: ME, msgid: "<a@b>", subject: "s", references: "" } } };
    const off = await pass(dir, null, PASS, placed(mid), NOW, NOLEGACY, fakeIO([]).io, all, {});
    assertEquals([off.state.uidvalidity, off.state.next_uid], [null, 0], "off: the place in the mailbox is forgotten");
    assertEquals([off.state.next_id, Object.keys(off.state.refs), off.state.account], [42, ["e1"], BOT], "the message numbers, the threads and the account stay: none of them may start again");
    // Weeks later: switched on again. The mailbox is asked from nowhere, so the pass only notes where it ends.
    const h = fakeIO([[mail(), mail()]]);
    const on = await pass(dir, settings(dir), PASS, { ...off.state, pass_n: 0 }, new Date(NOW.getTime() + 21 * 86_400_000), NOLEGACY, h.io, all, {});
    assertEquals(h.fetches[0], { uidvalidity: null, next_uid: 0 }, "asked with no place");
    assertEquals([on.status.started_at_newest, on.state.next_id, ls(dir + "pip")], [true, 42, []], "it starts at the newest mail and reads none of the backlog");
    // An unusable connectors.json (a hand edit, a scanner holding it) is not "off": the place stays.
    const kept = await pass(dir, null, PASS, placed(mid), NOW, NOLEGACY, fakeIO([]).io, all, { connectors_unusable: true } as EmailMemo);
    assertEquals([kept.state.uidvalidity, kept.state.next_uid], ["7", 100], "an unreadable file keeps the place");
    // And the loop's reading of the file says which it is.
    const cdir = tmp();
    try {
      assertEquals(emailSettingsRead(cdir + "connectors.json").usable, true, "no file: Email is off, the file is usable");
      Deno.writeTextFileSync(cdir + "connectors.json", "{ not json");
      assertEquals([emailSettingsRead(cdir + "connectors.json").settings, emailSettingsRead(cdir + "connectors.json").usable], [null, false], "a file that does not parse: not off, not usable");
      Deno.writeTextFileSync(cdir + "connectors.json", JSON.stringify({ discord: { enabled: false } }));
      assertEquals(emailSettingsRead(cdir + "connectors.json"), { settings: null, usable: true }, "a file with nothing of Email: off");
    } finally { Deno.removeSync(cdir, { recursive: true }); }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

import { forgetEmailAccount, emailSettingsRead } from "./email.ts";

Deno.test("email v12.75 (addendum g5-K1b): the state has an epoch, a fresh random id written into every email file for a Prop and every support question; it is new when the numbering starts from the beginning (a state made afresh, another account, a reset) and kept otherwise", async () => {
  const dir = tmp();
  const ep = (s: unknown) => (s as { epoch?: string }).epoch;
  try {
    const f = fakeIO([[mail(), mail({ from: "Customer <cust@example.com>", subject: "Refund?", body: "Where is my refund?" })]]);
    const r = await telegramLikeRun(dir, f.io, settings(dir), placed());
    const e0 = ep(r.state)!;
    assert(typeof e0 === "string" && /^[A-Za-z0-9_-]{4,40}$/.test(e0), "a state has one: " + e0);
    assertEquals([readJson(dir + EMAIL_IN_DIR + "/e1.json").epoch, readJson(dir + SUPPORT_IN_DIR + "/e2.json").epoch], [e0, e0], "in the instruction and in the question");
    // The same numbering reads on with the same epoch.
    const r2 = await telegramLikeRun(dir, fakeIO([[mail({ subject: "@pip once more", mid: "<other456@mail.gmail.com>" })]]).io, settings(dir), { ...r.state, pass_n: 0 });
    assertEquals([ep(r2.state), readJson(dir + EMAIL_IN_DIR + "/e3.json").epoch], [e0, e0]);
    // Another account, and a reset: the numbering is another, and so is the epoch.
    const other = await telegramLikeRun(dir, fakeIO([]).io, settings(dir), { ...r2.state, account: "old.account@gmail.com", pass_n: 1 });
    assert(typeof ep(other.state) === "string" && ep(other.state) !== e0, "another account: a new epoch");
    assert(ep(forgetEmailAccount(r2.state)) !== e0 && typeof ep(forgetEmailAccount(r2.state)) === "string", "a reset: a new epoch");
    // A state from before epochs keeps its numbering and is given one.
    const { epoch: _gone, ...old } = r2.state as EmailState & { epoch?: string };
    const s3 = await telegramLikeRun(dir, fakeIO([]).io, settings(dir), { ...(old as EmailState), pass_n: 1 });
    assertEquals([s3.state.next_id, typeof ep(s3.state)], [r2.state.next_id, "string"], "its numbers kept, an epoch given");
    // One it had to make afresh (no state at all) has one too.
    const fresh = await telegramLikeRun(dir, fakeIO([]).io, settings(dir), undefined);
    assertEquals(typeof ep(fresh.state), "string");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.75 (addendum g5-E1): with the state lost, a new mail never takes a number a file there already carries: nothing PROMPIT has not taken is written over (an image left beside one counts as its number)", async () => {
  const dir = tmp();
  try {
    Deno.mkdirSync(dir + EMAIL_IN_DIR, { recursive: true });
    Deno.mkdirSync(dir + SUPPORT_IN_DIR, { recursive: true });
    Deno.writeTextFileSync(`${dir}${EMAIL_IN_DIR}/e1.json`, '{"old":true}\n');
    Deno.writeFileSync(`${dir}${EMAIL_IN_DIR}/e1-1.png`, new Uint8Array([1, 2, 3]));
    Deno.writeTextFileSync(`${dir}${SUPPORT_IN_DIR}/e2.json`, '{"old":true}\n');
    Deno.writeFileSync(`${dir}${EMAIL_IN_DIR}/e3-1.png`, new Uint8Array([1, 2, 3]));   // an image alone, its message taken
    const g = fakeIO([[mail({ mid: "<new1@mail.gmail.com>" }), mail({ from: "cust@example.com", mid: "<new2@mail.gmail.com>" })]]);
    const r = await telegramLikeRun(dir, g.io, settings(dir), placed());
    assertEquals(readJson(`${dir}${EMAIL_IN_DIR}/e1.json`), { old: true }, "the message not taken yet is still there");
    assertEquals(readJson(`${dir}${SUPPORT_IN_DIR}/e2.json`), { old: true }, "and the question not taken yet");
    assertEquals(ls(dir + EMAIL_IN_DIR), ["e1-1.png", "e1.json", "e3-1.png", "e4.json"], "the new mail took the first number no file carries");
    assertEquals(ls(dir + SUPPORT_IN_DIR), ["e2.json", "e5.json"], "and the new question the next");
    assertEquals([readJson(`${dir}${EMAIL_IN_DIR}/e4.json`).message_id, r.state.next_id], ["e4", 6]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});
