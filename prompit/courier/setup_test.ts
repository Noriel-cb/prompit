// The courier's entry window (v12.50): one secret typed into a window of the courier's own, written into
// courier.json by the smallest verified edit, never printed, never anywhere else.
import { cleanSecret, fieldPath, fieldWords, keyReader, readHidden, saveSecret, SECRET_FIELDS, withSecret } from "./setup.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

const HOOK = "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const BOT = "MTIzNDU2Nzg5MDEyMzQ1Njc4.GabcDE.abcdefghijklmnopqrstuvwxyz0123456789AB";

const FILE = [
  "{",
  "  \"alerts\": \"C:\\\\PROMPIT\\\\.prompit_loop\\\\alerts.jsonl\",",
  "  \"gotify_url\": \"http://127.0.0.1:8090\",",
  "  \"gotify_token\": \"PASTE-YOUR-GOTIFY-APPLICATION-TOKEN\",",
  "  \"routes\": [ { \"project\": \"x\", \"discord_bot_token\": \"not this one\" } ],",
  "  \"discord_webhooks\": {",
  "    \"team\": \"PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-TEAM\"",
  "  },",
  "  \"discord_bot_token\": \"PASTE-THE-DISCORD-BOT-TOKEN\"",
  "}",
  "",
].join("\n");

Deno.test("setup v12.50: only the listed secrets and a well-formed webhook nickname are fields", () => {
  assertEquals(SECRET_FIELDS, ["gotify_token", "discord_bot_token", "telegram_bot_token", "email_password", "slack_bot_token"]);
  for (const f of SECRET_FIELDS) assertEquals(fieldPath(f), [f]);
  assertEquals(fieldPath("webhook:team"), ["discord_webhooks", "team"]);
  for (const bad of ["", "gotify_url", "alerts", "routes", "webhook:", "webhook:../x", "webhook:Team", "webhook:a b", "smtp.pass", "__proto__", "webhook:" + "a".repeat(33)]) {
    assertEquals(fieldPath(bad), null, JSON.stringify(bad));
  }
});

Deno.test("setup v12.50: a typed value is cleaned as meant, refused only for what the courier itself would refuse, and warned about otherwise", () => {
  assertEquals(cleanSecret("gotify_token", "  \"Abc123.def-GH\"  "), { value: "Abc123.def-GH", warning: null }, "the quotes a value was copied with");
  assertEquals(cleanSecret("email_password", "abcd efgh ijkl mnop"), { value: "abcdefghijklmnop", warning: null }, "Google's four groups");
  for (const [f, v] of [["gotify_token", ""], ["gotify_token", "   "], ["discord_bot_token", "PASTE-THE-DISCORD-BOT-TOKEN"], ["gotify_token", "two words"], ["gotify_token", "tab\there"], ["gotify_token", "x".repeat(401)], ["gotify_token", "ünïcode1"]]) {
    assert("error" in cleanSecret(f, v), `refused: ${f} ${JSON.stringify(v.slice(0, 20))}`);
  }
  // The courier's own rules for what it would never use.
  assert("error" in cleanSecret("discord_bot_token", "https://discord.com/x"), "a web address is not a bot token");
  assert("error" in cleanSecret("discord_bot_token", "123456789012345678"), "an ID is not a bot token");
  assertEquals(cleanSecret("discord_bot_token", BOT), { value: BOT, warning: null });
  assert("error" in cleanSecret("webhook:team", "https://example.com/api/webhooks/1/2"), "a webhook goes only to discord.com");
  assertEquals(cleanSecret("webhook:team", HOOK), { value: HOOK, warning: null });
  // v12.50: a Telegram token the courier would refuse is refused here, in its words (telegramTokenProblem).
  const tg = cleanSecret("telegram_bot_token", "hello");
  assert("error" in tg && /bot token/.test(tg.error), JSON.stringify(tg));
  // Shapes it would accept but that look wrong: asked about, not refused.
  assertEquals(cleanSecret("telegram_bot_token", "123456789:AAEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrI"), { value: "123456789:AAEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrI", warning: null });
  const gm = cleanSecret("email_password", "MyNormalPassword1!");
  assert("value" in gm && gm.warning && /app password/.test(gm.warning), JSON.stringify(gm));
  // The words never quote what was typed.
  for (const v of ["secretvalue-xyz with space", "PASTE-secretvalue-xyz"]) {
    const r = cleanSecret("gotify_token", v);
    assert("error" in r && !r.error.includes("secretvalue"), JSON.stringify(r));
  }
});

