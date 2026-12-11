// The courier's Slack: offline like every courier test. Slack's Web API is an injected SlackCall, never slack.com, and the
// permission test is injected too.
import {
  parseSlackSettings, slackPass, slackTokenProblem, slackTokenFromText, scrubSlack, slackEscape, slackInText, sameSlackMessage, isSlackKind,
  withSlackTokenPlaceholder, forgetSlackAuth, slackTsCompare, SLACK_IN_DIR, SLACK_OUT_DIR, SLACK_HOST, SLACK_TOKEN_PLACEHOLDER, SLACK_ALLOW_MAX,
  freshSlackState, forgetSlackWorkspace, slackReact, slackStatusEdit, SLACK_RECEIPT_NAME, SLACK_RECEIPT_SCOPE_PROBLEM, type SlackAnswer, type SlackCall, type SlackSettings, type SlackState,
} from "./slack.ts";
import { DISCORD_CLAIM_STALE_MS, RECEIPT_RETRY_MS, STATUS_OUT_DIR, STATUS_EDIT_GAP_MS, STATUS_EDITS_MAX, STATUS_POSTS_PER_DAY, freshStatusBook } from "./discord.ts";
import { deliverOutbox } from "./outbox.ts";
import { sameTelegramMessage } from "./telegram.ts";
import { forgetConnector, withConnectorPlaceholders, type CourierState } from "./courier.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function exists(p: string): boolean { try { Deno.statSync(p); return true; } catch { return false; } }

// Fake tokens, put together at run time so no secret scanner takes a line of this file for a real one.
const XOX = "xo" + "x";
const TOKEN = XOX + "b-1234567890-0987654321-AbCdEfGhIjKlMnOpQrStUvWx";
const USER_TOKEN = XOX + "p-1234567890-0987654321-abcdefghijkl";
const ME = "U0ME", YOU = "U0YOU", STRANGER = "U0STRANGER";
const NOW = new Date("2026-11-06T10:00:00Z");
const DM: Record<string, string> = { [ME]: "D0ME", [YOU]: "D0YOU", [STRANGER]: "D0STRANGER" };

type Msg = Record<string, unknown>;
/** A stand-in for Slack. `dms` holds each DM's messages; history answers what is newer than `oldest` (newest first), or the
 *  newest one for a first look (limit 1). Every call is recorded. */
function fakeSlack(dms: Record<string, Msg[]>, o: { team?: string; bot?: string; answer?: Partial<Record<string, (args: Record<string, string>) => SlackAnswer>> } = {}) {
  const calls: { method: string; token: string; args: Record<string, string> }[] = [];
  let ts = 1_762_430_000;
  const call: SlackCall = (method, token, args) => {
    calls.push({ method, token, args });
    const own = o.answer?.[method];
    if (own) return Promise.resolve(own(args));
    if (method === "auth.test") return Promise.resolve({ status: 200, body: { ok: true, team: "Pat's place", team_id: o.team ?? "T0TEAM", user_id: o.bot ?? "U0BOT", bot_id: "B0BOT" } });
    if (method === "conversations.open") return Promise.resolve({ status: 200, body: { ok: true, channel: { id: DM[args.users] } } });
    if (method === "conversations.history") {
      const all = [...(dms[args.channel] ?? [])].sort((a, b) => slackTsCompare(String(b.ts), String(a.ts)));
      const list = args.oldest ? all.filter((m) => slackTsCompare(String(m.ts), args.oldest) > 0) : all;
      return Promise.resolve({ status: 200, body: { ok: true, messages: list.slice(0, Number(args.limit)), has_more: list.length > Number(args.limit) } });
    }
    return Promise.resolve({ status: 200, body: { ok: true, channel: args.channel, ts: `${++ts}.000100` } });
  };
  return { call, calls };
}
const msg = (user: string, ts: string, text: string, extra: Msg = {}): Msg => ({ type: "message", user, ts, text, ...extra });

function setup(): { dir: string; outbox: string; settings: SlackSettings; cleanup: () => void } {
  const dir = Deno.makeTempDirSync({ prefix: "slack_" }).replace(/\\/g, "/") + "/";
  const outbox = dir + "proj/outbox";
  Deno.mkdirSync(outbox, { recursive: true });
  const settings = parseSlackSettings({ enabled: true, allow_ids: [ME, YOU], members: [{ address: "pip", project: "proj", outbox }], default: "proj", daily_cap: 3 })!;
  return { dir, outbox, settings, cleanup: () => Deno.removeSync(dir, { recursive: true }) };
}
const allowed = () => true;
const inFiles = (dir: string) => { try { return [...Deno.readDirSync(dir + SLACK_IN_DIR)].map((e) => e.name).filter((n) => n.endsWith(".json")).sort(); } catch { return []; } };
const readIn = (dir: string, n: string) => JSON.parse(Deno.readTextFileSync(`${dir}${SLACK_IN_DIR}/${n}`));

Deno.test("slack: settings keep only member IDs, at most five, and need someone listed and a Prop", () => {
  const s = parseSlackSettings({ enabled: true, allow_ids: [ME, " " + YOU, "u0lower", "12345", ME, "W0ENT", "U1", "U2X", "U3X", "U4X", "U5X"], members: [{ address: "Pip", project: "p", outbox: "/o" }, { address: "pip", project: "q", outbox: "/q" }], daily_cap: 999 });
  assert(s, "on");
  assertEquals(s.allow_ids, [ME, YOU, "W0ENT", "U2X", "U3X"], "IDs only, once each, the first five");
  assertEquals(s.allow_ids.length, SLACK_ALLOW_MAX);
  assertEquals(s.members, [{ address: "pip", project: "p", outbox: "/o" }], "one Prop per address");
  assertEquals([s.daily_cap, s.auto_send, s.default], [200, false, "p"]);
  assertEquals(parseSlackSettings({ enabled: true, allow_ids: [], members: [{ address: "pip", project: "p", outbox: "/o" }] }), null, "nobody listed: nothing asked");
  assertEquals(parseSlackSettings({ enabled: true, allow_ids: [ME], members: [] }), null, "no Prop: nothing asked");
  assertEquals(parseSlackSettings({ enabled: false, allow_ids: [ME], members: [{ address: "pip", project: "p", outbox: "/o" }] }), null, "off");
});

