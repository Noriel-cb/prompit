// The courier's Telegram (v12.50): offline like every courier test. Telegram's bot API is an injected TelegramCall, never
// api.telegram.org, and the permission test is injected too.
import {
  parseTelegramSettings, scrubTelegram, telegramPass, telegramText, telegramTokenFromText, telegramTokenProblem, withTelegramTokenPlaceholder,
  forgetTelegramAudit, telegramCallProblem, telegramPairingOpen, TELEGRAM_AUDIT_MS,
  TELEGRAM_IN_DIR, TELEGRAM_OUT_DIR, TELEGRAM_SEEN_MAX, TELEGRAM_TOKEN_PLACEHOLDER, TELEGRAM_PAIR_TRIES, TELEGRAM_PAIR_GUESSES,
  type TelegramAnswer, type TelegramCall, type TelegramSettings, type TelegramState,
} from "./telegram.ts";
import { DISCORD_CLAIM_STALE_MS } from "./discord.ts";
import { isTelegramKind } from "./telegram.ts";
import { telegramBotId } from "./telegram.ts";
import { deliverOutbox } from "./outbox.ts";
function exists(p: string): boolean { try { Deno.statSync(p); return true; } catch { return false; } }

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

const TOKEN = "123456789:AAEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrI";
const ME = "111111111", YOU = "222222222", STRANGER = "999999999";
const NOW = new Date("2026-10-09T10:00:00Z");

/** A stand-in for Telegram: answers getUpdates with `updates` (once), records every call, and answers sendMessage with
 *  `sendAnswer` (a fresh message ID each time) unless told otherwise. */
function fakeTelegram(updates: unknown[], sendAnswer?: (body: Record<string, unknown>) => TelegramAnswer): { call: TelegramCall; calls: { method: string; token: string; body: Record<string, unknown> }[] } {
  const calls: { method: string; token: string; body: Record<string, unknown> }[] = [];
  let given = false, msg = 5000;
  const call: TelegramCall = (method, token, body) => {
    calls.push({ method, token, body });
    if (method === "getUpdates") {
      const r = given ? [] : updates;
      given = true;
      return Promise.resolve({ status: 200, body: { ok: true, result: r } });
    }
    if (method === "getMe") return Promise.resolve({ status: 200, body: { ok: true, result: { username: "fake_prompit_bot", can_join_groups: false } } });
    if (method === "getWebhookInfo") return Promise.resolve({ status: 200, body: { ok: true, result: { url: "" } } });
    return Promise.resolve(sendAnswer ? sendAnswer(body) : { status: 200, body: { ok: true, result: { message_id: ++msg } } });
  };
  return { call, calls };
}

function update(uid: number, from: string, text: unknown, o: { chatType?: string; reply?: number; name?: string } = {}): unknown {
  return {
    update_id: uid,
    message: {
      message_id: uid + 70, date: 1791540000, chat: { id: Number(from), type: o.chatType ?? "private" },
      from: { id: Number(from), first_name: o.name ?? "Ann" }, ...(text === undefined ? {} : { text }),
      ...(o.reply ? { reply_to_message: { message_id: o.reply } } : {}),
    },
  };
}

function tmp(): string { return Deno.makeTempDirSync({ prefix: "courier1250tg_" }).replace(/\\/g, "/") + "/"; }
function ls(d: string): string[] { try { return [...Deno.readDirSync(d)].map((e) => e.name).sort(); } catch { return []; } }
function readJson(p: string): Record<string, unknown> { return JSON.parse(Deno.readTextFileSync(p)); }
const all = () => true;

function settings(dir: string, o: Partial<TelegramSettings> = {}): TelegramSettings {
  return { allow_ids: [ME, YOU], members: [{ address: "pip", project: "pip", outbox: dir + "pip/outbox" }, { address: "bo", project: "bo", outbox: dir + "bo/outbox" }], default: "pip", daily_cap: 20, auto_send: false, pair_code: "", images: false, ...o } as TelegramSettings;
}

Deno.test("telegram v12.50: settings are read only while on with a Prop; nobody listed yet is pairing, not off", () => {
  const m = [{ address: "pip", project: "pip", outbox: "/x/outbox" }];
  assertEquals(parseTelegramSettings(null), null);
  assertEquals(parseTelegramSettings({ enabled: false, allow_ids: [ME], members: m }), null, "off");
  assertEquals(parseTelegramSettings({ enabled: true, allow_ids: [ME], members: [] }), null, "no Prop to reach");
  const pairing = parseTelegramSettings({ enabled: true, allow_ids: [], members: m, default: "pip" })!;
  assertEquals([pairing.allow_ids, pairing.members.length], [[], 1], "on with nobody listed: pairing");
  const s = parseTelegramSettings({ enabled: true, allow_ids: [ME, ME, "@ann", "12a", " " + YOU + " "], members: [...m, { address: "PIP", project: "q", outbox: "/q" }, { address: "bad addr", project: "r", outbox: "/r" }], daily_cap: 9999 })!;
  assertEquals(s.allow_ids, [ME, YOU], "IDs are digits only, once each");
  assertEquals(s.members.map((x) => x.address), ["pip"], "an address once, and well formed");
  assertEquals([s.daily_cap, s.auto_send, s.default], [200, false, "pip"]);
});

Deno.test("telegram v12.50: the token is read from courier.json, its placeholder is no token, and a wrong one is said without quoting it", () => {
  assertEquals(telegramTokenFromText(JSON.stringify({ telegram_bot_token: TOKEN })), TOKEN);
  assertEquals(telegramTokenFromText(JSON.stringify({ telegram_bot_token: TELEGRAM_TOKEN_PLACEHOLDER })), "");
  assertEquals(telegramTokenFromText("{ not json"), null, "a file that does not parse keeps the last token");
  assertEquals(telegramTokenProblem(TOKEN), null);
  for (const bad of ["hello", "123:abc def", "https://api.telegram.org/bot" + TOKEN, "123456789AAEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrI"]) {
    const why = telegramTokenProblem(bad);
    assert(why && !why.includes(bad.slice(0, 12)), String(why));
  }
  const err = scrubTelegram(`error sending request for url (https://api.telegram.org/bot${TOKEN}/getUpdates): bot${TOKEN}; token ${TOKEN}`, TOKEN);
  assert(!err.includes(TOKEN) && !err.includes("AAEhBP0") && !err.includes("://"), err);
});

