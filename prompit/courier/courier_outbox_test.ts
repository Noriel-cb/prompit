import { allowlistVerdict, buildMime, CLAIM_STALE_MS, deliverOutbox, parseApproved, smtpSend, utf8Base64, type Approved } from "./outbox.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const approved = (over: Partial<Approved> = {}): string => JSON.stringify({
  kind: "email", to: ["boss@example.com"], subject: "Weekly report", body: "All good.\n.\nDot line above.",
  decided: "approve", decided_at: "2026-09-02T00:00:00Z", decided_by: "operator", request_sha256: "ab".repeat(32), ...over,
});

Deno.test("outbox: only the declared shape, only the operator's approval, only the allowlist", () => {
  const ok = parseApproved(approved());
  assert("item" in ok && ok.item.to[0] === "boss@example.com");
  assert("error" in parseApproved(approved({ decided: "reject" as never })), "a rejected file is not deliverable");
  assert("error" in parseApproved(approved({ decided_by: "model" })), "only the operator approves");
  assert("error" in parseApproved(JSON.stringify({ kind: "shell", cmd: "rm -rf" })), "an unknown kind is not deliverable");
  assert("error" in parseApproved(approved({ to: ["not an address"] })));
  // Extra fields never survive: rule 2.
  const extra = parseApproved(approved({ ...( { command: "format c:" } as unknown as Partial<Approved>) }));
  assert("item" in extra && !("command" in extra.item), "undeclared fields are dropped");
  assertEquals(allowlistVerdict(["boss@example.com"], ["Boss@Example.com"]), null, "case-insensitive exact match");
  assert(allowlistVerdict(["boss@example.com", "x@evil.io"], ["boss@example.com"])?.includes("x@evil.io"), "one bad recipient fails the whole message");
  const mime = buildMime((ok as { item: Approved }).item, "courier@example.com", "id1@prompit.local");
  assert(/^From: courier@example.com\r\n/.test(mime), "From is the courier's, never the file's");
  assert(/Content-Transfer-Encoding: base64/.test(mime));
  assert(!/format c:/.test(mime));
});

/** A fake SMTP server over plain TCP that records the transaction. */
function fakeSmtp(rejectRcpt = false): { port: number; got: string[]; data: string[]; close: () => void } {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const got: string[] = []; const data: string[] = [];
  (async () => {
    for await (const conn of listener) {
      (async () => {
        const enc = new TextEncoder(), dec = new TextDecoder();
        const w = (s: string) => conn.write(enc.encode(s + "\r\n"));
        await w("220 fake ESMTP");
        let buf = ""; let inData = false;
        const chunk = new Uint8Array(65536);
        for (;;) {
          const n = await conn.read(chunk); if (n === null) break;
          buf += dec.decode(chunk.subarray(0, n));
          for (;;) {
            if (inData) {
              const end = buf.indexOf("\r\n.\r\n"); if (end < 0) break;
              data.push(buf.slice(0, end)); buf = buf.slice(end + 5); inData = false; await w("250 queued as 42");
              continue;
            }
            const nl = buf.indexOf("\r\n"); if (nl < 0) break;
            const line = buf.slice(0, nl); buf = buf.slice(nl + 2); got.push(line);
            if (/^EHLO/.test(line)) await w("250-fake\r\n250 AUTH PLAIN");
            else if (/^AUTH PLAIN/.test(line)) { let creds = ""; try { creds = atob(line.slice(11).trim()); } catch { /* bad */ } await w(creds === "\0u\0p" ? "235 ok" : "535 bad creds"); }
            else if (/^MAIL FROM/.test(line)) await w("250 ok");
            else if (/^RCPT TO/.test(line)) await w(rejectRcpt ? "550 no such user" : "250 ok");
            else if (/^DATA/.test(line)) { await w("354 go"); inData = true; }
            else if (/^QUIT/.test(line)) { await w("221 bye"); conn.close(); return; }
            else await w("500 what");
          }
        }
      })().catch(() => {});
    }
  })().catch(() => {});
  return { port: (listener.addr as Deno.NetAddr).port, got, data, close: () => listener.close() };
}