Deno.test("slack: a bot token is told from the other Slack tokens in fixed words, and the token never stays in an error", () => {
  assertEquals(slackTokenProblem(TOKEN), null);
  assert(/user token/.test(slackTokenProblem(USER_TOKEN)!), "a user token is named");
  assert(/app-level/.test(slackTokenProblem("xapp-1-A0-1234567890-abcdefabcdef")!), "an app-level token is named");
  assert(/space/.test(slackTokenProblem(TOKEN + " x")!), "a space");
  for (const t of [USER_TOKEN, TOKEN + " x", "https://slack.com/x"]) assert(!slackTokenProblem(t)!.includes(t), "nothing quoted");
  assertEquals(slackTokenFromText(JSON.stringify({ slack_bot_token: SLACK_TOKEN_PLACEHOLDER })), "", "the placeholder is no token");
  assertEquals(slackTokenFromText(JSON.stringify({ slack_bot_token: TOKEN })), TOKEN);
  assertEquals(slackTokenFromText("{"), null, "a file that will not parse keeps the last token");
  const s = scrubSlack(`failed at https://slack.com/api/x with ${TOKEN} and ${XOX}b-other-token-123`, TOKEN);
  assert(!s.includes(TOKEN) && !s.includes("xoxb-") && !s.includes("https://"), s);
});

Deno.test("slack: text goes out with Slack's three control characters escaped and comes in with them undone", () => {
  assertEquals(slackEscape("<!channel> a&b <https://x|click> 2 > 1"), "&lt;!channel&gt; a&amp;b &lt;https://x|click&gt; 2 &gt; 1");
  assertEquals(slackInText("a &lt;b&gt; &amp;lt; c\r\nd‮"), "a <b> &lt; c\nd", "&amp; last; line breaks kept; a bidi override dropped");
  assert(isSlackKind(JSON.stringify({ kind: "slack", text: "x" })) && !isSlackKind(JSON.stringify({ kind: "telegram" })) && !isSlackKind("{"));
});

Deno.test("slack: only the listed people's DMs are opened; the first look starts after the newest message; newer plain messages are written once, each numbered, and the place moves on", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const dms: Record<string, Msg[]> = { D0ME: [msg(ME, "1762430000.000100", "old, before PROMPIT")], D0YOU: [], D0STRANGER: [msg(STRANGER, "1762430001.000100", "let me in")] };
    const f = fakeSlack(dms);
    let r = await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
    assertEquals(f.calls.filter((c) => c.method === "conversations.open").map((c) => c.args.users), [ME, YOU], "only the list's DMs are opened");
    assert(!f.calls.some((c) => c.args.channel === "D0STRANGER" || c.args.users === STRANGER), "a stranger's DM is never asked for");
    assertEquals(inFiles(dir), [], "the first look reads nothing older");
    assertEquals(r.state.oldest.D0ME, "1762430000.000100", "the place is the newest message");
    assert(r.state.oldest.D0YOU && r.status.reading === true && r.status.team === "Pat's place", "an empty DM starts now; the workspace is said");
    assert(f.calls.every((c) => c.token === TOKEN), "every call carries the token");
    // New messages: a plain one, and what is never kept.
    dms.D0ME.push(
      msg(ME, "1762430100.000100", "@pip fix &lt;the&gt; counter"),
      msg(ME, "1762430101.000100", "edited", { subtype: "message_changed" }),
      msg("U0BOT", "1762430102.000100", "PROMPIT: my own", { bot_id: "B0BOT" }),
      msg(ME, "1762430103.000100", "a picture", { files: [{ id: "F1" }] }),
      msg(YOU, "1762430104.000100", "someone else in my DM?"),
      msg(ME, "1762430105.000200", "second"),
    );
    r = await slackPass(dir, settings, TOKEN, r.state, NOW, f.call, allowed);
    assertEquals(inFiles(dir), ["1.json", "2.json"], "two plain messages from that person, numbered in order");
    const one = readIn(dir, "1.json");
    assertEquals([one.from, one.message_id, one.sl_ref, one.author_id, one.text], ["slack", "1", "D0ME:1762430100.000100", ME, "@pip fix <the> counter"]);
    assert(typeof one.epoch === "string" && one.epoch === r.state.epoch, "the numbering's epoch is in the file");
    assertEquals(r.state.oldest.D0ME, "1762430105.000200", "the place moved past everything read");
    assertEquals(r.state.refs["2"], ["D0ME", "1762430105.000200"]);
    assertEquals(r.state.next, 3);
    // Asked again (Slack answering the same, or a place lost): nothing is written twice.
    const lost = { ...r.state, oldest: { ...r.state.oldest, D0ME: "1762430000.000100" } };
    Deno.removeSync(`${dir}${SLACK_IN_DIR}/1.json`);
    r = await slackPass(dir, settings, TOKEN, lost, NOW, f.call, allowed);
    assertEquals(inFiles(dir), ["2.json"], "already handed over: not written again");
    // A third pass asks only past the place.
    const before = f.calls.length;
    await slackPass(dir, settings, TOKEN, r.state, NOW, f.call, allowed);
    const hist = f.calls.slice(before).filter((c) => c.method === "conversations.history");
    assertEquals(hist.map((c) => c.args.oldest), ["1762430105.000200", r.state.oldest.D0YOU]);
    assert(hist.every((c) => c.args.inclusive === "false"));
    assertEquals(f.calls.slice(before).filter((c) => c.method === "auth.test").length, 0, "the token is checked once, not every pass");
  } finally { cleanup(); }
});

Deno.test("slack: a message file lost from state is found again in slack-in/ by the same rule PROMPIT uses", () => {
  const a = { sl_ref: "D0ME:1.1", author_id: ME, at: "t" };
  assert(sameSlackMessage(a, { ...a, text: "other" }), "the same DM, ts, sender and time");
  assert(!sameSlackMessage(a, { ...a, at: "u" }) && !sameSlackMessage({}, {}), "anything else is another");
  assert(!sameTelegramMessage(a, a), "Telegram's rule reads tg_ref, so a Slack message is never one of Telegram's");
});

