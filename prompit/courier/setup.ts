/* PROMPIT courier — the entry window (v12.50): one secret typed into a window of the courier's own,
 * never pasted into courier.json by hand. The operator, 9 October 2026: "input the necessary details for
 * the courier in a text box field rather than manually pasting it in the file itself, that will not
 * change or lower anything".
 *
 * DEPLOY opens this window with the field's NAME and nothing else. What is typed goes from this
 * window's own keyboard into courier.json beside it, so it never passes through PROMPIT's page, its
 * server or its logs: the same path as typing it into Notepad, without a quote or a comma to get
 * wrong. Run with this folder and nothing else:
 *
 *   deno run --no-prompt --allow-read=<this folder> --allow-write=<this folder> setup.ts <field>
 *
 * No network, no environment, no other folder. The value is never printed, logged or written
 * anywhere but its line in courier.json; what is typed shows as stars.
 *
 * The edit is the courier's own kind (withWebhookPlaceholders, withBotTokenPlaceholder): the smallest
 * that works, the rest of the file kept byte for byte, and VERIFIED: the result must parse to exactly
 * the old file with that one value set, or nothing is written. A file that does not parse is never
 * touched; the window names its line, never its text.
 */

import { botTokenProblem, DISCORD_NAME_RE, DISCORD_WEBHOOK_RE } from "./discord.ts";
import { configProblem, courierHere } from "./courier.ts";
import { telegramTokenProblem } from "./telegram.ts";
import { slackTokenProblem } from "./slack.ts";

/** The secrets this window may set, by courier.json key. PROMPIT's DEPLOY accepts exactly these
 *  (COURIER_SECRET_FIELDS in prompit_deploy.ts; a test holds the two lists equal), plus
 *  `webhook:<nickname>` for a Discord destination. */
export const SECRET_FIELDS = ["gotify_token", "discord_bot_token", "telegram_bot_token", "email_password", "slack_bot_token"];

/** A Discord destination's webhook address, by nickname: discord_webhooks.<nickname>. */
export const WEBHOOK_FIELD = "webhook:";

/** Where a field lives in courier.json, or null for a field this window does not set. */
export function fieldPath(field: string): [string] | [string, string] | null {
  if (SECRET_FIELDS.includes(field)) return [field];
  if (field.startsWith(WEBHOOK_FIELD)) {
    const name = field.slice(WEBHOOK_FIELD.length);
    return DISCORD_NAME_RE.test(name) ? ["discord_webhooks", name] : null;
  }
  return null;
}

/** What the window calls each field, and what happens once it is saved. */
export function fieldWords(field: string): { what: string; after: string } {
  const reread = "The courier reads it within 15 seconds; then press ↻ re-check in PROMPIT to see it tick.";
  // v12.75 (review g5 N5): this said "the Courier row", which went in v12.62 (DEPLOY has a Courier button now). It names what is
  // there, in the words the page and courier.ts use: press Courier in DEPLOY, then start or restart in its window.
  if (field === "gotify_token") return { what: "the Gotify application token", after: "The courier reads this token when it starts: now press Courier in PROMPIT's DEPLOY, then start (or restart)." };
  if (field === "discord_bot_token") return { what: "the Discord bot token", after: reread };
  if (field === "telegram_bot_token") return { what: "the Telegram bot token", after: reread };
  if (field === "slack_bot_token") return { what: "the Slack Bot User OAuth Token (xoxb-…)", after: reread };
  if (field === "email_password") return { what: "the Gmail app password (16 letters)", after: reread };
  return { what: `the Discord webhook address for ${field.slice(WEBHOOK_FIELD.length)}`, after: reread };
}

/** The value as it is meant, or why it cannot be used. Fixed words that quote nothing of it. Only what
 *  the courier itself would refuse is refused (its own bot-token and webhook rules); a shape it would
 *  accept but that looks wrong is a warning, asked about before saving. */
export function cleanSecret(field: string, typed: string): { value: string; warning: string | null } | { error: string } {
  let v = typed.trim();
  // A value copied with its quotes, as it reads in the file.
  if (v.length >= 2 && v.startsWith("\"") && v.endsWith("\"")) v = v.slice(1, -1).trim();
  // Google shows an app password in four groups of four.
  if (field === "email_password") v = v.replace(/\s+/g, "");
  if (!v) return { error: "nothing was typed" };
  if (/^PASTE-/i.test(v)) return { error: "that is the placeholder text, not the secret" };
  if (v.length > 400) return { error: "that is far longer than any of these secrets: something else was pasted with it" };
  if (!/^[\x21-\x7e]+$/.test(v)) return { error: "there is a space, a line break or a character a secret never holds inside it" };
  if (field === "discord_bot_token") {
    const why = botTokenProblem(v);
    return why ? { error: why } : { value: v, warning: null };
  }
  if (field.startsWith(WEBHOOK_FIELD)) {
    return DISCORD_WEBHOOK_RE.test(v) ? { value: v, warning: null } : { error: "it is not a Discord webhook address (https://discord.com/api/webhooks/…): in Discord copy it with Copy Webhook URL" };
  }
  if (field === "telegram_bot_token") {
    const why = telegramTokenProblem(v);
    return why ? { error: why } : { value: v, warning: null };
  }
  if (field === "slack_bot_token") {
    const why = slackTokenProblem(v);
    return why ? { error: why } : { value: v, warning: null };
  }
  if (field === "email_password" && !/^[A-Za-z]{16}$/.test(v)) {
    return { value: v, warning: "it does not look like a Gmail app password (16 letters). Your normal Gmail password does not work here" };
  }
  if (field === "gotify_token" && !/^[A-Za-z0-9._-]{8,}$/.test(v)) {
    return { value: v, warning: "it does not look like a Gotify application token" };
  }
  return { value: v, warning: null };
}