Deno.test("outbox: an approved request is delivered by SMTP byte-identical, filed as sent with a receipt; a failure is filed as failed", async () => {
  const srv = fakeSmtp();
  const root = Deno.makeTempDirSync({ prefix: "courier_outbox_" }).replaceAll("\\", "/");
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/report.json`, approved());
    Deno.writeTextFileSync(`${outbox}/approved/stranger.json`, approved({ to: ["someone@else.io"] }));
    Deno.writeTextFileSync(`${outbox}/approved/notes.json`, "{not json");
    Deno.writeTextFileSync(`${outbox}/pending.json`, approved());   // top level: NOT approved, never touched
    const smtp = { host: "127.0.0.1", port: srv.port, user: "u", pass: "p", from: "courier@example.com", insecure_plain_tcp: true };
    const r = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, smtp);
    assertEquals(r.sent, ["report.json"]);
    assertEquals(r.failed.map((f) => f.name).sort(), ["notes.json", "stranger.json"]);
    assert(r.failed.find((f) => f.name === "stranger.json")!.why.includes("allowlist"), "the allowlist is the reason");
    assert(srv.got.some((l) => l === "RCPT TO:<boss@example.com>"), "delivered to the approved recipient: " + srv.got.join(" | "));
    assert(!srv.got.some((l) => /else\.io/.test(l)), "the stranger never reached the server");
    // The body travels base64-encoded (so a bare "." line can never appear in
    // DATA); what proves delivery is that it decodes back to the original.
    const b64 = srv.data[0].split("\r\n\r\n")[1].replace(/\s+/g, "");
    assertEquals(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))), "All good.\n.\nDot line above.", "the body arrived byte-identical");
    assert(!srv.data[0].split("\r\n").some((l) => l === "."), "no bare dot line inside DATA");
    const receipt = JSON.parse(Deno.readTextFileSync(`${outbox}/sent/report.json`));
    assertEquals(receipt.courier.outcome, "sent");
    assert(/@prompit\.local/.test(receipt.courier.detail), "the receipt carries the message id");
    assert(!(await Deno.stat(`${outbox}/approved/report.json`).catch(() => null)), "moved out of approved/");
    assert(await Deno.stat(`${outbox}/failed/stranger.json`).catch(() => null), "filed as failed");
    assert(await Deno.stat(`${outbox}/pending.json`).catch(() => null), "VALIDITY: a pending (unapproved) request is untouched");
    // Auto-approve: a PENDING request to an opted-in address goes without a tap; any other address does not.
    Deno.writeTextFileSync(`${outbox}/self.json`, JSON.stringify({ kind: "email", to: "me@example.com", subject: "note to self", body: "remember" }));
    Deno.writeTextFileSync(`${outbox}/other.json`, JSON.stringify({ kind: "email", to: "boss@example.com", subject: "x", body: "y" }));
    const r2 = await deliverOutbox({ outbox, allow_to: ["boss@example.com", "me@example.com"], auto_approve_to: ["me@example.com"] }, smtp);
    assertEquals(r2.sent, ["self.json"], "only the opted-in recipient is auto-sent");
    assert(await Deno.stat(`${outbox}/other.json`).catch(() => null), "the rest still waits for a person");
    assertEquals(JSON.parse(Deno.readTextFileSync(`${outbox}/sent/self.json`)).decided_by, "auto-approve", "and the receipt says who decided");
  } finally { srv.close(); Deno.removeSync(root, { recursive: true }); }
});

Deno.test("outbox: a recipient the server refuses fails cleanly, and bad credentials fail before any content is sent", async () => {
  const srv = fakeSmtp(true);
  try {
    const item = (parseApproved(approved()) as { item: Approved }).item;
    const r = await smtpSend({ host: "127.0.0.1", port: srv.port, user: "u", pass: "p", from: "c@example.com", insecure_plain_tcp: true }, item, buildMime(item, "c@example.com", "x@prompit.local"));
    assert(!r.ok && /RCPT/.test((r as { error: string }).error), "the refusal is named: " + JSON.stringify(r));
    assert(!srv.got.some((l) => l === "DATA"), "no DATA after a refused recipient");
    const bad = await smtpSend({ host: "127.0.0.1", port: srv.port, user: "wrong", pass: "p", from: "c@example.com", insecure_plain_tcp: true }, item, "x");
    assert(!bad.ok && /AUTH/.test((bad as { error: string }).error));
  } finally { srv.close(); }
});

Deno.test("outbox: the source is claimed before send, so a crash mid-send cannot cause a resend (#12)", async () => {
  const root = Deno.makeTempDirSync({ prefix: "courier_outbox_claim_" }).replaceAll("\\", "/");
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/report.json`, approved());
    let sawClaimedDuringSend = false;
    const fakeSend = async (): Promise<{ ok: true; reply: string }> => {
      // Mid-send: the original name must already be gone and the claimed
      // copy already on disk, or a second poll racing this one could pick
      // the same file up again -- the exact defect #12 closes.
      const original = await Deno.stat(`${outbox}/approved/report.json`).catch(() => null);
      const claim = await Deno.stat(`${outbox}/approved/report.json.claiming`).catch(() => null);
      sawClaimedDuringSend = !original && !!claim;
      return { ok: true, reply: "250 ok" };
    };
    const r = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, { host: "x", port: 1, user: "u", pass: "p", from: "c@example.com" }, fakeSend);
    assert(sawClaimedDuringSend, "the file was renamed to its claimed name before send() ran");
    assertEquals(r.sent, ["report.json"]);
    assert(!(await Deno.stat(`${outbox}/approved/report.json.claiming`).catch(() => null)), "the claimed copy is cleaned up on a normal finish");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("outbox: a send that succeeds but cannot be filed is reported as sent, never as NOT sent (#12)", async () => {
  const root = Deno.makeTempDirSync({ prefix: "courier_outbox_stuck_" }).replaceAll("\\", "/");
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/report.json`, approved());
    Deno.writeTextFileSync(`${outbox}/sent`, "blocks the folder");   // "sent" exists as a FILE: mkdir and the receipt write both fail
    const fakeSend = (): Promise<{ ok: true; reply: string }> => Promise.resolve({ ok: true, reply: "250 ok" });
    const r = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, { host: "x", port: 1, user: "u", pass: "p", from: "c@example.com" }, fakeSend);
    assertEquals(r.sent, [], "not counted as a clean send -- the filing failed");
    assertEquals(r.failed, [], "and never counted as NOT sent -- it was sent");
    assertEquals(r.stuck.length, 1);
    assert(r.stuck[0].name === "report.json" && /^sent, but/.test(r.stuck[0].why), "worded as sent: " + JSON.stringify(r.stuck[0]));
    assert(await Deno.stat(`${outbox}/approved/report.json.claiming`).catch(() => null), "the claimed copy is left in place for a person to reconcile");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("outbox: a folder that cannot be LISTED is reported, not read as merely empty (#13)", async () => {
  const root = Deno.makeTempDirSync({ prefix: "courier_outbox_blocked_" }).replaceAll("\\", "/");
  const root2 = Deno.makeTempDirSync({ prefix: "courier_outbox_empty_" }).replaceAll("\\", "/");
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(outbox, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved`, "not a directory");   // approved/ can never be opened as a folder
    const smtp = { host: "127.0.0.1", port: 1, user: "u", pass: "p", from: "c@example.com" };
    const r = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, smtp);
    assert(r.blocked && /approved/.test(r.blocked), "the unreadable folder is named: " + r.blocked);
    assertEquals(r.sent, []); assertEquals(r.failed, []);
    // VALIDITY: an ordinary MISSING approved/ (nothing approved yet) is not reported as blocked.
    const outbox2 = `${root2}/outbox`;
    Deno.mkdirSync(outbox2, { recursive: true });
    const r2 = await deliverOutbox({ outbox: outbox2, allow_to: ["boss@example.com"] }, smtp);
    assertEquals(r2.blocked, null, "an ordinary missing folder is silent, not reported as blocked");
  } finally { Deno.removeSync(root, { recursive: true }); Deno.removeSync(root2, { recursive: true }); }
});