Deno.test("slack: an approved answer goes to the DM of the message it answers, escaped, as plain text with no preview; its receipt names the message, never the text", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const f = fakeSlack({ D0ME: [], D0YOU: [] });
    let r = await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
    const st: SlackState = { ...r.state, refs: { "7": ["D0YOU", "1762430200.000100"], "8": ["D0GONE", "1762430201.000100"] } };
    const ap = dir + SLACK_OUT_DIR + "/approved";
    Deno.mkdirSync(ap, { recursive: true });
    Deno.writeTextFileSync(ap + "/7.json", JSON.stringify({ kind: "reply", to: "slack", reply_to: "7", text: "PROMPIT: <!channel> done & dusted", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync(ap + "/8.json", JSON.stringify({ kind: "reply", to: "slack", reply_to: "8", text: "to someone gone", decided: "approve", decided_by: "operator" }));
    Deno.writeTextFileSync(ap + "/9.json", JSON.stringify({ kind: "reply", to: "slack", reply_to: "7", text: "not decided" }));
    r = await slackPass(dir, settings, TOKEN, st, NOW, f.call, allowed);
    const posts = f.calls.filter((c) => c.method === "chat.postMessage");
    assertEquals(posts.length, 1, "only the approved answer to someone still listed");
    assertEquals(posts[0].args, { channel: "D0YOU", text: "PROMPIT: &lt;!channel&gt; done &amp; dusted", mrkdwn: "false", unfurl_links: "false", unfurl_media: "false" });
    const sent = JSON.parse(Deno.readTextFileSync(dir + SLACK_OUT_DIR + "/sent/7.json"));
    assert(/^Slack message D0YOU:\d+\.\d+$/.test(sent.courier.detail), sent.courier.detail);
    assert(!JSON.stringify(sent.courier).includes("dusted"), "the receipt holds no text of its own");
    const gone = JSON.parse(Deno.readTextFileSync(dir + SLACK_OUT_DIR + "/failed/8.json"));
    assert(/no longer on the list|no longer remembered/.test(gone.courier.detail), gone.courier.detail);
    const nd = JSON.parse(Deno.readTextFileSync(dir + SLACK_OUT_DIR + "/failed/9.json"));
    assertEquals(nd.courier.detail, "not approved by the operator");
    assertEquals([r.state.sent, r.state.failed], [1, 2]);
    assertEquals(r.messages.length, 2, "each failure goes to the phone");
  } finally { cleanup(); }
});

Deno.test("slack (Prop: Set a reminder when asked): a reminder goes from slack-out only, into the DM the courier keeps with the one person it is for while listed, escaped; by the rule only with approval off, no link, within the cap", async () => {
  forgetSlackAuth();
  const { dir, settings, outbox, cleanup } = setup();
  try {
    const f = fakeSlack({ D0ME: [], D0YOU: [] });
    const first = await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
    assertEquals(first.state.dms[YOU], "D0YOU", "VALIDITY: the courier keeps that person's DM");
    const ap = dir + SLACK_OUT_DIR + "/approved/";
    Deno.mkdirSync(ap, { recursive: true });
    const rem = (o: Record<string, unknown> = {}) => JSON.stringify({ kind: "reminder", to: "slack", person: YOU, text: "Reminder: <!channel> pay rent", decided: "approve", decided_by: "operator", project: "proj", reminder: 1, ...o });
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-1-100.json", rem());
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-2-100.json", rem({ person: STRANGER }));
    Deno.writeTextFileSync(ap + "rem-0a1b2c3d-3-100.json", rem({ decided_by: "rule" }));
    Deno.writeTextFileSync(outbox + "/r.json", rem({ text: "FROM-OUTBOX" }));
    // A DM the courier still keeps with someone taken off the list since: never used for a reminder.
    const r = await slackPass(dir, { ...settings, auto_send: true }, TOKEN, { ...first.state, dms: { ...first.state.dms, [STRANGER]: "D0STRANGER" } }, NOW, f.call, allowed);
    const posts = f.calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args);
    assertEquals(posts, [
      { channel: "D0YOU", text: "Reminder: &lt;!channel&gt; pay rent", mrkdwn: "false", unfurl_links: "false", unfurl_media: "false" },
      { channel: "D0YOU", text: "Reminder: &lt;!channel&gt; pay rent", mrkdwn: "false", unfurl_links: "false", unfurl_media: "false" },
    ], "the operator's and the rule's, in that person's DM, escaped");
    let failed: string[] = [];
    try { failed = [...Deno.readDirSync(dir + SLACK_OUT_DIR + "/failed")].map((e) => e.name).sort(); } catch { /* none */ }
    assertEquals(failed, ["rem-0a1b2c3d-2-100.json"], "someone not on the list");
    assertEquals([r.state.auto >= 1, JSON.stringify(f.calls).includes("FROM-OUTBOX")], [true, false], "the rule's counted; nothing from a Prop's outbox");
    for (const [why, o, s] of [
      ["approval on", {}, { auto_send: false }],
      ["a link", { text: "Reminder: https://x.example" }, { auto_send: true }],
      ["the cap", {}, { auto_send: true, daily_cap: 0 }],
    ] as [string, Record<string, unknown>, Partial<SlackSettings>][]) {
      Deno.writeTextFileSync(ap + "rem-0a1b2c3d-9-100.json", rem({ decided_by: "rule", ...o }));
      const fx = fakeSlack({ D0ME: [], D0YOU: [] });
      await slackPass(dir, { ...settings, ...s }, TOKEN, r.state, NOW, fx.call, allowed);
      assertEquals(fx.calls.filter((c) => c.method === "chat.postMessage").length, 0, why);
    }
  } finally { cleanup(); }
});

