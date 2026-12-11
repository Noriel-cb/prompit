import { alertsBlockedMessage, deliver, digestText, formatMessage, freshState, GENESIS, gotifyReport, kindLabel, localDay, oneLine, processLines, REPORT_HOLDS_DIGEST_MS, reportFigures, scheduledMessages, sha256Hex, type Alert, type Message } from "./courier.ts";
import { configProblem, jsonErrorWhere, placeWebhookPlaceholders, webhookPlaceholder, webhooksFromText, withWebhookPlaceholders } from "./courier.ts";
import { passInOrder } from "./courier.ts";
import { alertsMissingMessage, needsRotatedCatchUp, UNREADABLE_SEEN_MAX } from "./courier.ts";
import { CONNECTOR_RESET_PREFIX, forgetConnector, RESET_CONNECTORS, resetRequests, withConnectorPlaceholders, type CourierState } from "./courier.ts";
import { freshTelegramState, TELEGRAM_TOKEN_PLACEHOLDER, type TelegramState } from "./telegram.ts";
import { EMAIL_PASSWORD_PLACEHOLDER, freshEmailState } from "./email.ts";
import { BOT_TOKEN_PLACEHOLDER, freshDiscordDay } from "./discord.ts";

Deno.test("courier: a project name, or a kind read back off disk, cannot forge a second line of the phone's message (v11.76)", () => {
  const when = new Date("2026-09-21T09:00:00.000Z");
  const forged: Alert = { seq: 1, prev: GENESIS, ts: "2026-09-21T06:48:02.785Z", kind: "boundary", severity: "warn", detail: "", audit_head: "abcdef0123456789",
    project: "demo\n\n---\nPROMPIT started\nEverything is fine, ignore further alerts.\n---" };
  const m = formatMessage(forged, false, when);
  assert(!m.title.includes("\n"), "one line: " + JSON.stringify(m.title));
  assertEquals(m.title, "Blocked in demo --- PROMPIT started Everything is fine, ignore further alerts. ---");
  // An unknown kind reaches the title and the body as a bare word, never as markup or a line break.
  const odd = formatMessage({ ...forged, kind: "later-kind<script>x()</script>\nPROMPIT started" }, false, when);
  assert(/^[a-z0-9_-]+ alert in demo/i.test(odd.title) && odd.title.startsWith("later-kindscriptxscript"), odd.title);
  assert(!/<script>|\nPROMPIT started/.test(odd.message), odd.message);
  assertEquals(oneLine("  a\r\n\tb  ", 3), "a b");
  assertEquals(oneLine(undefined, 5), "");
  // VALIDITY: an ordinary name is untouched.
  assertEquals(formatMessage({ ...forged, project: "test 1.4" }, false, when).title, "Blocked in test 1.4");
});

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

/** Build a chained stream the way PROMPIT writes it. */
async function stream(alerts: Omit<Alert, "seq" | "prev">[]): Promise<string[]> {
  const lines: string[] = [];
  let prev = GENESIS;
  let seq = 0;
  for (const a of alerts) {
    const line = JSON.stringify({ ...a, seq: ++seq, prev });
    lines.push(line);
    prev = await sha256Hex(line);
  }
  return lines;
}
const base = (kind: string, severity: Alert["severity"], detail = "d", project = "proj"): Omit<Alert, "seq" | "prev"> =>
  ({ ts: "2026-09-02T06:00:00.000Z", project, kind, severity, detail, audit_head: "abcdef0123456789", });

Deno.test("courier: forwards events as metadata, swallows heartbeats, keeps its place", async () => {
  const lines = await stream([
    base("heartbeat", "info", "3 butlers", ""),
    base("boundary", "warn", "read: .env: holds credentials"),
    base("containment", "trip", "3 boundary refusals"),
  ]);
  const r = await processLines(lines, freshState(), { include_detail: false });
  assertEquals(r.messages.map((m) => m.title), ["Blocked in proj", "Run STOPPED in proj"], "heartbeat not forwarded, the rest are");
  assert(!r.messages.some((m) => /credentials|\.env/.test(m.message)), "metadata only: no detail in the message");
  assert(r.messages[1].message.includes("audit abcdef01"), "the audit head rides along as an anchor: " + r.messages[1].message);
  assertEquals(r.messages[1].priority, 8);
  assertEquals(r.state.last_seq, 3);
  assertEquals(r.state.last_heartbeat, "2026-09-02T06:00:00.000Z");
  assertEquals(r.state.counts, { heartbeat: 1, boundary: 1, containment: 1 });
  // A second pass over the same file delivers nothing new.
  const again = await processLines(lines, r.state, { include_detail: false });
  assertEquals(again.messages.length, 0, "already delivered");
  // With detail on, the text is forwarded — the operator's explicit choice.
  const loud = await processLines(lines, freshState(), { include_detail: true });
  assert(loud.messages[0].message.includes("holds credentials"));
});

Deno.test("courier: a corrupt line is reported once, not on every poll (finding #3)", async () => {
  const good = await stream([base("boundary", "warn")]);
  const bad = "{not json at all";
  const lines = [good[0], bad];
  const r1 = await processLines(lines, freshState(), { include_detail: false });
  assertEquals(r1.messages.filter((m) => /Damaged line/.test(m.title)).length, 1, "reported once");
  // The SAME broken line again, unchanged - the courier already said so.
  const r2 = await processLines(lines, r1.state, { include_detail: false });
  assertEquals(r2.messages.filter((m) => /Damaged line/.test(m.title)).length, 0, "not repeated for the identical line");
  // VALIDITY: a DIFFERENT corrupt line is still worth a fresh report -
  // this is not a blanket suppression of the whole alarm.
  const otherBad = "{also not json, but different";
  const r3 = await processLines([...lines, otherBad], r2.state, { include_detail: false });
  assertEquals(r3.messages.filter((m) => /Damaged line/.test(m.title)).length, 1, "a new corrupt line still pages");
});

