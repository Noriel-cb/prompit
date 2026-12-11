// PROMPIT courier — progress (v12.70): the receipt under a kept message, and one status line per task, edited in place.
// Offline like every courier test: Discord's and Telegram's APIs are injected recorders, and every call they see is
// checked against the only shapes the courier may send.
import {
  parseStatusLine, statusWords, statusPass, deliverDiscordStatus, readChannel, freshReadState, parseConnectorsFile, freshStatusBook,
  botEdit, botReact, discordStatus, freshDiscordDay, SUPPRESS_EMBEDS,
  STATUS_OUT_DIR, STATUS_PHASES, STATUS_EDIT_GAP_MS, STATUS_EDITS_MAX, STATUS_POSTS_PER_DAY, RECEIPT_EMOJI, RECEIPT_EMOJI_PATH, RECEIPT_RETRY_MS, KEPT_MAX,
  type ConnectorsFile, type DiscordBotCall, type DiscordBotAnswer, type DiscordDestination, type DiscordReadState, type StatusBook, type StatusLine,
} from "./discord.ts";
import { telegramPass, telegramWait, parseTelegramSettings, TELEGRAM_WAIT_MAX_S, type TelegramCall, type TelegramAnswer, type TelegramSettings } from "./telegram.ts";
import { passIntervalMs, FAST_READ_SECONDS, discordPass, freshState } from "./courier.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function exists(p: string): boolean { try { Deno.statSync(p); return true; } catch { return false; } }

const TOKEN = "MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GhJk3L.xYz9_Qw8-ErTy7UiOp5AsDfGhJkLzXcVb";
const CH = "123456789012345678";
const USER = "111111111111111111";
const STRANGER_ID = "222222222222222222";
const MSG = "423456789012345678";
const sf = (k: number) => (BigInt("1300000000000000000") + BigInt(k)).toString();

/** Every Discord call the courier may make, by its shape. A call that matches none fails the test that saw it. */
const DISCORD_SHAPES: [string, RegExp][] = [
  ["GET", /^\/channels\/\d{17,20}$/],
  ["GET", /^\/channels\/\d{17,20}\/messages\?after=\d+&limit=100$/],
  ["GET", /^\/users\/@me$/],
  ["GET", /^\/users\/@me\/guilds\?limit=200$/],
  ["POST", /^\/channels\/\d{17,20}\/messages$/],
  ["PUT", new RegExp(`^/channels/\\d{17,20}/messages/\\d{17,20}/reactions/${RECEIPT_EMOJI_PATH.replace(/%/g, "%")}/@me$`)],
  ["PATCH", /^\/channels\/\d{17,20}\/messages\/\d{1,25}$/],
];
interface Rec { method: string; path: string; body?: unknown }
function discordRec(answer: (r: Rec, n: number) => DiscordBotAnswer): { call: DiscordBotCall; calls: Rec[] } {
  const calls: Rec[] = [];
  return {
    calls,
    call: (method, path, _token, body) => {
      const r = { method, path, body };
      calls.push(r);
      if (!DISCORD_SHAPES.some(([m, re]) => m === method && re.test(path))) throw new Error(`a call the courier may not make: ${method} ${path}`);
      return Promise.resolve(answer(r, calls.length));
    },
  };
}

function tmp(): string { return Deno.makeTempDirSync({ prefix: "progress1270_" }).replaceAll("\\", "/") + "/"; }
function butlerDest(inbox: string, mode: "butler" | "hall" | "support" = "butler"): DiscordDestination {
  return {
    name: "home", mine: false, kind: "bot", channel: CH,
    read: {
      mode, project: "Home", ...(mode === "butler" ? { inbox } : {}), allow_from: mode === "support" ? [] : [USER], per_author_hour: 30, daily_files: 300, reply_daily_cap: 200,
      ...(mode === "hall" ? { members: [{ address: "pip", project: "Home" }] } : {}),
    },
  };
}
function connOf(dest: DiscordDestination, progress: boolean, enabled = true): ConnectorsFile {
  return { discord: { enabled, destinations: [dest], mine_daily_cap: 20, ...(progress ? { progress: true as const } : {}) }, routes: [] };
}
function writeStatus(dir: string, name: string, o: Record<string, unknown>): string {
  Deno.mkdirSync(dir + STATUS_OUT_DIR, { recursive: true });
  const p = `${dir}${STATUS_OUT_DIR}/${name}`;
  Deno.writeTextFileSync(p, JSON.stringify(o));
  return p;
}
const line = (over: Record<string, unknown> = {}) => ({ kind: "status", via: "discord", to: "home", reply_to: MSG, phase: "queued", final: false, at: new Date().toISOString(), ...over });
const keptReads = (ids: string[] = [MSG]): Record<string, DiscordReadState> => ({ [CH]: { ...freshReadState("home", new Date()), kept: ids } });