Deno.test("setup v12.50: the edit is the smallest that works, verified, and never the same-named key elsewhere", () => {
  const out = withSecret(FILE, ["discord_bot_token"], BOT)!;
  assert(out, "edited");
  assertEquals(out, FILE.replace("\"discord_bot_token\": \"PASTE-THE-DISCORD-BOT-TOKEN\"", `"discord_bot_token": "${BOT}"`), "only the top-level line changed, the rest byte for byte");
  assert(out.includes("\"discord_bot_token\": \"not this one\""), "the key of the same name inside routes is left alone");
  const hook = withSecret(FILE, ["discord_webhooks", "team"], HOOK)!;
  assertEquals(hook, FILE.replace("PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-TEAM", HOOK));
  // A key that has no line yet is added the way the courier adds its placeholders.
  const tg = withSecret(FILE, ["telegram_bot_token"], "123:abc")!;
  assertEquals(JSON.parse(tg).telegram_bot_token, "123:abc");
  assertEquals({ ...JSON.parse(tg), telegram_bot_token: undefined }, { ...JSON.parse(FILE), telegram_bot_token: undefined }, "nothing else moved");
  const second = withSecret(FILE, ["discord_webhooks", "me"], HOOK)!;
  assertEquals(JSON.parse(second).discord_webhooks, { me: HOOK, team: "PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-TEAM" });
  const fresh = withSecret("{\n  \"gotify_url\": \"http://x\"\n}\n", ["discord_webhooks", "me"], HOOK)!;
  assertEquals(JSON.parse(fresh), { gotify_url: "http://x", discord_webhooks: { me: HOOK } });
  // A value that needs escaping is written as JSON, and a CRLF file keeps its line endings.
  const odd = withSecret(FILE.replace(/\n/g, "\r\n"), ["gotify_token"], "a\"b\\c")!;
  assertEquals(JSON.parse(odd).gotify_token, "a\"b\\c");
  assert(!/[^\r]\n/.test(odd), "every line break is still CRLF");
  // Never a file that does not parse, or a section that is not an object.
  assertEquals(withSecret("{ \"gotify_token\": \"x\", }", ["gotify_token"], "y"), null);
  assertEquals(withSecret("{ \"discord_webhooks\": [] }", ["discord_webhooks", "me"], HOOK), null);
  // A key written twice: JSON keeps the last, and the edit is the one that changes what is read.
  const twice = withSecret("{\n  \"gotify_token\": \"old1\",\n  \"gotify_token\": \"old2\"\n}\n", ["gotify_token"], "new")!;
  assertEquals(JSON.parse(twice).gotify_token, "new");
});

Deno.test("setup v12.50: saving writes only courier.json, through a temp file, and a broken file is named by line and never touched", () => {
  const dir = Deno.makeTempDirSync({ prefix: "zz_setup1250_" });
  try {
    const cfg = dir + "/courier.json";
    Deno.writeTextFileSync(cfg, FILE);
    assertEquals(saveSecret(cfg, "discord_bot_token", BOT), { ok: true });
    assertEquals(JSON.parse(Deno.readTextFileSync(cfg)).discord_bot_token, BOT);
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), ["courier.json"], "no temp file left, nothing else written");
    assert("error" in saveSecret(cfg, "gotify_url", "x"), "a field the window does not set");
    const broken = "{\n  \"gotify_token\": \"x\"\n  \"alerts\": \"y\"\n}\n";
    Deno.writeTextFileSync(cfg, broken);
    const r = saveSecret(cfg, "gotify_token", "secretvalue-xyz");
    assert("error" in r && /line 3/.test(r.error) && !r.error.includes("secretvalue"), JSON.stringify(r));
    assertEquals(Deno.readTextFileSync(cfg), broken, "left exactly as it was");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("setup v12.50: typing shows stars only; Backspace, a line break sent as CR LF, Esc, Ctrl+C and arrow keys are what a person means", async () => {
  const run = async (chunks: string[], times = 1) => {
    const queue = chunks.map((c) => new TextEncoder().encode(c));
    const keys = keyReader(() => Promise.resolve(queue.shift() ?? null));
    const shown: string[] = [];
    const lines: (string | null)[] = [];
    for (let i = 0; i < times; i++) lines.push(await readHidden(keys, (s) => { shown.push(s); return Promise.resolve(); }));
    return { lines, shown: shown.join("") };
  };
  const a = await run(["secretvalue-xyz\r\n"]);
  assertEquals(a.lines, ["secretvalue-xyz"]);
  assert(!a.shown.includes("secret") && a.shown === "*".repeat(15) + "\r\n", JSON.stringify(a.shown));
  assertEquals((await run(["abcx\x7f", "d\r"])).lines, ["abcd"], "Backspace takes one back");
  assertEquals((await run(["abc\x03"])).lines, [null], "Ctrl+C cancels");
  assertEquals((await run(["abc", "\x1b"])).lines, [null], "a lone Esc cancels");
  assertEquals((await run(["ab\x1b[Dc\r"])).lines, ["abc"], "an arrow key is skipped, not typed");
  // A paste ending in CR LF, then an answer typed ahead in the same read: one line each, nothing lost.
  assertEquals((await run(["token-one\r\ny\r\n"], 2)).lines, ["token-one", "y"]);
  assertEquals((await run([])).lines, [null], "nothing at all");
});

Deno.test("setup v12.75 (addendum g5-N5): the Gotify token's next step names the Courier button that is there now, not the Courier row that went in v12.62", () => {
  const words = fieldWords("gotify_token").after;
  assert(!/Courier row|on its row/i.test(words), "no row: " + words);
  // The same words the rest of the courier and the page use for the button (courier.ts, prompit_ui_workspace.js).
  assert(/press Courier in (PROMPIT's )?DEPLOY, then (start|restart)/i.test(words), "names the Courier button and what to press in its window: " + words);
  assert(words.includes("start") && words.includes("restart"), "VALIDITY: both buttons it may show: " + words);
  for (const f of ["discord_bot_token", "telegram_bot_token", "email_password", "webhook:team"]) assert(!/row/i.test(fieldWords(f).after), f + " says nothing of a row");
});