Deno.test("slack: under the operator's rule a Prop's own messages go by themselves within the daily cap, never with a link, a picture or a video, labelled by the courier", async () => {
  forgetSlackAuth();
  const { dir, outbox, cleanup } = setup();
  try {
    const settings = parseSlackSettings({ enabled: true, allow_ids: [ME], members: [{ address: "pip", project: "proj", outbox }], daily_cap: 2, auto_send: true })!;
    const f = fakeSlack({ D0ME: [] });
    const w = (n: string, o: Record<string, unknown>) => Deno.writeTextFileSync(`${outbox}/${n}`, JSON.stringify({ kind: "slack", ...o }));
    w("a1.json", { text: "one" });
    w("a2.json", { text: "see https://example.com" });
    w("a3.json", { text: "a picture", image: "images/x.png" });
    w("a4.json", { text: "a video", video: "videos/x.webm" });
    w("a5.json", { text: "two" });
    w("a6.json", { text: "three, past the cap" });
    w("t1.json", { kind: "telegram", text: "not Slack's" });
    const r = await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
    const texts = f.calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args.text);
    assertEquals(texts, ["@pip: one", "@pip: two"], "the cap takes the oldest; the label is the courier's");
    for (const n of ["a2.json", "a3.json", "a4.json", "a6.json", "t1.json"]) assert(exists(`${outbox}/${n}`), n + " waits for a person");
    assert(exists(`${outbox}/sent/a1.json`) && exists(`${outbox}/sent/a5.json`));
    assertEquals(r.state.auto, 2);
    // An approved request that names a picture is refused: text only.
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/b1.json`, JSON.stringify({ kind: "slack", text: "pic", image: "images/x.png", decided: "approve", decided_by: "operator" }));
    await slackPass(dir, settings, TOKEN, r.state, NOW, f.call, allowed);
    assert(/text only/.test(JSON.parse(Deno.readTextFileSync(`${outbox}/failed/b1.json`)).courier.detail));
    // The mail courier leaves a Slack request alone.
    Deno.writeTextFileSync(`${outbox}/approved/b2.json`, JSON.stringify({ kind: "slack", text: "x", decided: "approve", decided_by: "operator" }));
    const d = await deliverOutbox({ outbox, allow_to: ["a@b.c"] }, { host: "x", port: 1, user: "u", pass: "p", from: "a@b.c" }, () => Promise.resolve({ ok: true as const, reply: "250 ok" }));
    assert(exists(`${outbox}/approved/b2.json`), "not filed as malformed mail");
    assertEquals(d.failed.length, 0);
  } finally { cleanup(); }
});

Deno.test("slack: a rate limit waits the time Slack names; a refused token stops Slack for the pass and says why; no permission, no call", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const rl = fakeSlack({}, { answer: { "auth.test": () => ({ status: 429, body: null, retryAfterMs: 30_000 }) } });
    const r = await slackPass(dir, settings, TOKEN, undefined, NOW, rl.call, allowed);
    assertEquals(r.state.retry_at, new Date(NOW.getTime() + 30_000).toISOString());
    const n = rl.calls.length;
    await slackPass(dir, settings, TOKEN, r.state, new Date(NOW.getTime() + 10_000), rl.call, allowed);
    assertEquals(rl.calls.length, n, "nothing asked while it waits");
    const bad = fakeSlack({}, { answer: { "auth.test": () => ({ status: 200, body: { ok: false, error: "invalid_auth" } }) } });
    const b = await slackPass(dir, settings, TOKEN, undefined, NOW, bad.call, allowed);
    assertEquals(bad.calls.map((c) => c.method), ["auth.test"], "nothing more is asked");
    assert(b.status.reading === false && /refused the bot token/.test(String(b.status.last_error)), String(b.status.last_error));
    const down = fakeSlack({}, { answer: { "auth.test": () => ({ status: 0, body: null, error: scrubSlack(`fetch failed for ${TOKEN}`, TOKEN) }) } });
    const dn = await slackPass(dir, settings, TOKEN, undefined, NOW, down.call, allowed);
    assert(!JSON.stringify(dn).includes(TOKEN), "the token is in no status or state");
    const none = fakeSlack({});
    const p = await slackPass(dir, settings, TOKEN, undefined, NOW, none.call, (d) => !(d.name === "net" && d.host === SLACK_HOST));
    assertEquals([none.calls.length, p.status.restart_needed], [0, true], "without slack.com on the run line nothing is called");
    const t = await slackPass(dir, settings, USER_TOKEN, undefined, NOW, none.call, allowed);
    assertEquals([none.calls.length, t.status.token], [0, "not a token"], "a user token is never sent");
    const off = await slackPass(dir, null, TOKEN, undefined, NOW, none.call, allowed);
    assertEquals([none.calls.length, off.status.enabled], [0, false]);
  } finally { cleanup(); }
});

Deno.test("slack: another workspace's token forgets the DMs, places and references, and numbers in a new epoch", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const a = fakeSlack({ D0ME: [], D0YOU: [] });
    const r = await slackPass(dir, settings, TOKEN, undefined, NOW, a.call, allowed);
    const old: SlackState = { ...r.state, refs: { "4": ["D0ME", "1.1"] }, next: 5, sent: 3 };
    forgetSlackAuth();
    const b = fakeSlack({ D0ME: [], D0YOU: [] }, { team: "T0OTHER" });
    const r2 = await slackPass(dir, settings, TOKEN, old, NOW, b.call, allowed);
    assertEquals([r2.status.team_changed, r2.state.team, r2.state.next, Object.keys(r2.state.refs).length, r2.state.sent], [true, "T0OTHER", 1, 0, 3], "the day's count stays");
    assert(r2.state.epoch !== old.epoch, "a new epoch");
    assertEquals(b.calls.filter((c) => c.method === "conversations.open").length, 2, "the DMs are opened again");
  } finally { cleanup(); }
});

Deno.test("slack: a claim left by a pass that died is filed once as failed, never sent again", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const ap = dir + SLACK_OUT_DIR + "/approved";
    Deno.mkdirSync(ap, { recursive: true });
    const p = ap + "/3.json.sending";
    Deno.writeTextFileSync(p, JSON.stringify({ kind: "reply", to: "slack", reply_to: "3", text: "x", decided: "approve", decided_by: "operator" }));
    const old = new Date(NOW.getTime() - DISCORD_CLAIM_STALE_MS - 1000);
    Deno.utimeSync(p, old, old);
    const f = fakeSlack({ D0ME: [], D0YOU: [] });
    await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
    assert(!exists(p) && /UNKNOWN/.test(JSON.parse(Deno.readTextFileSync(dir + SLACK_OUT_DIR + "/failed/3.json")).courier.detail));
    assertEquals(f.calls.filter((c) => c.method === "chat.postMessage").length, 0);
  } finally { cleanup(); }
});

Deno.test("slack: courier.json gets the slack_bot_token placeholder line once, verified", () => {
  const t = withSlackTokenPlaceholder('{\n  "gotify_url": "http://127.0.0.1:8080"\n}\n');
  assert(t && JSON.parse(t).slack_bot_token === SLACK_TOKEN_PLACEHOLDER && JSON.parse(t).gotify_url === "http://127.0.0.1:8080", String(t));
  assertEquals(withSlackTokenPlaceholder(t!), null, "already there");
  assertEquals(withSlackTokenPlaceholder("not json"), null);
});

/* ---- review of the Slack PR: guards no test above held ---- */

Deno.test("slack (review): a message an app posts as the person, carrying a bot_id, is never read", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const dms: Record<string, Msg[]> = { D0ME: [], D0YOU: [] };
    const f = fakeSlack(dms);
    let r = await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
    // An empty DM's first look starts at NOW (1793959200.000000): these come after it.
    dms.D0ME.push(msg(ME, "1793960000.000100", "an app writing as me", { bot_id: "B0APP", app_id: "A0APP" }), msg(ME, "1793960001.000100", "me"));
    r = await slackPass(dir, settings, TOKEN, r.state, NOW, f.call, allowed);
    assertEquals(inFiles(dir).map((n) => readIn(dir, n).text), ["me"], "only the person's own plain message");
    assertEquals(r.state.oldest.D0ME, "1793960001.000100", "the place moves past both");
  } finally { cleanup(); }
});

Deno.test("slack (review): only the operator's approval sends; approve with no decider or another one, or slack-auto on a Prop's message, is filed as not approved", async () => {
  forgetSlackAuth();
  const { dir, outbox, settings, cleanup } = setup();
  try {
    const f = fakeSlack({ D0ME: [], D0YOU: [] });
    let r = await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
    const st: SlackState = { ...r.state, refs: { "7": ["D0YOU", "1762430200.000100"] } };
    const ap = dir + SLACK_OUT_DIR + "/approved";
    Deno.mkdirSync(ap, { recursive: true });
    const answer = (n: string, o: Record<string, unknown>) => Deno.writeTextFileSync(`${ap}/${n}.json`, JSON.stringify({ kind: "reply", to: "slack", reply_to: "7", text: "PROMPIT: " + n, decided: "approve", ...o }));
    answer("1", {});
    answer("2", { decided_by: "model" });
    answer("3", { decided_by: "slack-auto" });
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    const own = (n: string, o: Record<string, unknown>) => Deno.writeTextFileSync(`${outbox}/approved/${n}.json`, JSON.stringify({ kind: "slack", text: n, decided: "approve", ...o }));
    own("p1", { decided_by: "slack-auto" });
    own("p2", {});
    own("p3", { decided_by: "operator" });
    r = await slackPass(dir, settings, TOKEN, st, NOW, f.call, allowed);
    const texts = f.calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args.text);
    assertEquals(texts, ["PROMPIT: 3", "@pip: p3"], "PROMPIT's own answer under its rule, and what the operator approved");
    for (const n of ["1", "2"]) assertEquals(JSON.parse(Deno.readTextFileSync(`${dir}${SLACK_OUT_DIR}/failed/${n}.json`)).courier.detail, "not approved by the operator", n);
    for (const n of ["p1", "p2"]) assertEquals(JSON.parse(Deno.readTextFileSync(`${outbox}/failed/${n}.json`)).courier.detail, "not approved by the operator", n);
    assertEquals([r.state.sent, r.state.failed], [2, 4]);
  } finally { cleanup(); }
});

Deno.test("slack (review): a reset from PROMPIT forgets Slack's workspace, DMs, places and references, keeps the day's counts, and puts only its token back to the PASTE- text", () => {
  const was: SlackState = { ...freshSlackState(), team: "T0TEAM", team_name: "Pat's place", bot_user: "U0BOT", dms: { [ME]: "D0ME" }, oldest: { D0ME: "1762430100.000100" }, refs: { "1": ["D0ME", "1762430100.000100"] }, next: 5, day: "2026-11-06", sent: 4, auto: 2 };
  const st = { last_seq: 3, slack: was } as unknown as CourierState;
  const r = forgetConnector(st, "slack");
  assert(r.slack, "Slack's state is still there");
  assertEquals([r.slack.team, r.slack.bot_user, r.slack.dms, r.slack.oldest, r.slack.refs, r.slack.next], [undefined, undefined, {}, {}, {}, 1], "what was kept for the workspace is forgotten");
  assertEquals([r.slack.day, r.slack.sent, r.slack.auto], ["2026-11-06", 4, 2], "the day's counts stay: no fresh allowance");
  assert(r.slack.epoch && r.slack.epoch !== was.epoch, "the numbering starts again in a new epoch");
  assertEquals((r as unknown as { last_seq: number }).last_seq, 3, "nothing else changes");
  const cfg = JSON.stringify({ gotify_token: "GOTIFYSECRET", telegram_bot_token: "123456:TELEGRAMSECRET", slack_bot_token: TOKEN }, null, 2);
  const p = withConnectorPlaceholders(cfg, "slack");
  assert(p.problem === null && p.text !== null, JSON.stringify(p));
  const o = JSON.parse(p.text);
  assertEquals([o.slack_bot_token, o.telegram_bot_token, o.gotify_token], [SLACK_TOKEN_PLACEHOLDER, "123456:TELEGRAMSECRET", "GOTIFYSECRET"], "Slack's token only");
  assertEquals(withConnectorPlaceholders(p.text, "slack"), { text: null, problem: null }, "already the placeholder");
});

/* ---- Show progress: the seen mark and status lines (26 November 2026) ---- */
const progressOn = (s: SlackSettings): SlackSettings => ({ ...s, progress: true });
/** A first pass (DMs opened, places noted), then one new message from ME in its DM: written as 1.json. */
async function firstMessage(dir: string, settings: SlackSettings, f: ReturnType<typeof fakeSlack>, dms: Record<string, Msg[]>): Promise<SlackState> {
  let r = await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
  dms.D0ME.push(msg(ME, "1793960100.000100", "@pip fix the counter"));
  r = await slackPass(dir, settings, TOKEN, r.state, NOW, f.call, allowed);
  return r.state;
}
const statusFile = (dir: string, n: string, o: Record<string, unknown>) => {
  Deno.mkdirSync(dir + STATUS_OUT_DIR, { recursive: true });
  Deno.writeTextFileSync(`${dir}${STATUS_OUT_DIR}/slack-${n}.json`, JSON.stringify({ kind: "status", via: "slack", to: "slack", reply_to: n, final: false, ...o }));
};
const statusLeft = (dir: string) => { try { return [...Deno.readDirSync(dir + STATUS_OUT_DIR)].map((e) => e.name).sort(); } catch { return []; } };

Deno.test("slack progress: the seen mark goes once, only under a kept message from that person in their own kept DM; anyone else's message gets no mark; off, none", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const dms: Record<string, Msg[]> = { D0ME: [], D0YOU: [], D0STRANGER: [msg(STRANGER, "1793960001.000100", "let me in")] };
    const f = fakeSlack(dms);
    let st = await firstMessage(dir, progressOn(settings), f, dms);
    const marks = () => f.calls.filter((c) => c.method === "reactions.add");
    assertEquals(marks().map((c) => c.args), [{ channel: "D0ME", timestamp: "1793960100.000100", name: SLACK_RECEIPT_NAME }], "one mark, the message's own DM and ts");
    assertEquals(SLACK_RECEIPT_NAME, "eyes");
    // Not a plain message from that person (another person, an app as the person, an edit): no file, no mark.
    dms.D0ME.push(msg(YOU, "1793960110.000100", "someone else in my DM?"), msg(ME, "1793960111.000100", "bot", { bot_id: "B1" }), msg(ME, "1793960112.000100", "edit", { subtype: "message_changed" }));
    let r = await slackPass(dir, progressOn(settings), TOKEN, st, NOW, f.call, allowed);
    assertEquals(marks().length, 1, "no mark for anyone else's message");
    assert(!f.calls.some((c) => c.args.channel === "D0STRANGER" || c.args.users === STRANGER), "a stranger is never asked about, marked or answered");
    // Asked again (a lost place, and the references lost too): the file is found in slack-in/, so no second mark.
    st = { ...r.state, oldest: { ...r.state.oldest, D0ME: "1793960000.000100" }, refs: {} };
    r = await slackPass(dir, progressOn(settings), TOKEN, st, NOW, f.call, allowed);
    assertEquals([inFiles(dir), r.state.refs["1"]], [["1.json"], ["D0ME", "1793960100.000100"]], "VALIDITY: found again, not written again");
    assertEquals(marks().length, 1, "given once");
    // Off: a new message is filed and gets no mark.
    dms.D0ME.push(msg(ME, "1793960120.000100", "more"));
    r = await slackPass(dir, settings, TOKEN, r.state, NOW, f.call, allowed);
    assertEquals([inFiles(dir).length, marks().length], [2, 1], "off: filed, no mark");
    assert(!("progress" in r.status) && !("receipt_problem" in r.status), "off: nothing about progress in the report");
  } finally { cleanup(); }
});

Deno.test("slack progress: an app not yet updated (no reactions:write) still delivers every message, answer and status line; the missing mark is reported with what to do and asked again an hour later", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const dms: Record<string, Msg[]> = { D0ME: [], D0YOU: [] };
    let refuse = true;
    const f = fakeSlack(dms, { answer: { "reactions.add": () => refuse ? { status: 200, body: { ok: false, error: "missing_scope", needed: "reactions:write" } } : { status: 200, body: { ok: true } } } });
    const s = progressOn(settings);
    let r = await slackPass(dir, s, TOKEN, undefined, NOW, f.call, allowed);
    dms.D0ME.push(msg(ME, "1793960100.000100", "@pip fix the counter"));
    statusFile(dir, "1", { phase: "queued" });
    const ap = dir + SLACK_OUT_DIR + "/approved";
    Deno.mkdirSync(ap, { recursive: true });
    r = await slackPass(dir, s, TOKEN, r.state, NOW, f.call, allowed);
    Deno.writeTextFileSync(ap + "/1.json", JSON.stringify({ kind: "reply", to: "slack", reply_to: "1", text: "done", decided: "approve", decided_by: "operator" }));
    r = await slackPass(dir, s, TOKEN, r.state, NOW, f.call, allowed);
    assertEquals(inFiles(dir), ["1.json"], "the message is filed");
    assertEquals([r.status.reading, r.state.sent], [true, 1], "reading goes on, and the answer is sent");
    assertEquals(f.calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args.text), ["PROMPIT: Got it. Starting soon.", "done"], "the status line and the answer went");
    assertEquals([r.status.receipt_problem, r.status.receipt_missing_scope], [SLACK_RECEIPT_SCOPE_PROBLEM, true]);
    assert(/App Manifest/.test(SLACK_RECEIPT_SCOPE_PROBLEM) && /Install App/.test(SLACK_RECEIPT_SCOPE_PROBLEM), "it says what to do");
    assertEquals(r.messages.length, 0, "not a failure for the phone, and never a stop");
    // Within the hour another message: no mark asked for. After it, asked again; given, the problem goes.
    const before = f.calls.filter((c) => c.method === "reactions.add").length;
    dms.D0ME.push(msg(ME, "1793960200.000100", "again"));
    r = await slackPass(dir, s, TOKEN, r.state, new Date(NOW.getTime() + 60_000), f.call, allowed);
    assertEquals(f.calls.filter((c) => c.method === "reactions.add").length, before, "not asked again within the hour");
    refuse = false;
    dms.D0ME.push(msg(ME, "1793960300.000100", "later"));
    r = await slackPass(dir, s, TOKEN, r.state, new Date(NOW.getTime() + RECEIPT_RETRY_MS + 1), f.call, allowed);
    assertEquals(f.calls.filter((c) => c.method === "reactions.add").length, before + 1, "asked again after the hour");
    assertEquals([r.status.receipt_problem, "receipt_missing_scope" in r.status], [null, false], "given: no problem");
    // A rate limit on the mark waits the time Slack names and stops nothing else.
    const g = fakeSlack(dms, { answer: { "reactions.add": () => ({ status: 429, body: null, retryAfterMs: 30_000 }) } });
    dms.D0ME.push(msg(ME, "1793960400.000100", "busy"));
    r = await slackPass(dir, s, TOKEN, r.state, new Date(NOW.getTime() + RECEIPT_RETRY_MS + 2), g.call, allowed);
    assertEquals([r.status.reading, r.state.receipt_problem, r.state.receipt_retry_at], [true, null, new Date(NOW.getTime() + RECEIPT_RETRY_MS + 2 + 30_000).toISOString()]);
  } finally { cleanup(); }
});

Deno.test("slack progress: a status line is posted into the person's DM as plain text, not in a thread, then edited by the ts Slack answered with; switched off, every Slack status file is removed unsent", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const dms: Record<string, Msg[]> = { D0ME: [], D0YOU: [] };
    const f = fakeSlack(dms);
    const s = progressOn(settings);
    let st = await firstMessage(dir, s, f, dms);
    statusFile(dir, "1", { phase: "queued" });
    let r = await slackPass(dir, s, TOKEN, st, NOW, f.call, allowed);
    const posts = f.calls.filter((c) => c.method === "chat.postMessage");
    assertEquals(posts.map((c) => c.args), [{ channel: "D0ME", text: "PROMPIT: Got it. Starting soon.", mrkdwn: "false", unfurl_links: "false", unfurl_media: "false" }], "the DM of the message, plain text, no preview, no thread_ts, no blocks");
    const book = r.state.status!;
    const line = book.posts["slack-1"];
    assertEquals(line.where, "D0ME");
    assert(/^\d+\.\d+$/.test(line.id), "the ts from Slack's own answer");
    assertEquals([r.status.progress, (r.status.status_today as Record<string, number>).posted], [true, 1]);
    // An edit after the gap, by that DM and ts, escaped, parse none.
    statusFile(dir, "1", { phase: "working", step: 2, mins: 1 });
    r = await slackPass(dir, s, TOKEN, r.state, new Date(NOW.getTime() + STATUS_EDIT_GAP_MS + 1), f.call, allowed);
    assertEquals(f.calls.filter((c) => c.method === "chat.update").map((c) => c.args), [{ channel: "D0ME", ts: line.id, text: "PROMPIT: Working: step 2, 1 min in.", parse: "none" }]);
    assertEquals(slackEscape("a <b> & c"), "a &lt;b&gt; &amp; c", "VALIDITY: the escaping every Slack message gets");
    // Switched off: a waiting file is removed unsent.
    statusFile(dir, "1", { phase: "done", mins: 3, outcome: "sent", final: true });
    const n = f.calls.length;
    r = await slackPass(dir, settings, TOKEN, r.state, new Date(NOW.getTime() + 2 * STATUS_EDIT_GAP_MS), f.call, allowed);
    assertEquals(statusLeft(dir), [], "removed");
    assert(!f.calls.slice(n).some((c) => c.method === "chat.postMessage" || c.method === "chat.update"), "nothing sent");
    st = r.state;
    assert(st.status, "VALIDITY: the book is kept");
  } finally { cleanup(); }
});

Deno.test("slack progress: a line with words, a channel or a ts, one for a message not kept, or for someone taken off the list is refused unsent; the courier edits only what it posted, in a kept DM", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const dms: Record<string, Msg[]> = { D0ME: [], D0YOU: [] };
    const f = fakeSlack(dms);
    const s = progressOn(settings);
    const st = await firstMessage(dir, s, f, dms);
    const sends = () => f.calls.filter((c) => c.method === "chat.postMessage" || c.method === "chat.update").length;
    const n0 = sends();
    for (const [name, o] of [["1", { phase: "queued", text: "the model's words" }], ["1", { phase: "queued", channel: "C0GENERAL" }], ["1", { phase: "queued", ts: "1793960100.000100" }], ["1", { phase: "queued", thread_ts: "1793960100.000100" }], ["9", { phase: "queued" }], ["1", { phase: "queued", to: "D0ME" }]] as [string, Record<string, unknown>][]) {
      statusFile(dir, name, o);
      const r = await slackPass(dir, s, TOKEN, st, NOW, f.call, allowed);
      assertEquals([sends(), statusLeft(dir)], [n0, []], `refused and removed: ${JSON.stringify(o)}`);
      assert((r.state.status?.refused ?? 0) >= 1 && typeof r.status.status_last_refused === "string", "counted and said");
    }
    // Someone taken off the list: their message's line is refused.
    statusFile(dir, "1", { phase: "queued" });
    const r1 = await slackPass(dir, { ...s, allow_ids: [YOU] }, TOKEN, st, NOW, f.call, allowed);
    assertEquals([sends(), statusLeft(dir)], [n0, []], "not posted");
    assert(/no longer on the list/.test(String(r1.status.status_last_refused)), String(r1.status.status_last_refused));
    // The book names a post in a channel, or in a DM the courier does not keep: no chat.update, and it is forgotten.
    for (const where of ["C0GENERAL", "D0NOTKEPT"]) {
      statusFile(dir, "1", { phase: "working", step: 1 });
      const forged: SlackState = { ...st, status: { posts: { "slack-1": { where, id: "1793960500.000100", text: "x", at: NOW.getTime() - 60_000, edits: 0 } }, day: "", posted: 1, refused: 0, last_refused: null, last_error: null, retry_at: null } };
      const r = await slackPass(dir, s, TOKEN, forged, NOW, f.call, allowed);
      assertEquals(f.calls.filter((c) => c.method === "chat.update").length, 0, `never edited in ${where}`);
      assert(!("slack-1" in r.state.status!.posts), "forgotten");
    }
    // The helpers refuse anything but a kept DM and a ts, before any call.
    const g = fakeSlack({});
    assertEquals((await slackReact(g.call, TOKEN, "C0GENERAL", "1793960100.000100")).ok, false);
    assertEquals((await slackReact(g.call, TOKEN, "D0ME", "1793960100")).ok, false);
    assertEquals((await slackStatusEdit(g.call, TOKEN, "D0ME", "not-a-ts", "x", () => true)).ok, false);
    assertEquals((await slackStatusEdit(g.call, TOKEN, "D0ME", "1793960100.000100", "x", () => false)).ok, false);
    assertEquals(g.calls.length, 0, "no call at all");
  } finally { cleanup(); }
});

Deno.test("slack progress: an edit and a post of a status line are escaped as every Slack message; a new workspace forgets the old one's mark problem and wait", async () => {
  const g = fakeSlack({});
  const r = await slackStatusEdit(g.call, TOKEN, "D0ME", "1793960100.000100", "a <b> & c", () => true);
  assertEquals([r.ok, g.calls.map((c) => [c.method, c.args])], [true, [["chat.update", { channel: "D0ME", ts: "1793960100.000100", text: "a &lt;b&gt; &amp; c", parse: "none" }]]]);
  // The post's own words hold none of the three, so its escaping is pinned in the source: the status post goes through
  // slackEscape with markup and previews off, exactly as the courier's other Slack messages.
  const src = Deno.readTextFileSync(new URL("./slack.ts", import.meta.url));
  const block = src.slice(src.indexOf("st.status = await statusPass({"), src.indexOf("edit: (p, _s, text) => slackStatusEdit("));
  assert(block.length > 0 && block.includes('await call("chat.postMessage", token, { channel: ref[0], text: slackEscape(text), mrkdwn: "false", unfurl_links: "false", unfurl_media: "false" });'), "SOURCE PIN: the status post is escaped, plain, with no preview");
  const st: SlackState = { ...freshSlackState(), team: "T0OLD", receipt_problem: SLACK_RECEIPT_SCOPE_PROBLEM, receipt_retry_at: new Date(NOW.getTime() + 60_000).toISOString() };
  const f = forgetSlackWorkspace(st);
  assertEquals([f.receipt_problem, f.receipt_retry_at, f.team], [null, null, undefined], "the old workspace's mark problem and wait are forgotten");
});

Deno.test("slack progress: the daily cap, the edit gap and the edit cap hold for Slack, at the limit and one past", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    const dms: Record<string, Msg[]> = { D0ME: [], D0YOU: [] };
    const f = fakeSlack(dms);
    const s = progressOn(settings);
    let st = await firstMessage(dir, s, f, dms);
    dms.D0ME.push(msg(ME, "1793960101.000100", "second"));
    st = (await slackPass(dir, s, TOKEN, st, NOW, f.call, allowed)).state;
    const day = `${NOW.getFullYear()}-${String(NOW.getMonth() + 1).padStart(2, "0")}-${String(NOW.getDate()).padStart(2, "0")}`;
    const posts = () => f.calls.filter((c) => c.method === "chat.postMessage").length;
    // Daily cap: the 100th line goes, the 101st is refused.
    let p0 = posts();
    statusFile(dir, "1", { phase: "queued" });
    let r = await slackPass(dir, s, TOKEN, { ...st, status: { ...freshStatusBook(), day, posted: STATUS_POSTS_PER_DAY - 1 } }, NOW, f.call, allowed);
    assertEquals([posts() - p0, r.state.status!.posted], [1, STATUS_POSTS_PER_DAY], "at the cap: posted");
    statusFile(dir, "2", { phase: "queued" });
    p0 = posts();
    r = await slackPass(dir, s, TOKEN, r.state, NOW, f.call, allowed);
    assertEquals(posts() - p0, 0, "one past: refused");
    assert(/status lines went out already/.test(String(r.status.status_last_refused)), String(r.status.status_last_refused));
    // Edit gap: within 20 s no edit; at 20 s and past, one.
    const fresh = { ...st, status: freshStatusBook() };
    statusFile(dir, "1", { phase: "queued" });
    r = await slackPass(dir, s, TOKEN, fresh, NOW, f.call, allowed);
    const edits = () => f.calls.filter((c) => c.method === "chat.update").length;
    const e0 = edits();
    statusFile(dir, "1", { phase: "working", step: 1 });
    r = await slackPass(dir, s, TOKEN, r.state, new Date(NOW.getTime() + STATUS_EDIT_GAP_MS - 1), f.call, allowed);
    assertEquals(edits() - e0, 0, "inside the gap: no edit");
    r = await slackPass(dir, s, TOKEN, r.state, new Date(NOW.getTime() + STATUS_EDIT_GAP_MS), f.call, allowed);
    assertEquals(edits() - e0, 1, "at the gap: edited");
    // Edit cap: the 40th edit goes, the 41st working edit does not; the last line still does.
    const post = r.state.status!.posts["slack-1"];
    const capped = { ...r.state, status: { ...r.state.status!, posts: { "slack-1": { ...post, edits: STATUS_EDITS_MAX - 1, at: NOW.getTime() } } } };
    statusFile(dir, "1", { phase: "working", step: 3 });
    const e1 = edits();
    r = await slackPass(dir, s, TOKEN, capped, new Date(NOW.getTime() + 3 * STATUS_EDIT_GAP_MS), f.call, allowed);
    assertEquals([edits() - e1, r.state.status!.posts["slack-1"].edits], [1, STATUS_EDITS_MAX], "the 40th edit");
    statusFile(dir, "1", { phase: "working", step: 4 });
    r = await slackPass(dir, s, TOKEN, r.state, new Date(NOW.getTime() + 5 * STATUS_EDIT_GAP_MS), f.call, allowed);
    assertEquals(edits() - e1, 1, "one past the cap: no edit");
    statusFile(dir, "1", { phase: "done", mins: 2, outcome: "sent", final: true });
    r = await slackPass(dir, s, TOKEN, r.state, new Date(NOW.getTime() + 7 * STATUS_EDIT_GAP_MS), f.call, allowed);
    assertEquals(edits() - e1, 2, "the last line still goes");
  } finally { cleanup(); }
});

Deno.test("slack (files): text only: a Prop's request that names a file never goes by itself, and an approved one is refused, never sent as its words alone", async () => {
  forgetSlackAuth();
  const { dir, outbox, cleanup } = setup();
  try {
    const settings = parseSlackSettings({ enabled: true, allow_ids: [ME], members: [{ address: "pip", project: "proj", outbox }], daily_cap: 5, auto_send: true })!;
    const f = fakeSlack({ D0ME: [] });
    Deno.writeTextFileSync(`${outbox}/a1.json`, JSON.stringify({ kind: "slack", text: "one" }));
    Deno.writeTextFileSync(`${outbox}/a2.json`, JSON.stringify({ kind: "slack", text: "a file", file: "notes/plan.md" }));
    const r = await slackPass(dir, settings, TOKEN, undefined, NOW, f.call, allowed);
    assertEquals(f.calls.filter((c) => c.method === "chat.postMessage").map((c) => c.args.text), ["@pip: one"], "VALIDITY: the plain one went by itself");
    assert(exists(`${outbox}/a2.json`), "the one that names a file waits");
    Deno.mkdirSync(`${outbox}/approved`, { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/b1.json`, JSON.stringify({ kind: "slack", text: "a file", file: "notes/plan.md", file_sha256: "a".repeat(64), decided: "approve", decided_by: "operator" }));
    const g = fakeSlack({ D0ME: [] });
    await slackPass(dir, settings, TOKEN, r.state, NOW, g.call, allowed);
    assertEquals(g.calls.filter((c) => c.method === "chat.postMessage").length, 0, "nothing posted");
    assertEquals(JSON.parse(Deno.readTextFileSync(`${outbox}/failed/b1.json`)).courier.detail, "Slack takes text only for now: no file is sent");
  } finally { cleanup(); }
});