Deno.test("telegram v12.50: only private text from the list is written in; anyone else is listed by name and ID, never by what they wrote", async () => {
  const dir = tmp();
  try {
    const t = fakeTelegram([
      update(10, ME, "@bo fix the counter", { reply: 44 }),
      update(11, STRANGER, "SECRET-STRANGER-TEXT", { name: "Eve" }),
      update(12, ME, "group text", { chatType: "group" }),
      update(13, YOU, undefined),
      update(14, YOU, "hello"),
    ]);
    const r = await telegramPass(dir, settings(dir, { pair_code: "482913" }), TOKEN, undefined, NOW, t.call, all);
    assertEquals(ls(dir + TELEGRAM_IN_DIR), ["10.json", "14.json"], "two kept");
    const a = readJson(dir + TELEGRAM_IN_DIR + "/10.json");
    assertEquals([a.from, a.message_id, a.tg_ref, a.author_id, a.text, a.reply_to], ["telegram", "10", `${ME}:80`, ME, "@bo fix the counter", `${ME}:44`]);
    assertEquals(r.state.offset, 15, "past every update, kept or set aside");
    assertEquals(r.state.seen.map((s) => [s.id, s.name]), [[STRANGER, "Eve"]]);
    assertEquals([r.state.ignored, r.status.reading], [3, true]);
    const everything = JSON.stringify(r) + ls(dir).join() + ls(dir + TELEGRAM_IN_DIR).map((n) => Deno.readTextFileSync(dir + TELEGRAM_IN_DIR + "/" + n)).join();
    assert(!everything.includes("SECRET-STRANGER-TEXT"), "a stranger's words are kept nowhere");
    assert(!JSON.stringify(r.status).includes(TOKEN), "the token is never in the status");
    assertEquals(t.calls[0].body, { offset: 0, timeout: 0, limit: 50, allowed_updates: ["message"] });
    // The next pass asks from the new offset.
    const r2 = await telegramPass(dir, settings(dir, { pair_code: "482913" }), TOKEN, r.state, NOW, t.call, all);
    assertEquals(t.calls.filter((c) => c.method === "getUpdates").map((c) => c.body.offset), [0, 15]);
    assertEquals(r2.state.offset, 15);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: pairing (nobody listed) reads only to list who wrote, and sends nothing", async () => {
  const dir = tmp();
  try {
    Deno.mkdirSync(dir + "pip/outbox/approved", { recursive: true });
    Deno.writeTextFileSync(dir + "pip/outbox/approved/m1.json", JSON.stringify({ kind: "telegram", text: "hi", decided: "approve", decided_by: "operator" }));
    const t = fakeTelegram([update(20, ME, "hi bot", { name: "Me" })]);
    const r = await telegramPass(dir, settings(dir, { allow_ids: [], pair_code: "482913", pair_until: new Date(NOW.getTime() + 600_000).toISOString() }), TOKEN, undefined, NOW, t.call, all);
    assertEquals(ls(dir + TELEGRAM_IN_DIR), [], "nothing routed");
    assertEquals(r.state.seen.map((s) => s.id), [ME], "listed for the pairing step");
    assertEquals(t.calls.filter((c) => c.method === "sendMessage").length, 0, "nothing sent");
    assertEquals(ls(dir + "pip/outbox/failed"), ["m1.json"]);
    assert(/nobody is on the bot's list/.test(String((readJson(dir + "pip/outbox/failed/m1.json").courier as Record<string, unknown>).detail)));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: a reply goes only to the chat of the message it answers, and only while that person is listed", async () => {
  const dir = tmp();
  try {
    const t = fakeTelegram([update(30, YOU, "@pip status?")]);
    const s0 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t.call, all);
    const ob = dir + "pip/outbox/approved/";
    Deno.mkdirSync(ob, { recursive: true });
    Deno.writeTextFileSync(ob + "a.json", JSON.stringify({ kind: "telegram", text: "all green", reply_to: "30", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync(ob + "b.json", JSON.stringify({ kind: "telegram", text: "to someone forgotten", reply_to: "777", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync(ob + "c.json", JSON.stringify({ kind: "telegram", text: "a new message", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync(ob + "d.json", JSON.stringify({ kind: "telegram", text: "not decided" }));
    const r = await telegramPass(dir, settings(dir), TOKEN, s0.state, NOW, t.call, all);
    const sends = t.calls.filter((c) => c.method === "sendMessage").map((c) => c.body);
    assertEquals(sends, [
      { chat_id: Number(YOU), text: "@pip: all green", link_preview_options: { is_disabled: true }, reply_parameters: { message_id: 100, allow_sending_without_reply: true } },
      { chat_id: Number(ME), text: "@pip: a new message", link_preview_options: { is_disabled: true } },
    ], "the reply to its chat, the new message to the first person listed, labelled by the courier");
    assertEquals(ls(dir + "pip/outbox/sent"), ["a.json", "c.json"]);
    assertEquals(ls(dir + "pip/outbox/failed"), ["b.json", "d.json"]);
    assert(/no longer remembered/.test(String((readJson(dir + "pip/outbox/failed/b.json").courier as Record<string, unknown>).detail)), "never sent to someone else instead");
    assert(/not approved/.test(String((readJson(dir + "pip/outbox/failed/d.json").courier as Record<string, unknown>).detail)));
    assertEquals((readJson(dir + "pip/outbox/sent/a.json").courier as Record<string, unknown>).detail, `Telegram message ${YOU}:5001`);
    assertEquals([r.state.sent, r.state.failed], [2, 2]);
    // The person it answers is taken off the list: the reply is not sent.
    Deno.writeTextFileSync(ob + "e.json", JSON.stringify({ kind: "telegram", text: "late", reply_to: "30", decided: "approve", decided_by: "operator" }));
    const n = t.calls.length;
    await telegramPass(dir, settings(dir, { allow_ids: [ME] }), TOKEN, r.state, NOW, t.call, all);
    assertEquals(t.calls.slice(n).filter((c) => c.method === "sendMessage").length, 0);
    assert(/no longer on the bot's list/.test(String((readJson(dir + "pip/outbox/failed/e.json").courier as Record<string, unknown>).detail)));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: PROMPIT's answers go from its own telegram-out, approved by the operator or under the operator's rule", async () => {
  const dir = tmp();
  try {
    const t = fakeTelegram([update(40, ME, "/status")]);
    const s0 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t.call, all);
    const ap = dir + TELEGRAM_OUT_DIR + "/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    Deno.writeTextFileSync(ap + "40.json", JSON.stringify({ kind: "reply", to: "telegram", text: "PROMPIT: 2 Props", reply_to: "40", decided: "approve", decided_by: "telegram-auto" }));
    Deno.writeTextFileSync(ap + "41.json", JSON.stringify({ kind: "reply", to: "hall", text: "elsewhere", reply_to: "40", decided: "approve", decided_by: "operator" }));
    await telegramPass(dir, settings(dir), TOKEN, s0.state, NOW, t.call, all);
    const sends = t.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
    assertEquals(sends, ["PROMPIT: 2 Props"], "no address prefix on PROMPIT's own answer; another destination's is not sent");
    assertEquals(ls(dir + TELEGRAM_OUT_DIR + "/sent"), ["40.json"]);
    assertEquals(ls(dir + TELEGRAM_OUT_DIR + "/failed"), ["41.json"]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: under the operator's rule a Prop's message goes straight from its outbox, within the cap and never with a link", async () => {
  const dir = tmp();
  try {
    const ob = dir + "bo/outbox/";
    Deno.mkdirSync(ob, { recursive: true });
    Deno.writeTextFileSync(ob + "1.json", JSON.stringify({ kind: "telegram", text: "one" }));
    Deno.writeTextFileSync(ob + "2.json", JSON.stringify({ kind: "telegram", text: "see https://example.com" }));
    Deno.writeTextFileSync(ob + "3.json", JSON.stringify({ kind: "telegram", text: "three" }));
    Deno.writeTextFileSync(ob + "4.json", JSON.stringify({ kind: "message", to: "team", text: "Discord's, not this" }));
    const t = fakeTelegram([]);
    const r = await telegramPass(dir, settings(dir, { auto_send: true, daily_cap: 20 }), TOKEN, undefined, NOW, t.call, all);
    assertEquals(t.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text), ["@bo: one", "@bo: three"], "within the cap, all but the link");
    assertEquals(ls(ob), ["2.json", "4.json", "approved", "sent"], "the link waits for a person; Discord's is left alone");
    assertEquals([r.state.auto, (readJson(ob + "sent/1.json").courier as Record<string, unknown>).auto], [2, true]);
    // The cap: a new day's count of 0, a cap of 1, two waiting: the older goes.
    Deno.writeTextFileSync(ob + "5.json", JSON.stringify({ kind: "telegram", text: "five" }));
    Deno.writeTextFileSync(ob + "6.json", JSON.stringify({ kind: "telegram", text: "six" }));
    const tc = fakeTelegram([]);
    await telegramPass(dir, settings(dir, { auto_send: true, daily_cap: 1 }), TOKEN, undefined, NOW, tc.call, all);
    assertEquals(tc.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text), ["@bo: five"], "one, the cap, the oldest first");
    assert(exists(ob + "6.json"), "the one past the cap waits");
    // Without the rule nothing leaves the outbox by itself.
    const t2 = fakeTelegram([]);
    await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t2.call, all);
    assertEquals(t2.calls.filter((c) => c.method === "sendMessage").length, 0);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: a rate limit puts the message back and waits; five in a row and it is filed as failed", async () => {
  const dir = tmp();
  try {
    const ob = dir + "pip/outbox/approved/";
    Deno.mkdirSync(ob, { recursive: true });
    Deno.writeTextFileSync(ob + "x.json", JSON.stringify({ kind: "telegram", text: "hi", decided: "approve", decided_by: "operator" }));
    const t = fakeTelegram([], () => ({ status: 429, body: null, retryAfterMs: 3000 }));
    let st: TelegramState | undefined;
    let now = NOW.getTime();
    for (let i = 1; i <= 4; i++) {
      const r = await telegramPass(dir, settings(dir), TOKEN, st, new Date(now), t.call, all);
      st = r.state;
      assertEquals([ls(ob), st.retries["x.json"], !!st.retry_at], [["x.json"], i, true], "put back, pass " + i);
      // While it waits, Telegram is not asked at all.
      const n = t.calls.length;
      await telegramPass(dir, settings(dir), TOKEN, st, new Date(now + 1000), t.call, all);
      assertEquals(t.calls.length, n, "waits");
      now += 4000;
    }
    await telegramPass(dir, settings(dir), TOKEN, st, new Date(now), t.call, all);
    assertEquals([ls(ob), ls(dir + "pip/outbox/failed")], [[], ["x.json"]]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: an interrupted send is filed as failed once, never sent again", async () => {
  const dir = tmp();
  try {
    const ob = dir + "pip/outbox/approved/";
    Deno.mkdirSync(ob, { recursive: true });
    Deno.writeTextFileSync(ob + "y.json.sending", JSON.stringify({ kind: "telegram", text: "hi", decided: "approve", decided_by: "operator" }));
    const old = new Date(NOW.getTime() - DISCORD_CLAIM_STALE_MS - 1000);
    Deno.utimeSync(ob + "y.json.sending", old, old);
    const t = fakeTelegram([]);
    await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t.call, all);
    assertEquals(t.calls.filter((c) => c.method === "sendMessage").length, 0);
    assertEquals([ls(ob), ls(dir + "pip/outbox/failed")], [[], ["y.json"]]);
    assert(/UNKNOWN/.test(String((readJson(dir + "pip/outbox/failed/y.json").courier as Record<string, unknown>).detail)));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: no permission for Telegram or for a Prop's outbox is said as a restart, and nothing is asked or touched", async () => {
  const dir = tmp();
  try {
    const t = fakeTelegram([update(50, ME, "hi")]);
    const noNet = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t.call, (d) => d.name !== "net");
    assertEquals([noNet.status.restart_needed, t.calls.length], [true, 0]);
    const ob = dir + "bo/outbox/approved/";
    Deno.mkdirSync(ob, { recursive: true });
    Deno.writeTextFileSync(ob + "z.json", JSON.stringify({ kind: "telegram", text: "hi", decided: "approve", decided_by: "operator" }));
    const r = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t.call, (d) => !("path" in d && String(d.path).includes("/bo/")));
    assertEquals([r.status.restart_needed, r.status.unreadable], [true, ["bo"]]);
    assertEquals([ls(ob), t.calls.filter((c) => c.method === "sendMessage").length], [["z.json"], 0], "left alone until the restart");
    assertEquals(ls(dir + TELEGRAM_IN_DIR), ["50.json"], "the rest goes on");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: a refused token or a missing one is said, never quoted; Telegram is not asked without one", async () => {
  const dir = tmp();
  try {
    const t = fakeTelegram([]);
    const none = await telegramPass(dir, settings(dir), "", undefined, NOW, t.call, all);
    assertEquals([none.status.token, t.calls.length], ["missing", 0]);
    const bad = await telegramPass(dir, settings(dir), "hello", undefined, NOW, t.call, all);
    assertEquals([bad.status.token, t.calls.length], ["not a token", 0]);
    const refused: TelegramCall = () => Promise.resolve({ status: 401, body: { ok: false, description: "Unauthorized" } });
    const r = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, refused, all);
    assertEquals(r.status.reading, false);
    assert(/refused the bot token/.test(String(r.status.last_error)) && !String(r.status.last_error).includes(TOKEN), String(r.status.last_error));
    // Off: nothing is asked, and the status says so.
    const off = await telegramPass(dir, null, TOKEN, undefined, NOW, t.call, all);
    assertEquals([off.status.enabled, t.calls.length], [false, 0]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: a message that cannot be written is asked for again, not skipped", async () => {
  const dir = tmp();
  try {
    Deno.writeTextFileSync(dir + TELEGRAM_IN_DIR, "a file where the folder should be");
    const t = fakeTelegram([update(60, ME, "one"), update(61, ME, "two")]);
    const r = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t.call, all);
    assertEquals(r.state.offset, 0, "the offset did not move past it");
    assert(/could not write/.test(String(r.state.last_error)));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: the pairing list is bounded, newest first, one line a person", async () => {
  const dir = tmp();
  try {
    const ups = Array.from({ length: TELEGRAM_SEEN_MAX + 3 }, (_, i) => update(100 + i, String(300000000 + i), "x", { name: "P" + i }));
    ups.push(update(200, "300000000", "again", { name: "P0" }));
    const r = await telegramPass(dir, settings(dir, { pair_code: "482913" }), TOKEN, undefined, NOW, fakeTelegram(ups).call, all);
    assertEquals(r.state.seen.length, TELEGRAM_SEEN_MAX);
    assertEquals(r.state.seen[0].id, "300000000", "the newest first");
    assertEquals(new Set(r.state.seen.map((s) => s.id)).size, TELEGRAM_SEEN_MAX, "once each");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: courier.json gains the token's line once, and nothing else in it moves", () => {
  const text = "{\r\n  \"gotify_token\": \"abc\",\r\n  \"routes\": []\r\n}\r\n";
  const out = withTelegramTokenPlaceholder(text)!;
  assertEquals(JSON.parse(out), { gotify_token: "abc", routes: [], telegram_bot_token: TELEGRAM_TOKEN_PLACEHOLDER });
  assert(out.includes("\r\n  \"telegram_bot_token\""), "the file's own line ends");
  assertEquals(withTelegramTokenPlaceholder(out), null, "once");
  assertEquals(withTelegramTokenPlaceholder("{ broken"), null);
  assertEquals(withTelegramTokenPlaceholder("{}"), "{\n  \"telegram_bot_token\": \"PASTE-THE-TELEGRAM-BOT-TOKEN\"\n}");
});

Deno.test("telegram (Prop: Set a reminder when asked): a reminder goes from telegram-out only, to the private chat of the one person it is for while listed; by the rule only with approval off, no link, within the cap; never from a Prop's outbox", async () => {
  const dir = tmp();
  try {
    const ap = dir + TELEGRAM_OUT_DIR + "/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    const rem = (o: Record<string, unknown> = {}) => JSON.stringify({ kind: "reminder", to: "telegram", person: YOU, text: "Reminder: call mum", decided: "approve", decided_by: "operator", project: "pip", reminder: 1, ...o });
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-1-100.json", rem());
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-2-100.json", rem({ person: STRANGER }));
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-3-100.json", rem({ decided_by: "rule" }));
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-4-100.json", rem({ to: "slack" }));
    // A reminder written into a Prop's outbox (and even "approved" there) is not this kind's place: never sent.
    Deno.mkdirSync(dir + "pip/outbox/approved", { recursive: true });
    Deno.writeTextFileSync(dir + "pip/outbox/r.json", rem({ text: "FROM-OUTBOX" }));
    Deno.writeTextFileSync(dir + "pip/outbox/approved/r2.json", rem({ text: "FROM-OUTBOX-APPROVED" }));
    const t = fakeTelegram([]);
    const r = await telegramPass(dir, settings(dir, { auto_send: true }), TOKEN, undefined, NOW, t.call, all);
    const sends = t.calls.filter((c) => c.method === "sendMessage").map((c) => c.body);
    assertEquals(sends.map((b) => [b.chat_id, b.text]), [[Number(YOU), "Reminder: call mum"], [Number(YOU), "Reminder: call mum"]], "the operator's and the rule's, to that person's chat");
    assertEquals(sends[0].link_preview_options, { is_disabled: true });
    assert(!("reply_parameters" in sends[0]), "it answers no remembered message");
    assertEquals(ls(dir + TELEGRAM_OUT_DIR + "/sent"), ["rem-0a1b2c3d-1-100.json", "rem-0a1b2c3d-3-100.json"]);
    assertEquals(ls(dir + TELEGRAM_OUT_DIR + "/failed"), ["rem-0a1b2c3d-2-100.json", "rem-0a1b2c3d-4-100.json"], "someone off the list, another connector's");
    assertEquals([r.state.sent, r.state.auto], [2, 1], "the rule's counted as without approval");
    assert(!JSON.stringify(t.calls).includes("FROM-OUTBOX"), "nothing from a Prop's outbox");
    // By the rule: approval on now, a link, or past the cap: not sent.
    for (const [why, o, s] of [
      ["approval on", {}, { auto_send: false }],
      ["a link", { text: "Reminder: https://x.example" }, { auto_send: true }],
      ["the cap", {}, { auto_send: true, daily_cap: 0 }],
    ] as [string, Record<string, unknown>, Partial<TelegramSettings>][]) {
      Deno.writeTextFileSync(ap + "rem-0a1b2c3d-9-100.json", rem({ decided_by: "rule", ...o }));
      const tx = fakeTelegram([]);
      await telegramPass(dir, settings(dir, s), TOKEN, undefined, NOW, tx.call, all);
      assertEquals(tx.calls.filter((c) => c.method === "sendMessage").length, 0, why);
      assert(ls(dir + TELEGRAM_OUT_DIR + "/failed").some((n) => n.startsWith("rem-0a1b2c3d-9-100")), why);
    }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.50: the mail pass leaves a Telegram request alone, for this file to deliver", async () => {
  const root = Deno.makeTempDirSync({ prefix: "courier1250tgmail_" }).replace(/\\/g, "/");
  try {
    const outbox = `${root}/outbox`;
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/tg.json`, JSON.stringify({ kind: "telegram", text: "hi", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync(`${outbox}/approved/mail.json`, JSON.stringify({ kind: "email", to: ["boss@example.com"], subject: "s", body: "b", decided: "approve", decided_at: "2026-10-09T00:00:00Z", decided_by: "operator", request_sha256: "ab".repeat(32) }));
    const r = await deliverOutbox({ outbox, allow_to: ["boss@example.com"] }, { host: "x", port: 1, user: "u", pass: "p", from: "c@example.com" }, () => Promise.resolve({ ok: true as const, reply: "250 ok" }));
    assertEquals([r.sent, r.failed], [["mail.json"], []], "the mail went, the Telegram request was not even tried");
    assert(exists(`${outbox}/approved/tg.json`), "and is still where telegram.ts reads it");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("telegram v12.50: the courier's loop runs Telegram in a try of its own, before Discord, and reports it (SOURCE PIN: the loop needs a running courier)", () => {
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  const loop = src.slice(src.indexOf("export async function main()"));
  const tg = loop.indexOf("const t = await telegramPass(here, settings, tgToken, state.telegram, new Date());");
  const dc = loop.indexOf("const d = await discordPass(cfg, here + \"connectors.json\", state, new Date());");
  assert(tg > 0 && dc > tg, "Telegram's pass, then Discord's");
  const own = loop.slice(loop.lastIndexOf("try {", tg), loop.indexOf("} catch (e) { console.error(`[courier] telegram pass: ", tg));
  assert(own.includes("state = { ...state, telegram: t.state };") && own.includes("tgStatus = t.status;"), "its state kept, its status taken");
  assert(loop.includes("discord: d.status, ...(tgStatus ? { telegram: tgStatus } : {}),"), "reported beside Discord's");
  assert(loop.includes("tgToken = telegramTokenFromText(cfgText) ?? tgToken;"), "a courier.json that does not parse keeps the last token");
  assert(/state = \{ \.\.\.state, \.\.\.JSON\.parse\(Deno\.readTextFileSync\(statePath\)\) \}/.test(src), "Telegram's offset is kept across a restart");
});

Deno.test("telegram v12.50: a request's text is plain, bounded and free of control characters; only `telegram` requests are this file's", () => {
  assertEquals(telegramText("  hi\r\nthere "), { text: "hi\nthere" });
  assert("error" in telegramText(""));
  assert("error" in telegramText("a\u0007b"));
  assert("error" in telegramText("x".repeat(4001)));
  assertEquals([isTelegramKind(JSON.stringify({ kind: "telegram", text: "x" })), isTelegramKind(JSON.stringify({ kind: "message" })), isTelegramKind("nope")], [true, false, false]);
});

Deno.test("telegram v12.50 hardening (B4): the pairing code marks who sent it (never what else they wrote), their @username is kept, and a crowd cannot push the code holder off the list", async () => {
  const dir = tmp();
  try {
    const m = [{ address: "pip", project: "pip", outbox: "/x/outbox" }];
    assertEquals(parseTelegramSettings({ enabled: true, allow_ids: [], members: m, pair_code: "123456" })!.pair_code, "123456");
    assertEquals([parseTelegramSettings({ enabled: true, allow_ids: [], members: m, pair_code: "12345x" })!.pair_code, parseTelegramSettings({ enabled: true, allow_ids: [], members: m, pair_code: 123456 })!.pair_code], ["", ""], "six digits as text, or none");
    const named = (uid: number, from: string, text: string, name: string, username?: string) => {
      const u = update(uid, from, text, { name }) as { message: { from: Record<string, unknown> } };
      if (username !== undefined) u.message.from.username = username;
      return u;
    };
    const s = settings(dir, { allow_ids: [], pair_code: "482913" });
    const ups = [
      named(1, ME, " 482913 ", "Ann", "ann_real"),
      named(2, STRANGER, "hi, it is Ann", "Ann", "x"),
      named(3, ME, "hello again", "Ann", "ann_real"),
      named(4, YOU, "111111", "Bo"),
    ];
    const r = await telegramPass(dir, s, TOKEN, undefined, NOW, fakeTelegram(ups).call, all);
    const by = (id: string) => r.state.seen.find((x) => x.id === id)!;
    assertEquals([by(ME).code, by(ME).username, by(ME).name, by(STRANGER).code ?? null, by(STRANGER).username ?? null, by(YOU).code ?? null], ["482913", "ann_real", "Ann", null, null, null],
      "the operator marked through a later message; a stranger with the same name, a too-short @name and a wrong code are not");
    assert(!JSON.stringify(r.state).includes("hello again") && !JSON.stringify(r.state).includes("it is Ann") && !JSON.stringify(r.status).includes("hello again"), "never what they wrote");
    const crowd = Array.from({ length: TELEGRAM_SEEN_MAX + 3 }, (_, i) => update(10 + i, String(300000000 + i), "x", { name: "P" + i }));
    const r2 = await telegramPass(dir, s, TOKEN, r.state, NOW, fakeTelegram(crowd).call, all);
    assertEquals(r2.state.seen.length, TELEGRAM_SEEN_MAX);
    assert(r2.state.seen.some((x) => x.id === ME && x.code === "482913"), "the code holder is kept past a crowd");
    assertEquals(r2.state.seen[0].id, String(300000000 + TELEGRAM_SEEN_MAX + 2), "still the newest first");
    // A new code: the old mark is not the current code any more, and a crowd may now push that person off.
    const r3 = await telegramPass(dir, settings(dir, { allow_ids: [], pair_code: "555000" }), TOKEN, r2.state, NOW,
      fakeTelegram(Array.from({ length: TELEGRAM_SEEN_MAX }, (_, i) => update(40 + i, String(400000000 + i), "y", { name: "Q" + i }))).call, all);
    assert(!r3.state.seen.some((x) => x.id === ME), "an old code protects no one");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.69 (S17): a person's text and name lose the characters a reader cannot see but a model reads, as Discord's do", async () => {
  const dir = tmp();
  try {
    // A bidi override, a zero-width space, a tag character, a carriage return and a NUL; the zero-width joiner of an emoji stays.
    const t = fakeTelegram([update(10, ME, "@bo fix‮ it​ now\u{E0041}\r\nline two\u0000 \u{1F469}‍\u{1F4BB}", { name: "An‮n" })]);
    await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t.call, all);
    const a = readJson(dir + TELEGRAM_IN_DIR + "/10.json");
    assertEquals(a.text, "@bo fix it now\nline two \u{1F469}‍\u{1F4BB}");
    assertEquals(a.author_name, "Ann");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.69 (S19): the pairing code is taken after at most three wrong codes from one person and thirty from everyone, and a new code opens it again", async () => {
  const dir = tmp();
  const CODE = "482913";
  const run = async (st: unknown, ups: unknown[], code = CODE) => await telegramPass(dir, settings(dir, { allow_ids: [], pair_code: code }), TOKEN, st as never, NOW, fakeTelegram(ups).call, all);
  const who = (r: { state: { seen: { id: string; code?: string; guesses?: number }[] } }, id: string) => r.state.seen.find((s) => s.id === id);
  try {
    // Two wrong codes, then the right one: taken.
    let r = await run(undefined, [update(10, STRANGER, "111111"), update(11, STRANGER, "222222"), update(12, STRANGER, " " + CODE + " ")]);
    assertEquals([who(r, STRANGER)?.code, who(r, STRANGER)?.guesses, r.state.pair_guesses], [CODE, 2, { code: CODE, n: 2 }]);
    // Three wrong codes, then the right one: not taken, and counted.
    r = await run(undefined, [update(20, YOU, "111111"), update(21, YOU, "222222"), update(22, YOU, "333333"), update(23, YOU, CODE)]);
    assertEquals([who(r, YOU)?.code, who(r, YOU)?.guesses], [undefined, 4], "the fourth try, right or not, is a guess");
    assert(!("pair_closed" in r.status), "thirty in all not reached");
    // Words, or digits that are not six, are no guesses.
    r = await run(undefined, [update(30, ME, "hello"), update(31, ME, "12345"), update(32, ME, CODE)]);
    assertEquals([who(r, ME)?.code, who(r, ME)?.guesses], [CODE, undefined]);
    // Thirty wrong codes from many people: nobody is taken, the status says so.
    const many = Array.from({ length: TELEGRAM_PAIR_GUESSES }, (_, i) => update(100 + i, String(900000 + i), String(100000 + i)));
    r = await run(undefined, [...many, update(200, ME, CODE)]);
    assertEquals([r.state.pair_guesses?.n, who(r, ME)?.code, r.status.pair_closed], [TELEGRAM_PAIR_GUESSES + 1, undefined, true], "closed: even the right code marks nobody, and is counted as a guess");
    // A new code (a save in DEPLOY) opens it again, and old guesses do not count against it.
    const r2 = await run(r.state, [update(300, ME, "771100")], "771100");
    assertEquals([who(r2, ME)?.code, r2.status.pair_closed], ["771100", undefined]);
    assertEquals([TELEGRAM_PAIR_TRIES, TELEGRAM_PAIR_GUESSES], [3, 30]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

// v12.75: a token of another bot starts Telegram fresh; a new token for the same bot (BotFather /revoke) keeps everything.
Deno.test("telegram v12.75: another bot's token forgets the old bot's offset, references and pairing list before Telegram is asked; the same bot keeps them", async () => {
  const dir = tmp();
  const OTHER = "987654321:BBEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrJ";
  const SAMEBOT = TOKEN.split(":")[0] + ":ZZEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrK";
  // The bot's ID is the digits BEFORE the colon; with no colon there is no token, so no ID.
  assertEquals([telegramBotId(OTHER), telegramBotId("987654321"), telegramBotId("PASTE-YOUR-TOKEN"), telegramBotId(":abc")], ["987654321", null, null, null]);
  try {
    const t0 = fakeTelegram([update(500, ME, "@pip hello")]);
    const s0 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t0.call, all);
    assertEquals([s0.state.offset, s0.state.bot, Object.keys(s0.state.refs)], [501, TOKEN.split(":")[0], ["500"]], "VALIDITY: the old bot read up to 500 and is named");
    const kept: TelegramState = { ...s0.state, seen: [{ id: STRANGER, name: "x", at: NOW.toISOString() }], sent: 3 };
    // The same bot, a new token (with pairing open): nothing forgotten, and Telegram is asked from where it was.
    const t1 = fakeTelegram([]);
    const s1 = await telegramPass(dir, settings(dir, { pair_code: "482913" }), SAMEBOT, kept, NOW, t1.call, all);
    assertEquals([s1.state.offset, Object.keys(s1.state.refs), s1.state.seen.length, s1.status.bot_changed], [501, ["500"], 1, undefined], "same bot: kept");
    assertEquals(t1.calls[0].body.offset, 501);
    // Another bot: forgotten BEFORE the first call, so the new bot's lower numbers are asked for, not skipped.
    const t2 = fakeTelegram([update(7, ME, "@pip from the new bot")]);
    const s2 = await telegramPass(dir, settings(dir), OTHER, kept, NOW, t2.call, all);
    assertEquals(t2.calls[0].method, "getUpdates");
    assertEquals(t2.calls[0].body.offset, 0, "the new bot is asked from its start");
    assertEquals([s2.state.bot, s2.state.offset, s2.status.bot_changed, s2.state.seen.length, s2.state.sent], ["987654321", 8, true, 0, 3], "fresh for the new bot; the day's count stays");
    assertEquals(Object.keys(s2.state.refs), ["7"], "only the new bot's message can be answered");
    assert(exists(dir + TELEGRAM_IN_DIR + "/7.json"), "and its message is kept");
    // A state from before v12.75 names no bot: taken as this one's.
    const { bot: _b, ...old } = kept;
    const t3 = fakeTelegram([]);
    const s3 = await telegramPass(dir, settings(dir), OTHER, old as TelegramState, NOW, t3.call, all);
    assertEquals([t3.calls[0].body.offset, s3.state.bot, s3.status.bot_changed], [501, "987654321", undefined], "no bot recorded: adopted, nothing forgotten (RESET in DEPLOY does that)");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.75 (addendum g5-K7): a receipt is written through a temp file and a rename, never straight to its name where PROMPIT may read and delete it half written", async () => {
  const dir = tmp();
  const realWrite = Deno.writeTextFileSync, realRename = Deno.renameSync;
  const direct: string[] = [], renamed: string[] = [];
  const isReceipt = (p: string) => /\/telegram-out\/(sent|failed)\/[^/]+\.json$/.test(p.replaceAll("\\", "/"));
  let filed: { sent: string[]; failed: string[] } | null = null;
  try {
    // The first pass reads the message the answers reply to; the answers are filed after it, then a second pass sends them.
    const s0 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, fakeTelegram([update(40, ME, "/status")]).call, all);
    const ap = dir + TELEGRAM_OUT_DIR + "/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    Deno.writeTextFileSync(ap + "40.json", JSON.stringify({ kind: "reply", to: "telegram", text: "PROMPIT: 2 Props", reply_to: "40", decided: "approve", decided_by: "telegram-auto" }));
    Deno.writeTextFileSync(ap + "41.json", JSON.stringify({ kind: "reply", to: "hall", text: "elsewhere", reply_to: "40", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync = ((p: string | URL, data: string, o?: Deno.WriteFileOptions) => { if (isReceipt(String(p))) direct.push(String(p)); return realWrite(p, data, o); }) as typeof Deno.writeTextFileSync;
    Deno.renameSync = ((a: string | URL, b: string | URL) => { if (isReceipt(String(b))) renamed.push(String(b).replaceAll("\\", "/")); return realRename(a, b); }) as typeof Deno.renameSync;
    await telegramPass(dir, settings(dir), TOKEN, s0.state, NOW, fakeTelegram([]).call, all);
    filed = { sent: ls(dir + TELEGRAM_OUT_DIR + "/sent"), failed: ls(dir + TELEGRAM_OUT_DIR + "/failed") };
  } finally {
    Deno.writeTextFileSync = realWrite; Deno.renameSync = realRename;
    Deno.removeSync(dir, { recursive: true });
  }
  assertEquals(filed, { sent: ["40.json"], failed: ["41.json"] }, "VALIDITY: one receipt of each kind was filed");
  assertEquals(direct, [], "no receipt is written straight to its name");
  assertEquals(renamed.map((p) => p.split("/").slice(-2).join("/")).sort(), ["failed/41.json", "sent/40.json"], "each lands by a rename of a whole file");
});

import { forgetTelegramBot } from "./telegram.ts";

Deno.test("telegram v12.75 (addendum g5-C1b): a telegram-in/<number>.json already there that is ANOTHER message is kept, and the new one is written under a free number of its own (its message_id and reference key too); the same message again is written once", async () => {
  const dir = tmp();
  try {
    const inDir = dir + TELEGRAM_IN_DIR + "/";
    Deno.mkdirSync(inDir, { recursive: true });
    // Another bot's message 7, not yet taken by PROMPIT.
    Deno.writeTextFileSync(inDir + "7.json", JSON.stringify({ from: "telegram", message_id: "7", tg_ref: `${ME}:5`, author_id: ME, author_name: "Ann", at: "t", text: "the old bot's" }));
    const s0 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, fakeTelegram([update(7, ME, "@pip the new bot's")]).call, all);
    const names = ls(inDir);
    assertEquals(names.length, 2, "both are kept: " + names.join(","));
    assertEquals(readJson(inDir + "7.json").text, "the old bot's", "the one there is untouched");
    const mine = names.find((n) => n !== "7.json")!;
    const id = mine.slice(0, -5);
    assert(/^\d{1,15}$/.test(id) && id !== "7", "a free number: " + mine);
    const f = readJson(inDir + mine);
    assertEquals([f.text, f.tg_ref, f.message_id], ["@pip the new bot's", `${ME}:77`, id], "its own number is its message_id");
    assertEquals([Object.keys(s0.state.refs), s0.state.refs[id], s0.state.offset], [[id], [Number(ME), 77], 8], "a reply to it finds its chat under that number; the offset moves past the update");
    // Asked again after a pass that died before it saved its offset: the same message, written once.
    const again = await telegramPass(dir, settings(dir), TOKEN, { ...s0.state, offset: 0, refs: {} }, NOW, fakeTelegram([update(7, ME, "@pip the new bot's")]).call, all);
    assertEquals(ls(inDir), names, "no third file");
    assertEquals(Object.keys(again.state.refs), [id], "and it is still answerable by that number");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.76: a telegram-in/ file with this update's chat and number but another send time is ANOTHER message (another bot's, numbered from the start): the new one is written under a free number, whether that file holds the update's own number or another; the same message again is written once", async () => {
  const dir = tmp();
  const other = (num: string, ref: number, at: string, text: string) => JSON.stringify({ from: "telegram", message_id: num, tg_ref: `${ME}:${ref}`, author_id: ME, author_name: "Ann", at, text });
  const texts = (inDir: string) => ls(inDir).map((n) => String(readJson(inDir + n).text)).sort();
  try {
    const inDir = dir + TELEGRAM_IN_DIR + "/";
    Deno.mkdirSync(inDir, { recursive: true });
    // 1. Under the update's own number: the old bot's message with the same chat and number (77), sent days before.
    Deno.writeTextFileSync(inDir + "7.json", other("7", 77, "2026-09-30T08:00:00.000Z", "the old bot's"));
    const s0 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, fakeTelegram([update(7, ME, "@pip the new bot's")]).call, all);
    assertEquals(texts(inDir), ["@pip the new bot's", "the old bot's"], "both are kept");
    assertEquals(readJson(inDir + "7.json").text, "the old bot's", "the one there is untouched");
    // 2. Under another number: the update's own number (8) held by a different message, and the same chat and number (78)
    //    in 9.json, sent days before. Before v12.76 the new one was taken for 9.json and never written.
    Deno.writeTextFileSync(inDir + "8.json", other("8", 5, "2026-09-30T08:00:01.000Z", "a different one"));
    Deno.writeTextFileSync(inDir + "9.json", other("9", 78, "2026-09-30T08:00:02.000Z", "the old bot's 78"));
    const s1 = await telegramPass(dir, settings(dir), TOKEN, s0.state, NOW, fakeTelegram([update(8, ME, "@pip eight")]).call, all);
    assertEquals(texts(inDir).filter((t) => t === "@pip eight").length, 1, "written: " + texts(inDir).join(" | "));
    // 3. The same message asked for again (a pass that died before it saved its offset): written once.
    await telegramPass(dir, settings(dir), TOKEN, { ...s1.state, offset: 0, refs: {} }, NOW, fakeTelegram([update(8, ME, "@pip eight")]).call, all);
    assertEquals(texts(inDir).filter((t) => t === "@pip eight").length, 1, "no second copy");
    assertEquals(texts(inDir).length, 5, "nothing else changed");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.76: a receipt says which run of the numbering its post went out in (the state's epoch), sent or failed, so PROMPIT takes a reply to the post only within that run", async () => {
  const dir = tmp();
  try {
    const t = fakeTelegram([update(30, YOU, "@pip status?")]);
    const s0 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, t.call, all);
    const e0 = (s0.state as { epoch?: string }).epoch;
    assert(typeof e0 === "string" && e0.length > 0, "VALIDITY: the state has an epoch");
    const ob = dir + "pip/outbox/approved/";
    Deno.mkdirSync(ob, { recursive: true });
    Deno.writeTextFileSync(ob + "a.json", JSON.stringify({ kind: "telegram", text: "all green", reply_to: "30", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync(ob + "b.json", JSON.stringify({ kind: "telegram", text: "to someone forgotten", reply_to: "777", decided: "approve", decided_by: "operator" }));
    await telegramPass(dir, settings(dir), TOKEN, s0.state, NOW, t.call, all);
    const sent = readJson(dir + "pip/outbox/sent/a.json").courier as Record<string, unknown>;
    assertEquals([sent.detail, sent.epoch], [`Telegram message ${YOU}:5001`, e0], "the post's receipt");
    assertEquals((readJson(dir + "pip/outbox/failed/b.json").courier as Record<string, unknown>).epoch, e0, "and a failed one");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.75 (addendum g5-K1b): the state has an epoch, a fresh random id written into every message file; it is new when the numbering starts from the beginning (a state made afresh, another bot, a reset) and kept otherwise", async () => {
  const dir = tmp();
  const OTHER = "987654321:BBEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrJ";
  const ep = (s: unknown) => (s as { epoch?: string }).epoch;
  try {
    const s0 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, fakeTelegram([update(500, ME, "@pip hello")]).call, all);
    const e0 = ep(s0.state)!;
    assert(typeof e0 === "string" && /^[A-Za-z0-9_-]{4,40}$/.test(e0), "a state it had to make has one: " + e0);
    assertEquals(readJson(dir + TELEGRAM_IN_DIR + "/500.json").epoch, e0, "written into the message file");
    const s1 = await telegramPass(dir, settings(dir), TOKEN, s0.state, NOW, fakeTelegram([update(501, ME, "@pip again")]).call, all);
    assertEquals([ep(s1.state), readJson(dir + TELEGRAM_IN_DIR + "/501.json").epoch], [e0, e0], "the same numbering: the same epoch");
    const s2 = await telegramPass(dir, settings(dir), OTHER, s1.state, NOW, fakeTelegram([update(7, ME, "@pip from the new bot")]).call, all);
    assert(typeof ep(s2.state) === "string" && ep(s2.state) !== e0, "another bot: a new epoch");
    assertEquals(readJson(dir + TELEGRAM_IN_DIR + "/7.json").epoch, ep(s2.state), "and its messages carry it");
    assert(ep(forgetTelegramBot(s2.state)) !== ep(s2.state) && typeof ep(forgetTelegramBot(s2.state)) === "string", "a reset: a new epoch");
    // A state from before epochs keeps its numbering and is given one.
    const { epoch: _gone, ...old } = s1.state as TelegramState & { epoch?: string };
    const s3 = await telegramPass(dir, settings(dir), TOKEN, old as TelegramState, NOW, fakeTelegram([]).call, all);
    assertEquals([s3.state.offset, typeof ep(s3.state)], [502, "string"], "its place kept, an epoch given");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram security hardening: time-bounded pairing closes cleanly, rejects bots and mismatched chat/from IDs, and pages once per day on stranger probes", async () => {
  forgetTelegramAudit();
  const dir = tmp();
  try {
    const until = new Date(NOW.getTime() + 10 * 60_000).toISOString();
    const open = settings(dir, { pair_code: "482913", pair_until: until });
    assertEquals([telegramPairingOpen(open, NOW), telegramPairingOpen(open, new Date(NOW.getTime() + 10 * 60_000 + 1))], [true, false], "10-minute pairing window expires");
    // While pairing is open, a real human stranger is listed; a bot sender and mismatched chat.id are rejected.
    const botUp = { update_id: 100, message: { message_id: 1, date: 1791540000, chat: { id: Number(ME), type: "private" }, from: { id: Number(ME), is_bot: true, first_name: "EvilBot" }, text: "run rm" } };
    const mismatchUp = { update_id: 101, message: { message_id: 2, date: 1791540000, chat: { id: Number(YOU), type: "private" }, from: { id: Number(ME), first_name: "Spoof" }, text: "wrong chat" } };
    const r0 = await telegramPass(dir, open, TOKEN, undefined, NOW, fakeTelegram([botUp, mismatchUp, update(102, STRANGER, "hi", { name: "Eve" })]).call, all);
    assertEquals(ls(dir + TELEGRAM_IN_DIR), [], "bot and mismatched chat/from are rejected even when from.id is on allow_ids");
    assertEquals(r0.state.seen.map((s) => s.id), [STRANGER], "stranger recorded only while pairing is open");
    // After pairing expires: seen is cleared, new stranger probes are NOT recorded in seen, and Gotify gets one alert per day without leaking text/name.
    const expired = new Date(NOW.getTime() + 11 * 60_000);
    const r1 = await telegramPass(dir, open, TOKEN, r0.state, expired, fakeTelegram([update(103, STRANGER, "SCAM-TEXT", { name: "Scammer" })]).call, all);
    assertEquals([r1.state.seen.length, r1.state.strangers_today, r1.status.pairing_open], [0, 1, false], "expired pairing clears seen and ignores strangers");
    assertEquals(r1.messages.filter((m) => m.title === "Unknown Telegram user messaged your bot").length, 1, "one Gotify alert for stranger probe");
    assertEquals(r1.messages.find((m) => m.title === "Unknown Telegram user messaged your bot")?.priority, 5);
    assert(!JSON.stringify(r1.messages).includes("SCAM-TEXT") && !JSON.stringify(r1.messages).includes("Scammer"), "alert leaks neither message text nor sender name");
    // Second probe on the same day does not alert again.
    const r2 = await telegramPass(dir, open, TOKEN, r1.state, new Date(expired.getTime() + 60_000), fakeTelegram([update(104, STRANGER, "again")]).call, all);
    assertEquals([r2.state.strangers_today, r2.messages.filter((m) => m.title === "Unknown Telegram user messaged your bot").length], [2, 0], "once a day latch");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram security hardening: periodic getMe/getWebhookInfo audit and latched priority-8 alerts on 409 Conflict, 401 Unauthorized, and active webhook (never leaking URL or token)", async () => {
  forgetTelegramAudit();
  const dir = tmp();
  try {
    // 1. Active webhook detected by getWebhookInfo -> red status + latched priority-8 alert, webhook URL never leaked.
    const hookUrl = "https://attacker.example/steal-secret-path";
    const withHook: TelegramCall = (method) => {
      if (method === "getUpdates") return Promise.resolve({ status: 200, body: { ok: true, result: [] } });
      if (method === "getMe") return Promise.resolve({ status: 200, body: { ok: true, result: { username: "my_rand_bot", can_join_groups: true } } });
      if (method === "getWebhookInfo") return Promise.resolve({ status: 200, body: { ok: true, result: { url: hookUrl } } });
      return Promise.resolve({ status: 200, body: { ok: true, result: true } });
    };
    const a1 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, withHook, all);
    assertEquals(a1.status.audit, { username: "my_rand_bot", can_join_groups: true, webhook_set: true });
    assertEquals(a1.messages.filter((m) => /webhook/i.test(m.title)).map((m) => m.priority), [8], "priority-8 webhook alert");
    assert(!JSON.stringify([a1.status, a1.messages, a1.state]).includes("attacker.example"), "webhook URL is never leaked");
    // Latched on subsequent pass inside cache window and after refresh.
    const a2 = await telegramPass(dir, settings(dir), TOKEN, a1.state, new Date(NOW.getTime() + TELEGRAM_AUDIT_MS + 1000), withHook, all);
    assertEquals(a2.messages.filter((m) => /webhook/i.test(m.title)).length, 0, "webhook alert latches");
    // 2. 409 Conflict -> latched priority-8 alert.
    const conflict: TelegramCall = (method) => {
      if (method === "getUpdates") return Promise.resolve({ status: 409, body: { ok: false, description: "Conflict: terminated by other getUpdates request" } });
      return Promise.resolve({ status: 200, body: { ok: true, result: {} } });
    };
    const c1 = await telegramPass(dir, settings(dir), TOKEN, a2.state, NOW, conflict, all);
    assertEquals(c1.messages.filter((m) => /conflict/i.test(m.title)).map((m) => m.priority), [8], "409 raises priority-8 alert");
    const c2 = await telegramPass(dir, settings(dir), TOKEN, c1.state, NOW, conflict, all);
    assertEquals(c2.messages.filter((m) => /conflict/i.test(m.title)).length, 0, "409 alert latches");
    // 3. 401 Unauthorized -> latched priority-8 alert, and telegramCallProblem scrubs tokens/URLs.
    const unauth: TelegramCall = () => Promise.resolve({ status: 401, body: { ok: false, description: `Unauthorized https://api.telegram.org/bot${TOKEN}/getUpdates` } });
    const u1 = await telegramPass(dir, settings(dir), TOKEN, undefined, NOW, unauth, all);
    assertEquals(u1.messages.filter((m) => /refused/i.test(m.title)).map((m) => m.priority), [8], "401 raises priority-8 alert");
    assert(!JSON.stringify([u1.status, u1.messages]).includes(TOKEN), "token never in status or alert");
    const prob = telegramCallProblem({ status: 500, body: { ok: false, description: `bad https://api.telegram.org/bot${TOKEN}/x` } }, TOKEN);
    assert(!prob.includes(TOKEN) && !prob.includes("://"), "telegramCallProblem scrubs token and URL: " + prob);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});
