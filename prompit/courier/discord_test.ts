// PROMPIT courier — Discord (v12.6). No third-party imports; a fake webhook on loopback where a
// real HTTP answer matters, an injected sender everywhere else. Nothing real is touched.
import {
  receiptPath, stampClaim,
  deliverDiscord, discordDelta, discordPost, discordStatus, discordTestPass, freshDiscordDay, isDiscordKind,
  DISCORD_TEST_TEXT, DISCORD_TESTS_PER_DAY, parseConnectorsFile, parseDiscordRequest,
  scrubAddresses, DISCORD_CLAIM_STALE_MS, DISCORD_MAX_RETRIES, SUPPRESS_EMBEDS, type ConnectorsFile, type DiscordPost,
  DISCORD_WEBHOOK_RE, webhookProblem, auditDiscordBot, forgetDiscordAudit, DISCORD_AUDIT_MS, DISCORD_AUDIT_RETRY_MS, scrubDiscordToken,
} from "./discord.ts";
import { deliverOutbox } from "./outbox.ts";
import { courierCodeSha, courierHere, deliver, discordPass, loadConfig, placeWebhookPlaceholders, webhooksFrom, COURIER_CODE_FILES } from "./courier.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const HOOK_TEAM = "https://discord.com/api/webhooks/123456789012345678/" + "a".repeat(68);
const HOOK_ME = "https://discord.com/api/webhooks/223456789012345678/" + "b".repeat(68);
const conn = (over: Partial<ConnectorsFile["discord"]> = {}, allow = ["team", "me"]): ConnectorsFile => ({
  discord: { enabled: true, destinations: [{ name: "team", mine: false }, { name: "me", mine: true }], mine_daily_cap: 2, ...over },
  routes: [{ project: "intake", outbox: "", allow }],
});
function outboxDir(): { root: string; outbox: string } {
  const root = Deno.makeTempDirSync({ prefix: "discord126_" }).replaceAll("\\", "/");
  Deno.mkdirSync(`${root}/outbox/approved`, { recursive: true });
  return { root, outbox: `${root}/outbox` };
}
const approvedMsg = (over: Record<string, unknown> = {}) => JSON.stringify({ kind: "message", to: "team", text: "build passed", decided: "approve", decided_at: "t", decided_by: "operator", request_sha256: "x", ...over });
/** A recording sender that answers like the webhook API. */
function recorder(answer: (n: number) => Awaited<ReturnType<DiscordPost>> = () => ({ ok: true, id: "1111" })): { post: DiscordPost; calls: { url: string; body: unknown }[] } {
  const calls: { url: string; body: unknown }[] = [];
  return { calls, post: (url, body) => { calls.push({ url, body }); return Promise.resolve(answer(calls.length)); } };
}
const now = new Date("2026-09-27T10:00:00");

Deno.test("discord: connectors.json is read strictly, and a file that does not hold together is Discord off", () => {
  const ok = parseConnectorsFile(JSON.stringify({ discord: { enabled: true, destinations: [{ name: "team" }, { name: "me", mine: true }], mine_daily_cap: 5 }, routes: [{ project: "p", outbox: "C:\\x\\outbox", allow: ["team"] }], extra: 1 }));
  assert(!("error" in ok), JSON.stringify(ok));
  assertEquals(ok.routes, [{ project: "p", outbox: "C:\\x\\outbox", allow: ["team"] }]);
  for (const bad of [
    "{", "[]",
    JSON.stringify({ discord: { destinations: [{ name: "Team" }] } }),
    JSON.stringify({ discord: { destinations: [{ name: "a", mine: true }, { name: "b", mine: true }] } }),
    JSON.stringify({ discord: { destinations: [{ name: "a" }] }, routes: [{ project: "p", outbox: "relative\\outbox", allow: ["a"] }] }),
    JSON.stringify({ discord: { destinations: [{ name: "a" }] }, routes: [{ project: "p", outbox: "C:\\x", allow: ["ghost"] }] }),
  ]) assert("error" in parseConnectorsFile(bad), "must be refused: " + bad.slice(0, 60));
});

Deno.test("discord: a request is kind, to and text, and nothing else", () => {
  assertEquals(parseDiscordRequest({ kind: "message", to: " Team ", text: " hi \r\n there ", url: "x" }), { item: { kind: "message", to: "team", text: "hi \n there" } });
  assertEquals(parseDiscordRequest({ kind: "notify", to: "team", text: "done" }), { item: { kind: "notify", text: "done" } });
  for (const bad of [{ kind: "message", to: "no spaces", text: "x" }, { kind: "message", to: "team", text: "x".repeat(1901) }, { kind: "email", text: "x" }, { kind: "notify", text: "\u0000" }]) {
    assert("error" in parseDiscordRequest(bad), JSON.stringify(bad));
  }
  assert(isDiscordKind(approvedMsg()) && isDiscordKind(JSON.stringify({ kind: "notify" })) && !isDiscordKind(JSON.stringify({ kind: "email" })) && !isDiscordKind("{"));
});

Deno.test("discord: an address never leaves in any text", () => {
  const deno = `error sending request for url (${HOOK_TEAM}?wait=true): client error (Connect): dns error`;
  const s = scrubAddresses(deno);
  assert(!s.includes("discord.com/api") && !s.includes("aaaa") && s.includes("<address withheld>"), s);
  const status = discordStatus(conn(), { team: HOOK_TEAM, me: "https://example.com/not-a-webhook" }, { ...freshDiscordDay("d"), last_error: deno }, { net: true, unreadable: [] });
  assert(!JSON.stringify(status).includes("://"), JSON.stringify(status));
  assertEquals((status.destinations as { webhook: string }[]).map((d) => d.webhook), ["pasted", "not a Discord webhook address"], "VALIDITY: the status still says which are pasted");
});

Deno.test("discord: an approved message is posted with mentions and previews off, and filed with a receipt that holds no address", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/m1.json`, approvedMsg());
    const { post, calls } = recorder();
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, conn(), { team: HOOK_TEAM, me: HOOK_ME }, freshDiscordDay(), now, post);
    assertEquals(r.sent, ["m1.json"]);
    assertEquals(calls.length, 1);
    assertEquals(calls[0].url, HOOK_TEAM);
    assertEquals(calls[0].body, { content: "build passed", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    const receipt = Deno.readTextFileSync(`${outbox}/sent/m1.json`);
    assert(!receipt.includes("://") && JSON.parse(receipt).courier.detail === "Discord message 1111", receipt);
    assert(!exists(`${outbox}/approved/m1.json`) && !exists(`${outbox}/approved/m1.json.sending`), "the claim is gone");
    assertEquals([r.day.sent, r.day.auto], [1, 0]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: nothing unapproved, ungranted or unpasted is ever posted", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, approvedMsg({ decided_by: "model" }));
    Deno.writeTextFileSync(`${outbox}/approved/b.json`, approvedMsg({ to: "me" }));
    Deno.writeTextFileSync(`${outbox}/approved/c.json`, approvedMsg({ to: "ghost" }));
    Deno.writeTextFileSync(`${outbox}/approved/d.json`, approvedMsg());
    Deno.writeTextFileSync(`${outbox}/pending-message.json`, JSON.stringify({ kind: "message", to: "team", text: "not approved" }));
    const { post, calls } = recorder();
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: "https://example.com/api/webhooks/1/x" }, freshDiscordDay(), now, post);
    assertEquals(calls.length, 0, "not one post");
    const why = Object.fromEntries(r.failed.map((f) => [f.name, f.why]));
    assert(why["a.json"] === "not approved by the operator", JSON.stringify(why));
    assert(/may not send to "me"/.test(why["b.json"]), JSON.stringify(why));
    assert(/"ghost" is not a Discord destination/.test(why["c.json"]), JSON.stringify(why));
    assert(/not a Discord webhook address/.test(why["d.json"]), "an address that is not discord.com is never used: " + JSON.stringify(why));
    assert(exists(`${outbox}/pending-message.json`), "a pending message waits for the operator, always");
    // Switched off, with a request that WOULD go if it were on (the folder above is empty by now).
    Deno.writeTextFileSync(`${outbox}/approved/e.json`, approvedMsg());
    const off = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({ enabled: false }), { team: HOOK_TEAM }, freshDiscordDay(), now, post);
    assertEquals([off.sent, off.failed, calls.length], [[], [], 0], "switched off: nothing at all");
    assert(exists(`${outbox}/approved/e.json`), "left where it is");
    const on = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK_TEAM }, freshDiscordDay(), now, post);
    assertEquals([on.sent, calls.length], [["e.json"], 1], "VALIDITY: switched on, the same request goes");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: a note to the operator goes without a tap within the cap, never with a link, and says so in its receipt", async () => {
  const { root, outbox } = outboxDir();
  try {
    for (const n of [1, 2, 3]) Deno.writeTextFileSync(`${outbox}/n${n}.json`, JSON.stringify({ kind: "notify", text: `note ${n}` }));
    Deno.writeTextFileSync(`${outbox}/link.json`, JSON.stringify({ kind: "notify", text: "see https://example.com/?q=secret" }));
    // A pending MESSAGE beside them: the auto-send rule is for notes only.
    Deno.writeTextFileSync(`${outbox}/a-message.json`, JSON.stringify({ kind: "message", to: "me", text: "not approved" }));
    const { post, calls } = recorder();
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, conn({ mine_daily_cap: 2 }), { team: HOOK_TEAM, me: HOOK_ME }, freshDiscordDay(), now, post);
    assert(exists(`${outbox}/a-message.json`) && !r.sent.includes("a-message.json"), "a pending message is never sent without a person");
    Deno.removeSync(`${outbox}/a-message.json`);
    assertEquals(r.sent.length, 2, "the cap is 2");
    assertEquals(calls.length, 2);
    assert(calls.every((c) => c.url === HOOK_ME), "only to the operator's own destination");
    assertEquals(calls.map((c) => (c.body as { content: string }).content).sort(), r.sent.map((n) => `[intake] note ${n[1]}`).sort(), "the note, prefixed with its project");
    assertEquals(r.day.auto, 2);
    assert(exists(`${outbox}/link.json`), "a note with a link waits for a person");
    const waiting = Deno.readDirSync(outbox).toArray().filter((e) => e.isFile).map((e) => e.name).filter((n) => n !== "link.json");
    assertEquals(waiting.length, 1, "past the cap it waits too");
    const receipt = JSON.parse(Deno.readTextFileSync(`${outbox}/sent/${r.sent[0]}`));
    assertEquals([receipt.decided_by, receipt.courier.outcome], ["auto-send", "sent"]);
    const again = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, conn({ mine_daily_cap: 2 }), { team: HOOK_TEAM, me: HOOK_ME }, r.day, now, post);
    assertEquals([again.sent, calls.length], [[], 2], "the cap holds across passes the same day");
    const tomorrow = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, conn({ mine_daily_cap: 2 }), { team: HOOK_TEAM, me: HOOK_ME }, r.day, new Date("2026-09-28T09:00:00"), post);
    assertEquals(tomorrow.sent, waiting, "and resets the next day");
    Deno.writeTextFileSync(`${outbox}/n4.json`, JSON.stringify({ kind: "notify", text: "note 4" }));
    const notMine = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn(), { me: HOOK_ME }, freshDiscordDay(), now, post);
    assert(notMine.sent.length === 0 && exists(`${outbox}/n4.json`), "a project not granted the operator's destination never auto-sends");
    assertEquals(calls.length, 3);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: a rate limit puts the request back and waits; five in a row and it is filed as failed", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/m.json`, approvedMsg());
    Deno.writeTextFileSync(`${outbox}/approved/z.json`, approvedMsg());
    const { post, calls } = recorder(() => ({ ok: false, retryAfterMs: 2000, error: "rate limited by Discord" }));
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK_TEAM }, freshDiscordDay(), now, post);
    assertEquals([calls.length, r.failed.length], [1, 0], "one try, then the pass stops");
    assert(exists(`${outbox}/approved/m.json`) && exists(`${outbox}/approved/z.json`), "put back where it was");
    assertEquals(r.day.retry_at, new Date(now.getTime() + 2000).toISOString());
    const soon = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK_TEAM }, r.day, new Date(now.getTime() + 1000), post);
    assertEquals(calls.length, 1, "nothing is tried before the limit ends");
    let day = soon.day;
    for (let i = 0; i < DISCORD_MAX_RETRIES + 1; i++) day = (await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK_TEAM }, day, new Date(now.getTime() + 10_000 * (i + 1)), post)).day;
    const gaveUp = ["m.json", "z.json"].filter((n) => exists(`${outbox}/failed/${n}`));
    assertEquals(gaveUp.length, 1, "the first one tried is filed as failed, not retried for ever");
    assert(/rate limited by Discord 5 times/.test(Deno.readTextFileSync(`${outbox}/failed/${gaveUp[0]}`)));
    assertEquals(calls.length, 8, "1, none while waiting, then one per pass (six passes), two in the pass where the first gives up and the next is tried");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: a failure that quotes the address is filed, counted and reported without it", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/m.json`, approvedMsg());
    // What Deno's fetch says when the host cannot be reached: the whole URL, token and all.
    const { post } = recorder(() => ({ ok: false, error: `error sending request for url (${HOOK_TEAM}?wait=true): client error (Connect)` }));
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK_TEAM }, freshDiscordDay(), now, post);
    assertEquals(r.failed.length, 1, "VALIDITY: it failed, with the address in the sender's error");
    const receipt = Deno.readTextFileSync(`${outbox}/failed/m.json`);
    for (const [what, text] of [["receipt", receipt], ["why", r.failed[0].why], ["last_error", r.day.last_error ?? ""]]) {
      assert(!text.includes("://") && !text.includes("a".repeat(20)), `${what} holds the address: ${text}`);
    }
    assert(receipt.includes("<address withheld>"), "and says so: " + receipt);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: an interrupted send is filed as failed once, never sent again", async () => {
  const { root, outbox } = outboxDir();
  try {
    const claimed = `${outbox}/approved/m.json.sending`;
    Deno.writeTextFileSync(claimed, approvedMsg());
    Deno.utimeSync(claimed, new Date(now.getTime() - DISCORD_CLAIM_STALE_MS - 1000), new Date(now.getTime() - DISCORD_CLAIM_STALE_MS - 1000));
    const { post, calls } = recorder();
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK_TEAM }, freshDiscordDay(), now, post);
    assertEquals([calls.length, r.stuck.length], [0, 1]);
    assert(/UNKNOWN/.test(JSON.parse(Deno.readTextFileSync(`${outbox}/failed/m.json`)).courier.detail));
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: the mail pass leaves a Discord request alone, and the Discord pass leaves mail alone", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/chat.json`, approvedMsg());
    let smtpCalls = 0;
    const d = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, { host: "x", port: 465, user: "u", pass: "p", from: "f@x.co" }, () => { smtpCalls++; return Promise.resolve({ ok: true, reply: "250" }); });
    assertEquals([d.sent, d.failed, smtpCalls], [[], [], 0], "not filed as a malformed email");
    assert(exists(`${outbox}/approved/chat.json`));
    Deno.writeTextFileSync(`${outbox}/approved/mail.json`, JSON.stringify({ kind: "email", to: ["boss@example.com"], subject: "s", body: "b", decided: "approve", decided_by: "operator", decided_at: "t", request_sha256: "x" }));
    const { post, calls } = recorder();
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK_TEAM }, freshDiscordDay(), now, post);
    assertEquals([r.sent, calls.length], [["chat.json"], 1]);
    assert(exists(`${outbox}/approved/mail.json`), "mail is left for the mail pass");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: the real sender against a fake webhook: 200 with an id, 429 with its wait, an error without the address", async () => {
  let mode = "ok";
  const got: unknown[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    got.push({ url: new URL(req.url).pathname + new URL(req.url).search, body: await req.json() });
    if (mode === "429") return new Response(JSON.stringify({ retry_after: 1.5 }), { status: 429 });
    if (mode === "500") return new Response("oops " + req.url, { status: 500 });
    return new Response(JSON.stringify({ id: "987654321", content: "x" }), { status: 200 });
  });
  const base = `http://127.0.0.1:${server.addr.port}/api/webhooks/1/abc`;
  try {
    const body = { content: "hi", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS };
    assertEquals(await discordPost(base, body), { ok: true, id: "987654321" });
    assertEquals(got[0], { url: "/api/webhooks/1/abc?wait=true", body });
    mode = "429";
    const rl = await discordPost(base, body);
    assert(!rl.ok && rl.retryAfterMs === 1500, JSON.stringify(rl));
    mode = "500";
    const e = await discordPost(base, body);
    assert(!e.ok && e.error.startsWith("Discord answered 500") && !e.error.includes("127.0.0.1"), "an address echoed by the server is withheld: " + JSON.stringify(e));
  } finally { await server.shutdown(); }
  const dead = await discordPost(base, { content: "hi", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
  assert(!dead.ok && !dead.error.includes("/api/webhooks/"), "a connection error never repeats the address: " + JSON.stringify(dead));
  // VALIDITY: Deno puts the address in the error's cause, and the cause is what says what went
  // wrong; it was read (so the scrub had something to withhold), not dropped.
  assert(dead.error.includes("<address withheld>") && dead.error.length > "fetch failed".length + 20, "the cause is kept, scrubbed: " + JSON.stringify(dead));
});