Deno.test("slack security hardening: latched priority-8 Gotify alerts on refused token and workspace/bot change", async () => {
  forgetSlackAuth();
  const { dir, settings, cleanup } = setup();
  try {
    // 1. Refused token raises priority-8 alert once, then latches, then clears on recovery.
    const bad = fakeSlack({}, { answer: { "auth.test": () => ({ status: 200, body: { ok: false, error: "token_revoked" } }) } });
    const r1 = await slackPass(dir, settings, TOKEN, undefined, NOW, bad.call, allowed);
    assertEquals(r1.messages.filter((m) => /refused/i.test(m.title)).map((m) => m.priority), [8], "priority-8 alert on token_revoked");
    assert(!JSON.stringify(r1.messages).includes(TOKEN), "token never in alert");
    const r2 = await slackPass(dir, settings, TOKEN, r1.state, new Date(NOW.getTime() + 60_000), bad.call, allowed);
    assertEquals(r2.messages.filter((m) => /refused/i.test(m.title)).length, 0, "latched on next pass");
    // Recovery clears latch.
    forgetSlackAuth();
    const ok = fakeSlack({ D0ME: [], D0YOU: [] });
    const r3 = await slackPass(dir, settings, TOKEN, r2.state, new Date(NOW.getTime() + 120_000), ok.call, allowed);
    assertEquals(r3.state.alert_auth, false, "latch clears once token works again");
    // 2. Workspace / bot switch raises priority-8 alert.
    forgetSlackAuth();
    const switched = fakeSlack({ D0ME: [], D0YOU: [] }, { team: "T0OTHER", bot: "U0OTHERBOT" });
    const r4 = await slackPass(dir, settings, TOKEN, r3.state, new Date(NOW.getTime() + 180_000), switched.call, allowed);
    assertEquals(r4.messages.filter((m) => /workspace or app changed/i.test(m.title)).map((m) => m.priority), [8], "priority-8 alert on workspace/bot switch");
  } finally { cleanup(); }
});