Deno.test("outbox: a .claiming file left by a crash mid-send is filed once as interrupted and reported, not ignored forever (#12 amendment)", async () => {
  const root = Deno.makeTempDirSync({ prefix: "courier_outbox_leftover_" }).replaceAll("\\", "/");
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/report.json.claiming`, approved());   // exactly what a crash leaves
    const smtp = { host: "127.0.0.1", port: 1, user: "u", pass: "p", from: "c@example.com" };
    // v11.35 review (MEDIUM): a FRESH claim may belong to a sibling courier
    // mid-send. Left alone until it is older than CLAIM_STALE_MS.
    const r0 = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, smtp);
    assertEquals(r0.stuck, [], "a claim younger than the floor is not touched: a live poll may own it");
    assert(await Deno.stat(`${outbox}/approved/report.json.claiming`).catch(() => null), "VALIDITY: still there");
    const old = new Date(Date.now() - CLAIM_STALE_MS - 60_000);
    Deno.utimeSync(`${outbox}/approved/report.json.claiming`, old, old);
    const r = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, smtp);
    assertEquals(r.sent, [], "never counted as sent - nobody knows");
    assertEquals(r.failed, [], "and never as a plain failure - it may well have gone");
    assertEquals(r.stuck.length, 1, "reported once as stuck: " + JSON.stringify(r.stuck));
    assert(/UNKNOWN/.test(r.stuck[0].why), "and honest about what is known: " + r.stuck[0].why);
    assert(!(await Deno.stat(`${outbox}/approved/report.json.claiming`).catch(() => null)), "the leftover is gone from approved/");
    const filed = JSON.parse(Deno.readTextFileSync(`${outbox}/failed/report.json`));
    assertEquals(filed.courier.outcome, "interrupted", "filed with the honest outcome, so it is not looked at again");
    // Second poll: nothing left to say - the point of filing it.
    const r2 = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, smtp);
    assertEquals(r2.stuck, [], "not repeated on the next poll");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("outbox v12.69 (B35): a long body is encoded whole, where one spread of its bytes overflowed the stack", () => {
  const body = "é漢🙂 ".repeat(14_000);   // under parseApproved's 100,000 characters, about 154,000 bytes
  assert(body.length <= 100_000 && "item" in parseApproved(approved({ body })), "VALIDITY: a body the courier accepts");
  let oneSpreadThrew = false;
  try { btoa(String.fromCharCode(...new TextEncoder().encode(body))); } catch { oneSpreadThrew = true; }
  assert(oneSpreadThrew, "VALIDITY: the old one-spread encoding throws on it");
  const b64 = utf8Base64(body);
  assertEquals(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))), body, "decodes back to the same text");
  assertEquals(utf8Base64("Grüße"), btoa(String.fromCharCode(...new TextEncoder().encode("Grüße"))), "and a short one is what it always was");
  const item = (parseApproved(approved({ body, subject: "Größe ".repeat(30).trim() })) as { item: Approved }).item;
  const mime = buildMime(item, "c@example.com", "id@prompit.local");
  assert(mime.includes("Subject: =?UTF-8?B?"), "the subject too");
});

Deno.test("outbox v12.69 (B35): a send that throws is filed at once as UNKNOWN, never left claimed", async () => {
  const root = Deno.makeTempDirSync({ prefix: "courier_outbox_throw_" }).replaceAll("\\", "/");
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/report.json`, approved());
    const throwing = (): Promise<{ ok: true; reply: string }> => Promise.reject(new Error("socket reset mid-DATA"));
    const r = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, { host: "x", port: 1, user: "u", pass: "p", from: "c@example.com" }, throwing);
    assertEquals(r.sent, []);
    assertEquals(r.failed.length, 1, "reported in this pass");
    assert(/UNKNOWN/.test(r.failed[0].why) && /socket reset mid-DATA/.test(r.failed[0].why), "said as unknown, with why: " + r.failed[0].why);
    assert(!(await Deno.stat(`${outbox}/approved/report.json.claiming`).catch(() => null)), "no claimed copy left behind");
    const filed = [...Deno.readDirSync(`${outbox}/failed`)].map((e) => e.name);
    assertEquals(filed.length, 1, "filed under failed/");
    assert(/UNKNOWN/.test(JSON.parse(Deno.readTextFileSync(`${outbox}/failed/${filed[0]}`)).courier.detail), "the receipt says so too");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* v12.69 (S20): a hand-written route's mail without approval: a link waits for a person, and a day holds at most
 * LEGACY_AUTO_DAILY_MAX. These imports are hoisted; they sit here so nothing above changed. */