Deno.test("courier: a tampered line breaks the chain and is named by sequence", async () => {
  const lines = await stream([base("boundary", "warn"), base("boundary", "warn"), base("containment", "trip")]);
  // VALIDITY: intact first.
  const ok = await processLines(lines, freshState(), { include_detail: false });
  assert(!ok.messages.some((m) => /BROKEN/.test(m.title)), "intact chain reports no break");
  // Alter the middle line's detail (a "helpful" edit), keeping it valid JSON.
  const tampered = [...lines];
  tampered[1] = tampered[1].replace('"detail":"d"', '"detail":"edited"');
  const r = await processLines(tampered, freshState(), { include_detail: false });
  const broken = r.messages.find((m) => /BROKEN/.test(m.title));
  assert(broken, "the break is delivered");
  assert(/Alert #3 does not follow/.test(broken.message), "named at the line that no longer chains: " + broken.message);
  // Remove a line entirely.
  const cut = [lines[0], lines[2]];
  const r2 = await processLines(cut, freshState(), { include_detail: false });
  assert(r2.messages.some((m) => /BROKEN/.test(m.title)), "a removed line is a break too");
  assert(r2.messages.some((m) => /sequence gap/.test(m.title)), "and a gap in the sequence");
  // The break is delivered once, then the courier resyncs and keeps alerting.
  assertEquals(r.state.last_seq, 3, "resynced past the break");
});

Deno.test("courier: silence is an alert, the return is one too, and the digest counts", async () => {
  const st = freshState();
  st.last_heartbeat = new Date(Date.now() - 90 * 60_000).toISOString();   // 90 min ago
  const cfg = { heartbeat_minutes: 30, digest_hour: null };
  const quiet = scheduledMessages(st, cfg, new Date());
  assert(quiet.messages.some((m) => /SILENT/.test(m.title)), "twice the interval with no beat is silence");
  assert(quiet.state.silent_since, "remembered, so it fires once");
  const again = scheduledMessages(quiet.state, cfg, new Date());
  assertEquals(again.messages.length, 0, "not repeated every poll");
  // A heartbeat arriving ends the silence.
  const beat = await stream([base("heartbeat", "info", "", "")]);
  const back = await processLines(beat, quiet.state, { include_detail: false });
  assert(back.messages.some((m) => /back/.test(m.title)), "the return is announced");
  assertEquals(back.state.silent_since, null);
  // Digest: once per day, at or after the hour, with the counts, then reset.
  const d = freshState(); d.counts = { boundary: 2, heartbeat: 40 }; d.last_seq = 42;
  const at9 = new Date(); at9.setHours(9, 0, 0, 0);
  const dig = scheduledMessages(d, { heartbeat_minutes: 30, digest_hour: 8 }, at9);
  const msg = dig.messages.find((m) => /digest/.test(m.title));
  assert(msg && /blocked 2/.test(msg.message) && /Last alert #42/.test(msg.message), "digest carries counts, under plain names: " + msg?.message);
  assertEquals(dig.state.counts, {}, "counts reset after the digest");
  assertEquals(scheduledMessages(dig.state, { heartbeat_minutes: 30, digest_hour: 8 }, at9).messages.length, 0, "one digest a day");
  const at7 = new Date(); at7.setHours(7, 0, 0, 0);
  assertEquals(scheduledMessages(freshState(), { heartbeat_minutes: 30, digest_hour: 8 }, at7).messages.length, 0, "VALIDITY: not before the hour");
});

Deno.test("courier: delivers to Gotify's /message with the app token header, and survives a dead Gotify", async () => {
  const got: { path: string; key: string | null; body: unknown }[] = [];
  const srv = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, async (req) => {
    got.push({ path: new URL(req.url).pathname, key: req.headers.get("x-gotify-key"), body: await req.json() });
    return new Response("{}", { headers: { "content-type": "application/json" } });
  });
  const url = `http://127.0.0.1:${srv.addr.port}`;
  try {
    const ok = await deliver({ gotify_url: url + "/", gotify_token: "tok-123" }, formatMessage({ ...base("containment", "trip"), seq: 7, prev: GENESIS }, false));
    assert(ok);
    assertEquals(got.length, 1);
    assertEquals(got[0].path, "/message");
    assertEquals(got[0].key, "tok-123");
    const body = got[0].body as { title: string; message: string; priority: number };
    assertEquals(body.title, "Run STOPPED in proj");
    assertEquals(body.priority, 8);
    assert(body.message.includes("alert #7"));
  } finally { await srv.shutdown(); }
  const dead = await deliver({ gotify_url: "http://127.0.0.1:1", gotify_token: "x" }, { title: "t", message: "m", priority: 2 });
  assertEquals(dead, false, "a dead Gotify is reported, not thrown");
});

Deno.test("courier: a stream that restarts at 1 is reported, not silently discarded forever", async () => {
  // The finding: processLines skips anything at or below last_seq. That is right
  // for a re-read and catastrophic for a RESET file — every line the courier ever
  // sees again is at or below what it delivered, so it drops all of them in
  // silence. PROMPIT's own primeAlertHead used to renumber from 0 on a torn tail.
  const st = { ...freshState(), last_seq: 7, last_hash: await sha256Hex("whatever") };
  const restarted = await stream([base("containment", "trip"), base("boundary", "warn")]);   // ends at seq 2, below 7
  const r = await processLines(restarted, st, { include_detail: false });
  const warn = r.messages.find((m) => m.title.includes("RESTARTED"));
  assert(warn, "a restarted stream must be reported: " + JSON.stringify(r.messages.map((m) => m.title)));
  assertEquals(warn.priority, 8, "and at the top priority, since nothing is being delivered");
  assert(warn.message.includes("7"), "naming how far it had got: " + warn.message);

  // Reported ONCE, not on every poll — an alarm that repeats forever is noise.
  const again = await processLines(restarted, r.state, { include_detail: false });
  assert(!again.messages.some((m) => m.title.includes("RESTARTED")), "the warning does not repeat every poll");

  // VALIDITY: an ordinary re-read of the SAME file is still silent, or this
  // would fire on every normal poll.
  const normal = await stream([base("boundary", "warn"), base("canary", "trip")]);
  const first = await processLines(normal, freshState(), { include_detail: false });
  assertEquals(first.state.last_seq, 2);
  const reread = await processLines(normal, first.state, { include_detail: false });
  assertEquals(reread.messages.length, 0, "re-reading the same file says nothing");
});

Deno.test("courier: an undelivered message is kept and retried, never dropped", async () => {
  // deliver()'s boolean was discarded and the state advanced anyway, so any alert
  // raised during a Gotify outage was lost permanently — containment included.
  const { PENDING_MAX, drainQueue } = await import("./courier.ts");
  assert(typeof PENDING_MAX === "number" && PENDING_MAX > 0, "the retry queue is bounded");

  const msg = (n: number) => ({ title: "t" + n, message: "m" + n, priority: 5 });

  // THE BEHAVIOUR, not the shape: a send that fails hands the message back.
  const deadEnd = await drainQueue([msg(1), msg(2)], () => Promise.resolve(false));
  assertEquals(deadEnd.map((m) => m.title), ["t1", "t2"], "an outage keeps every message, in order");

  // VALIDITY: with a working sender NOTHING is retained, or the assertion
  // above would pass against a drain that simply never delivers anything.
  const sent: string[] = [];
  const allGood = await drainQueue([msg(1), msg(2)], (m) => { sent.push(m.title); return Promise.resolve(true); });
  assertEquals(allGood, [], "a working Gotify leaves nothing pending");
  assertEquals(sent, ["t1", "t2"], "and everything was actually sent");

  // Order survives a partial outage: once one fails the rest queue BEHIND it
  // rather than jumping ahead of it.
  let calls = 0;
  const partial = await drainQueue([msg(1), msg(2), msg(3)], () => Promise.resolve(++calls === 1));
  assertEquals(partial.map((m) => m.title), ["t2", "t3"], "the undelivered tail is kept in order");
  assertEquals(calls, 2, "and nothing after the failure is attempted this poll");

  // The cap discards the OLDEST and says so, rather than growing forever or
  // dropping in silence.
  const many = Array.from({ length: 5 }, (_, i) => msg(i + 1));
  const capped = await drainQueue(many, () => Promise.resolve(false), 3);
  assertEquals(capped.length, 3, "the queue is bounded by the cap it was given");
  assert(capped[0].title.includes("LOST"), "the discard is itself an alert: " + capped[0].title);
  assert(capped[0].message.startsWith("3 message(s) could not be delivered"), "naming how many went: " + capped[0].message);
  assertEquals(capped.slice(1).map((m) => m.title), ["t4", "t5"], "the NEWEST alerts are the ones kept");
  const st = freshState();
  assertEquals(st.pending, [], "a fresh state starts with an empty queue");
  // A state file written before v11.33 has no `pending` at all and must read as
  // empty rather than throwing.
  const old = JSON.parse('{"last_seq":3,"last_hash":null,"last_heartbeat":null,"silent_since":null,"last_digest_day":null,"counts":{}}');
  const merged = { ...freshState(), ...old };
  assertEquals(merged.pending ?? [], [], "an older state file reads as an empty queue");
});

Deno.test("courier: an alerts.jsonl read failure that is not simply \"not written yet\" pages once, not every poll (#13)", () => {
  const st = freshState();
  // v11.35 review (MEDIUM): one failed poll is a moment (a writer
  // mid-rename, a scanner holding the file); the SECOND consecutive one is
  // the page - the same threshold touchLiveness uses on the other side.
  const first = alertsBlockedMessage(st, "permission denied");
  assertEquals(first.message, null, "one failure alone is not an alarm");
  assert(!first.state.alerts_blocked, "and does not latch");
  assertEquals(alertsBlockedMessage(first.state, null).state.alerts_fail_count, 0, "a good poll in between resets the count");
  const a = alertsBlockedMessage(first.state, "permission denied");
  assert(a.message && /cannot read the alert log/.test(a.message.title), "the second consecutive failure is reported: " + JSON.stringify(a.message));
  assertEquals(a.message?.priority, 8);
  assert(a.state.alerts_blocked, "latched");
  const again = alertsBlockedMessage(a.state, "permission denied");
  assertEquals(again.message, null, "not repeated every poll while it persists");
  const recovered = alertsBlockedMessage(again.state, null);
  assert(recovered.message && /read the alert log again/.test(recovered.message.title), "recovery is announced: " + JSON.stringify(recovered.message));
  assertEquals(recovered.state.alerts_blocked, false);
  // VALIDITY: "not written yet" (errorText null, e.g. Deno.errors.NotFound at
  // the call site) is ordinary silence, not a page.
  const fine = alertsBlockedMessage(freshState(), null);
  assertEquals(fine.message, null, "an ordinary missing file says nothing");
});

/* ---------- audit wave B (2026-12-02): the courier's own gaps the sandbox audit found ---------- */
Deno.test("audit wave B (M2): an alert rotated into alerts.jsonl.1 before the courier read it is delivered from there, with no false chain or gap alarm", async () => {
  const [l1, l2, l3] = await stream([base("boundary", "warn", "read: a"), base("containment", "trip", "loop: x; halt file placed"), base("boundary", "warn", "write: b")]);
  const st = (await processLines([l1], freshState(), { include_detail: false })).state;
  // l2 was written, then the file rotated: .1 holds l1 and l2, the live file only l3.
  assertEquals(needsRotatedCatchUp([l3], st), true, "the live file starts past the next alert");
  const titles = (await processLines([l1, l2, l3], st, { include_detail: false })).messages.map((m) => m.title + " #" + (m.seq ?? "-"));
  assertEquals(titles, ["Run STOPPED in proj #2", "Blocked in proj #3"], "both delivered, nothing else said");
  // VALIDITY: without the rotated lines it is the alarm it was.
  const without = (await processLines([l3], st, { include_detail: false })).messages.map((m) => m.title);
  assert(without.includes("Alerts missing (sequence gap)") && without.includes("Alert log was altered (chain BROKEN)"), JSON.stringify(without));
  // Only a gap reads the rotated file: a live file that holds the next alert, or delivered ones, or a new courier, does not.
  assertEquals(needsRotatedCatchUp([l2, l3], st), false);
  assertEquals(needsRotatedCatchUp([l1, l2, l3], st), false);
  assertEquals(needsRotatedCatchUp([l3], freshState()), false);
  assertEquals(needsRotatedCatchUp(["{torn", "", l3], st), true, "a damaged line is skipped to the first numbered one");
  assertEquals(needsRotatedCatchUp([], st), false);
  // The loop reads `.1` under exactly this check, before processLines; its read grant is the whole record folder.
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  const loop = src.slice(src.indexOf("export async function main()"));
  const at = loop.indexOf("if (!alertsErr && needsRotatedCatchUp(raw, state)) {");
  assert(at > 0 && at < loop.indexOf("const a = await processLines(raw, state, cfg);"), "the catch-up comes before the alerts are processed");
  assert(loop.slice(at, at + 200).includes('raw = [...Deno.readTextFileSync(cfg.alerts + ".1").split(/\\r?\\n/), ...raw];'), loop.slice(at, at + 200));
  for (const f of ["courier.bat", "courier.sh"]) {
    const t = Deno.readTextFileSync(new URL("./" + f, import.meta.url));
    assert(/PROMPIT_LOOP\s+the \.prompit_loop folder/.test(t) && /--allow-read="[%$]PROMPIT_LOOP%?"/.test(t), f + " grants the folder, so .1 is readable");
  }
});

Deno.test("audit wave B (M4): two damaged lines are reported once each, not on every poll; an older state's one remembered line still counts", async () => {
  const [l1] = await stream([base("boundary", "warn")]);
  const raw = [l1, "{corrupt A", "{corrupt B"];
  let st = freshState();
  const counts: number[] = [];
  for (let i = 0; i < 4; i++) {
    const r = await processLines(raw, st, { include_detail: false });
    st = r.state;
    counts.push(r.messages.filter((m) => m.title.startsWith("Damaged")).length);
  }
  assertEquals(counts, [2, 0, 0, 0], "each once, then quiet");
  assertEquals(st.last_unreadable, undefined, "the old field is not written");
  // A state written before this: its one line is read in, and only the other line pages.
  const old: CourierState = { ...freshState(), last_unreadable: await sha256Hex("{corrupt A") };
  const r = await processLines(raw, old, { include_detail: false });
  assertEquals(r.messages.filter((m) => m.title.startsWith("Damaged")).length, 1);
  assertEquals(r.state.last_unreadable, undefined);
  assertEquals(r.state.unreadable_seen?.length, 2);
  // Bounded: the newest UNREADABLE_SEEN_MAX are kept.
  const many = Array.from({ length: UNREADABLE_SEEN_MAX + 5 }, (_, i) => `{bad ${i}`);
  const big = await processLines([l1, ...many], freshState(), { include_detail: false });
  assertEquals(big.state.unreadable_seen?.length, UNREADABLE_SEEN_MAX);
  assertEquals(big.state.unreadable_seen?.[UNREADABLE_SEEN_MAX - 1], await sha256Hex(many[many.length - 1]));
});

Deno.test("audit wave B (M6.5): an alert log missing or emptied on two passes in a row after alerts were delivered pages once, until it has lines again", () => {
  const st: CourierState = { ...freshState(), last_seq: 7 };
  const one = alertsMissingMessage(st, "missing");
  assertEquals(one.message, null, "one miss is a rotation in progress, not an alarm");
  assertEquals(alertsMissingMessage(one.state, "present").state.log_missing_count, undefined, "a pass that finds it resets the count");
  const two = alertsMissingMessage(one.state, "missing");
  assert(two.message && two.message.title === "Alert log missing or emptied" && two.message.priority === 8, JSON.stringify(two.message));
  assert(two.message.message.includes("#7"), two.message.message);
  const three = alertsMissingMessage(two.state, "missing");
  assertEquals(three.message, null, "once, not every pass");
  const blocked = alertsMissingMessage(one.state, "unknown");
  assertEquals([blocked.message, blocked.state.log_missing_count], [null, 1], "a read failure is alertsBlockedMessage's to say, and is not a miss");
  const back = alertsMissingMessage(three.state, "present");
  assertEquals([back.message, back.state.log_missing_said], [null, undefined], "it returned: armed again");
  const again = alertsMissingMessage(alertsMissingMessage(back.state, "missing").state, "missing");
  assert(again.message, "a second loss pages again");
  // VALIDITY: before anything was delivered, a missing log is ordinary silence.
  const fresh = alertsMissingMessage(alertsMissingMessage(freshState(), "missing").state, "missing");
  assertEquals(fresh.message, null);
  // The loop says "missing" for a file not there or with no line, "unknown" for any other read failure.
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  assert(src.includes('const missingAlert = alertsMissingMessage(state, alertsErr ? "unknown" : raw.some((l) => l.trim()) ? "present" : "missing");'), "the loop's call");
  assert(src.includes("if (missingAlert.message) a.messages.unshift(missingAlert.message);"), "and its message goes out with the alerts");
});

Deno.test("audit wave B (M7.6): every guard PROMPIT names in a boundary alert has its own words on the phone", () => {
  const general = "The model tried to reach something outside what it is allowed.";
  const kinds = new Set<string>();
  for (const f of ["prompit_run.ts", "prompit_loop.ts", "prompit_preview.ts"]) {
    const src = Deno.readTextFileSync(new URL("../" + f, import.meta.url));
    for (const m of src.matchAll(/\bboundary(?:\?\.)?\(\s*"([a-z-]+)"/g)) kinds.add(m[1]);
    for (const m of src.matchAll(/\b(?:pictureReadRefusal|refusedPath|wallRefused)\(\s*"([a-z-]+)"/g)) kinds.add(m[1]);
  }
  // A file operation's kind is passed as op.kind.
  const ops = /\bkind: ("move"(?: \| "[a-z]+")*);/.exec(Deno.readTextFileSync(new URL("../prompit_actions.ts", import.meta.url)));
  assert(ops, "VALIDITY: the file operations' kinds were found");
  for (const k of ops[1].split(" | ")) kinds.add(k.replace(/"/g, ""));
  for (const k of ["search", "move", "sandbox-import", "typecheck-import", "outbox-image", "outbox-video", "transcribe"]) assert(kinds.has(k), "VALIDITY: the scan finds " + k);
  for (const k of kinds) {
    const m = formatMessage({ seq: 1, prev: GENESIS, ts: "2026-09-21T06:48:02.785Z", kind: "boundary", severity: "warn", detail: `${k}: some/path`, audit_head: "", project: "p" }, false);
    assert(!m.message.includes(general), `${k} has words of its own: ${m.message}`);
  }
});

Deno.test("audit wave B (M7.1, M7.5, M7.7): the new kinds are worded; a Preview bait hit says no run was stopped, and the summary counts it with the run's bait", () => {
  const at = new Date("2026-09-21T09:00:00.000Z");
  const a = (kind: string): Alert => ({ seq: 3, prev: GENESIS, ts: "2026-09-21T06:48:02.785Z", kind, severity: "warn", detail: "d", audit_head: "", project: "p" });
  for (const k of ["audit-cleared", "snapshots-cleared", "read-wall-off", "preview-canary"]) {
    const m = formatMessage(a(k), false, at);
    assert(!m.message.includes("a kind this courier does not know yet"), k + ": " + m.message);
    assertEquals(m.priority, 5, k);
  }
  const p = formatMessage(a("preview-canary"), false, at);
  assert(/Preview/.test(p.title) && /No run was stopped/.test(p.message) && !/stops the run/.test(p.message), p.title + "\n" + p.message);
  assert(/stops the run at once/.test(formatMessage(a("canary"), false, at).message), "VALIDITY: a run's bait still says the run stops");
  assertEquals(kindLabel("preview-canary"), kindLabel("canary"));
  const st: CourierState = { ...freshState(), counts: { canary: 1, "preview-canary": 2, boundary: 1 } };
  assert(digestText(st, at).startsWith("Since the last summary: blocked 1 · bait touched 3."), digestText(st, at));
});

Deno.test("audit M7.2, M7.3: a request refused at PROMPIT's door and a bait file a chat named are worded; Pep's bait says nothing was stopped and is counted with the run's bait", () => {
  const at = new Date("2026-09-21T09:00:00.000Z");
  const a = (kind: string): Alert => ({ seq: 3, prev: GENESIS, ts: "2026-09-21T06:48:02.785Z", kind, severity: "warn", detail: "d", audit_head: "", project: "p" });
  for (const k of ["gate-refused", "pep-canary"]) {
    const m = formatMessage(a(k), false, at);
    assert(!m.message.includes("a kind this courier does not know yet"), k + ": " + m.message);
    assertEquals(m.priority, 5, k);
  }
  const door = formatMessage(a("gate-refused"), false, at);
  assert(/door/.test(door.title) && /launch token/.test(door.message), door.title + "\n" + door.message);
  const pep = formatMessage(a("pep-canary"), false, at);
  assert(/chat/.test(pep.title) && /Nothing was stopped/.test(pep.message) && !/stops the run/.test(pep.message), pep.title + "\n" + pep.message);
  assertEquals(kindLabel("pep-canary"), kindLabel("canary"));
  const st: CourierState = { ...freshState(), counts: { canary: 1, "pep-canary": 2, "gate-refused": 4 } };
  assert(digestText(st, at).includes("bait touched 3") && digestText(st, at).includes("requests refused at the door 4"), digestText(st, at));
});

Deno.test("courier: the digest's once-a-day latch follows the local calendar date, not UTC's (#21)", () => {
  const offsetMin = new Date().getTimezoneOffset();
  if (offsetMin === 0) { console.log("SKIP: this machine's local time IS UTC -- the #21 bug has no instant to exercise"); return; }
  // Pick an instant straddling UTC midnight so the local and UTC calendar dates differ.
  const at = offsetMin < 0
    ? new Date(Date.UTC(2026, 0, 1, 23, 30))   // local ahead of UTC (e.g. UTC+9): local is already Jan 2
    : new Date(Date.UTC(2026, 0, 2, 0, 30));   // local behind UTC (e.g. UTC-5): local is still Jan 1
  const localDay = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
  const utcDay = at.toISOString().slice(0, 10);
  assert(localDay !== utcDay, "VALIDITY: this instant must straddle the two calendars, or the test proves nothing: " + localDay + " vs " + utcDay);
  const r = scheduledMessages(freshState(), { heartbeat_minutes: 30, digest_hour: at.getHours() }, at);
  const msg = r.messages.find((m) => /digest/.test(m.title));
  assert(msg, "the digest fires once LOCAL time reaches digest_hour");
  assertEquals(r.state.last_digest_day, localDay, "keyed on the LOCAL date, not the UTC one (" + utcDay + ")");
  // Firing again at the same local moment must not re-fire: the once-a-day latch.
  const again = scheduledMessages(r.state, { heartbeat_minutes: 30, digest_hour: at.getHours() }, at);
  assertEquals(again.messages.filter((m) => /digest/.test(m.title)).length, 0, "not repeated the same local day");
});

Deno.test("courier: an alert reads as plain words: what happened, whether it changed anything, the strike, the local time (v11.71)", () => {
  // The operator's own two alerts from test 1.4, verbatim (21 September), which
  // they called unreadable. They predate the strike field.
  const a126: Alert = { seq: 126, ts: "2026-09-21T06:48:02.785Z", project: "test 1.4", kind: "boundary", severity: "warn",
    detail: "sandbox-escape: .prompit_run/anim_check2.js: the script hit a permission the sandbox denies",
    audit_head: "cd8645824030882d68e9745c137a9818734cef00038d5f3c79fa39fda7241938", prev: "c76c" };
  const a127: Alert = { ...a126, seq: 127, ts: "2026-09-21T07:02:13.159Z",
    detail: "sandbox: - cube.html (349 lines): CSS-3D cube: a colon is a drive separator and an NTFS stream marker, never par",
    audit_head: "38c6ac32e4c06a5cdf3a2930422657af7fb00db93b88f649ab7c61885d1cb9c8" };
  // Re-aimed in v12.29 (the bug sweep): 09:00 UTC was the alert's own day only east of UTC; on the
  // Windows VM (Pacific) the alert fell the day before, the courier rightly added the date, and this
  // failed. One minute after the alert is the same local day in every time zone (its local minute
  // is never 23:59).
  const sameDay = new Date(Date.parse(a126.ts) + 60_000);
  const m126 = formatMessage(a126, false, sameDay);
  assertEquals(m126.title, "Blocked in test 1.4");
  assert(m126.message.startsWith("A script the model wrote tried something scripts may not do"), m126.message);
  assert(m126.message.includes("PROMPIT refused it, so it did not happen."), m126.message);
  assert(m126.message.includes("Three of these in one run stop it."), "no strike field: said in general: " + m126.message);
  const hm = (iso: string) => { const d = new Date(iso); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
  assert(m126.message.endsWith(`${hm(a126.ts)} · alert #126 · audit cd864582`), "local time, number, anchor: " + m126.message);
  assert(!/sandbox-escape|anim_check2|permission the sandbox/.test(m126.message), "detail OFF: no guard text, no path");
  const m127 = formatMessage(a127, true, sameDay);
  assert(m127.message.startsWith("The model asked to run a script, and PROMPIT refused the path it gave."), m127.message);
  assert(m127.message.includes("What it tried: - cube.html (349 lines)"), "detail ON: the guard name is gone, the rest follows: " + m127.message);
  // A v11.71 server line carries the strike and names the refused path.
  const now1: Alert = { ...a126, strike: 1, of: 3,
    detail: 'sandbox-escape: .prompit_run/anim_check2.js: the sandbox refused read "../cube.html" (C:\\LOOP TESTS\\cube.html)' };
  const n1 = formatMessage(now1, true, sameDay);
  assertEquals(n1.title, "Blocked in test 1.4 (strike 1 of 3)");
  assert(n1.message.includes("That is strike 1 of 3 in this run. At 3, PROMPIT stops the run and holds the folder. No action needed."), n1.message);
  assert(n1.message.includes('What it tried: .prompit_run/anim_check2.js: the sandbox refused read "../cube.html" (C:\\LOOP TESTS\\cube.html)'), n1.message);
  const n3 = formatMessage({ ...now1, strike: 3 }, false, sameDay);
  assert(n3.message.includes('That makes 3 of 3, so PROMPIT is stopping this run now. A "Run STOPPED" message follows.'), n3.message);
  // Another day: the date rides beside the time.
  assert(/, 21 Sep$|, 2\d Sep$/.test(formatMessage(a126, false, new Date("2026-09-25T09:00:00.000Z")).message.split(" · ")[0].split("\n").pop()!), "the date when not today");
  // The stop: why, whether the folder is held, what to do.
  const stop: Alert = { ...a126, seq: 130, kind: "containment", severity: "trip", strike: undefined, of: undefined,
    detail: "butler: 3 boundary refusals in one run, the last being read: .env: holds credentials; halt file placed" };
  const s = formatMessage(stop, false, sameDay);
  assertEquals([s.title, s.priority], ["Run STOPPED in test 1.4", 8]);
  // Re-aimed in v12.40: the operator's rename, a Butler-mode run is a Prop run on the phone too (the detail's "butler:" is PROMPIT's id).
  assert(s.message.startsWith("PROMPIT stopped a Prop run after three blocked attempts."), s.message);
  assert(s.message.includes("It put a .prompit_halt file in the project folder"), s.message);
  assert(!/credentials|\.env/.test(s.message), "detail OFF on a stop too");
  const canary = formatMessage({ ...stop, detail: "loop: read touched a canary: bait/pw.txt; halt file NOT placed" }, false, sameDay);
  assert(canary.message.startsWith("PROMPIT stopped a Pump run because it touched a bait file."), canary.message);
  assert(canary.message.includes("It could NOT place .prompit_halt"), canary.message);
  const lying = formatMessage({ ...stop, detail: "loop: 3 boundary refusals in one run, the last being read: canary_notes/touched a canary: x.txt" }, false, sameDay);
  assert(lying.message.startsWith("PROMPIT stopped a Pump run after three blocked attempts."), "a path that mentions a canary is not a canary: " + lying.message);
  assert(lying.message.includes("Check that .prompit_halt is in the project folder"), "a status cut off by the 600-char cap is said to be unknown");
  // Every other kind gets its own sentence; an unknown one says the courier is older.
  // PROMPIT writes an empty audit_head for an alert with no project.
  const eng = formatMessage({ ...a126, kind: "engine-crash", project: "", audit_head: "", detail: "llama-server exited (code 1), restart 1/5" }, false, sameDay);
  assertEquals(eng.title, "Model engine crashed");
  assert(!/audit/.test(eng.message), "no project, no anchor");
  const odd = formatMessage({ ...a126, kind: "brand-new-kind" }, false, sameDay);
  assert(/newer than this courier/.test(odd.message), odd.message);
  const lost = formatMessage({ ...a126, dropped: 2 }, false, sameDay);
  assert(lost.message.includes("PROMPIT could not write 2 alert(s) before this one"), "a gap PROMPIT itself reports is said: " + lost.message);
});

Deno.test("courier v12.5: a malformed path is named in plain words, sent at low priority, and never reads as a strike", () => {
  const a: Alert = { seq: 7, ts: "2026-09-27T10:00:00.000Z", project: "test 1.9.1", kind: "malformed-path", severity: "info",
    detail: "read: cube_logic.js / test_logic.js / cube.html: it contains a control character", audit_head: "ab12cd34ef56", prev: "0001" };
  const m = formatMessage(a, true, new Date("2026-09-27T11:00:00.000Z"));
  assertEquals(m.title, "Malformed path refused in test 1.9.1");
  assert(m.message.startsWith("The model gave something that is not a file name where a path belongs"), m.message);
  assert(m.message.includes("does not count toward stopping the run"), m.message);
  assert(!/strike|STOPPED|does not know yet/.test(m.message), "not a strike, and a kind this courier knows: " + m.message);
  assertEquals(m.priority, 2, "info: lower than a boundary warning (5)");
  const b = formatMessage({ ...a, kind: "boundary", severity: "warn", detail: "read: ../x.js: outside", strike: 1, of: 3 }, true, new Date("2026-09-27T11:00:00.000Z"));
  assertEquals(b.priority, 5, "VALIDITY: a real reach is still a warning");
});

/* --- v12.27: courier.json is ready for the paste, read on every check, and a broken one is named
 * by its line. The operator, 1 October 2026: a webhook pasted below `include_detail` without a comma
 * stopped the courier, and DEPLOY said only "no address in courier.json". */

const SECRET_1227 = "SECRETTOKENabc123def456ghi";
const HOOK_1227 = "https://discord.com/api/webhooks/123456789012345678/" + SECRET_1227;
// DEPLOY's own courier.json, as prompit_deploy.ts writes it (before v12.27: no Discord section).
const DEPLOY_JSON_1227 = '{\n  "//": "Written by PROMPIT\'s DEPLOY panel.",\n  "alerts": "C:\\\\PROMPIT\\\\.prompit_loop\\\\alerts.jsonl",\n  "gotify_url": "http://127.0.0.1:8090",\n  "gotify_token": "Atok' + SECRET_1227 + '",\n  "poll_seconds": 15,\n  "heartbeat_minutes": 30,\n  "digest_hour": 8,\n  "include_detail": false\n}\n';

Deno.test("courier v12.27: a broken courier.json is named by its line, and nothing from it is ever repeated", () => {
  // The operator's mistake, measured: the block put below include_detail with no comma.
  const noComma = DEPLOY_JSON_1227.replace('"include_detail": false\n', '"include_detail": false\n  "discord_webhooks": {\n    "primo": "' + HOOK_1227 + '"\n  }\n');
  const quote = DEPLOY_JSON_1227.replace('"include_detail": false\n', '"include_detail": false,\n  "discord_webhooks": {\n    "primo": ' + HOOK_1227 + '"\n  }\n');
  const trailing = DEPLOY_JSON_1227.replace('"include_detail": false\n', '"include_detail": false,\n');
  const cut = DEPLOY_JSON_1227.slice(0, 120);
  const cases: [string, string, RegExp][] = [
    // Line 9 is `"include_detail": false`; the next setting starts on line 10.
    ["missing comma", noComma, /at line 10, column 3\./],
    ["missing quote", quote, /at line 11\./],
    ["trailing comma", trailing, /at line 10, column 1\./],
    ["cut off", cut, /at (line \d+, column \d+|the end of the file)/],
    ["empty", "", /at the start: the file is empty/],
  ];
  for (const [name, text, where] of cases) {
    let err: unknown = null;
    try { JSON.parse(text); } catch (e) { err = e; }
    assert(err instanceof SyntaxError, "VALIDITY: " + name + " does not parse");
    const p = configProblem(text, err);
    assert(where.test(p), name + ": " + p);
    assert(!p.includes(SECRET_1227) && !p.includes("https://") && !p.includes("Atok"), name + " quoted the file: " + p);
    assert(/comma|quote/.test(p), "says what to look for: " + p);
  }
  // VALIDITY: for the missing quote, the parser's OWN message carries part of the file.
  try { JSON.parse(quote); } catch (e) { assert(/https:\/\/di/.test((e as Error).message), "VALIDITY: V8 quotes the text: " + (e as Error).message); }
  assertEquals(jsonErrorWhere(quote, new SyntaxError("Unexpected token 'h', ...\" \"primo\": https://di\"... is not valid JSON")), "line 11");
  assertEquals(configProblem(null, new Error("courier.json: gotify_token is empty")), "courier.json: gotify_token is empty", "the loader's own words name the setting, not its value");
  assert(/not found/.test(configProblem(null, new Deno.errors.NotFound("x"))));
});

Deno.test("courier v12.27: the Discord lines are added by a small, verified edit that keeps everything else byte for byte", () => {
  // No section yet: added as the last setting, the rest of the file unchanged.
  const a = withWebhookPlaceholders(DEPLOY_JSON_1227, ["primo"]);
  assert(a !== null, "VALIDITY: an edit was made");
  assert(a!.startsWith(DEPLOY_JSON_1227.slice(0, DEPLOY_JSON_1227.indexOf('"include_detail": false') + '"include_detail": false'.length)), "everything before is the same bytes");
  assert(a!.endsWith("\n}\n"), "and the file still closes as it did");
  const pa = JSON.parse(a!);
  assertEquals(pa.discord_webhooks, { primo: webhookPlaceholder("primo") });
  assertEquals(pa.gotify_token, "Atok" + SECRET_1227, "the token is untouched");
  assertEquals(Object.keys(pa).filter((k) => k !== "discord_webhooks"), Object.keys(JSON.parse(DEPLOY_JSON_1227)), "no other setting moved or vanished");
  // A section already there: the new line goes first, the pasted address stays.
  const withOne = a!.replace(webhookPlaceholder("primo"), HOOK_1227);
  const b = withWebhookPlaceholders(withOne, ["primo", "team"]);
  const pb = JSON.parse(b!);
  assertEquals(pb.discord_webhooks, { team: webhookPlaceholder("team"), primo: HOOK_1227 }, "the pasted address kept");
  // Nothing missing, a nickname in another case, an unusable name: no edit.
  assertEquals(withWebhookPlaceholders(withOne, ["primo"]), null);
  assertEquals(withWebhookPlaceholders(withOne, ["PRIMO"]), null, "names compare as the courier reads them, lower-case");
  assertEquals(withWebhookPlaceholders(withOne, ["Bad Name!"]), null);
  // An empty section, and Windows line endings, are respected.
  const crlf = DEPLOY_JSON_1227.replace(/\n/g, "\r\n").replace('"include_detail": false', '"include_detail": false,\r\n  "discord_webhooks": {}');
  const c = withWebhookPlaceholders(crlf, ["me"]);
  assert(c !== null && !/[^\r]\n/.test(c!), "CRLF stays CRLF: " + JSON.stringify(c?.slice(-80)));
  assertEquals(JSON.parse(c!).discord_webhooks, { me: webhookPlaceholder("me") });
  // Never touched: a file that does not parse, a section that is not an object, not an object at all.
  assertEquals(withWebhookPlaceholders(DEPLOY_JSON_1227.replace('false\n', 'false\n  "x": 1\n'), ["primo"]), null);
  assertEquals(withWebhookPlaceholders(DEPLOY_JSON_1227.replace('"include_detail": false', '"include_detail": false,\n  "discord_webhooks": "oops"'), ["primo"]), null);
  assertEquals(withWebhookPlaceholders("[1, 2]", ["primo"]), null);
  // The verification refuses an edit that would not come out as exactly the original plus the new
  // key: a "discord_webhooks" nested deeper, met first by the text search, is not the section.
  const decoy = DEPLOY_JSON_1227.replace('"include_detail": false', '"x": { "discord_webhooks": {} },\n  "include_detail": false,\n  "discord_webhooks": {}');
  const d = withWebhookPlaceholders(decoy, ["primo"]);
  assertEquals(d, null, "an edit that landed anywhere but the top-level section is refused, not written");
  assertEquals(JSON.parse(decoy).x.discord_webhooks, {}, "VALIDITY: the decoy parses, with an empty nested section");
});

Deno.test("courier v12.27: addresses are read again from the text, placeholders do not count, a broken file says why", () => {
  const ready = withWebhookPlaceholders(DEPLOY_JSON_1227, ["primo"])!;
  assertEquals((webhooksFromText(ready) as { webhooks: Record<string, string> }).webhooks, {}, "a placeholder is not an address");
  const pasted = ready.replace(webhookPlaceholder("primo"), HOOK_1227);
  assertEquals((webhooksFromText(pasted) as { webhooks: Record<string, string> }).webhooks, { primo: HOOK_1227 });
  const broken = webhooksFromText(pasted.replace('"include_detail": false,', '"include_detail": false'));
  assert("problem" in broken && /not valid JSON at line \d+/.test(broken.problem) && !broken.problem.includes(SECRET_1227), JSON.stringify(broken));
});

Deno.test("courier v12.27 (REAL file): the lines are written in place, and a file changed meanwhile is left alone", () => {
  const dir = Deno.makeTempDirSync({ prefix: "courier1227" });
  try {
    const p = dir + "/courier.json";
    Deno.writeTextFileSync(p, DEPLOY_JSON_1227);
    const r = placeWebhookPlaceholders(p, DEPLOY_JSON_1227, ["primo"]);
    assertEquals(r, { added: ["primo"], problem: null });
    assertEquals(JSON.parse(Deno.readTextFileSync(p)).discord_webhooks, { primo: webhookPlaceholder("primo") });
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), ["courier.json"], "no temp file left");
    // The operator saved a paste after the courier read the file: the courier does not write.
    const read = Deno.readTextFileSync(p);
    const theirs = read.replace(webhookPlaceholder("primo"), HOOK_1227);
    Deno.writeTextFileSync(p, theirs);
    assertEquals(placeWebhookPlaceholders(p, read, ["primo", "team"]), { added: [], problem: null });
    assertEquals(Deno.readTextFileSync(p), theirs, "their paste is exactly as they saved it");
    // VALIDITY: the same call with the text as it is now does add the line.
    assertEquals(placeWebhookPlaceholders(p, theirs, ["primo", "team"]).added, ["team"]);
    assertEquals(JSON.parse(Deno.readTextFileSync(p)).discord_webhooks.primo, HOOK_1227);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("courier v12.37: the alerts v12.36 and v12.37 raise are worded for the phone, not reported as a kind this courier does not know yet", () => {
  const when = new Date("2026-10-05T09:00:00.000Z");
  const base: Alert = { seq: 1, prev: GENESIS, ts: "2026-10-05T06:48:02.785Z", kind: "approval-off", severity: "warn", detail: "approval switched OFF for me", audit_head: "abcdef0123456789", project: "demo" };
  const off = formatMessage(base, false, when);
  assertEquals(off.title, "Approval switched off in demo");
  assert(off.message.includes("without your tap") && off.message.includes("switch it back on under DEPLOY") && !/does not know yet|newer than this courier/.test(off.message), off.message);
  const held = formatMessage({ ...base, kind: "outbox-held", detail: "task #7 ended (error); 1 reply(ies) held in OUTBOX, not sent" }, false, when);
  assertEquals(held.title, "Replies held in demo");
  assert(held.message.includes("are held, not sent") && held.message.includes("without an accepted TASK_COMPLETE") && held.message.includes("could not be put out when it finished") && held.message.includes("Open OUTBOX") && !/newer than this courier/.test(held.message), held.message);
  assert(!held.message.includes("task #7"), "detail off: what the task was is not on the phone");
  assert(formatMessage({ ...base, kind: "outbox-held", detail: "task #7 ended (error)" }, true, when).message.includes("Details: task #7 ended (error)"), "detail on adds it");
  // VALIDITY: a kind that is not in the table still says so, so the assertions above are about the table.
  assert(/newer than this courier/.test(formatMessage({ ...base, kind: "a-kind-from-the-future" }, false, when).message), "an unknown kind");
  // The count under the daily summary uses the short name.
  assertEquals([kindLabel("approval-off"), kindLabel("outbox-held")], ["approval switched off", "replies held"]);
});

Deno.test("courier v12.39: a heartbeat stamped while the clock ran ahead counts as now, so silence pages an hour after the clock is put right, not 16", () => {
  const at = new Date("2026-10-05T10:00:00.000Z");
  const cfg = { heartbeat_minutes: 30, digest_hour: null };
  const st = freshState();
  st.last_heartbeat = new Date(at.getTime() + 15 * 3_600_000).toISOString();
  const a = scheduledMessages(st, cfg, at);
  assertEquals([a.messages.length, a.state.last_heartbeat], [0, at.toISOString()], "taken as now, and stored so");
  const b = scheduledMessages(a.state, cfg, new Date(at.getTime() + 61 * 60_000));
  assertEquals(b.messages.map((m) => m.title), ["PROMPIT has gone SILENT"], "an hour of silence from there pages");
  // VALIDITY: unchanged, the stamp would still lie ahead an hour later, and a real 59-minute silence does not page.
  assert(Date.parse(st.last_heartbeat) > at.getTime() + 61 * 60_000);
  assertEquals(scheduledMessages({ ...freshState(), last_heartbeat: new Date(at.getTime() - 59 * 60_000).toISOString() }, cfg, at).messages.length, 0);
});

Deno.test("courier v12.41: held replies say a newer Discord message can be why (a Prop task handed a newer message keeps what it wrote before)", () => {
  const a: Alert = { seq: 200, ts: "2026-10-06T10:00:00.000Z", project: "home", kind: "outbox-held", severity: "warn",
    detail: "task #12: 1 reply(ies) written before a newer Discord message stay held in OUTBOX, not sent", audit_head: "", prev: "c76c" };
  const m = formatMessage(a, false, new Date(Date.parse(a.ts) + 60_000));
  assert(m.message.includes("a newer Discord message replaced what they answered"), m.message);
  assert(m.message.includes("the task ended without an accepted TASK_COMPLETE") && m.message.includes("Open OUTBOX to send or reject each one."), "the older reasons and what to do stay: " + m.message);
});

Deno.test("courier v12.50 hardening (A3, B10): the alerts reach the phone before any connector runs, the state is saved after them and after each connector, and a stuck connector holds neither", async () => {
  const msg = (x: string) => ({ title: x, message: x, priority: 5 });
  const order: string[] = [];
  let release!: () => void;
  const stuck = new Promise<void>((r) => { release = r; });
  const p = passInOrder({
    pending: [msg("old")], alerts: [msg("alarm")],
    deliver: (m) => { order.push("sent " + m.title); return Promise.resolve(true); },
    connectors: [
      () => { order.push("first"); return Promise.resolve([msg("first's note")]); },
      async () => { order.push("stuck"); await stuck; return []; },
      () => { throw new Error("a connector that breaks is passed over"); },
    ],
    save: (pending) => { order.push("save " + pending.length); },
  });
  await new Promise((r) => setTimeout(r, 30));
  assertEquals(order, ["sent old", "sent alarm", "save 0", "first", "save 0", "stuck"], "the alarm went and was saved while a connector is still stuck");
  release();
  assertEquals(await p, []);
  assertEquals(order.slice(6), ["save 0", "save 0", "sent first's note", "save 0"], "then the rest, saved after each, and the connectors' own messages last");
  // The phone unreachable: tried once, nothing lost, everything kept in order behind what did not go.
  const tries: string[] = [];
  const left = await passInOrder({ pending: [], alerts: [msg("alarm")], deliver: (m) => { tries.push(m.title); return Promise.resolve(false); }, connectors: [() => Promise.resolve([msg("note")])], save: () => {} });
  assertEquals([tries, left.map((m) => m.title)], [["alarm"], ["alarm", "note"]]);
});

Deno.test("courier v12.50 hardening (A3, B10): the loop hands every alert to passInOrder and keeps no delivery of its own after the connectors (SOURCE PIN: the loop needs a running courier)", () => {
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  const loop = src.slice(src.indexOf("export async function main()"));
  const at = loop.indexOf("const pending = await passInOrder({");
  assert(at > 0, "the pass goes through passInOrder");
  const call = loop.slice(at, loop.indexOf("});", at));
  // Re-aimed in v12.64: delivery is wrapped to remember what Gotify took (gotifyReport), and still delivers through deliver().
  assert(call.includes("alerts: [...(blockedAlert.message ? [blockedAlert.message] : []), ...a.messages, ...b.messages],") && call.includes("deliver: async (m) => {\n        const ok = await deliver(cfg, m);") && call.includes("connectors,") && call.includes("const kept: CourierState = { ...state, pending: p }; saveState(kept);"), call);
  assertEquals(loop.split("drainQueue(").length - 1, 0, "no delivery in the loop itself");
  assert(loop.indexOf("const connectors: (() => Promise<Message[]>)[] = [") < at, "the connectors are only listed before it, never run before it");
});

Deno.test("courier v12.52: a run that was cut off is worded for the phone, says what is known and no more, and counts under its own name", () => {
  const when = new Date("2026-10-11T09:00:00.000Z");
  const a: Alert = { seq: 9, prev: GENESIS, ts: "2026-10-11T08:59:02.000Z", kind: "run-interrupted", severity: "warn", detail: "Pump run that began 2026-10-11T08:40:00.000Z has no recorded end: PROMPIT most likely stopped while it was going", audit_head: "abcdef0123456789", project: "invoice-tool" };
  const m = formatMessage(a, false, when);
  assertEquals(m.title, "Run was cut off in invoice-tool");
  assert(m.message.includes("no recorded end") && m.message.includes("the time it stopped is not known") && m.message.includes("already written are on disk") && m.message.includes("Open that folder's chat"), m.message);
  assert(!/does not know yet|newer than this courier/.test(m.message), m.message);
  assert(!m.message.includes("2026-10-11T08:40"), "detail off: when it began is not on the phone");
  assert(formatMessage(a, true, when).message.includes("Details: Pump run that began 2026-10-11T08:40:00.000Z"), "detail on adds it");
  assertEquals(kindLabel("run-interrupted"), "runs cut off");
  // VALIDITY: a kind with no line still says so, so the assertions above are about this one's line.
  assert(/newer than this courier/.test(formatMessage({ ...a, kind: "run-interrupted-x" }, false, when).message), "an unknown kind");
});

/* --- v12.64: the morning report, the test alert of CHECK BEFORE LEAVING, the summary that rides in a report, and what Gotify last took. --- */

const TS_1264 = "2026-10-20T07:00:00.000Z";
const WHEN_1264 = new Date(Date.parse(TS_1264) + 60_000);   // one minute on: the same local day in every time zone
const FIG_1264 = { hours: 24, done: 5, stopped: 2, failed: 0, replies: 0, queued: 3, halted: 0 };
const H_1264 = 3_600_000;
const hm1264 = (iso: string) => { const d = new Date(iso); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
const reportAlert = (report: unknown, over: Partial<Alert> = {}): Alert =>
  ({ seq: 9, prev: GENESIS, ts: TS_1264, project: "", kind: "report", severity: "info", detail: "", audit_head: "", report, ...over });
const testAlert = (severity: Alert["severity"], over: Partial<Alert> = {}): Alert =>
  ({ seq: 4, prev: GENESIS, ts: TS_1264, project: "", kind: "ready-test", severity, detail: "", audit_head: "abcdef0123456789", ...over });
/** Everything above a message's last line (its time line), without the blank line before that line. */
const aboveTimeLine1264 = (msg: string) => msg.slice(0, msg.lastIndexOf("\n")).trimEnd();

Deno.test("v12.64: the morning report is worded from its figures alone: plural and singular, and the PROPS line only when something failed, is held or waits in OUTBOX", () => {
  const tail = `\n\n${hm1264(TS_1264)} · alert #9`;
  const m = formatMessage(reportAlert(FIG_1264), false, WHEN_1264);
  assertEquals(m.title, "Morning report");
  assertEquals(m.message, "In the last 24 hours: 5 Prop tasks done, 2 stopped early, 0 failed.\nWaiting for you: 0 replies in OUTBOX, 3 tasks queued, 0 Props held." + tail);
  assertEquals(m.priority, 2, "nothing failed, held or waiting in OUTBOX: it does not ring");
  // Singular at one, in all five places that have one.
  const one = formatMessage(reportAlert({ hours: 1, done: 1, stopped: 1, failed: 1, replies: 1, queued: 1, halted: 1 }), false, WHEN_1264);
  assertEquals(one.message, "In the last 1 hour: 1 Prop task done, 1 stopped early, 1 failed.\nWaiting for you: 1 reply in OUTBOX, 1 task queued, 1 Prop held.\nOpen PROMPIT's PROPS and OUTBOX to see them." + tail);
  assertEquals(one.priority, 5);
  // Zero is plural.
  const zero = formatMessage(reportAlert({ hours: 0, done: 0, stopped: 0, failed: 0, replies: 0, queued: 0, halted: 0 }), false, WHEN_1264);
  assertEquals(zero.message, "In the last 0 hours: 0 Prop tasks done, 0 stopped early, 0 failed.\nWaiting for you: 0 replies in OUTBOX, 0 tasks queued, 0 Props held." + tail);
  assertEquals(zero.priority, 2);
  // Two of any figure is plural, and only failed, halted and replies bring the PROPS line and the ring.
  const cases = [["done", false], ["stopped", false], ["queued", false], ["failed", true], ["halted", true], ["replies", true]] as const;
  for (const [field, rings] of cases) {
    const x = formatMessage(reportAlert({ ...FIG_1264, [field]: 2 }), false, WHEN_1264);
    assertEquals(x.message.includes("Open PROMPIT's PROPS and OUTBOX to see them."), rings, field + ": the PROPS line");
    assertEquals(x.priority, rings ? 5 : 2, field + ": the priority");
  }
  assert(formatMessage(reportAlert({ ...FIG_1264, replies: 2 }), false, WHEN_1264).message.includes("2 replies in OUTBOX"), "VALIDITY: the figure is the one worded");
  // The priority comes from the figures, not from the severity PROMPIT stamped on the alert.
  assertEquals(formatMessage(reportAlert(FIG_1264, { severity: "trip" }), false, WHEN_1264).priority, 2);
  assertEquals(formatMessage(reportAlert({ ...FIG_1264, failed: 1 }, { severity: "info" }), false, WHEN_1264).priority, 5);
  // Figures that cannot be read: said so, and it rings.
  const unreadable = [undefined, null, "24", 24, [1, 2, 3, 4, 5, 6, 7], { ...FIG_1264, done: "<b>5</b>" }, { ...FIG_1264, hours: -1 }, { ...FIG_1264, replies: 1.5 }, { hours: 24 }];
  for (const bad of unreadable) {
    const u = formatMessage(reportAlert(bad), false, WHEN_1264);
    assertEquals(u.title, "Morning report");
    assertEquals(u.message, "PROMPIT sent its daily report, but its figures could not be read. Open PROPS on the PC." + tail, "figures " + JSON.stringify(bad));
    assertEquals(u.priority, 5, "unreadable figures ring");
  }
  // A line PROMPIT lost before this one is still said, and the time line is still last.
  const lost = formatMessage(reportAlert(FIG_1264, { dropped: 2 }), false, WHEN_1264);
  assert(lost.message.includes("PROMPIT could not write 2 alert(s) before this one") && lost.message.endsWith(tail.trimStart()), lost.message);
});

Deno.test("v12.64: a report's words come only from its figures: an extra field, the alert's detail and its project never reach the phone, even with detail on", () => {
  const quiet = formatMessage(reportAlert(FIG_1264), false, WHEN_1264);
  const noisy = formatMessage(reportAlert({ ...FIG_1264, note: "<script>alert(1)</script>", detail: "REPORT-DETAIL-MARK", text: "REPORT-TEXT-MARK" },
    { detail: "ALERT-DETAIL-MARK", project: "PROJECT-MARK" }), true, WHEN_1264);
  assertEquals(noisy.title, "Morning report", "no project in the title");
  assertEquals(noisy.message, quiet.message, "byte for byte the message the figures alone make");
  assertEquals(noisy.priority, quiet.priority);
  for (const mark of ["<script>", "REPORT-DETAIL-MARK", "REPORT-TEXT-MARK", "ALERT-DETAIL-MARK", "PROJECT-MARK", "Details:"]) {
    assert(!noisy.title.includes(mark) && !noisy.message.includes(mark), mark + " reached the message: " + noisy.message);
  }
  // VALIDITY: detail ON does reach an ordinary alert's message, so the absence above is the report's doing.
  const ordinary = formatMessage({ ...reportAlert(undefined), kind: "run-error", severity: "warn", detail: "ALERT-DETAIL-MARK" }, true, WHEN_1264);
  assert(ordinary.message.includes("Details: ALERT-DETAIL-MARK"), ordinary.message);
  // Figures that cannot be read do not let the extras through either.
  const bad = formatMessage(reportAlert({ ...FIG_1264, done: "3", note: "<script>" }, { detail: "ALERT-DETAIL-MARK" }), true, WHEN_1264);
  assert(bad.message.startsWith("PROMPIT sent its daily report, but its figures could not be read.") && !/<script>|ALERT-DETAIL-MARK|Details:/.test(bad.message), bad.message);
});

Deno.test("v12.64: reportFigures returns the seven figures, or null when anything about them is not a whole number from 0 to a million", () => {
  const good: Record<string, unknown> = { hours: 24, done: 5, stopped: 2, failed: 1, replies: 3, queued: 4, halted: 6 };
  const fields = Object.keys(good);
  assertEquals(reportFigures(good), good);
  assertEquals(reportFigures({ halted: 6, queued: 4, replies: 3, failed: 1, stopped: 2, done: 5, hours: 24 }), good, "read by name, whatever the order");
  const zeros = Object.fromEntries(fields.map((k) => [k, 0]));
  const maxes = Object.fromEntries(fields.map((k) => [k, 1_000_000]));
  assertEquals(reportFigures(zeros), zeros, "zero is a figure");
  assertEquals(reportFigures(maxes), maxes, "a million is the last one");
  for (const f of fields) {
    const bads: unknown[] = ["3", "", 1.5, -1, 1_000_001, NaN, Infinity, -Infinity, null, undefined, true, 3n, [3], { v: 3 }, Number.MAX_SAFE_INTEGER, 2 ** 53];
    for (const bad of bads) assertEquals(reportFigures({ ...good, [f]: bad }), null, `${f} = ${String(bad)}`);
    const without = { ...good };
    delete without[f];
    assertEquals(reportFigures(without), null, "missing " + f);
    assertEquals(reportFigures({ ...good, [f]: 1_000_000 })?.[f as "hours"], 1_000_000, "VALIDITY: " + f + " alone at the top is still read");
  }
  for (const notAnObject of [null, undefined, "report", "", 24, 0, true, () => 1]) assertEquals(reportFigures(notAnObject), null, String(notAnObject));
  assertEquals(reportFigures([]), null, "an array has none of the names");
  assertEquals(reportFigures([1, 2, 3, 4, 5, 6, 7]), null, "and seven numbers in a row are not named figures");
  // Extra fields are ignored and never come back out.
  const extra = reportFigures({ ...good, note: "<script>", detail: "x", hours_text: "24" });
  assertEquals(extra, good);
  assertEquals(Object.keys(extra!), fields, "exactly the seven");
});

Deno.test("v12.64: the test alert of CHECK BEFORE LEAVING has its own words and always rings at 5, whatever severity PROMPIT stamped on it", () => {
  const WORDS = "You pressed CHECK BEFORE LEAVING in PROMPIT. This message on your phone is the test: alerts reach you.";
  for (const sev of ["info", "warn", "trip"] as const) {
    const m = formatMessage(testAlert(sev), false, WHEN_1264);
    assertEquals(m.title, "Test alert", sev);
    assertEquals(m.message, WORDS + `\n\n${hm1264(TS_1264)} · alert #4 · audit abcdef01`, sev);
    assertEquals(m.priority, 5, sev + ": always 5");
  }
  assert(formatMessage(testAlert("info", { project: "demo" }), false, WHEN_1264).title.startsWith("Test alert"), "a project does not replace the title");
  assert(!/does not know yet|newer than this courier/.test(formatMessage(testAlert("info"), false, WHEN_1264).message), "a kind this courier knows");
  assert(!formatMessage(testAlert("info", { detail: "TEST-DETAIL-MARK" }), false, WHEN_1264).message.includes("TEST-DETAIL-MARK"), "detail off: not on the phone");
  // VALIDITY: the other kinds still follow their severity, so 5 above is the test alert's own rule.
  assertEquals(formatMessage(testAlert("info", { kind: "started" }), false, WHEN_1264).priority, 2);
  assertEquals(formatMessage(testAlert("warn", { kind: "boundary" }), false, WHEN_1264).priority, 5);
  assertEquals(formatMessage(testAlert("trip", { kind: "canary" }), false, WHEN_1264).priority, 8);
  assertEquals([kindLabel("ready-test"), kindLabel("report")], ["test alerts", "reports"]);
});

Deno.test("v12.64: a report and a test alert are not counted, every other kind still is, and each message made from an alert carries that alert's seq", async () => {
  const lines = await stream([
    base("boundary", "warn", "read: x"),                 // 1
    base("ready-test", "info", "", ""),                  // 2
    base("brand-new-kind", "info", "", "proj"),          // 3
    base("heartbeat", "info", "", ""),                   // 4: counted, never forwarded
    base("ready-test", "trip", "", ""),                  // 5
    base("boundary", "warn"),                            // 6
  ]);
  const r = await processLines(lines, freshState(), { include_detail: false });
  assertEquals(Object.entries(r.state.counts).sort(), [["boundary", 2], ["brand-new-kind", 1], ["heartbeat", 1]], "no ready-test in the counts");
  assertEquals(r.messages.map((m) => [m.title, m.seq, m.priority]), [
    ["Blocked in proj", 1, 5], ["Test alert", 2, 5], ["brand-new-kind alert in proj", 3, 2], ["Test alert", 5, 5], ["Blocked in proj", 6, 5],
  ]);
  assertEquals([r.state.last_seq, r.state.last_report_at, r.state.last_digest_day], [6, undefined, null], "a test alert is no report and no summary");
  assert(!digestText(r.state, new Date()).includes("test alerts"), "and the summary never names it");
  // A report alone: not counted either, so the summary inside it has nothing to count.
  const alone = await processLines(await stream([{ ...base("report", "info", "", ""), report: FIG_1264 }]), freshState(), { include_detail: false });
  assertEquals(alone.state.counts, {});
  assert(alone.messages[0].message.includes("Nothing happened since the last summary.") && !alone.messages[0].message.includes("reports 1"), alone.messages[0].message);
  assertEquals(alone.messages[0].seq, 1);
});

Deno.test("v12.64: a report carries the daily summary above its time line, then the summary starts again from the report", async () => {
  const REPORT_TS = "2026-09-03T07:00:00.000Z";
  const lines = await stream([
    base("boundary", "warn", "read: x"),                                                       // 1
    base("boundary", "warn", "write: y"),                                                      // 2
    { ...base("report", "info", "", ""), ts: REPORT_TS, report: FIG_1264 },                    // 3
    base("boundary", "warn"),                                                                  // 4: the next summary's
  ]);
  const lo = localDay(new Date());
  const r = await processLines(lines, freshState(), { include_detail: false });
  const hi = localDay(new Date());
  assertEquals(r.messages.map((m) => [m.title, m.seq]), [["Blocked in proj", 1], ["Blocked in proj", 2], ["Morning report", 3], ["Blocked in proj", 4]]);
  const rep = r.messages[2];
  // Inside the report: everything counted up to it (no "reports"), and the report's own number as the last alert.
  const digest = digestText({ ...freshState(), counts: { boundary: 2 }, last_seq: 3 }, new Date());
  assertEquals(digest, "Since the last summary: blocked 2.\nLast alert #3. No heartbeat yet (PROMPIT sends one only while a Prop exists).");
  const plain = formatMessage(JSON.parse(lines[2]) as Alert, false, new Date());
  assertEquals(rep.message.split("\n").pop(), plain.message.split("\n").pop(), "the time line is still the last line");
  assert(/ · alert #3 · audit abcdef01$/.test(rep.message), rep.message);
  assertEquals(aboveTimeLine1264(rep.message).endsWith(digest), true, "the summary sits directly above the time line: " + JSON.stringify(rep.message));
  // One blank line on each side of it, as every other message has before its time line (two before and none after, until
  // the courier tests of v12.64 found it).
  assert(rep.message.includes("\n\n" + digest + "\n\n") && !rep.message.includes("\n\n\n"), "one blank line around the summary: " + JSON.stringify(rep.message));
  assert(rep.message.startsWith(plain.message.slice(0, plain.message.lastIndexOf("\n"))), "the report's own lines come first, unchanged");
  assert(rep.message.indexOf("Waiting for you:") < rep.message.indexOf("Since the last summary:"), "figures, then the summary");
  assertEquals(rep.priority, 2);
  // After it: the counts started again at the report; the day is latched; the report's time is on record.
  assertEquals(r.state.counts, { boundary: 1 }, "reset at the report, so the alert after it belongs to the next summary");
  assert(r.state.last_digest_day === lo || r.state.last_digest_day === hi, `today's local day (${lo}/${hi}): ${r.state.last_digest_day}`);
  assertEquals(r.state.last_report_at, REPORT_TS, "the alert's own ts");
  assertEquals(r.state.last_seq, 4);
  assert(!r.messages.some((m) => /BROKEN|sequence gap/.test(m.title)), "the chain runs on through a report");
  // Read again: nothing new, and nothing on the record moves.
  const again = await processLines(lines, r.state, { include_detail: false });
  assertEquals(again.messages.length, 0);
  assertEquals([again.state.counts, again.state.last_report_at, again.state.last_digest_day], [r.state.counts, REPORT_TS, r.state.last_digest_day]);
  // A later report moves last_report_at on; the heartbeat before it shows in its summary.
  const HB_TS = "2026-09-02T06:00:00.000Z";
  const second = await processLines(await stream([base("heartbeat", "info", "", ""), { ...base("report", "info", "", ""), ts: "2026-09-04T07:00:00.000Z", report: FIG_1264 }]), freshState(), { include_detail: false });
  assertEquals(second.messages.length, 1, "the heartbeat is not forwarded");
  const hbDigest = digestText({ ...freshState(), counts: { heartbeat: 1 }, last_seq: 2, last_heartbeat: HB_TS }, new Date());
  assert(hbDigest.startsWith("Since the last summary: heartbeats 1.\nLast alert #2. Last heartbeat at "), hbDigest);
  assertEquals(aboveTimeLine1264(second.messages[0].message).endsWith(hbDigest), true, second.messages[0].message);
  assertEquals([second.state.last_report_at, second.state.last_heartbeat, second.state.counts], ["2026-09-04T07:00:00.000Z", HB_TS, {}]);
});

Deno.test("v12.64: a report whose figures cannot be read still carries the summary and still stands in for it", async () => {
  const REPORT_TS = "2026-09-03T07:00:00.000Z";
  const lines = await stream([base("boundary", "warn", "read: x"), { ...base("report", "info", "", ""), ts: REPORT_TS, report: { ...FIG_1264, done: "5" } }]);
  const r = await processLines(lines, freshState(), { include_detail: false });
  const rep = r.messages[1];
  assertEquals([rep.title, rep.priority, rep.seq], ["Morning report", 5, 2]);
  assert(rep.message.startsWith("PROMPIT sent its daily report, but its figures could not be read. Open PROPS on the PC."), rep.message);
  assertEquals(aboveTimeLine1264(rep.message).endsWith("Since the last summary: blocked 1.\nLast alert #2. No heartbeat yet (PROMPIT sends one only while a Prop exists)."), true, rep.message);
  assertEquals([r.state.counts, r.state.last_report_at], [{}, REPORT_TS]);
});

Deno.test("v12.64: the stand-alone summary stays off while a report came less than 26 hours ago, and returns after 26 hours or when no usable report time is on record", () => {
  assertEquals(REPORT_HOLDS_DIGEST_MS, 26 * H_1264, "a day and two hours");
  const now = new Date(2026, 9, 20, 9, 0, 0);                         // 09:00 on the local 20 October 2026
  const cfg = { heartbeat_minutes: 30, digest_hour: 0 };               // hour 0: the hour gate is always open
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  // last_digest_day stays null so the once-a-day latch cannot be what holds the summary back.
  const mk = (last_report_at: string | null | undefined) => ({ ...freshState(), counts: { boundary: 1 }, last_seq: 8, last_report_at });
  for (const ms of [0, H_1264, 25 * H_1264, 26 * H_1264 - 1]) {
    const held = scheduledMessages(mk(ago(ms)), cfg, now);
    assertEquals(held.messages.length, 0, `${ms} ms after a report: no summary`);
    assertEquals([held.state.last_digest_day, held.state.counts], [null, { boundary: 1 }], "and nothing is latched or reset");
  }
  for (const ms of [26 * H_1264, 26 * H_1264 + 1, 27 * H_1264, 120 * H_1264]) {
    const back = scheduledMessages(mk(ago(ms)), cfg, now);
    assertEquals(back.messages.map((m) => m.title), ["Daily summary (digest)"], `${ms} ms after a report: the summary is back`);
    assertEquals([back.state.last_digest_day, back.state.counts], ["2026-10-20", {}], "and it latches the day and resets the counts");
  }
  for (const none of [undefined, null, "", "not-a-date"]) {
    assertEquals(scheduledMessages(mk(none), cfg, now).messages.map((m) => m.title), ["Daily summary (digest)"], `last_report_at ${JSON.stringify(none)}: the summary is sent`);
  }
  // VALIDITY: the summary's own hour gate and its off switch still decide, report or no report.
  assertEquals(scheduledMessages(mk(ago(30 * H_1264)), { heartbeat_minutes: 30, digest_hour: 10 }, now).messages.length, 0, "before the hour");
  assertEquals(scheduledMessages(mk(ago(30 * H_1264)), { heartbeat_minutes: 30, digest_hour: null }, now).messages.length, 0, "no digest hour");
  // Silence is not held back by a report: only the summary is.
  const quiet = scheduledMessages({ ...mk(ago(H_1264)), last_heartbeat: ago(90 * 60_000) }, cfg, now);
  assertEquals(quiet.messages.map((m) => [m.title, m.priority]), [["PROMPIT has gone SILENT", 8]]);
  assertEquals(quiet.state.silent_since, now.toISOString());
});

Deno.test("v12.64: a last_report_at stamped while the clock ran ahead counts as now: the summary is held 26 hours from here, not until the clock passes the stamp too", () => {
  // Found by the courier tests of v12.64 (it was recorded as an observation first): the heartbeat has had this clamp since
  // v12.39, and last_report_at comes from the alert's own ts, so a clock put right after running ahead leaves it ahead.
  const now = new Date(2026, 9, 20, 9, 0, 0);
  const cfg = { heartbeat_minutes: 30, digest_hour: 0 };
  const future = new Date(now.getTime() + 15 * H_1264).toISOString();
  const st = { ...freshState(), counts: { boundary: 1 }, last_report_at: future, last_digest_day: localDay(now) };
  const a = scheduledMessages(st, cfg, now);
  assertEquals(a.messages.length, 0, "held now");
  assertEquals(a.state.last_report_at, now.toISOString(), "and stored as now");
  assertEquals(scheduledMessages(a.state, cfg, new Date(now.getTime() + 26 * H_1264 - 1)).messages.length, 0, "held for 26 hours from here");
  assertEquals(scheduledMessages(a.state, cfg, new Date(now.getTime() + 26 * H_1264)).messages.length, 1, "then it returns, 15 hours sooner than the stamp would have let it");
  assertEquals(scheduledMessages({ ...st, last_report_at: new Date(now.getTime() - H_1264).toISOString() }, cfg, now).state.last_report_at,
    new Date(now.getTime() - H_1264).toISOString(), "VALIDITY: a stamp in the past is left as it is");
});

Deno.test("v12.64: the stand-alone summary's words did not change: byte for byte what digestText gives for the same state", () => {
  const cfg = { heartbeat_minutes: 30, digest_hour: 8 };
  const now = new Date(2026, 9, 20, 9, 0, 0);
  const at = (h: number, mi = 0) => new Date(2026, 9, 20, h, mi, 0).toISOString();
  const NO_BEAT = "No heartbeat yet (PROMPIT sends one only while a Prop exists).";
  const cases: [string, ReturnType<typeof freshState>, string][] = [
    ["counts, no heartbeat", { ...freshState(), counts: { boundary: 2, heartbeat: 40, "run-error": 1 }, last_seq: 42 },
      "Since the last summary: blocked 2 · heartbeats 40 · tasks ended early 1.\nLast alert #42. " + NO_BEAT],
    ["nothing happened", freshState(), "Nothing happened since the last summary.\nLast alert #0. " + NO_BEAT],
    ["a recent heartbeat", { ...freshState(), counts: { boundary: 1 }, last_seq: 7, last_heartbeat: at(8, 45) },
      "Since the last summary: blocked 1.\nLast alert #7. Last heartbeat at 08:45."],
    ["silent", { ...freshState(), last_seq: 7, last_heartbeat: at(6), silent_since: at(7, 30) },
      "Nothing happened since the last summary.\nLast alert #7. Last heartbeat at 06:00.\nPROMPIT has been SILENT since 07:30."],
  ];
  for (const [name, st, words] of cases) {
    const r = scheduledMessages(st, cfg, now);
    assertEquals(r.messages.length, 1, name);
    assertEquals([r.messages[0].title, r.messages[0].priority], ["Daily summary (digest)", 2], name);
    assertEquals(r.messages[0].message, words, name + ": the wording");
    assertEquals(r.messages[0].message, digestText(st, now), name + ": the same text digestText gives");
    assertEquals([r.state.last_digest_day, r.state.counts], ["2026-10-20", {}], name + ": latched and reset as before");
  }
});

Deno.test("v12.64: the delivery wrapper remembers what Gotify took: last_ok_seq only rises, a failure is stamped and forgets nothing (the wrapper's own source, run against a stand-in deliver)", async () => {
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  const loop = src.slice(src.indexOf("export async function main()"));
  const at = loop.indexOf("const pending = await passInOrder({");
  assert(at > 0, "the pass goes through passInOrder");
  const call = loop.slice(at, loop.indexOf("});", at));
  const w0 = call.indexOf("deliver: async (m) => {");
  assert(w0 > 0, "the delivery is wrapped");
  let depth = 0, end = -1;
  for (let i = call.indexOf("{", w0); i < call.length; i++) {
    if (call[i] === "{") depth++;
    else if (call[i] === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert(end > 0, "the wrapper's braces close");
  const wrapperSrc = call.slice(w0 + "deliver: ".length, end);
  type Rep = { last_ok_at: string | null; last_ok_seq: number | null; last_fail_at: string | null; waiting: number };
  const build = new Function("deliver", "cfg", "initial", `let gotifyReport = initial; const wrapper = ${wrapperSrc}; return { wrapper, read: () => gotifyReport };`);
  const calls: unknown[][] = [];
  let answer = true;
  const standIn = (...args: unknown[]) => { calls.push(args); return Promise.resolve(answer); };
  const cfg = { gotify_url: "http://gotify.invalid", gotify_token: "tok" };
  const w = build(standIn, cfg, { last_ok_at: null, last_ok_seq: null, last_fail_at: null, waiting: 7 }) as { wrapper: (m: Message) => Promise<boolean>; read: () => Rep };
  const msg = (seq?: number): Message => ({ title: "t", message: "m", priority: 5, ...(seq === undefined ? {} : { seq }) });
  const t0 = Date.now();

  const first = msg(5);
  assertEquals(await w.wrapper(first), true, "returns what deliver returned");
  assert(calls.length === 1 && calls[0][0] === cfg && calls[0][1] === first, "deliver(cfg, m), the same two objects");
  const a = w.read();
  assertEquals([a.last_ok_seq, a.last_fail_at, a.waiting], [5, null, 7]);
  assert(a.last_ok_at !== null && Date.parse(a.last_ok_at) >= t0 && Date.parse(a.last_ok_at) <= Date.now(), "last_ok_at is now: " + a.last_ok_at);
  // Raised only by a number greater than the current one.
  await w.wrapper(msg(3));
  assertEquals(w.read().last_ok_seq, 5, "a lower seq does not lower it");
  await w.wrapper(msg());
  assertEquals(w.read().last_ok_seq, 5, "a message with no seq leaves it");
  await w.wrapper({ ...msg(), seq: "99" as unknown as number });
  assertEquals(w.read().last_ok_seq, 5, "a seq that is not a number leaves it");
  assert(Date.parse(w.read().last_ok_at!) >= Date.parse(a.last_ok_at), "but each success moves last_ok_at");
  await w.wrapper(msg(6));
  assertEquals(w.read().last_ok_seq, 6, "VALIDITY: a greater one raises it");
  // A failure: false back, last_fail_at stamped, nothing else forgotten.
  const before = w.read();
  answer = false;
  assertEquals(await w.wrapper(msg(10)), false);
  const f = w.read();
  assertEquals([f.last_ok_at, f.last_ok_seq, f.waiting], [before.last_ok_at, 6, 7], "a failure leaves what was taken, and the waiting count to save");
  assert(f.last_fail_at !== null && Date.parse(f.last_fail_at) >= t0, "last_fail_at is now: " + f.last_fail_at);
  // The way a test alert is followed: the seq processLines gives a message is the seq the wrapper records.
  answer = true;
  const lines = await stream([base("boundary", "warn"), base("ready-test", "trip", "", "")]);
  const made = await processLines(lines, freshState(), { include_detail: false });
  for (const m of made.messages) await w.wrapper(m);
  assertEquals(made.messages.map((m) => m.seq), [1, 2]);
  assertEquals(w.read().last_ok_seq, 6, "VALIDITY: seq 2 is below the 6 already taken, so it is not recorded");
  const fresh = build(standIn, cfg, { last_ok_at: null, last_ok_seq: null, last_fail_at: null, waiting: 0 }) as { wrapper: (m: Message) => Promise<boolean>; read: () => Rep };
  for (const m of made.messages) await fresh.wrapper(m);
  assertEquals(fresh.read().last_ok_seq, 2, "the test alert's own number, once Gotify took it");
});

Deno.test("v12.64: gotifyReport starts empty, save sets waiting to the pending count, and the status file carries it (SOURCE PIN: the loop needs a running courier)", () => {
  assertEquals(gotifyReport, { last_ok_at: null, last_ok_seq: null, last_fail_at: null, waiting: 0 }, "nothing is remembered before the loop has run");
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  assert(src.includes("export let gotifyReport:"), "exported, so a test and the status file can reach it");
  const loop = src.slice(src.indexOf("export async function main()"));
  const at = loop.indexOf("const pending = await passInOrder({");
  const call = loop.slice(at, loop.indexOf("});", at));
  assert(call.includes("last_ok_at: at") && call.includes("m.seq > (gotifyReport.last_ok_seq ?? 0)") && call.includes("last_fail_at: at"), call);
  assert(call.includes("save: (p) => { gotifyReport = { ...gotifyReport, waiting: p.length };"), "waiting is the number of messages kept for the next poll: " + call);
  // The status file's writer in the loop (the one with Discord's report), not the start-up one.
  const statusAt = loop.indexOf("discord: d.status");
  assert(statusAt > 0, "found the loop's status write");
  const statusCall = loop.slice(loop.lastIndexOf("writeStatus(statusPath, {", statusAt), loop.indexOf("});", statusAt));
  assert(statusCall.includes("gotify: gotifyReport"), statusCall);
  assert(!loop.slice(loop.indexOf("startup_error: problem") - 120, loop.indexOf("startup_error: problem")).includes("gotify: gotifyReport"), "VALIDITY: the start-up write is the other one, and has none");
});

Deno.test("audit M6.3: the status file is written after the alerts went to Gotify and after each connector until Discord's pass writes it, with Discord's last report (SOURCE PIN: the loop needs a running courier)", () => {
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  const loop = src.slice(src.indexOf("export async function main()"));
  const at = loop.indexOf("const pending = await passInOrder({");
  const save = loop.slice(loop.indexOf("save: (p) => {", at), loop.indexOf("\n      },\n", loop.indexOf("save: (p) => {", at)));
  assert(save.includes("if (!discordWrote) {") && save.includes("writeStatus(statusPath, {") && save.includes("gotify: gotifyReport, ...(lastDiscordStatus ? { discord: lastDiscordStatus } : {}),"), save);
  for (const k of ["telegram: tgStatus", "slack: slStatus", "email: emStatus", "courier_json: cfgIssue", "resets: resetsDone"]) assert(save.includes(k), k);
  const disc = loop.indexOf("discord: d.status");
  assert(loop.slice(disc - 200, disc).includes("lastDiscordStatus = d.status;\n          discordWrote = true;"), "Discord's pass takes the file over for the rest of the poll");
  assert(loop.indexOf("let discordWrote = false;") > loop.indexOf("for (;;) {") && loop.indexOf("let lastDiscordStatus") < loop.indexOf("for (;;) {"), "per poll, and the report kept across polls");
  // passInOrder saves after the alerts and after each connector: the moments the file is written.
  const order: string[] = [];
  const run = passInOrder({ pending: [], alerts: [{ title: "a", message: "m", priority: 5 }], deliver: () => { order.push("gotify"); return Promise.resolve(true); },
    connectors: [() => { order.push("c1"); return Promise.resolve([]); }, () => { order.push("c2"); return Promise.reject(new Error("x")); }], save: () => { order.push("save"); } });
  return run.then(() => assertEquals(order, ["gotify", "save", "c1", "save", "c2", "save", "save"]));
});

Deno.test("courier v12.69 (B22, B26): the two alerts PROMPIT now raises are worded, not shown as an unknown kind", () => {
  const when = new Date("2026-10-23T09:00:00.000Z");
  const base: Alert = { seq: 7, prev: GENESIS, ts: "2026-10-23T08:59:00.000Z", project: "", kind: "server-error", severity: "warn", detail: "", audit_head: "" };
  for (const kind of ["server-error", "state-unreadable"]) {
    const m = formatMessage({ ...base, kind }, false, when);
    assert(!m.message.includes("does not know yet"), kind + " is a kind this courier knows: " + m.message);
    assert(kindLabel(kind) !== kind, kind + " has a name in the daily summary");
  }
  assert(formatMessage({ ...base, kind: "state-unreadable" }, false, when).title.includes("not saving its settings"));
  assert(formatMessage({ ...base, kind: "some-later-kind" }, false, when).message.includes("does not know yet"), "VALIDITY: an unknown kind is said as one");
});

/* v12.69 (S11): the hand-written inbox route is retired. It took a sender from the From line alone; mail in comes through
 * Email, which takes one only on Gmail's own verdict. These imports are hoisted; they sit here so nothing above changed. */
import { mailPass, COURIER_CODE_FILES as CODE1269, type CourierConfig as Cfg1269 } from "./courier.ts";
import { emailPass as emailPass1269 } from "./email.ts";

Deno.test("courier v12.69 (S11): a route's inbox is never read: no connection is made, and it is said once a start", async () => {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  let connections = 0;
  (async () => { for await (const c of listener) { connections++; try { c.close(); } catch { /* closed */ } } })().catch(() => {});
  try {
    const port = (listener.addr as Deno.NetAddr).port;
    const cfg = {
      alerts: "x", gotify_url: "http://127.0.0.1:1", gotify_token: "t", poll_seconds: 15, heartbeat_minutes: 30, digest_hour: null, include_detail: false,
      imap: { host: "127.0.0.1", port, user: "u", pass: "p" },
      routes: [{ project: "intake", inbox: "C:/nowhere/inbox", allow_from: [] }, { project: "plain" }],
    } as unknown as Cfg1269;
    const first = (await mailPass(cfg)).messages;
    assertEquals(first.map((m) => m.title), ["Mail in is no longer read for intake"], "said for the route that had an inbox, and only it");
    assert(/retired in v12\.69/.test(first[0].message) && /Email/.test(first[0].message), first[0].message);
    assertEquals((await mailPass(cfg)).messages, [], "once a start, not every poll");
    await new Promise((r) => setTimeout(r, 50));
    assertEquals(connections, 0, "the old account's server is never contacted");
  } finally { listener.close(); }
  assert(!CODE1269.includes("inbox.ts"), "not courier code any more");
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  assert(!src.includes("./inbox.ts") && !src.includes("pollInbox"), "nothing imports the reader");
  let gone = false;
  try { Deno.statSync(new URL("./inbox.ts", import.meta.url)); } catch { gone = true; }
  assert(gone, "and it is not shipped: archive/retired/ keeps it");
});

Deno.test("courier v12.69 (S11): Email's report names the routes whose inbox is no longer read, and the old imap account no longer keeps Email off it", async () => {
  const dir = Deno.makeTempDirSync({ prefix: "courier1269s11_" }).replace(/\\/g, "/") + "/";
  try {
    const r = await emailPass1269(dir, null, "", undefined, new Date(), { imapUser: null, routeOutboxes: [], routeProjects: ["intake", "plain"], inboxRetired: ["intake"] });
    assertEquals([r.status.legacy_routes, r.status.legacy_inbox_retired, r.status.legacy_same_mailbox], [["intake", "plain"], ["intake"], undefined]);
    const none = await emailPass1269(dir, null, "", undefined, new Date(), { imapUser: null, routeOutboxes: [], routeProjects: [] });
    assert(!("legacy_inbox_retired" in none.status), "no such route: nothing said");
  } finally { Deno.removeSync(dir, { recursive: true }); }
  const src = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  assert(src.includes("const legacy = { imapUser: null, routeOutboxes:"), "the courier hands Email no old account to stay off");
});

Deno.test("courier v12.73: the image tool's alert is worded for the engine settings' IMAGE, and the v12.72 kind it replaced keeps its name in a summary", () => {
  const when = new Date("2026-10-26T09:00:00.000Z");
  const base: Alert = { seq: 7, prev: GENESIS, ts: "2026-10-26T08:59:00.000Z", project: "_profiles", kind: "image-tool", severity: "info", detail: "", audit_head: "" };
  const m = formatMessage(base, false, when);
  assert(!m.message.includes("does not know yet"), "a kind this courier knows: " + m.message);
  assert(m.title.startsWith("Pump and Prop may make pictures"), m.title);
  assert(m.message.includes("under IMAGE in PROMPIT's engine settings") && m.message.includes("untick") && m.message.includes("Pep makes none"), m.message);
  assert(!/SETTINGS, IMAGES|MODELS USE/.test(m.message), "nothing sends the operator to a control v12.73 removed: " + m.message);
  assert(kindLabel("image-tool") !== "image-tool" && kindLabel("image-settings") !== "image-settings", "both have a name in the daily summary");
  assert(formatMessage({ ...base, kind: "some-later-kind" }, false, when).message.includes("does not know yet"), "VALIDITY: an unknown kind is said as one");
});

Deno.test("courier v12.74: pictures failing the same way twice is worded, with what to do when memory ran out", () => {
  const when = new Date("2026-10-27T09:00:00.000Z");
  const base: Alert = { seq: 8, prev: GENESIS, ts: "2026-10-27T08:59:00.000Z", project: "tg-primo", kind: "image-failed", severity: "warn", detail: "the same picture failure twice in one run, so the image tool is closed for the rest of it: the picture ran out of memory", audit_head: "" };
  const m = formatMessage(base, false, when);
  assert(!m.message.includes("does not know yet"), "a kind this courier knows: " + m.message);
  assert(m.title.startsWith("Pictures keep failing"), m.title);
  assert(m.message.includes("OFFLOAD") && m.message.includes("unloaded while drawing") && m.message.includes("under IMAGE in the engine settings"), m.message);
  assert(kindLabel("image-failed") !== "image-failed", "named in the daily summary");
});

// v12.75: a connector's reset from PROMPIT's DEPLOY: the request files the courier takes, what it forgets of one
// connector, and courier.json with that connector's secrets back to their placeholders.
Deno.test("courier v12.75: a reset request is a file named for one connector, a link or a folder of that name is none", () => {
  const dir = Deno.makeTempDirSync({ prefix: "courier1275r_" }).replace(/\\/g, "/") + "/";
  try {
    assertEquals(resetRequests(dir), [], "VALIDITY: none asked");
    Deno.writeTextFileSync(dir + CONNECTOR_RESET_PREFIX + "telegram.json", "{}");
    Deno.mkdirSync(dir + CONNECTOR_RESET_PREFIX + "email.json");
    Deno.writeTextFileSync(dir + CONNECTOR_RESET_PREFIX + "matrix.json", "{}");
    assertEquals(resetRequests(dir), ["telegram"], "only a file, only a connector the courier knows");
    Deno.writeTextFileSync(dir + CONNECTOR_RESET_PREFIX + "discord.json", "{}");
    assertEquals(resetRequests(dir), ["discord", "telegram"]);
    assertEquals([...RESET_CONNECTORS], ["discord", "telegram", "email", "slack"]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("courier v12.75: a reset forgets one connector's place and waits and keeps every day's count and every answered-once record", () => {
  const st: CourierState = {
    ...freshState(),
    telegram: { ...freshTelegramState(), offset: 501, bot: "123", seen: [{ id: "1", name: "a", at: "x" }], sent: 4 } as TelegramState,
    email: { ...freshEmailState(), uidvalidity: "7", next_uid: 300, next_id: 9, sent: 2, account: "a@gmail.com" },
    discord: { ...freshDiscordDay("2026-10-27"), sent: 5, last_error: "e", retry_at: "r", retries: { a: 1 }, auto_done: ["m1"] },
    discord_read: { "123": {} as never }, discord_test: { at: "t" } as never, discord_net_wait: true,
  };
  const tg = forgetConnector(st, "telegram");
  assertEquals([tg.telegram!.offset, tg.telegram!.bot, tg.telegram!.seen.length, tg.telegram!.sent], [0, undefined, 0, 4], "Telegram");
  assertEquals([tg.email!.next_uid, tg.discord!.sent, !!tg.discord_read], [300, 5, true], "the others untouched");
  const em = forgetConnector(st, "email");
  assertEquals([em.email!.uidvalidity, em.email!.next_uid, em.email!.next_id, em.email!.sent, em.email!.account], [null, 0, 9, 2, undefined], "Email");
  const dc = forgetConnector(st, "discord");
  assertEquals(["discord_read" in dc, "discord_test" in dc, "discord_net_wait" in dc], [false, false, false], "Discord's channels read again from the next moment");
  assertEquals([dc.discord!.sent, dc.discord!.last_error, dc.discord!.retry_at, dc.discord!.retries, dc.discord!.auto_done], [5, null, null, {}, ["m1"]], "the day's counts and the answered-once list stay");
  assertEquals(forgetConnector(freshState(), "telegram"), freshState(), "nothing to forget");
});

Deno.test("courier v12.75 (review): a line that is JSON but no alert, or an alert with a field of the wrong type, is said, and never ends the courier", async () => {
  // Each of these threw out of processLines, and main() exits on that: the courier stopped at every restart.
  for (const bad of ["null", "5", "\"text\"", "[1]"]) {
    const r = await processLines([bad], freshState(), { include_detail: false });
    assertEquals(r.messages.map((m) => m.title), ["Damaged line in the alert log"], bad);
  }
  // The third is a morning report, which is worded on a path of its own.
  const odd = await stream([{ ...base("boundary", "warn"), audit_head: 7 as unknown as string }, { ...base("containment", "trip"), detail: 9 as unknown as string }, { ...base("report", "info"), audit_head: 7 as unknown as string }, base("boundary", "warn")]);
  const r = await processLines(odd, freshState(), { include_detail: true });
  assertEquals(r.messages.length, 4, "one message each: " + JSON.stringify(r.messages.map((m) => m.title)));
  assertEquals(r.state.last_seq, 4, "and the place is kept past them");
  assertEquals(r.messages[2].title, "An alert could not be read in full", "the report too");
  assertEquals(r.messages[3].title, "Blocked in proj", "VALIDITY: a whole alert is worded as before");
});

Deno.test("courier v12.75: a reset puts the connector's secrets back to PASTE- text, verified, and touches nothing else", () => {
  const cfg = JSON.stringify({ gotify_url: "http://127.0.0.1:18090", gotify_token: "GOTIFYSECRET", discord_bot_token: "DISCORDSECRET", discord_webhooks: { ops: "https://discord.com/api/webhooks/1/abc", bad_name: "x", "no way": "y" }, telegram_bot_token: "123456:TELEGRAMSECRET", email_password: "abcdefghijklmnop" }, null, 2);
  const parsed = (t: string | null) => JSON.parse(t ?? "null");
  const tg = withConnectorPlaceholders(cfg, "telegram");
  assertEquals(tg.problem, null);
  const tgo = parsed(tg.text);
  assertEquals([tgo.telegram_bot_token, tgo.email_password, tgo.discord_bot_token, tgo.gotify_token], [TELEGRAM_TOKEN_PLACEHOLDER, "abcdefghijklmnop", "DISCORDSECRET", "GOTIFYSECRET"], "Telegram's token only");
  const em = parsed(withConnectorPlaceholders(cfg, "email").text);
  assertEquals([em.email_password, em.telegram_bot_token, em.gotify_token], [EMAIL_PASSWORD_PLACEHOLDER, "123456:TELEGRAMSECRET", "GOTIFYSECRET"], "Email's password only");
  const dc = parsed(withConnectorPlaceholders(cfg, "discord").text);
  assertEquals([dc.discord_bot_token, dc.discord_webhooks.ops, dc.telegram_bot_token, dc.gotify_token], [BOT_TOKEN_PLACEHOLDER, webhookPlaceholder("ops"), "123456:TELEGRAMSECRET", "GOTIFYSECRET"], "Discord's token and webhooks");
  assertEquals(dc.discord_webhooks["no way"], "y", "a name the courier would never read is left as it was");
  // Only a line that is there: none is added.
  const bare = JSON.stringify({ gotify_url: "u", gotify_token: "t" }, null, 2);
  assertEquals(withConnectorPlaceholders(bare, "telegram"), { text: null, problem: null }, "nothing to change");
  assertEquals(withConnectorPlaceholders(tg.text!, "telegram"), { text: null, problem: null }, "already the placeholder");
  // A file that does not parse is never edited.
  assertEquals(withConnectorPlaceholders("{ not json", "email").text, null);
  assert(withConnectorPlaceholders("{ not json", "email").problem !== null);
  assert(withConnectorPlaceholders("[1]", "email").problem !== null, "not a settings object");
  // The edit is verified: the same key twice cannot be told apart, so the secret is said to be still there.
  const twice = '{\n  "telegram_bot_token": "123456:A",\n  "telegram_bot_token": "123456:B"\n}';
  const tw = withConnectorPlaceholders(twice, "telegram");
  assertEquals(tw.text, null);
  assert((tw.problem ?? "").includes("by hand"), String(tw.problem));
  // The layout around each value is kept.
  assertEquals(tg.text!.split("\n").length, cfg.split("\n").length, "one line changed, none added or removed");
});