/** Key order and spacing aside, the same JSON value: for checking an edit (courier.ts's own rule). */
function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** courier.json's text with one value set, or null when it does not parse or the edit cannot be made
 *  safely. Each candidate edit is tried and kept only if it parses to exactly the old file with that
 *  value set, so a key of the same name elsewhere in the file is never the one changed. */
export function withSecret(text: string, path: [string] | [string, string], value: string): string | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  let want: Record<string, unknown>;
  if (path.length === 1) want = { ...obj, [path[0]]: value };
  else {
    const sec = obj[path[0]];
    if (sec !== undefined && (!sec || typeof sec !== "object" || Array.isArray(sec))) return null;
    want = { ...obj, [path[0]]: { ...((sec ?? {}) as Record<string, unknown>), [path[1]]: value } };
  }
  const goal = canonicalJson(want);
  const lit = JSON.stringify(value);
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const tries: string[] = [];
  // 1. A line that is already there (the courier's PASTE-… placeholder, or an older value): its value replaced.
  const key = path[path.length - 1];
  const re = new RegExp(`(${escapeRe(JSON.stringify(key))}\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|null|true|false|-?\\d[\\d.eE+-]*)`, "g");
  for (const m of text.matchAll(re)) tries.push(text.slice(0, m.index + m[1].length) + lit + text.slice(m.index + m[0].length));
  // 2. No line yet: added, as the courier adds its placeholders.
  const lastSetting = (line: string): string | null => {
    const end = text.lastIndexOf("}");
    if (end < 0) return null;
    let k = end - 1;
    while (k >= 0 && /\s/.test(text[k])) k--;
    if (k < 0) return null;
    return text.slice(0, k + 1) + (text[k] === "{" ? "" : ",") + nl + line + nl + text.slice(end);
  };
  if (path.length === 1) {
    const t = lastSetting(`  ${JSON.stringify(path[0])}: ${lit}`);
    if (t !== null) tries.push(t);
  } else if (obj[path[0]] === undefined) {
    const t = lastSetting(`  ${JSON.stringify(path[0])}: {${nl}    ${JSON.stringify(path[1])}: ${lit}${nl}  }`);
    if (t !== null) tries.push(t);
  } else {
    const m = new RegExp(`${escapeRe(JSON.stringify(path[0]))}\\s*:\\s*\\{`).exec(text);
    if (m) {
      const at = m.index + m[0].length;
      let k = at;
      while (k < text.length && /\s/.test(text[k])) k++;
      tries.push(text.slice(0, at) + nl + `    ${JSON.stringify(path[1])}: ${lit}` + (text[k] === "}" ? nl + "  " : ",") + text.slice(at));
    }
  }
  for (const t of tries) {
    try { if (canonicalJson(JSON.parse(t)) === goal) return t; } catch { /* not this one */ }
  }
  return null;
}

/** Write one value into courier.json, or say why not. Re-read just before replacing (a file that
 *  changed while the person typed is left alone), then a temp file and a rename, as the courier
 *  writes it. The words quote nothing of the file or the value. */
export function saveSecret(cfgPath: string, field: string, value: string): { ok: true } | { error: string } {
  const path = fieldPath(field);
  if (!path) return { error: `this window does not set "${field}"` };
  let text: string;
  try { text = Deno.readTextFileSync(cfgPath); }
  catch (e) { return { error: configProblem(null, e) }; }
  try { JSON.parse(text); } catch (e) { return { error: configProblem(text, e) + " Fix that in courier.json first (open courier.json in PROMPIT's DEPLOY), then open this window again." }; }
  const next = withSecret(text, path, value);
  if (next === null) return { error: "courier.json could not be changed safely here: open courier.json in PROMPIT's DEPLOY and paste it there instead" };
  const tmp = cfgPath + "." + crypto.randomUUID().slice(0, 8) + ".tmp";
  try {
    if (Deno.readTextFileSync(cfgPath) !== text) return { error: "courier.json changed while you were typing: open this window again" };
    Deno.writeTextFileSync(tmp, next, { mode: 0o600 });
    Deno.renameSync(tmp, cfgPath);
    return { ok: true };
  } catch (e) {
    try { Deno.removeSync(tmp); } catch { /* not made */ }
    return { error: `courier.json could not be written (${e instanceof Error ? e.name : "error"})` };
  }
}

