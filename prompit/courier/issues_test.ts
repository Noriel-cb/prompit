// PROMPIT courier — the issue desk (courier/discord.ts, mode "issues"). No third-party imports; the bot's network is an
// injected DiscordBotCall, never discord.com. Nothing real is touched.
import {
  readChannel, freshReadState, deliverIssueReceipts, parseIssueReceipt, parseConnectorsFile, discordStatus, freshDiscordDay,
  issueLimitNote, issueTooNewNote, ISSUE_FULL_NOTE, ISSUE_WINDOW_MS, NOTED_MAX, READ_LIMITS, ISSUES_IN_DIR, ISSUES_OUT_DIR,
  DISCORD_EPOCH_MS, DISCORD_CLAIM_STALE_MS,
  type ConnectorsFile, type DiscordBotAnswer, type DiscordBotCall, type DiscordDay, type DiscordDestination, type DiscordRead, type DiscordReadState,
} from "./discord.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

/** A token in the bot token's shape, made at run time (never a real one). */
const TOKEN = "M" + "A".repeat(25) + "." + "b".repeat(6) + "." + "c".repeat(38);
const CH = "123456789012345678";
const CH_SUPPORT = "223456789012345678";
/** A Discord ID made at `ms`, plus `k` to tell IDs of one moment apart. */
const sf = (ms: number, k = 0) => ((BigInt(ms - DISCORD_EPOCH_MS) << 22n) + BigInt(k)).toString();
const T0 = Date.UTC(2026, 10, 10, 9, 0, 0);
const DAY = 86_400_000;
const ANN = sf(Date.UTC(2020, 0, 1), 1);
const BOB = sf(Date.UTC(2020, 0, 2), 2);
const NEWBIE = sf(T0 - 2 * DAY, 3);      // two days old at T0

function desk(over: Partial<DiscordRead> = {}): DiscordDestination {
  return { name: "desk", mine: false, kind: "bot", channel: CH, read: { mode: "issues", project: "Desk", allow_from: [], per_author_hour: 5, daily_files: 50, reply_daily_cap: 200, per_author_day: 1, follow_ups: 3, min_account_days: 7, ...over } };
}
function msg(at: number, k: number, author: string, text = `ticket ${k}`, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: sf(at, k), type: 0, content: text, author: { id: author, username: "u" + author.slice(-3) }, attachments: [], ...over };
}
const reply = (at: number, k: number, author: string, to: string, text = `more ${k}`) => msg(at, k, author, text, { type: 19, message_reference: { message_id: to } });

interface Rec { method: string; path: string; body: unknown }
/** Discord as the bot: the list for a read, an ID for each post (or what `post` says). */
function bot(list: unknown[], post: (n: number) => DiscordBotAnswer = (n) => ({ status: 200, body: { id: sf(T0 + 999_000, 900 + n) } })): { call: DiscordBotCall; calls: Rec[] } {
  const calls: Rec[] = [];
  let posts = 0;
  return { calls, call: (method, path, _t, body) => { calls.push({ method, path, body }); return Promise.resolve(method === "GET" ? { status: 200, body: list } : post(++posts)); } };
}
function tmp(): string { return Deno.makeTempDirSync({ prefix: "courier_issues_" }).replaceAll("\\", "/"); }
function ls(dir: string): string[] { try { return [...Deno.readDirSync(dir)].map((e) => e.name).sort(); } catch { return []; } }
/** A read state placed before the backlog (the channel was read before; the courier was down since). */
const placed = (now: Date): DiscordReadState => ({ ...freshReadState("desk", now), after: sf(T0 - 30 * DAY) });
async function read(dest: DiscordDestination, dir: string, list: unknown[], rs: DiscordReadState, now: Date, post?: (n: number) => DiscordBotAnswer) {
  const b = bot(list, post);
  const r = await readChannel(dest, TOKEN, rs, now, dir, b.call);
  return { ...r, posts: b.calls.filter((c) => c.method === "POST") };
}
const file = (dir: string, id: string) => JSON.parse(Deno.readTextFileSync(`${dir}/${id}.json`));
const noteText = (p: Rec) => String((p.body as Record<string, unknown>).content);

Deno.test("issues (courier): connectors.json takes the desk's numbers, clamped, 0 kept where it means none; a desk is never Mine; the folders are named", () => {
  const f = (read: Record<string, unknown>, mine = false) => parseConnectorsFile(JSON.stringify({ discord: { enabled: true, mine_daily_cap: 5, destinations: [{ name: "desk", kind: "bot", channel: CH, mine, read: { project: "Desk", ...read } }] }, routes: [] }));
  const ok = f({ mode: "issues" });
  assert(!("error" in ok), JSON.stringify(ok));
  const r = ok.discord.destinations[0].read!;
  assertEquals([r.mode, r.per_author_day, r.follow_ups, r.min_account_days, r.daily_files, r.per_author_hour], ["issues", 1, 3, 7, 50, 5], "the defaults");
  const z = f({ mode: "issues", per_author_day: 0, follow_ups: 0, min_account_days: 0 });
  assert(!("error" in z));
  const rz = z.discord.destinations[0].read!;
  assertEquals([rz.per_author_day, rz.follow_ups, rz.min_account_days], [0, 0, 0], "0 is kept for per-person limit (testing override), follow-ups, and age floor");
  const hi = f({ mode: "issues", per_author_day: 50, follow_ups: 50, min_account_days: 5000 });
  assert(!("error" in hi));
  const rh = hi.discord.destinations[0].read!;
  assertEquals([rh.per_author_day, rh.follow_ups, rh.min_account_days], [READ_LIMITS.per_author_day_max, READ_LIMITS.follow_ups_max, READ_LIMITS.min_account_days_max]);
  const s = f({ mode: "support", per_author_day: 2 });
  assert(!("error" in s) && s.discord.destinations[0].read!.per_author_day === undefined, "only a desk carries them");
  const m = f({ mode: "issues" }, true);
  assert("error" in m && m.error.includes("issue desk"), "a desk marked Mine is refused: " + JSON.stringify(m));
  assertEquals([ISSUES_IN_DIR, ISSUES_OUT_DIR], ["issues-in", "issues-out"]);
});