Deno.test("progress v12.70: a status file holds only a phase and whole numbers, and anything else is refused whole", () => {
  const name = `discord-${MSG}.json`;
  const ok = parseStatusLine(line({ phase: "working", step: 3, mins: 2 }), name);
  assert("item" in ok, JSON.stringify(ok));
  assertEquals(ok.item, { via: "discord", to: "home", reply_to: MSG, phase: "working", step: 3, mins: 2, retry_mins: 0, outcome: "", final: false });
  const refused: [Record<string, unknown>, string][] = [
    [line({ text: "anything a model wrote" }), "a text field"],
    [line({ words: "x" }), "any other field"],
    [line({ phase: "hacked" }), "an unknown phase"],
    [line({ step: 2.5 }), "a fraction"],
    [line({ step: -1 }), "a negative number"],
    [line({ step: "3" }), "a number as text"],
    [line({ mins: 1e9 }), "a number out of range"],
    [line({ outcome: "sent" }), "an outcome on a phase that is not done"],
    [line({ phase: "done", outcome: "maybe" }), "an unknown outcome"],
    [line({ via: "telegram" }), "a connector other than its name's"],
    [line({ reply_to: "523456789012345678" }), "a message other than its name's"],
    [line({ to: "Home Channel!" }), "a destination that is no nickname"],
    [line({ final: "yes" }), "final as text"],
    [line({ kind: "message" }), "another kind"],
  ];
  for (const [o, what] of refused) assert("error" in parseStatusLine(o, name), `${what} is refused`);
  assert("error" in parseStatusLine(line(), `discord-${MSG}.txt`), "a name that is not a status file's");
  assert("error" in parseStatusLine({ ...line(), via: "telegram", to: "home" }, `telegram-${MSG}.json`), "a Telegram line names no Discord destination");
  assert("item" in parseStatusLine({ ...line(), via: "telegram", to: "telegram", reply_to: "42" }, "telegram-42.json"), "a Telegram line");
  assert("error" in parseStatusLine([line()], name) && "error" in parseStatusLine(null, name) && "error" in parseStatusLine("x", name), "not an object");
  // The words: one fixed sentence per phase, with nothing in them but letters, digits and plain punctuation.
  for (const phase of STATUS_PHASES) {
    for (const outcome of phase === "done" ? ["sent", "approval", "none"] as const : [""] as const) {
      const s: StatusLine = { via: "discord", to: "home", reply_to: MSG, phase, step: 7, mins: 12, retry_mins: 4, outcome, final: false };
      const w = statusWords(s);
      assert(/^[A-Za-z0-9 .,:']+$/.test(w) && w.length < 100, `${phase}/${outcome}: ${w}`);
    }
  }
  assertEquals(statusWords({ via: "discord", to: "home", reply_to: MSG, phase: "working", step: 3, mins: 0, retry_mins: 0, outcome: "", final: false }), "Working: step 3, under a minute in.");
  assertEquals(statusWords({ via: "discord", to: "home", reply_to: MSG, phase: "done", step: 0, mins: 4, retry_mins: 0, outcome: "approval", final: true }), "Done in 4 min. The reply waits for the operator's approval.");
});

Deno.test("progress v12.70: switched off, or Discord off, a status file is removed unsent", async () => {
  for (const conn of [connOf(butlerDest("/x"), false), connOf(butlerDest("/x"), true, false)]) {
    const dir = tmp();
    try {
      const p = writeStatus(dir, `discord-${MSG}.json`, line());
      const rec = discordRec(() => ({ status: 200, body: { id: "9001" } }));
      const book = await deliverDiscordStatus(dir, conn, TOKEN, undefined, keptReads(), new Date(), rec.call);
      assertEquals([rec.calls.length, exists(p), book.posted], [0, false, 0], JSON.stringify(conn.discord));
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

Deno.test("progress v12.70: a line answers only a message the courier kept, in a channel the bot reads for a Prop", async () => {
  const cases: [string, ConnectorsFile, Record<string, DiscordReadState>, Record<string, unknown>][] = [
    ["a message not kept", connOf(butlerDest("/x"), true), keptReads([]), line()],
    ["a message kept in no channel state", connOf(butlerDest("/x"), true), {}, line()],
    ["a support channel", connOf(butlerDest("/x", "support"), true), keptReads(), line()],
    ["a destination that is not there", connOf(butlerDest("/x"), true), keptReads(), line({ to: "elsewhere" })],
    ["a webhook destination", { discord: { enabled: true, destinations: [{ name: "home", mine: false }], mine_daily_cap: 20, progress: true }, routes: [] }, keptReads(), line()],
  ];
  for (const [what, conn, reads, o] of cases) {
    const dir = tmp();
    try {
      const p = writeStatus(dir, `discord-${MSG}.json`, o);
      const rec = discordRec(() => ({ status: 200, body: { id: "9001" } }));
      const book = await deliverDiscordStatus(dir, conn, TOKEN, undefined, reads, new Date(), rec.call);
      assertEquals([rec.calls.length, exists(p), book.refused, book.posted], [0, false, 1, 0], what);
      assert(!!book.last_refused, what);
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
  // Without a usable bot token, nothing is posted either.
  const dir = tmp();
  try {
    writeStatus(dir, `discord-${MSG}.json`, line());
    const rec = discordRec(() => ({ status: 200, body: { id: "9001" } }));
    const book = await deliverDiscordStatus(dir, connOf(butlerDest("/x"), true), "", undefined, keptReads(), new Date(), rec.call);
    assertEquals([rec.calls.length, book.refused], [0, 1], "no token");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("progress v12.70: posted once as a reply, edited only through the ID Discord answered with, at most once per 20 s, and the last line ends it", async () => {
  for (const mode of ["butler", "hall"] as const) {
    const dir = tmp();
    try {
      const conn = connOf(butlerDest("/x", mode), true);
      const rec = discordRec((r) => r.method === "POST" ? { status: 200, body: { id: "900100000000000001" } } : { status: 200, body: {} });
      const t0 = Date.now();
      const at = (s: number) => new Date(t0 + s * 1000);
      const p = writeStatus(dir, `discord-${MSG}.json`, line());
      let book: StatusBook = await deliverDiscordStatus(dir, conn, TOKEN, undefined, keptReads(), at(0), rec.call);
      assertEquals(rec.calls.length, 1, mode);
      const post = rec.calls[0];
      assertEquals([post.method, post.path], ["POST", `/channels/${CH}/messages`]);
      const body = post.body as Record<string, unknown>;
      assertEquals(body.content, "**PROMPIT:** Got it. Starting soon.");
      assertEquals(body.message_reference, { message_id: MSG, fail_if_not_exists: false }, "a reply to the message");
      assertEquals(body.allowed_mentions, { parse: [] }, "mentions off");
      assertEquals([exists(p), book.posted, book.posts[`discord-${MSG}`]?.id], [true, 1, "900100000000000001"], "not final: the file stays for the next line");
      book = await deliverDiscordStatus(dir, conn, TOKEN, book, keptReads(), at(1), rec.call);
      assertEquals(rec.calls.length, 1, "the same words are not sent again");
      writeStatus(dir, `discord-${MSG}.json`, line({ phase: "working", step: 1 }));
      book = await deliverDiscordStatus(dir, conn, TOKEN, book, keptReads(), at(5), rec.call);
      assertEquals([rec.calls.length, exists(p)], [1, true], "within 20 s of the last change: it waits");
      book = await deliverDiscordStatus(dir, conn, TOKEN, book, keptReads(), at(STATUS_EDIT_GAP_MS / 1000 + 1), rec.call);
      assertEquals(rec.calls.length, 2);
      assertEquals([rec.calls[1].method, rec.calls[1].path], ["PATCH", `/channels/${CH}/messages/900100000000000001`], "the courier's own message, in its own channel");
      assertEquals((rec.calls[1].body as Record<string, unknown>).content, "**PROMPIT:** Working: step 1, under a minute in.");
      writeStatus(dir, `discord-${MSG}.json`, line({ phase: "done", mins: 4, outcome: "sent", final: true }));
      book = await deliverDiscordStatus(dir, conn, TOKEN, book, keptReads(), at(STATUS_EDIT_GAP_MS / 1000 + 2), rec.call);
      assertEquals(rec.calls.length, 2, "the last line waits 3 s after the one before");
      book = await deliverDiscordStatus(dir, conn, TOKEN, book, keptReads(), at(STATUS_EDIT_GAP_MS / 1000 + 5), rec.call);
      assertEquals([rec.calls.length, rec.calls[2].method, rec.calls[2].path], [3, "PATCH", `/channels/${CH}/messages/900100000000000001`]);
      assertEquals((rec.calls[2].body as Record<string, unknown>).content, "**PROMPIT:** Done in 4 min. The reply is on its way.");
      assertEquals([exists(p), book.posts[`discord-${MSG}`]?.edits], [false, 2], "the last line removes its file");
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

Deno.test("progress v12.70: edits stop at their cap but the last line goes; a deleted line is not posted again; the daily cap", async () => {
  const dir = tmp();
  try {
    const conn = connOf(butlerDest("/x"), true);
    const key = `discord-${MSG}`;
    const t = Date.now();
    const old = (edits: number): StatusBook => ({ ...freshStatusBook(), posts: { [key]: { where: CH, id: "900100000000000001", text: "**PROMPIT:** Got it. Starting soon.", at: t - 60_000, edits } } });
    const rec = discordRec(() => ({ status: 200, body: {} }));
    const p = writeStatus(dir, `${key}.json`, line({ phase: "working", step: 9 }));
    await deliverDiscordStatus(dir, conn, TOKEN, old(STATUS_EDITS_MAX), keptReads(), new Date(t), rec.call);
    assertEquals([rec.calls.length, exists(p)], [0, true], "past the cap, only the last line is sent");
    writeStatus(dir, `${key}.json`, line({ phase: "stopped", mins: 3, final: true }));
    await deliverDiscordStatus(dir, conn, TOKEN, old(STATUS_EDITS_MAX), keptReads(), new Date(t), rec.call);
    assertEquals([rec.calls.length, rec.calls[0]?.method, exists(p)], [1, "PATCH", false]);
    // Deleted in Discord: the entry is dropped, the file removed, and nothing is posted in its place.
    const gone = discordRec(() => ({ status: 404, body: { code: 10008 } }));
    writeStatus(dir, `${key}.json`, line({ phase: "working", step: 2 }));
    const b = await deliverDiscordStatus(dir, conn, TOKEN, old(0), keptReads(), new Date(t), gone.call);
    assertEquals([gone.calls.length, gone.calls[0].method, Object.hasOwn(b.posts, key), exists(p)], [1, "PATCH", false, false]);
    // The day's lines are capped.
    writeStatus(dir, `${key}.json`, line());
    const capped = await deliverDiscordStatus(dir, conn, TOKEN, { ...freshStatusBook(), day: localDayOf(new Date(t)), posted: STATUS_POSTS_PER_DAY }, keptReads(), new Date(t), rec.call);
    assertEquals([rec.calls.length, exists(p), capped.refused], [1, false, 1], "over the day's cap: refused, not posted");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});
function localDayOf(d: Date): string { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }

Deno.test("progress v12.70: a rate limit holds the lines back, and no answer at all keeps them for the next pass", async () => {
  const dir = tmp();
  try {
    const conn = connOf(butlerDest("/x"), true);
    const t = new Date();
    const p = writeStatus(dir, `discord-${MSG}.json`, line());
    const limited = discordRec(() => ({ status: 429, body: null, retryAfterMs: 30_000 }));
    const b = await deliverDiscordStatus(dir, conn, TOKEN, undefined, keptReads(), t, limited.call);
    assertEquals([limited.calls.length, exists(p), b.posted, b.retry_at], [1, true, 0, new Date(t.getTime() + 30_000).toISOString()]);
    await deliverDiscordStatus(dir, conn, TOKEN, b, keptReads(), new Date(t.getTime() + 5_000), limited.call);
    assertEquals(limited.calls.length, 1, "nothing is asked while the wait holds");
    const silent = discordRec(() => ({ status: 0, body: null, error: "network down" }));
    const s = await deliverDiscordStatus(dir, conn, TOKEN, undefined, keptReads(), t, silent.call);
    assertEquals([silent.calls.length, exists(p), s.posted], [1, true, 0], "kept for the next pass");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("progress v12.70: a status file PROMPIT rewrote while the courier used it is kept for the next pass", async () => {
  const dir = tmp();
  try {
    const name = `discord-${MSG}.json`;
    const p = writeStatus(dir, name, line({ phase: "done", mins: 1, outcome: "none", final: true }));
    const book = await statusPass({
      dir, via: "discord", on: true, book: undefined, now: new Date(), prefix: "",
      check: () => null,
      post: () => { Deno.writeTextFileSync(p, JSON.stringify(line({ phase: "retry", mins: 1, retry_mins: 2, final: true }))); return Promise.resolve({ ok: true, where: CH, id: "900100000000000001" }); },
      edit: () => Promise.resolve({ ok: true }),
    });
    assertEquals([exists(p), book.posted], [true, 1], "the newer line was not removed with the older");
    // And a refused file is removed only while it holds what was read: the same rule.
    const stale = writeStatus(dir, name, line({ text: "x" }));
    await statusPass({ dir, via: "discord", on: true, book: undefined, now: new Date(), prefix: "", check: () => null, post: () => Promise.resolve({ ok: false, error: "x" }), edit: () => Promise.resolve({ ok: true }) });
    assertEquals(exists(stale), false, "a refused file is removed");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("progress v12.70: the receipt goes under a kept message of someone who may write, after its file, and only with progress on", async () => {
  const msg = (k: number, author = USER) => ({ id: sf(k), type: 0, content: `hello ${k}`, timestamp: "2026-10-24T10:00:01.000000+00:00", author: { id: author, username: "alice" }, attachments: [] });
  const run = async (mode: "butler" | "hall" | "support", progress: boolean, list: unknown[], rsIn?: DiscordReadState, now = new Date(), put: (r: Rec) => DiscordBotAnswer = () => ({ status: 204, body: null })) => {
    const root = tmp();
    const dir = root + "in";
    const dest = butlerDest(dir, mode);
    let fileThere: boolean[] = [];
    const rec = discordRec((r) => {
      if (r.method === "PUT") { const id = r.path.split("/")[4]; fileThere.push(exists(`${dir}/${id}.json`)); return put(r); }
      return { status: 200, body: list };
    });
    try {
      const r = await readChannel(dest, TOKEN, rsIn ?? { ...freshReadState("home", now), after: sf(0) }, now, dir, rec.call, { on: false }, progress);
      return { ...r, calls: rec.calls, fileThere };
    } finally { Deno.removeSync(root, { recursive: true }); fileThere = []; }
  };
  for (const mode of ["butler", "hall"] as const) {
    const on = await run(mode, true, [msg(1)]);
    assertEquals(on.calls.map((c) => c.method), ["GET", "PUT"], mode);
    assertEquals(on.calls[1].path, `/channels/${CH}/messages/${sf(1)}/reactions/${RECEIPT_EMOJI_PATH}/@me`);
    assertEquals(RECEIPT_EMOJI_PATH, "%F0%9F%91%80");
    assertEquals([on.fileThere, on.rs.kept], [[true], [sf(1)]], "after its file is written; remembered as kept");
    const off = await run(mode, false, [msg(1)]);
    assertEquals([off.calls.map((c) => c.method), off.rs.kept], [["GET"], undefined], "off: no receipt, nothing remembered");
    const stranger = await run(mode, true, [msg(1, STRANGER_ID)]);
    assertEquals([stranger.calls.map((c) => c.method), stranger.rs.kept], [["GET"], undefined], "not under Who may write: nothing");
  }
  const sup = await run("support", true, [{ ...msg(1), author: { id: STRANGER_ID, username: "x" } }]);
  assertEquals([sup.written.length, sup.calls.map((c) => c.method), sup.rs.kept], [1, ["GET"], undefined], "a support channel's asker gets none");
  // A refusal (no Add Reactions) is said, and no receipt is asked for again within the hour; then it is.
  const t = new Date();
  const refused = await run("butler", true, [msg(1)], undefined, t, () => ({ status: 403, body: { code: 50013 } }));
  assert(/Add Reactions/.test(refused.rs.receipt_problem ?? ""), String(refused.rs.receipt_problem));
  assertEquals(refused.rs.receipt_retry_at, new Date(t.getTime() + RECEIPT_RETRY_MS).toISOString());
  const soon = await run("butler", true, [msg(2)], { ...refused.rs }, new Date(t.getTime() + 10 * 60_000));
  assertEquals([soon.calls.map((c) => c.method), soon.rs.kept], [["GET"], [sf(1), sf(2)]], "within the hour: kept, but no receipt asked for");
  const later = await run("butler", true, [msg(3)], { ...soon.rs }, new Date(t.getTime() + RECEIPT_RETRY_MS + 60_000));
  assertEquals([later.calls.map((c) => c.method), later.rs.receipt_problem], [["GET", "PUT"], null], "asked again after the hour");
  // A rate limit or no answer skips this one receipt and is not latched as a problem. v12.75 (review g5 C10): a rate limit's
  // own wait is the receipt's wait (Discord's time, here 1000 ms), and the read is not held back by it.
  const limited = await run("butler", true, [msg(1)], undefined, t, () => ({ status: 429, body: null, retryAfterMs: 1000 }));
  assertEquals([limited.rs.receipt_problem ?? null, limited.rs.receipt_retry_at ?? null, limited.rs.retry_at], [null, new Date(t.getTime() + 1000).toISOString(), null], "a rate-limited receipt waits Discord's time and holds no read back");
  // The kept list is capped.
  const many = await run("butler", true, [msg(KEPT_MAX + 1)], { ...freshReadState("home", t), after: sf(0), kept: Array.from({ length: KEPT_MAX }, (_, i) => sf(i + 1)) });
  assertEquals([many.rs.kept?.length, many.rs.kept?.at(-1), many.rs.kept?.[0]], [KEPT_MAX, sf(KEPT_MAX + 1), sf(2)]);
});

/* ---- Telegram ---- */
const TG_TOKEN = "123456789:AAEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrI";
const ME = "111111111", STRANGER = "999999999";
const TG_SHAPES = new Set(["getUpdates", "sendMessage", "setMessageReaction", "editMessageText", "getMe", "getWebhookInfo"]);
function tgSettings(dir: string, progress: boolean, allow = [ME]): TelegramSettings {
  return { allow_ids: allow, members: [{ address: "pip", project: "pip", outbox: dir + "pip/outbox" }], default: "pip", daily_cap: 20, auto_send: false, pair_code: "", images: false, progress };
}
function tgRec(updates: unknown[]): { call: TelegramCall; calls: { method: string; body: Record<string, unknown> }[] } {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  return {
    calls,
    call: (method, _token, body) => {
      calls.push({ method, body });
      if (!TG_SHAPES.has(method)) throw new Error(`a Telegram call the courier may not make here: ${method}`);
      const a: TelegramAnswer = method === "getUpdates" ? { status: 200, body: { ok: true, result: updates } }
        : method === "sendMessage" ? { status: 200, body: { ok: true, result: { message_id: 555 } } }
        : method === "getMe" ? { status: 200, body: { ok: true, result: { username: "test_bot", can_join_groups: false } } }
        : method === "getWebhookInfo" ? { status: 200, body: { ok: true, result: { url: "" } } }
        : { status: 200, body: { ok: true, result: true } };
      return Promise.resolve(a);
    },
  };
}
// A fixed date, as telegram_test.ts gives: the courier knows a message asked for again by its date (sameTelegramMessage),
// so two copies of one update must carry the same one, whichever second each was built in.
const tgUpdate = (uid: number, from = ME, msgId = 70) => ({ update_id: uid, message: { message_id: msgId, date: 1791540000, chat: { id: Number(from), type: "private" }, from: { id: Number(from), first_name: "Op" }, text: "hello" } });

Deno.test("progress v12.70: Telegram's receipt goes under a message from someone on the list, once, and only with progress on", async () => {
  for (const progress of [true, false]) {
    const dir = tmp();
    try {
      const rec = tgRec([tgUpdate(41), tgUpdate(42, STRANGER)]);
      const r = await telegramPass(dir, tgSettings(dir, progress), TG_TOKEN, undefined, new Date(), rec.call, () => true);
      const reacts = rec.calls.filter((c) => c.method === "setMessageReaction");
      if (progress) {
        assertEquals(reacts.length, 1, "the listed person's message only");
        assertEquals(reacts[0].body, { chat_id: Number(ME), message_id: 70, reaction: [{ type: "emoji", emoji: RECEIPT_EMOJI }] });
        assert(exists(`${dir}telegram-in/41.json`), "its file was written");
        // Asked again (a pass that died before saving its offset): the file is there, and no second receipt.
        const again = tgRec([tgUpdate(41)]);
        await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, undefined, new Date(), again.call, () => true);
        assertEquals(again.calls.filter((c) => c.method === "setMessageReaction").length, 0, "once");
      } else assertEquals(reacts.length, 0, "off: none");
      assertEquals(r.state.offset, 43);
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

Deno.test("progress v12.70: Telegram's status line is a reply in the person's chat, edited only through the ID Telegram answered with", async () => {
  const dir = tmp();
  try {
    const t0 = Date.now();
    const rec = tgRec([tgUpdate(41)]);
    let st = (await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, undefined, new Date(t0), rec.call, () => true)).state;
    const empty = tgRec([]);
    const p = writeStatus(dir, "telegram-41.json", { kind: "status", via: "telegram", to: "telegram", reply_to: "41", phase: "waiting", final: false });
    st = (await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, st, new Date(t0 + 1000), empty.call, () => true)).state;
    const sends = empty.calls.filter((c) => c.method === "sendMessage");
    assertEquals(sends.length, 1);
    assertEquals(sends[0].body, { chat_id: Number(ME), text: "PROMPIT: Got it. Waiting its turn: another task is running.", link_preview_options: { is_disabled: true }, reply_parameters: { message_id: 70, allow_sending_without_reply: true } });
    assertEquals([exists(p), st.status?.posts["telegram-41"]?.id, st.status?.posts["telegram-41"]?.where], [true, "555", ME]);
    writeStatus(dir, "telegram-41.json", { kind: "status", via: "telegram", to: "telegram", reply_to: "41", phase: "done", mins: 2, outcome: "none", final: true });
    const later = tgRec([]);
    st = (await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, st, new Date(t0 + 1000 + STATUS_EDIT_GAP_MS), later.call, () => true)).state;
    const edits = later.calls.filter((c) => c.method === "editMessageText");
    assertEquals(edits.map((c) => c.body), [{ chat_id: Number(ME), message_id: 555, text: "PROMPIT: Done in 2 min. No reply was written.", link_preview_options: { is_disabled: true } }]);
    assertEquals(exists(p), false);
    // A line for a message the courier never kept, or for a person taken off the list, is refused.
    for (const [settings, uid] of [[tgSettings(dir, true), "77"], [tgSettings(dir, true, ["333333333"]), "41"]] as const) {
      const q = writeStatus(dir, `telegram-${uid}.json`, { kind: "status", via: "telegram", to: "telegram", reply_to: uid, phase: "queued" });
      const none = tgRec([]);
      const s2 = (await telegramPass(dir, settings, TG_TOKEN, st, new Date(t0 + 60_000), none.call, () => true)).state;
      assertEquals([none.calls.filter((c) => c.method !== "getUpdates").length, exists(q)], [0, false], uid);
      assert((s2.status?.refused ?? 0) > (st.status?.refused ?? 0), "counted as refused");
    }
    // Off: the file goes, unsent.
    const q = writeStatus(dir, "telegram-41.json", { kind: "status", via: "telegram", to: "telegram", reply_to: "41", phase: "queued" });
    const off = tgRec([]);
    await telegramPass(dir, tgSettings(dir, false), TG_TOKEN, st, new Date(t0 + 120_000), off.call, () => true);
    assertEquals([off.calls.filter((c) => c.method !== "getUpdates").length, exists(q)], [0, false]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("progress v12.70: the wait asks Telegram with the pass's own offset, never moves it, ends at a new message, and sleeps otherwise", async () => {
  let clock = 1_000_000;
  const slept: number[] = [];
  const sleep = (n: number) => { slept.push(n); clock += n; return Promise.resolve(); };
  const now = () => clock;
  const rec = (answer: (n: number, body: Record<string, unknown>) => TelegramAnswer, holds = true) => {
    const calls: Record<string, unknown>[] = [];
    const call: TelegramCall = (method, _t, body) => {
      if (method !== "getUpdates") throw new Error("only getUpdates");
      calls.push(body);
      if (holds) clock += Number(body.timeout) * 1000;
      return Promise.resolve(answer(calls.length, body));
    };
    return { call, calls };
  };
  // Nothing comes: it asks until the wait is over, each time with the same offset and a hold inside the limit.
  const quiet = rec(() => ({ status: 200, body: { ok: true, result: [] } }));
  assertEquals(await telegramWait(TG_TOKEN, 42, 25_000, null, quiet.call, sleep, now), null);
  assert(quiet.calls.length >= 3 && quiet.calls.every((b) => b.offset === 42 && Number(b.timeout) >= 1 && Number(b.timeout) <= TELEGRAM_WAIT_MAX_S && b.limit === 1), JSON.stringify(quiet.calls));
  // A message: it ends at once, on that update.
  const t1 = clock;
  const comes = rec(() => ({ status: 200, body: { ok: true, result: [{ update_id: 42 }] } }), false);
  assertEquals([await telegramWait(TG_TOKEN, 42, 5_000, null, comes.call, sleep, now), clock - t1, comes.calls.length], [42, 0, 1]);
  // The same update again (the pass could not take it): the rest is slept, it is not asked again.
  const t2 = clock;
  const stuck = rec(() => ({ status: 200, body: { ok: true, result: [{ update_id: 42 }] } }), false);
  assertEquals([await telegramWait(TG_TOKEN, 42, 5_000, 42, stuck.call, sleep, now), clock - t2, stuck.calls.length], [null, 5_000, 1]);
  // A refusal (another reader, a rate limit) and an empty answer that was not held both sleep the rest.
  for (const a of [{ status: 409, body: { ok: false } }, { status: 429, body: null, retryAfterMs: 3000 }, { status: 0, body: null, error: "down" }]) {
    const t3 = clock;
    const r = rec(() => a as TelegramAnswer, false);
    assertEquals([await telegramWait(TG_TOKEN, 7, 5_000, null, r.call, sleep, now), clock - t3, r.calls.length], [null, 5_000, 1], JSON.stringify(a));
  }
  const t4 = clock;
  const fast = rec(() => ({ status: 200, body: { ok: true, result: [] } }), false);
  assertEquals([await telegramWait(TG_TOKEN, 7, 5_000, null, fast.call, sleep, now), clock - t4, fast.calls.length], [null, 5_000, 1], "not held: not asked again in a loop");
});

Deno.test("progress v12.70: passes come every 5 s while the bot reads a Discord channel, and every poll_seconds otherwise", () => {
  const reading = connOf(butlerDest("/x"), false);
  assertEquals(FAST_READ_SECONDS, 5);
  assertEquals(passIntervalMs(15, reading, TOKEN), 5_000);
  assertEquals(passIntervalMs(3, reading, TOKEN), 3_000, "a shorter poll_seconds stands");
  assertEquals(passIntervalMs(15, reading, ""), 15_000, "no bot token: nothing is read");
  assertEquals(passIntervalMs(15, connOf(butlerDest("/x"), false, false), TOKEN), 15_000, "Discord off");
  assertEquals(passIntervalMs(15, { discord: { enabled: true, destinations: [{ name: "me", mine: true }], mine_daily_cap: 20 }, routes: [] }, TOKEN), 15_000, "webhooks only");
  assertEquals(passIntervalMs(15, null, TOKEN), 15_000);
  assertEquals(passIntervalMs(15, { error: "x" }, TOKEN), 15_000);
});

Deno.test("progress v12.70: connectors.json's switch is read only as true, for Discord and for Telegram", () => {
  const file = (d: Record<string, unknown>) => parseConnectorsFile(JSON.stringify({ discord: { enabled: true, destinations: [], ...d }, routes: [] }));
  const on = file({ progress: true }), text = file({ progress: "yes" }), none = file({});
  assert(!("error" in on) && !("error" in text) && !("error" in none));
  assertEquals([on.discord.progress, text.discord.progress, none.discord.progress], [true, undefined, undefined]);
  const tg = (p: unknown) => parseTelegramSettings({ enabled: true, allow_ids: [ME], members: [{ address: "pip", project: "pip", outbox: "/x/outbox" }], progress: p })?.progress;
  assertEquals([tg(true), tg("yes"), tg(undefined)], [true, false, false]);
});

/* ---- v12.70, after the seen-to-fail run: what it found untested ---- */

Deno.test("progress v12.70: a line left six hours is from a task PROMPIT no longer runs: removed, not posted; a final line still goes", async () => {
  const dir = tmp();
  try {
    const posts: string[] = [];
    const pass = () => statusPass({ dir, via: "discord", on: true, book: undefined, now: new Date(), prefix: "", check: () => null,
      post: (_s, t) => { posts.push(t); return Promise.resolve({ ok: true, where: CH, id: "1" }); }, edit: () => Promise.resolve({ ok: true }) });
    const old = new Date(Date.now() - 7 * 3_600_000);
    const p = writeStatus(dir, `discord-${MSG}.json`, line());
    Deno.utimeSync(p, old, old);
    await pass();
    assertEquals([posts.length, exists(p)], [0, false], "stale: removed, not posted");
    const q = writeStatus(dir, `discord-${MSG}.json`, line());
    await pass();
    assertEquals(posts.length, 1, "VALIDITY: a fresh one is posted");
    const r = writeStatus(dir, `discord-${MSG}.json`, line({ reply_to: MSG, phase: "done", outcome: "none", final: true }));
    Deno.utimeSync(r, old, old);
    const book = await statusPass({ dir, via: "discord", on: true, book: undefined, now: new Date(), prefix: "", check: () => null,
      post: (_s, t) => { posts.push(t); return Promise.resolve({ ok: true, where: CH, id: "2" }); }, edit: () => Promise.resolve({ ok: true }) });
    assertEquals([posts.length, book.posted, exists(q)], [2, 1, false], "a final line, however old, still says how it ended");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("progress v12.70: an edit goes with mentions and link previews off; a receipt or an edit for an ID that is not one is never asked", async () => {
  const rec = discordRec(() => ({ status: 200, body: {} }));
  assertEquals((await botEdit(rec.call, TOKEN, CH, MSG, "PROMPIT: x")).ok, true);
  assertEquals([rec.calls[0].method, rec.calls[0].body], ["PATCH", { content: "PROMPIT: x", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }]);
  const none = discordRec(() => ({ status: 204, body: null }));
  for (const [c, m] of [["12", MSG], [CH, "1/../2"], [CH, ""], [CH + "0000", MSG]]) {
    assertEquals((await botReact(none.call, TOKEN, c, m)).ok, false, `receipt ${c} ${m}`);
    assertEquals((await botEdit(none.call, TOKEN, c, m, "x")).ok, false, `edit ${c} ${m}`);
  }
  assertEquals(none.calls.length, 0, "nothing was asked of Discord");
});

Deno.test("progress v12.70: the courier's report says why a receipt cannot be given in a channel", () => {
  const why = "the bot may not react in this channel: give it Add Reactions (and Read Message History) (Discord code 50013)";
  const rep = (rs: Partial<DiscordReadState>) => {
    const st = discordStatus(connOf(butlerDest("/x"), true), {}, freshDiscordDay(), { net: true, unreadable: [] }, null, { token: TOKEN, reads: { [CH]: { ...freshReadState("home", new Date()), ...rs } } });
    return ((st.destinations as Record<string, unknown>[])[0].read as Record<string, unknown>);
  };
  assertEquals(rep({ receipt_problem: why }).receipt_problem, why);
  assertEquals("receipt_problem" in rep({}), false, "VALIDITY: nothing when there is nothing to say");
});

/** A Telegram recorder whose answers a test may replace, method by method. */
function tgCall(over: (method: string, body: Record<string, unknown>) => TelegramAnswer | null, updates: unknown[] = []): { call: TelegramCall; calls: { method: string; body: Record<string, unknown> }[] } {
  const base = tgRec(updates);
  return { calls: base.calls, call: (method, token, body) => { const a = over(method, body); if (a) { base.calls.push({ method, body }); return Promise.resolve(a); } return base.call(method, token, body); } };
}

Deno.test("progress v12.70: a refused Telegram receipt is said and not asked again for an hour; the message still arrives", async () => {
  const dir = tmp();
  try {
    const t0 = Date.now();
    const refused = tgCall((m) => m === "setMessageReaction" ? { status: 400, body: { ok: false, error_code: 400, description: "Bad Request: REACTION_INVALID" } } : null, [tgUpdate(41)]);
    const a = await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, undefined, new Date(t0), refused.call, () => true);
    assertEquals(refused.calls.filter((c) => c.method === "setMessageReaction").length, 1, "VALIDITY: asked once");
    assert(exists(`${dir}telegram-in/41.json`), "the message arrived");
    assert(/refused/.test(String(a.state.receipt_problem)) && a.state.receipt_retry_at === new Date(t0 + RECEIPT_RETRY_MS).toISOString(), JSON.stringify([a.state.receipt_problem, a.state.receipt_retry_at]));
    assert(/refused/.test(String(a.status.receipt_problem)), "the report says so");
    const soon = tgCall(() => null, [tgUpdate(42, ME, 71)]);
    const b = await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, a.state, new Date(t0 + 10 * 60_000), soon.call, () => true);
    assertEquals([soon.calls.filter((c) => c.method === "setMessageReaction").length, exists(`${dir}telegram-in/42.json`)], [0, true], "within the hour: taken, no receipt asked for");
    const later = tgCall(() => null, [tgUpdate(43, ME, 72)]);
    const c = await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, b.state, new Date(t0 + RECEIPT_RETRY_MS + 60_000), later.call, () => true);
    assertEquals([later.calls.filter((x) => x.method === "setMessageReaction").length, c.state.receipt_problem], [1, null], "asked again after the hour");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("progress v12.70: Telegram's answer to an edit: the same words already is no failure; a line deleted in the chat is forgotten", async () => {
  const dir = tmp();
  try {
    const t0 = Date.now();
    let st = (await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, undefined, new Date(t0), tgRec([tgUpdate(41)]).call, () => true)).state;
    writeStatus(dir, "telegram-41.json", { kind: "status", via: "telegram", to: "telegram", reply_to: "41", phase: "queued", final: false });
    st = (await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, st, new Date(t0 + 1000), tgRec([]).call, () => true)).state;
    assertEquals(st.status?.posts["telegram-41"]?.id, "555", "VALIDITY: posted");
    // Not modified (a pass after a lost answer): taken as done.
    const p = writeStatus(dir, "telegram-41.json", { kind: "status", via: "telegram", to: "telegram", reply_to: "41", phase: "working", step: 1, mins: 0, final: false });
    const same = tgCall((m) => m === "editMessageText" ? { status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same" } } : null);
    st = (await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, st, new Date(t0 + 1000 + STATUS_EDIT_GAP_MS), same.call, () => true)).state;
    assertEquals(same.calls.filter((c) => c.method === "editMessageText").length, 1, "VALIDITY: an edit was asked");
    assertEquals([st.status?.last_error ?? null, st.status?.posts["telegram-41"]?.text, exists(p)], [null, "PROMPIT: Working: step 1, under a minute in.", true], "no failure; the line is what it says; a working line's file stays for the next");
    // Deleted in the chat: forgotten, so the next line is posted anew rather than edited into nothing.
    writeStatus(dir, "telegram-41.json", { kind: "status", via: "telegram", to: "telegram", reply_to: "41", phase: "checking", mins: 1, final: false });
    const gone = tgCall((m) => m === "editMessageText" ? { status: 400, body: { ok: false, error_code: 400, description: "Bad Request: message to edit not found" } } : null);
    st = (await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, st, new Date(t0 + 1000 + 2 * STATUS_EDIT_GAP_MS), gone.call, () => true)).state;
    assertEquals(gone.calls.filter((c) => c.method === "editMessageText").length, 1, "VALIDITY: an edit was asked");
    assertEquals(st.status?.posts["telegram-41"], undefined, "forgotten");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("progress v12.70 (source pins): the main loop keeps mail and Email at poll_seconds, and waits on Telegram's long poll", () => {
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  const main = src.slice(src.indexOf("export async function main("), src.indexOf("if (import.meta.main)"));
  assert(main.length > 5000, "VALIDITY: main was found");
  assert(main.includes("const slow = Date.now() - slowAt >= cfg.poll_seconds * 1000 - 1_000;") && main.includes("if (slow) slowAt = Date.now();"), "slow passes are poll_seconds apart");
  assert(main.includes("        if (!slow) return [];\n        try {\n          const m = await mailPass(") && main.includes("        if (!slow) { emStatus = lastEmStatus; return []; }"), "mail and Email only on a slow pass");
  assert(main.includes("const waitMs = passIntervalMs(cfg.poll_seconds, connNow, cfg.discord_bot_token ?? \"\");"), "the wait between passes");
  assert(main.includes("    if (tgAsk) tgWoke = await telegramWait(tgToken, state.telegram?.offset ?? 0, waitMs, tgWoke);\n    else await new Promise((r) => setTimeout(r, waitMs));"), "a Telegram long poll as the wait, else a sleep");
  // Re-aimed for an issue desk's screenshots (PR 2): the images flag is worked out per channel (imgOn) just above the call.
  // Re-aimed (files in): and the Files flag beside it (filesOn).
  assert(main.includes("{ on: imgOn, files: filesOn, fetch: imageIO.fetch }, conn.discord.progress === true);") || src.includes("{ on: imgOn, files: filesOn, fetch: imageIO.fetch }, conn.discord.progress === true);"), "receipts only with this courier's own copy of the switch");
});

Deno.test("progress v12.70: through the courier's own pass: receipts only with its copy of the switch, and status lines wait while Discord cannot be reached", async () => {
  const root = tmp();
  try {
    const inbox = root + "inbox";
    Deno.mkdirSync(inbox, { recursive: true });
    const cpath = root + "connectors.json";
    const write = (progress: boolean) => Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: true, mine_daily_cap: 20, ...(progress ? { progress: true } : {}), destinations: [butlerDest(inbox)] }, routes: [] }));
    const cfg = { alerts: "x", gotify_url: "http://127.0.0.1:1", gotify_token: "t", poll_seconds: 15, heartbeat_minutes: 30, digest_hour: null, include_detail: false, routes: [], discord_webhooks: {}, discord_bot_token: TOKEN } as unknown as Parameters<typeof discordPass>[0];
    let k = 0;
    const rec = discordRec((r) => r.method === "GET" && r.path.includes("/messages?") ? { status: 200, body: [{ id: sf(++k), type: 0, content: "hi " + k, timestamp: "2026-10-24T10:00:01.000000+00:00", author: { id: USER, username: "alice" }, attachments: [] }] }
      : r.method === "PUT" ? { status: 204, body: null } : r.method === "POST" ? { status: 200, body: { id: "523456789012345678" } } : { status: 200, body: {} });
    const all = () => true;
    const st0 = { ...freshState(), discord_read: { [CH]: { ...freshReadState("home", new Date()), after: sf(0) } } };
    write(false);
    const a = await discordPass(cfg, cpath, st0, new Date(), undefined, undefined, all, rec.call);
    assertEquals([rec.calls.filter((c) => c.method === "PUT").length, exists(`${inbox}/${sf(1)}.json`)], [0, true], "off: the message arrives, with no receipt");
    write(true);
    const b = await discordPass(cfg, cpath, a.state, new Date(), undefined, undefined, all, rec.call);
    assertEquals(rec.calls.filter((c) => c.method === "PUT").map((c) => c.path.split("/")[4]), [sf(2)], "on: a receipt");
    // A line for the kept message, while this courier may not reach Discord: it waits, untouched; then it goes.
    const p = writeStatus(root, `discord-${sf(2)}.json`, line({ reply_to: sf(2) }));
    const n0 = rec.calls.length;
    const c = await discordPass(cfg, cpath, b.state, new Date(), undefined, undefined, (d) => d.name !== "net", rec.call);
    assertEquals([rec.calls.length - n0, exists(p)], [0, true], "no network: nothing asked, the line waits");
    await discordPass(cfg, cpath, c.state, new Date(), undefined, undefined, all, rec.call);
    assertEquals([rec.calls.filter((x) => x.method === "POST").length, exists(p)], [1, true], "VALIDITY: with the network it is posted (a line that is not the last stays for the next edit)");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("progress v12.75 (addendum g5-R1): a rate-limited Telegram receipt waits the time Telegram names; the next message in the pass does not ask again, and every message still arrives", async () => {
  const dir = tmp();
  try {
    const t0 = Date.now();
    const limited = tgCall((m) => m === "setMessageReaction" ? { status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 3 } }, retryAfterMs: 3000 } : null, [tgUpdate(41, ME, 70), tgUpdate(42, ME, 71)]);
    const a = await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, undefined, new Date(t0), limited.call, () => true);
    assertEquals(limited.calls.filter((c) => c.method === "setMessageReaction").length, 1, "asked once in the pass, not again for the next message");
    assert(exists(`${dir}telegram-in/41.json`) && exists(`${dir}telegram-in/42.json`), "both messages arrived");
    assertEquals([a.state.receipt_problem ?? null, a.state.receipt_retry_at], [null, new Date(t0 + 3000).toISOString()], "a wait, not a problem");
    const later = tgCall(() => null, [tgUpdate(43, ME, 72)]);
    const b = await telegramPass(dir, tgSettings(dir, true), TG_TOKEN, a.state, new Date(t0 + 4000), later.call, () => true);
    assertEquals([later.calls.filter((c) => c.method === "setMessageReaction").length, b.state.receipt_retry_at], [1, null], "asked again once the wait is over");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});