/** The keyboard, a byte at a time, keeping what one read brought beyond the line being read (a paste
 *  that ends in a line break, a reply typed ahead). `buffered` says whether more has already arrived. */
export function keyReader(read: () => Promise<Uint8Array | null>): { next: () => Promise<number | null>; peek: () => number | null; buffered: () => boolean } {
  const pending: number[] = [];
  return {
    next: async () => {
      while (!pending.length) {
        const chunk = await read();
        if (chunk === null) return null;
        pending.push(...chunk);
      }
      return pending.shift() ?? null;
    },
    peek: () => pending.length ? pending[0] : null,
    buffered: () => pending.length > 0,
  };
}

/** One line typed with the characters shown as stars. Enter ends the line, Backspace takes a character
 *  back, Ctrl+C or a lone Esc cancels (null); an arrow or other key that sends an escape sequence is
 *  skipped. The bytes typed never reach `write`, only a star for each. */
export async function readHidden(keys: ReturnType<typeof keyReader>, write: (s: string) => Promise<void>): Promise<string | null> {
  const got: number[] = [];
  for (;;) {
    const b = await keys.next();
    if (b === null) return got.length ? String.fromCharCode(...got) : null;
    if (b === 3) { await write("\r\n"); return null; }
    if (b === 27) {
      // A lone Esc cancels; an escape sequence (an arrow key: ESC [ A) arrives in one read, and is skipped to its last letter.
      if (!keys.buffered()) { await write("\r\n"); return null; }
      for (let c = await keys.next(); c !== null && !/[A-Za-z~]/.test(String.fromCharCode(c)) && keys.buffered(); c = await keys.next()) { /* skipped */ }
      continue;
    }
    if (b === 13 || b === 10) {
      // A line break sent as CR LF counts once.
      if (b === 13 && keys.peek() === 10) await keys.next();
      await write("\r\n");
      return String.fromCharCode(...got);
    }
    if (b === 8 || b === 127) { if (got.length) { got.pop(); await write("\b \b"); } continue; }
    if (b >= 32 && b < 127) { got.push(b); await write("*"); }
  }
}

async function main(): Promise<void> {
  const enc = new TextEncoder();
  const out = async (s: string) => { await Deno.stdout.write(enc.encode(s)); };
  const field = Deno.args[0] ?? "";
  const buf = new Uint8Array(512);
  const keys = keyReader(async () => { const n = await Deno.stdin.read(buf); return n === null ? null : buf.slice(0, n); });
  const close = async () => {
    await out("\r\nPress Enter to close this window.");
    try { Deno.stdin.setRaw(false); } catch { /* not a terminal */ }
    // A fresh read, so a line break left over from the paste does not close it before it is read.
    await Deno.stdin.read(new Uint8Array(64)).catch(() => null);
  };
  if (!fieldPath(field)) {
    await out(`PROMPIT courier: this window sets ${SECRET_FIELDS.join(", ")} or a webhook, and was asked for "${field}".\r\n`);
    await close();
    Deno.exit(2);
  }
  const words = fieldWords(field);
  const cfgPath = courierHere(import.meta.url) + "courier.json";
  await out(`PROMPIT courier: enter ${words.what}\r\n\r\n`);
  await out("It goes into courier.json in this folder and nowhere else: PROMPIT never sees it.\r\n");
  let raw = false;
  try { Deno.stdin.setRaw(true); raw = true; } catch { /* not a terminal: the line is read as typed */ }
  await out(raw ? "Paste it here and press Enter. What you type shows as stars; Esc cancels.\r\n> "
    : "Paste it here and press Enter. This window cannot hide what is typed.\r\n> ");
  let typed: string | null;
  try { typed = await readHidden(keys, raw ? out : async () => {}); }
  finally { if (raw) { try { Deno.stdin.setRaw(false); } catch { /* restored */ } } }
  if (typed === null) { await out("Cancelled: nothing was changed.\r\n"); await close(); return; }
  const c = cleanSecret(field, typed);
  typed = null;
  if ("error" in c) { await out(`Not saved: ${c.error}.\r\n`); await close(); return; }
  if (c.warning) {
    await out(`Careful: ${c.warning}.\r\nSave it anyway? Type y and press Enter; anything else cancels.\r\n> `);
    // Read as typed (the console shows it): a y is no secret.
    const yes = await readHidden(keys, async () => {}).catch(() => null);
    if ((yes ?? "").trim().toLowerCase() !== "y") { await out("Cancelled: nothing was changed.\r\n"); await close(); return; }
  }
  const r = saveSecret(cfgPath, field, c.value);
  await out("ok" in r
    ? `Saved. ${words.after}\r\nSecurity tip: clear your clipboard (and Windows Clipboard History, Win+V) so the secret does not stay copied.\r\n`
    : `Not saved: ${r.error}\r\n`);
  await close();
}

if (import.meta.main) main().catch(async (e) => {
  // Never the value: only what kind of failure it was.
  await Deno.stdout.write(new TextEncoder().encode(`\r\nPROMPIT courier: the window stopped (${e instanceof Error ? e.name : "error"}). Nothing was changed.\r\n`));
  Deno.exit(1);
});