import { LEGACY_AUTO_DAILY_MAX } from "./outbox.ts";
import { mailPass as mailPass1269, type CourierConfig as Cfg1269o } from "./courier.ts";

Deno.test("outbox v12.69 (S20): mail that would go without approval waits for a person when it holds a link, and past today's cap", async () => {
  const root = Deno.makeTempDirSync({ prefix: "courier_outbox_s20_" }).replaceAll("\\", "/");
  const smtp = { host: "x", port: 1, user: "u", pass: "p", from: "c@example.com" };
  const sentTo: string[] = [];
  const fakeSend = (_s: unknown, item: Approved): Promise<{ ok: true; reply: string }> => { sentTo.push(item.subject); return Promise.resolve({ ok: true, reply: "250 ok" }); };
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(outbox, { recursive: true });
    const req = (subject: string, body = "plain words") => JSON.stringify({ kind: "email", to: ["me@example.com"], subject, body });
    Deno.writeTextFileSync(`${outbox}/a.json`, req("no link"));
    Deno.writeTextFileSync(`${outbox}/b.json`, req("a link", "see https://example.com/x"));
    Deno.writeTextFileSync(`${outbox}/c.json`, req("www.example.com in the subject"));
    const route = { outbox, allow_to: ["me@example.com"], auto_approve_to: ["me@example.com"] };
    const r = await deliverOutbox(route, smtp, fakeSend);
    assertEquals([r.sent, r.auto, r.held, sentTo], [["a.json"], 1, 0, ["no link"]], "the two with a link were never claimed");
    assert(!!(await Deno.stat(`${outbox}/b.json`).catch(() => null)) && !!(await Deno.stat(`${outbox}/c.json`).catch(() => null)), "they wait in the outbox, for OUTBOX");
    // The cap: two left today, three ready.
    for (const n of ["d", "e", "f"]) Deno.writeTextFileSync(`${outbox}/${n}.json`, req("mail " + n));
    sentTo.length = 0;
    const capped = await deliverOutbox({ ...route, auto_left: 2 }, smtp, fakeSend);
    assertEquals([capped.sent.length, capped.auto, capped.held], [2, 2, 1], "two went, one waits");
    const none = await deliverOutbox({ ...route, auto_left: 0 }, smtp, fakeSend);
    assertEquals([none.sent.length, none.auto, none.held], [0, 0, 1], "nothing left today: nothing goes");
    assertEquals(LEGACY_AUTO_DAILY_MAX, 20);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("courier v12.69 (S20): the courier counts each route's mail without approval by day, says once when the cap holds mail back, and starts again the next day", async () => {
  const root = Deno.makeTempDirSync({ prefix: "courier_mail_s20_" }).replaceAll("\\", "/");
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(outbox, { recursive: true });
    // An SMTP port nothing listens on: the sends fail, but each is still an automatic send claimed and counted.
    const cfg = {
      alerts: "x", gotify_url: "http://127.0.0.1:1", gotify_token: "t", poll_seconds: 15, heartbeat_minutes: 30, digest_hour: null, include_detail: false,
      smtp: { host: "127.0.0.1", port: 1, user: "u", pass: "p", from: "c@example.com" },
      routes: [{ project: "shop", outbox, allow_to: ["me@example.com"], auto_approve_to: ["me@example.com"] }],
    } as unknown as Cfg1269o;
    const day = new Date(2026, 9, 23, 10, 0, 0);
    const today = `2026-10-23`;
    Deno.writeTextFileSync(`${outbox}/a.json`, JSON.stringify({ kind: "email", to: ["me@example.com"], subject: "s", body: "b" }));
    const m1 = await mailPass1269(cfg, { day: today, counts: { [outbox]: LEGACY_AUTO_DAILY_MAX }, said: [] }, day);
    assertEquals(m1.messages.map((m) => m.title), ["Mail waits for approval (shop)"], "the cap reached: said");
    assertEquals([m1.legacy_auto.counts[outbox], m1.legacy_auto.said], [LEGACY_AUTO_DAILY_MAX, [outbox]]);
    const m2 = await mailPass1269(cfg, m1.legacy_auto, day);
    assertEquals(m2.messages, [], "once a day");
    const next = await mailPass1269(cfg, m2.legacy_auto, new Date(2026, 9, 24, 10, 0, 0));
    assertEquals([next.legacy_auto.day, next.legacy_auto.counts[outbox], next.legacy_auto.said], ["2026-10-24", 1, []], "a new day: counted from nothing, and it went (to be filed as failed here)");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/** A stand-in SMTP server that goes wrong in one place: `rcpt` refuses the recipient; `refuse` answers the finished message
 *  with a 451; `hangup` takes the whole message and closes the connection without a word. */
function brokenSmtp1275(at: "rcpt" | "refuse" | "hangup"): { port: number; close: () => void } {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  (async () => {
    for await (const conn of listener) {
      (async () => {
        const enc = new TextEncoder(), dec = new TextDecoder();
        const w = (s: string) => conn.write(enc.encode(s + "\r\n"));
        await w("220 fake ESMTP");
        let buf = ""; let inData = false;
        const chunk = new Uint8Array(65536);
        for (;;) {
          const n = await conn.read(chunk); if (n === null) break;
          buf += dec.decode(chunk.subarray(0, n));
          for (;;) {
            if (inData) {
              const end = buf.indexOf("\r\n.\r\n"); if (end < 0) break;
              buf = buf.slice(end + 5); inData = false;
              if (at === "hangup") { conn.close(); return; }
              await w("451 4.3.0 try again later");
              continue;
            }
            const nl = buf.indexOf("\r\n"); if (nl < 0) break;
            const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
            if (/^EHLO/.test(line)) await w("250-fake\r\n250 AUTH PLAIN");
            else if (/^AUTH PLAIN/.test(line)) await w("235 ok");
            else if (/^MAIL FROM/.test(line)) await w("250 ok");
            else if (/^RCPT TO/.test(line)) await w(at === "rcpt" ? "550 no such user" : "250 ok");
            else if (/^DATA/.test(line)) { await w("354 go"); inData = true; }
            else if (/^QUIT/.test(line)) { await w("221 bye"); conn.close(); return; }
            else await w("500 what");
          }
        }
      })().catch(() => {});
    }
  })().catch(() => {});
  return { port: (listener.addr as Deno.NetAddr).port, close: () => listener.close() };
}

Deno.test("outbox v12.75 (addendum g5-C9): an error after the message body went out is marked, so that nothing sends it again; an error before it, or an answer to it, is not", async () => {
  const item = (parseApproved(approved()) as { item: Approved }).item;
  const mime = buildMime(item, "courier@example.com", "id1@prompit.local");
  const marked = async (at: "rcpt" | "refuse" | "hangup") => {
    const srv = brokenSmtp1275(at);
    try {
      const r = await smtpSend({ host: "127.0.0.1", port: srv.port, user: "u", pass: "p", from: "courier@example.com", insecure_plain_tcp: true }, item, mime);
      return { ok: r.ok, error: "error" in r ? r.error : "", after_data: (r as { after_data?: unknown }).after_data === true };
    } finally { srv.close(); }
  };
  const hung = await marked("hangup");
  assert(!hung.ok && /closed the connection/.test(hung.error), "VALIDITY: the connection ended after the message: " + JSON.stringify(hung));
  assertEquals(hung.after_data, true, "marked: the mail may have gone");
  const early = await marked("rcpt");
  assert(!early.ok && /550/.test(early.error), "VALIDITY: the recipient was refused: " + JSON.stringify(early));
  assertEquals(early.after_data, false, "before the message went out: certainly not sent, not marked");
  const answered = await marked("refuse");
  assert(!answered.ok && /451/.test(answered.error), "VALIDITY: the server answered the message with a refusal: " + JSON.stringify(answered));
  assertEquals(answered.after_data, false, "the server said no to it: certainly not sent, not marked");
});