Deno.test("issues (courier): an account younger than the floor is refused by Discord's own times, on both sides of it", async () => {
  const dir = tmp();
  try {
    // NEWBIE is two days old at T0: a floor of 2 days takes it, one of 3 refuses it. The machine's clock is a year off.
    const far = new Date(T0 + 365 * DAY);
    const a = await read(desk({ min_account_days: 2 }), dir, [msg(T0, 1, NEWBIE)], placed(far), far);
    assertEquals(a.written, [sf(T0, 1)], "at the floor: taken");
    const b = await read(desk({ min_account_days: 3 }), `${dir}/b`, [msg(T0, 2, NEWBIE, "my words")], placed(far), far);
    assertEquals([b.written, b.rs.issue_day?.too_new, b.posts.length], [[], 1, 1], "under it: refused and told once");
    assertEquals(noteText(b.posts[0]), issueTooNewNote(3));
    const c = await read(desk({ min_account_days: 0 }), `${dir}/c`, [msg(T0, 3, sf(T0 - 1000, 4))], placed(far), far);
    assertEquals(c.written.length, 1, "0: no floor, even for a second-old account");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier): one ticket a person in a rolling 24 hours, judged by message time with the machine's clock moved; a backlog after downtime is judged the same", async () => {
  const dir = tmp();
  try {
    // The machine's clock is two days behind Discord's; it does not matter.
    const clock = new Date(T0 - 2 * DAY);
    const a = await read(desk(), dir, [msg(T0, 1, ANN)], placed(clock), clock);
    assertEquals(a.written, [sf(T0, 1)]);
    const b = await read(desk(), dir, [msg(T0 + 23 * 3_600_000, 2, ANN, "again")], a.rs, clock);
    assertEquals([b.written, b.rs.issue_day?.limited], [[], 1], "23 hours on: refused");
    assertEquals(noteText(b.posts[0]), issueLimitNote(1, T0 + ISSUE_WINDOW_MS), "says when, from the ticket's own time");
    assert(noteText(b.posts[0]).includes(`<t:${Math.floor((T0 + ISSUE_WINDOW_MS) / 1000)}:f>`));
    const c = await read(desk(), dir, [msg(T0 + 24 * 3_600_000 + 1000, 3, ANN)], b.rs, clock);
    assertEquals(c.written.length, 1, "24 hours and a second on: taken");
    // A backlog read in one pass after the courier was down three days: by when each was posted.
    const later = new Date(T0 + 10 * DAY);
    const d = await read(desk(), `${dir}/d`, [msg(T0, 1, ANN), msg(T0 + 3_600_000, 2, ANN), msg(T0 + 25 * 3_600_000, 3, ANN), msg(T0 + 2 * 3_600_000, 4, BOB)], placed(later), later);
    assertEquals(d.written, [sf(T0, 1), sf(T0 + 2 * 3_600_000, 4), sf(T0 + 25 * 3_600_000, 3)], "the first, Bob's, and Ann's next day");
    assertEquals(d.rs.issue_day?.limited, 1);
    // With two a day, a person's third in the day is refused, and the note says two.
    const e = await read(desk({ per_author_day: 2 }), `${dir}/e`, [msg(T0, 1, ANN), msg(T0 + 1000, 2, ANN), msg(T0 + 2000, 3, ANN)], placed(later), later);
    assertEquals([e.written.length, noteText(e.posts[0])], [2, issueLimitNote(2, T0 + ISSUE_WINDOW_MS)]);
    // With 0 (testing override), the same person can file repeatedly within 24h, while the channel daily_files cap still holds.
    const t = await read(desk({ per_author_day: 0, daily_files: 3 }), `${dir}/t`, [msg(T0, 1, ANN), msg(T0 + 1000, 2, ANN), msg(T0 + 2000, 3, ANN), msg(T0 + 3000, 4, ANN)], placed(later), later);
    assertEquals([t.written.length, t.rs.issue_day?.limited, t.rs.issue_day?.over_cap], [3, 0, 1], "per_author_day=0 lifts only the per-person cap; daily_files still refuses the 4th");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier): a reply to one's own ticket or its receipt adds to it, up to the cap; a reply to anything else is not kept and uses nothing", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0 + DAY / 2);
    const t1 = sf(T0, 1);
    const a = await read(desk({ follow_ups: 2 }), dir, [msg(T0, 1, ANN)], placed(now), now);
    // The receipt PROMPIT filed went out as message R; the courier remembers it against the ticket.
    const R = sf(T0 + 5000, 50);
    a.rs.tickets![t1].r = R;
    const b = await read(desk({ follow_ups: 2 }), dir, [
      reply(T0 + 60_000, 2, ANN, t1),           // to the ticket
      reply(T0 + 120_000, 3, ANN, R),           // to the receipt
      reply(T0 + 180_000, 4, ANN, t1, "third"), // over the cap of 2
      reply(T0 + 240_000, 5, BOB, t1),          // to someone else's ticket
      reply(T0 + 300_000, 6, BOB, sf(T0 - DAY, 7)), // to something unknown
      msg(T0 + 360_000, 8, BOB),                // Bob's own ticket: his allowance is untouched
    ], a.rs, now);
    assertEquals(b.written, [sf(T0 + 60_000, 2), sf(T0 + 120_000, 3), sf(T0 + 360_000, 8)]);
    assertEquals([file(dir, sf(T0 + 60_000, 2)).follow_up_of, file(dir, sf(T0 + 120_000, 3)).follow_up_of, file(dir, sf(T0 + 360_000, 8)).follow_up_of], [t1, t1, undefined]);
    assertEquals(file(dir, sf(T0 + 60_000, 2)).mode, "issues");
    assertEquals([b.rs.tickets![t1].f, b.rs.issue_day!.follow_ups, b.rs.issue_day!.follow_over, b.rs.dropped, b.rs.written], [2, 2, 1, 2, 2], "follow-ups use no day; other replies are dropped");
    assertEquals(b.posts.length, 0, "nothing is posted for any of them");
    // Past the ticket's day, a reply to it is no follow-up.
    const late = await read(desk({ follow_ups: 5 }), dir, [reply(T0 + DAY + 1000, 9, ANN, t1)], b.rs, now);
    assertEquals([late.written, late.rs.dropped], [[], 3]);
    // 0 follow-ups: none is taken.
    const z = await read(desk({ follow_ups: 0 }), `${dir}/z`, [msg(T0, 1, ANN), reply(T0 + 1000, 2, ANN, t1)], placed(now), now);
    assertEquals([z.written, z.rs.issue_day!.follow_over], [[t1], 1]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier): the channel's day cap holds, and a refused person hears one note a day, of any kind, never their words, at most NOTED_MAX people", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0);
    const people = Array.from({ length: 5 }, (_, i) => sf(Date.UTC(2020, 1, 1 + i), 10 + i));
    const list = people.map((p, i) => msg(T0 + i * 1000, i + 1, p, "SECRET-WORDS-" + i));
    const a = await read(desk({ daily_files: 3 }), dir, list, placed(now), now);
    assertEquals([a.written.length, a.rs.issue_day!.over_cap, a.posts.length], [3, 2, 2]);
    assert(a.posts.every((p) => noteText(p) === ISSUE_FULL_NOTE), "the fixed words");
    assert(a.posts.every((p) => JSON.stringify(p.body).indexOf("SECRET-WORDS") === -1), "no note holds anyone's words");
    assert(a.posts.every((p) => JSON.stringify((p.body as Record<string, unknown>).allowed_mentions) === '{"parse":[]}'), "no one is pinged");
    assertEquals((a.posts[0].body as Record<string, unknown>).message_reference, { message_id: sf(T0 + 3000, 4), fail_if_not_exists: false }, "a reply to the refused message");
    // The same person refused again today, for another reason: no second note.
    const b = await read(desk({ daily_files: 3 }), dir, [msg(T0 + 9000, 9, people[3])], a.rs, now);
    assertEquals([b.posts.length, b.rs.issue_day!.over_cap], [0, 3]);
    // The next day: told again.
    const next = new Date(T0 + DAY);
    const c = await read(desk({ daily_files: 3, per_author_day: 1 }), dir, [msg(T0 + 9000, 10, people[0]), msg(T0 + 9001, 11, people[0])], b.rs, next);
    assertEquals([c.written.length, c.posts.length], [0, 1], "a new local day: told once more (the person's limit, judged by Discord's time)");
    // A rate limit leaves the person un-noted, so the next refusal may say it.
    const d = await read(desk({ daily_files: 0 as unknown as number }), `${dir}/d`, [msg(T0, 1, ANN)], placed(now), now, () => ({ status: 429, body: null, retryAfterMs: 1000 }));
    assertEquals(d.rs.noted?.[ANN], undefined);
    // The ceiling.
    const many = Array.from({ length: NOTED_MAX + 5 }, (_, i) => msg(T0 + i, 100 + i, sf(Date.UTC(2019, 0, 1) + i * 1000, i % 4000)));
    const e = await read(desk({ daily_files: 1 }), `${dir}/e`, many, placed(now), now);
    assertEquals([e.written.length, e.posts.length], [1, NOTED_MAX], "notes stop at the ceiling");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* --- receipts --- */
function receiptConn(cap = 2): ConnectorsFile {
  return {
    discord: {
      enabled: true, mine_daily_cap: 2, destinations: [
        desk({ reply_daily_cap: cap }),
        { name: "help", mine: false, kind: "bot", channel: CH_SUPPORT, read: { mode: "support", project: "Shop", allow_from: [], per_author_hour: 5, daily_files: 500, reply_daily_cap: 200 } },
      ],
    },
    routes: [],
  };
}
const receipt = (to: string, n: number, over: Record<string, unknown> = {}) => JSON.stringify({ kind: "reply", to, reply_to: sf(T0, n), text: `PROMPIT: ticket T-${n} received.`, decided: "approve", decided_by: "issues-auto", decided_at: "t", ...over });
const today = (): DiscordDay => freshDiscordDay("2026-11-10");

Deno.test("issues (courier): a receipt goes only to an issue desk, in its fixed words, within the cap, once a ticket, and its ID is remembered against the ticket", async () => {
  const root = tmp(); const dir = `${root}/issues-out`;
  try {
    Deno.mkdirSync(`${dir}/approved`, { recursive: true });
    const w = (name: string, body: string) => Deno.writeTextFileSync(`${dir}/approved/${name}.json`, body);
    w(sf(T0, 1), receipt("desk", 1));
    w(sf(T0, 2), receipt("desk", 2, { text: "PROMPIT: ticket T-2 received. Also: your words" }));    // not the fixed words
    w(sf(T0, 3), receipt("help", 3));                                                              // not a desk
    w(sf(T0, 4), receipt("desk", 4, { decided_by: "operator" }));                                 // not PROMPIT's
    w(sf(T0, 5), receipt("desk", 5));
    w(sf(T0, 6), receipt("desk", 6));                                                              // over the cap of 2
    const now = new Date(2026, 10, 10, 12, 0, 0);
    const reads: Record<string, DiscordReadState> = { [CH]: { ...freshReadState("desk", now), tickets: { [sf(T0, 1)]: { a: ANN, t: T0, f: 0 } } } };
    const b = bot([]);
    const r = await deliverIssueReceipts(dir, receiptConn(2), TOKEN, today(), now, b.call, reads);
    assertEquals(r.sent, [sf(T0, 1) + ".json", sf(T0, 5) + ".json"]);
    assertEquals(r.failed.map((f) => f.name), [2, 3, 4, 6].map((k) => sf(T0, k) + ".json"));
    assert(r.failed.find((f) => f.name.startsWith(sf(T0, 6)))!.why.includes("daily cap"), "the cap");
    assert(r.failed.find((f) => f.name.startsWith(sf(T0, 3)))!.why.includes("not an issue desk"));
    assertEquals(b.calls.every((c) => c.path === `/channels/${CH}/messages`), true, "only the desk's channel");
    assertEquals((b.calls[0].body as Record<string, unknown>).content, "PROMPIT: ticket T-1 received.");
    assertEquals((b.calls[0].body as Record<string, unknown>).message_reference, { message_id: sf(T0, 1), fail_if_not_exists: false });
    assertEquals(r.day.issues, { desk: 2 });
    assertEquals(reads[CH].tickets![sf(T0, 1)].r, sf(T0 + 999_000, 901), "the receipt's ID, so a reply to it adds to the ticket");
    assertEquals(ls(`${dir}/approved`), []);
    // A second receipt on a ticket that had one: never sent twice, whatever the cap.
    w(sf(T0, 1), receipt("desk", 1));
    const r2 = await deliverIssueReceipts(dir, receiptConn(50), TOKEN, r.day, now, b.call, reads);
    assertEquals([r2.sent, r2.failed.length, b.calls.length], [[], 1, 2]);
    assertEquals(JSON.parse(Deno.readTextFileSync(`${dir}/failed/${sf(T0, 1)}.json`)).courier !== undefined, true);
    assertEquals("error" in parseIssueReceipt(JSON.parse(receipt("desk", 7, { text: "PROMPIT: ticket T-0 received." }))), true, "T-0 is no ticket number");
    // A rate limit puts it back and waits; a stale claim is never sent again.
    w(sf(T0, 8), receipt("desk", 8));
    const lim = bot([], () => ({ status: 429, body: null, retryAfterMs: 2000 }));
    const r3 = await deliverIssueReceipts(dir, receiptConn(50), TOKEN, today(), now, lim.call, reads);
    assertEquals([r3.sent, ls(`${dir}/approved`), r3.day.retry_at !== null], [[], [sf(T0, 8) + ".json"], true]);
    Deno.renameSync(`${dir}/approved/${sf(T0, 8)}.json`, `${dir}/approved/${sf(T0, 8)}.json.sending`);
    const old = new Date(now.getTime() - DISCORD_CLAIM_STALE_MS - 1000);
    Deno.utimeSync(`${dir}/approved/${sf(T0, 8)}.json.sending`, old, old);
    const r4 = await deliverIssueReceipts(dir, receiptConn(50), TOKEN, today(), now, b.call, reads);
    assertEquals([r4.stuck.length, ls(`${dir}/approved`)], [1, []], "filed as interrupted, not posted");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("issues (courier, notes): a note goes once a ticket beside its receipt, a fixed post once an issue with no reply, only in fixed words, a question channel only the desk's own, all within the cap", async () => {
  const root = tmp(); const dir = `${root}/issues-out`;
  const Q = "323456789012345678";
  try {
    Deno.mkdirSync(`${dir}/approved`, { recursive: true });
    const w = (name: string, body: Record<string, unknown>) => Deno.writeTextFileSync(`${dir}/approved/${name}`, JSON.stringify({ decided: "approve", decided_by: "issues-auto", decided_at: "t", ...body }));
    const note = (k: number, text: string) => ({ kind: "reply", note: "x", to: "desk", reply_to: sf(T0, k), text });
    w(`${sf(T0, 1)}.json`, JSON.parse(receipt("desk", 1)));
    w(`${sf(T0, 1)}.note.json`, note(1, "PROMPIT: ticket T-1 matches known issue I-3."));
    w(`${sf(T0, 2)}.note.json`, note(2, `PROMPIT: ticket T-2 reads as a question. Please ask it in <#${Q}>.`));
    w(`${sf(T0, 3)}.note.json`, note(3, `PROMPIT: ticket T-3 reads as a question. Please ask it in <#${CH_SUPPORT}>.`)); // not the desk's channel
    w(`${sf(T0, 4)}.note.json`, note(4, "PROMPIT: ticket T-4 matches known issue I-3. Also: words"));                  // not the fixed words
    w(`${sf(T0, 5)}.note.json`, note(5, "PROMPIT: ticket T-5 matches issue I-3, fixed in version v12.108. Please update."));
    w("post-desk-3.json", { kind: "post", issue: 3, to: "desk", text: "PROMPIT: issue I-3 is fixed in version v12.108." });
    w("post-desk-4.json", { kind: "post", issue: 4, to: "desk", text: "PROMPIT: issue I-4 is fixed in version 1.0 now" });     // not the fixed words
    w("post-help-5.json", { kind: "post", issue: 5, to: "help", text: "PROMPIT: issue I-5 is fixed in version 1.0." });        // not a desk
    const now = new Date(2026, 10, 10, 12, 0, 0);
    const conn = receiptConn(50);
    conn.discord.destinations[0].read!.questions_to = Q;
    const reads: Record<string, DiscordReadState> = { [CH]: { ...freshReadState("desk", now), tickets: { [sf(T0, 1)]: { a: ANN, t: T0, f: 0 } } } };
    const b = bot([]);
    const r = await deliverIssueReceipts(dir, conn, TOKEN, today(), now, b.call, reads);
    assertEquals(r.sent.sort(), [`${sf(T0, 1)}.json`, `${sf(T0, 1)}.note.json`, `${sf(T0, 2)}.note.json`, `${sf(T0, 5)}.note.json`, "post-desk-3.json"].sort());
    assertEquals(r.failed.map((f) => f.name).sort(), [`${sf(T0, 3)}.note.json`, `${sf(T0, 4)}.note.json`, "post-desk-4.json", "post-help-5.json"].sort());
    assert(r.failed.find((f) => f.name.startsWith(sf(T0, 3)))!.why.includes("not this desk's question channel"), "another channel");
    const posts = b.calls.map((c) => c.body as Record<string, unknown>);
    const post = posts.find((x) => String(x.content).startsWith("PROMPIT: issue I-3"))!;
    assertEquals([post.message_reference, (post.allowed_mentions as Record<string, unknown>).parse], [undefined, []], "the post replies to nothing and pings no one");
    const qn = posts.find((x) => String(x.content).includes("T-2"))!;
    assertEquals([(qn.message_reference as Record<string, unknown>).message_id, (qn.allowed_mentions as Record<string, unknown>).parse], [sf(T0, 2), []], "a note is a reply to its ticket that pings no one");
    assertEquals(r.day.issues, { desk: 5 }, "receipts, notes and the post share the cap");
    assertEquals(reads[CH].tickets![sf(T0, 1)].r, sf(T0 + 999_000, 901), "the receipt's ID, not the note's, is remembered");
    // Once each: a second note on T-1 and a second post on I-3 are refused; a receipt and a note on one ticket both went.
    w(`${sf(T0, 1)}.note.json`, note(1, "PROMPIT: ticket T-1 needs more detail. Reply to your ticket with what you did, what happened and any error message."));
    w("post-desk-3.json", { kind: "post", issue: 3, to: "desk", text: "PROMPIT: issue I-3 is fixed in version v12.109." });
    const r2 = await deliverIssueReceipts(dir, conn, TOKEN, r.day, now, b.call, reads);
    assertEquals([r2.sent, r2.failed.map((f) => f.why.includes("went out already"))], [[], [true, true]]);
    // The cap: with one left, one goes.
    w(`${sf(T0, 6)}.note.json`, note(6, "PROMPIT: ticket T-6 matches known issue I-1."));
    w(`${sf(T0, 7)}.note.json`, note(7, "PROMPIT: ticket T-7 matches known issue I-1."));
    const capped = receiptConn(6);
    capped.discord.destinations[0].read!.questions_to = Q;
    const r3 = await deliverIssueReceipts(dir, capped, TOKEN, r2.day, now, b.call, reads);
    assertEquals([r3.sent.length, r3.failed.length, r3.failed[0].why.includes("daily cap")], [1, 1, true]);
    // A question note naming a channel when the desk has none set is refused too.
    w(`${sf(T0, 8)}.note.json`, note(8, `PROMPIT: ticket T-8 reads as a question. Please ask it in <#${Q}>.`));
    const r4 = await deliverIssueReceipts(dir, receiptConn(50), TOKEN, today(), now, b.call, reads);
    assertEquals([r4.sent, r4.failed.length], [[], 1]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("issues (courier, notes): connectors.json keeps a desk's question channel only as a channel ID, and only on a desk", () => {
  const f = (read: Record<string, unknown>) => parseConnectorsFile(JSON.stringify({ discord: { enabled: true, mine_daily_cap: 5, destinations: [{ name: "desk", kind: "bot", channel: CH, read: { project: "Desk", ...read } }] }, routes: [] }));
  const get = (read: Record<string, unknown>) => { const x = f(read); assert(!("error" in x)); return x.discord.destinations[0].read!.questions_to; };
  assertEquals(get({ mode: "issues", questions_to: CH_SUPPORT }), CH_SUPPORT);
  assertEquals([get({ mode: "issues", questions_to: "<#1>" }), get({ mode: "issues", questions_to: 223456789012345678 }), get({ mode: "support", questions_to: CH_SUPPORT })], [undefined, undefined, undefined]);
});

Deno.test("issues (courier): the status says the desk's limits and today's counts, never a message, a name or the token; support's status is unchanged", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0);
    const a = await read(desk(), dir, [msg(T0, 1, ANN, "MY-PRIVATE-WORDS"), msg(T0 + 1000, 2, ANN, "again")], placed(now), now);
    const conn = receiptConn(9);
    const day = { ...today(), day: a.rs.day, issues: { desk: 1 } };
    const s = discordStatus(conn, {}, day, { net: true, unreadable: [] }, null, { token: TOKEN, reads: { [CH]: a.rs } });
    const text = JSON.stringify(s);
    assert(!text.includes("MY-PRIVATE-WORDS") && !text.includes(ANN) && !text.includes(TOKEN.slice(0, 20)), "nothing a person wrote, no ID, no token");
    const row = (s.destinations as Record<string, unknown>[]).find((d) => d.name === "desk")!;
    const r = row.read as Record<string, unknown>;
    assertEquals([r.mode, r.per_author_day, r.follow_ups, r.min_account_days, r.reply_daily_cap, r.receipts_today], ["issues", 1, 3, 7, 9, 1]);
    assertEquals(r.issues_today, { taken: 1, follow_ups: 0, follow_over: 0, limited: 1, too_new: 0, over_cap: 0 });
    const sup = ((s.destinations as Record<string, unknown>[]).find((d) => d.name === "help")!.read) as Record<string, unknown>;
    assertEquals(["issues_today" in sup, "per_author_day" in sup, sup.reply_daily_cap, sup.replies_today], [false, false, 200, 0], "support reports as before");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier): a support channel reads exactly as before: replies are questions, the hourly limit holds, nothing is noted", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0);
    const sup: DiscordDestination = { name: "help", mine: false, kind: "bot", channel: CH, read: { mode: "support", project: "Shop", allow_from: [], per_author_hour: 2, daily_files: 500, reply_daily_cap: 200 } };
    const a = await read(sup, dir, [msg(T0, 1, ANN), msg(T0 + 1000, 2, ANN), msg(T0 + 2000, 3, ANN), reply(T0 + 3000, 4, BOB, sf(T0, 1))], { ...freshReadState("help", now), after: sf(T0 - DAY) }, now);
    assertEquals([a.written, a.rs.capped, a.posts.length, a.rs.tickets, a.rs.issue_day], [[sf(T0, 1), sf(T0 + 1000, 2), sf(T0 + 3000, 4)], 1, 0, undefined, undefined]);
    assertEquals([file(dir, sf(T0, 1)).mode, "follow_up_of" in file(dir, sf(T0 + 3000, 4)), file(dir, sf(T0 + 3000, 4)).reply_to], ["support", false, sf(T0, 1)]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- PR 2: screenshots on an issue desk ---- */

/** The first bytes of a PNG, a JPEG, and something that is no image. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0]);
const JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3]);
const TXT_BYTES = new TextEncoder().encode("not a picture at all");
/** An attachment as Discord lists it. */
const att = (name: string, over: Record<string, unknown> = {}) => ({ filename: name, url: `https://cdn.discordapp.com/attachments/1/2/${name}`, size: 64, content_type: name.endsWith(".png") ? "image/png" : name.endsWith(".jpg") ? "image/jpeg" : "text/plain", ...over });
/** The CDN: the bytes by the file's name, and every address asked for. */
function cdn(): { fetch: (url: string, init: RequestInit) => Promise<Response>; asked: string[] } {
  const asked: string[] = [];
  return { asked, fetch: (url) => { asked.push(url.split("/").pop()!); const n = url.split("/").pop()!; return Promise.resolve(new Response(n.startsWith("txt") ? TXT_BYTES : n.endsWith(".jpg") ? JPG_BYTES : PNG_BYTES, { status: 200 })); } };
}
async function readImg(dest: DiscordDestination, dir: string, list: unknown[], rs: DiscordReadState, now: Date, on: boolean, c = cdn()) {
  const b = bot(list);
  const r = await readChannel(dest, TOKEN, rs, now, dir, b.call, { on, fetch: c.fetch });
  return { ...r, asked: c.asked, posts: b.calls.filter((x) => x.method === "POST") };
}
const shots = (o: Partial<DiscordRead> = {}) => desk({ screenshots: true, shots_per_ticket: 2, ...o });
const withAtt = (m: Record<string, unknown>, a: unknown[]) => ({ ...m, attachments: a });

Deno.test("issues (courier, screenshots): the switch is parsed and clamped; off, or on without the host, nothing is downloaded and attachments stay names", async () => {
  const f = (read: Record<string, unknown>) => parseConnectorsFile(JSON.stringify({ discord: { enabled: true, mine_daily_cap: 5, destinations: [{ name: "desk", kind: "bot", channel: CH, mine: false, read: { project: "Desk", mode: "issues", ...read } }] }, routes: [] }));
  const off = f({});
  assert(!("error" in off));
  assertEquals([off.discord.destinations[0].read!.screenshots, off.discord.destinations[0].read!.shots_per_ticket], [undefined, 2], "off by default, 2 a ticket");
  const on = f({ screenshots: true, shots_per_ticket: 9 });
  assert(!("error" in on));
  assertEquals([on.discord.destinations[0].read!.screenshots, on.discord.destinations[0].read!.shots_per_ticket], [true, READ_LIMITS.shots_per_ticket_max], "on, clamped to the most a message brings");
  const odd = f({ screenshots: "yes", shots_per_ticket: 0 });
  assert(!("error" in odd));
  assertEquals([odd.discord.destinations[0].read!.screenshots, odd.discord.destinations[0].read!.shots_per_ticket], [undefined, 2], "only true switches it on; 0 is no allowance");
  assertEquals(READ_LIMITS.shots_per_ticket_max, 4, "IMAGES_PER_MESSAGE");
  const now = new Date(T0 + 60_000);
  for (const [dest, imgOn, why] of [[desk(), true, "switch off"], [shots(), false, "switch on, host not reachable"]] as const) {
    const dir = tmp();
    try {
      const a = await readImg(dest, dir, [withAtt(msg(T0, 1, ANN), [att("a.png")])], placed(now), now, imgOn);
      assertEquals([a.written, a.asked, file(dir, sf(T0, 1)).attachments, "images" in file(dir, sf(T0, 1)), ls(dir).length], [[sf(T0, 1)], [], ["a.png"], false, 1], why);
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
  // The status: the switch as this courier reads it, and that a restart is needed while the host is not reachable.
  const conn = { discord: { enabled: true, mine_daily_cap: 5, destinations: [shots()] }, routes: [] } as unknown as ConnectorsFile;
  const st = discordStatus(conn, {}, freshDiscordDay(), { net: true, unreadable: [], imagesNet: false }, null, { token: TOKEN, reads: {} });
  const rd = ((st.destinations as Record<string, unknown>[])[0].read) as Record<string, unknown>;
  assertEquals([st.restart_needed, rd.screenshots, rd.screenshots_net, rd.shots_per_ticket, "images" in st], [true, true, false, 2, false], "a restart is needed; the connector-wide Images switch is not turned on by it");
  const st2 = discordStatus({ discord: { enabled: true, mine_daily_cap: 5, destinations: [desk()] }, routes: [] } as unknown as ConnectorsFile, {}, freshDiscordDay(), { net: true, unreadable: [] }, null, { token: TOKEN, reads: {} });
  assertEquals("screenshots" in ((st2.destinations as Record<string, unknown>[])[0].read as Record<string, unknown>), false, "off: not said");
});

Deno.test("issues (courier, screenshots): a kept ticket's pictures are taken before its file; a refused message's never; one Discord says is no image, an oversize one and another host are never downloaded", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0 + 60_000);
    const list = [
      withAtt(msg(T0, 1, ANN), [att("a.png"), att("b.jpg")]),
      withAtt(msg(T0 + 1000, 2, ANN), [att("c.png")]),                // Ann's second today: refused by her limit
      withAtt(msg(T0 + 2000, 3, NEWBIE), [att("d.png")]),             // too new
      withAtt(msg(T0 + 3000, 4, BOB), [att("e.pdf", { content_type: "application/pdf" }), att("f.png", { size: 99_000_000 }), att("g.png", { url: "https://evil.example/attachments/1/2/g.png" }), att("txt.png"), att("h.png")]),
    ];
    const a = await readImg(shots({ shots_per_ticket: 4 }), dir, list, placed(now), now, true);
    assertEquals(a.written, [sf(T0, 1), sf(T0 + 3000, 4)], "the two kept tickets");
    assertEquals(a.asked, ["a.png", "b.jpg", "txt.png", "h.png"], "only kept tickets' pictures, never one Discord says is no image, an oversize one or another host");
    const t1 = file(dir, sf(T0, 1)), t4 = file(dir, sf(T0 + 3000, 4));
    assertEquals(t1.images, [`${sf(T0, 1)}-1.png`, `${sf(T0, 1)}-2.jpg`], "named by the courier, in order");
    assertEquals(t4.images, [`${sf(T0 + 3000, 4)}-4.png`], "the one real picture of the five");
    assertEquals(t4.image_notes, ["image 1 not taken: Discord says it is not a PNG, JPEG, GIF or WebP image", "image 2 not taken: it is larger than 4.0 MB", "image 3 not taken: it is not a PNG, JPEG, GIF or WebP image"], "each said by its place");
    assertEquals([a.rs.tickets![sf(T0, 1)].s, a.rs.tickets![sf(T0 + 3000, 4)].s, a.rs.images], [2, 1, 3], "counted on the ticket and the day");
    assertEquals(ls(dir).filter((n) => !n.endsWith(".json")).length, 3, "no picture of a refused message is on disk");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier, screenshots): a ticket and its follow-ups share the allowance; the day's limit holds", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0 + 60_000);
    const t = sf(T0, 1);
    const a = await readImg(shots(), dir, [withAtt(msg(T0, 1, ANN), [att("a.png")]), withAtt(reply(T0 + 1000, 2, ANN, t), [att("b.png"), att("c.png")])], placed(now), now, true);
    assertEquals(a.asked, ["a.png", "b.png"], "2 a ticket: one with it, one with its follow-up, the third never downloaded");
    assertEquals(file(dir, sf(T0 + 1000, 2)).image_notes, ["image 2 and any after it not taken: this ticket's 2 pictures are taken already"]);
    assertEquals(a.rs.tickets![t].s, 2, "the mark counts both");
    const b = await readImg(shots(), dir, [withAtt(reply(T0 + 2000, 3, ANN, t), [att("d.png")])], a.rs, now, true);
    assertEquals([b.written, b.asked, file(dir, sf(T0 + 2000, 3)).image_notes], [[sf(T0 + 2000, 3)], [], ["image 1 and any after it not taken: this ticket's 2 pictures are taken already"]], "a later follow-up: kept, its picture never downloaded");
    // The day's limit for the channel (IMAGES_PER_DAY, 40), counted with every picture it took today.
    const full = { ...placed(now), images: 40 };
    const c = await readImg(shots(), dir, [withAtt(msg(T0 + 3000, 4, BOB), [att("e.png")])], full, now, true);
    assertEquals([c.written, c.asked, file(dir, sf(T0 + 3000, 4)).image_notes], [[sf(T0 + 3000, 4)], [], ["image 1 and any after it not taken: today's limit of 40 images is reached"]]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier, screenshots): a Prop channel and a hall take pictures exactly as before, four a message, by Images alone, and a desk's switch turns nothing on there", async () => {
  const dir = tmp(), inbox = tmp();
  try {
    const now = new Date(T0 + 60_000);
    const prop: DiscordDestination = { name: "mine", mine: false, kind: "bot", channel: CH, read: { mode: "butler", project: "P", inbox, allow_from: [ANN], per_author_hour: 30, daily_files: 300, reply_daily_cap: 200 } };
    const five = [att("a.png"), att("txt-e.pdf", { content_type: "application/pdf" }), att("b.png"), att("c.png"), att("d.png")];
    const a = await readImg(prop, inbox, [withAtt(msg(T0, 1, ANN), five)], placed(now), now, true);
    assertEquals(a.asked, ["a.png", "txt-e.pdf", "b.png", "c.png"], "four looked at, Discord's own type not consulted, as before");
    assertEquals(file(inbox, sf(T0, 1)).image_notes, ["image 2 not taken: it is not a PNG, JPEG, GIF or WebP image", "1 more not taken: at most 4 images a message"]);
    assertEquals(a.rs.tickets, undefined, "no ticket marks");
  } finally { Deno.removeSync(dir, { recursive: true }); Deno.removeSync(inbox, { recursive: true }); }
  // The courier's main loop: the host is wanted for a desk's switch, and each channel's flag is its own.
  const main = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  assert(main.includes(`x.kind === "bot" && x.read?.mode === "issues" && x.read.screenshots === true));`), "a desk with Screenshots on wants the host");
  // Re-aimed (files in): the host is also asked for under the Files switch (wantsFilesIn); images_test.ts proves that pass.
  assert(main.includes("const imagesNet = wantsImages || wantsShots || wantsFilesIn ? q({ name: \"net\", host: `${DISCORD_IMAGE_HOST}:443` }) : true;"), "asked for either");
  assert(main.includes(`const imgOn = (x.read.mode === "issues" ? x.read.screenshots === true : wantsImages) && imagesNet;`), "a desk by its own switch, the others by Images");
});

/* --- tickets taken in private (direct messages) --- */
import { ISSUE_DM_ACK_TEXT, issueDmClosedNote, ISSUE_PRIVATE_TAKES_DOWN_REFUSED, ISSUE_NOTE_RE, ASKED_KEEP_MS, ASKED_MAX } from "./discord.ts";
const DM_A = "523456789012345678", DM_B = "623456789012345678";
const priv = (o: Partial<DiscordRead> = {}) => desk({ private: true, ...o });
/** A stand-in Discord for a private desk: the channel, each person's conversation, opening one, posting and taking down. Every
 *  call goes into `log` in order (the CDN's too, when it shares the log). */
function pbot(o: { pub?: unknown[]; dm?: Record<string, unknown[]>; open?: (author: string) => DiscordBotAnswer; post?: (path: string, n: number) => DiscordBotAnswer } = {}, log: string[] = []) {
  const calls: Rec[] = [];
  let posts = 0;
  const call: DiscordBotCall = (method, path, _t, body) => {
    calls.push({ method, path, body });
    log.push(method + " " + path.split("?")[0]);
    if (method === "GET" && path.startsWith(`/channels/${CH}/messages`)) return Promise.resolve({ status: 200, body: o.pub ?? [] });
    if (method === "GET") return Promise.resolve({ status: 200, body: (o.dm ?? {})[path.split("/")[2]] ?? [] });
    if (method === "POST" && path === "/users/@me/channels") {
      const a = String((body as Record<string, unknown>).recipient_id);
      return Promise.resolve(o.open ? o.open(a) : { status: 200, body: { id: a === ANN ? DM_A : DM_B, type: 1 } });
    }
    if (method === "POST") { posts++; return Promise.resolve(o.post ? o.post(path, posts) : { status: 200, body: { id: sf(T0 + 999_000, 900 + posts) } }); }
    if (method === "DELETE") return Promise.resolve({ status: 204, body: null });
    return Promise.resolve({ status: 400, body: null });
  };
  return { call, calls, log };
}
const body = (c: Rec) => c.body as Record<string, unknown>;

Deno.test("issues (courier, private): the switch is a desk's or a support channel's, only true is true; off, a desk reads exactly as before", async () => {
  const f = (read: Record<string, unknown>) => parseConnectorsFile(JSON.stringify({ discord: { enabled: true, mine_daily_cap: 5, destinations: [{ name: "desk", kind: "bot", channel: CH, read: { project: "Desk", ...read } }] }, routes: [] }));
  const on = f({ mode: "issues", private: true });
  assert(!("error" in on) && on.discord.destinations[0].read!.private === true, JSON.stringify(on));
  for (const r of [{ mode: "issues" }, { mode: "issues", private: "yes" }, { mode: "hall", allow_from: [ANN], members: [{ address: "a", project: "A" }], private: true }]) {
    const x = f(r);
    assert(!("error" in x) && !("private" in x.discord.destinations[0].read!), JSON.stringify(r));
  }
  const dir = tmp();
  try {
    const now = new Date(T0 + 1000);
    const b = pbot({ pub: [msg(T0, 1, ANN, "my bug")] });
    const r = await readChannel(desk(), TOKEN, placed(now), now, dir, b.call);
    assertEquals([r.written, b.log], [[sf(T0, 1)], [`GET /channels/${CH}/messages`]], "off: no conversation, nothing taken down");
    assert(!("private" in file(dir, sf(T0, 1))) && r.rs.dms === undefined && r.rs.asked === undefined && r.rs.to_delete === undefined);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier, private): a ticket the desk takes opens the conversation first, is said received there in fixed words, then filed and taken down, its pictures fetched before", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0 + 1000);
    const log: string[] = [];
    const c = { fetch: (url: string) => { log.push("CDN " + url.split("/").pop()); return Promise.resolve(new Response(PNG_BYTES, { status: 200 })); } };
    const b = pbot({ pub: [withAtt(msg(T0, 1, ANN, "it crashes"), [att("a.png")])] }, log);
    const rs0 = placed(now);
    const r = await readChannel(priv({ screenshots: true, shots_per_ticket: 2 }), TOKEN, rs0, now, dir, b.call, { on: true, fetch: c.fetch });
    assertEquals(log, [
      `GET /channels/${CH}/messages`, "POST /users/@me/channels", `POST /channels/${DM_A}/messages`, "CDN a.png", `DELETE /channels/${CH}/messages/${sf(T0, 1)}`,
      `GET /channels/${DM_A}/messages`,
    ], "opened, said received, picture fetched, then taken down; then Ann's conversation is read (she has a ticket now)");
    assertEquals(body(b.calls[1]), { recipient_id: ANN });
    assertEquals(body(b.calls[2]).content, ISSUE_DM_ACK_TEXT);
    assertEquals(ISSUE_DM_ACK_TEXT, "Your ticket was received. Updates will come here, in this private conversation; you can add to your ticket here too.");
    assertEquals(r.written, [sf(T0, 1)]);
    const f = file(dir, sf(T0, 1));
    assertEquals([f.private, f.via, f.text, f.images], [true, "channel", "it crashes", [`${sf(T0, 1)}-1.png`]]);
    assertEquals(r.rs.asked, { [sf(T0, 1)]: { a: ANN, dm: false, t: now.getTime() } }, "who filed it: the only person its receipt and notes go to");
    assertEquals([r.rs.to_delete, r.rs.tickets?.[sf(T0, 1)]?.s], [[], 1]);
    // A rate limit while opening: nothing filed, nothing taken down, read again next pass.
    const lim = pbot({ pub: [msg(T0, 2, BOB)], open: () => ({ status: 429, body: null, retryAfterMs: 2000 }) });
    const r2 = await readChannel(priv(), TOKEN, rs0, now, `${dir}/lim`, lim.call);
    assertEquals([r2.written, r2.rs.after, lim.calls.some((x) => x.method === "DELETE")], [[], rs0.after, false]);
    // A second ticket an hour later (two a day here): the conversation is open, so no second opening line.
    const later = new Date(T0 + 3_600_000);
    const b3 = pbot({ pub: [msg(T0 + 3_500_000, 3, ANN, "another")] });
    const r3 = await readChannel(priv({ per_author_day: 2 }), TOKEN, r.rs, later, dir, b3.call);
    assertEquals(r3.written, [sf(T0 + 3_500_000, 3)]);
    assert(!b3.calls.some((x) => x.method === "POST"), "no second opening line while the conversation is followed: " + b3.log.join(", "));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier, private): someone who does not accept direct messages: taken down, not filed, one fixed note a day in the channel, never their words", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0 + 1000);
    const closed = (path: string) => path === `/channels/${DM_A}/messages` ? { status: 403, body: { code: 50007, message: "Cannot send messages to this user" } } : { status: 200, body: { id: sf(T0 + 999_000, 901) } };
    const b = pbot({ pub: [msg(T0, 1, ANN, "my secret bug")], post: closed });
    const r = await readChannel(priv(), TOKEN, placed(now), now, dir, b.call);
    assertEquals([r.written, ls(dir)], [[], []], "not filed");
    const notes = b.calls.filter((c) => c.method === "POST" && c.path === `/channels/${CH}/messages`);
    assertEquals(notes.length, 1);
    assertEquals(body(notes[0]).content, issueDmClosedNote(ANN));
    assertEquals(issueDmClosedNote(ANN), `<@${ANN}> I could not send you a private message, so your ticket was taken down and not filed. Allow direct messages from this server's members (this server's Privacy Settings), then file it again.`);
    assert(!JSON.stringify(notes[0].body).includes("secret"), "never their words");
    assert(b.calls.some((c) => c.method === "DELETE" && c.path.endsWith(sf(T0, 1))), "taken down");
    assertEquals([r.rs.closed_today, r.rs.tickets?.[sf(T0, 1)], r.rs.asked], [1, undefined, undefined], "no ticket counted, no sender kept");
    const b2 = pbot({ pub: [msg(T0 + 2000, 2, ANN, "again")], post: closed });
    const r2 = await readChannel(priv(), TOKEN, r.rs, new Date(T0 + 3000), dir, b2.call);
    assertEquals(b2.calls.filter((c) => c.method === "POST" && c.path === `/channels/${CH}/messages`).length, 0, "one note a person a day");
    assert(b2.calls.some((c) => c.method === "DELETE" && c.path.endsWith(sf(T0 + 2000, 2))) && r2.rs.closed_today === 2);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier, private): a refused ticket or follow-up keeps its channel note and is taken down; a reply to someone else stays; every limit holds", async () => {
  const dir = tmp();
  try {
    assertEquals(ISSUE_PRIVATE_TAKES_DOWN_REFUSED, true, "the operator's pick: taken down too");
    const now = new Date(T0 + 10_000);
    const list = [msg(T0, 1, ANN), msg(T0 + 1000, 2, ANN, "second today"), msg(T0 + 2000, 3, NEWBIE), reply(T0 + 3000, 4, BOB, sf(T0, 1), "a stranger's reply")];
    const b = pbot({ pub: list });
    const r = await readChannel(priv(), TOKEN, placed(now), now, dir, b.call);
    assertEquals(r.written, [sf(T0, 1)]);
    assertEquals([r.rs.issue_day?.limited, r.rs.issue_day?.too_new, r.rs.dropped], [1, 1, 1]);
    const notes = b.calls.filter((c) => c.method === "POST" && c.path === `/channels/${CH}/messages`).map((c) => String(body(c).content));
    assertEquals(notes, [issueLimitNote(1, T0 + ISSUE_WINDOW_MS), issueTooNewNote(7)], "the refusal notes stay in the channel, as before");
    const deleted = b.calls.filter((c) => c.method === "DELETE").map((c) => c.path.split("/").pop());
    assertEquals(deleted.sort(), [sf(T0, 1), sf(T0 + 1000, 2), sf(T0 + 2000, 3)].sort(), "the ticket and both refused ones come down; the stranger's reply stays");
    // The channel's day and a ticket's follow-ups hold the same way.
    const b2 = pbot({ pub: [reply(T0 + 4000, 5, ANN, sf(T0, 1)), reply(T0 + 5000, 6, ANN, sf(T0, 1)), msg(T0 + 6000, 7, BOB)] });
    const r2 = await readChannel(priv({ follow_ups: 1, daily_files: 1 }), TOKEN, r.rs, now, dir, b2.call);
    assertEquals([r2.written, r2.rs.issue_day?.follow_ups, r2.rs.issue_day?.follow_over, r2.rs.issue_day?.over_cap], [[sf(T0 + 4000, 5)], 1, 1, 1]);
    assertEquals(file(dir, sf(T0 + 4000, 5)).follow_up_of, sf(T0, 1), "a reply in the channel to one's own ticket adds to it");
    assertEquals(b2.calls.filter((c) => c.method === "DELETE").map((c) => c.path.split("/").pop()).sort(), [sf(T0 + 4000, 5), sf(T0 + 5000, 6), sf(T0 + 6000, 7)].sort());
    // off, as before: a desk not taking tickets in private takes nothing down, refused or not; the notes are the same.
    const offDir = tmp();
    try {
      const b3 = pbot({ pub: list });
      const r3 = await readChannel(desk(), TOKEN, placed(now), now, offDir, b3.call);
      assertEquals(r3.written, [sf(T0, 1)], "off: the same ticket filed");
      assertEquals(b3.calls.filter((c) => c.method === "POST" && c.path === `/channels/${CH}/messages`).map((c) => String(body(c).content)), notes, "off: the same refusal notes");
      assertEquals([b3.calls.filter((c) => c.method === "DELETE").length, r3.rs.to_delete ?? []], [0, []], "off: nothing taken down or kept to take down later, refused or not");
    } finally { Deno.removeSync(offDir, { recursive: true }); }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier, private): what the person writes in the conversation adds to their ticket under the follow-up rules; nothing else there is read, and a stranger's conversation never", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0 + 2 * 3_600_000);
    const H = 3_600_000;
    const RCPT = sf(T0 + 2000, 77), NOTE = sf(T0 - 22 * H, 78), OLD = sf(T0 - 23 * H, 9);
    const rs: DiscordReadState = {
      ...placed(now),
      tickets: { [sf(T0, 1)]: { a: ANN, t: T0, f: 0, r: RCPT }, [OLD]: { a: ANN, t: T0 - 23 * H, f: 0, n: NOTE } },
      dms: { [ANN]: { ch: DM_A, after: sf(T0, 50), last: now.getTime() }, [BOB]: { ch: DM_B, after: sf(T0, 50), last: now.getTime() } },
    };
    const dmMsg = (at: number, k: number, author: string, text: string, ref = "") => ({ ...msg(at, k, author, text), ...(ref ? { type: 19, message_reference: { message_id: ref } } : {}) });
    const b = pbot({ dm: { [DM_A]: [
      dmMsg(T0 + 10_000, 60, ANN, "reply to the receipt", RCPT),
      dmMsg(T0 + 11_000, 61, ANN, "just more words"),
      { ...msg(T0 + 12_000, 62, "999999999999999999", ISSUE_DM_ACK_TEXT), author: { id: "999999999999999999", bot: true } },
      dmMsg(T0 + H, 63, ANN, "to the old ticket's note, past its day", NOTE),
      dmMsg(T0 + H + 1000, 64, ANN, "one too many"),
    ], [DM_B]: [dmMsg(T0 + 10_000, 70, BOB, "a stranger writes")] } });
    const r = await readChannel(priv({ follow_ups: 2 }), TOKEN, rs, now, dir, b.call);
    assertEquals(r.written, [sf(T0 + 10_000, 60), sf(T0 + 11_000, 61)]);
    const f1 = file(dir, sf(T0 + 10_000, 60)), f2 = file(dir, sf(T0 + 11_000, 61));
    assertEquals([f1.follow_up_of, f1.via, f1.private, f1.text, f2.follow_up_of], [sf(T0, 1), "dm", true, "reply to the receipt", sf(T0, 1)]);
    assertEquals([r.rs.issue_day?.follow_ups, r.rs.issue_day?.follow_over, r.rs.tickets?.[sf(T0, 1)]?.f], [2, 1, 2], "the third is past the ticket's 2");
    assertEquals([r.rs.dropped, r.rs.tickets?.[OLD]?.f], [1, 0], "a reply to the note of a ticket past its day is not kept, nor added to another");
    assert(!b.log.includes(`GET /channels/${DM_B}/messages`), "Bob filed no ticket: his conversation is never fetched");
    assertEquals(r.rs.written, 0, "no follow-up counts as a ticket of the channel's day");
    // A message in the conversation older than the ticket is never added to it, even one that names its receipt.
    const rs2: DiscordReadState = { ...placed(now), tickets: { [sf(T0, 1)]: { a: ANN, t: T0, f: 0, r: RCPT } }, dms: { [ANN]: { ch: DM_A, after: sf(T0 - 9000, 50), last: now.getTime() } } };
    const b2 = pbot({ dm: { [DM_A]: [dmMsg(T0 - 5000, 65, ANN, "before the ticket"), dmMsg(T0 - 4000, 66, ANN, "before it, naming the receipt", RCPT)] } });
    const r2 = await readChannel(priv(), TOKEN, rs2, now, `${dir}/b`, b2.call);
    assertEquals([r2.written, r2.rs.dropped], [[], 2]);
    // Off: no conversation is read at all.
    const b3 = pbot({ dm: { [DM_A]: [dmMsg(T0 + 10_000, 60, ANN, "x")] } });
    const r3 = await readChannel(desk(), TOKEN, rs, now, `${dir}/c`, b3.call);
    assertEquals([r3.written, b3.log], [[], [`GET /channels/${CH}/messages`]]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier, private): a follow-up's pictures in the conversation share the ticket's allowance", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0 + 60_000);
    const rs: DiscordReadState = { ...placed(now), tickets: { [sf(T0, 1)]: { a: ANN, t: T0, f: 0, s: 1 } }, dms: { [ANN]: { ch: DM_A, after: sf(T0, 50), last: now.getTime() } } };
    const c = cdn();
    const b = pbot({ dm: { [DM_A]: [withAtt(msg(T0 + 10_000, 60, ANN, "see"), [att("b.png"), att("c.png")])] } });
    const r = await readChannel(priv({ screenshots: true, shots_per_ticket: 2 }), TOKEN, rs, now, dir, b.call, { on: true, fetch: c.fetch });
    assertEquals([r.written, c.asked, r.rs.tickets?.[sf(T0, 1)]?.s], [[sf(T0 + 10_000, 60)], ["b.png"], 2], "one left of 2");
    const off = cdn();
    await readChannel(priv(), TOKEN, rs, now, `${dir}/off`, pbot({ dm: { [DM_A]: [withAtt(msg(T0 + 10_000, 60, ANN, "see"), [att("b.png")])] } }).call, { on: true, fetch: off.fetch });
    assertEquals(off.asked, [], "Screenshots off: names only");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("issues (courier, private): a private ticket's receipt and notes go to its sender's conversation, never the channel; the fixed post stays in the channel; the wording must fit the place", async () => {
  const root = tmp(); const dir = `${root}/issues-out`;
  try {
    Deno.mkdirSync(`${dir}/approved`, { recursive: true });
    const w = (name: string, b: Record<string, unknown>) => Deno.writeTextFileSync(`${dir}/approved/${name}`, JSON.stringify({ decided: "approve", decided_by: "issues-auto", decided_at: "t", ...b }));
    const note = (k: number, text: string, over: Record<string, unknown> = {}) => ({ kind: "reply", note: "x", to: "desk", reply_to: sf(T0, k), text, ...over });
    const dmDetail = (k: number) => `PROMPIT: ticket T-${k} needs more detail. Reply here with what you did, what happened and any error message.`;
    const chDetail = (k: number) => `PROMPIT: ticket T-${k} needs more detail. Reply to your ticket with what you did, what happened and any error message.`;
    w(`${sf(T0, 1)}.json`, JSON.parse(receipt("desk", 1, { private: true })));
    w(`${sf(T0, 1)}.note.json`, note(1, dmDetail(1), { private: true }));
    w(`${sf(T0, 2)}.note.json`, note(2, chDetail(2), { private: true }));                       // channel words, private ticket
    w(`${sf(T0, 3)}.note.json`, note(3, dmDetail(3)));                                           // DM words, public ticket
    w(`${sf(T0, 4)}.note.json`, note(4, "PROMPIT: ticket T-4 matches known issue I-3.", { private: true }));   // sender no longer known
    w(`${sf(T0, 5)}.note.json`, note(5, "PROMPIT: ticket T-5 matches known issue I-3."));         // filed in public before the switch
    w("post-desk-3.json", { kind: "post", issue: 3, to: "desk", text: "PROMPIT: issue I-3 is fixed in version v12.108." });
    const now = new Date(2026, 10, 10, 12, 0, 0);
    const conn = receiptConn(50);
    conn.discord.destinations[0] = priv({ reply_daily_cap: 50 });
    const reads: Record<string, DiscordReadState> = { [CH]: { ...freshReadState("desk", now),
      tickets: { [sf(T0, 1)]: { a: ANN, t: T0, f: 0 } },
      asked: { [sf(T0, 1)]: { a: ANN, dm: false, t: T0 }, [sf(T0, 2)]: { a: ANN, dm: false, t: T0 } } } };
    const b = pbot();
    const r = await deliverIssueReceipts(dir, conn, TOKEN, today(), now, b.call, reads);
    assertEquals(r.sent.sort(), [`${sf(T0, 1)}.json`, `${sf(T0, 1)}.note.json`, `${sf(T0, 5)}.note.json`, "post-desk-3.json"].sort());
    const why = (k: number) => r.failed.find((f) => f.name.startsWith(sf(T0, k)))!.why;
    assert(why(2).includes("words are the channel's") && why(3).includes("for a private conversation") && why(4).includes("no longer knows who filed it"), JSON.stringify(r.failed));
    const toDm = b.calls.filter((c) => c.method === "POST" && c.path === `/channels/${DM_A}/messages`);
    assertEquals(toDm.map((c) => body(c).content), ["PROMPIT: ticket T-1 received.", dmDetail(1)], "in Ann's conversation, as plain messages");
    assert(toDm.every((c) => body(c).message_reference === undefined));
    const toCh = b.calls.filter((c) => c.method === "POST" && c.path === `/channels/${CH}/messages`).map((c) => String(body(c).content));
    assertEquals(toCh.sort(), ["PROMPIT: issue I-3 is fixed in version v12.108.", "PROMPIT: ticket T-5 matches known issue I-3."].sort(), "only the fixed post and a public ticket's note");
    assertEquals([reads[CH].tickets![sf(T0, 1)].r, reads[CH].tickets![sf(T0, 1)].n], [sf(T0 + 999_000, 901), sf(T0 + 999_000, 902)], "the receipt's and the note's IDs: a reply to either adds to the ticket");
    assertEquals(r.day.issues, { desk: 4 }, "within the desk's one cap");
    assert(ISSUE_NOTE_RE.test(dmDetail(9)) && ISSUE_NOTE_RE.test(chDetail(9)), "both wordings are fixed notes");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("issues (courier, private): who filed a private ticket is kept past support's 14 days, within its count; the status says the desk takes tickets in private", async () => {
  const dir = tmp();
  try {
    const now = new Date(T0 + 20 * DAY);
    const rs: DiscordReadState = { ...placed(now), asked: { [sf(T0, 1)]: { a: ANN, dm: false, t: T0 } } };
    assert(20 * DAY > ASKED_KEEP_MS);
    const b = pbot({ pub: [msg(T0 + 20 * DAY - 1000, 2, BOB)] });
    const r = await readChannel(priv(), TOKEN, rs, now, dir, b.call);
    assertEquals(Object.keys(r.rs.asked ?? {}).sort(), [sf(T0, 1), sf(T0 + 20 * DAY - 1000, 2)].sort(), "Ann's 20-day-old ticket is still known");
    // within its count: a desk that already knows ASKED_MAX senders drops the oldest for a new ticket (ruling 3: 1000, oldest dropped).
    const full: DiscordReadState = { ...placed(now), asked: Object.fromEntries(Array.from({ length: ASKED_MAX }, (_, i) => [sf(T0, 100 + i), { a: ANN, dm: false, t: T0 + i }])) };
    const rf = await readChannel(priv(), TOKEN, full, now, dir, pbot({ pub: [msg(T0 + 20 * DAY - 900, 4, BOB)] }).call);
    const kept = Object.keys(rf.rs.asked ?? {});
    assertEquals([kept.length, kept.includes(sf(T0, 100)), kept.includes(sf(T0, 101)), kept.includes(sf(T0 + 20 * DAY - 900, 4))], [ASKED_MAX, false, true, true], "the count holds: the oldest dropped, the new ticket's sender kept");
    const conn: ConnectorsFile = { discord: { enabled: true, destinations: [priv()], mine_daily_cap: 5 }, routes: [] };
    const st = discordStatus(conn, {}, freshDiscordDay("2026-11-10"), { net: true, unreadable: [] }, null, { token: TOKEN, reads: { [CH]: r.rs } });
    const read = (st.destinations as Record<string, unknown>[])[0].read as Record<string, unknown>;
    assertEquals([read.private, read.conversations, read.closed_today, read.delete_problem], [true, 1, 0, null]);
    const off = discordStatus({ discord: { enabled: true, destinations: [desk()], mine_daily_cap: 5 }, routes: [] }, {}, freshDiscordDay("2026-11-10"), { net: true, unreadable: [] }, null, { token: TOKEN, reads: { [CH]: r.rs } });
    assert(!("private" in ((off.destinations as Record<string, unknown>[])[0].read as Record<string, unknown>)), "off: not said");
    // Without Manage Messages it says so in the desk's own words.
    const no = pbot({ pub: [msg(T0 + 20 * DAY - 500, 3, ANN)] });
    const call: DiscordBotCall = (m, p, t, bd) => m === "DELETE" ? Promise.resolve({ status: 403, body: { code: 50013 } }) : no.call(m, p, t, bd);
    const r2 = await readChannel(priv(), TOKEN, r.rs, now, dir, call);
    assert(String(r2.rs.delete_problem).startsWith("the bot may not take tickets down in this channel: give it Manage Messages there"), String(r2.rs.delete_problem));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});