Deno.test("discord: the courier's pass re-reads connectors.json every poll, writes a status with no address, and pages a broken file once", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/m.json`, approvedMsg());
    const cpath = `${root}/connectors.json`;
    Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: true, destinations: [{ name: "team" }], mine_daily_cap: 3 }, routes: [{ project: "intake", outbox, allow: ["team"] }] }));
    const cfg = { alerts: "x", gotify_url: "http://127.0.0.1:1", gotify_token: "t", poll_seconds: 15, heartbeat_minutes: 30, digest_hour: null, include_detail: false, routes: [], discord_webhooks: { team: HOOK_TEAM } };
    const { post, calls } = recorder();
    const st0 = { last_seq: 0, last_hash: null, last_heartbeat: null, silent_since: null, last_digest_day: null, counts: {} };
    const a = await discordPass(cfg, cpath, st0, now, post);
    assertEquals(calls.length, 1);
    assert(a.messages.some((m) => m.title === "Discord: sent from intake"), JSON.stringify(a.messages));
    assert(!JSON.stringify(a.status).includes("://"), JSON.stringify(a.status));
    assertEquals((a.status.today as { sent: number }).sent, 1);
    Deno.writeTextFileSync(cpath, "{ broken");
    const b = await discordPass(cfg, cpath, a.state, now, post);
    assertEquals(b.messages.filter((m) => /not usable/.test(m.title)).length, 1, "paged once");
    const c = await discordPass(cfg, cpath, b.state, now, post);
    assertEquals(c.messages.filter((m) => /not usable/.test(m.title)).length, 0, "not again while it stays broken");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: the digest counts what each pass added, the first pass after midnight included", () => {
  const d = (day: string, sent: number, failed: number) => ({ ...freshDiscordDay(day), sent, failed });
  assertEquals(discordDelta(d("2026-09-27", 3, 1), d("2026-09-27", 5, 1)), { sent: 2, failed: 0 }, "the same day: the difference");
  assertEquals(discordDelta(d("2026-09-27", 7, 2), d("2026-09-28", 1, 1)), { sent: 1, failed: 1 }, "a new day: counted from zero, not lost");
  assertEquals(discordDelta(undefined, d("2026-09-27", 2, 0)), { sent: 2, failed: 0 }, "the first pass ever");
  assertEquals(discordDelta(d("2026-09-27", 2, 0), undefined), { sent: 0, failed: 0 });
});

Deno.test("discord: courier.json's webhooks drop placeholders and unusable names", () => {
  assertEquals(webhooksFrom({ Team: " " + HOOK_TEAM + " ", me: "PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-ME", "bad name": HOOK_ME, n: 5 }), { team: HOOK_TEAM, n: "5" });
  const dir = Deno.makeTempDirSync({ prefix: "discord126cfg_" });
  try {
    Deno.writeTextFileSync(`${dir}/c.json`, JSON.stringify({ alerts: "C:\\a.jsonl", gotify_url: "http://127.0.0.1:8090", gotify_token: "tok", discord_webhooks: { team: HOOK_TEAM } }));
    assertEquals(loadConfig(`${dir}/c.json`).discord_webhooks, { team: HOOK_TEAM });
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* --- v12.8: the operator's test post --- */
Deno.test("discord: a test posts the fixed line once, under every rule a real post meets", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "discord128_" }).replaceAll("\\", "/");
  const path = `${dir}/discord-test.json`;
  const ask = (o: unknown) => Deno.writeTextFileSync(path, typeof o === "string" ? o : JSON.stringify(o));
  const fresh = (to = "team", ago = 0) => ({ to, requested_at: new Date(now.getTime() - ago).toISOString(), id: "ab12cd34" });
  try {
    const { post, calls } = recorder();
    ask(fresh());
    const ok = await discordTestPass(path, conn(), { team: HOOK_TEAM, me: HOOK_ME }, freshDiscordDay(), now, true, post);
    assertEquals([ok.test?.outcome, ok.test?.to, ok.test?.id, calls.length], ["sent", "team", "ab12cd34", 1]);
    assertEquals(calls[0].body, { content: `${DISCORD_TEST_TEXT} (team)`, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }, "the courier's own words, mentions and previews off");
    assertEquals(calls[0].url, HOOK_TEAM);
    assert(!exists(path), "the request is gone: a test goes once");
    assertEquals([ok.day.tests, ok.day.sent], [1, 0], "counted as a test, not as a sent message");
    assertEquals((await discordTestPass(path, conn(), { team: HOOK_TEAM }, ok.day, now, true, post)).test, null, "no request, nothing done");
    const refused = async (o: unknown, why: RegExp, over: { c?: ConnectorsFile; hooks?: Record<string, string>; net?: boolean; day?: ReturnType<typeof freshDiscordDay> } = {}) => {
      ask(o);
      const before = calls.length;
      const r = await discordTestPass(path, over.c ?? conn(), over.hooks ?? { team: HOOK_TEAM }, over.day ?? freshDiscordDay(), now, over.net ?? true, post);
      assert(r.test?.outcome === "failed" && why.test(r.test.detail), `${JSON.stringify(o)} -> ${JSON.stringify(r.test)}`);
      assertEquals(calls.length, before, "not posted: " + r.test?.detail);
      assert(!exists(path), "and taken, so it is not tried again");
    };
    await refused(fresh("ghost"), /"ghost" is not a Discord destination/);
    await refused(fresh("team", 11 * 60_000), /older than 10 minutes/);
    await refused(fresh(), /switched off/, { c: conn({ enabled: false }) });
    await refused(fresh(), /no webhook address is pasted/, { hooks: {} });
    await refused(fresh(), /not a Discord webhook address/, { hooks: { team: "https://example.com/api/webhooks/1/x" } });
    await refused(fresh(), /may not reach discord\.com yet/, { net: false });
    await refused(fresh(), new RegExp(`limit of ${DISCORD_TESTS_PER_DAY} tests`), { day: { ...freshDiscordDay("2026-09-27"), tests: DISCORD_TESTS_PER_DAY } });
    await refused(fresh(), /rate limit/, { day: { ...freshDiscordDay("2026-09-27"), retry_at: new Date(now.getTime() + 60_000).toISOString() } });
    await refused("{ not json", /could not be read/);
    await refused({ to: "Not A Name!", requested_at: now.toISOString() }, /could not be read/);
    // A failure that quotes the address, and a rate limit that the next pass must honour.
    const bad = recorder(() => ({ ok: false, error: `error sending request for url (${HOOK_TEAM}?wait=true)` }));
    ask(fresh());
    const e = await discordTestPass(path, conn(), { team: HOOK_TEAM }, freshDiscordDay(), now, true, bad.post);
    assert(e.test?.outcome === "failed" && !e.test.detail.includes("://") && e.test.detail.includes("<address withheld>"), JSON.stringify(e.test));
    const rl = recorder(() => ({ ok: false, retryAfterMs: 5000, error: "rate limited by Discord" }));
    ask(fresh());
    const r = await discordTestPass(path, conn(), { team: HOOK_TEAM }, freshDiscordDay(), now, true, rl.post);
    assertEquals(r.day.retry_at, new Date(now.getTime() + 5000).toISOString(), "a rate limit on a test holds every post back too");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord: the courier's pass takes the test request beside connectors.json and reports it, with no address", async () => {
  const { root, outbox } = outboxDir();
  try {
    const cpath = `${root}/connectors.json`;
    Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: true, destinations: [{ name: "team" }], mine_daily_cap: 3 }, routes: [] }));
    Deno.writeTextFileSync(`${root}/discord-test.json`, JSON.stringify({ to: "team", requested_at: now.toISOString(), id: "0f0f0f0f" }));
    const cfg = { alerts: "x", gotify_url: "http://127.0.0.1:1", gotify_token: "t", poll_seconds: 15, heartbeat_minutes: 30, digest_hour: null, include_detail: false, routes: [], discord_webhooks: { team: HOOK_TEAM } };
    const { post, calls } = recorder();
    const st0 = { last_seq: 0, last_hash: null, last_heartbeat: null, silent_since: null, last_digest_day: null, counts: {} };
    const a = await discordPass(cfg, cpath, st0, now, post);
    assertEquals(calls.length, 1, "VALIDITY: posted with no project routed at all");
    const t = a.status.test as { outcome: string; to: string; id: string };
    assertEquals([t.outcome, t.to, t.id], ["sent", "team", "0f0f0f0f"]);
    assert(!JSON.stringify(a.status).includes("://") && !exists(`${root}/discord-test.json`), JSON.stringify(a.status));
    assertEquals(a.messages, [], "no phone message: the operator is looking at the panel that asked");
    const b = await discordPass(cfg, cpath, a.state, now, post);
    assertEquals([calls.length, (b.status.test as { id: string }).id], [1, "0f0f0f0f"], "the last result stays reported; nothing is sent again");
    // A settings file by another name has no test file beside it: it is never read as a test request.
    const other = `${root}/settings.json`;
    Deno.copyFileSync(cpath, other);
    await discordPass(cfg, other, b.state, now, post);
    assert(exists(other) && calls.length === 1, "the settings file is left alone");
    assert(outbox.length > 0);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord: a courier started before Discord was on needs a restart even with no project routed", () => {
  const c = { discord: { enabled: true, destinations: [{ name: "team", mine: false }], mine_daily_cap: 3 }, routes: [] };
  const s = (net: boolean, cc: ConnectorsFile = c) => discordStatus(cc, { team: HOOK_TEAM }, freshDiscordDay("d"), { net, unreadable: [] }).restart_needed;
  assertEquals([s(false), s(true), s(false, { ...c, discord: { ...c.discord, enabled: false } }), s(false, { ...c, discord: { ...c.discord, destinations: [] } })], [true, false, false, false]);
});

/* --- v12.28: a refused address says which part is wrong, and never the address ---
 * The operator, 2 October 2026: an address copied from Discord was refused with nothing but "not a
 * Discord webhook address", and nobody could find the part at fault without reading the secret. */
const ID1228 = "987654321098765432";
const CODE1228 = "Xk7_Qm2-Lp9vRt4WsY8nBc3HdF6jKz1MoGa5Ue0iTq".repeat(2).slice(0, 68);
const HOOK1228 = `https://discord.com/api/webhooks/${ID1228}/${CODE1228}`;
/** True when `why` holds no piece of the id or the code (any 5 characters in a row). */
function quotesNothing1228(why: string): boolean {
  for (const s of [ID1228, CODE1228]) for (let i = 0; i + 5 <= s.length; i++) if (why.includes(s.slice(i, i + 5))) return false;
  return !why.includes("://");
}

Deno.test("discord v12.28: each way an address can be wrong is named, in words that quote none of it", () => {
  assert(DISCORD_WEBHOOK_RE.test(HOOK1228) && webhookProblem(HOOK1228) === null, "VALIDITY: the fixture is a good address");
  assertEquals([webhookProblem(HOOK_TEAM), webhookProblem(HOOK_ME)], [null, null]);
  const tail = `/api/webhooks/${ID1228}/${CODE1228}`;
  const cases: [string, RegExp][] = [
    [`https://ptb.discord.com${tail}`, /the site is ptb\.discord\.com, not discord\.com/],
    [`https://canary.discord.com${tail}`, /the site is canary\.discord\.com, not discord\.com/],
    [`https://discordapp.com${tail}`, /the site is discordapp\.com, not discord\.com/],
    [`https://evil-host.example${tail}`, /^the site is not discord\.com$/],
    [CODE1228, /only the code was pasted/],
    [`${ID1228}/${CODE1228}`, /the start of the address is missing/],
    [`https://discord.com/channels/${ID1228}/123456789012345679`, /a channel's link, not a webhook's/],
    [`https://discord.com/api/v10/webhooks/${ID1228}/${CODE1228}`, /an API version in it/],
    [HOOK1228 + "/", /ends with a \/ after the code/],
    [HOOK1228 + "?wait=true", /from a \? on/],
    [HOOK1228 + "#x", /from a # on/],
    [HOOK1228 + "/github", /more after the code/],
    [HOOK1228.slice(0, 50) + " " + HOOK1228.slice(50), /a space, a line break or an invisible character/],
    [HOOK1228.slice(0, 50) + String.fromCharCode(0x200b) + HOOK1228.slice(50), /invisible character/],
    [HOOK1228.replace("https", "http"), /begins with http, not https/],
    [HOOK1228.replace("https", "HTTPS"), /https is written with capitals/],
    [HOOK1228.replace("discord.com", "Discord.com"), /discord\.com is written with capitals/],
    [HOOK1228.replace("https", "ftp"), /not a web address that begins with https/],
    ["webhook", /not a web address/],
    [`https://discord.com/api/webhook/${ID1228}/${CODE1228}`, /does not read \/api\/webhooks\//],
    [`https://discord.com/api/webhooks//${CODE1228}`, /number after \/webhooks\/ is missing/],
    [`https://discord.com/api/webhooks/98765x4321/${CODE1228}`, /not all digits/],
    [`https://discord.com/api/webhooks/1234/${CODE1228}`, /too short or too long/],
    [`https://discord.com/api/webhooks/${ID1228}`, /the code after the number is missing/],
    [`https://discord.com/api/webhooks/${ID1228}/`, /the code after the number is missing/],
    [HOOK1228.slice(0, -20) + "." + HOOK1228.slice(-19), /a character a webhook code never has/],
    [HOOK1228.slice(0, -60), /the code is too short/],
    [HOOK1228 + "a".repeat(140), /the code is too long/],
  ];
  for (const [value, want] of cases) {
    const why = webhookProblem(value);
    assert(why !== null && !DISCORD_WEBHOOK_RE.test(value), "refused: " + JSON.stringify(value));
    assert(want.test(why), `${JSON.stringify(value)} -> ${why}`);
    assert(quotesNothing1228(why), "quotes nothing of the value: " + why);
  }
  // VALIDITY: the quote check can see a quote.
  assert(!quotesNothing1228("code " + CODE1228.slice(10, 16)) && !quotesNothing1228("see https://x"), "the quote check sees a quote");
});

Deno.test("discord v12.28: what is accepted is unchanged, and every refusal has a reason of its own", () => {
  // Every one-character change to a good address: deleted, replaced, or inserted, from characters
  // that a paste can carry. A reason exists exactly when the old test refuses, and none is the
  // catch-all at the end of webhookProblem.
  const chars = ["a", "Z", "0", "-", "_", "/", "?", ".", ":", " ", String.fromCharCode(0x200b), "%", "#"];
  let n = 0;
  const check = (v: string) => {
    n++;
    const why = webhookProblem(v);
    assertEquals(why === null, DISCORD_WEBHOOK_RE.test(v), JSON.stringify(v));
    if (why !== null) {
      assert(why !== "it is not in the form of a Discord webhook address", "the catch-all was reached: " + JSON.stringify(v));
      assert(!why.includes("://"), why);
    }
  };
  for (let i = 0; i <= HOOK1228.length; i++) {
    if (i < HOOK1228.length) check(HOOK1228.slice(0, i) + HOOK1228.slice(i + 1));
    for (const c of chars) {
      check(HOOK1228.slice(0, i) + c + HOOK1228.slice(i));
      if (i < HOOK1228.length) check(HOOK1228.slice(0, i) + c + HOOK1228.slice(i + 1));
    }
  }
  assert(n > 3000, "VALIDITY: the walk ran: " + n);
});

Deno.test("discord v12.28: the reason reaches the status, a refused post and a refused test", async () => {
  const ptb = HOOK_TEAM.replace("https://discord.com", "https://ptb.discord.com");
  const status = discordStatus(conn(), { team: HOOK_TEAM, me: ptb }, freshDiscordDay("d"), { net: true, unreadable: [] });
  const ds = status.destinations as { name: string; webhook: string; why?: string }[];
  assertEquals(ds.map((d) => [d.name, d.webhook, d.why ?? null]), [
    ["team", "pasted", null],
    ["me", "not a Discord webhook address", "the site is ptb.discord.com, not discord.com: change only that part to discord.com"],
  ]);
  assert(!JSON.stringify(status).includes("://") && !JSON.stringify(status).includes("bbbbb"), JSON.stringify(status));
  assert(!("why" in (discordStatus(conn(), {}, freshDiscordDay("d"), { net: true, unreadable: [] }).destinations as Record<string, unknown>[])[0]), "nothing pasted: no reason field");
  // A post that would go to a refused address is filed failed, with the reason and no address.
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/m.json`, approvedMsg());
    const { post, calls } = recorder();
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK1228 + "/" }, freshDiscordDay(), now, post);
    assertEquals(calls.length, 0, "not posted");
    const why = r.failed.map((f) => f.why).join(" | ");
    assert(/not a Discord webhook address: it ends with a \/ after the code/.test(why) && quotesNothing1228(why), why);
    const receipt = Deno.readTextFileSync(`${outbox}/failed/m.json`);
    assert(receipt.includes("it ends with a / after the code") && quotesNothing1228(receipt.replace(/"request_sha256":"[^"]*"/, "")), receipt);
  } finally { Deno.removeSync(root, { recursive: true }); }
  // A test asked for a refused address.
  const dir = Deno.makeTempDirSync({ prefix: "discord1228_" }).replaceAll("\\", "/");
  try {
    const path = `${dir}/discord-test.json`;
    Deno.writeTextFileSync(path, JSON.stringify({ to: "team", requested_at: now.toISOString(), id: "ab12cd34" }));
    const { post, calls } = recorder();
    const t = await discordTestPass(path, conn(), { team: CODE1228 }, freshDiscordDay(), now, true, post);
    assertEquals(calls.length, 0);
    assert(t.test?.outcome === "failed" && /only the code was pasted/.test(t.test.detail) && quotesNothing1228(t.test.detail), JSON.stringify(t.test));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* --- v12.29: the bug sweep's courier findings, each fixed and shown here --- */

Deno.test("courier v12.29: its own folder is found when the path holds a space or an accent", () => {
  assertEquals(courierHere("file:///C:/Users/Jane%20Doe/AppData/Local/PROMPIT-courier/courier.ts"), "C:/Users/Jane Doe/AppData/Local/PROMPIT-courier/");
  assertEquals(courierHere("file:///C:/Users/Jos%C3%A9/PROMPIT-courier/courier.ts"), "C:/Users/José/PROMPIT-courier/");
  assertEquals(courierHere("file:///home/jane/PROMPIT-courier/courier.ts"), "/home/jane/PROMPIT-courier/", "Linux keeps its leading slash");
  assertEquals(courierHere("file:///C:/a%2525b/courier.ts"), "C:/a%25b/", "a percent sign in a real name survives once");
  // VALIDITY: the old way kept the encoding, which names a folder that does not exist.
  assertEquals(new URL(".", "file:///C:/Users/Jane%20Doe/x/courier.ts").pathname, "/C:/Users/Jane%20Doe/x/");
  // And the real module: the folder it reports is the one this file is in.
  assertEquals(courierHere(new URL("./courier.ts", import.meta.url).href), (import.meta.dirname ?? "").replace(/\\/g, "/") + "/");
});

Deno.test("courier v12.29: without its network grant the courier leaves approved messages where they are, and says a restart is needed", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/m.json`, approvedMsg());
    const cpath = `${root}/connectors.json`;
    Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: true, destinations: [{ name: "team" }], mine_daily_cap: 3 }, routes: [{ project: "intake", outbox, allow: ["team"] }] }));
    const cfg = { alerts: "x", gotify_url: "http://127.0.0.1:1", gotify_token: "t", poll_seconds: 15, heartbeat_minutes: 30, digest_hour: null, include_detail: false, routes: [], discord_webhooks: { team: HOOK_TEAM } };
    const { post, calls } = recorder();
    const st0 = { last_seq: 0, last_hash: null, last_heartbeat: null, silent_since: null, last_digest_day: null, counts: {} };
    const noNet = (d: Deno.PermissionDescriptor) => d.name !== "net";
    const a = await discordPass(cfg, cpath, st0, now, post, undefined, noNet);
    assertEquals(calls.length, 0, "nothing posted");
    assert(exists(`${outbox}/approved/m.json`), "the message is still approved");
    assert(!exists(`${outbox}/failed/m.json`), "and not filed as failed");
    assert(![...Deno.readDirSync(`${outbox}/approved`)].some((e) => e.name.endsWith(".sending")), "and not claimed");
    assertEquals([(a.status as { restart_needed: boolean }).restart_needed, (a.status as { permitted_net: boolean }).permitted_net], [true, false], "the report says a restart is needed");
    assertEquals(a.messages.filter((m) => /NOT sent/.test(m.title)).length, 0, "no 'not sent' page for a message that is only waiting");
    // Not silent: the phone hears once that messages wait for a restart, not every poll.
    assertEquals(a.messages.filter((m) => /waiting for a courier restart/.test(m.title)).map((m) => m.priority), [6], "paged once");
    const a2 = await discordPass(cfg, cpath, a.state, now, post, undefined, noNet);
    assertEquals(a2.messages.filter((m) => /waiting for a courier restart/.test(m.title)).length, 0, "not again while it waits");
    // After the restart (the grant present), it goes.
    const b = await discordPass(cfg, cpath, a2.state, now, post, undefined, () => true);
    assertEquals(calls.length, 1, "posted once the courier may reach discord.com");
    assert(!exists(`${outbox}/approved/m.json`) && exists(`${outbox}/sent/m.json`), "and filed as sent");
    assertEquals((b.status as { restart_needed: boolean }).restart_needed, false);
    assert(!b.messages.some((m) => /waiting for a courier restart/.test(m.title)) && b.state.discord_net_wait === false, "cleared once the grant is there");
    // A later loss of the grant pages again.
    const c = await discordPass(cfg, cpath, b.state, now, post, undefined, noNet);
    assertEquals(c.messages.filter((m) => /waiting for a courier restart/.test(m.title)).length, 1, "a new wait is a new page");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("courier v12.29: a destination named constructor reads as missing, and a bad gotify_url is said without ://", () => {
  const c = { discord: { enabled: true, destinations: [{ name: "constructor", mine: false }], mine_daily_cap: 2 }, routes: [] };
  const st = discordStatus(c, webhooksFrom({}), freshDiscordDay("d"), { net: true, unreadable: [] });
  assertEquals((st.destinations as { webhook: string }[])[0].webhook, "missing", "not Object's own constructor");
  assertEquals((discordStatus(c, webhooksFrom({ constructor: HOOK_TEAM }), freshDiscordDay("d"), { net: true, unreadable: [] }).destinations as { webhook: string }[])[0].webhook, "pasted");
  // VALIDITY: a plain object does have one.
  assert(typeof ({} as Record<string, unknown>)["constructor"] === "function");
  const dir = Deno.makeTempDirSync({ prefix: "courier1229_" });
  try {
    Deno.writeTextFileSync(`${dir}/c.json`, JSON.stringify({ alerts: "x", gotify_url: "gotify.local:8090", gotify_token: "tok" }));
    let msg = "";
    try { loadConfig(`${dir}/c.json`); } catch (e) { msg = (e as Error).message; }
    assert(msg.startsWith("courier.json: gotify_url must start with http or https") && !msg.includes("://"), "said, and not withheld by PROMPIT: " + msg);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("courier v12.29 (sweep): a receipt never replaces another of the same name, and a claim carries its own time", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.mkdirSync(`${outbox}/sent`, { recursive: true });
    assertEquals(receiptPath(`${outbox}/sent`, "m.json"), `${outbox}/sent/m.json`);
    Deno.writeTextFileSync(`${outbox}/sent/m.json`, "first");
    assertEquals(receiptPath(`${outbox}/sent`, "m.json"), `${outbox}/sent/m.2.json`);
    Deno.writeTextFileSync(`${outbox}/sent/m.2.json`, "second");
    assertEquals(receiptPath(`${outbox}/sent`, "m.json"), `${outbox}/sent/m.3.json`);
    // A request whose file is an hour old, approved again under the same name: sent, filed beside the
    // first receipt, and while it is being sent its claim is NOT an hour old.
    Deno.writeTextFileSync(`${outbox}/approved/m.json`, approvedMsg());
    const hourAgo = new Date(now.getTime() - 3_600_000);
    Deno.utimeSync(`${outbox}/approved/m.json`, hourAgo, hourAgo);
    let claimAge = -1;
    const post: DiscordPost = (_url, _body) => {
      const st = Deno.statSync(`${outbox}/approved/m.json.sending`);
      claimAge = now.getTime() - st.mtime!.getTime();
      return Promise.resolve({ ok: true, id: "1" });
    };
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, conn({}, ["team"]), { team: HOOK_TEAM }, freshDiscordDay(), now, post);
    assertEquals(r.sent, ["m.json"]);
    assert(claimAge >= 0 && claimAge < 60_000, "the claim is stamped when it is made, not aged as the request: " + claimAge);
    assertEquals([Deno.readTextFileSync(`${outbox}/sent/m.json`), Deno.readTextFileSync(`${outbox}/sent/m.2.json`)], ["first", "second"], "the earlier receipts are untouched");
    assert(JSON.parse(Deno.readTextFileSync(`${outbox}/sent/m.3.json`)).courier.outcome === "sent", "the new one is beside them");
    // stampClaim on something gone is no error.
    stampClaim(`${outbox}/approved/nothing.sending`, now);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("courier v12.29 (sweep): a 429 that is not JSON still waits as long as its Retry-After header says", async () => {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => new Response("<html>slow down</html>", { status: 429, headers: { "retry-after": "120", "content-type": "text/html" } }));
  try {
    const r = await discordPost(`http://127.0.0.1:${server.addr.port}/api/webhooks/1/x`, { content: "x", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    assert(!r.ok && r.retryAfterMs === 120_000, JSON.stringify(r));
  } finally { await server.shutdown(); }
  // VALIDITY: a JSON body's own figure still wins.
  const json = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => Response.json({ retry_after: 7 }, { status: 429, headers: { "retry-after": "120" } }));
  try {
    const r = await discordPost(`http://127.0.0.1:${json.addr.port}/api/webhooks/1/x`, { content: "x", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    assert(!r.ok && r.retryAfterMs === 7_000, JSON.stringify(r));
  } finally { await json.shutdown(); }
});

Deno.test("courier v12.29 (sweep): a Gotify that never answers gives up, so the loop goes on", async () => {
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const held: Deno.Conn[] = [];
  (async () => { for await (const c of l) held.push(c); })().catch(() => {});
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const t0 = Date.now();
    // The test's own limit: without the courier's timeout, deliver never returns, and this must FAIL,
    // not hang (a hanging break run was killed mid-break twice before this was here).
    const never = new Promise<"hung">((r) => { guard = setTimeout(() => r("hung"), 5_000); });
    const ok = await Promise.race([deliver({ gotify_url: `http://127.0.0.1:${(l.addr as Deno.NetAddr).port}`, gotify_token: "t" }, { title: "t", message: "m", priority: 2 }, 400), never]);
    const took = Date.now() - t0;
    assert(ok === false && took >= 350 && took < 5_000, `false after about the timeout, not never: ${ok} in ${took} ms`);
  } finally { clearTimeout(guard); for (const c of held) { try { c.close(); } catch { /* closed */ } } l.close(); }
});

Deno.test("courier v12.29 (sweep): when the courier cannot add a destination's line, it says so and which", () => {
  const dir = Deno.makeTempDirSync({ prefix: "courier1229p_" });
  try {
    const p = `${dir}/courier.json`;
    const odd = JSON.stringify({ alerts: "x", discord_webhooks: null }, null, 2);
    Deno.writeTextFileSync(p, odd);
    const a = placeWebhookPlaceholders(p, odd, ["primo"]);
    assert(a.added.length === 0 && /could not add a line for primo because discord_webhooks is not a \{ \} section/.test(String(a.problem)) && String(a.problem).includes("PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-PRIMO"), String(a.problem));
    assertEquals(Deno.readTextFileSync(p), odd, "the file is untouched");
    // Written twice: JSON keeps the last, and the edit cannot be checked.
    const twice = '{\n  "discord_webhooks": { "a": "x" },\n  "discord_webhooks": { "b": "y" }\n}\n';
    Deno.writeTextFileSync(p, twice);
    const b = placeWebhookPlaceholders(p, twice, ["primo"]);
    assert(/could not be checked/.test(String(b.problem)), String(b.problem));
    // VALIDITY: nothing missing is no problem.
    const fine = JSON.stringify({ discord_webhooks: { primo: "PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-PRIMO" } });
    Deno.writeTextFileSync(p, fine);
    assertEquals(placeWebhookPlaceholders(p, fine, ["primo"]), { added: [], problem: null });
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("courier v12.29 (sweep): it reports a digest of the code it runs", async () => {
  const here = (import.meta.dirname ?? "").replace(/\\/g, "/") + "/";
  const a = await courierCodeSha(here);
  assert(a !== null && /^[0-9a-f]{64}$/.test(a), String(a));
  assertEquals(await courierCodeSha(here), a, "the same code, the same digest");
  const dir = Deno.makeTempDirSync({ prefix: "courier1229c_" }).replace(/\\/g, "/") + "/";
  try {
    // Re-aimed in v12.50: the entry window (setup.ts), Telegram (telegram.ts) and Email (email.ts) are courier code too, so a
    // copy carries every file the digest covers.
    // v12.69 (S11): inbox.ts is retired; images.ts is the file changed now.
    assert(COURIER_CODE_FILES.includes("images.ts") && COURIER_CODE_FILES.includes("outbox.ts"), "VALIDITY: the two files this test changes and removes");
    for (const f of COURIER_CODE_FILES) Deno.copyFileSync(here + f, dir + f);
    assertEquals(await courierCodeSha(dir), a, "a copy runs the same code");
    Deno.writeTextFileSync(dir + "images.ts", Deno.readTextFileSync(dir + "images.ts") + "\n// changed\n");
    assert(await courierCodeSha(dir) !== a, "one file changed: another digest");
    Deno.removeSync(dir + "outbox.ts");
    assertEquals(await courierCodeSha(dir), null, "a file missing: no digest");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

function exists(p: string): boolean { try { Deno.statSync(p); return true; } catch { return false; } }

/* --- v12.30: the operator's Discord bot: bot destinations, reading a channel, support replies ---
 * Offline like everything above: the bot's network is an injected DiscordBotCall, never discord.com.
 * These imports are hoisted by the module system; they sit here so that nothing above this line changed. */
import {
  botIdOf, botPost, botReady, botTokenProblem, deliverSupportReplies, freshReadState, parseSupportReply, readChannel, snowflakeAfter, snowflakeAt,
  BOT_TOKEN_PLACEHOLDER, DISCORD_EPOCH_MS, DISCORD_READ_TEXT_MAX, INTENT_OFF, SUPPORT_IN_DIR, SUPPORT_OUT_DIR,
  type DiscordBotAnswer, type DiscordBotCall, type DiscordDay, type DiscordDestination, type DiscordRead, type DiscordReadState,
} from "./discord.ts";
import { botTokenFromText, formatMessage, kindLabel, placeBotTokenPlaceholder, withBotTokenPlaceholder, type CourierConfig, type CourierState } from "./courier.ts";

const CH1230 = "123456789012345678";
const CH1230B = "223456789012345678";
const CH1230C = "323456789012345678";
const USER1230 = "111111111111111111";
const USER1230B = "222222222222222222";
const REPLY1230 = "423456789012345678";
const TOKEN1230 = "A".repeat(26) + "." + "b".repeat(6) + "." + "c".repeat(38);
/** A token whose characters vary, so a leaked piece of it cannot be mistaken for a repeat. */
const TOKEN1230X = "MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GhJk3L.xYz9_Qw8-ErTy7UiOp5AsDfGhJkLzXcVb";

/** Key order aside, the same JSON value as a string. */
function canon1230(v: unknown): string {
  return JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x);
}
function same1230(a: unknown, b: unknown, msg = ""): void {
  if (canon1230(a) !== canon1230(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${canon1230(b)}, got ${canon1230(a)}`);
}
/** True when `text` holds any 8 characters in a row taken from `secret`. */
function leaks1230(text: string, secret: string): boolean {
  for (let i = 0; i + 8 <= secret.length; i++) if (text.includes(secret.slice(i, i + 8))) return true;
  return false;
}

interface BotRec1230 { method: string; path: string; token: string; body: unknown }
/** A recording stand-in for Discord's API as the bot. */
function botRec1230(answer: (rec: BotRec1230, n: number) => DiscordBotAnswer = () => ({ status: 200, body: { id: "7777" } })): { call: DiscordBotCall; calls: BotRec1230[] } {
  const calls: BotRec1230[] = [];
  return { calls, call: (method, path, token, body) => { const rec = { method, path, token, body }; calls.push(rec); return Promise.resolve(answer(rec, calls.length)); } };
}
/** A message ID `k` units after the moment `now`: newer than a fresh read's cursor. */
const CURSOR1230 = BigInt(snowflakeAt(now.getTime()));
const sf1230 = (k: number): string => (CURSOR1230 + BigInt(k)).toString();

Deno.test("discord v12.30: connectors.json - an old file reads exactly as it did, a bot destination carries its channel and read settings", () => {
  const file = (destinations: unknown[], routes: unknown[] = []) => JSON.stringify({ discord: { enabled: true, destinations, mine_daily_cap: 5 }, routes });
  // A file from before v12.30: no kind. A webhook destination that names a channel or a read ignores both.
  const old = parseConnectorsFile(file([{ name: "team" }, { name: "me", mine: true }, { name: "wh", kind: "webhook", channel: CH1230, read: { mode: "support" } }]));
  assert(!("error" in old), JSON.stringify(old));
  same1230(old.discord.destinations, [{ name: "team", mine: false }, { name: "me", mine: true }, { name: "wh", mine: false }]);
  for (const d of old.discord.destinations) assertEquals(Object.keys(d).sort(), ["mine", "name"], "exactly {name, mine}: no kind, channel or read");
  // A bot destination, in each of its shapes.
  const ok = parseConnectorsFile(file([
    { name: "support", kind: "bot", channel: CH1230, read: { mode: "support", project: "Shop", per_author_hour: 3, daily_files: 10, reply_daily_cap: 7, inbox: "C:/ignored", allow_from: [USER1230] } },
    { name: "home", mine: true, kind: "bot", channel: CH1230B, read: { mode: "butler", project: "Home", inbox: "C:/proj/inbox/discord", allow_from: [USER1230, USER1230, USER1230B, "x", 5, null] } },
    { name: "say", kind: "bot", channel: CH1230C },
    { name: "mute", kind: "bot", channel: "923456789012345678", read: null },
  ], [{ project: "Shop", outbox: "C:/shop/outbox", allow: ["support", "say"] }]));
  assert(!("error" in ok), JSON.stringify(ok));
  same1230(ok.discord.destinations, [
    { name: "support", mine: false, kind: "bot", channel: CH1230, read: { mode: "support", project: "Shop", allow_from: [], per_author_hour: 3, daily_files: 10, reply_daily_cap: 7 } },
    { name: "home", mine: true, kind: "bot", channel: CH1230B, read: { mode: "butler", project: "Home", inbox: "C:/proj/inbox/discord", allow_from: [USER1230, USER1230B], per_author_hour: 30, daily_files: 300, reply_daily_cap: 200 } },
    { name: "say", mine: false, kind: "bot", channel: CH1230C },
    { name: "mute", mine: false, kind: "bot", channel: "923456789012345678" },
  ]);
  const [support, , say, mute] = ok.discord.destinations;
  assert(!("inbox" in (support.read as DiscordRead)), "a support read has no inbox key");
  assertEquals((support.read as DiscordRead).allow_from, [], "a support read keeps no allow_from: anyone in the channel");
  assert(!("read" in say) && !("read" in mute), "no read settings, no read key (null is none)");
  assertEquals(ok.routes[0].allow, ["support", "say"], "a route may be granted a bot destination by name");
  // A POSIX inbox is as good as a drive path.
  const posix = parseConnectorsFile(file([{ name: "home", kind: "bot", channel: CH1230, read: { mode: "butler", inbox: "/home/me/proj/inbox/discord", allow_from: [USER1230] } }]));
  assert(!("error" in posix) && posix.discord.destinations[0].read?.inbox === "/home/me/proj/inbox/discord", JSON.stringify(posix));
});

Deno.test("discord v12.30: connectors.json - what does not hold together is refused, and the numbers are clamped", () => {
  const file = (destinations: unknown[]) => JSON.stringify({ discord: { enabled: true, destinations }, routes: [] });
  const bot = (over: Record<string, unknown> = {}) => ({ name: "s", kind: "bot", channel: CH1230, ...over });
  const sup = (over: Record<string, unknown> = {}) => ({ mode: "support", project: "Shop", ...over });
  const but = (over: Record<string, unknown> = {}) => ({ mode: "butler", project: "Home", inbox: "C:/proj/inbox/discord", allow_from: [USER1230], ...over });
  // VALIDITY: the fixtures the refusals are built from are accepted as they stand.
  for (const good of [bot({ read: sup() }), bot({ read: but() })]) assert(!("error" in parseConnectorsFile(file([good]))), "fixture must be accepted: " + JSON.stringify(good));
  const refused = (what: string, destinations: unknown[]) => {
    const r = parseConnectorsFile(file(destinations));
    assert("error" in r, "must be refused: " + what);
    assert(r.error.startsWith("connectors.json: "), r.error);
  };
  refused("bot without a channel", [{ name: "s", kind: "bot" }]);
  for (const channel of ["", "1234567890123456", "123456789012345678901", "12345678901234567x", "<#123456789012345678>"]) refused("channel " + JSON.stringify(channel), [bot({ channel })]);
  for (const kind of ["carrier pigeon", "Bot", "", 5]) refused("kind " + JSON.stringify(kind), [bot({ kind })]);
  refused("two destinations on one channel", [bot({ name: "a" }), bot({ name: "b" })]);
  for (const read of [sup({ mode: "x" }), { project: "Shop" }, "yes", [], 5]) refused("read " + JSON.stringify(read), [bot({ read })]);
  refused("butler read with no inbox", [bot({ read: but({ inbox: undefined }) })]);
  refused("butler read with an empty inbox", [bot({ read: but({ inbox: "" }) })]);
  refused("butler read with no allow_from", [bot({ read: but({ allow_from: undefined }) })]);
  refused("butler read with an empty allow_from", [bot({ read: but({ allow_from: [] }) })]);
  refused("butler read whose allow_from holds no ID", [bot({ read: but({ allow_from: ["abc", "12", 5, null] }) })]);
  for (const inbox of ["inbox/discord", "./inbox", "..\\inbox", "C:inbox", "file.json"]) refused("butler read with a relative inbox " + inbox, [bot({ read: but({ inbox }) })]);
  // Numbers: 0 or junk falls to the mode's default, and the ceilings hold.
  const readOf = (read: Record<string, unknown>): DiscordRead => {
    const r = parseConnectorsFile(file([bot({ read })]));
    assert(!("error" in r), JSON.stringify(r));
    return r.discord.destinations[0].read!;
  };
  assertEquals(readOf(sup({ per_author_hour: 0 })).per_author_hour, 5, "support default");
  assertEquals(readOf(but({ per_author_hour: 0 })).per_author_hour, 30, "butler default");
  assertEquals([readOf(sup({ per_author_hour: 999 })).per_author_hour, readOf(but({ per_author_hour: 999 })).per_author_hour], [120, 120]);
  assertEquals([readOf(sup({ daily_files: 0 })).daily_files, readOf(but({ daily_files: 0 })).daily_files], [500, 300]);
  assertEquals([readOf(sup({ daily_files: 99999 })).daily_files, readOf(but({ daily_files: 99999 })).daily_files], [2000, 2000]);
  assertEquals([readOf(sup({ reply_daily_cap: 5000 })).reply_daily_cap, readOf(sup({ reply_daily_cap: 0 })).reply_daily_cap, readOf(sup({ reply_daily_cap: -4 })).reply_daily_cap], [1000, 200, 200]);
  assertEquals([readOf(sup({ per_author_hour: 2.9 })).per_author_hour, readOf(sup({ per_author_hour: "12" })).per_author_hour, readOf(sup({ per_author_hour: "abc" })).per_author_hour], [2, 12, 5]);
  assertEquals(readOf(sup({ per_author_hour: 1 })).per_author_hour, 1, "1 is allowed");
  const r = readOf(sup());
  assertEquals([r.per_author_hour, r.daily_files, r.reply_daily_cap], [5, 500, 200], "no numbers named: the defaults");
});

Deno.test("discord v12.30: a bot token is checked in its form, and a refusal says what is wrong in words that quote none of it", () => {
  assertEquals(botTokenProblem(TOKEN1230), null);
  assertEquals(botTokenProblem(TOKEN1230X), null, "VALIDITY: the varied fixture is a good token too");
  const secret32 = "kJ3hG9dS2aPq8WzX5cVb1NmLr7TyUe4I";
  assertEquals(secret32.length, 32, "VALIDITY: the Client Secret fixture is 32 characters");
  const cases: [string, RegExp][] = [
    ["Bot " + TOKEN1230X, /Bot/],
    ["bot\t" + TOKEN1230X, /Bot/],
    [TOKEN1230X.slice(0, 20) + " " + TOKEN1230X.slice(20), /space|line break|invisible/],
    [TOKEN1230X + "\n", /space|line break|invisible/],
    [TOKEN1230X.slice(0, 10) + String.fromCharCode(0x200b) + TOKEN1230X.slice(10), /invisible/],
    ["https://discord.com/api/webhooks/123456789012345678/" + TOKEN1230X.slice(27), /web address/],
    ["123456789012345678", /number/],
    [secret32, /Client Secret/],
    [TOKEN1230X.split(".").slice(0, 2).join("."), /three parts/],
    [TOKEN1230X + ".zzzz", /has more/],
    ["a.b.c", /not in the form/],
    // v12.30 (its break did not fail at first): a value long enough to show a quote, reaching the last reason.
    ["A".repeat(10) + "." + "B".repeat(30) + "." + "C".repeat(30), /not in the form/],
    ["", /three parts/],
  ];
  for (const [value, want] of cases) {
    const why = botTokenProblem(value);
    assert(why !== null, "refused: " + JSON.stringify(value));
    assert(want.test(why), `${JSON.stringify(value)} -> ${why}`);
    assert(!leaks1230(why, value) && !why.includes("://"), "quotes nothing of the value: " + why);
    const ready = botReady(value);
    assert(ready !== null && (value === "" ? /no bot token/.test(ready) : /not usable/.test(ready) && ready.includes(why)), `botReady(${JSON.stringify(value)}) -> ${ready}`);
    assert(!leaks1230(ready, value) && !ready.includes("://"), "botReady quotes nothing either: " + ready);
  }
  assertEquals(botReady(TOKEN1230), null);
  // VALIDITY: the quote check can see a quote.
  assert(leaks1230("the token is " + TOKEN1230X.slice(5, 13) + " ok", TOKEN1230X) && !leaks1230("a clean sentence about tokens", TOKEN1230X), "the quote check sees a quote");
});

Deno.test("discord v12.30: Discord IDs count from the 2015 epoch, and are compared as numbers", () => {
  assertEquals(snowflakeAt(DISCORD_EPOCH_MS), "0");
  assertEquals(snowflakeAt(0), "0", "before the epoch is the epoch, never negative");
  // Discord's own documented example: 175928847299117063 is at 1462015105796.
  assert((BigInt("175928847299117063") >> 22n) === 41944705796n, "VALIDITY: the documented example is what it says");
  assert((BigInt(snowflakeAt(1462015105796)) >> 22n) === 41944705796n, "the documented moment gives the documented count");
  assertEquals(snowflakeAt(1462015105796), (41944705796n << 22n).toString(), "and the low 22 bits are zero");
  assert(BigInt(snowflakeAt(now.getTime() + 1000)) > BigInt(snowflakeAt(now.getTime())), "later is larger");
  assert(snowflakeAfter("10", "9") && !snowflakeAfter("9", "10"), "numeric, not text order");
  assert("10" < "9", "VALIDITY: as text it is the other way round");
  assert(!snowflakeAfter("5", "5"), "equal is not after");
  assert(snowflakeAfter("175928847299117064", "175928847299117063") && !snowflakeAfter("175928847299117063", "175928847299117064"), "beyond 2^53 the last digit still counts");
  assert(!snowflakeAfter("abc", "1") && !snowflakeAfter("1", "abc") && !snowflakeAfter("", "1") && !snowflakeAfter("1.5", "1"), "not an ID: never after");
});

Deno.test("discord v12.30: botPost posts to the channel as the bot with mentions and previews off, and every refusal is told in words", async () => {
  const run = async (answer: DiscordBotAnswer, replyTo?: string) => {
    const rec = botRec1230(() => answer);
    const r = await botPost(rec.call, TOKEN1230X, CH1230, "hello", replyTo);
    return { r, calls: rec.calls };
  };
  const a = await run({ status: 200, body: { id: "99887766" } });
  assertEquals(a.r, { ok: true, id: "99887766" });
  assertEquals(a.calls.length, 1);
  assertEquals([a.calls[0].method, a.calls[0].path, a.calls[0].token], ["POST", `/channels/${CH1230}/messages`, TOKEN1230X]);
  same1230(a.calls[0].body, { content: "hello", allowed_mentions: { parse: [] }, flags: 4 });
  assertEquals(Object.keys(a.calls[0].body as object).sort(), ["allowed_mentions", "content", "flags"], "no message_reference without a reply");
  // A reply: Discord quotes it, and a message that is gone is not an error.
  const rep = await run({ status: 201, body: { id: "5" } }, REPLY1230);
  assertEquals(rep.r, { ok: true, id: "5" }, "201 is a success too");
  same1230(rep.calls[0].body, { content: "hello", allowed_mentions: { parse: [] }, flags: 4, message_reference: { message_id: REPLY1230, fail_if_not_exists: false } });
  for (const bad of ["abc", "12345", "", "1234567890123456", "123456789012345678901", undefined]) {
    const x = await run({ status: 200, body: { id: "1" } }, bad);
    assert(!("message_reference" in (x.calls[0].body as object)), "no reference for " + JSON.stringify(bad));
  }
  assertEquals((await run({ status: 200, body: { id: "1a2b" } })).r, { ok: true, id: "12" }, "only digits are kept of an id");
  assertEquals((await run({ status: 200, body: null })).r, { ok: true, id: "" }, "no id in the answer is still a success");
  // A rate limit carries its wait; without one it is five seconds.
  assertEquals((await run({ status: 429, body: null, retryAfterMs: 2500 })).r, { ok: false, retryAfterMs: 2500, error: "rate limited by Discord" });
  assertEquals((await run({ status: 429, body: null })).r, { ok: false, retryAfterMs: 5000, error: "rate limited by Discord" });
  // Every refusal, said in words that name the part to fix, with nothing of the token or an address in them.
  const told = async (answer: DiscordBotAnswer, want: RegExp) => {
    const x = await run(answer);
    assert(!x.r.ok, JSON.stringify(answer));
    assert(!x.r.ok && x.r.retryAfterMs === undefined, "not a rate limit: " + JSON.stringify(x.r));
    const err = x.r.ok ? "" : x.r.error;
    assert(want.test(err), `${JSON.stringify(answer)} -> ${err}`);
    assert(!leaks1230(err, TOKEN1230X) && !err.includes("://"), "no token, no address: " + err);
  };
  await told({ status: 401, body: { message: "401: Unauthorized", code: 0 } }, /bot token/);
  await told({ status: 403, body: { code: 50001, message: "Missing Access" } }, /cannot see this channel.*50001/);
  await told({ status: 403, body: { code: 50013 } }, /may not post here.*50013/);
  await told({ status: 403, body: null }, /may not post here/);
  await told({ status: 404, body: { code: 10003 } }, /no channel with this ID/);
  await told({ status: 400, body: null }, /malformed/);
  await told({ status: 500, body: null }, /Discord answered 500/);
  await told({ status: 0, body: null, error: "dns error" }, /could not reach Discord: dns error/);
});

Deno.test("discord v12.30: a request may name the message it answers, and a support reply is only what PROMPIT approved", () => {
  assertEquals(parseDiscordRequest({ kind: "message", to: "team", text: "hi", reply_to: CH1230 }), { item: { kind: "message", to: "team", text: "hi", reply_to: CH1230 } });
  assertEquals(parseDiscordRequest({ kind: "message", to: "team", text: "hi", reply_to: ` ${CH1230} ` }), { item: { kind: "message", to: "team", text: "hi", reply_to: CH1230 } }, "trimmed");
  for (const bad of ["abc", "12345678901234", "123456789012345678901", "<123456789012345678>", 12.5]) {
    const r = parseDiscordRequest({ kind: "message", to: "team", text: "hi", reply_to: bad });
    assert("error" in r && /reply_to/.test(r.error), "refused: " + JSON.stringify(bad) + " -> " + JSON.stringify(r));
  }
  for (const none of [undefined, null, ""]) {
    const r = parseDiscordRequest({ kind: "message", to: "team", text: "hi", reply_to: none });
    assertEquals(r, { item: { kind: "message", to: "team", text: "hi" } }, "exactly {kind, to, text} as before");
    assert("item" in r && !("reply_to" in r.item), "no reply_to key at all");
  }
  assertEquals(parseDiscordRequest({ kind: "message", to: "team", text: "hi" }), { item: { kind: "message", to: "team", text: "hi" } });
  assertEquals(parseDiscordRequest({ kind: "notify", text: "n", reply_to: CH1230 }), { item: { kind: "notify", text: "n" } }, "a note answers nothing");
  // A support reply.
  const good = { kind: "reply", to: " Support ", reply_to: CH1230, text: " Hello\r\nthere ", decided: "approve", decided_by: "support-auto" };
  assertEquals(parseSupportReply(good), { item: { kind: "reply", to: "support", reply_to: CH1230, text: "Hello\nthere", decided_by: "support-auto" } });
  assertEquals(parseSupportReply({ ...good, decided_by: "operator" }), { item: { kind: "reply", to: "support", reply_to: CH1230, text: "Hello\nthere", decided_by: "operator" } });
  for (const [what, o] of [
    ["a message, not a reply", { ...good, kind: "message" }],
    ["not decided", { ...good, decided: "pending" }],
    ["no decision", { ...good, decided: undefined }],
    ["decided by the model", { ...good, decided_by: "model" }],
    ["decided by auto-send", { ...good, decided_by: "auto-send" }],
    ["no reply_to", { ...good, reply_to: undefined }],
    ["a bad reply_to", { ...good, reply_to: "abc" }],
    ["no text", { ...good, text: "  " }],
    ["a bad destination", { ...good, to: "No Spaces" }],
  ] as [string, Record<string, unknown>][]) assert("error" in parseSupportReply(o), "refused: " + what);
});

/* --- deliverDiscord and discordTestPass through the bot --- */
const botConn1230 = (): ConnectorsFile => ({
  discord: { enabled: true, mine_daily_cap: 2, destinations: [{ name: "team", mine: false, kind: "bot", channel: CH1230 }, { name: "hook", mine: false }, { name: "me", mine: true, kind: "bot", channel: CH1230B }] },
  routes: [{ project: "intake", outbox: "", allow: ["team", "hook", "me"] }],
});
const routeOf1230 = (outbox: string) => ({ project: "intake", outbox, allow: ["team", "hook", "me"] });

Deno.test("discord v12.30: an approved message to a bot destination is posted through the bot, and a webhook destination still goes through its webhook", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, approvedMsg({ to: "team", text: "to the channel", reply_to: REPLY1230 }));
    Deno.writeTextFileSync(`${outbox}/approved/b.json`, approvedMsg({ to: "team", text: "no reply here" }));
    Deno.writeTextFileSync(`${outbox}/approved/c.json`, approvedMsg({ to: "hook", text: "to the webhook", reply_to: REPLY1230 }));
    const hook = recorder();
    const bot = botRec1230();
    const r = await deliverDiscord(routeOf1230(outbox), botConn1230(), { hook: HOOK_TEAM }, freshDiscordDay(), now, hook.post, { token: TOKEN1230X, call: bot.call });
    assertEquals([...r.sent].sort(), ["a.json", "b.json", "c.json"]);
    assertEquals(r.failed, []);
    assertEquals(bot.calls.length, 2, "two to the channel");
    const byText = (t: string) => bot.calls.find((c) => (c.body as { content: string }).content === t);
    const a = byText("to the channel"), b = byText("no reply here");
    assert(a && b, JSON.stringify(bot.calls));
    assertEquals([a.method, a.path, a.token], ["POST", `/channels/${CH1230}/messages`, TOKEN1230X]);
    same1230(a.body, { content: "to the channel", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS, message_reference: { message_id: REPLY1230, fail_if_not_exists: false } });
    assertEquals([b.method, b.path, b.token], ["POST", `/channels/${CH1230}/messages`, TOKEN1230X]);
    assertEquals(Object.keys(b.body as object).sort(), ["allowed_mentions", "content", "flags"], "no reply asked, no message_reference");
    // The webhook destination: the webhook sender, the old body, no reference (a webhook cannot reply).
    assertEquals(hook.calls.length, 1, "one to the webhook");
    assertEquals(hook.calls[0].url, HOOK_TEAM);
    assertEquals(hook.calls[0].body, { content: "to the webhook", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    const receipt = Deno.readTextFileSync(`${outbox}/sent/a.json`);
    assert(JSON.parse(receipt).courier.detail === "Discord message 7777" && !receipt.includes(TOKEN1230X.slice(0, 20)) && !receipt.includes("://"), receipt);
    assert(!exists(`${outbox}/approved/a.json`) && !exists(`${outbox}/approved/a.json.sending`), "the claim is gone");
    assertEquals([r.day.sent, r.day.failed, r.day.auto], [3, 0, 0]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: with no usable bot token a bot destination is filed as failed, quoting nothing, and a webhook destination is not affected", async () => {
  const { root, outbox } = outboxDir();
  try {
    for (const [token, want] of [["", /no bot token/], ["Bot " + TOKEN1230X, /not usable/], ["https://discord.com/x/" + TOKEN1230X, /not usable/]] as [string, RegExp][]) {
      Deno.writeTextFileSync(`${outbox}/approved/a.json`, approvedMsg({ to: "team" }));
      Deno.writeTextFileSync(`${outbox}/approved/c.json`, approvedMsg({ to: "hook" }));
      const hook = recorder();
      const bot = botRec1230();
      const r = await deliverDiscord(routeOf1230(outbox), botConn1230(), { hook: HOOK_TEAM }, freshDiscordDay(), now, hook.post, { token, call: bot.call });
      assertEquals(bot.calls.length, 0, "the bot is not called");
      assertEquals([r.sent, r.failed.map((f) => f.name)], [["c.json"], ["a.json"]], JSON.stringify(token.slice(0, 4)));
      assert(want.test(r.failed[0].why) && !leaks1230(r.failed[0].why, TOKEN1230X) && !r.failed[0].why.includes("://"), r.failed[0].why);
      const receipt = JSON.parse(Deno.readTextFileSync(`${outbox}/failed/a.json`));
      assertEquals(receipt.courier.outcome, "failed");
      assert(want.test(receipt.courier.detail) && !leaks1230(JSON.stringify(receipt), TOKEN1230X), JSON.stringify(receipt));
      assertEquals(hook.calls.length, 1, "the webhook destination went through");
      assertEquals([r.day.sent, r.day.failed], [1, 1]);
      Deno.removeSync(`${outbox}/sent/c.json`); Deno.removeSync(`${outbox}/failed/a.json`);
    }
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a note to the operator's own bot channel goes without a tap, through the bot; a rate limit puts a bot message back", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/n1.json`, JSON.stringify({ kind: "notify", text: "note 1" }));
    const bot = botRec1230();
    const r = await deliverDiscord(routeOf1230(outbox), botConn1230(), {}, freshDiscordDay(), now, recorder().post, { token: TOKEN1230, call: bot.call });
    assertEquals(r.sent, ["n1.json"]);
    assertEquals([bot.calls[0].path, bot.calls[0].token], [`/channels/${CH1230B}/messages`, TOKEN1230]);
    same1230(bot.calls[0].body, { content: "[intake] note 1", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    const receipt = JSON.parse(Deno.readTextFileSync(`${outbox}/sent/n1.json`));
    assertEquals([receipt.decided_by, receipt.courier.outcome, r.day.auto], ["auto-send", "sent", 1]);
    // A rate limit from the bot: the request is put back, nothing is filed, and the wait is recorded.
    Deno.writeTextFileSync(`${outbox}/approved/m.json`, approvedMsg({ to: "team" }));
    const limited = botRec1230(() => ({ status: 429, body: null, retryAfterMs: 3000 }));
    const l = await deliverDiscord(routeOf1230(outbox), botConn1230(), {}, freshDiscordDay(), now, recorder().post, { token: TOKEN1230, call: limited.call });
    assertEquals([limited.calls.length, l.failed.length, l.sent.length], [1, 0, 0]);
    assert(exists(`${outbox}/approved/m.json`) && !exists(`${outbox}/approved/m.json.sending`) && !exists(`${outbox}/failed/m.json`), "put back where it was");
    assertEquals(l.day.retry_at, new Date(now.getTime() + 3000).toISOString());
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a test of a bot destination is posted through the bot under the same rules", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "discord1230t_" }).replaceAll("\\", "/");
  const path = `${dir}/discord-test.json`;
  const ask = (to = "team") => Deno.writeTextFileSync(path, JSON.stringify({ to, requested_at: now.toISOString(), id: "ab12cd34" }));
  try {
    const hook = recorder();
    const bot = botRec1230();
    ask();
    const ok = await discordTestPass(path, botConn1230(), {}, freshDiscordDay(), now, true, hook.post, { token: TOKEN1230X, call: bot.call });
    assertEquals([ok.test?.outcome, ok.test?.to, ok.test?.detail], ["sent", "team", "Discord message 7777"]);
    assertEquals([bot.calls.length, hook.calls.length], [1, 0], "through the bot, not a webhook");
    assertEquals([bot.calls[0].method, bot.calls[0].path, bot.calls[0].token], ["POST", `/channels/${CH1230}/messages`, TOKEN1230X]);
    same1230(bot.calls[0].body, { content: `${DISCORD_TEST_TEXT} (team)`, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    assertEquals(Object.keys(bot.calls[0].body as object).sort(), ["allowed_mentions", "content", "flags"]);
    assertEquals([ok.day.tests, ok.day.sent], [1, 0], "counted as a test, not as a sent message");
    // The rules a real post meets, each filed as failed with nothing posted.
    const refused = async (token: string, want: RegExp, net = true, to = "team") => {
      ask(to);
      const before = bot.calls.length;
      const r = await discordTestPass(path, botConn1230(), {}, freshDiscordDay(), now, net, hook.post, { token, call: bot.call });
      assert(r.test?.outcome === "failed" && want.test(r.test.detail), `${token.slice(0, 4)} -> ${JSON.stringify(r.test)}`);
      assert(!leaks1230(r.test.detail, TOKEN1230X) && !r.test.detail.includes("://"), r.test.detail);
      assertEquals(bot.calls.length, before, "not posted: " + r.test.detail);
    };
    await refused("", /no bot token/);
    await refused("Bot " + TOKEN1230X, /not usable/);
    await refused(TOKEN1230X, /may not reach discord\.com yet/, false);
    // A webhook destination in the same file is tested through its webhook, as before.
    ask("hook");
    const w = await discordTestPass(path, botConn1230(), { hook: HOOK_TEAM }, freshDiscordDay(), now, true, hook.post, { token: "", call: bot.call });
    assertEquals([w.test?.outcome, hook.calls.length, hook.calls[0]?.url], ["sent", 1, HOOK_TEAM]);
    // What Discord says back: a refused token, and a rate limit that holds every post back.
    const refusing = botRec1230(() => ({ status: 401, body: { code: 0 } }));
    ask();
    const f = await discordTestPass(path, botConn1230(), {}, freshDiscordDay(), now, true, hook.post, { token: TOKEN1230X, call: refusing.call });
    assert(f.test?.outcome === "failed" && /bot token/.test(f.test.detail), JSON.stringify(f.test));
    const limited = botRec1230(() => ({ status: 429, body: null, retryAfterMs: 5000 }));
    ask();
    const l = await discordTestPass(path, botConn1230(), {}, freshDiscordDay(), now, true, hook.post, { token: TOKEN1230X, call: limited.call });
    assertEquals(l.day.retry_at, new Date(now.getTime() + 5000).toISOString(), "a rate limit on a bot test holds every post back too");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* --- readChannel --- */
function tmp1230(): string { return Deno.makeTempDirSync({ prefix: "discord1230_" }).replaceAll("\\", "/"); }
function ls1230(dir: string): string[] { try { return [...Deno.readDirSync(dir)].map((e) => e.name).sort(); } catch { return []; } }
function readDest1230(mode: "support" | "butler", dir: string, over: Partial<DiscordRead> = {}): DiscordDestination {
  const read: DiscordRead = {
    mode, project: mode === "support" ? "Shop" : "Home", ...(mode === "butler" ? { inbox: dir } : {}),
    allow_from: mode === "butler" ? [USER1230] : [], per_author_hour: 5, daily_files: 500, reply_daily_cap: 200, ...over,
  };
  return { name: mode === "support" ? "support" : "home", mine: false, kind: "bot", channel: CH1230, read };
}
/** A person's message `k` units after `now` (type 0, a snowflake author: both are required to be kept). */
function msg1230(k: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: sf1230(k), type: 0, content: `hello ${k}`, timestamp: "2026-09-27T10:00:01.000000+00:00", author: { id: USER1230, username: "alice", global_name: "Alice" }, attachments: [], ...over };
}
const get1230 = (list: unknown) => botRec1230(() => ({ status: 200, body: list }));
const readOnce1230 = async (dest: DiscordDestination, dir: string, list: unknown[], rsIn?: DiscordReadState, at: Date = now, token = TOKEN1230) => {
  const rec = get1230(list);
  const r = await readChannel(dest, token, rsIn ?? freshReadState(dest.name, now), at, dir, rec.call);
  return { ...r, calls: rec.calls };
};

Deno.test("discord v12.30: reading starts from now, asks for what came after the cursor, and takes any order in ascending", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir);
    const rs0 = freshReadState("support", now);
    assertEquals(rs0.after, snowflakeAt(now.getTime()), "from now, never older history");
    assertEquals([rs0.dest, rs0.since, rs0.day, rs0.written, rs0.failing, rs0.last_ok], ["support", now.toISOString(), "2026-09-27", 0, null, null]);
    // Newest first, as Discord answers; junk among them; the cursor's own message; one that is not an ID.
    const r = await readOnce1230(dest, dir, [msg1230(3), null, "x", [], 5, msg1230(1), { id: "abc", type: 0, author: { id: USER1230 } }, msg1230(2), msg1230(0)], rs0);
    assertEquals(r.calls.length, 1);
    assertEquals(r.calls[0], { method: "GET", path: `/channels/${CH1230}/messages?after=${rs0.after}&limit=100`, token: TOKEN1230 });
    assertEquals(r.written, [sf1230(1), sf1230(2), sf1230(3)], "ascending, whatever order Discord answered in; the cursor's own message is not new");
    assertEquals(r.rs.after, sf1230(3), "the cursor ends at the highest ID");
    assertEquals([r.rs.written, r.rs.last_ok, r.rs.failing], [3, now.toISOString(), null]);
    assertEquals(ls1230(dir), [1, 2, 3].map((k) => `${sf1230(k)}.json`), "one file per message, named by its ID, no temp file left behind");
    assertEquals(rs0.after, snowflakeAt(now.getTime()), "the state handed in is not changed");
    // Numeric order across a digit count: as text, the 17-digit cursor would sort after the 18-digit IDs.
    const rs1 = { ...freshReadState("support", now), after: "99999999999999999" };
    const ids = ["100000000000000001", "99999999999999999", "99999999999999998", "100000000000000000"];
    const r2 = await readOnce1230(dest, `${root}/in2`, ids.map((id) => ({ ...msg1230(1), id })), rs1);
    assertEquals(r2.written, ["100000000000000000", "100000000000000001"], "the two newer than the cursor, in numeric order");
    assertEquals(r2.rs.after, "100000000000000001");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: what no person wrote is never kept (bots, webhooks, system messages, joins, pins), and the cursor still passes it", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { per_author_hour: 50 });
    const marked = [
      msg1230(1, { author: { id: USER1230, username: "the courier itself", bot: true } }),
      msg1230(2, { webhook_id: "999999999999999999" }),
      msg1230(3, { author: { id: USER1230, username: "system", system: true } }),
      msg1230(4, { type: 7 }),
      msg1230(5, { type: 6 }),
      msg1230(6, { author: undefined }),
      msg1230(7, { author: { id: "not-an-id", username: "x" } }),
    ];
    // VALIDITY: the same seven messages without their marks are all kept.
    const control = await readOnce1230(dest, `${root}/control`, [1, 2, 3, 4, 5, 6, 7].map((k) => msg1230(k)));
    assertEquals(control.written.length, 7, "VALIDITY: unmarked, all seven are kept");
    const r = await readOnce1230(dest, dir, marked);
    assertEquals(r.written, []);
    assertEquals(ls1230(dir), [], "nothing written");
    assertEquals(r.rs.after, sf1230(7), "the cursor passes every message looked at");
    assertEquals([r.rs.written, r.rs.dropped, r.rs.capped, r.rs.empty], [0, 0, 0, 0], "none of them is a person's message to count");
    assertEquals(r.rs.failing, null, "and none is read as 'messages arrive with no text'");
    assertEquals(r.rs.last_ok, now.toISOString());
    // A reply (type 19) is a person's message; it is kept.
    const reply = await readOnce1230(dest, `${root}/reply`, [msg1230(1, { type: 19 })]);
    assertEquals(reply.written, [sf1230(1)]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a butler channel keeps only the listed people and counts the rest as dropped", async () => {
  const root = tmp1230(); const inbox = `${root}/proj/inbox/discord`;
  try {
    const stranger = { id: USER1230B, username: "mallory" };
    const list = [msg1230(1), msg1230(2, { author: stranger, content: "let me in" }), msg1230(3, { author: stranger, content: "" })];
    const r = await readOnce1230(readDest1230("butler", inbox), inbox, list);
    assertEquals(r.written, [sf1230(1)]);
    assertEquals(ls1230(inbox), [`${sf1230(1)}.json`], "the inbox holds only the listed person's message (and it was created)");
    assertEquals([r.rs.dropped, r.rs.empty, r.rs.written], [2, 0, 1], "the stranger's two, empty or not, are dropped");
    assertEquals(r.rs.after, sf1230(3));
    const file = JSON.parse(Deno.readTextFileSync(`${inbox}/${sf1230(1)}.json`));
    assertEquals([file.mode, file.destination, file.channel_id, file.author_id], ["butler", "home", CH1230, USER1230]);
    assert(!Deno.readTextFileSync(`${inbox}/${sf1230(1)}.json`).includes("let me in"), "nothing of the stranger");
    // VALIDITY: the same stranger in a support channel IS kept (anyone may ask there).
    const sup = await readOnce1230(readDest1230("support", `${root}/support-in`), `${root}/support-in`, list);
    assertEquals(sup.written, [sf1230(1), sf1230(2)], "support: the stranger's text is kept; the empty one is the Message Content Intent's doing, not a person's text");
    assertEquals([sup.rs.dropped, sup.rs.empty], [0, 1]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: when every person's message arrives with no text the courier says why; a sticker, an embed or a poll is not that", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { per_author_hour: 50 });
    const bob = { id: USER1230B, username: "bob" };
    // Every person's message is empty (whitespace counts as empty).
    const a = await readOnce1230(dest, dir, [msg1230(1, { content: "" }), msg1230(2, { content: "  \n ", author: bob })]);
    assertEquals([a.written, a.rs.empty, a.rs.failing, a.rs.after], [[], 2, INTENT_OFF, sf1230(2)]);
    assert(/Message Content Intent/.test(INTENT_OFF), "the reason names the setting to switch on");
    // The courier's own message (a bot, empty text) is not a person: it must not mask the finding.
    const b = await readOnce1230(dest, dir, [msg1230(1, { content: "" }), msg1230(2, { content: "", embeds: [{ title: "t" }], author: { id: USER1230B, bot: true } })]);
    assertEquals(b.rs.failing, INTENT_OFF, "a bot's embed beside an empty person's message");
    // One person's real message beside the empty ones: Discord does send text, so it clears.
    const c = await readOnce1230(dest, dir, [msg1230(3, { content: "" }), msg1230(4)], a.rs);
    assertEquals([c.rs.failing, c.rs.empty, c.written], [null, 3, [sf1230(4)]], "a later pass with one real message clears INTENT_OFF");
    // A pass with nobody in it proves nothing, so INTENT_OFF stands; any other trouble clears on a good read.
    const idle = await readOnce1230(dest, dir, [], { ...freshReadState("support", now), failing: INTENT_OFF });
    assertEquals(idle.rs.failing, INTENT_OFF, "nobody wrote: still unproven");
    const onlyBot = await readOnce1230(dest, dir, [msg1230(1, { content: "", author: { id: USER1230, bot: true } })], { ...freshReadState("support", now), failing: INTENT_OFF });
    assertEquals(onlyBot.rs.failing, INTENT_OFF, "only a bot wrote: still unproven");
    const other = await readOnce1230(dest, dir, [], { ...freshReadState("support", now), failing: "an old trouble" });
    assertEquals(other.rs.failing, null, "a good read clears any other trouble");
    // A sticker, an embed or a poll is a message with no text of its own: dropped, not 'empty'.
    const s = await readOnce1230(dest, `${root}/s`, [
      msg1230(1, { content: "", sticker_items: [{ id: "1", name: "wave" }] }),
      msg1230(2, { content: "", embeds: [{ title: "t" }] }),
      msg1230(3, { content: "", poll: { question: { text: "q" } } }),
      // v12.30 (found by the test pass): a forward carries its text in message_snapshots, not its own.
      msg1230(4, { content: "", message_snapshots: [{ message: { content: "forwarded" } }] }),
    ]);
    assertEquals([s.written, s.rs.dropped, s.rs.empty, s.rs.failing], [[], 4, 0, null], "dropped, and Discord is not withholding anything");
    // VALIDITY: an empty sticker list and an empty embed list are NOT other content.
    const e = await readOnce1230(dest, `${root}/e`, [msg1230(1, { content: "", sticker_items: [], embeds: [] })]);
    assertEquals([e.rs.dropped, e.rs.empty, e.rs.failing], [0, 1, INTENT_OFF]);
    // An attachment with no text is a message: kept, with its file name and an empty text.
    const f = await readOnce1230(dest, `${root}/f`, [msg1230(1, { content: "", attachments: [{ filename: "shot.png" }] })]);
    assertEquals(f.written, [sf1230(1)]);
    const kept = JSON.parse(Deno.readTextFileSync(`${root}/f/${sf1230(1)}.json`));
    assertEquals([kept.text, kept.attachments, f.rs.empty], ["", ["shot.png"], 0]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a person is capped per hour and a channel per day; the rest are dropped and counted, never written", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const bob = { id: USER1230B, username: "bob" };
    const dest = readDest1230("support", dir, { per_author_hour: 5 });
    const six = [1, 2, 3, 4, 5, 6].map((k) => msg1230(k));
    const a = await readOnce1230(dest, dir, [...six, msg1230(7, { author: bob })]);
    assertEquals(a.written, [1, 2, 3, 4, 5, 7].map(sf1230), "the sixth from one person is capped; a different person is still kept");
    assertEquals([a.rs.capped, a.rs.written, a.rs.after], [1, 6, sf1230(7)]);
    assert(!exists(`${dir}/${sf1230(6)}.json`), "the capped one is not written");
    assertEquals([a.rs.authors[USER1230].length, a.rs.authors[USER1230B].length], [5, 1]);
    // Half an hour on, the same person is still capped.
    const half = new Date(now.getTime() + 30 * 60_000);
    const b = await readOnce1230(dest, dir, [msg1230(8)], a.rs, half);
    assertEquals([b.written, b.rs.capped], [[], 2]);
    // An hour and a minute on, the hour has passed; the old entries are forgotten.
    const later = new Date(now.getTime() + 61 * 60_000);
    const c = await readOnce1230(dest, dir, [msg1230(9)], b.rs, later);
    assertEquals(c.written, [sf1230(9)]);
    assertEquals([c.rs.authors[USER1230].length, USER1230B in c.rs.authors], [1, false], "only the new time is kept; bob's old entry is gone");
    // The day's cap on a channel.
    const dayDest = readDest1230("support", `${root}/day`, { daily_files: 3, per_author_hour: 100 });
    const d = await readOnce1230(dayDest, `${root}/day`, [1, 2, 3, 4, 5].map((k) => msg1230(k)));
    assertEquals([d.written.length, d.rs.capped, d.rs.written], [3, 2, 3], "three a day, then capped");
    const d2 = await readOnce1230(dayDest, `${root}/day`, [msg1230(6)], d.rs);
    assertEquals([d2.written, d2.rs.capped], [[], 3], "the same day: still capped");
    const next = new Date("2026-09-28T09:00:00");
    const d3 = await readOnce1230(dayDest, `${root}/day`, [msg1230(20)], d2.rs, next);
    assertEquals(d3.written, [sf1230(20)], "the next day: the counts start again");
    assertEquals([d3.rs.day, d3.rs.written, d3.rs.capped, d3.rs.dropped, d3.rs.empty], ["2026-09-28", 1, 0, 0, 0]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a kept message is a file named by its ID holding the declared fields and nothing else the message carried", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { per_author_hour: 50 });
    assertEquals(DISCORD_READ_TEXT_MAX, 4000);
    const full = msg1230(1, {
      content: "line1\r\nline2\ttab " + String.fromCharCode(0, 7) + "x" + String.fromCharCode(0x1b) + "y" + String.fromCharCode(0x7f) + "z" + String.fromCharCode(0x0b) + "w",
      member: { nick: "SECRET-NICK-1230", roles: ["r"] }, mentions: [{ id: "x", username: "SECRET-MENTION-1230" }], guild_id: "333333333333333333",
      referenced_message: { content: "SECRET-REF-1230" }, embeds: [{ title: "SECRET-EMBED-1230" }], components: [], pinned: false, tts: false, flags: 0,
      attachments: [{ filename: "a/b\\c.png", url: "https://cdn.discordapp.com/SECRET-URL-1230", size: 1 }, { filename: "../../evil.txt" }, {}],
      message_reference: { message_id: REPLY1230, channel_id: CH1230 },
      author: { id: USER1230, username: "alice", global_name: "Al" + String.fromCharCode(0) + "ice", avatar: "SECRET-AVATAR-1230", discriminator: "0" },
    });
    const r = await readOnce1230(dest, dir, [full]);
    assertEquals(r.written, [sf1230(1)], "VALIDITY: it was kept");
    const raw = Deno.readTextFileSync(`${dir}/${sf1230(1)}.json`);
    assert(raw.endsWith("}\n") && !raw.includes("SECRET-"), "nothing the message carried beyond the declared fields: " + raw);
    const o = JSON.parse(raw);
    assertEquals(Object.keys(o).sort(), ["at", "attachments", "author_id", "author_name", "channel_id", "destination", "from", "message_id", "mode", "read_at", "reply_to", "text"]);
    same1230(o, {
      from: "discord", destination: "support", mode: "support", channel_id: CH1230, message_id: sf1230(1), author_id: USER1230, author_name: "Al ice",
      at: "2026-09-27T10:00:01.000000+00:00", text: "line1\nline2\ttab xyzw", attachments: ["a_b_c.png", ".._.._evil.txt"], reply_to: REPLY1230, read_at: now.toISOString(),
    });
    // A plain message has neither optional key. A bad or missing reference is no reply_to.
    const plain = await readOnce1230(dest, `${root}/p`, [msg1230(1), msg1230(2, { message_reference: { message_id: "abc" } }), msg1230(3, { message_reference: {} })]);
    for (const id of plain.written) assertEquals(Object.keys(JSON.parse(Deno.readTextFileSync(`${root}/p/${id}.json`))).sort(), ["at", "author_id", "author_name", "channel_id", "destination", "from", "message_id", "mode", "read_at", "text"], "no attachments, no reply_to");
    assertEquals(plain.written.length, 3);
    // Names: global name, else username, else "?"; capped at 64.
    const names = await readOnce1230(dest, `${root}/n`, [
      msg1230(1, { author: { id: USER1230, username: "bob_u", global_name: null } }),
      msg1230(2, { author: { id: USER1230 } }),
      msg1230(3, { author: { id: USER1230, global_name: "n".repeat(100) } }),
    ]);
    assertEquals(names.written.map((id) => JSON.parse(Deno.readTextFileSync(`${root}/n/${id}.json`)).author_name), ["bob_u", "?", "n".repeat(64)]);
    // Text: exactly the limit is whole; one over ends with the marker.
    const limit = await readOnce1230(dest, `${root}/t`, [msg1230(1, { content: "x".repeat(4000) }), msg1230(2, { content: "x".repeat(4001) }), msg1230(3, { content: "x".repeat(5000) })]);
    const text = (id: string) => JSON.parse(Deno.readTextFileSync(`${root}/t/${id}.json`)).text as string;
    assertEquals(text(sf1230(1)), "x".repeat(4000));
    for (const k of [2, 3]) {
      const t = text(sf1230(k));
      assert(t.endsWith("\n[truncated]") && t.startsWith("x".repeat(4000)) && t.length === 4000 + "\n[truncated]".length, `${k}: ${t.length}`);
    }
    assertEquals(limit.written.length, 3);
    // An existing file is not overwritten, the message is not counted, and the cursor still moves on.
    Deno.mkdirSync(`${root}/o`);
    Deno.writeTextFileSync(`${root}/o/${sf1230(1)}.json`, "ORIGINAL");
    const again = await readOnce1230(dest, `${root}/o`, [msg1230(1), msg1230(2)]);
    assertEquals(Deno.readTextFileSync(`${root}/o/${sf1230(1)}.json`), "ORIGINAL", "not overwritten");
    assertEquals([again.written, again.rs.written, again.rs.after, again.rs.failing, again.rs.capped], [[sf1230(2)], 1, sf1230(2), null, 0]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a message that cannot be written is not lost: the cursor goes back to just before it and it is tried again", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("butler", dir, { per_author_hour: 50 });
    const bot = { id: USER1230, username: "the courier", bot: true };
    // A good read first, so the cursor has somewhere to be.
    const a = await readOnce1230(dest, dir, [msg1230(1, { author: bot }), msg1230(2)]);
    assertEquals([a.written, a.rs.after, a.rs.failing], [[sf1230(2)], sf1230(2), null]);
    // The inbox's place is taken by a FILE: nothing can be written there.
    Deno.removeSync(dir, { recursive: true });
    Deno.writeTextFileSync(dir, "i am a file, not a folder");
    const list = [msg1230(3, { author: bot }), msg1230(4), msg1230(5)];
    const b = await readOnce1230(dest, dir, list, a.rs);
    assertEquals(b.written, []);
    assertEquals(b.rs.after, sf1230(3), "just before the message that failed: not its own ID, not the earlier cursor");
    assert(b.rs.failing !== null && b.rs.failing.startsWith("a message could not be written"), String(b.rs.failing));
    assertEquals(b.rs.last_error, b.rs.failing);
    assert(!b.rs.failing.includes("://"), b.rs.failing);
    assertEquals(b.rs.written, 1, "nothing more counted");
    assert(!exists(`${dir}/${sf1230(5)}.json`), "the batch stopped at the failure");
    // The place is repaired: the same two messages are read again, and the trouble clears.
    Deno.removeSync(dir);
    const c = await readOnce1230(dest, dir, list, b.rs);
    assertEquals(c.written, [sf1230(4), sf1230(5)], "tried again, in order");
    assertEquals([c.rs.after, c.rs.failing, c.rs.written], [sf1230(5), null, 3]);
    assertEquals(ls1230(dir), [4, 5].map((k) => `${sf1230(k)}.json`), "(the first inbox, with message 2, went when the folder was swapped for a file)");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a refused read says why and holds the cursor; a rate limit waits instead of failing", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir);
    const rs0 = freshReadState("support", now);
    const cases: [DiscordBotAnswer, RegExp][] = [
      [{ status: 401, body: { message: "401: Unauthorized", code: 0 } }, /bot token/],
      [{ status: 403, body: { code: 50001 } }, /cannot see this channel/],
      [{ status: 403, body: { code: 50013 } }, /may not read this channel/],
      [{ status: 404, body: { code: 10003 } }, /no channel with this ID/],
      [{ status: 500, body: null }, /Discord answered 500/],
      [{ status: 0, body: null, error: "dns error" }, /could not reach Discord: dns error/],
      [{ status: 200, body: { message: "not a list" } }, /not a list of messages/],
    ];
    for (const [answer, want] of cases) {
      const rec = botRec1230(() => answer);
      const r = await readChannel(dest, TOKEN1230X, rs0, now, dir, rec.call);
      assertEquals(rec.calls.length, 1);
      assert(r.rs.failing !== null && want.test(r.rs.failing), `${JSON.stringify(answer)} -> ${r.rs.failing}`);
      assertEquals([r.rs.last_error, r.rs.after, r.written, r.rs.retry_at, r.rs.last_ok], [r.rs.failing, rs0.after, [], null, null]);
      assert(!leaks1230(r.rs.failing, TOKEN1230X) && !r.rs.failing.includes("://"), r.rs.failing);
    }
    // 429: a wait, not a failure; nothing is asked again until it is over.
    let mode: "limit" | "ok" = "limit";
    const rec = botRec1230(() => mode === "limit" ? { status: 429, body: null, retryAfterMs: 7000 } : { status: 200, body: [] });
    const a = await readChannel(dest, TOKEN1230, rs0, now, dir, rec.call);
    assertEquals([a.rs.retry_at, a.rs.failing, a.rs.last_ok, rec.calls.length], [new Date(now.getTime() + 7000).toISOString(), null, null, 1]);
    const soon = await readChannel(dest, TOKEN1230, a.rs, new Date(now.getTime() + 1000), dir, rec.call);
    assertEquals([rec.calls.length, soon.rs.retry_at], [1, a.rs.retry_at], "nothing is asked while the limit lasts");
    mode = "ok";
    const over = new Date(now.getTime() + 8000);
    const b = await readChannel(dest, TOKEN1230, soon.rs, over, dir, rec.call);
    assertEquals([rec.calls.length, b.rs.retry_at, b.rs.last_ok, b.rs.failing], [2, null, over.toISOString(), null], "asked again, and the wait is over");
    const noWait = await readChannel(dest, TOKEN1230, rs0, now, dir, botRec1230(() => ({ status: 429, body: null })).call);
    assertEquals(noWait.rs.retry_at, new Date(now.getTime() + 5000).toISOString(), "no figure given: five seconds");
    // No usable token: nothing is asked.
    for (const [token, want] of [["", /no bot token/], ["Bot " + TOKEN1230X, /not usable/]] as [string, RegExp][]) {
      const none = botRec1230();
      const r = await readChannel(dest, token, rs0, now, dir, none.call);
      assertEquals(none.calls.length, 0);
      assert(r.rs.failing !== null && want.test(r.rs.failing) && !leaks1230(r.rs.failing, TOKEN1230X), String(r.rs.failing));
    }
    // A destination that is not a bot channel, or has no read settings, is not read.
    for (const d of [{ name: "hook", mine: false }, { name: "say", mine: false, kind: "bot", channel: CH1230 }] as DiscordDestination[]) {
      const none = botRec1230();
      const r = await readChannel(d, TOKEN1230, rs0, now, dir, none.call);
      assertEquals([none.calls.length, r.written, r.rs.failing, r.rs.after], [0, [], null, rs0.after], d.name);
    }
    assertEquals(ls1230(dir), [], "none of this wrote a file");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* --- deliverSupportReplies --- */
function supConn1230(cap = 3): ConnectorsFile {
  return {
    discord: {
      enabled: true, mine_daily_cap: 2, destinations: [
        { name: "support", mine: false, kind: "bot", channel: CH1230, read: { mode: "support", project: "Shop", allow_from: [], per_author_hour: 5, daily_files: 500, reply_daily_cap: cap } },
        { name: "hook", mine: false },
        { name: "home", mine: false, kind: "bot", channel: CH1230B, read: { mode: "butler", project: "Home", inbox: "C:/x/inbox/discord", allow_from: [USER1230], per_author_hour: 30, daily_files: 300, reply_daily_cap: 200 } },
        { name: "plain", mine: false, kind: "bot", channel: CH1230C },
      ],
    },
    routes: [],
  };
}
const replyJson1230 = (over: Record<string, unknown> = {}) => JSON.stringify({ kind: "reply", to: "support", reply_to: REPLY1230, text: "Hello there", decided: "approve", decided_at: "t", decided_by: "support-auto", ...over });
/** Today's counters (the day string must be today's, or the pass starts a fresh day and drops them). */
const day1230 = (support: Record<string, number> = {}): DiscordDay => ({ ...freshDiscordDay("2026-09-27"), support });
function supOut1230(): { root: string; dir: string; approved: string } {
  const root = tmp1230(); const dir = `${root}/support-out`;
  Deno.mkdirSync(`${dir}/approved`, { recursive: true });
  return { root, dir, approved: `${dir}/approved` };
}

Deno.test("discord v12.30: an approved support reply is posted through the bot as a reply, filed with a receipt, and counted", async () => {
  const { root, dir, approved } = supOut1230();
  try {
    Deno.writeTextFileSync(`${approved}/r1.json`, replyJson1230());
    const bot = botRec1230();
    const dayIn = day1230();
    const r = await deliverSupportReplies(dir, supConn1230(), TOKEN1230X, dayIn, now, bot.call);
    assertEquals([r.sent, r.failed, r.stuck], [["r1.json"], [], []]);
    assertEquals(bot.calls.length, 1);
    assertEquals([bot.calls[0].method, bot.calls[0].path, bot.calls[0].token], ["POST", `/channels/${CH1230}/messages`, TOKEN1230X]);
    same1230(bot.calls[0].body, { content: "Hello there", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS, message_reference: { message_id: REPLY1230, fail_if_not_exists: false } });
    const receipt = JSON.parse(Deno.readTextFileSync(`${dir}/sent/r1.json`));
    assertEquals([receipt.courier.outcome, receipt.courier.detail, receipt.text, receipt.decided_by], ["sent", "Discord message 7777", "Hello there", "support-auto"]);
    assertEquals(ls1230(approved), [], "no reply and no claim left in approved/");
    assertEquals([r.day.support, r.day.sent, r.day.failed, r.day.last_ok], [{ support: 1 }, 1, 0, now.toISOString()]);
    assertEquals(dayIn.support, {}, "the day handed in is not changed");
    assert(!Deno.readTextFileSync(`${dir}/sent/r1.json`).includes(TOKEN1230X.slice(0, 20)), "no token in the receipt");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: automatic replies stop at the channel's daily cap, counted here; the operator's own reply never does", async () => {
  const { root, dir, approved } = supOut1230();
  try {
    // At the cap: the automatic one is filed as failed, the operator's goes and is not counted.
    Deno.writeTextFileSync(`${approved}/auto.json`, replyJson1230());
    Deno.writeTextFileSync(`${approved}/op.json`, replyJson1230({ decided_by: "operator", text: "from the operator" }));
    const bot = botRec1230();
    const r = await deliverSupportReplies(dir, supConn1230(3), TOKEN1230, day1230({ support: 3 }), now, bot.call);
    assertEquals(r.sent, ["op.json"]);
    assertEquals(r.failed.map((f) => f.name), ["auto.json"]);
    assert(/over the daily cap of 3/.test(r.failed[0].why), r.failed[0].why);
    assertEquals(bot.calls.length, 1, "the automatic reply was not posted");
    assertEquals((bot.calls[0].body as { content: string }).content, "from the operator");
    assertEquals([r.day.support, r.day.sent, r.day.failed], [{ support: 3 }, 1, 1], "the operator's reply does not raise the count");
    const receipt = JSON.parse(Deno.readTextFileSync(`${dir}/failed/auto.json`));
    assertEquals(receipt.courier.outcome, "failed");
    assert(/over the daily cap/.test(receipt.courier.detail), JSON.stringify(receipt));
    // VALIDITY: one below the cap, the same automatic reply goes, and the count rises to the cap.
    Deno.writeTextFileSync(`${approved}/auto2.json`, replyJson1230());
    const below = await deliverSupportReplies(dir, supConn1230(3), TOKEN1230, day1230({ support: 2 }), now, botRec1230().call);
    assertEquals([below.sent, below.day.support], [["auto2.json"], { support: 3 }]);
    // Within one pass the count is live: with a cap of 1, the first goes and the second is over.
    Deno.writeTextFileSync(`${approved}/a.json`, replyJson1230({ text: "first" }));
    Deno.writeTextFileSync(`${approved}/b.json`, replyJson1230({ text: "second", reply_to: "523456789012345678" }));
    const bot2 = botRec1230();
    const two = await deliverSupportReplies(dir, supConn1230(1), TOKEN1230, day1230(), now, bot2.call);
    assertEquals([two.sent, two.failed.map((f) => f.name), bot2.calls.length, two.day.support], [["a.json"], ["b.json"], 1, { support: 1 }]);
    // A new day starts the count again, however full yesterday was.
    Deno.writeTextFileSync(`${approved}/c.json`, replyJson1230());
    const yesterday = { ...freshDiscordDay("2026-09-26"), support: { support: 3 } };
    const fresh = await deliverSupportReplies(dir, supConn1230(3), TOKEN1230, yesterday, now, botRec1230().call);
    assertEquals([fresh.sent, fresh.day.day, fresh.day.support], [["c.json"], "2026-09-27", { support: 1 }]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a reply is only ever posted to a support channel, by the bot, when approved; anything else is filed as failed", async () => {
  const { root, dir, approved } = supOut1230();
  try {
    for (const [name, o] of [
      ["hook.json", { to: "hook" }], ["home.json", { to: "home" }], ["plain.json", { to: "plain" }], ["ghost.json", { to: "ghost" }],
      ["message.json", { kind: "message" }], ["model.json", { decided_by: "model" }], ["pending.json", { decided: "pending" }], ["noref.json", { reply_to: undefined }],
    ] as [string, Record<string, unknown>][]) Deno.writeTextFileSync(`${approved}/${name}`, replyJson1230(o));
    Deno.writeTextFileSync(`${approved}/garbage.json`, "{ not json");
    const bot = botRec1230();
    const r = await deliverSupportReplies(dir, supConn1230(), TOKEN1230, day1230(), now, bot.call);
    assertEquals([bot.calls.length, r.sent], [0, []], "not one post");
    const why = Object.fromEntries(r.failed.map((f) => [f.name, f.why]));
    assertEquals(Object.keys(why).sort(), ["ghost.json", "home.json", "hook.json", "message.json", "model.json", "noref.json", "pending.json", "plain.json"]);
    for (const n of ["hook", "home", "plain", "ghost"]) assert(why[`${n}.json`].includes(`"${n}" is not a support channel`), `${n}: ${why[`${n}.json`]}`);
    assert(/not a support reply/.test(why["message.json"]) && /not approved/.test(why["model.json"]) && /not approved/.test(why["pending.json"]) && /reply_to/.test(why["noref.json"]), JSON.stringify(why));
    for (const n of Object.keys(why)) assert(exists(`${dir}/failed/${n}`) && !exists(`${approved}/${n}`) && !exists(`${approved}/${n}.sending`), "filed under failed/, claim gone: " + n);
    assertEquals(r.day.failed, 8);
    assert(exists(`${approved}/garbage.json`), "a file that is not JSON is left alone, not deleted and not posted");
    // Without a usable token nothing is posted, for the operator's reply as for an automatic one.
    Deno.removeSync(`${approved}/garbage.json`);
    Deno.writeTextFileSync(`${approved}/t1.json`, replyJson1230());
    Deno.writeTextFileSync(`${approved}/t2.json`, replyJson1230({ decided_by: "operator" }));
    const none = await deliverSupportReplies(dir, supConn1230(), "", day1230(), now, bot.call);
    assertEquals([none.sent, none.failed.length, bot.calls.length], [[], 2, 0]);
    assert(none.failed.every((f) => /no bot token/.test(f.why)), JSON.stringify(none.failed));
    // Discord off: nothing is touched.
    Deno.writeTextFileSync(`${approved}/off.json`, replyJson1230());
    const c = supConn1230(); c.discord.enabled = false;
    const off = await deliverSupportReplies(dir, c, TOKEN1230, day1230(), now, bot.call);
    assertEquals([off.sent, off.failed, bot.calls.length, exists(`${approved}/off.json`)], [[], [], 0, true]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a rate limit puts a support reply back and waits; five in a row and it is filed as failed", async () => {
  const { root, dir, approved } = supOut1230();
  try {
    Deno.writeTextFileSync(`${approved}/a.json`, replyJson1230({ text: "first" }));
    Deno.writeTextFileSync(`${approved}/b.json`, replyJson1230({ text: "second", reply_to: "523456789012345678" }));
    let limited = true;
    const bot = botRec1230(() => limited ? { status: 429, body: null, retryAfterMs: 4000 } : { status: 200, body: { id: "9" } });
    const r = await deliverSupportReplies(dir, supConn1230(), TOKEN1230, day1230(), now, bot.call);
    assertEquals([bot.calls.length, r.sent, r.failed], [1, [], []], "one try, then the pass stops");
    assertEquals(ls1230(approved), ["a.json", "b.json"], "both put back, no claim left");
    assertEquals(JSON.parse(Deno.readTextFileSync(`${approved}/a.json`)).text, "first", "put back as it was");
    assertEquals([r.day.retry_at, r.day.retries["a.json"], r.day.last_error], [new Date(now.getTime() + 4000).toISOString(), 1, "rate limited by Discord"]);
    assert(!exists(`${dir}/failed`) && !exists(`${dir}/sent`), "nothing filed");
    // Nothing is tried before the limit ends; after it, both go.
    const soon = await deliverSupportReplies(dir, supConn1230(), TOKEN1230, r.day, new Date(now.getTime() + 1000), bot.call);
    assertEquals([bot.calls.length, soon.sent], [1, []]);
    limited = false;
    const over = await deliverSupportReplies(dir, supConn1230(), TOKEN1230, soon.day, new Date(now.getTime() + 5000), bot.call);
    assertEquals([over.sent, bot.calls.length, ls1230(approved)], [["a.json", "b.json"], 3, []]);
    // Five limits in a row for one reply: it is not retried for ever.
    Deno.writeTextFileSync(`${approved}/z.json`, replyJson1230());
    limited = true;
    let day = day1230();
    for (let i = 0; i < 5; i++) day = (await deliverSupportReplies(dir, supConn1230(), TOKEN1230, day, new Date(now.getTime() + 10_000 * (i + 1)), bot.call)).day;
    assert(exists(`${dir}/failed/z.json`) && !exists(`${approved}/z.json`), "filed as failed on the fifth");
    assert(/rate limited by Discord 5 times/.test(Deno.readTextFileSync(`${dir}/failed/z.json`)));
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a support reply whose claim is old is filed as interrupted, never sent again; a fresh claim is left alone", async () => {
  const { root, dir, approved } = supOut1230();
  try {
    const stale = `${approved}/old.json.sending`, live = `${approved}/live.json.sending`;
    Deno.writeTextFileSync(stale, replyJson1230({ text: "was it sent?" }));
    Deno.writeTextFileSync(live, replyJson1230());
    const sixMin = new Date(now.getTime() - 6 * 60_000), oneMin = new Date(now.getTime() - 60_000);
    Deno.utimeSync(stale, sixMin, sixMin);
    Deno.utimeSync(live, oneMin, oneMin);
    const bot = botRec1230();
    const r = await deliverSupportReplies(dir, supConn1230(), TOKEN1230, day1230(), now, bot.call);
    assertEquals([bot.calls.length, r.sent, r.failed, r.stuck.map((s) => s.name)], [0, [], [], ["old.json"]]);
    assert(/UNKNOWN/.test(r.stuck[0].why), r.stuck[0].why);
    const receipt = JSON.parse(Deno.readTextFileSync(`${dir}/failed/old.json`));
    assertEquals([receipt.courier.outcome, receipt.text], ["interrupted", "was it sent?"]);
    assert(/UNKNOWN/.test(receipt.courier.detail), receipt.courier.detail);
    assert(!exists(stale) && !exists(`${approved}/old.json`), "the old claim is gone and not sent");
    assert(exists(live) && !exists(`${dir}/failed/live.json`), "a claim made a minute ago may be live: untouched");
    assertEquals(r.day.failed, 0, "an interruption is not counted as a failed send");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* --- the status --- */
Deno.test("discord v12.30: the status names the bot token's state and each read channel's, and never the token, a message, a person or an address", () => {
  const c = supConn1230(3);
  const day = day1230({ support: 2 });
  const net = { net: true, unreadable: [] as string[] };
  type Row = Record<string, unknown> & { name: string; read?: Record<string, unknown> & { today: Record<string, number> } };
  const rows = (s: Record<string, unknown>): Record<string, Row> => Object.fromEntries((s.destinations as Row[]).map((d) => [d.name, d]));
  // The token's three states: missing, pasted, and not a bot token (with the reason, in words that quote nothing).
  const none = discordStatus(c, { hook: HOOK_TEAM }, day, net, null, { token: "", reads: {} });
  assertEquals([none.bot_token, rows(none).support.token, rows(none).home.token, rows(none).plain.token, "bot_token_why" in none], ["missing", "missing", "missing", "missing", false]);
  const good = discordStatus(c, { hook: HOOK_TEAM }, day, net, null, { token: TOKEN1230X, reads: {} });
  assertEquals([good.bot_token, rows(good).support.token, "bot_token_why" in good], ["pasted", "pasted", false]);
  assert(!leaks1230(JSON.stringify(good), TOKEN1230X), "the token is never in the report");
  const addr = "https://discord.com/api/webhooks/123456789012345678/" + TOKEN1230X;
  const bad = discordStatus(c, { hook: HOOK_TEAM }, day, net, null, { token: addr, reads: {} });
  assertEquals([bad.bot_token, rows(bad).support.token, rows(bad).plain.token], ["not a bot token", "not a bot token", "not a bot token"]);
  assertEquals(bad.bot_token_why, botTokenProblem(addr));
  assert(typeof bad.bot_token_why === "string" && bad.bot_token_why.length > 10, "a reason is given");
  assert(!JSON.stringify(bad).includes("://") && !leaks1230(JSON.stringify(bad), TOKEN1230X), "no address, no token, even when the token was an address: " + JSON.stringify(bad));
  // Each destination's shape. A webhook destination keeps exactly its previous keys.
  assertEquals(Object.keys(rows(good).hook).sort(), ["mine", "name", "webhook"], "a webhook destination: as before");
  assertEquals(rows(good).hook.webhook, "pasted");
  assertEquals(Object.keys(rows(discordStatus(c, { hook: "https://example.com/x" }, day, net)).hook).sort(), ["mine", "name", "webhook", "why"]);
  assertEquals(Object.keys(rows(good).plain).sort(), ["channel", "kind", "mine", "name", "token"], "a bot destination with no read settings has no read block");
  assertEquals(Object.keys(rows(good).support).sort(), ["channel", "kind", "mine", "name", "read", "token"]);
  assertEquals([rows(good).support.kind, rows(good).support.channel], ["bot", CH1230]);
  // A file with webhook destinations only has no bot_token key at all, whatever token is passed.
  assert(!("bot_token" in discordStatus(conn(), { team: HOOK_TEAM }, freshDiscordDay("d"), net, null, { token: TOKEN1230X, reads: {} })), "no bot destination, no bot_token");
  assert(!("bot_token" in discordStatus(conn(), { team: HOOK_TEAM }, freshDiscordDay("d"), net)), "and not with the parameter left out");
  // Read blocks, with no reading yet.
  const zero = { written: 0, dropped: 0, capped: 0, empty: 0, not_allowed: 0 };
  same1230(rows(good).support.read, { mode: "support", project: "Shop", per_author_hour: 5, daily_files: 500, reply_daily_cap: 3, replies_today: 2, since: null, ok: false, text_seen: false, reason: null, last_ok: null, retry_at: null, today: zero });
  same1230(rows(good).home.read, { mode: "butler", project: "Home", per_author_hour: 30, daily_files: 300, allow_from: 1, since: null, ok: false, text_seen: false, reason: null, last_ok: null, retry_at: null, today: zero });
  // With a reading: ok, the counts, the times. Keyed by CHANNEL: keyed by name it is not found.
  const rs: DiscordReadState = { ...freshReadState("support", now), last_ok: now.toISOString(), written: 4, dropped: 1, capped: 2, empty: 3, retry_at: "2026-09-27T10:05:00.000Z", authors: { [USER1230]: [1, 2] } };
  const ok = discordStatus(c, {}, day, net, null, { token: TOKEN1230X, reads: { [CH1230]: rs } });
  same1230(rows(ok).support.read, { mode: "support", project: "Shop", per_author_hour: 5, daily_files: 500, reply_daily_cap: 3, replies_today: 2, since: now.toISOString(), ok: true, text_seen: false, reason: null, last_ok: now.toISOString(), retry_at: "2026-09-27T10:05:00.000Z", today: { written: 4, dropped: 1, capped: 2, empty: 3, not_allowed: 0 } });
  assert(!JSON.stringify(ok).includes(USER1230), "no person's ID in the report");
  assertEquals(rows(discordStatus(c, {}, day, net, null, { token: TOKEN1230X, reads: { support: rs } })).support.read?.ok, false, "VALIDITY: keyed by name, the reading is not found");
  // A reading that is failing: not ok, the reason (any address in it withheld), the rest as it was.
  const failing = discordStatus(c, {}, day, net, null, { token: TOKEN1230X, reads: { [CH1230]: { ...rs, failing: "boom " + HOOK_TEAM } } });
  assertEquals([rows(failing).support.read?.ok, rows(failing).support.read?.reason], [false, "boom <address withheld>"]);
  assert(!JSON.stringify(failing).includes("://") && !JSON.stringify(failing).includes("aaaaaaaa"), JSON.stringify(failing));
  // A reading that has never succeeded is not ok even with no reason.
  assertEquals(rows(discordStatus(c, {}, day, net, null, { token: TOKEN1230X, reads: { [CH1230]: freshReadState("support", now) } })).support.read?.ok, false);
});

/* --- courier.ts: the token line, the loader, the words --- */
Deno.test("discord v12.30: courier.ts: the bot token's placeholder line is added as the last setting, byte for byte, verified, and never twice", () => {
  assertEquals(BOT_TOKEN_PLACEHOLDER, "PASTE-THE-DISCORD-BOT-TOKEN", "the same words as PROMPIT's DEPLOY panel");
  const text = '{\n  "alerts": "C:/x/alerts.jsonl",\n  "gotify_url": "http://127.0.0.1:1",\n  "gotify_token": "x",\n  "discord_webhooks": { "team": "PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-TEAM" }\n}\n';
  const line = `  "discord_bot_token": ${JSON.stringify(BOT_TOKEN_PLACEHOLDER)}`;
  const end = text.lastIndexOf("}");
  const body = text.slice(0, end).trimEnd();
  const out = withBotTokenPlaceholder(text);
  assertEquals(out, body + ",\n" + line + "\n" + text.slice(end), "the original kept byte for byte, one comma added, one line");
  assert(out !== null && out.startsWith(body), "the original text is a prefix");
  const parsed = JSON.parse(out);
  assertEquals(Object.keys(parsed), ["alerts", "gotify_url", "gotify_token", "discord_webhooks", "discord_bot_token"], "exactly one key added, and it is the last");
  assertEquals(parsed.discord_bot_token, BOT_TOKEN_PLACEHOLDER);
  assertEquals(canon1230({ ...parsed, discord_bot_token: undefined }), canon1230(JSON.parse(text)), "nothing else changed");
  // The file's own line ending; an empty object; braces nested at the end; trailing blanks.
  const crlf = withBotTokenPlaceholder(text.replace(/\n/g, "\r\n"));
  assertEquals(crlf, text.slice(0, end).trimEnd().replace(/\n/g, "\r\n") + ",\r\n" + line + "\r\n}\r\n");
  assertEquals(withBotTokenPlaceholder("{}"), `{\n${line}\n}`, "an empty object: no comma");
  assertEquals(JSON.parse(withBotTokenPlaceholder('{"a":{"b":1}}') ?? "null"), { a: { b: 1 }, discord_bot_token: BOT_TOKEN_PLACEHOLDER });
  assertEquals(withBotTokenPlaceholder('{"a":1}   \n\n'), '{"a":1,\n' + line + '\n}   \n\n');
  // Nothing is added when the key is there (in any form), or the text is not an object.
  for (const has of [{ discord_bot_token: BOT_TOKEN_PLACEHOLDER }, { discord_bot_token: TOKEN1230 }, { discord_bot_token: "" }, { discord_bot_token: null }]) assertEquals(withBotTokenPlaceholder(JSON.stringify(has)), null, JSON.stringify(has));
  for (const notObject of ["{ broken", "[]", "[1]", "null", "5", '"x"', "", '{"a":1} trailing']) assertEquals(withBotTokenPlaceholder(notObject), null, JSON.stringify(notObject));
  // VALIDITY: its own output is not given the line a second time.
  assertEquals(withBotTokenPlaceholder(out), null);
});

Deno.test("discord v12.30: courier.ts: the placeholder is written to courier.json once, and only when the file is what was read", () => {
  const dir = tmp1230();
  try {
    const p = `${dir}/courier.json`;
    const text = '{\n  "alerts": "C:/x/alerts.jsonl",\n  "gotify_token": "x"\n}\n';
    Deno.writeTextFileSync(p, text);
    assertEquals(placeBotTokenPlaceholder(p, text), { added: true, problem: null });
    assertEquals(Deno.readTextFileSync(p), withBotTokenPlaceholder(text));
    assertEquals(ls1230(dir), ["courier.json"], "no temp file left");
    const now1 = Deno.readTextFileSync(p);
    assertEquals(placeBotTokenPlaceholder(p, now1), { added: false, problem: null }, "a second call adds nothing");
    assertEquals(Deno.readTextFileSync(p), now1);
    assertEquals(placeBotTokenPlaceholder(p, text), { added: false, problem: null }, "even with the old text in hand");
    assertEquals(Deno.readTextFileSync(p).split("discord_bot_token").length - 1, 1, "one line, ever");
    // The operator saved the file between the read and the replace: it is left exactly as they saved it.
    const changed = text.replace('"x"', '"y"');
    Deno.writeTextFileSync(p, changed);
    assertEquals(placeBotTokenPlaceholder(p, text), { added: false, problem: null });
    assertEquals(Deno.readTextFileSync(p), changed, "untouched");
    // A file that does not parse is never touched, and is not reported as a problem here (the loader says so).
    Deno.writeTextFileSync(p, "{ broken");
    assertEquals(placeBotTokenPlaceholder(p, "{ broken"), { added: false, problem: null });
    assertEquals(Deno.readTextFileSync(p), "{ broken");
    // Something that is JSON but not an object cannot take the line: the problem says what to add by hand.
    Deno.writeTextFileSync(p, "[1]");
    const odd = placeBotTokenPlaceholder(p, "[1]");
    assert(!odd.added && odd.problem !== null && odd.problem.includes("discord_bot_token") && odd.problem.includes(BOT_TOKEN_PLACEHOLDER), JSON.stringify(odd));
    assertEquals(Deno.readTextFileSync(p), "[1]");
    assertEquals(ls1230(dir), ["courier.json"]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord v12.30: courier.ts: the bot token is read from courier.json's text and from the loader, and a placeholder or a broken file is no token", () => {
  assertEquals(botTokenFromText(JSON.stringify({ discord_bot_token: BOT_TOKEN_PLACEHOLDER })), "");
  assertEquals(botTokenFromText(JSON.stringify({ discord_bot_token: "paste-it-here" })), "", "a placeholder in any case");
  assertEquals(botTokenFromText(JSON.stringify({ discord_bot_token: " " + TOKEN1230 + " " })), TOKEN1230, "trimmed");
  assertEquals([botTokenFromText("{}"), botTokenFromText("null"), botTokenFromText("[]"), botTokenFromText(JSON.stringify({ discord_bot_token: "" }))], ["", "", "", ""]);
  assertEquals(botTokenFromText("{ broken"), null, "a file that does not parse: null, so the caller keeps the last good one");
  const dir = tmp1230();
  try {
    const p = `${dir}/courier.json`;
    const base = { alerts: "C:/x/alerts.jsonl", gotify_url: "http://127.0.0.1:1", gotify_token: "x" };
    Deno.writeTextFileSync(p, JSON.stringify({ ...base, discord_bot_token: TOKEN1230X }));
    assertEquals(loadConfig(p).discord_bot_token, TOKEN1230X);
    Deno.writeTextFileSync(p, JSON.stringify({ ...base, discord_bot_token: BOT_TOKEN_PLACEHOLDER }));
    assertEquals(loadConfig(p).discord_bot_token, "", "the placeholder is no token");
    Deno.writeTextFileSync(p, JSON.stringify(base));
    assertEquals(loadConfig(p).discord_bot_token, "", "absent is no token");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord v12.30: courier.ts: the support alerts the server raises have their own words on the phone, in the words of no unknown kind", () => {
  const alert = (kind: string) => ({ seq: 1, ts: "2026-09-27T10:00:00Z", project: "Shop", kind, severity: "warn" as const, detail: "SECRET-DETAIL-1230", audit_head: "", prev: "" });
  for (const kind of ["support-escalated", "support-cap", "support-queue-full", "support-refused"]) {
    const m = formatMessage(alert(kind), false, now);
    assert(m.title.endsWith(" in Shop") && !m.title.startsWith(kind), `${kind}: ${m.title}`);
    assert(!/does not know yet/.test(m.message), `${kind} reads as a kind this courier does not know: ${m.message}`);
    assert(!m.message.includes("SECRET-DETAIL-1230"), "the detail stays off the channel by default");
    assert(kindLabel(kind) !== kind, `${kind} has a short name for the daily summary`);
  }
  // VALIDITY: a kind with no entry does read as unknown, and is its own label.
  const unknown = formatMessage(alert("support-bogus"), false, now);
  assert(unknown.title.startsWith("support-bogus alert") && /does not know yet/.test(unknown.message) && kindLabel("support-bogus") === "support-bogus", JSON.stringify(unknown));
});

/* --- discordPass: reading, replying and paging, end to end on a temp folder --- */
const cfg1230 = (token = TOKEN1230): CourierConfig => ({ alerts: "x", gotify_url: "http://127.0.0.1:1", gotify_token: "t", poll_seconds: 15, heartbeat_minutes: 30, digest_hour: null, include_detail: false, routes: [], discord_webhooks: {}, discord_bot_token: token });
const state1230 = (): CourierState => ({ last_seq: 0, last_hash: null, last_heartbeat: null, silent_since: null, last_digest_day: null, counts: {} });
function writeConn1230(cpath: string, inbox: string, over: { enabled?: boolean; supportName?: string; butler?: boolean } = {}): void {
  const destinations: unknown[] = [{ name: over.supportName ?? "support", kind: "bot", channel: CH1230, read: { mode: "support", project: "Shop" } }];
  if (over.butler !== false) destinations.push({ name: "home", kind: "bot", channel: CH1230B, read: { mode: "butler", project: "Home", inbox, allow_from: [USER1230] } });
  Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: over.enabled !== false, destinations, mine_daily_cap: 3 }, routes: [] }));
}
/** A Discord that keeps messages per channel and answers like the real one: only what is after the cursor, newest first.
 *  v12.39: and a channel's own answer, whose last_message_id is the newest message that exists at `at` (a message whose ID
 *  is later than `at` has not been written yet), or null. */
interface Api1230 { call: DiscordBotCall; calls: BotRec1230[]; msgs: Record<string, Record<string, unknown>[]>; fail: DiscordBotAnswer | null; at: number }
function discordApi1230(initial: Record<string, Record<string, unknown>[]>): Api1230 {
  const api: Api1230 = {
    calls: [], msgs: initial, fail: null, at: now.getTime(),
    call: (method, path, token, body) => {
      api.calls.push({ method, path, token, body });
      const ch = method === "GET" ? /^\/channels\/(\d+)$/.exec(path) : null;
      if (ch) {
        if (api.fail) return Promise.resolve(api.fail);
        const there = (api.msgs[ch[1]] ?? []).map((x) => String(x.id)).filter((id) => !snowflakeAfter(id, snowflakeAt(api.at)));
        const last = there.reduce<string | null>((n, id) => (n === null || snowflakeAfter(id, n) ? id : n), null);
        return Promise.resolve({ status: 200, body: { id: ch[1], type: 0, last_message_id: last } });
      }
      const m = /^\/channels\/(\d+)\/messages(?:\?after=(\d+)&limit=(\d+))?$/.exec(path);
      if (!m) return Promise.resolve({ status: 404, body: null });
      if (method === "POST") return Promise.resolve({ status: 200, body: { id: "555" } });
      if (api.fail) return Promise.resolve(api.fail);
      const list = (api.msgs[m[1]] ?? []).filter((x) => snowflakeAfter(String(x.id), m[2] ?? "0")).sort((x, y) => snowflakeAfter(String(x.id), String(y.id)) ? -1 : 1);
      return Promise.resolve({ status: 200, body: list });
    },
  };
  return api;
}
const getsFor1230 = (api: { calls: BotRec1230[] }, channel: string) => api.calls.filter((c) => c.method === "GET" && c.path.startsWith(`/channels/${channel}/`));

Deno.test("discord v12.30: courier.ts: a pass reads a support channel into support-in/ and a butler channel into its inbox, posts an approved reply, and keeps a cursor per channel", async () => {
  const root = tmp1230(); const inbox = `${root}/proj/inbox/discord`; const cpath = `${root}/connectors.json`;
  try {
    writeConn1230(cpath, inbox);
    const stranger = { id: USER1230B, username: "mallory" };
    const api = discordApi1230({ [CH1230]: [msg1230(1)], [CH1230B]: [msg1230(2, { content: "for the butler" }), msg1230(3, { author: stranger, content: "let me in" })] });
    const { post, calls: hookCalls } = recorder();
    const a = await discordPass(cfg1230(), cpath, state1230(), now, post, undefined, () => true, api.call);
    // The support message is in the courier's own folder, the butler's in the project's inbox.
    assertEquals(ls1230(`${root}/${SUPPORT_IN_DIR}`), [`${sf1230(1)}.json`]);
    assertEquals(JSON.parse(Deno.readTextFileSync(`${root}/${SUPPORT_IN_DIR}/${sf1230(1)}.json`)).mode, "support");
    assertEquals(ls1230(inbox), [`${sf1230(2)}.json`], "the stranger is not in the inbox");
    assertEquals(JSON.parse(Deno.readTextFileSync(`${inbox}/${sf1230(2)}.json`)).text, "for the butler");
    // The first read asked from now, and the cursors are by channel ID. v12.39: "now" is Discord's: the channel was asked
    // where it stands first, and it held no message yet, so the read asks after 0.
    assertEquals(api.calls.filter((c) => c.path === `/channels/${CH1230}`).map((c) => c.method), ["GET"], "placed once, by the channel's own answer");
    assertEquals(getsFor1230(api, CH1230)[0].path, `/channels/${CH1230}/messages?after=0&limit=100`);
    assertEquals(Object.keys(a.state.discord_read ?? {}).sort(), [CH1230, CH1230B]);
    assertEquals([a.state.discord_read![CH1230].after, a.state.discord_read![CH1230B].after, a.state.discord_read![CH1230].dest], [sf1230(1), sf1230(3), "support"]);
    // The report: both channels read fine; the butler's counts include the stranger as dropped.
    type Row = { name: string; read: { ok: boolean; reason: string | null; today: Record<string, number> } };
    const rows = Object.fromEntries((a.status.destinations as Row[]).map((d) => [d.name, d]));
    assertEquals([rows.support.read.ok, rows.support.read.reason, rows.support.read.today.written], [true, null, 1]);
    assertEquals([rows.home.read.ok, rows.home.read.today.written, rows.home.read.today.dropped], [true, 1, 1]);
    assert(!JSON.stringify(a.status).includes("://") && !JSON.stringify(a.status).includes(TOKEN1230.slice(0, 20)), "no address, no token in the report");
    // The phone hears of the butler's new message (by name only), and not of a support one.
    assertEquals(a.messages.map((m) => [m.title, m.priority]), [["Discord: 1 new for Home", 3]], "one page, for the butler only");
    assert(a.messages[0].message.includes(sf1230(2)) && !a.messages[0].message.includes("let me in") && !a.messages[0].message.includes(sf1230(3)), "it names the new message, and nothing of the stranger: " + a.messages[0].message);
    assertEquals(hookCalls.length, 0);
    // A reply PROMPIT filed is posted, receipted, counted, and not paged.
    Deno.mkdirSync(`${root}/${SUPPORT_OUT_DIR}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${root}/${SUPPORT_OUT_DIR}/approved/r1.json`, replyJson1230({ reply_to: sf1230(1), text: "thanks for asking" }));
    const b = await discordPass(cfg1230(), cpath, a.state, now, post, undefined, () => true, api.call);
    const posts = api.calls.filter((c) => c.method === "POST");
    assertEquals(posts.length, 1);
    assertEquals(posts[0].path, `/channels/${CH1230}/messages`);
    same1230(posts[0].body, { content: "thanks for asking", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS, message_reference: { message_id: sf1230(1), fail_if_not_exists: false } });
    assertEquals(JSON.parse(Deno.readTextFileSync(`${root}/${SUPPORT_OUT_DIR}/sent/r1.json`)).courier.outcome, "sent");
    assertEquals(ls1230(`${root}/${SUPPORT_OUT_DIR}/approved`), []);
    assertEquals([b.state.discord?.support, b.messages], [{ support: 1 }, []], "counted; a sent reply is not paged");
    assertEquals((b.status.destinations as { name: string; read: { replies_today: number } }[]).find((d) => d.name === "support")?.read.replies_today, 1);
    assertEquals(getsFor1230(api, CH1230).at(-1)?.path, `/channels/${CH1230}/messages?after=${sf1230(1)}&limit=100`, "the next read resumes at the cursor");
    // Renamed destination: the same channel, so it resumes where it was.
    writeConn1230(cpath, inbox, { supportName: "help" });
    const c = await discordPass(cfg1230(), cpath, b.state, now, post, undefined, () => true, api.call);
    assertEquals([c.state.discord_read![CH1230].dest, c.state.discord_read![CH1230].after], ["help", sf1230(1)]);
    // Switched off: nothing is read and no cursor is kept.
    const before = api.calls.length;
    writeConn1230(cpath, inbox, { enabled: false });
    const d = await discordPass(cfg1230(), cpath, c.state, now, post, undefined, () => true, api.call);
    assertEquals([d.state.discord_read, api.calls.length, d.status.enabled], [{}, before, false]);
    // Switched on again later: from THAT moment, never from the older history. v12.39: that moment is the channel's newest
    // message then (the one already read), as Discord numbers it, not this machine's clock.
    writeConn1230(cpath, inbox);
    const later = new Date(now.getTime() + 2 * 3_600_000);
    api.at = later.getTime();
    const e = await discordPass(cfg1230(), cpath, d.state, later, post, undefined, () => true, api.call);
    assertEquals(getsFor1230(api, CH1230).at(-1)?.path, `/channels/${CH1230}/messages?after=${sf1230(1)}&limit=100`);
    assertEquals(e.state.discord_read![CH1230].after, sf1230(1));
    assertEquals(ls1230(`${root}/${SUPPORT_IN_DIR}`), [`${sf1230(1)}.json`], "nothing older is read again");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: courier.ts: a butler inbox the courier may not write is reported as needing a restart, and its channel is not read", async () => {
  const root = tmp1230(); const inbox = `${root}/proj/inbox/discord`; const cpath = `${root}/connectors.json`;
  try {
    writeConn1230(cpath, inbox);
    const api = discordApi1230({ [CH1230]: [msg1230(1)], [CH1230B]: [msg1230(2)] });
    const refuse = (d: Deno.PermissionDescriptor) => !((d.name === "read" || d.name === "write") && String((d as { path?: unknown }).path ?? "").replaceAll("\\", "/").startsWith(inbox));
    const a = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, refuse, api.call);
    assertEquals(a.status.unreadable, ["Home (inbox/discord)"]);
    assertEquals([a.status.restart_needed, a.status.permitted_net], [true, true]);
    assertEquals(getsFor1230(api, CH1230B).length, 0, "the butler's channel is not read");
    assertEquals(getsFor1230(api, CH1230).length, 1, "the support channel is");
    assertEquals(ls1230(inbox), [], "nothing written to the refused inbox");
    assertEquals(a.state.discord_read![CH1230B].after, snowflakeAt(now.getTime()), "its cursor is kept as it was, to resume");
    assertEquals(ls1230(`${root}/${SUPPORT_IN_DIR}`), [`${sf1230(1)}.json`]);
    // VALIDITY: with the grant, the same inbox is written and nothing is reported.
    const b = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, () => true, api.call);
    assertEquals([b.status.unreadable, b.status.restart_needed, ls1230(inbox)], [[], false, [`${sf1230(2)}.json`]]);
    // A courier that may not reach discord.com asks nothing of Discord, and keeps every cursor.
    const calls0 = api.calls.length;
    const noNet = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, (d) => d.name !== "net", api.call);
    assertEquals([api.calls.length, Object.keys(noNet.state.discord_read ?? {}).sort(), noNet.status.restart_needed], [calls0, [CH1230, CH1230B], true]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: courier.ts: a read that fails is paged once, not every poll, and a recovery is said once", async () => {
  const root = tmp1230(); const cpath = `${root}/connectors.json`;
  try {
    writeConn1230(cpath, "", { butler: false });
    const api = discordApi1230({ [CH1230]: [] });
    const pass = (st: CourierState) => discordPass(cfg1230(TOKEN1230X), cpath, st, now, recorder().post, undefined, () => true, api.call);
    const cannot = (ms: { title: string }[]) => ms.filter((m) => m.title.startsWith("Discord: cannot read"));
    api.fail = { status: 401, body: { code: 0 } };
    const a = await pass(state1230());
    assertEquals(cannot(a.messages).length, 1, "paged");
    assertEquals([a.messages[0].title, a.messages[0].priority], ["Discord: cannot read support", 6]);
    assert(/bot token/.test(a.messages[0].message) && a.messages[0].message.includes("Shop") && !leaks1230(a.messages[0].message, TOKEN1230X), a.messages[0].message);
    const row = (a.status.destinations as { read: { ok: boolean; reason: string } }[])[0].read;
    assert(!row.ok && /bot token/.test(row.reason), JSON.stringify(row));
    // The same failure on the next polls: no new page.
    const b = await pass(a.state);
    assertEquals(b.messages, [], "not again while it stays the same");
    // A different reason is news.
    api.fail = { status: 404, body: { code: 10003 } };
    const c = await pass(b.state);
    assertEquals(cannot(c.messages).length, 1, "a new reason pages again");
    assert(/no channel with this ID/.test(c.messages[0].message), c.messages[0].message);
    // Recovered: said once, then quiet.
    api.fail = null;
    const d = await pass(c.state);
    assertEquals(d.messages.map((m) => [m.title, m.priority]), [["Discord: reading support again", 3]]);
    assertEquals(d.state.discord_read![CH1230].failing, null);
    const e = await pass(d.state);
    assertEquals(e.messages, [], "nothing more to say");
    // And failing again after a recovery is news again.
    api.fail = { status: 401, body: { code: 0 } };
    assertEquals(cannot((await pass(e.state)).messages).length, 1);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.30: a support reply's claim carries the time it was made, not its request file's age", async () => {
  // As the v12.29 sweep did for messages: a rename keeps the file's own time, so a claim made now would
  // look as old as the reply and a second courier could take a live claim for a dead one.
  const { root, dir, approved } = supOut1230();
  try {
    Deno.writeTextFileSync(`${approved}/m.json`, replyJson1230());
    const hourAgo = new Date(now.getTime() - 3_600_000);
    Deno.utimeSync(`${approved}/m.json`, hourAgo, hourAgo);
    let claimAge = -1;
    const call: DiscordBotCall = () => {
      claimAge = now.getTime() - Deno.statSync(`${approved}/m.json.sending`).mtime!.getTime();
      return Promise.resolve({ status: 200, body: { id: "1" } });
    };
    const r = await deliverSupportReplies(dir, supConn1230(), TOKEN1230, day1230(), now, call);
    assertEquals(r.sent, ["m.json"], "VALIDITY: it was posted, so the claim was looked at while posting");
    assert(claimAge >= 0 && claimAge < 60_000, "the claim is stamped when it is made, not aged as the reply: " + claimAge);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* --- Two tests that FAIL on the code as it stands, kept apart from the rest on purpose. Each is a
 * finding from reading the v12.30 source, not a broken test: the reasoning is in the comment above it. --- */

// Found while v12.30 was built (this test failed first): discordPass filled `reads` only for a usable
// connectors.json and then saved it whatever happened, so ONE poll with a file that would not parse (a
// hand edit, a scanner holding it) dropped every cursor; reading restarted at "now" and a question asked
// in between was never read. The cursors are now kept through such a poll. A file that is absent, or
// Discord switched off, is reading switched off, and starts fresh.
Deno.test("discord v12.30: a question asked while connectors.json could not be parsed is still read once it can be", async () => {
  const root = tmp1230(); const inbox = `${root}/proj/inbox/discord`; const cpath = `${root}/connectors.json`;
  try {
    writeConn1230(cpath, inbox, { butler: false });
    const api = discordApi1230({ [CH1230]: [msg1230(1)] });
    // v12.39: the fake Discord's time follows each pass, so a channel placed again after a lost cursor is placed where the real
    // one would put it: after the message asked meanwhile (with a fake stuck at the first pass, that message "did not exist
    // yet", and this test passed with every cursor dropped: the v12.30 break "one bad connectors.json drops every cursor").
    const pass = (st: CourierState, at: Date) => { api.at = at.getTime(); return discordPass(cfg1230(), cpath, st, at, recorder().post, undefined, () => true, api.call); };
    const a = await pass(state1230(), now);
    assertEquals(ls1230(`${root}/${SUPPORT_IN_DIR}`), [`${sf1230(1)}.json`], "VALIDITY: the first message is read");
    // One poll with a connectors.json that does not parse, and a question arrives half a minute in.
    Deno.writeTextFileSync(cpath, "{ broken");
    const duringId = (BigInt(snowflakeAt(now.getTime() + 30_000)) + 1n).toString();
    api.msgs[CH1230].push({ ...msg1230(2, { content: "asked during the outage" }), id: duringId });
    const b = await pass(a.state, new Date(now.getTime() + 60_000));
    assert(b.messages.some((m) => /not usable/.test(m.title)), "VALIDITY: that poll saw the broken file");
    // The file is good again two minutes in.
    writeConn1230(cpath, inbox, { butler: false });
    const c = await pass(b.state, new Date(now.getTime() + 120_000));
    assert(exists(`${root}/${SUPPORT_IN_DIR}/${duringId}.json`), "the question asked during the outage was never read; cursors after the broken poll: " + JSON.stringify(Object.keys(b.state.discord_read ?? {})) + ", after recovery: " + JSON.stringify(c.state.discord_read?.[CH1230]?.after));
  } finally { Deno.removeSync(root, { recursive: true }); }
});

// Found while v12.30 was built (this test failed first): deliverSupportReplies did not clear an expired
// retry_at as deliverDiscord does, so with no project routed the report kept showing a wait long past.
// Cosmetic (every check on it is "> now"), and cleared now.
Deno.test("discord v12.30: a support pass clears a retry_at whose wait is over, as the message pass does", async () => {
  const { root, dir } = supOut1230();
  const o = outboxDir();
  try {
    const dayIn: DiscordDay = { ...day1230(), retry_at: new Date(now.getTime() - 1000).toISOString() };
    const m = await deliverDiscord(routeOf1230(o.outbox), botConn1230(), {}, dayIn, now, recorder().post, { token: TOKEN1230, call: botRec1230().call });
    assertEquals(m.day.retry_at, null, "VALIDITY: the message pass clears an expired retry_at");
    const s = await deliverSupportReplies(dir, supConn1230(), TOKEN1230, dayIn, now, botRec1230().call);
    assertEquals(s.day.retry_at, null, "the support pass leaves the expired retry_at in the report");
  } finally { Deno.removeSync(root, { recursive: true }); Deno.removeSync(o.root, { recursive: true }); }
});

/* --- v12.31: what proves each Discord step in PROMPIT's guide --- */

Deno.test("discord v12.31: a test says which way it went, so a webhook test never counts for the bot", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "discord1231t_" }).replaceAll("\\", "/");
  const path = `${dir}/discord-test.json`;
  const ask = (to: string) => Deno.writeTextFileSync(path, JSON.stringify({ to, requested_at: now.toISOString(), id: "ab12cd34" }));
  try {
    const hook = recorder(), bot = botRec1230();
    ask("team");
    const b = await discordTestPass(path, botConn1230(), {}, freshDiscordDay(), now, true, hook.post, { token: TOKEN1230X, call: bot.call });
    assertEquals([b.test?.outcome, b.test?.via], ["sent", "bot"]);
    ask("hook");
    const w = await discordTestPass(path, botConn1230(), { hook: HOOK_TEAM }, freshDiscordDay(), now, true, hook.post, { token: "", call: bot.call });
    assertEquals([w.test?.outcome, w.test?.via], ["sent", "webhook"]);
    ask("team");
    const n = await discordTestPass(path, botConn1230(), {}, freshDiscordDay(), now, true, hook.post, { token: "", call: bot.call });
    assertEquals([n.test?.outcome, n.test?.via], ["failed", "bot"], "a refused bot test still says it was for the bot");
    ask("ghost");
    const g = await discordTestPass(path, botConn1230(), {}, freshDiscordDay(), now, true, hook.post, { token: TOKEN1230X, call: bot.call });
    assertEquals([g.test?.outcome, g.test?.via], ["failed", undefined], "not a destination: no way at all");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord v12.31: the courier says when it has read a message WITH its text, the one proof Message Content Intent is on", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { per_author_hour: 50 });
    const empty = await readOnce1230(dest, dir, []);
    assertEquals([empty.rs.failing, empty.rs.last_ok !== null, !!empty.rs.text_seen], [null, true, false], "an empty channel reads fine and proves nothing about the text");
    const file = await readOnce1230(dest, dir, [msg1230(1, { content: "", attachments: [{ filename: "a.png" }] })], empty.rs);
    assertEquals([file.written.length, !!file.rs.text_seen], [1, false], "an attachment alone is not text");
    const text = await readOnce1230(dest, dir, [msg1230(2)], file.rs);
    assertEquals(text.rs.text_seen, true);
    const later = await readOnce1230(dest, dir, [], text.rs);
    assertEquals(later.rs.text_seen, true, "kept: it is a fact about the bot, not about today");
    const net = { net: true, unreadable: [] as string[] };
    const c: ConnectorsFile = { discord: { enabled: true, mine_daily_cap: 2, destinations: [dest] }, routes: [] };
    const st = discordStatus(c, {}, freshDiscordDay("2026-09-27"), net, null, { token: TOKEN1230X, reads: { [CH1230]: later.rs } });
    const row = (st.destinations as { name: string; read?: Record<string, unknown> }[]).find((x) => x.name === "support")!;
    assertEquals([row.read?.ok, row.read?.text_seen], [true, true], "in the report PROMPIT reads");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* --- v12.33: the bug sweep and security audit of 3 October 2026, the courier's side --- */

const TOKEN1233B = btoa("987654321098765432").replace(/=+$/, "") + ".GhJk3L.xYz9_Qw8-ErTy7UiOp5AsDfGhJkLzXcVb";

Deno.test("discord v12.33: what proves the intent is judged before who wrote it; a person not under Who may write is counted", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const dest = readDest1230("butler", dir);   // allow_from: [USER1230]
    const stranger = { id: "333333333333333333", username: "bob" };
    const r = await readOnce1230(dest, dir, [msg1230(1, { author: stranger })]);
    assertEquals([r.written.length, !!r.rs.text_seen, r.rs.not_allowed, r.rs.failing], [0, true, 1, null],
      "nothing reaches the butler, the text still proves the intent, and the drop is counted");
    // With the intent OFF, a stranger's empty message is evidence too: it no longer hides INTENT_OFF.
    const off = await readOnce1230(dest, dir, [msg1230(2, { author: stranger, content: "" })]);
    assertEquals([off.rs.failing, !!off.rs.text_seen], [INTENT_OFF, false], "Discord withholding text is said, whoever wrote it");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.33: a message the app may read without the intent proves nothing about it", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const dest = readDest1230("support", dir);
    const cases: [string, Record<string, unknown>][] = [
      ["a bot is mentioned", { mentions: [{ id: "444444444444444444", bot: true }] }],
      ["a role is mentioned", { mention_roles: ["555555555555555555"] }],
      ["everyone is mentioned", { mention_everyone: true }],
      ["a reply", { message_reference: { message_id: "666666666666666666" } }],
    ];
    let k = 10;
    for (const [what, over] of cases) {
      const r = await readOnce1230(dest, dir, [msg1230(k++, over)]);
      assertEquals([r.written.length, !!r.rs.text_seen], [1, false], what + ": read and kept, but no proof");
    }
    // Nor does one clear INTENT_OFF while the plain messages beside it arrive empty.
    const mixed = await readOnce1230(dest, dir, [msg1230(20, { content: "" }), msg1230(21, { mentions: [{ id: "444444444444444444", bot: true }] })]);
    assertEquals(mixed.rs.failing, INTENT_OFF, "the mention is not evidence the intent is on");
    // A sticker or a forward proves neither way.
    const sticker = await readOnce1230(dest, dir, [msg1230(30, { content: "", sticker_items: [{ id: "1" }] })], mixed.rs);
    assertEquals(sticker.rs.failing, INTENT_OFF, "a sticker does not clear it either");
    const plain = await readOnce1230(dest, dir, [msg1230(31)], sticker.rs);
    assertEquals([plain.rs.failing, plain.rs.text_seen], [null, true], "VALIDITY: a plain message with text proves it and clears it");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.33: a new bot's token starts unproven; the bot ID is the token's public first part", async () => {
  assertEquals(botIdOf(TOKEN1230X), "1234567890123456789");
  assertEquals(botIdOf(TOKEN1233B), "987654321098765432");
  assertEquals([botIdOf(TOKEN1230), botIdOf(""), botIdOf("not a token")], [null, null, null], "no ID when the first part is not one");
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const dest = readDest1230("support", dir);
    const a = await readOnce1230(dest, dir, [msg1230(1)], undefined, now, TOKEN1230X);
    assertEquals([a.rs.text_seen, a.rs.bot_id], [true, "1234567890123456789"]);
    const same = await readOnce1230(dest, dir, [], a.rs, now, TOKEN1230X);
    assertEquals(same.rs.text_seen, true, "VALIDITY: the same bot keeps its proof");
    const b = await readOnce1230(dest, dir, [], a.rs, now, TOKEN1233B);
    assertEquals([b.rs.text_seen, b.rs.bot_id], [false, "987654321098765432"], "another bot has proven nothing");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.33: a test through the bot names the channel it went to", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "discord1233t_" }).replaceAll("\\", "/");
  const path = `${dir}/discord-test.json`;
  try {
    Deno.writeTextFileSync(path, JSON.stringify({ to: "team", requested_at: now.toISOString(), id: "ab12cd34" }));
    const bot = botRec1230();
    const r = await discordTestPass(path, botConn1230(), {}, freshDiscordDay(), now, true, recorder().post, { token: TOKEN1230X, call: bot.call });
    const row = botConn1230().discord.destinations.find((x) => x.name === "team")!;
    assertEquals([r.test?.via, r.test?.channel], ["bot", row.channel]);
    Deno.writeTextFileSync(path, JSON.stringify({ to: "hook", requested_at: now.toISOString(), id: "ab12cd35" }));
    const w = await discordTestPass(path, botConn1230(), { hook: HOOK_TEAM }, freshDiscordDay(), now, true, recorder().post, { token: "", call: bot.call });
    assertEquals([w.test?.via, w.test?.channel], ["webhook", undefined], "a webhook has no channel ID here");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord v12.33: one message gets one automatic reply, ever; the operator's own answer still goes", async () => {
  const { root, dir, approved } = supOut1230();
  try {
    Deno.writeTextFileSync(`${approved}/a.json`, replyJson1230({ text: "first" }));
    const bot = botRec1230();
    const one = await deliverSupportReplies(dir, supConn1230(5), TOKEN1230, day1230(), now, bot.call);
    assertEquals([one.sent, one.day.auto_done], [["a.json"], [REPLY1230]]);
    // PROMPIT files the same automatic reply again (a queue it could not save).
    Deno.writeTextFileSync(`${approved}/a.json`, replyJson1230({ text: "first" }));
    const two = await deliverSupportReplies(dir, supConn1230(5), TOKEN1230, one.day, now, bot.call);
    assertEquals([two.sent, bot.calls.length], [[], 1], "not posted twice");
    const receipt = JSON.parse(Deno.readTextFileSync(`${dir}/failed/a.json`));
    assertEquals(receipt.courier.outcome, "duplicate");
    // The next day still remembers it.
    const tomorrow = new Date(now.getTime() + 86_400_000);
    Deno.writeTextFileSync(`${approved}/a.json`, replyJson1230({ text: "first" }));
    const three = await deliverSupportReplies(dir, supConn1230(5), TOKEN1230, two.day, tomorrow, bot.call);
    assertEquals([three.sent, bot.calls.length], [[], 1], "kept across days");
    // An operator's answer to that message is not an automatic reply.
    Deno.writeTextFileSync(`${approved}/b.json`, replyJson1230({ text: "from a person", decided_by: "operator" }));
    const op = await deliverSupportReplies(dir, supConn1230(5), TOKEN1230, three.day, tomorrow, bot.call);
    assertEquals(op.sent, ["b.json"], "VALIDITY: a person may still answer");
    assert(![...Deno.readDirSync(`${dir}/sent`), ...Deno.readDirSync(`${dir}/failed`)].some((e) => e.name.endsWith(".tmp")), "receipts land whole, no temp file left");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.33: a support channel cannot be marked Mine; a nickname like constructor still has a cap", async () => {
  const c = supConn1230();
  const raw = JSON.parse(JSON.stringify(c));
  raw.discord.destinations[0].mine = true;
  const parsed = parseConnectorsFile(JSON.stringify(raw));
  assert("error" in parsed && /support channel/.test(parsed.error), JSON.stringify(parsed));
  assert(!("error" in parseConnectorsFile(JSON.stringify(c))), "VALIDITY: the same file without Mine is fine");
  const { root, dir, approved } = supOut1230();
  try {
    const conn = supConn1230(1);
    conn.discord.destinations[0].name = "constructor";
    Deno.writeTextFileSync(`${approved}/a.json`, replyJson1230({ to: "constructor", reply_to: "700000000000000001" }));
    Deno.writeTextFileSync(`${approved}/b.json`, replyJson1230({ to: "constructor", reply_to: "700000000000000002" }));
    const r = await deliverSupportReplies(dir, conn, TOKEN1230, freshDiscordDay("2026-09-27"), now, botRec1230().call);
    assertEquals([r.sent.length, r.failed.length], [1, 1], "the cap of 1 holds for a nickname an object already has");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.33: invisible format characters never reach a file", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const dest = readDest1230("support", dir);
    const hidden = "ask‮this​⁦ now\u{E0041}\u{E0042}";
    const r = await readOnce1230(dest, dir, [msg1230(1, { content: hidden, author: { id: USER1230, username: "al​ice" } })]);
    const f = JSON.parse(Deno.readTextFileSync(`${dir}/${r.written[0]}.json`));
    assertEquals([f.text, f.author_name], ["askthis now", "alice"]);
    const emoji = await readOnce1230(dest, dir, [msg1230(2, { content: "family \u{1F468}‍\u{1F469}" })], r.rs);
    assertEquals(JSON.parse(Deno.readTextFileSync(`${dir}/${emoji.written[0]}.json`)).text, "family \u{1F468}‍\u{1F469}", "VALIDITY: the joiner in an emoji stays");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* --- v12.34: a support channel answered in private (direct messages) ---
 * Offline: the bot's network is the recording stand-in, never discord.com. */
import { DM_ACK_TEXT, DM_QUIET_MS, dmClosedNote } from "./discord.ts";

const DM1234 = "523456789012345678";
const DM1234B = "623456789012345678";
/** A stand-in Discord for a private support channel: the public channel's messages, each person's
 *  conversation, and what opening one, posting and taking down answer. Every call is recorded. */
function privBot1234(o: { pub?: unknown[]; dm?: Record<string, unknown[]>; open?: (author: string) => DiscordBotAnswer; post?: (path: string, body: unknown) => DiscordBotAnswer; del?: () => DiscordBotAnswer } = {}) {
  return botRec1230((rec) => {
    if (rec.method === "GET" && rec.path.startsWith(`/channels/${CH1230}/messages`)) return { status: 200, body: o.pub ?? [] };
    if (rec.method === "GET") return { status: 200, body: (o.dm ?? {})[rec.path.split("/")[2]] ?? [] };
    if (rec.method === "POST" && rec.path === "/users/@me/channels") {
      const a = String((rec.body as Record<string, unknown>).recipient_id);
      return o.open ? o.open(a) : { status: 200, body: { id: a === USER1230 ? DM1234 : DM1234B, type: 1 } };
    }
    if (rec.method === "POST") return o.post ? o.post(rec.path, rec.body) : { status: 200, body: { id: sf1230(900) } };
    if (rec.method === "DELETE") return o.del ? o.del() : { status: 204, body: null };
    return { status: 400, body: null };
  });
}
const route1234 = (calls: { method: string; path: string }[]) => calls.map((c) => c.method + " " + c.path.split("?")[0]);

Deno.test("discord v12.34: connectors.json - answered in private is a support channel's setting, and only there", () => {
  const file = (read: Record<string, unknown>) => JSON.stringify({ discord: { enabled: true, mine_daily_cap: 5, destinations: [{ name: "support", kind: "bot", channel: CH1230, read }] }, routes: [] });
  const sup = parseConnectorsFile(file({ mode: "support", project: "Shop", private: true }));
  assert(!("error" in sup), JSON.stringify(sup));
  assertEquals(sup.discord.destinations[0].read!.private, true);
  const no = parseConnectorsFile(file({ mode: "support", project: "Shop" }));
  assert(!("error" in no) && !("private" in no.discord.destinations[0].read!), "no key when it is not");
  const odd = parseConnectorsFile(file({ mode: "support", project: "Shop", private: "yes" }));
  assert(!("error" in odd) && !("private" in odd.discord.destinations[0].read!), "only true is true");
  const butler = parseConnectorsFile(file({ mode: "butler", project: "Home", inbox: "C:/h/inbox/discord", allow_from: [USER1230], private: true }));
  assert(!("error" in butler) && !("private" in butler.discord.destinations[0].read!), "a butler channel is never answered in private");
});

Deno.test("discord v12.34: a question in a private channel opens a conversation, is said received there, is taken, and comes down from the channel", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { private: true });
    const rs0 = freshReadState("support", now);
    const bot = privBot1234({ pub: [msg1230(1, { content: "How do I install?" })] });
    const r = await readChannel(dest, TOKEN1230, rs0, now, dir, bot.call);
    assertEquals(bot.calls.map((c) => c.method + " " + c.path), [
      `GET /channels/${CH1230}/messages?after=${rs0.after}&limit=100`,
      "POST /users/@me/channels",
      `POST /channels/${DM1234}/messages`,
      `DELETE /channels/${CH1230}/messages/${sf1230(1)}`,
      `GET /channels/${DM1234}/messages?after=${sf1230(900)}&limit=100`,
    ], "open, say it was received, take it, take it down, read the conversation");
    same1230(bot.calls[1].body, { recipient_id: USER1230 });
    same1230(bot.calls[2].body, { content: DM_ACK_TEXT, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    assertEquals(r.written, [sf1230(1)]);
    const f = JSON.parse(Deno.readTextFileSync(`${dir}/${sf1230(1)}.json`));
    assertEquals([f.private, f.via, f.channel_id, f.text, f.destination], [true, "channel", CH1230, "How do I install?", "support"]);
    same1230(r.rs.asked, { [sf1230(1)]: { a: USER1230, dm: false, t: now.getTime() } });
    same1230(r.rs.dms, { [USER1230]: { ch: DM1234, after: sf1230(900), last: now.getTime() } });
    assertEquals([r.rs.to_delete, r.rs.delete_problem], [[], null]);
    assertEquals(rs0.dms, undefined, "the state handed in is not changed");
    // A second question from the same person: no second opening, no second "received".
    const bot2 = privBot1234({ pub: [msg1230(2, { content: "And then?" })] });
    const r2 = await readChannel(dest, TOKEN1230, r.rs, new Date(now.getTime() + 60_000), dir, bot2.call);
    assertEquals(route1234(bot2.calls), [`GET /channels/${CH1230}/messages`, `DELETE /channels/${CH1230}/messages/${sf1230(2)}`, `GET /channels/${DM1234}/messages`]);
    assertEquals(r2.written, [sf1230(2)]);
    // VALIDITY: the same channel not answered in private does none of it.
    const plain = privBot1234({ pub: [msg1230(1)] });
    const p = await readChannel(readDest1230("support", `${root}/plain`), TOKEN1230, freshReadState("support", now), now, `${root}/plain`, plain.call);
    assertEquals([route1234(plain.calls), p.rs.dms, p.rs.asked], [[`GET /channels/${CH1230}/messages`], undefined, undefined]);
    assert(!("private" in JSON.parse(Deno.readTextFileSync(`${root}/plain/${sf1230(1)}.json`))), "and its file has no private mark");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.34: without Manage Messages the question is still taken, waits to come down, and the report says why", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { private: true });
    const bot = privBot1234({ pub: [msg1230(1)], del: () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } }) });
    const r = await readChannel(dest, TOKEN1230, freshReadState("support", now), now, dir, bot.call);
    assertEquals(r.written, [sf1230(1)], "taken all the same");
    assert(r.rs.delete_problem!.includes("Manage Messages") && r.rs.delete_problem!.includes("50013"), String(r.rs.delete_problem));
    assertEquals(r.rs.to_delete, [sf1230(1)], "and waiting to come down");
    const conn: ConnectorsFile = { discord: { enabled: true, destinations: [dest], mine_daily_cap: 5 }, routes: [] };
    const status = discordStatus(conn, {}, freshDiscordDay("2026-09-27"), { net: true, unreadable: [] }, null, { token: TOKEN1230, reads: { [CH1230]: r.rs } });
    const read = ((status.destinations as Record<string, unknown>[])[0].read) as Record<string, unknown>;
    assertEquals([read.private, read.conversations, read.closed_today], [true, 1, 0]);
    assert(String(read.delete_problem).includes("Manage Messages"), JSON.stringify(read));
    // Once the bot may: it comes down, and the reason goes.
    const ok = privBot1234();
    const r2 = await readChannel(dest, TOKEN1230, r.rs, new Date(now.getTime() + 1000), dir, ok.call);
    assert(ok.calls.some((c) => c.method === "DELETE" && c.path === `/channels/${CH1230}/messages/${sf1230(1)}`), route1234(ok.calls).join(", "));
    assertEquals([r2.rs.to_delete, r2.rs.delete_problem], [[], null]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.34: someone who does not accept direct messages is told once a day in the channel, never with their question, and it comes down", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { private: true });
    const closed = (path: string) => path === `/channels/${DM1234}/messages` ? { status: 403, body: { code: 50007, message: "Cannot send messages to this user" } } : { status: 200, body: { id: sf1230(901) } };
    const bot = privBot1234({ pub: [msg1230(1, { content: "My secret question" })], post: closed });
    const r = await readChannel(dest, TOKEN1230, freshReadState("support", now), now, dir, bot.call);
    assertEquals([r.written, ls1230(dir)], [[], []], "not taken, nothing written");
    const notes = bot.calls.filter((c) => c.method === "POST" && c.path === `/channels/${CH1230}/messages`);
    assertEquals(notes.length, 1);
    same1230(notes[0].body, { content: dmClosedNote(USER1230), allowed_mentions: { parse: [], users: [USER1230] }, flags: SUPPRESS_EMBEDS });
    assert(!JSON.stringify(notes[0].body).includes("secret") && dmClosedNote(USER1230).startsWith(`<@${USER1230}>`), "it names them, and never repeats the question");
    assert(bot.calls.some((c) => c.method === "DELETE" && c.path === `/channels/${CH1230}/messages/${sf1230(1)}`), "the question comes down");
    assertEquals([r.rs.closed_today, r.rs.dms?.[USER1230]], [1, undefined], "no conversation is kept for them");
    const bot2 = privBot1234({ pub: [msg1230(2)], post: closed });
    const r2 = await readChannel(dest, TOKEN1230, r.rs, new Date(now.getTime() + 1000), dir, bot2.call);
    assertEquals(bot2.calls.filter((c) => c.method === "POST" && c.path === `/channels/${CH1230}/messages`).length, 0, "one note a person a day");
    assert(bot2.calls.some((c) => c.method === "DELETE" && c.path.endsWith(sf1230(2))) && r2.rs.closed_today === 2, "taken down again");
    // A rate limit while opening: nothing taken, nothing taken down, the message is read again next pass.
    const rs0 = freshReadState("support", now);
    const limited = privBot1234({ pub: [msg1230(3)], open: () => ({ status: 429, body: null, retryAfterMs: 2000 }) });
    const r3 = await readChannel(dest, TOKEN1230, rs0, now, `${root}/limited`, limited.call);
    assertEquals([r3.written, r3.rs.after, r3.rs.retry_at], [[], rs0.after, new Date(now.getTime() + 2000).toISOString()]);
    assert(!limited.calls.some((c) => c.method === "DELETE"), "nothing taken down");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.34: what a person adds in their conversation is a question too; the bot's own words never are; a quiet day ends it", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { private: true });
    const rs = { ...freshReadState("support", now), dms: { [USER1230]: { ch: DM1234, after: sf1230(10), last: now.getTime() } } } as DiscordReadState;
    const bot = privBot1234({ dm: { [DM1234]: [msg1230(12, { content: "Also, the error says 42" }), msg1230(11, { author: { id: "999999999999999999", bot: true, username: "bot" }, content: DM_ACK_TEXT })] } });
    const at = new Date(now.getTime() + 1000);
    const r = await readChannel(dest, TOKEN1230, rs, at, dir, bot.call);
    assertEquals(r.written, [sf1230(12)], "the person's words, not the bot's");
    const f = JSON.parse(Deno.readTextFileSync(`${dir}/${sf1230(12)}.json`));
    assertEquals([f.via, f.private, f.channel_id, f.author_id, f.text], ["dm", true, CH1230, USER1230, "Also, the error says 42"]);
    same1230(r.rs.asked![sf1230(12)], { a: USER1230, dm: true, t: at.getTime() });
    assertEquals(r.rs.dms![USER1230].after, sf1230(12));
    const late = await readChannel(dest, TOKEN1230, r.rs, new Date(at.getTime() + DM_QUIET_MS), dir, privBot1234().call);
    assertEquals(late.rs.dms?.[USER1230], undefined, "a day quiet: no longer followed");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.34: an answer to a question taken privately goes to that person's conversation, quoted only when asked there; a private channel posts nothing in public", async () => {
  const { root, dir, approved } = supOut1230();
  try {
    const conn = supConn1230();
    conn.discord.destinations[0].read!.private = true;
    const Q_PUB = REPLY1230, Q_DM = "723456789012345678", Q_NONE = "823456789012345678";
    const rs = { ...freshReadState("support", now), dms: { [USER1230]: { ch: DM1234, after: sf1230(1), last: now.getTime() - 1000 } },
      asked: { [Q_PUB]: { a: USER1230, dm: false, t: now.getTime() }, [Q_DM]: { a: USER1230, dm: true, t: now.getTime() } } } as DiscordReadState;
    Deno.writeTextFileSync(`${approved}/a.json`, replyJson1230({ reply_to: Q_PUB, text: "To the question asked in the channel" }));
    Deno.writeTextFileSync(`${approved}/b.json`, replyJson1230({ reply_to: Q_DM, text: "To the one asked privately" }));
    Deno.writeTextFileSync(`${approved}/c.json`, replyJson1230({ reply_to: Q_NONE, text: "Nobody asked this privately" }));
    const bot = privBot1234();
    const r = await deliverSupportReplies(dir, conn, TOKEN1230, day1230(), now, bot.call, { [CH1230]: rs });
    assertEquals([r.sent.sort(), r.failed.map((x) => x.name)], [["a.json", "b.json"], ["c.json"]]);
    assert(r.failed[0].why.includes("answered only in private"), r.failed[0].why);
    const posts = bot.calls.filter((c) => c.method === "POST");
    assertEquals(posts.map((c) => c.path), [`/channels/${DM1234}/messages`, `/channels/${DM1234}/messages`], "nothing in public");
    const body = (text: string) => posts.find((c) => (c.body as Record<string, unknown>).content === text)!.body as Record<string, unknown>;
    assert(!("message_reference" in body("To the question asked in the channel")), "a question asked in the channel is not quoted there (another channel, and taken down)");
    same1230(body("To the one asked privately").message_reference, { message_id: Q_DM, fail_if_not_exists: false });
    assertEquals(rs.dms![USER1230].last, now.getTime(), "the conversation is active again");
    assertEquals(JSON.parse(Deno.readTextFileSync(`${dir}/failed/c.json`)).courier.outcome, "failed");
    // Switched to public afterwards: what was asked privately is still answered privately; the rest in public.
    conn.discord.destinations[0].read!.private = false;
    Deno.writeTextFileSync(`${approved}/d.json`, replyJson1230({ reply_to: Q_DM, text: "Still private" }));
    Deno.writeTextFileSync(`${approved}/e.json`, replyJson1230({ reply_to: Q_NONE, text: "Public now" }));
    const bot2 = privBot1234();
    const r2 = await deliverSupportReplies(dir, conn, TOKEN1230, day1230(), now, bot2.call, { [CH1230]: rs });
    assertEquals(r2.sent.sort(), ["d.json", "e.json"]);
    const p2 = bot2.calls.filter((c) => c.method === "POST").map((c) => [c.path, (c.body as Record<string, unknown>).content]);
    same1230(p2, [[`/channels/${DM1234}/messages`, "Still private"], [`/channels/${CH1230}/messages`, "Public now"]]);
    // A conversation gone quiet is opened again for the answer, to the person who asked and no one else.
    const quiet = { ...freshReadState("support", now), asked: { [Q_DM]: { a: USER1230B, dm: true, t: now.getTime() } } } as DiscordReadState;
    Deno.writeTextFileSync(`${approved}/f.json`, replyJson1230({ reply_to: Q_DM, text: "Reopened" }));
    const bot3 = privBot1234();
    await deliverSupportReplies(dir, conn, TOKEN1230, day1230(), now, bot3.call, { [CH1230]: quiet });
    assertEquals(route1234(bot3.calls), ["POST /users/@me/channels", `POST /channels/${DM1234B}/messages`]);
    same1230(bot3.calls[0].body, { recipient_id: USER1230B });
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.34: Discord's 'opening direct messages too fast' (40003) waits and tries again, whatever its status; the question is never taken down for it", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { private: true });
    const rs0 = freshReadState("support", now);
    const bot = privBot1234({ pub: [msg1230(1)], open: () => ({ status: 400, body: { code: 40003, message: "You are opening direct messages too fast" } }) });
    const r = await readChannel(dest, TOKEN1230, rs0, now, dir, bot.call);
    assertEquals([r.written, r.rs.after, r.rs.closed_today ?? 0], [[], rs0.after, 0], "nothing taken, the message read again later");
    assert(!!r.rs.retry_at && Date.parse(r.rs.retry_at) >= now.getTime() + 60_000, "a minute's wait: " + r.rs.retry_at);
    assert(!bot.calls.some((c) => c.method === "DELETE"), "nothing taken down");
    assert(!bot.calls.some((c) => c.method === "POST" && c.path === `/channels/${CH1230}/messages`), "no note in the channel");
    // A token Discord refuses says nothing about the person: tried again, nothing taken down.
    const badToken = privBot1234({ pub: [msg1230(3)], open: () => ({ status: 401, body: { code: 0, message: "401: Unauthorized" } }) });
    const r3 = await readChannel(dest, TOKEN1230, freshReadState("support", now), now, `${root}/c`, badToken.call);
    assert(r3.written.length === 0 && !r3.rs.closed_today && !badToken.calls.some((c) => c.method === "DELETE") && !!r3.rs.failing, "a refused token is not a closed door: " + JSON.stringify([r3.rs.closed_today, r3.rs.failing]));
    // VALIDITY: a refusal that is not a rate limit is a person who cannot be messaged.
    const refused = privBot1234({ pub: [msg1230(2)], open: () => ({ status: 400, body: { code: 50007 } }) });
    const r2 = await readChannel(dest, TOKEN1230, freshReadState("support", now), now, `${root}/b`, refused.call);
    assertEquals(r2.rs.closed_today, 1);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* --- v12.36: approval switched off for the destination the operator marked as theirs --- */
const autoConn1236 = (bot = false, auto = true, allow = ["team", "me"]): ConnectorsFile => ({
  discord: {
    enabled: true, mine_daily_cap: 2,
    destinations: bot
      ? [{ name: "team", mine: false, kind: "bot", channel: CH1230 }, { name: "me", mine: true, kind: "bot", channel: CH1230B, ...(auto ? { auto_send: true as const } : {}) }]
      : [{ name: "team", mine: false }, { name: "me", mine: true, ...(auto ? { auto_send: true as const } : {}) }],
  },
  routes: [{ project: "intake", outbox: "", allow }],
});
const msg1236 = (to: string, text: string, over: Record<string, unknown> = {}) => JSON.stringify({ kind: "message", to, text, ...over });

Deno.test("discord v12.36: approval switched off is read for the destination marked as the operator's, and for that one only", () => {
  const f = (destinations: unknown[]) => {
    const r = parseConnectorsFile(JSON.stringify({ discord: { enabled: true, destinations }, routes: [] }));
    assert(!("error" in r), JSON.stringify(r));
    return r.discord.destinations;
  };
  assertEquals(f([{ name: "me", mine: true, auto_send: true }]), [{ name: "me", mine: true, auto_send: true }], "a webhook destination marked Mine");
  assertEquals(f([{ name: "team", auto_send: true }, { name: "me", mine: true }]), [{ name: "team", mine: false }, { name: "me", mine: true }], "never on a destination that is not Mine");
  assertEquals(f([{ name: "me", mine: true, kind: "bot", channel: CH1230B, auto_send: true }]), [{ name: "me", mine: true, kind: "bot", channel: CH1230B, auto_send: true }], "a bot channel marked Mine");
  assertEquals(f([{ name: "team", kind: "bot", channel: CH1230, auto_send: true }]), [{ name: "team", mine: false, kind: "bot", channel: CH1230 }], "nor on a bot channel that is not Mine");
  for (const odd of ["true", 1, "yes", null, {}]) assertEquals(f([{ name: "me", mine: true, auto_send: odd }]), [{ name: "me", mine: true }], "only the boolean true counts: " + JSON.stringify(odd));
  assertEquals(f([{ name: "me", mine: true }]), [{ name: "me", mine: true }], "absent stays absent: every message waits");
});

Deno.test("discord v12.36: a message to the destination approval is off for goes out like a note; everything else still waits", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/m-me.json`, msg1236("me", "hello me"));
    Deno.writeTextFileSync(`${outbox}/m-team.json`, msg1236("team", "to the team"));
    Deno.writeTextFileSync(`${outbox}/m-link.json`, msg1236("me", "see https://example.com/a"));
    Deno.writeTextFileSync(`${outbox}/n1.json`, JSON.stringify({ kind: "notify", text: "note 1" }));
    const { post, calls } = recorder();
    const hooks = { team: HOOK_TEAM, me: HOOK_ME };
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, autoConn1236(), hooks, freshDiscordDay(), now, post);
    assertEquals([...r.sent].sort(), ["m-me.json", "n1.json"], "the message to Mine and the note");
    assert(calls.every((c) => c.url === HOOK_ME), "only to the operator's own destination");
    assertEquals(calls.map((c) => (c.body as { content: string }).content).sort(), ["[intake] note 1", "hello me"], "a message goes as written, a note with its project");
    assert(exists(`${outbox}/m-team.json`) && !r.sent.includes("m-team.json"), "a message to another destination waits for a person");
    assert(exists(`${outbox}/m-link.json`) && !r.sent.includes("m-link.json"), "a link waits for a person, as for a note");
    const receipt = JSON.parse(Deno.readTextFileSync(`${outbox}/sent/m-me.json`));
    assertEquals([receipt.kind, receipt.decided, receipt.decided_by, receipt.courier.outcome], ["message", "approve", "auto-send", "sent"]);
    assertEquals(r.day.auto, 2, "it counts against the same daily cap as a note");
    // The cap is the note's: reached, the next message waits.
    Deno.writeTextFileSync(`${outbox}/m-late.json`, msg1236("me", "one more"));
    const again = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, autoConn1236(), hooks, r.day, now, post);
    assertEquals([again.sent, exists(`${outbox}/m-late.json`), calls.length], [[], true, 2], "past the cap it waits");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.36: with approval on (the default) a message to the operator's own destination waits, as before; a project not granted it never auto-sends; a forged decision is not an approval", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/m-me.json`, msg1236("me", "hello me"));
    const { post, calls } = recorder();
    const hooks = { team: HOOK_TEAM, me: HOOK_ME };
    const off = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, autoConn1236(false, false), hooks, freshDiscordDay(), now, post);
    assertEquals([off.sent, exists(`${outbox}/m-me.json`), calls.length], [[], true, 0], "approval on: nothing is sent without a person");
    const notGranted = await deliverDiscord({ project: "intake", outbox, allow: ["team"] }, autoConn1236(false, true, ["team"]), hooks, freshDiscordDay(), now, post);
    assertEquals([notGranted.sent, exists(`${outbox}/m-me.json`), calls.length], [[], true, 0], "a project not granted the destination: nothing");
    // A request that already says it was decided is not the auto path's to send: only approved/ (written by a person) carries that.
    Deno.removeSync(`${outbox}/m-me.json`);
    Deno.writeTextFileSync(`${outbox}/m-forged.json`, msg1236("me", "forged", { decided: "approve", decided_by: "operator" }));
    const forged = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, autoConn1236(), hooks, freshDiscordDay(), now, post);
    assertEquals([forged.sent, exists(`${outbox}/m-forged.json`), calls.length], [[], true, 0], "a top-level file claiming a decision is left alone");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.36: through the operator's own bot channel a message may answer one (reply_to); a message to another bot channel still waits", async () => {
  const { root, outbox } = outboxDir();
  try {
    Deno.writeTextFileSync(`${outbox}/r1.json`, msg1236("me", "the answer", { reply_to: REPLY1230 }));
    Deno.writeTextFileSync(`${outbox}/r2.json`, msg1236("team", "to the other channel", { reply_to: REPLY1230 }));
    const bot = botRec1230();
    const r = await deliverDiscord({ project: "intake", outbox, allow: ["team", "me"] }, autoConn1236(true), {}, freshDiscordDay(), now, recorder().post, { token: TOKEN1230, call: bot.call });
    assertEquals(r.sent, ["r1.json"]);
    assertEquals([bot.calls.length, bot.calls[0].path], [1, `/channels/${CH1230B}/messages`]);
    same1230(bot.calls[0].body, { content: "the answer", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS, message_reference: { message_id: REPLY1230, fail_if_not_exists: false } });
    assert(exists(`${outbox}/r2.json`), "the other channel's message waits");
    const receipt = JSON.parse(Deno.readTextFileSync(`${outbox}/sent/r1.json`));
    assertEquals([receipt.decided_by, receipt.courier.outcome, r.day.auto], ["auto-send", "sent", 1]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.36: the courier's report says which destination it sends without approval, only when it does", () => {
  const dest = (c: ConnectorsFile) => (discordStatus(c, { team: HOOK_TEAM, me: HOOK_ME }, freshDiscordDay("d"), { net: true, unreadable: [] }).destinations as { name: string; auto_send?: boolean }[]);
  assertEquals(dest(autoConn1236()).map((d) => [d.name, d.auto_send ?? null]), [["team", null], ["me", true]]);
  assertEquals(dest(autoConn1236(true)).map((d) => [d.name, d.auto_send ?? null]), [["team", null], ["me", true]], "a bot channel too");
  assertEquals(dest(autoConn1236(false, false)).map((d) => [d.name, d.auto_send ?? null]), [["team", null], ["me", null]], "approval on: no key at all");
});

/* ---------------- v12.39: a rate-limit wait from a clock that has since moved back ---------------- */
import { rateLimitHolds, RETRY_AFTER_MAX_MS } from "./discord.ts";

Deno.test("discord v12.39: a rate-limit wait holds while it is no further ahead than the courier ever waits; past that the clock moved back, and it is over", () => {
  const t = new Date("2026-10-05T01:00:00.000Z");
  const at = (ms: number) => new Date(t.getTime() + ms).toISOString();
  assertEquals(RETRY_AFTER_MAX_MS, 3_600_000, "the cap Retry-After is held to");
  assertEquals([rateLimitHolds(null, t), rateLimitHolds(undefined, t), rateLimitHolds("", t), rateLimitHolds("not a date", t)], [false, false, false, false]);
  assertEquals(rateLimitHolds(at(-1), t), false, "passed");
  assertEquals(rateLimitHolds(at(0), t), false, "due now");
  assertEquals(rateLimitHolds(at(5_000), t), true, "a real wait");
  assertEquals(rateLimitHolds(at(RETRY_AFTER_MAX_MS), t), true, "the longest the courier sets still holds");
  assertEquals(rateLimitHolds(at(RETRY_AFTER_MAX_MS + 1), t), false, "a millisecond past it does not");
  assertEquals(rateLimitHolds(at(15 * 3_600_000), t), false, "the 5 October case: 15 hours ahead");
  // Every stored wait goes through it: no comparison of its own is left.
  const src = Deno.readTextFileSync(new URL("./discord.ts", import.meta.url));
  assertEquals(src.match(/retry_at && Date\.parse/g), null, "no raw check left");
  // v12.44 re-aimed: the hall answers pass (deliverHallAnswers) reads a wait the same way. Re-aimed for the issue desk: so
  // does the receipts pass (deliverIssueReceipts).
  // Re-aimed (Prop: Set a reminder when asked): and the reminders pass (deliverDiscordReminders).
  assertEquals((src.match(/rateLimitHolds\((day|rs)\.retry_at, now\)/g) ?? []).length, 8, "the eight places a wait is read");
  // v12.53 re-aimed: the upload of a message with an image (discordUpload) sets one too.
  assertEquals((src.match(/Math\.min\(RETRY_AFTER_MAX_MS, /g) ?? []).length, 3, "and the three that set one are held to the same cap");
});

Deno.test("discord v12.39: a channel whose rate-limit wait was stamped 15 hours ahead is read now; a real wait is not; one person's messages dated ahead count for an hour from now", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir, { per_author_hour: 2 });
    const rs0 = freshReadState("support", now);
    const later = (ms: number) => new Date(now.getTime() + ms);
    // VALIDITY: a real wait holds; Discord is not asked.
    const held = await readOnce1230(dest, dir, [msg1230(1)], { ...rs0, retry_at: later(30_000).toISOString() });
    assertEquals([held.calls.length, held.written.length, held.rs.retry_at], [0, 0, later(30_000).toISOString()]);
    // Stamped while the clock ran 15 hours ahead: read now, and the wait is gone.
    const back = await readOnce1230(dest, dir, [msg1230(1)], { ...rs0, retry_at: later(15 * 3_600_000).toISOString() });
    assert(back.calls.length >= 1, "Discord is asked");
    assertEquals([back.written.length, back.rs.retry_at], [1, null]);
    // Two messages from one person taken while the clock ran ahead; the limit is two an hour.
    const ahead = later(15 * 3_600_000).getTime();
    const capped = await readOnce1230(dest, dir, [msg1230(2)], { ...back.rs, authors: { [USER1230]: [ahead, ahead] } });
    assertEquals(capped.written.length, 0, "still two in the last hour: the limit is never loosened");
    assertEquals(capped.rs.authors[USER1230], [now.getTime(), now.getTime()], "dated now when noticed");
    // An hour and a minute later they may write again; before v12.39 they waited 16 hours.
    const again = await readOnce1230(dest, dir, [msg1230(3)], capped.rs, later(61 * 60_000));
    assertEquals(again.written.length, 1, "taken");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* ------- v12.39, the operator's "build all four": where reading starts, and daily counts ------- */
import { keepsDay } from "./discord.ts";

Deno.test("discord v12.39: a day stamped later than today keeps its count (the clock moved back); an earlier day, none or a malformed one starts fresh", () => {
  assertEquals(keepsDay("2026-10-05", "2026-10-05"), true);
  assertEquals(keepsDay("2026-10-06", "2026-10-05"), true, "later: the clock moved back since it was stamped");
  assertEquals(keepsDay("2027-01-01", "2026-12-31"), true, "across a year");
  assertEquals(keepsDay("2026-10-04", "2026-10-05"), false, "an earlier day: a new one, as before");
  for (const s of ["", undefined, "2026-10-6", "tomorrow", "9999-99-99x"]) assertEquals(keepsDay(s, "2026-10-05"), false, JSON.stringify(s));
});

Deno.test("discord v12.39: the courier's daily caps stamped on a later day still hold today, relabelled; yesterday's start again", async () => {
  // `now` is 2026-09-27 local.
  const root = tmp1230(); const path = `${root}/discord-test.json`; const dir = `${root}/in`;
  try {
    const { post, calls } = recorder();
    const ask = () => Deno.writeTextFileSync(path, JSON.stringify({ to: "team", requested_at: now.toISOString(), id: "ab12cd34" }));
    ask();
    const held = await discordTestPass(path, conn(), { team: HOOK_TEAM }, { ...freshDiscordDay("2026-09-28"), tests: DISCORD_TESTS_PER_DAY }, now, true, post);
    assert(held.test?.outcome === "failed" && /limit of/.test(held.test.detail), JSON.stringify(held.test));
    assertEquals([calls.length, held.day.day, held.day.tests], [0, "2026-09-27", DISCORD_TESTS_PER_DAY], "the tests a day: kept, as today's");
    ask();
    const fresh = await discordTestPass(path, conn(), { team: HOOK_TEAM }, { ...freshDiscordDay("2026-09-26"), tests: DISCORD_TESTS_PER_DAY }, now, true, post);
    assertEquals([fresh.test?.outcome, calls.length], ["sent", 1], "VALIDITY: yesterday's count starts again");
    // The files a channel may write a day.
    const dest = readDest1230("support", dir, { daily_files: 2 });
    const capped = await readOnce1230(dest, dir, [msg1230(1)], { ...freshReadState("support", now), day: "2026-09-28", written: 2 });
    assertEquals([capped.written.length, capped.rs.capped, capped.rs.day, capped.rs.written], [0, 1, "2026-09-27", 2], "kept, as today's");
    const open = await readOnce1230(dest, dir, [msg1230(1)], { ...freshReadState("support", now), day: "2026-09-26", written: 2 });
    assertEquals(open.written.length, 1, "VALIDITY: yesterday's count starts again");
    // Every place a day is kept goes through it (pins: the auto-send pass and the support replies, and the daily note).
    const src = Deno.readTextFileSync(new URL("./discord.ts", import.meta.url));
    // v12.44 re-aimed: and the hall answers pass keeps a day the same way. Re-aimed for the issue desk: and the receipts pass.
    assertEquals((src.match(/keepsDay\(dayIn\.day, today\) \? \{ \.\.\.dayIn, day: today, /g) ?? []).length, 5, "the five passes that keep a day");
    assert(!src.includes("dayIn.day === today") && !src.includes("rs.day !== today") && !src.includes("noted[author] === today) return;\n  for"), "no comparison of its own is left");
    assert(src.includes("for (const [k, d] of Object.entries(noted)) { if (!keepsDay(d, today)) delete noted[k]; else noted[k] = today; }"), "the note a person gets once a day");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.39: a channel read for the first time starts after its newest message as Discord numbers it, not at this machine's clock", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("support", dir);
    const ahead = new Date(now.getTime() + 15 * 3_600_000);
    const newest = sf1230(5);
    // A Discord whose channel's newest message is sf1230(5), holding two written after it; it answers after= as the real one does.
    const discord = (last: unknown = newest, chan: (c: BotRec1230) => DiscordBotAnswer | null = () => null) => botRec1230((c) => {
      const special = chan(c);
      if (special) return special;
      if (c.path === `/channels/${CH1230}`) return { status: 200, body: last === "NO_KEY" ? { id: CH1230 } : { id: CH1230, last_message_id: last } };
      const after = /after=(\d+)/.exec(c.path)?.[1] ?? "0";
      return { status: 200, body: [msg1230(6), msg1230(7)].filter((m) => snowflakeAfter(String(m.id), after)) };
    });
    // The clock runs 15 hours ahead when reading starts.
    const d1 = discord();
    const r = await readChannel(dest, TOKEN1230, { ...freshReadState("support", ahead), unplaced: true }, ahead, dir, d1.call);
    assertEquals(d1.calls.map((c) => c.path), [`/channels/${CH1230}`, `/channels/${CH1230}/messages?after=${newest}&limit=100`], "placed by Discord, then read from there");
    assertEquals([r.written, r.rs.after, r.rs.unplaced], [[sf1230(6), sf1230(7)], sf1230(7), undefined], "the messages written after it are read, and it is placed for good");
    // VALIDITY: placed by the clock, as before v12.39, Discord is asked for what comes after a moment 15 hours away: nothing.
    const d0 = discord();
    const old = await readChannel(dest, TOKEN1230, freshReadState("support", ahead), ahead, `${root}/old`, d0.call);
    assertEquals([old.written, d0.calls.map((c) => c.path)], [[], [`/channels/${CH1230}/messages?after=${snowflakeAt(ahead.getTime())}&limit=100`]]);
    // A channel with no message yet: everything from now on is after "0".
    const d2 = discord(null);
    const empty = await readChannel(dest, TOKEN1230, { ...freshReadState("support", ahead), unplaced: true }, ahead, `${root}/e`, d2.call);
    assertEquals([empty.rs.after, empty.written.length, d2.calls[1]?.path], [sf1230(7), 2, `/channels/${CH1230}/messages?after=0&limit=100`]);
    // Not placed: the channel is not read, and the reason is the usual one; the next pass tries again.
    for (const [why, ans, check] of [
      ["the token", { status: 401, body: { code: 0 } }, (x: { rs: DiscordReadState }) => /bot token/.test(x.rs.failing ?? "")],
      ["a rate limit", { status: 429, body: {}, retryAfterMs: 7_000 }, (x: { rs: DiscordReadState }) => x.rs.retry_at === new Date(ahead.getTime() + 7_000).toISOString()],
    ] as [string, DiscordBotAnswer, (x: { rs: DiscordReadState }) => boolean][]) {
      const d = discord(newest, (c) => (c.path === `/channels/${CH1230}` ? ans : null));
      const x = await readChannel(dest, TOKEN1230, { ...freshReadState("support", ahead), unplaced: true }, ahead, `${root}/f`, d.call);
      assert(check(x) && x.rs.unplaced === true && d.calls.length === 1 && x.written.length === 0, `${why}: ${JSON.stringify({ failing: x.rs.failing, retry: x.rs.retry_at, calls: d.calls.length })}`);
    }
    // Discord's answer without the channel's newest message (or with one that is not an ID): not placed, and said.
    for (const last of ["NO_KEY", "abc", 5]) {
      const d = discord(last);
      const x = await readChannel(dest, TOKEN1230, { ...freshReadState("support", ahead), unplaced: true }, ahead, `${root}/g`, d.call);
      assert(x.rs.unplaced === true && /did not say where the channel stands/.test(x.rs.failing ?? "") && d.calls.length === 1, JSON.stringify(last));
    }
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* --- v12.44: a Discord hall, one bot channel for several Props ---
 * The courier's half: a hall's read settings, its messages kept in the courier's own hall-in/, who signs a post in it, and
 * PROMPIT's answers to commands from hall-out/. PROMPIT's half (the routing, the commands) is in prompit_test.ts. */
import { deliverHallAnswers, hallAddressOf, parseHallAnswer, HALL_IN_DIR, HALL_OUT_DIR } from "./discord.ts";
// v12.69 (S18)
import { hallPostText, DISCORD_POST_MAX } from "./discord.ts";

const hallRead1244 = (over: Partial<DiscordRead> = {}): DiscordRead => ({
  mode: "hall", project: "Home", allow_from: [USER1230], per_author_hour: 30, daily_files: 300, reply_daily_cap: 3,
  members: [{ address: "pip", project: "Shop" }, { address: "rex", project: "Home" }], answers_auto: true, ...over,
});
function hallConn1244(over: Partial<DiscordRead> = {}): ConnectorsFile {
  return {
    discord: {
      enabled: true, mine_daily_cap: 2, destinations: [
        { name: "hall", mine: false, kind: "bot", channel: CH1230, read: hallRead1244(over) },
        { name: "support", mine: false, kind: "bot", channel: CH1230B, read: { mode: "support", project: "Shop", allow_from: [], per_author_hour: 5, daily_files: 500, reply_daily_cap: 200 } },
        { name: "team", mine: false, kind: "bot", channel: CH1230C },
        { name: "hook", mine: false },
      ],
    },
    routes: [],
  };
}
const answer1244 = (over: Record<string, unknown> = {}) => JSON.stringify({ kind: "reply", to: "hall", reply_to: REPLY1230, text: "**PROMPIT:** Props in this hall", decided: "approve", decided_at: "t", decided_by: "hall-auto", ...over });
const day1244 = (hall: Record<string, number> = {}, auto_done: string[] = []): DiscordDay => ({ ...freshDiscordDay("2026-09-27"), hall, auto_done });
/** One pass of deliverHallAnswers over the answers `files` (name -> body), in a fresh hall-out/. */
async function hallPass1244(files: Record<string, string>, c: ConnectorsFile = hallConn1244(), dayIn: DiscordDay = day1244(), bot = botRec1230(), token = TOKEN1230X) {
  const root = tmp1230(); const dir = `${root}/${HALL_OUT_DIR}`;
  Deno.mkdirSync(`${dir}/approved`, { recursive: true });
  try {
    for (const [n, body] of Object.entries(files)) Deno.writeTextFileSync(`${dir}/approved/${n}`, body);
    const r = await deliverHallAnswers(dir, c, token, dayIn, now, bot.call);
    const receipt = (folder: string, n: string) => { try { return JSON.parse(Deno.readTextFileSync(`${dir}/${folder}/${n}`)); } catch { return null; } };
    return { ...r, calls: bot.calls, approved: ls1230(`${dir}/approved`), receipts: Object.fromEntries(Object.keys(files).map((n) => [n, receipt("sent", n) ?? receipt("failed", n)])) };
  } finally { Deno.removeSync(root, { recursive: true }); }
}
const R1244 = `${REPLY1230}.json`;

Deno.test("discord v12.44: connectors.json - a hall needs Who may write and its Props, each with an address of its own; it carries no inbox, no May command and no role; a Prop channel carries none of it", () => {
  const file = (read: Record<string, unknown>) => JSON.stringify({ discord: { enabled: true, destinations: [{ name: "hall", kind: "bot", channel: CH1230, read }], mine_daily_cap: 5 }, routes: [] });
  const good = { mode: "hall", project: "Home", allow_from: [USER1230], members: [{ address: "pip", project: "Shop", role: CH1230C }, { address: "rex", project: "Home" }], answers_auto: true, may_command: [USER1230], inbox: "C:/x/inbox/discord" };
  const ok = parseConnectorsFile(file(good));
  assert(!("error" in ok), JSON.stringify(ok));
  same1230(ok.discord.destinations[0].read, { mode: "hall", project: "Home", allow_from: [USER1230], per_author_hour: 30, daily_files: 300, reply_daily_cap: 200, members: [{ address: "pip", project: "Shop" }, { address: "rex", project: "Home" }], answers_auto: true });
  assert(!("answers_auto" in (parseConnectorsFile(file({ ...good, answers_auto: "yes" })) as ConnectorsFile).discord.destinations[0].read!), "answers_auto only when it is true");
  assertEquals((parseConnectorsFile(file({ ...good, members: Array.from({ length: 15 }, (_, i) => ({ address: "a" + i, project: "p" + i })) })) as ConnectorsFile).discord.destinations[0].read!.members!.length, 12, "twelve at most");
  for (const [what, bad] of [
    ["nobody may write", { ...good, allow_from: [] }],
    ["no Props", { ...good, members: [] }],
    ["Props that are not a list", { ...good, members: "pip" }],
    ["an address that is not a name", { ...good, members: [{ address: "Pip", project: "x" }] }],
    ["two Props, one address", { ...good, members: [{ address: "pip", project: "a" }, { address: "pip", project: "b" }] }],
  ] as [string, Record<string, unknown>][]) assert("error" in parseConnectorsFile(file(bad)), what);
  const b = parseConnectorsFile(JSON.stringify({ discord: { enabled: true, destinations: [{ name: "home", kind: "bot", channel: CH1230, read: { mode: "butler", project: "Home", inbox: "C:/x/inbox/discord", allow_from: [USER1230], members: good.members, answers_auto: true } }], mine_daily_cap: 5 }, routes: [] }));
  assert(!("error" in b) && !("members" in b.discord.destinations[0].read!) && !("answers_auto" in b.discord.destinations[0].read!), JSON.stringify(b));
  assertEquals([HALL_IN_DIR, HALL_OUT_DIR], ["hall-in", "hall-out"]);
});

Deno.test("discord v12.44: a hall is read as a Prop channel is: only Who may write; each kept message is a file in the folder handed in, marked hall", async () => {
  const root = tmp1230(); const dir = `${root}/${HALL_IN_DIR}`;
  try {
    const dest: DiscordDestination = { name: "hall", mine: false, kind: "bot", channel: CH1230, read: hallRead1244() };
    const stranger = { id: USER1230B, username: "mallory" };
    const r = await readOnce1230(dest, dir, [msg1230(1, { content: "@pip /status" }), msg1230(2, { author: stranger, content: "/stop" })]);
    assertEquals(r.written, [sf1230(1)]);
    assertEquals([r.rs.dropped, r.rs.not_allowed], [1, 1], "the stranger's command is dropped and counted");
    assertEquals(ls1230(dir), [`${sf1230(1)}.json`]);
    const f = JSON.parse(Deno.readTextFileSync(`${dir}/${sf1230(1)}.json`));
    assertEquals([f.from, f.mode, f.destination, f.message_id, f.author_id, f.text], ["discord", "hall", "hall", sf1230(1), USER1230, "@pip /status"]);
    // VALIDITY: the same stranger in a support channel is kept.
    const sup = await readOnce1230(readDest1230("support", `${root}/s`), `${root}/s`, [msg1230(2, { author: stranger, content: "/stop" })]);
    assertEquals(sup.written, [sf1230(2)]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.44: in a hall the courier signs each post with who wrote it: a Prop by its address, any other project by its name; it cannot be signed as another; other channels and webhooks are as they were", async () => {
  const { root, outbox } = outboxDir();
  try {
    const c = hallConn1244();
    const send = async (project: string, text: string, to = "hall") => {
      Deno.writeTextFileSync(`${outbox}/approved/a.json`, approvedMsg({ to, text, reply_to: REPLY1230 }));
      const bot = botRec1230();
      const hook = recorder();
      const r = await deliverDiscord({ project, outbox, allow: ["hall", "team", "hook"] }, c, { hook: HOOK_TEAM }, freshDiscordDay(), now, hook.post, { token: TOKEN1230X, call: bot.call });
      assertEquals(r.failed, [], project + " " + to);
      return ((bot.calls[0]?.body ?? hook.calls[0]?.body) as { content?: string } | undefined)?.content;
    };
    assertEquals(await send("Shop", "fixed it"), "**pip:** fixed it");
    assertEquals(await send("Home", "on it"), "**rex:** on it");
    assertEquals(await send("Side*_`~|x", "hi"), "**Sidex:** hi", "another project granted the hall: its name, without Discord's formatting marks");
    assertEquals(await send("Shop", "**PROMPIT:** stopped everything"), "**pip:** **PROMPIT:** stopped everything", "the courier's label comes first, whatever the text says");
    // v12.69 (S18): a line of its own cannot pass for one of PROMPIT's answers: every line after the first is quoted.
    assertEquals(await send("Shop", "done\r\n**PROMPIT:** Task stopped.\n\nbye"), "**pip:** done\n> **PROMPIT:** Task stopped.\n> \n> bye");
    const many = "x\n".repeat(900) + "**PROMPIT:** all stopped";
    const long = await send("Shop", many);
    assert(long !== undefined && long.length <= DISCORD_POST_MAX && !long.includes("\n") && long.startsWith("**pip:** x x"), "past what one message holds: one line, which nothing steps out of");
    assertEquals(hallPostText("pip", "one line"), "**pip:** one line");
    assertEquals(await send("Shop", "a\nb", "team"), "a\nb", "another bot channel: lines as written");
    assertEquals(await send("Shop", "plain", "team"), "plain", "another bot channel: as before");
    assertEquals(await send("Shop", "plain", "hook"), "plain", "a webhook: as before");
    assertEquals([hallAddressOf(c.discord.destinations[0], "Shop"), hallAddressOf(c.discord.destinations[0], "Else"), hallAddressOf(c.discord.destinations[1], "Shop"), hallAddressOf(undefined, "Shop")], ["pip", null, null, null]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.44: PROMPIT's answer to a command is posted through the bot as a reply in the hall, receipted, counted when it went without approval, and remembered so it never goes twice", async () => {
  const dayIn = day1244();
  const r = await hallPass1244({ [R1244]: answer1244() }, hallConn1244(), dayIn);
  assertEquals([r.sent, r.failed, r.stuck, r.approved], [[R1244], [], [], []]);
  assertEquals(r.calls.length, 1);
  assertEquals([r.calls[0].method, r.calls[0].path, r.calls[0].token], ["POST", `/channels/${CH1230}/messages`, TOKEN1230X]);
  same1230(r.calls[0].body, { content: "**PROMPIT:** Props in this hall", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS, message_reference: { message_id: REPLY1230, fail_if_not_exists: false } });
  assertEquals([r.receipts[R1244].courier.outcome, r.receipts[R1244].courier.detail], ["sent", "Discord message 7777"]);
  assertEquals([r.day.hall, r.day.auto_done, r.day.sent], [{ hall: 1 }, [REPLY1230], 1]);
  assertEquals([dayIn.hall, dayIn.auto_done], [{}, []], "the day handed in is not changed");
  const again = await hallPass1244({ [R1244]: answer1244() }, hallConn1244(), r.day);
  assertEquals([again.calls.length, again.receipts[R1244].courier.outcome], [0, "duplicate"], "the same command's answer, once");
});

Deno.test("discord v12.44: an answer without approval goes only while the hall's rule is on, within its cap, without a link; the operator's approved one may whatever the rule and cap; nothing goes to a channel that is not a hall, or undecided", async () => {
  const failedWhy = (r: Awaited<ReturnType<typeof hallPass1244>>, n = R1244) => String(r.failed.find((f) => f.name === n)?.why ?? "");
  // The rule off: an automatic one waits for the operator; the operator's own goes.
  const off = await hallPass1244({ [R1244]: answer1244(), [`${CH1230C}.json`]: answer1244({ decided_by: "operator", reply_to: CH1230C }) }, hallConn1244({ answers_auto: undefined }));
  assert(failedWhy(off).includes("wait for approval now") && off.sent.includes(`${CH1230C}.json`) && off.calls.length === 1, JSON.stringify(off.failed));
  assertEquals(off.day.hall, {}, "the operator's answer is not counted against the cap");
  // A link of either kind, without approval.
  for (const text of ["see https://x.example", "see www.example.com"]) {
    const l = await hallPass1244({ [R1244]: answer1244({ text }) });
    assert(failedWhy(l).includes("may not hold a link") && l.calls.length === 0, text);
  }
  // The cap, counted here: at it, the automatic one is refused and the operator's goes.
  const cap = await hallPass1244({ [R1244]: answer1244(), [`${CH1230C}.json`]: answer1244({ decided_by: "operator", reply_to: CH1230C }) }, hallConn1244(), day1244({ hall: 3 }));
  assert(failedWhy(cap).includes("over the daily cap of 3") && cap.sent.length === 1 && cap.day.hall!.hall === 3, JSON.stringify(cap.failed));
  // Not a hall: a support channel, a plain bot channel, a webhook, a name that is not there.
  for (const to of ["support", "team", "hook", "nowhere"]) {
    const n = await hallPass1244({ [R1244]: answer1244({ to }) });
    assert(failedWhy(n).includes("is not a hall") && n.calls.length === 0, to);
  }
  // Not decided, or by anyone but the rule or the operator; not a reply.
  for (const over of [{ decided: undefined }, { decided: "reject" }, { decided_by: "support-auto" }, { decided_by: "model" }, { decided_by: "auto-send" }, { kind: "message" }, { reply_to: undefined }]) {
    const n = await hallPass1244({ [R1244]: answer1244(over) });
    assert(n.failed.length === 1 && n.calls.length === 0, JSON.stringify(over));
  }
  // No usable token: failed, quoting nothing.
  const nt = await hallPass1244({ [R1244]: answer1244() }, hallConn1244(), day1244(), botRec1230(), "");
  assert(nt.failed.length === 1 && nt.calls.length === 0, JSON.stringify(nt.failed));
  // Discord off: nothing is touched.
  const c = hallConn1244();
  const offAll = await hallPass1244({ [R1244]: answer1244() }, { ...c, discord: { ...c.discord, enabled: false } });
  assertEquals([offAll.calls.length, offAll.approved, offAll.failed], [0, [R1244], []]);
  // A name that is not a message's is left alone.
  const odd = await hallPass1244({ "notes.json": answer1244() });
  assertEquals([odd.calls.length, odd.approved], [0, ["notes.json"]]);
  // parseHallAnswer, directly.
  assert("item" in parseHallAnswer(JSON.parse(answer1244())) && "error" in parseHallAnswer(JSON.parse(answer1244({ text: "  " }))));
});

Deno.test("discord v12.44: a rate limit puts an answer back and waits; a claim left by a courier that stopped is filed as interrupted, never sent again", async () => {
  const limited = await hallPass1244({ [R1244]: answer1244() }, hallConn1244(), day1244(), botRec1230(() => ({ status: 429, body: {}, retryAfterMs: 5_000 })));
  assertEquals([limited.approved, limited.sent, limited.failed], [[R1244], [], []]);
  assertEquals(limited.day.retry_at, new Date(now.getTime() + 5_000).toISOString());
  const held = await hallPass1244({ [R1244]: answer1244() }, hallConn1244(), limited.day);
  assertEquals([held.calls.length, held.approved], [0, [R1244]], "nothing goes while the wait holds");
  // A stale claim.
  const root = tmp1230(); const dir = `${root}/${HALL_OUT_DIR}`;
  try {
    Deno.mkdirSync(`${dir}/approved`, { recursive: true });
    const claim = `${dir}/approved/${R1244}.sending`;
    Deno.writeTextFileSync(claim, answer1244());
    const old = new Date(now.getTime() - DISCORD_CLAIM_STALE_MS - 60_000);
    Deno.utimeSync(claim, old, old);
    const bot = botRec1230();
    const r = await deliverHallAnswers(dir, hallConn1244(), TOKEN1230X, day1244(), now, bot.call);
    assertEquals([bot.calls.length, r.stuck.length, ls1230(`${dir}/approved`)], [0, 1, []]);
    assertEquals(JSON.parse(Deno.readTextFileSync(`${dir}/failed/${R1244}`)).courier.outcome, "interrupted");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

/* --- Prop: Set a reminder when asked: the courier's half ---
 * PROMPIT files a due reminder in hall-out/approved/ as rem-<prop>-<id>-<due>.json (prompit_reminders.ts fileReminderSend; its
 * half is in prompit_test.ts). The courier takes this kind only from there and only by that name, checks the person against
 * its own list, and pings that one person and no one else. */
import { deliverDiscordReminders, reminderPass, parseReminderSend, REMINDER_SEND_RE, REMINDER_SEND_MAX } from "./discord.ts";

const REM_NAME = "rem-0a1b2c3d-4-1790000000000.json";
const rem1300 = (over: Record<string, unknown> = {}) => JSON.stringify({ kind: "reminder", to: "pipchan", person: USER1230, text: "Reminder: water the plants", decided: "approve", decided_by: "operator", decided_at: "t", project: "Shop", reminder: 4, ...over });
function remConn1300(o: { mine?: boolean; auto?: boolean; cap?: number; mode?: "butler" | "hall" | "support"; allow?: string[] } = {}): ConnectorsFile {
  const read = o.mode === "hall" ? hallRead1244({ allow_from: o.allow ?? [USER1230] })
    : { mode: o.mode ?? "butler", project: "Shop", allow_from: o.allow ?? [USER1230], per_author_hour: 30, daily_files: 300, reply_daily_cap: 200 };
  return {
    discord: {
      enabled: true, mine_daily_cap: o.cap ?? 2, destinations: [
        { name: "pipchan", mine: o.mine ?? false, ...(o.auto ? { auto_send: true } : {}), kind: "bot", channel: CH1230, read } as ConnectorsFile["discord"]["destinations"][number],
        { name: "team", mine: false, kind: "bot", channel: CH1230C },
      ],
    },
    routes: [],
  };
}
/** One pass of deliverDiscordReminders over `files` (name -> body) in a fresh hall-out/. */
async function remPass1300(files: Record<string, string>, c: ConnectorsFile = remConn1300(), dayIn: DiscordDay = day1244(), bot = botRec1230()) {
  const root = tmp1230(); const dir = `${root}/${HALL_OUT_DIR}`;
  Deno.mkdirSync(`${dir}/approved`, { recursive: true });
  try {
    for (const [n, body] of Object.entries(files)) Deno.writeTextFileSync(`${dir}/approved/${n}`, body);
    const r = await deliverDiscordReminders(dir, c, TOKEN1230X, dayIn, now, bot.call);
    const receipt = (folder: string, n: string) => { try { return JSON.parse(Deno.readTextFileSync(`${dir}/${folder}/${n}`)); } catch { return null; } };
    return { ...r, calls: bot.calls, approved: ls1230(`${dir}/approved`), sentDir: ls1230(`${dir}/sent`), receipts: Object.fromEntries(Object.keys(files).map((n) => [n, receipt("sent", n) ?? receipt("failed", n)])) };
  } finally { Deno.removeSync(root, { recursive: true }); }
}

Deno.test("reminder (courier): only rem-<prop>-<id>-<due>.json in an out folder is a reminder send, approved and with a place, a person and words in the limit", () => {
  for (const n of [REM_NAME, "rem-ffffffff-1-1.json"]) assert(REMINDER_SEND_RE.test(n), n);
  for (const n of ["rem-0a1b2c3d-4-1790000000000.json.sending", "rem-0A1B2C3D-4-1.json", "rem-0a1b2c3-4-1.json", "x-rem-0a1b2c3d-4-1.json", "1234.json", "rem-0a1b2c3d-4-.json"]) assert(!REMINDER_SEND_RE.test(n), n);
  const ok = parseReminderSend(JSON.parse(rem1300()));
  assertEquals(ok, { item: { to: "pipchan", person: USER1230, text: "Reminder: water the plants", by: "operator" } });
  for (const [why, over] of [
    ["another kind", { kind: "reply" }], ["not approved", { decided: "reject" }], ["no decider", { decided_by: "hall-auto" }],
    ["no words", { text: "  " }], ["too long", { text: "a".repeat(REMINDER_SEND_MAX + 1) }], ["a control character", { text: "a\u0007b" }],
    ["no person", { person: "" }], ["no place", { to: "" }],
  ] as [string, Record<string, unknown>][]) assert("error" in parseReminderSend(JSON.parse(rem1300(over))), why);
  assert(!("error" in parseReminderSend(JSON.parse(rem1300({ text: "a".repeat(REMINDER_SEND_MAX) })))), "at the limit");
});

Deno.test("reminder (courier): Discord pings the one person it is for and no one else, in the channel it was asked in, only while they may write there", async () => {
  // Words that try to ping others: only the asker's ID may ping (allowed_mentions), whatever the words say.
  const r = await remPass1300({ [REM_NAME]: rem1300({ text: `Reminder: tell <@${USER1230B}> and @everyone` }) });
  assertEquals([r.sent, r.calls.length], [[REM_NAME], 1]);
  const c = r.calls[0];
  assertEquals([c.method, c.path], ["POST", `/channels/${CH1230}/messages`]);
  const body = c.body as Record<string, unknown>;
  assertEquals(body.content, `<@${USER1230}> Reminder: tell <@${USER1230B}> and @everyone`);
  assertEquals(body.allowed_mentions, { parse: [], users: [USER1230] }, "that one ID and no other");
  assert(!("message_reference" in body), "it answers no message");
  assertEquals([r.approved, r.receipts[REM_NAME].courier.outcome, r.day.sent, r.day.auto], [[], "sent", 1, 0], "filed sent; by the operator: not counted as without approval");
  // Someone not under Who may write, a channel not read for a Prop, a person that is not an ID: refused, nothing posted.
  for (const [why, files, conn] of [
    ["not on the list", { [REM_NAME]: rem1300() }, remConn1300({ allow: [USER1230B] })],
    ["a support channel", { [REM_NAME]: rem1300() }, remConn1300({ mode: "support" })],
    ["a channel the bot does not read", { [REM_NAME]: rem1300({ to: "team" }) }, remConn1300()],
    ["a name not an ID", { [REM_NAME]: rem1300({ person: "@ann" }) }, remConn1300({ allow: ["@ann"] })],
  ] as [string, Record<string, string>, ConnectorsFile][]) {
    const x = await remPass1300(files, conn);
    assertEquals([x.sent, x.calls.length, x.failed.length, x.receipts[REM_NAME].courier.outcome], [[], 0, 1, "failed"], why);
  }
  // A hall's member Prop: the same.
  const hall = await remPass1300({ [REM_NAME]: rem1300() }, remConn1300({ mode: "hall" }));
  assertEquals(hall.sent, [REM_NAME], "a hall");
});

Deno.test("reminder (courier): one let go by the rule goes only while approval is off for that channel, never with a link, within the daily cap; the operator's goes either way", async () => {
  const rule = (o: Record<string, unknown> = {}) => rem1300({ decided_by: "rule", ...o });
  const on = await remPass1300({ [REM_NAME]: rule() }, remConn1300({ mine: true }));
  assertEquals([on.sent, on.calls.length, /approval is on/.test(on.failed[0]?.why ?? "")], [[], 0, true], "approval on now: not sent");
  const link = await remPass1300({ [REM_NAME]: rule({ text: "Reminder: see https://x.example" }) }, remConn1300({ mine: true, auto: true }));
  assertEquals([link.sent, link.calls.length, /link/.test(link.failed[0]?.why ?? "")], [[], 0, true], "a link: not without approval");
  const second = "rem-0a1b2c3d-5-1790000000000.json", third = "rem-0a1b2c3d-6-1790000000000.json";
  const capped = await remPass1300({ [REM_NAME]: rule(), [second]: rule(), [third]: rule() }, remConn1300({ mine: true, auto: true, cap: 2 }));
  assertEquals([capped.sent, capped.calls.length, capped.day.auto], [[REM_NAME, second], 2, 2], "two inside the cap, counted");
  assert(/daily cap of 2/.test(capped.failed[0]?.why ?? ""), JSON.stringify(capped.failed));
  const byOp = await remPass1300({ [REM_NAME]: rem1300({ text: "Reminder: see https://x.example" }) }, remConn1300({ mine: false }));
  assertEquals(byOp.sent, [REM_NAME], "approved by the operator: goes with its link, approval on or off");
});

Deno.test("reminder (courier): a send is claimed once: a stale claim is filed as interrupted and never sent again; a rate limit puts it back; any other name is left alone", async () => {
  const root = tmp1230(); const dir = `${root}/${HALL_OUT_DIR}`;
  try {
    Deno.mkdirSync(`${dir}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${dir}/approved/${REM_NAME}.sending`, rem1300());
    const old = new Date(now.getTime() - DISCORD_CLAIM_STALE_MS - 1000);
    Deno.utimeSync(`${dir}/approved/${REM_NAME}.sending`, old, old);
    Deno.writeTextFileSync(`${dir}/approved/${REPLY1230}.json`, answer1244());
    const seen: string[] = [];
    const r = await reminderPass(dir, now, (x) => { seen.push(x.text); return Promise.resolve({ ok: true, detail: "x" }); });
    assertEquals([seen, r.sent], [[], []], "the stale claim is not sent again");
    assertEquals(JSON.parse(Deno.readTextFileSync(`${dir}/failed/${REM_NAME}`)).courier.outcome, "interrupted");
    assertEquals(ls1230(`${dir}/approved`), [`${REPLY1230}.json`], "a hall answer is not this pass's");
    Deno.writeTextFileSync(`${dir}/approved/${REM_NAME}`, rem1300());
    const limited = await reminderPass(dir, now, () => Promise.resolve({ ok: false, retryAfterMs: 4000, error: "rate limited" }));
    assertEquals([limited.retryAfterMs, ls1230(`${dir}/approved`)], [4000, [`${REPLY1230}.json`, REM_NAME]], "put back for the next pass");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.44: courier.ts: a pass reads a hall into its own hall-in/, never a project folder, pages it by ID only, posts PROMPIT's approved answers from hall-out/, and reports the hall", async () => {
  const root = tmp1230(); const cpath = `${root}/connectors.json`;
  try {
    Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: true, destinations: [{ name: "hall", kind: "bot", channel: CH1230, read: { mode: "hall", project: "Home", allow_from: [USER1230], members: [{ address: "pip", project: "Shop" }], answers_auto: true } }], mine_daily_cap: 3 }, routes: [] }));
    const api = discordApi1230({ [CH1230]: [msg1230(1, { content: "@pip fix it" })] });
    const a = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, () => true, api.call);
    assertEquals(ls1230(`${root}/${HALL_IN_DIR}`), [`${sf1230(1)}.json`]);
    assertEquals(JSON.parse(Deno.readTextFileSync(`${root}/${HALL_IN_DIR}/${sf1230(1)}.json`)).mode, "hall");
    assertEquals(a.messages.map((m) => [m.title, m.priority]), [["Discord: 1 new in the hall hall", 3]]);
    assert(a.messages[0].message.includes(sf1230(1)) && !a.messages[0].message.includes("fix it"), "the page names the message, never its text: " + a.messages[0].message);
    Deno.mkdirSync(`${root}/${HALL_OUT_DIR}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${root}/${HALL_OUT_DIR}/approved/${sf1230(1)}.json`, answer1244({ reply_to: sf1230(1), text: "**PROMPIT:** done" }));
    const b = await discordPass(cfg1230(), cpath, a.state, now, recorder().post, undefined, () => true, api.call);
    const posts = api.calls.filter((c) => c.method === "POST");
    assertEquals(posts.map((p) => [p.path, (p.body as { content: string }).content]), [[`/channels/${CH1230}/messages`, "**PROMPIT:** done"]]);
    assertEquals([b.state.discord?.hall, b.messages], [{ hall: 1 }, []], "counted; a sent answer is not paged");
    const row = (b.status.destinations as { name: string; read: Record<string, unknown> }[]).find((d) => d.name === "hall")!;
    assertEquals([row.read.mode, row.read.members, row.read.answers_auto, row.read.answers_today, row.read.allow_from], ["hall", ["pip"], true, 1, 1]);
    assert(!JSON.stringify(b.status).includes("fix it") && !JSON.stringify(b.status).includes(USER1230), "no message and no person in the report");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.44: courier.ts: a command that changed something has its own words on the phone, and its detail stays off it by default", () => {
  const m = formatMessage({ seq: 1, ts: "2026-09-27T10:00:00Z", project: "Shop", kind: "discord-command", severity: "info", detail: "SECRET-DETAIL-1244", audit_head: "", prev: "" }, false, now);
  assert(m.title === "Command from Discord in Shop" && !/does not know yet/.test(m.message) && !m.message.includes("SECRET-DETAIL-1244"), JSON.stringify(m));
  assertEquals(kindLabel("discord-command"), "commands from Discord");
  // The scope's fix along the way: two kinds PROMPIT raised since v12.34 reached the phone as unknown.
  for (const kind of ["discord-read", "discord-gave-up"]) {
    const k = formatMessage({ seq: 1, ts: "2026-09-27T10:00:00Z", project: "Shop", kind, severity: "warn", detail: "x", audit_head: "", prev: "" }, false, now);
    assert(!/does not know yet/.test(k.message) && k.title.endsWith(" in Shop") && kindLabel(kind) !== kind, `${kind}: ${JSON.stringify(k)}`);
  }
});

Deno.test("discord v12.53: courier.ts: an image is fetched only when connectors.json says images are on AND this process may reach Discord's attachment host; a courier started before the switch fetches nothing and says a restart is needed", async () => {
  const root = tmp1230(); const inbox = `${root}/proj/inbox/discord`; const cpath = `${root}/connectors.json`;
  const conn = (images: boolean) => Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: true, mine_daily_cap: 3, ...(images ? { images: true } : {}), destinations: [
    { name: "support", kind: "bot", channel: CH1230, read: { mode: "support", project: "Shop" } },
    { name: "home", kind: "bot", channel: CH1230B, read: { mode: "butler", project: "Home", inbox, allow_from: [USER1230] } }] }, routes: [] }));
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const attach = [{ filename: "shot.png", size: png.length, url: `https://cdn.discordapp.com/attachments/${CH1230B}/9/shot.png?ex=1&is=2&hm=3` }];
  const fetched: string[] = [];
  const io = { fetch: (url: string) => { fetched.push(url); return Promise.resolve(new Response(png as BodyInit)); } };
  const api = () => discordApi1230({ [CH1230]: [msg1230(1, { attachments: attach })], [CH1230B]: [msg1230(2, { attachments: attach })] });
  const fresh = () => { try { Deno.removeSync(inbox, { recursive: true }); } catch { /* not made yet */ } fetched.length = 0; };
  try {
    // On, and the grant is there.
    conn(true);
    const a = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, () => true, api().call, io);
    assertEquals(ls1230(inbox), [`${sf1230(2)}-1.png`, `${sf1230(2)}.json`], "the Prop channel's message, with its image beside it");
    assertEquals(fetched.length, 1, "one download: the support channel's attachment is never fetched");
    assertEquals(ls1230(`${root}/${SUPPORT_IN_DIR}`), [`${sf1230(1)}.json`], "VALIDITY: the support message did arrive");
    assertEquals([a.status.images, a.status.images_net, a.status.restart_needed], [true, true, false]);
    assert(!JSON.stringify(a.status).includes("://"), "no address in the report");
    // On, but this process was started before the switch: it may reach discord.com and not the attachment host.
    fresh();
    const noCdn = (d: Deno.PermissionDescriptor) => !(d.name === "net" && String((d as { host?: unknown }).host) === "cdn.discordapp.com:443");
    const b = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, noCdn, api().call, io);
    assertEquals([ls1230(inbox), fetched.length], [[`${sf1230(2)}.json`], 0], "the message arrives; its picture is not asked for");
    assertEquals([b.status.images, b.status.images_net, b.status.restart_needed, b.status.permitted_net], [true, false, true, true], "and the report says a restart is needed");
    // Off: nothing is fetched whatever the process may reach, and the host is not even asked about.
    fresh(); conn(false);
    const asked: string[] = [];
    const c = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, (d) => { if (d.name === "net") asked.push(String((d as { host?: unknown }).host)); return true; }, api().call, io);
    assertEquals([ls1230(inbox), fetched.length, "images" in c.status, c.status.restart_needed, asked.includes("cdn.discordapp.com:443")], [[`${sf1230(2)}.json`], 0, false, false, false]);
    assert(asked.includes("discord.com:443"), "VALIDITY: the pass asked what it may reach");
    // On, but nothing is read into a Prop (a support channel only): the host is not wanted, so no restart is asked for.
    fresh();
    Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: true, mine_daily_cap: 3, images: true, destinations: [{ name: "support", kind: "bot", channel: CH1230, read: { mode: "support", project: "Shop" } }] }, routes: [] }));
    const d = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, noCdn, api().call, io);
    assertEquals([fetched.length, d.status.restart_needed], [0, false]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.75 (addendum g5-C10): a rate limit on a receipt sets the receipt's wait to Discord's own time, so the messages after it and the next passes do not ask into the limit", async () => {
  const root = tmp1230(); const dir = `${root}/in`;
  try {
    const dest = readDest1230("butler", dir);
    const rec = botRec1230((r) => r.method === "PUT" ? { status: 429, body: null, retryAfterMs: 3000 } : { status: 200, body: [msg1230(1), msg1230(2), msg1230(3)] });
    const puts = () => rec.calls.filter((c) => c.method === "PUT").length;
    const r = await readChannel(dest, TOKEN1230, freshReadState(dest.name, now), now, dir, rec.call, { on: false }, true);
    assertEquals(r.written.length, 3, "VALIDITY: the three messages are kept");
    assertEquals(puts(), 1, "one receipt asked for, not three into a rate limit");
    assertEquals(r.rs.receipt_retry_at, new Date(now.getTime() + 3000).toISOString(), "the wait is Discord's own time");
    assertEquals(r.rs.receipt_problem ?? null, null, "a rate limit is no refusal, and nothing is said as one");
    // A second later: still inside Discord's wait, no receipt is asked for; the message is kept all the same.
    const rec2 = botRec1230((r2) => r2.method === "PUT" ? { status: 204, body: null } : { status: 200, body: [msg1230(4)] });
    const soon = await readChannel(dest, TOKEN1230, r.rs, new Date(now.getTime() + 1000), dir, rec2.call, { on: false }, true);
    assertEquals([soon.written.length, rec2.calls.filter((c) => c.method === "PUT").length], [1, 0], "inside the wait: kept, no receipt asked for");
    // Past it, receipts are asked for again.
    const rec3 = botRec1230((r3) => r3.method === "PUT" ? { status: 204, body: null } : { status: 200, body: [msg1230(5)] });
    const later = await readChannel(dest, TOKEN1230, soon.rs, new Date(now.getTime() + 4000), dir, rec3.call, { on: false }, true);
    assertEquals([later.written.length, rec3.calls.filter((c) => c.method === "PUT").length, later.rs.receipt_retry_at], [1, 1, null], "past it: asked again, and the wait is cleared by the one that went");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord security hardening: periodic bot guild audit exposes non-secret summary and raises a latched priority-8 Gotify alert when unexpected servers exist", async () => {
  forgetDiscordAudit();
  const root = tmp1230(); const inbox = `${root}/proj/inbox/discord`; const cpath = `${root}/connectors.json`;
  try {
    writeConn1230(cpath, inbox);
    let guilds = [{ id: "777000000000000001", name: "My Private Server" }];
    const api: DiscordBotCall = (method, path) => {
      if (method === "GET" && path === "/users/@me") return Promise.resolve({ status: 200, body: { id: "555", username: "my_prop_bot" } });
      if (method === "GET" && path === "/users/@me/guilds?limit=200") return Promise.resolve({ status: 200, body: guilds });
      if (method === "GET" && /^\/channels\/\d+$/.test(path)) return Promise.resolve({ status: 200, body: { id: path.slice(10), type: 0, guild_id: "777000000000000001", last_message_id: null } });
      if (method === "GET" && /\/messages/.test(path)) return Promise.resolve({ status: 200, body: [] });
      return Promise.resolve({ status: 404, body: null });
    };
    // Clean: bot is only in the configured channel's server.
    const a = await discordPass(cfg1230(), cpath, state1230(), now, recorder().post, undefined, () => true, api);
    assertEquals(a.status.audit, { username: "my_prop_bot", guild_count: 1, extra_guilds: 0 });
    assertEquals(a.messages.filter((m) => /unexpected server/i.test(m.title)).length, 0, "no alert when all guilds match configured channels");
    // Unexpected server appears after cache expires -> priority-8 alert, latched on next pass.
    guilds = [{ id: "777000000000000001", name: "My Private Server" }, { id: "888000000000000002", name: "Strangers Server" }];
    const t2 = new Date(now.getTime() + DISCORD_AUDIT_MS + 1000);
    const b = await discordPass(cfg1230(), cpath, a.state, t2, recorder().post, undefined, () => true, api);
    assertEquals((b.status.audit as Record<string, unknown>).extra_guilds, 1);
    assertEquals(b.messages.filter((m) => /unexpected server/i.test(m.title)).map((m) => m.priority), [8], "priority-8 alert on unexpected server");
    assert(!JSON.stringify([b.status, b.messages]).includes("Strangers Server"), "foreign guild names are never stored in status or alerts");
    const c = await discordPass(cfg1230(), cpath, b.state, new Date(t2.getTime() + DISCORD_AUDIT_MS + 1000), recorder().post, undefined, () => true, api);
    assertEquals(c.messages.filter((m) => /unexpected server/i.test(m.title)).length, 0, "latched while unexpected server persists");
    // Removed -> latch clears so a future unexpected server alerts again.
    guilds = [{ id: "777000000000000001", name: "My Private Server" }];
    const d = await discordPass(cfg1230(), cpath, c.state, new Date(t2.getTime() + 2 * DISCORD_AUDIT_MS + 2000), recorder().post, undefined, () => true, api);
    assertEquals([(d.status.audit as Record<string, unknown>).extra_guilds, d.state.discord_guild_alert], [0, false]);
    // Direct unit check on auditDiscordBot and scrubDiscordToken.
    forgetDiscordAudit();
    const direct = await auditDiscordBot(
      { discord: { enabled: true, mine_daily_cap: 5, destinations: [{ name: "home", mine: true, kind: "bot", channel: CH1230 }] }, routes: [] },
      TOKEN1230, {}, now, api,
    );
    assertEquals(direct?.extra_guilds, 0);
    const scrubbed = scrubDiscordToken(`err https://discord.com/api/v10 token ${TOKEN1230} and another ${"A".repeat(24)}.GhJk3L.${"B".repeat(38)}`, TOKEN1230);
    assert(!scrubbed.includes(TOKEN1230) && !scrubbed.includes("A".repeat(24)) && !scrubbed.includes("://"), scrubbed);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord security hardening (review): a self-audit that got no answer is not asked again on the next pass, only after DISCORD_AUDIT_RETRY_MS; one that answers is kept as before", async () => {
  forgetDiscordAudit();
  let calls = 0, up = false;
  const api: DiscordBotCall = (_method, path) => {
    calls++;
    if (!up) return Promise.resolve({ status: 429, body: null, retryAfterMs: 5_000 });
    if (path === "/users/@me") return Promise.resolve({ status: 200, body: { id: "555", username: "my_prop_bot" } });
    if (path === "/users/@me/guilds?limit=200") return Promise.resolve({ status: 200, body: [{ id: "777000000000000001" }] });
    return Promise.resolve({ status: 200, body: { guild_id: "777000000000000001" } });
  };
  const audit = (at: Date) => auditDiscordBot(
    { discord: { enabled: true, mine_daily_cap: 5, destinations: [{ name: "home", mine: true, kind: "bot", channel: CH1230 }] }, routes: [] },
    TOKEN1230, {}, at, api,
  );
  try {
    assertEquals(await audit(now), null);
    assertEquals(calls, 2, "VALIDITY: the audit asked, and Discord gave it nothing");
    assertEquals(await audit(new Date(now.getTime() + 15_000)), null);
    assertEquals(await audit(new Date(now.getTime() + DISCORD_AUDIT_RETRY_MS - 1)), null);
    assertEquals(calls, 2, "not asked again inside the wait");
    up = true;
    const got = await audit(new Date(now.getTime() + DISCORD_AUDIT_RETRY_MS));
    assertEquals([got?.username, got?.guild_count, got?.extra_guilds], ["my_prop_bot", 1, 0], "asked again once the wait is over");
    const after = calls;
    await audit(new Date(now.getTime() + DISCORD_AUDIT_RETRY_MS + 15_000));
    assertEquals(calls, after, "an audit that answered is kept for DISCORD_AUDIT_MS, as before");
    // A clock that moved back since the failure does not hold the audit off for ever.
    forgetDiscordAudit();
    up = false; calls = 0;
    await audit(now);
    await audit(new Date(now.getTime() - 3_600_000));
    assertEquals(calls, 4, "asked again when the failure lies in the future");
  } finally { forgetDiscordAudit(); }
});
