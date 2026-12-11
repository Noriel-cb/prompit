// Images through the connectors (v12.53): offline like every courier test. Discord's CDN, Telegram's file host and Gmail
// are injected stand-ins; nothing here reaches a network. Each test opens with what it believes it measures (VALIDITY)
// where a silent no-op could read as a pass.
import {
  imageKind, imageName, readCapped, fetchImage, takeImages, discordImageUrl, discordCandidates, telegramImageRef, frozenImage, approvedImage, namesImage,
  base64Bytes, base64Lines, sha256Hex, imageVerdict,
  IMAGE_MAX_BYTES, IMAGES_PER_MESSAGE, IMAGES_PER_DAY, OUTBOX_IMAGES_DIR, DISCORD_IMAGE_HOST, TELEGRAM_FILE_PATH_RE,
  type ImageFetch, type FrozenFile,
} from "./images.ts";
import {
  readChannel, deliverDiscord, discordStatus, parseConnectorsFile, freshReadState, freshDiscordDay, snowflakeAt, SUPPRESS_EMBEDS,
  type ConnectorsFile, type DiscordBotCall, type DiscordDestination, type DiscordRead, type DiscordUpload, type DiscordPost,
} from "./discord.ts";
import { telegramPass, parseTelegramSettings, TELEGRAM_IN_DIR, TELEGRAM_CAPTION_TEXT_MAX, type TelegramAnswer, type TelegramCall, type TelegramSettings, type TelegramUpload } from "./telegram.ts";
import { emailPass, parseEmailSettings, buildMail, messageText, parseMail, freshEmailState, EMAIL_IN_DIR, EMAIL_RAW_MAX, type EmailIO, type EmailSettings, type EmailState } from "./email.ts";
import { SUPPORT_IN_DIR } from "./discord.ts";
import { deliverOutbox, parseApproved } from "./outbox.ts";

function assert(c: unknown, msg = "assertion failed"): asserts c { if (!c) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown, msg = ""): void {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
const te = new TextEncoder();
function tmp(): string { return Deno.makeTempDirSync({ prefix: "courier1253_" }).replace(/\\/g, "/") + "/"; }
function ls(d: string): string[] { try { return [...Deno.readDirSync(d)].map((e) => e.name).sort(); } catch { return []; } }
function readJson(p: string): Record<string, unknown> { return JSON.parse(Deno.readTextFileSync(p)); }
function exists(p: string): boolean { try { Deno.lstatSync(p); return true; } catch { return false; } }
const all = () => true;

/** Bytes that open as each type does, padded to `n` with a counting pattern (so two of different sizes differ). */
const HEAD = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpg: [0xff, 0xd8, 0xff, 0xe0],
  gif: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
  webp: [0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50],
};
// Re-aimed (the media plan's Wave 3, 3B: the courier walks a picture's parts to take its hidden ones off before it sends
// it, and refuses one whose parts do not walk): each kind's parts, whole, with the counting pattern as its picture data
// (never decoded), still exactly `n` bytes (under 64, its first bytes only), so a picture with nothing hidden goes byte for byte as it was.
function pic(kind: keyof typeof HEAD, n = 64): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 7 + n) & 0x7f;
  b.set(HEAD[kind]);
  if (n < 64) return b;   // too short to hold its parts: its first bytes only, as before
  const be32 = (at: number, v: number) => { b[at] = v >>> 24; b[at + 1] = (v >>> 16) & 0xff; b[at + 2] = (v >>> 8) & 0xff; b[at + 3] = v & 0xff; };
  const le32 = (at: number, v: number) => { b[at] = v & 0xff; b[at + 1] = (v >>> 8) & 0xff; b[at + 2] = (v >>> 16) & 0xff; b[at + 3] = v >>> 24; };
  if (kind === "png") {
    // IHDR (8x8), one IDAT holding the rest, IEND.
    be32(8, 13); b.set(te.encode("IHDR"), 12); be32(16, 8); be32(20, 8); b.set([8, 2, 0, 0, 0], 24);
    be32(33, n - 33 - 12 - 12); b.set(te.encode("IDAT"), 37);
    be32(n - 12, 0); b.set(te.encode("IEND"), n - 8);
  } else if (kind === "jpg") {
    // APP0 JFIF (16), SOF0 8x8 one component (11), SOS (8), coded data (no 0xFF in it), EOI.
    b.set([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0], 2);
    b.set([0xff, 0xc0, 0, 11, 8, 0, 8, 0, 8, 1, 1, 0x11, 0], 20);
    b.set([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0], 33);
    b.set([0xff, 0xd9], n - 2);
  } else if (kind === "gif") {
    // An 8x8 screen with no colour table, one frame with a local one, its data in sub-blocks, the trailer.
    b.set([8, 0, 8, 0, 0, 0, 0], 6);
    b.set([0x2c, 0, 0, 0, 0, 8, 0, 8, 0, 0], 13);
    let at = 23;
    b[at++] = 2;
    for (;;) {
      const left = n - 1 - at - 1;
      if (left <= 0) break;
      const k = Math.min(255, left - 1);
      if (k <= 0) { b[at++] = 0; break; }
      b[at] = k; at += 1 + k;
    }
    while (at < n - 1) b[at++] = 0;
    b[n - 1] = 0x3b;
  } else {
    // RIFF around one lossless picture chunk of 8x8 holding the rest (an odd length's pad byte left off at the end, as
    // some writers do).
    le32(4, n - 8);
    b.set(te.encode("VP8L"), 12);
    le32(16, n - 20);
    b.set([0x2f, 7, 0xc0, 1, 0], 20);
  }
  return b;
}
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const answer = (bytes: Uint8Array, status = 200, headers: Record<string, string> = {}) => new Response(bytes as BodyInit, { status, headers });

Deno.test("images v12.53: a file is what its first bytes say, never its name: PNG, JPEG, GIF and WebP, and nothing else", () => {
  assertEquals([imageKind(pic("png")), imageKind(pic("jpg")), imageKind(pic("gif")), imageKind(pic("webp"))], ["png", "jpg", "gif", "webp"]);
  for (const [what, b] of [
    ["an SVG", te.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ["HTML", te.encode("<!doctype html><img src=x>")],
    ["a script", te.encode("#!/bin/sh\nrm -rf ~\n")],
    ["a Windows program", Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0, 0, 0, 4, 0, 0, 0])],
    ["a PDF", te.encode("%PDF-1.7\n")],
    ["a zip", Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0])],
    ["a PNG cut short", Uint8Array.from(HEAD.png.slice(0, 7))],
    ["a RIFF that is not WebP (a WAV)", te.encode("RIFF\x10\x00\x00\x00WAVEfmt ")],
    ["nothing", new Uint8Array(0)],
  ] as [string, Uint8Array][]) assertEquals(imageKind(b), null, what);
  assertEquals(imageVerdict(new Uint8Array(0)), { error: "it is empty" });
  assert("error" in imageVerdict(pic("png", IMAGE_MAX_BYTES + 1)), "one byte past the size is not taken");
  assertEquals(imageVerdict(pic("png", IMAGE_MAX_BYTES)), { ext: "png" }, "VALIDITY: exactly the size is");
  assertEquals(imageName("123", 2, "jpg"), "123-2.jpg");
  assertEquals([IMAGE_MAX_BYTES, IMAGES_PER_MESSAGE, IMAGES_PER_DAY], [4 * 1024 * 1024, 4, 40]);
});

Deno.test("images v12.53: a download stops at the size cap whatever was declared, follows no redirect, and its error names no address", async () => {
  const URL_ = "https://cdn.discordapp.com/attachments/1/2/secret-name.png?ex=1&is=2&hm=deadbeef";
  // The bytes, under the cap.
  let seen: RequestInit | null = null;
  const ok = await fetchImage(URL_, (_u, init) => { seen = init; return Promise.resolve(answer(pic("png", 500))); });
  assert("bytes" in ok && ok.bytes.length === 500, "VALIDITY: a small image comes through");
  assertEquals([(seen as unknown as RequestInit).redirect, (seen as unknown as RequestInit).method], ["error", "GET"], "a redirect is an error, never followed");
  // Declared larger than the cap: refused from the header, the body never read.
  let pulled = 0;
  const big = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(65536)); } });
  const declared = await fetchImage(URL_, () => Promise.resolve(new Response(big, { status: 200, headers: { "content-length": String(IMAGE_MAX_BYTES + 1) } })));
  assert("error" in declared && /larger than 4\.0 MB/.test(declared.error), JSON.stringify(declared));
  assert(pulled <= 1, `the body was not read (${pulled} chunks pulled)`);
  // Declared small (or not at all) and longer in truth: cut at the cap, the rest never read.
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(c) { sent += 65536; c.enqueue(new Uint8Array(65536)); } });
  const lied = await fetchImage(URL_, () => Promise.resolve(new Response(endless, { status: 200 })));
  assert("error" in lied && /larger than 4\.0 MB/.test(lied.error), JSON.stringify(lied));
  assert(sent <= IMAGE_MAX_BYTES + 4 * 65536, `it stopped near the cap (${sent} bytes were asked for)`);
  // readCapped itself: exactly the cap is read, one more byte is not.
  assertEquals((await readCapped(answer(new Uint8Array(1000)), 1000))!.length, 1000);
  assertEquals(await readCapped(answer(new Uint8Array(1001)), 1000), null);
  // Every failure in fixed words: no address, no signature, no token.
  for (const fail of [
    () => Promise.resolve(answer(new Uint8Array(0), 404)),
    () => Promise.resolve(answer(new Uint8Array(0), 302, { location: "https://evil.example/x" })),
    () => Promise.reject(new TypeError(`error sending request for url (${URL_}): dns error`)),
    () => Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })),
  ] as ImageFetch[]) {
    const r = await fetchImage(URL_, fail);
    assert("error" in r, "a failure is a failure");
    assert(!/:\/\/|secret-name|deadbeef|cdn\.discord/.test(r.error), "no address in: " + r.error);
  }
});

Deno.test("images v12.53: a message's images are named by the courier, four at most, within the day's count, and one that cannot be taken is a note", async () => {
  const dir = tmp();
  try {
    let fetched = 0;
    const cand = (b: Uint8Array, declared?: number) => ({ get: () => { fetched++; return Promise.resolve({ bytes: b }); }, ...(declared !== undefined ? { declared } : {}) });
    const r = await takeImages(dir + "in", "777", [cand(pic("png")), cand(te.encode("not an image")), cand(pic("jpg")), cand(pic("gif")), cand(pic("webp")), cand(pic("png", 99))], 0);
    assertEquals(r.images, ["777-1.png", "777-3.jpg", "777-4.gif"], "named <message>-<place>.<what it is>; the place is its place in the message");
    assertEquals(r.taken, 3);
    assertEquals(ls(dir + "in"), ["777-1.png", "777-3.jpg", "777-4.gif"], "exactly those files, and no temp file left");
    assert(r.notes.some((n) => /^image 2 not taken: it is not a PNG, JPEG, GIF or WebP image$/.test(n)), JSON.stringify(r.notes));
    assert(r.notes.some((n) => /^2 more not taken: at most 4 images a message$/.test(n)), JSON.stringify(r.notes));
    assertEquals(fetched, 4, "the fifth and sixth were never fetched");
    assert(same(Deno.readFileSync(dir + "in/777-3.jpg"), pic("jpg")), "the bytes as they came");
    // Declared too large: not fetched at all.
    fetched = 0;
    const big = await takeImages(dir + "in", "778", [cand(pic("png"), IMAGE_MAX_BYTES + 1)], 0);
    assertEquals([big.images, fetched], [[], 0]);
    assert(/image 1 not taken: it is larger than 4\.0 MB/.test(big.notes[0]), big.notes[0]);
    // The day's count: what is left of it, then a note.
    const day = await takeImages(dir + "in", "779", [cand(pic("png")), cand(pic("png")), cand(pic("png"))], IMAGES_PER_DAY - 1);
    assertEquals([day.images, day.taken], [["779-1.png"], 1]);
    assert(/image 2 and any after it not taken: today's limit of 40 images is reached/.test(day.notes[0]), day.notes[0]);
    // The same message again (a pass that died before the message's own file was written): nothing counted twice.
    const again = await takeImages(dir + "in", "777", [cand(pic("png"))], 0);
    assertEquals([again.images, again.taken], [["777-1.png"], 0], "there already: named, not counted again");
    // A download that throws is a note, never an exception.
    const thrown = await takeImages(dir + "in", "780", [{ get: () => Promise.reject(new Error("boom https://x/y?token=abc")) }], 0);
    assertEquals([thrown.images, thrown.notes], [[], ["image 1 not taken: it could not be downloaded"]]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("images v12.53: only an address Discord's own answer gave, on Discord's CDN, is ever fetched", () => {
  const good = "https://cdn.discordapp.com/attachments/123/456/shot.png?ex=6a&is=6b&hm=abc";
  assertEquals(discordImageUrl(good), good);
  assertEquals(DISCORD_IMAGE_HOST, "cdn.discordapp.com");
  for (const bad of [
    "http://cdn.discordapp.com/attachments/1/2/a.png",
    "https://cdn.discordapp.com.evil.example/attachments/1/2/a.png",
    "https://evil.example/attachments/1/2/a.png?x=cdn.discordapp.com",
    "https://user:pass@cdn.discordapp.com/attachments/1/2/a.png",
    "https://cdn.discordapp.com:8443/attachments/1/2/a.png",
    "https://cdn.discordapp.com/avatars/1/2.png",
    "https://media.discordapp.net/attachments/1/2/a.png",
    "https://discord.com/api/webhooks/1/secret",
    "file:///C:/Windows/win.ini",
    "https://cdn.discordapp.com/attachments/" + "a".repeat(1000),
    "", null, 5, {},
  ]) assertEquals(discordImageUrl(bad), null, String(bad).slice(0, 70));
  // An attachment without a usable address is no candidate; `size` is what Discord declared.
  const c = discordCandidates([{ url: good, size: 1234 }, { url: "https://evil.example/a.png", size: 5 }, null, "x", { size: 9 }]);
  assertEquals([c.length, c[0].declared], [1, 1234]);
});

Deno.test("images v12.53: a Telegram photo is its largest size within the cap; a file only when its sender marked it an image", () => {
  const photo = [{ file_id: "small_1", file_size: 1_000 }, { file_id: "mid_2", file_size: 90_000 }, { file_id: "big_3", file_size: 900_000 }];
  assertEquals(telegramImageRef({ photo }), { file_id: "big_3", declared: 900_000 });
  assertEquals(telegramImageRef({ photo: [...photo, { file_id: "huge_4", file_size: IMAGE_MAX_BYTES + 1 }] }), { file_id: "big_3", declared: 900_000 }, "the largest that fits");
  assertEquals(telegramImageRef({ document: { file_id: "doc_1", mime_type: "image/png", file_size: 77 } }), { file_id: "doc_1", declared: 77 });
  for (const m of [
    { document: { file_id: "doc_2", mime_type: "application/pdf" } },
    { document: { file_id: "doc_3", mime_type: "image/svg+xml" } },
    { document: { file_id: "../../etc/passwd", mime_type: "image/png" } },
    { photo: [{ file_id: "has space" }] },
    { video: { file_id: "v_1" } }, { text: "hello" }, {},
  ]) assertEquals(telegramImageRef(m), null, JSON.stringify(m));
  // The path Telegram answers goes into an address that holds the token: only its plain form.
  for (const p of ["photos/file_7.jpg", "documents/file_12.png", "file_1"]) assert(TELEGRAM_FILE_PATH_RE.test(p), p);
  for (const p of ["/etc/passwd", "photos/../../x", "a b", "x?y=1", "x#y", "", "é.jpg", "http://x/y"]) assert(!TELEGRAM_FILE_PATH_RE.test(p) || p.includes(".."), "must not be used: " + p);
});

Deno.test("images v12.53: the courier sends only the image PROMPIT froze for the approval: by its hash, from its own folder, and only while it is still that image", async () => {
  const dir = tmp();
  try {
    const bytes = pic("png", 300);
    const sha = await sha256Hex(bytes);
    Deno.mkdirSync(dir + OUTBOX_IMAGES_DIR, { recursive: true });
    Deno.writeFileSync(`${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`, bytes);
    const got = await frozenImage(dir, sha, "png");
    assert("bytes" in got && same(got.bytes, bytes) && got.name === "image.png", "VALIDITY: the frozen image is found, with or without the folder's last slash");
    assert("bytes" in await frozenImage(dir.replace(/\/$/, ""), sha, "png"));
    // Nothing a model wrote decides which file is read: a hash and a type, never a path.
    for (const [s, e] of [["../../courier", "json"], [sha, "json"], [sha.toUpperCase(), "png"], [sha.slice(1), "png"], [`../${sha}`, "png"], [sha, "../png"], [5, "png"], [sha, undefined]] as [unknown, unknown][]) {
      const r = await frozenImage(dir, s, e);
      assert("error" in r && /not named the way PROMPIT names one/.test(r.error), JSON.stringify([s, e, r]));
    }
    // Not there; changed since; a type that is not what the bytes are.
    assert(/is not there/.test((await frozenImage(dir, "0".repeat(64), "png") as { error: string }).error));
    Deno.writeFileSync(`${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`, pic("png", 301));
    assert(/not the one that was approved/.test((await frozenImage(dir, sha, "png") as { error: string }).error), "a frozen file that changed is not sent");
    const jpg = pic("jpg", 200), jsha = await sha256Hex(jpg);
    Deno.writeFileSync(`${dir}${OUTBOX_IMAGES_DIR}/${jsha}.png`, jpg);
    assert(/not the type its name says/.test((await frozenImage(dir, jsha, "png") as { error: string }).error));
    // A link where the frozen file should be is not read, whatever it points to (a symlink to a file with exactly the
    // approved bytes; making one on Windows needs a privilege, so this leg runs off Windows only).
    if (Deno.build.os !== "windows") {
      const real = pic("png", 310), rsha = await sha256Hex(real);
      Deno.writeFileSync(`${dir}elsewhere.png`, real);
      Deno.symlinkSync(`${dir}elsewhere.png`, `${dir}${OUTBOX_IMAGES_DIR}/${rsha}.png`);
      assert(/not a plain file/.test(String((await frozenImage(dir, rsha, "png") as { error?: string }).error)), "a link is not the file PROMPIT froze");
    }
    // approvedImage: none named; the switch; a path alone (never approved through OUTBOX).
    Deno.writeFileSync(`${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`, bytes);
    assertEquals(await approvedImage(dir, { kind: "telegram", text: "hi" }, true, "Telegram"), null);
    assertEquals(await approvedImage(dir, { image: "shots/a.png", image_sha256: sha, image_ext: "png" }, false, "Telegram"), { error: "images are switched off for Telegram (DEPLOY, Telegram)" });
    assertEquals(await approvedImage(dir, { image: "shots/a.png" }, true, "Discord"), { error: "its image was not approved in PROMPIT's OUTBOX" });
    const ok = await approvedImage(dir, { image: "C:/Windows/win.ini", image_sha256: sha, image_ext: "png" }, true, "Email");
    assert(ok && "img" in ok && same(ok.img.bytes, bytes), "the path a model wrote is never opened: the frozen bytes are what goes");
    assertEquals([namesImage({}), namesImage({ image: "" }), namesImage({ image: null }), namesImage({ image: "a.png" }), namesImage({ image_sha256: sha }), namesImage({ image_ext: "png" })], [false, false, false, true, true, true]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("images v12.53: base64 as mail writes it, both ways; too large is decided before anything is decoded", () => {
  const b = pic("webp", 1000);
  const lines = base64Lines(b);
  assert(lines.split("\r\n").every((l) => l.length <= 76) && !/[^A-Za-z0-9+/=\r\n]/.test(lines), "lines of 76, base64 only");
  assert(same(base64Bytes(lines, 5000)!, b), "VALIDITY: the round trip gives the bytes back");
  assertEquals(base64Bytes(lines, 999), null, "one byte over the cap");
  assert(same(base64Bytes(lines, 1000)!, b), "exactly the cap");
  for (const bad of ["", "not base64!", "abc", "ab=c", "a".repeat(5) + "\u00e9"]) assertEquals(base64Bytes(bad, 1000), null, bad);
  // Too large is decided from the text's length: the decoder is never called for it.
  const real = globalThis.atob;
  let decodes = 0;
  globalThis.atob = (s: string) => { decodes++; return real(s); };
  try {
    assertEquals([base64Bytes(lines, 500), decodes], [null, 0], "over the cap by its length: not decoded at all");
    assert(base64Bytes(lines, 1000) !== null && decodes === 1, "VALIDITY: within the cap it is decoded, once");
  } finally { globalThis.atob = real; }
  // 4 MB of image is megabytes of text: the chunked encoder does not overflow the stack.
  assertEquals(base64Lines(new Uint8Array(IMAGE_MAX_BYTES)).length > IMAGE_MAX_BYTES, true);
});

/* ---- Discord: in --------------------------------------------------------------------------------------------------- */

const now = new Date("2026-10-12T10:00:00");
const CH = "123456789012345678", USER = "111111111111111111", OTHER = "222222222222222222";
const BOT_TOKEN = "A".repeat(26) + "." + "b".repeat(6) + "." + "c".repeat(38);
const sf = (k: number) => (BigInt(snowflakeAt(now.getTime())) + BigInt(k)).toString();
function dest(mode: "support" | "butler" | "hall", dir: string): DiscordDestination {
  const read: DiscordRead = { mode, project: "Home", ...(mode === "butler" ? { inbox: dir } : {}), allow_from: mode === "support" ? [] : [USER], per_author_hour: 5, daily_files: 500, reply_daily_cap: 200,
    ...(mode === "hall" ? { members: [{ address: "pip", project: "Home" }] } : {}) } as DiscordRead;
  return { name: "home", mine: false, kind: "bot", channel: CH, read };
}
const dmsg = (k: number, over: Record<string, unknown> = {}) => ({ id: sf(k), type: 0, content: `hello ${k}`, timestamp: "2026-10-12T10:00:01.000000+00:00", author: { id: USER, username: "alice", global_name: "Alice" }, attachments: [], ...over });
const att = (name: string, size: number, path = name) => ({ id: "9", filename: name, size, url: `https://cdn.discordapp.com/attachments/${CH}/9/${path}?ex=1&is=2&hm=3` });
function botList(list: unknown[]): { call: DiscordBotCall; calls: string[] } {
  const calls: string[] = [];
  return { calls, call: (method, path) => { calls.push(`${method} ${path}`); return Promise.resolve({ status: 200, body: list }); } };
}
function cdn(files: Record<string, Uint8Array>): { fetch: ImageFetch; urls: string[] } {
  const urls: string[] = [];
  return { urls, fetch: (url) => { urls.push(url); const name = new URL(url).pathname.split("/").pop() ?? ""; return Promise.resolve(files[name] ? answer(files[name]) : answer(new Uint8Array(0), 404)); } };
}

Deno.test("discord v12.53: with images on, a Prop channel's message from someone under Who may write brings its images; off, or in a support channel, nothing is ever fetched", async () => {
  const root = tmp(); const dir = root + "in";
  try {
    const files = { "shot.png": pic("png", 900), "notes.txt": te.encode("just text"), "photo.jpg": pic("jpg", 700) };
    const m = dmsg(1, { content: "what is wrong here?", attachments: [att("shot.png", 900), att("notes.txt", 9), att("photo.jpg", 700)] });
    // ON, a Prop channel.
    const c1 = cdn(files), b1 = botList([m]);
    const r1 = await readChannel(dest("butler", dir), BOT_TOKEN, freshReadState("home", now), now, dir, b1.call, { on: true, fetch: c1.fetch });
    assertEquals(r1.written, [sf(1)]);
    assertEquals(ls(dir), [`${sf(1)}-1.png`, `${sf(1)}-3.jpg`, `${sf(1)}.json`], "the images beside the message, named by the courier, never by their sender");
    const j = readJson(`${dir}/${sf(1)}.json`);
    assertEquals(j.images, [`${sf(1)}-1.png`, `${sf(1)}-3.jpg`]);
    assertEquals(j.image_notes, ["image 2 not taken: it is not a PNG, JPEG, GIF or WebP image"]);
    assertEquals(j.attachments, ["shot.png", "notes.txt", "photo.jpg"], "the names the message always carried are still there, as before");
    assert(same(Deno.readFileSync(`${dir}/${sf(1)}-1.png`), files["shot.png"]), "the bytes Discord served");
    assertEquals(r1.rs.images, 2, "counted toward the day");
    assertEquals(c1.urls.length, 3, "VALIDITY: each attachment was asked for once");
    // The same message read again (the cursor did not move): nothing fetched again, nothing counted again.
    const c1b = cdn(files);
    const r1b = await readChannel(dest("butler", dir), BOT_TOKEN, { ...r1.rs, after: freshReadState("home", now).after }, now, dir, botList([m]).call, { on: true, fetch: c1b.fetch });
    assertEquals([c1b.urls.length, r1b.rs.images], [0, 2], "a message already written takes nothing again");
    // OFF: exactly as before v12.53.
    const c2 = cdn(files), dir2 = root + "off";
    await readChannel(dest("butler", dir2), BOT_TOKEN, freshReadState("home", now), now, dir2, botList([m]).call, { on: false, fetch: c2.fetch });
    assertEquals([c2.urls.length, ls(dir2)], [0, [`${sf(1)}.json`]], "off: no download, no file");
    assertEquals("images" in readJson(`${dir2}/${sf(1)}.json`), false);
    const c2b = cdn(files), dir2b = root + "default";
    await readChannel(dest("butler", dir2b), BOT_TOKEN, freshReadState("home", now), now, dir2b, botList([m]).call);
    assertEquals([c2b.urls.length, ls(dir2b)], [0, [`${sf(1)}.json`]], "and off is what a caller that says nothing gets");
    // A support channel: strangers. Named and dropped, as always, switch or no switch.
    const c3 = cdn(files), dir3 = root + "support";
    await readChannel(dest("support", dir3), BOT_TOKEN, freshReadState("home", now), now, dir3, botList([m]).call, { on: true, fetch: c3.fetch });
    assertEquals([c3.urls.length, ls(dir3)], [0, [`${sf(1)}.json`]], "a support question's attachment is never fetched");
    // Someone not under Who may write, in a Prop channel: their message is not kept, so nothing of theirs is fetched.
    const c4 = cdn(files), dir4 = root + "stranger";
    await readChannel(dest("butler", dir4), BOT_TOKEN, freshReadState("home", now), now, dir4, botList([dmsg(1, { author: { id: OTHER, username: "mallory" }, attachments: [att("shot.png", 900)] })]).call, { on: true, fetch: c4.fetch });
    assertEquals([c4.urls.length, ls(dir4)], [0, []]);
    // A hall takes them too (PROMPIT routes the message and its images to the Prop it names).
    const c5 = cdn(files), dir5 = root + "hall";
    await readChannel(dest("hall", dir5), BOT_TOKEN, freshReadState("home", now), now, dir5, botList([m]).call, { on: true, fetch: c5.fetch });
    assertEquals(ls(dir5), [`${sf(1)}-1.png`, `${sf(1)}-3.jpg`, `${sf(1)}.json`]);
    // An attachment whose address is not Discord's CDN is never fetched, whatever its name says.
    const c6 = cdn(files), dir6 = root + "elsewhere";
    await readChannel(dest("butler", dir6), BOT_TOKEN, freshReadState("home", now), now, dir6, botList([dmsg(1, { attachments: [{ filename: "shot.png", size: 900, url: "https://evil.example/attachments/1/2/shot.png" }] })]).call, { on: true, fetch: c6.fetch });
    assertEquals([c6.urls.length, ls(dir6)], [0, [`${sf(1)}.json`]]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord v12.53: a courier started before images were switched on says a restart is needed, and DEPLOY is told what THIS courier does", () => {
  const conn = (images: boolean): ConnectorsFile => ({ discord: { enabled: true, destinations: [dest("butler", "C:/p/inbox/discord")], mine_daily_cap: 20, ...(images ? { images: true as const } : {}) }, routes: [] });
  const off = discordStatus(conn(false), {}, freshDiscordDay("d"), { net: true, unreadable: [] });
  assertEquals(["images" in off, off.restart_needed], [false, false]);
  const ready = discordStatus(conn(true), {}, freshDiscordDay("d"), { net: true, unreadable: [], imagesNet: true });
  assertEquals([ready.images, ready.images_net, ready.restart_needed], [true, true, false]);
  const stale = discordStatus(conn(true), {}, freshDiscordDay("d"), { net: true, unreadable: [], imagesNet: false });
  assertEquals([stale.images, stale.images_net, stale.restart_needed], [true, false, true], "may not reach the image host yet: restart");
});

/* ---- Discord: out -------------------------------------------------------------------------------------------------- */

const HOOK = "https://discord.com/api/webhooks/123456789012345678/" + "a".repeat(68);
function connFile(over: Partial<ConnectorsFile["discord"]> = {}, bot = false): ConnectorsFile {
  const team: DiscordDestination = bot ? { name: "team", mine: false, kind: "bot", channel: CH } : { name: "team", mine: false };
  return { discord: { enabled: true, destinations: [team, { name: "me", mine: true, auto_send: true }], mine_daily_cap: 20, images: true, ...over }, routes: [] };
}
async function frozen(dir: string, bytes: Uint8Array, ext: string): Promise<string> {
  const sha = await sha256Hex(bytes);
  Deno.mkdirSync(dir + OUTBOX_IMAGES_DIR, { recursive: true });
  Deno.writeFileSync(`${dir}${OUTBOX_IMAGES_DIR}/${sha}.${ext}`, bytes);
  return sha;
}
const approved = (o: Record<string, unknown>) => JSON.stringify({ kind: "message", to: "team", text: "here it is", decided: "approve", decided_by: "operator", decided_at: "2026-10-12T09:00:00Z", ...o });
function uploads(): { upload: DiscordUpload; calls: { target: unknown; body: Record<string, unknown>; img: FrozenFile }[] } {
  const calls: { target: unknown; body: Record<string, unknown>; img: FrozenFile }[] = [];
  return { calls, upload: (target, body, img) => { calls.push({ target, body, img }); return Promise.resolve({ ok: true as const, id: "4242" }); } };
}
const noPost: DiscordPost = () => Promise.reject(new Error("a text post was made where none should be"));

Deno.test("discord v12.53: an approved message with an image is uploaded with exactly the frozen bytes; anything short of that is refused, and nothing with an image goes by itself", async () => {
  const dir = tmp(); const outbox = dir + "proj/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const bytes = pic("png", 5000), sha = await frozen(dir, bytes, "png");
    const route = { project: "proj", outbox, allow: ["team", "me"] };
    // A webhook destination.
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, approved({ image: "shots/page.png", image_sha256: sha, image_ext: "png" }));
    const u1 = uploads();
    const r1 = await deliverDiscord(route, connFile(), { team: HOOK, me: HOOK }, freshDiscordDay(), now, noPost, undefined, { dir, upload: u1.upload });
    assertEquals(r1.sent, ["a.json"]);
    assertEquals(u1.calls.length, 1);
    assertEquals(u1.calls[0].target, { url: HOOK });
    assertEquals(u1.calls[0].body, { content: "here it is", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }, "mentions and link previews off, as for every post");
    assert(same(u1.calls[0].img.bytes, bytes) && u1.calls[0].img.name === "image.png", "the frozen bytes, under the courier's own name for them");
    const receipt = Deno.readTextFileSync(`${outbox}/sent/a.json`);
    assert(!receipt.includes("://") && JSON.parse(receipt).courier.detail === "Discord message 4242", receipt);
    assert(exists(`${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`), "the courier never deletes a frozen image: another approved request may name the same bytes, and PROMPIT clears them");
    // As the bot, a reply stays a reply.
    Deno.writeTextFileSync(`${outbox}/approved/b.json`, approved({ reply_to: sf(5), image: "x.png", image_sha256: sha, image_ext: "png" }));
    const u2 = uploads();
    const r2 = await deliverDiscord(route, connFile({}, true), {}, freshDiscordDay(), now, noPost, { token: BOT_TOKEN, call: () => Promise.reject(new Error("a text post as the bot")) }, { dir, upload: u2.upload });
    assertEquals(r2.sent, ["b.json"]);
    assertEquals(u2.calls[0].target, { channel: CH, token: BOT_TOKEN });
    assertEquals(u2.calls[0].body.message_reference, { message_id: sf(5), fail_if_not_exists: false });
    // Refused, each for its own reason, and never uploaded.
    const cases: [string, string, ConnectorsFile, RegExp][] = [
      ["off.json", approved({ image: "x.png", image_sha256: sha, image_ext: "png" }), connFile({ images: undefined }), /images are switched off for Discord/],
      ["nosha.json", approved({ image: "x.png" }), connFile(), /was not approved in PROMPIT's OUTBOX/],
      ["wrong.json", approved({ image: "x.png", image_sha256: "0".repeat(64), image_ext: "png" }), connFile(), /is not there/],
      ["path.json", approved({ image: "x.png", image_sha256: "../../courier", image_ext: "json" }), connFile(), /not named the way PROMPIT names one/],
      ["note.json", JSON.stringify({ kind: "notify", text: "fyi", image_sha256: sha, image_ext: "png", decided: "approve", decided_by: "operator" }), connFile(), /a note carries no image/],
      ["model.json", approved({ decided_by: "model", image: "x.png", image_sha256: sha, image_ext: "png" }), connFile(), /not approved by the operator/],
    ];
    for (const [name, raw, conn, why] of cases) {
      Deno.writeTextFileSync(`${outbox}/approved/${name}`, raw);
      const u = uploads();
      const r = await deliverDiscord(route, conn, { team: HOOK, me: HOOK }, freshDiscordDay(), now, noPost, undefined, { dir, upload: u.upload });
      assertEquals([r.sent, u.calls.length], [[], 0], name);
      assert(why.test(r.failed[0]?.why ?? ""), `${name}: ${JSON.stringify(r.failed)}`);
    }
    // A caller that hands in no image folder cannot send one (and says so).
    Deno.writeTextFileSync(`${outbox}/approved/nodir.json`, approved({ image: "x.png", image_sha256: sha, image_ext: "png" }));
    const r3 = await deliverDiscord(route, connFile(), { team: HOOK, me: HOOK }, freshDiscordDay(), now, noPost);
    assert(/was not told where approved images are kept/.test(r3.failed[0]?.why ?? ""), JSON.stringify(r3.failed));
    // By itself: a message to Mine with approval off goes without a tap; the same message with an image waits.
    Deno.writeTextFileSync(`${outbox}/plain.json`, JSON.stringify({ kind: "message", to: "me", text: "no picture" }));
    Deno.writeTextFileSync(`${outbox}/withpic.json`, JSON.stringify({ kind: "message", to: "me", text: "a picture", image: "shots/page.png" }));
    const texts: string[] = [];
    const u4 = uploads();
    const r4 = await deliverDiscord(route, connFile(), { team: HOOK, me: HOOK }, freshDiscordDay(), now, (_u, b) => { texts.push(b.content); return Promise.resolve({ ok: true as const, id: "1" }); }, undefined, { dir, upload: u4.upload });
    assertEquals([r4.sent, texts, u4.calls.length], [["plain.json"], ["no picture"], 0], "VALIDITY: the plain one went by itself; the one with an image did not");
    assert(exists(`${outbox}/withpic.json`), "it waits in the outbox for the operator");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- Telegram ------------------------------------------------------------------------------------------------------ */

const TG = "123456789:AAEhBP0av28q2yKxQbcrH-h8wVfJmzQ0VrI";
const ME = "111111111", STRANGER = "999999999";
const TNOW = new Date("2026-10-12T10:00:00Z");
function tgSettings(dir: string, o: Partial<TelegramSettings> = {}): TelegramSettings {
  return { allow_ids: [ME], members: [{ address: "pip", project: "pip", outbox: dir + "pip/outbox" }], default: "pip", daily_cap: 20, auto_send: false, pair_code: "", images: true, ...o };
}
function tg(updates: unknown[], file: (id: string) => TelegramAnswer = () => ({ status: 200, body: { ok: true, result: { file_path: "photos/file_7.jpg" } } })): { call: TelegramCall; calls: { method: string; body: Record<string, unknown> }[] } {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let given = false;
  return { calls, call: (method, _token, body) => {
    calls.push({ method, body });
    if (method === "getUpdates") { const r = given ? [] : updates; given = true; return Promise.resolve({ status: 200, body: { ok: true, result: r } }); }
    if (method === "getFile") return Promise.resolve(file(String(body.file_id)));
    return Promise.resolve({ status: 200, body: { ok: true, result: { message_id: 6001 } } });
  } };
}
const photoUpdate = (uid: number, from: string, o: Record<string, unknown> = {}) => ({
  update_id: uid,
  message: { message_id: uid + 70, date: 1791540000, chat: { id: Number(from), type: "private" }, from: { id: Number(from), first_name: "Ann" },
    photo: [{ file_id: "small_1", file_size: 900 }, { file_id: "big_2", file_size: 4000 }], ...o },
});

Deno.test("telegram v12.53: with images on, a photo from someone on the list is a message, its caption its text, the picture beside it; off, a photo is ignored as before; a stranger's is never asked for", async () => {
  const dir = tmp();
  try {
    const bytes = pic("jpg", 4000);
    const urls: string[] = [];
    const fetchIt: ImageFetch = (url) => { urls.push(url); return Promise.resolve(answer(bytes)); };
    // ON.
    const t1 = tg([photoUpdate(41, ME, { caption: "@pip what is this?" }), photoUpdate(42, ME), photoUpdate(43, STRANGER, { caption: "let me in" })]);
    const r1 = await telegramPass(dir, tgSettings(dir), TG, undefined, TNOW, t1.call, all, { fetch: fetchIt });
    assertEquals(ls(dir + TELEGRAM_IN_DIR), ["41-1.jpg", "41.json", "42-1.jpg", "42.json"]);
    const j = readJson(`${dir}${TELEGRAM_IN_DIR}/41.json`);
    assertEquals([j.text, j.images, j.message_id], ["@pip what is this?", ["41-1.jpg"], "41"], "the caption is the text");
    assertEquals(readJson(`${dir}${TELEGRAM_IN_DIR}/42.json`).text, "", "a photo with no caption is still a message");
    assert(same(Deno.readFileSync(`${dir}${TELEGRAM_IN_DIR}/41-1.jpg`), bytes));
    assertEquals(t1.calls.filter((c) => c.method === "getFile").map((c) => c.body.file_id), ["big_2", "big_2"], "the largest size, once each; the stranger's photo was never asked for");
    assertEquals(urls, [`https://api.telegram.org/file/bot${TG}/photos/file_7.jpg`, `https://api.telegram.org/file/bot${TG}/photos/file_7.jpg`], "from Telegram's own host, by the path Telegram answered");
    assertEquals([r1.state.images, r1.state.offset, r1.status.images], [2, 44, true]);
    assertEquals([r1.state.seen.length, r1.state.strangers_today], [0, 1], "pairing closed: the stranger is dropped without being recorded in seen");
    assert(!JSON.stringify([r1.status, r1.state, readJson(`${dir}${TELEGRAM_IN_DIR}/41.json`)]).includes(TG.split(":")[1]), "the token is in no file and no status");
    // OFF: exactly as before.
    const dir2 = tmp();
    try {
      const t2 = tg([photoUpdate(41, ME, { caption: "look" })]);
      const fetched: string[] = [];
      const r2 = await telegramPass(dir2, tgSettings(dir2, { images: false }), TG, undefined, TNOW, t2.call, all, { fetch: (u) => { fetched.push(u); return Promise.resolve(answer(bytes)); } });
      assertEquals([ls(dir2 + TELEGRAM_IN_DIR), r2.state.ignored, fetched.length, t2.calls.some((c) => c.method === "getFile"), "images" in r2.status], [[], 1, 0, false, false]);
    } finally { Deno.removeSync(dir2, { recursive: true }); }
    // A path Telegram did not give in its plain form never goes into an address; the message still arrives, with a note.
    for (const bad of ["../../../etc/passwd", "photos/../x.jpg", "http://evil.example/x.jpg", ""]) {
      const dir3 = tmp();
      try {
        const fetched: string[] = [];
        const t3 = tg([photoUpdate(51, ME, { caption: "hi" })], () => ({ status: 200, body: { ok: true, result: { file_path: bad } } }));
        await telegramPass(dir3, tgSettings(dir3), TG, undefined, TNOW, t3.call, all, { fetch: (u) => { fetched.push(u); return Promise.resolve(answer(bytes)); } });
        const j3 = readJson(`${dir3}${TELEGRAM_IN_DIR}/51.json`);
        assertEquals([fetched.length, ls(dir3 + TELEGRAM_IN_DIR), j3.image_notes], [0, ["51.json"], ["image 1 not taken: Telegram did not say where it is"]], bad);
      } finally { Deno.removeSync(dir3, { recursive: true }); }
    }
    // What came is not an image, whatever Telegram called it: a note, no file.
    const dir4 = tmp();
    try {
      const t4 = tg([{ update_id: 61, message: { message_id: 9, date: 1791540000, chat: { id: Number(ME), type: "private" }, from: { id: Number(ME), first_name: "Ann" }, document: { file_id: "doc_1", mime_type: "image/png", file_size: 30 }, caption: "a png, honest" } }]);
      await telegramPass(dir4, tgSettings(dir4), TG, undefined, TNOW, t4.call, all, { fetch: () => Promise.resolve(answer(te.encode("MZ this is a program"))) });
      assertEquals([ls(dir4 + TELEGRAM_IN_DIR), readJson(`${dir4}${TELEGRAM_IN_DIR}/61.json`).image_notes], [["61.json"], ["image 1 not taken: it is not a PNG, JPEG, GIF or WebP image"]]);
    } finally { Deno.removeSync(dir4, { recursive: true }); }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

function tgUploads(answerOf: (method: string, n: number) => TelegramAnswer = () => ({ status: 200, body: { ok: true, result: { message_id: 7001 } } })): { upload: TelegramUpload; calls: { method: string; form: FormData }[] } {
  const calls: { method: string; form: FormData }[] = [];
  return { calls, upload: (method, _token, form) => { calls.push({ method, form }); return Promise.resolve(answerOf(method, calls.length)); } };
}
const tgApproved = (o: Record<string, unknown>) => JSON.stringify({ kind: "telegram", text: "the page, as asked", decided: "approve", decided_by: "operator", ...o });

Deno.test("telegram v12.53: an approved reply with an image goes as a photo with its text as the caption, the frozen bytes exactly; a GIF as a file; never by itself, never with the switch off", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const png = pic("png", 3000), sha = await frozen(dir, png, "png");
    const gif = pic("gif", 2000), gsha = await frozen(dir, gif, "gif");
    // A photo.
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, tgApproved({ image: "shots/page.png", image_sha256: sha, image_ext: "png" }));
    const t1 = tg([]), u1 = tgUploads();
    const r1 = await telegramPass(dir, tgSettings(dir), TG, undefined, TNOW, t1.call, all, { upload: u1.upload });
    assertEquals([u1.calls.map((c) => c.method), t1.calls.filter((c) => c.method === "sendMessage").length, r1.state.sent], [["sendPhoto"], 0, 1]);
    const f = u1.calls[0].form;
    assertEquals([f.get("chat_id"), f.get("caption")], [ME, "@pip: the page, as asked"], "to the first person on the list, the Prop's address in front, put there by the courier");
    const sentFile = f.get("photo") as File;
    assert(same(new Uint8Array(await sentFile.arrayBuffer()), png) && sentFile.name === "image.png" && sentFile.type === "image/png", "the frozen bytes, the courier's own file name");
    // v12.76: a receipt also says the run of the numbering its post went out in (the state's epoch).
    assertEquals(readJson(`${outbox}/sent/a.json`).courier, { at: TNOW.toISOString(), epoch: r1.state.epoch, outcome: "sent", detail: `Telegram message ${ME}:7001` });
    assert(exists(`${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`), "sent, and the frozen image is left where it is");
    // A GIF goes as a file; a photo Telegram refuses as one (400) is sent again as a file.
    Deno.writeTextFileSync(`${outbox}/approved/b.json`, tgApproved({ image: "a.gif", image_sha256: gsha, image_ext: "gif" }));
    const u2 = tgUploads();
    await telegramPass(dir, tgSettings(dir), TG, undefined, TNOW, tg([]).call, all, { upload: u2.upload });
    assertEquals(u2.calls.map((c) => c.method), ["sendDocument"]);
    assert((u2.calls[0].form.get("document") as File).type === "image/gif");
    Deno.writeTextFileSync(`${outbox}/approved/c.json`, tgApproved({ image: "x.png", image_sha256: sha, image_ext: "png" }));
    const u3 = tgUploads((m) => m === "sendPhoto" ? { status: 400, body: { ok: false, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" } } : { status: 200, body: { ok: true, result: { message_id: 7002 } } });
    const r3 = await telegramPass(dir, tgSettings(dir), TG, undefined, TNOW, tg([]).call, all, { upload: u3.upload });
    assertEquals([u3.calls.map((c) => c.method), r3.state.sent], [["sendPhoto", "sendDocument"], 1]);
    // Refused, each for its own reason; nothing uploaded, nothing sent as text instead.
    const cases: [string, string, Partial<TelegramSettings>, RegExp][] = [
      ["off.json", tgApproved({ image: "x.png", image_sha256: sha, image_ext: "png" }), { images: false }, /images are switched off for Telegram/],
      ["nosha.json", tgApproved({ image: "x.png" }), {}, /was not approved in PROMPIT's OUTBOX/],
      ["gone.json", tgApproved({ image: "x.png", image_sha256: "f".repeat(64), image_ext: "png" }), {}, /is not there/],
      ["long.json", tgApproved({ text: "x".repeat(TELEGRAM_CAPTION_TEXT_MAX + 1), image: "x.png", image_sha256: sha, image_ext: "png" }), {}, /text longer than 950 characters, the most that goes with an image/],
    ];
    for (const [name, raw, over, why] of cases) {
      Deno.writeTextFileSync(`${outbox}/approved/${name}`, raw);
      const t = tg([]), u = tgUploads();
      await telegramPass(dir, tgSettings(dir, over), TG, undefined, TNOW, t.call, all, { upload: u.upload });
      assertEquals([u.calls.length, t.calls.filter((c) => c.method === "sendMessage").length], [0, 0], name);
      assert(why.test(String((readJson(`${outbox}/failed/${name}`).courier as { detail: string }).detail)), name + ": " + Deno.readTextFileSync(`${outbox}/failed/${name}`));
    }
    // By itself: with approval off for Telegram a plain reply goes; one that names an image waits in the outbox.
    Deno.writeTextFileSync(`${outbox}/plain.json`, JSON.stringify({ kind: "telegram", text: "no picture" }));
    Deno.writeTextFileSync(`${outbox}/withpic.json`, JSON.stringify({ kind: "telegram", text: "a picture", image: "shots/page.png" }));
    const t5 = tg([]), u5 = tgUploads();
    const r5 = await telegramPass(dir, tgSettings(dir, { auto_send: true }), TG, undefined, TNOW, t5.call, all, { upload: u5.upload });
    assertEquals([t5.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text), u5.calls.length, r5.state.auto], [["@pip: no picture"], 0, 1], "VALIDITY: the plain one went by itself");
    assert(exists(`${outbox}/withpic.json`) && !exists(`${outbox}/sent/withpic.json`), "the one with an image waits for the operator");
    // One of PROMPIT's own answers (fixed words, the courier's telegram-out/) never carries an image.
    Deno.mkdirSync(dir + "telegram-out/approved", { recursive: true });
    Deno.writeTextFileSync(dir + "telegram-out/approved/41.json", JSON.stringify({ kind: "reply", to: "telegram", text: "PROMPIT: ok", decided: "approve", decided_by: "operator", image_sha256: sha, image_ext: "png" }));
    const t6 = tg([]), u6 = tgUploads();
    await telegramPass(dir, tgSettings(dir), TG, undefined, TNOW, t6.call, all, { upload: u6.upload });
    assertEquals([u6.calls.length, t6.calls.filter((c) => c.method === "sendMessage").length], [0, 0]);
    assert(/an image goes only with a Prop's message the operator approved/.test(Deno.readTextFileSync(dir + "telegram-out/failed/41.json")));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.53: the images switch is read from connectors.json, and absent is off", () => {
  const m = [{ address: "pip", project: "pip", outbox: "/x/outbox" }];
  assertEquals(parseTelegramSettings({ enabled: true, allow_ids: [ME], members: m })!.images, false);
  assertEquals(parseTelegramSettings({ enabled: true, allow_ids: [ME], members: m, images: "yes" })!.images, false, "only true is on");
  assertEquals(parseTelegramSettings({ enabled: true, allow_ids: [ME], members: m, images: true })!.images, true);
  const e = { enabled: true, address: "bot@gmail.com", mine: ["me@gmail.com"], members: [{ address: "pip", project: "p", outbox: "/o" }] };
  assertEquals([parseEmailSettings(e)!.images, parseEmailSettings({ ...e, images: 1 })!.images, parseEmailSettings({ ...e, images: true })!.images], [false, false, true]);
  // Discord's, in the same file: only the boolean true, and absent is off.
  const d = (images?: unknown) => {
    const r = parseConnectorsFile(JSON.stringify({ discord: { enabled: true, destinations: [{ name: "me", mine: true }], mine_daily_cap: 3, ...(images === undefined ? {} : { images }) }, routes: [] }));
    assert(!("error" in r), "VALIDITY: the file was read: " + JSON.stringify(r));
    return (r as ConnectorsFile).discord.images ?? null;
  };
  assertEquals([d(), d("yes"), d(1), d("true"), d(true)], [null, null, null, null, true]);
});

/* ---- Email --------------------------------------------------------------------------------------------------------- */

const PASS = "abcdefghijklmnop";
const BOT = "prompit.bot@gmail.com", OWNER = "owner@gmail.com";
function emSettings(dir: string, o: Partial<EmailSettings> = {}): EmailSettings {
  return { address: BOT, mine: [OWNER], members: [{ address: "pip", project: "pip", outbox: dir + "pip/outbox" }], default: "pip", daily_cap: 20, auto_send: false, support: { daily_in: 100, reply_daily_cap: 50 }, images: true, ...o };
}
/** A message as Gmail stores it, with attachments: Gmail's own Authentication-Results on top. */
function mailWith(parts: { type: string; name?: string; disposition?: string; bytes: Uint8Array }[], o: { from?: string; subject?: string; body?: string } = {}): Uint8Array {
  const from = o.from ?? `Owner <${OWNER}>`;
  const domain = /@([^>]+)>?$/.exec(from)?.[1] ?? "gmail.com";
  const B = "=_bound_1253";
  const lines = [
    "Delivered-To: " + BOT,
    `Authentication-Results: mx.google.com;\r\n       spf=pass smtp.mailfrom=x;\r\n       dmarc=pass (p=NONE sp=QUARANTINE dis=NONE) header.from=${domain}`,
    `From: ${from}`, `To: ${BOT}`, `Subject: ${o.subject ?? "@pip look at this"}`, "Message-ID: <img1@mail.gmail.com>", "Date: Mon, 12 Oct 2026 10:00:00 +0000",
    "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${B}"`, "",
    `--${B}`, "Content-Type: text/plain; charset=UTF-8", "", o.body ?? "What is wrong in the picture?",
    ...parts.flatMap((p) => [
      `--${B}`, `Content-Type: ${p.type}${p.name ? `; name="${p.name}"` : ""}`, "Content-Transfer-Encoding: base64",
      ...(p.disposition === "" ? [] : [`Content-Disposition: ${p.disposition ?? "attachment"}${p.name ? `; filename="${p.name}"` : ""}`]), "", base64Lines(p.bytes),
    ]),
    `--${B}--`, "",
  ];
  return te.encode(lines.join("\r\n"));
}
function mailbox(batches: Uint8Array[][]) {
  const sent: { to: string[]; mime: string }[] = [];
  let uid = 100;
  const io: EmailIO = {
    fetch: () => { const b = batches.shift() ?? []; const messages = b.map((raw) => ({ uid: uid++, raw })); return Promise.resolve({ uidvalidity: "7", next_uid: uid, messages, too_large: 0 }); },
    send: (_cfg, to, mime) => { sent.push({ to, mime }); return Promise.resolve({ ok: true as const, reply: "250 ok" }); },
  };
  return { io, sent };
}
const placed = (o: Partial<EmailState> = {}): EmailState => ({ ...freshEmailState(), uidvalidity: "7", next_uid: 100, ...o });
const NOLEGACY = { imapUser: null, routeOutboxes: [], routeProjects: [] };

Deno.test("email v12.53: the images in the operator's own authenticated mail are kept beside it; a stranger's, or anyone's with the switch off, stay named and dropped as before", async () => {
  const png = pic("png", 1500), jpg = pic("jpg", 800);
  const parts = [
    { type: "image/png", name: "shot.png", bytes: png },
    { type: "application/pdf", name: "paper.pdf", bytes: te.encode("%PDF-1.7 not an image") },
    { type: "image/jpeg", name: "inline.jpg", disposition: "inline", bytes: jpg },
    { type: "image/png", name: "fake.png", bytes: te.encode("<html>not a png</html>") },
  ];
  // The walker itself: every part offered as an image is listed, and each is STILL named as omitted (a caller that
  // takes none says exactly what it always said).
  const walked = messageText(mailWith(parts));
  assertEquals(walked.omitted, ["attachment omitted: shot.png", "attachment omitted: paper.pdf", "attachment omitted: inline.jpg", "attachment omitted: fake.png"]);
  assertEquals(walked.images.map((i) => i.note), ["attachment omitted: shot.png", "attachment omitted: inline.jpg", "attachment omitted: fake.png"]);
  assert(same(walked.images[0].get()!, png), "VALIDITY: a listed part decodes to the bytes that were attached");
  assertEquals(parseMail(mailWith([])).images, [], "a mail with no image lists none");
  // ON, the operator's own.
  const dir = tmp();
  try {
    const r = await emailPass(dir, emSettings(dir), PASS, placed(), TNOW, NOLEGACY, mailbox([[mailWith(parts)]]).io, all, {});
    assertEquals(ls(dir + EMAIL_IN_DIR), ["e1-1.png", "e1-2.jpg", "e1.json"], "named by the courier for the email's own ID, by what each is");
    const j = readJson(`${dir}${EMAIL_IN_DIR}/e1.json`);
    assertEquals(j.images, ["e1-1.png", "e1-2.jpg"]);
    assertEquals(j.image_notes, ["image 3 not taken: it is not a PNG, JPEG, GIF or WebP image"]);
    const text = String(j.text);
    assert(text.includes("[attachment omitted: paper.pdf]") && text.includes("[attachment omitted: fake.png]"), "what was not taken is still said to be omitted: " + text);
    assert(!text.includes("shot.png") && !text.includes("inline.jpg"), "what WAS taken is no longer said to be omitted: " + text);
    assert(same(Deno.readFileSync(`${dir}${EMAIL_IN_DIR}/e1-1.png`), png) && same(Deno.readFileSync(`${dir}${EMAIL_IN_DIR}/e1-2.jpg`), jpg));
    assertEquals([r.state.images, r.state.instructions, r.status.images], [2, 1, true]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
  // OFF: as before v12.53, byte for byte in what is written.
  const dir2 = tmp();
  try {
    await emailPass(dir2, emSettings(dir2, { images: false }), PASS, placed(), TNOW, NOLEGACY, mailbox([[mailWith(parts)]]).io, all, {});
    assertEquals(ls(dir2 + EMAIL_IN_DIR), ["e1.json"]);
    const j = readJson(`${dir2}${EMAIL_IN_DIR}/e1.json`);
    assertEquals(["images" in j, String(j.text).includes("[attachment omitted: shot.png]")], [false, true]);
  } finally { Deno.removeSync(dir2, { recursive: true }); }
  // A stranger's mail is a support question: its picture is never kept, switch or no switch.
  const dir3 = tmp();
  try {
    await emailPass(dir3, emSettings(dir3), PASS, placed(), TNOW, NOLEGACY, mailbox([[mailWith(parts, { from: "Someone <someone@example.org>", subject: "help" })]]).io, all, {});
    assertEquals([ls(dir3 + EMAIL_IN_DIR), ls(dir3 + SUPPORT_IN_DIR)], [[], ["e1.json"]]);
    const j = readJson(`${dir3}${SUPPORT_IN_DIR}/e1.json`);
    assertEquals(["images" in j, String(j.text).includes("[attachment omitted: shot.png]")], [false, true]);
  } finally { Deno.removeSync(dir3, { recursive: true }); }
  // The size a message may be has not moved: an image near the cap cannot ride in one (said in the manual).
  assertEquals(EMAIL_RAW_MAX, 5_000_000, "not raised for images");
});

const emApproved = (o: Record<string, unknown>) => JSON.stringify({ kind: "email", to: [], subject: "The page you asked for", body: "Attached.", decided: "approve", decided_by: "operator", ...o });

Deno.test("email v12.53: an approved email with an image is one message of two parts, the frozen bytes attached under the courier's name for them, only to the operator's own address", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const png = pic("png", 50_000), sha = await frozen(dir, png, "png");
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, emApproved({ image: "shots/page.png", image_sha256: sha, image_ext: "png" }));
    const box = mailbox([]);
    const r = await emailPass(dir, emSettings(dir), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, box.io, all, {});
    assertEquals([box.sent.length, box.sent[0].to, r.state.sent], [1, [OWNER], 1]);
    const mime = box.sent[0].mime;
    const boundary = /Content-Type: multipart\/mixed; boundary="([^"]+)"/.exec(mime)?.[1] ?? "";
    assert(boundary, "one message of two parts: " + mime.slice(0, 400));
    const chunks = mime.split("--" + boundary);
    assertEquals(chunks.length, 4, "the head, the text, the image, the close");
    assert(/Content-Type: text\/plain; charset=utf-8/.test(chunks[1]) && atob(chunks[1].split("\r\n\r\n")[1].replace(/\s+/g, "")) === "Attached.");
    assert(/Content-Type: image\/png; name="image\.png"/.test(chunks[2]) && /Content-Disposition: attachment; filename="image\.png"/.test(chunks[2]), chunks[2].slice(0, 200));
    assert(same(base64Bytes(chunks[2].split("\r\n\r\n")[1], IMAGE_MAX_BYTES)!, png), "the frozen bytes, exactly");
    assert(!mime.includes("shots/page.png"), "the path in the project is not in the mail");
    assert(chunks[3].startsWith("--"), "closed");
    assert(exists(`${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`), "sent, and the frozen image is left where it is");
    // The boundary cannot be a line of the content: base64 has no '_' and no '=' before its end.
    assert(boundary.startsWith("=_"), boundary);
    // A mail without an image is exactly the plain message it always was.
    const plain = buildMail({ from: BOT, to: [OWNER], subject: "s", body: "b", messageId: "m@x", date: TNOW });
    assert(!/multipart/.test(plain) && /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\nYg==\r\n$/.test(plain), plain);
    // Refused: the switch; never approved through OUTBOX; by itself.
    const cases: [string, string, Partial<EmailSettings>, RegExp][] = [
      ["off.json", emApproved({ image: "x.png", image_sha256: sha, image_ext: "png" }), { images: false }, /images are switched off for Email/],
      ["nosha.json", emApproved({ image: "x.png" }), {}, /was not approved in PROMPIT's OUTBOX/],
      ["else.json", emApproved({ to: ["someone@example.org"], image: "x.png", image_sha256: sha, image_ext: "png" }), {}, /sends only to your own addresses/],
    ];
    for (const [name, raw, over, why] of cases) {
      Deno.writeTextFileSync(`${outbox}/approved/${name}`, raw);
      const b = mailbox([]);
      await emailPass(dir, emSettings(dir, over), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, b.io, all, {});
      assertEquals(b.sent.length, 0, name);
      assert(why.test(Deno.readTextFileSync(`${outbox}/failed/${name}`)), name + ": " + Deno.readTextFileSync(`${outbox}/failed/${name}`));
    }
    Deno.writeTextFileSync(`${outbox}/plain.json`, JSON.stringify({ kind: "email", subject: "s", body: "no picture" }));
    Deno.writeTextFileSync(`${outbox}/withpic.json`, JSON.stringify({ kind: "email", subject: "s", body: "a picture", image: "shots/page.png" }));
    const b2 = mailbox([]);
    await emailPass(dir, emSettings(dir, { auto_send: true }), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, b2.io, all, {});
    assertEquals(b2.sent.length, 1, "VALIDITY: the plain one went by itself");
    assert(!/multipart/.test(b2.sent[0].mime) && exists(`${outbox}/withpic.json`), "the one with an image waits for the operator");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.53: a hand-written mail route never sends a request that names an image (it would go without it, and say nothing)", async () => {
  assert(/carries an image/.test((parseApproved(emApproved({ to: ["a@b.co"], image: "x.png" })) as { error: string }).error));
  assert(/carries an image/.test((parseApproved(emApproved({ to: ["a@b.co"], image_sha256: "0".repeat(64) })) as { error: string }).error));
  assert("item" in parseApproved(emApproved({ to: ["a@b.co"] })), "VALIDITY: the same request without one is deliverable");
  const dir = tmp(); const outbox = dir + "outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, emApproved({ to: ["a@b.co"], image: "x.png", image_sha256: "0".repeat(64), image_ext: "png" }));
    // On the auto-approve list too: a pending request that names an image is not taken by the route.
    Deno.writeTextFileSync(`${outbox}/pending.json`, JSON.stringify({ kind: "email", to: ["a@b.co"], subject: "s", body: "b", image: "x.png" }));
    let sends = 0;
    const r = await deliverOutbox({ outbox, allow_to: ["a@b.co"], auto_approve_to: ["a@b.co"] }, { host: "x", port: 465, user: "u", pass: "p", from: "f@x.co" }, () => { sends++; return Promise.resolve({ ok: true as const, reply: "250" }); });
    assertEquals([sends, r.sent], [0, []]);
    assert(/carries an image/.test(r.failed[0]?.why ?? ""), JSON.stringify(r.failed));
    assert(exists(`${outbox}/pending.json`), "the pending one is left for the operator");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email (GIF): a hand-written mail route never sends a request that names a GIF of a page, approved or waiting on its auto-approve list (it would go without the GIF)", async () => {
  assert(/carries a GIF/.test((parseApproved(emApproved({ to: ["a@b.co"], gif: "game/index.html" })) as { error: string }).error));
  assert("item" in parseApproved(emApproved({ to: ["a@b.co"] })), "VALIDITY: the same request without one is deliverable");
  const dir = tmp(); const outbox = dir + "outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${outbox}/pending.json`, JSON.stringify({ kind: "email", to: ["a@b.co"], subject: "s", body: "b", gif: "game/index.html" }));
    Deno.writeTextFileSync(`${outbox}/plain.json`, JSON.stringify({ kind: "email", to: ["a@b.co"], subject: "s", body: "b" }));
    let sends = 0;
    const r = await deliverOutbox({ outbox, allow_to: ["a@b.co"], auto_approve_to: ["a@b.co"] }, { host: "x", port: 465, user: "u", pass: "p", from: "f@x.co" }, () => { sends++; return Promise.resolve({ ok: true as const, reply: "250" }); });
    assertEquals(sends, 1, "VALIDITY: the plain one on the same list went");
    assertEquals(r.sent.length, 1);
    assert(exists(`${outbox}/pending.json`) && !exists(`${outbox}/plain.json`), "the one that names a GIF is left for the operator");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- v12.54: an image that goes by the operator's rule ------------------------------------------------------------------
 * Appended tests. They use the helpers above (tmp, pic, same, ls, readJson, exists, frozen, connFile, uploads, tgSettings, tg,
 * tgUploads, emSettings, mailbox, placed) and add their own below. Every negative case runs the same fixture as the positive
 * one with ONE thing wrong, and each test opens with the positive as its VALIDITY line, so a refusal cannot be a fixture that
 * never ran. */
import { ruleTicketName, ruleImage, ruledImage, RULE_TICKETS_DIR, RULE_PROJECT_MAX, namesGif } from "./images.ts";
import type { TelegramState } from "./telegram.ts";
import type { DiscordDay, DiscordRoute } from "./discord.ts";

/** A ticket as PROMPIT writes it (prompit_images.ts writeRuleTicket) for the pending request `name` of `project` whose bytes
 *  are `raw`. `project`, `name` and `raw` make it a ticket for another request (the file is then named for THAT one); `fields`
 *  changes what it says inside while the file keeps the name the courier will look for; `text` replaces its content. */
interface R54Ticket { project?: string; name?: string; raw?: Uint8Array; fields?: Record<string, unknown>; text?: string }
async function r54Ticket(dir: string, project: string, name: string, raw: Uint8Array, img: { sha: string; ext: string; bytes: number }, o: R54Ticket = {}): Promise<string> {
  const p = o.project ?? project, n = o.name ?? name, r = o.raw ?? raw;
  const requestSha = await sha256Hex(r);
  const folder = `${dir}${OUTBOX_IMAGES_DIR}/${RULE_TICKETS_DIR}`;
  Deno.mkdirSync(folder, { recursive: true });
  const path = `${folder}/${await ruleTicketName(p, n, requestSha)}`;
  Deno.writeTextFileSync(path, o.text ?? JSON.stringify({
    v: 1, project: p.slice(0, RULE_PROJECT_MAX), name: n, request_sha256: requestSha, image_sha256: img.sha, image_ext: img.ext, image_bytes: img.bytes,
    at: "2026-10-12T09:00:00.000Z", ...o.fields,
  }, null, 2) + "\n");
  return path;
}

/** One pending request in `outbox`, its picture frozen in the courier's folder `dir`, and a ticket for it, each of which `o` can
 *  withhold or spoil: `ticket: false` writes none, `freeze: false` leaves the ticket naming a picture that is not there, `corrupt`
 *  changes the frozen file after the ticket was made, `rewrite` replaces the request's bytes after it was ticketed. */
interface R54Fx { name?: string; req?: Record<string, unknown>; ticket?: false | R54Ticket; freeze?: boolean; corrupt?: boolean; rewrite?: Record<string, unknown>; png?: Uint8Array }
async function r54Fixture(dir: string, outbox: string, project: string, base: Record<string, unknown>, o: R54Fx = {}): Promise<{ name: string; raw: Uint8Array; sha: string; png: Uint8Array; ticket: string | null }> {
  const name = o.name ?? "a-pic.json";
  const png = o.png ?? pic("png", 3000);
  const raw = te.encode(JSON.stringify(o.req ?? base));
  Deno.mkdirSync(outbox, { recursive: true });
  Deno.writeFileSync(`${outbox}/${name}`, raw);
  const sha = o.freeze === false ? await sha256Hex(png) : await frozen(dir, png, "png");
  const ticket = o.ticket === false ? null : await r54Ticket(dir, project, name, raw, { sha, ext: "png", bytes: png.length }, o.ticket ?? {});
  if (o.corrupt) Deno.writeFileSync(`${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`, pic("png", png.length + 1));
  if (o.rewrite) Deno.writeFileSync(`${outbox}/${name}`, te.encode(JSON.stringify(o.rewrite)));
  return { name, raw, sha, png, ticket };
}

Deno.test("images v12.54: a ticket is named by a hash of the project's first 60 characters, the request's file name and its bytes, worked out the way PROMPIT works it out", async () => {
  assertEquals([RULE_TICKETS_DIR, RULE_PROJECT_MAX], ["by-rule", 60]);
  const req = te.encode('{"kind":"telegram","text":"hi","image":"a.png"}');
  const reqSha = await sha256Hex(req);
  const by = async (project: string, name: string, sha: string) => await sha256Hex(te.encode(project.slice(0, 60) + "\n" + name + "\n" + sha)) + ".json";
  assertEquals(await ruleTicketName("pip", "a.json", reqSha), await by("pip", "a.json", reqSha), "the documented recipe, computed here independently");
  assert(/^[0-9a-f]{64}\.json$/.test(await ruleTicketName("pip", "a.json", reqSha)), "shape: 64 hex digits and .json");
  // A project name longer than 60 characters is its first 60.
  const sixty = "P".repeat(60);
  assertEquals(await ruleTicketName(sixty + "tail", "a.json", reqSha), await ruleTicketName(sixty, "a.json", reqSha), "past the 60th character nothing counts");
  assertEquals(await ruleTicketName(sixty + "tail", "a.json", reqSha), await by(sixty + "tail", "a.json", reqSha));
  const one = await ruleTicketName(sixty, "a.json", reqSha);
  assert(await ruleTicketName("P".repeat(59) + "Q", "a.json", reqSha) !== one, "a difference inside the first 60 is another project");
  assert(await ruleTicketName("P".repeat(59), "a.json", reqSha) !== one, "59 is not 60");
  // Each ingredient matters.
  const base = await ruleTicketName("pip", "a.json", reqSha);
  assert(await ruleTicketName("pop", "a.json", reqSha) !== base && await ruleTicketName("pip", "b.json", reqSha) !== base
    && await ruleTicketName("pip", "a.json", await sha256Hex(new Uint8Array([...req, 0x20]))) !== base, "project, file name and bytes each change the name");
});

Deno.test("images v12.54: ruleImage gives the frozen picture only for a ticket made for exactly this project, file name and request bytes; everything else is null, and an error only when the ticket is right and the picture is not", async () => {
  const dir = tmp();
  try {
    const raw = te.encode(JSON.stringify({ kind: "telegram", text: "the page", image: "shots/page.png" }));
    const png = pic("png", 2000), sha = await frozen(dir, png, "png");
    const img = { sha, ext: "png", bytes: png.length };
    const tpath = await r54Ticket(dir, "pip", "a.json", raw, img);
    const works = async (project = "pip", name = "a.json", req = raw) => {
      const g = await ruleImage(dir, project, name, req);
      return !!g && "img" in g && g.sha256 === sha && same(g.img.bytes, png) && g.img.ext === "png" && g.img.name === "image.png";
    };
    // VALIDITY: the right ticket and the frozen file give exactly the frozen bytes, with or without the folder's last slash.
    assert(await works(), "VALIDITY: a correct ticket and its frozen file give { img, sha256 }");
    const slashless = await ruleImage(dir.replace(/\/$/, ""), "pip", "a.json", raw);
    assert(slashless && "img" in slashless && same(slashless.img.bytes, png), "the courier's folder with or without its last slash");

    // A ticket genuinely made for something else is simply not found: null, never an error.
    assertEquals(await ruleImage(dir, "other", "a.json", raw), null, "another project");
    assertEquals(await ruleImage(dir, "pip", "b.json", raw), null, "another file name");
    assertEquals(await ruleImage(dir, "pip", "a.json", te.encode(JSON.stringify({ kind: "telegram", text: "edited", image: "shots/page.png" }))), null, "the request was edited after the ticket");
    assertEquals(await ruleImage(dir, "pip", "a.json", new Uint8Array([...raw, 0x20])), null, "one byte more");
    // Tickets of two projects for the same file name and bytes sit side by side, each found by its own.
    await r54Ticket(dir, "other", "a.json", raw, { sha: await frozen(dir, pic("png", 2100), "png"), ext: "png", bytes: 2100 });
    assert(await works(), "VALIDITY: the other project's ticket did not replace this one");
    const theirs = await ruleImage(dir, "other", "a.json", raw);
    assert(theirs && "img" in theirs && theirs.img.bytes.length === 2100, "and each project gets its own picture");

    // A ticket that carries the right name but says something else inside, or is not a ticket at all: null.
    const text = Deno.readTextFileSync(tpath);
    const t = JSON.parse(text) as Record<string, unknown>;
    const put = (body: string) => Deno.writeTextFileSync(tpath, body);
    const withPad = JSON.stringify({ ...t, pad: "" });
    const nulls: [string, string][] = [
      ["v is 2", JSON.stringify({ ...t, v: 2 })],
      ["v is the string 1", JSON.stringify({ ...t, v: "1" })],
      ["v is missing", JSON.stringify({ ...t, v: undefined })],
      ["it says another project inside", JSON.stringify({ ...t, project: "other" })],
      ["it says another file name inside", JSON.stringify({ ...t, name: "b.json" })],
      ["it says other request bytes inside", JSON.stringify({ ...t, request_sha256: "0".repeat(64) })],
      ["it is 4001 bytes", JSON.stringify({ ...t, pad: "x".repeat(4001 - withPad.length) })],
      ["it is a JSON array", JSON.stringify([t])],
      ["it is a JSON string", JSON.stringify("pip")],
      ["it is JSON null", "null"],
      ["it is a JSON number", "42"],
      ["it is not JSON", "{ not json"],
      ["it is empty", ""],
    ];
    for (const [why, body] of nulls) { put(body); assertEquals(await ruleImage(dir, "pip", "a.json", raw), null, why); }
    // VALIDITY of the size rule: exactly 4000 bytes is still read.
    put(JSON.stringify({ ...t, pad: "x".repeat(4000 - withPad.length) }));
    assert(Deno.statSync(tpath).size === 4000 && await works(), "VALIDITY: a ticket of exactly 4000 bytes is read");
    put(text);
    assert(await works(), "VALIDITY: the restored ticket works again");

    // A link where the ticket should be is not read, whatever it points to (a ticket's exact text elsewhere). Making a symbolic
    // link needs a privilege on Windows: where this account cannot, the leg is skipped and says so.
    const elsewhere = `${dir}elsewhere.json`;
    Deno.writeTextFileSync(elsewhere, text);
    Deno.removeSync(tpath);
    let linked = false;
    try { Deno.symlinkSync(elsewhere, tpath); linked = true; } catch { /* no privilege to make a link */ }
    if (linked) assertEquals(await ruleImage(dir, "pip", "a.json", raw), null, "a symbolic link is not a ticket");
    else console.log("images v12.54: the symbolic-link leg of the ticket test was NOT run (this account cannot create one)");
    if (linked) Deno.removeSync(tpath);
    put(text);
    assert(await works(), "VALIDITY: a plain file with the same text works");

    // Errors: the ticket is right and the picture cannot be sent (frozenImage's own reasons).
    const frozenPath = `${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`;
    Deno.removeSync(frozenPath);
    const gone = await ruleImage(dir, "pip", "a.json", raw);
    assert(gone && "error" in gone && /is not there/.test(gone.error), "the frozen picture is missing: " + JSON.stringify(gone));
    Deno.writeFileSync(frozenPath, pic("png", 2001));
    const changed = await ruleImage(dir, "pip", "a.json", raw);
    assert(changed && "error" in changed && /not the one that was approved/.test(changed.error), "its bytes no longer hash to its name: " + JSON.stringify(changed));
    Deno.writeFileSync(frozenPath, png);
    assert(await works(), "VALIDITY: the picture restored");
    const jpg = pic("jpg", 900), jsha = await sha256Hex(jpg);
    Deno.writeFileSync(`${dir}${OUTBOX_IMAGES_DIR}/${jsha}.png`, jpg);
    await r54Ticket(dir, "pip", "b.json", raw, { sha: jsha, ext: "png", bytes: jpg.length });
    const wrongType = await ruleImage(dir, "pip", "b.json", raw);
    assert(wrongType && "error" in wrongType && /not the type its name says/.test(wrongType.error), "a JPEG under a .png name: " + JSON.stringify(wrongType));
    const bad: Record<string, unknown>[] = [
      { image_sha256: "../../x" }, { image_sha256: sha.toUpperCase() }, { image_sha256: sha.slice(1) }, { image_sha256: 5 }, { image_sha256: undefined },
      { image_ext: "json" }, { image_ext: "../png" }, { image_ext: 5 }, { image_ext: undefined },
    ];
    for (const [i, fields] of bad.entries()) {
      const name = `n${i}.json`;
      await r54Ticket(dir, "pip", name, raw, img, { fields });
      const r = await ruleImage(dir, "pip", name, raw);
      assert(r && "error" in r && /not named the way PROMPIT names one/.test(r.error), `${JSON.stringify(fields)}: ${JSON.stringify(r)}`);
    }

    // A project name longer than 60 characters is found under its first 60, and only by a name that agrees to the 60th.
    const long = "L".repeat(61);
    await r54Ticket(dir, long, "a.json", raw, img);
    assert(await works(long) && await works("L".repeat(60)), "the full name and its first 60 find the same ticket");
    assertEquals(await ruleImage(dir, "L".repeat(59) + "M", "a.json", raw), null, "a name that differs inside the first 60 does not");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("images v12.54: ruledImage says yes only with both switches on, an image named by a path, none of the fields an approval adds, and PROMPIT's ticket for exactly these bytes", async () => {
  const dir = tmp();
  try {
    const png = pic("png", 1500), sha = await frozen(dir, png, "png");
    const img = { sha, ext: "png", bytes: png.length };
    const base: Record<string, unknown> = { kind: "telegram", text: "the page", image: "shots/page.png" };
    // Each request gets its OWN ticket, made for its own bytes, so what a refusal can be about is the one thing under test.
    let n = 0;
    const ask = async (o: Record<string, unknown>, on = true) => {
      const name = `r${n++}.json`, raw = te.encode(JSON.stringify(o));
      await r54Ticket(dir, "pip", name, raw, img);
      return await ruledImage(dir, on, "pip", name, raw, o);
    };
    const yes = await ask(base);
    assert(yes && same(yes.img.bytes, png) && yes.sha256 === sha, "VALIDITY: images on, a path, a ticket: the frozen picture and its hash, from the ticket");
    assert(await ask({ ...base, image: "another/path.png", flag: 1 }) !== null, "VALIDITY: any path, and fields of other kinds, are fine");
    assertEquals(await ask(base, false), null, "images off in this courier");
    const refused: [string, Record<string, unknown>][] = [
      ["no image at all", { kind: "telegram", text: "the page" }],
      ["an empty path", { ...base, image: "" }],
      ["a null path", { ...base, image: null }],
      ["a number for the path", { ...base, image: 5 }],
      ["true for the path", { ...base, image: true }],
      ["an array for the path", { ...base, image: ["shots/page.png"] }],
      ["an object for the path", { ...base, image: { path: "shots/page.png" } }],
      ["image_sha256, even the very hash of the frozen picture", { ...base, image_sha256: sha }],
      ["image_sha256 null", { ...base, image_sha256: null }],
      ["image_ext", { ...base, image_ext: "png" }],
      ["image_bytes", { ...base, image_bytes: png.length }],
      ["all three of what an approval adds", { ...base, image_sha256: sha, image_ext: "png", image_bytes: png.length }],
    ];
    for (const [why, o] of refused) assertEquals(await ask(o), null, why);
    // No ticket for this file name: null. A ticket whose picture cannot be sent: null too (the request waits, it does not fail).
    assertEquals(await ruledImage(dir, true, "pip", "never-ticketed.json", te.encode(JSON.stringify(base)), base), null, "no ticket");
    const frozenPath = `${dir}${OUTBOX_IMAGES_DIR}/${sha}.png`;
    Deno.removeSync(frozenPath);
    assertEquals(await ask(base), null, "the ticket is right and the frozen picture is gone");
    Deno.writeFileSync(frozenPath, pic("png", 1501));
    assertEquals(await ask(base), null, "the frozen picture is no longer what was frozen");
    Deno.writeFileSync(frozenPath, png);
    assert(await ask(base) !== null, "VALIDITY: with the picture back, the same request is yes again");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("images (8 December 2026): no parser keeps images_auto any more; Images alone decides, read as on only when it is the boolean true, by the Telegram, Email and Discord parsers", () => {
  const rows: [string, Record<string, unknown>, boolean][] = [
    ["images and an old images_auto", { images: true, images_auto: true }, true],
    ["an old images_auto alone", { images_auto: true }, false],
    ["images alone", { images: true }, true],
    ["neither", {}, false],
    ["images false", { images: false, images_auto: true }, false],
    ["images not the boolean true", { images: "yes", images_auto: true }, false],
  ];
  const m = [{ address: "pip", project: "pip", outbox: "/x/outbox" }];
  const e = { enabled: true, address: "bot@gmail.com", mine: ["me@gmail.com"], members: [{ address: "pip", project: "p", outbox: "/o" }] };
  const discord = (o: Record<string, unknown>) => {
    const r = parseConnectorsFile(JSON.stringify({ discord: { enabled: true, destinations: [{ name: "me", mine: true }], mine_daily_cap: 3, ...o }, routes: [] }));
    assert(!("error" in r), "VALIDITY: the file was read: " + JSON.stringify(r));
    return (r as ConnectorsFile).discord;
  };
  for (const [why, o, want] of rows) {
    const t = parseTelegramSettings({ enabled: true, allow_ids: [ME], members: m, ...o });
    assert(t, "VALIDITY: Telegram settings were read: " + why);
    assertEquals([t.images, "images_auto" in t], [want, false], "Telegram, " + why);
    const em = parseEmailSettings({ ...e, ...o });
    assert(em, "VALIDITY: Email settings were read: " + why);
    assertEquals([em.images, "images_auto" in em], [want, false], "Email, " + why);
    const d = discord(o);
    assertEquals([d.images === true, "images_auto" in d], [want, false], "Discord, " + why);
  }
});

/* ---- v12.54: Telegram's auto path ---------------------------------------------------------------------------------------- */

const TG54_REQ = { kind: "telegram", text: "the page, by the rule", image: "shots/page.png" };
const TG54_PLAIN = { kind: "telegram", text: "plain sibling" };
const TG54_ON: Partial<TelegramSettings> = { auto_send: true, images: true };
async function tg54Pass(dir: string, over: Partial<TelegramSettings> = {}, st?: TelegramState) {
  const t = tg([]), u = tgUploads();
  const r = await telegramPass(dir, tgSettings(dir, { ...TG54_ON, ...over }), TG, st, TNOW, t.call, all, { upload: u.upload });
  return { r, u, texts: t.calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text)) };
}

Deno.test("telegram v12.54: with images and auto_send on and PROMPIT's ticket, a pending reply with an image goes by itself as a photo of the FROZEN bytes, and its receipt says it went by the rule", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    // The path the request names holds a DIFFERENT picture: the courier must never read it.
    const decoy = pic("jpg", 777), decoyPath = `${dir}pip/shots/page.png`;
    Deno.mkdirSync(`${dir}pip/shots`, { recursive: true });
    Deno.writeFileSync(decoyPath, decoy);
    const fx = await r54Fixture(dir, outbox, "pip", { ...TG54_REQ, image: decoyPath });
    Deno.writeTextFileSync(`${outbox}/z-plain.json`, JSON.stringify(TG54_PLAIN));
    const x = await tg54Pass(dir);
    assertEquals(x.u.calls.map((c) => c.method), ["sendPhoto"], "one photo, by itself");
    assertEquals(x.texts, ["@pip: plain sibling"], "VALIDITY: the auto path ran, and the plain one beside it went as text");
    const f = x.u.calls[0].form;
    assertEquals([f.get("chat_id"), f.get("caption")], [ME, "@pip: the page, by the rule"], "the text as the caption, the Prop's address in front");
    const sentFile = f.get("photo") as File;
    assert(same(new Uint8Array(await sentFile.arrayBuffer()), fx.png), "the FROZEN bytes");
    assert(!same(fx.png, decoy) && sentFile.size === fx.png.length, "VALIDITY: the picture at the request's path was a different one, and it was not read");
    assert(sentFile.name === "image.png" && sentFile.type === "image/png", "the courier's own file name for it");
    const rec = readJson(`${outbox}/sent/${fx.name}`);
    const courier = rec.courier as Record<string, unknown>;
    assertEquals([courier.outcome, courier.detail, courier.auto, courier.image_sha256, courier.image_by], ["sent", `Telegram message ${ME}:7001`, true, fx.sha, "rule"], "the receipt says by whom");
    assertEquals([rec.text, rec.image], [TG54_REQ.text, decoyPath], "and keeps the request as it was");
    assertEquals(readJson(`${outbox}/sent/z-plain.json`).courier, { at: TNOW.toISOString(), epoch: x.r.state.epoch, outcome: "sent", detail: `Telegram message ${ME}:6001`, auto: true }, "a plain one's receipt is as before (v12.76: with its numbering): no image fields (it went as text: the stand-in's text id is 6001)");
    assertEquals([x.r.state.sent, x.r.state.auto, x.r.state.failed, x.r.messages.length, x.r.status.images, "images_auto" in x.r.status], [2, 2, 0, 0, true, false]);
    assertEquals([exists(`${outbox}/${fx.name}`), ls(`${outbox}/approved`)], [false, []], "the request is filed, no claim left behind");
    assert(exists(`${dir}${OUTBOX_IMAGES_DIR}/${fx.sha}.png`), "the courier never deletes a frozen picture");
    assert(!JSON.stringify([x.r.state, x.r.status]).includes(TG.split(":")[1]), "the token is in no state and no status");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.54: a Prop whose project name is longer than 60 characters is ticketed under its first 60, as PROMPIT names it", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  const long = "A-project-with-a-very-long-name-".repeat(3).slice(0, 75);
  try {
    assert(long.length > RULE_PROJECT_MAX, "VALIDITY: the name is longer than 60");
    const members = [{ address: "pip", project: long, outbox }];
    const fx = await r54Fixture(dir, outbox, long, TG54_REQ);
    const x = await tg54Pass(dir, { members, default: long });
    assertEquals(x.u.calls.map((c) => c.method), ["sendPhoto"], "VALIDITY: the ticket made under the long name is found");
    assertEquals((readJson(`${outbox}/sent/${fx.name}`).courier as { image_by: string }).image_by, "rule");
    // A ticket for a project that differs from it INSIDE the first 60 characters is another project's.
    const other = "X" + long.slice(1);
    const fy = await r54Fixture(dir, outbox, other, { ...TG54_REQ, text: "for the other" }, { name: "b-pic.json" });
    const y = await tg54Pass(dir, { members, default: long });
    assertEquals([y.u.calls.length, exists(`${outbox}/${fy.name}`)], [0, true], "left in the outbox");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram (GIF): a waiting request that names a GIF of a page is a picture: by the rule it goes only with PROMPIT's ticket, as the frozen picture; without one, or beside an image, it waits and never goes as its words alone", async () => {
  // What every connector asks: the GIF is a picture, so the image rules hold it (namesImage), and the rule needs exactly one.
  assertEquals([namesGif({ gif: "game/index.html" }), namesGif({ gif: "" }), namesGif({ gif: null }), namesGif({ image: "a.png" })], [true, false, false, false]);
  assertEquals([namesImage({ kind: "message", to: "me", text: "t", gif: "game/index.html" }), namesImage({ kind: "message", to: "me", text: "t" })], [true, false]);
  const GIF_REQ = { kind: "telegram", text: "the game, by the rule", gif: "game/index.html" };
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    const fx = await r54Fixture(dir, outbox, "pip", GIF_REQ);
    Deno.writeTextFileSync(`${outbox}/z-plain.json`, JSON.stringify(TG54_PLAIN));
    const x = await tg54Pass(dir);
    assertEquals(x.u.calls.map((c) => c.method), ["sendPhoto"], "with the ticket: the frozen picture, by itself");
    assertEquals(x.texts, ["@pip: plain sibling"], "VALIDITY: the auto path ran, and the request's words did not go alone");
    assert(same(new Uint8Array(await (x.u.calls[0].form.get("photo") as File).arrayBuffer()), fx.png), "the FROZEN bytes");
    assertEquals((readJson(`${outbox}/sent/${fx.name}`).courier as { image_by: string }).image_by, "rule");
  } finally { Deno.removeSync(dir, { recursive: true }); }
  // The approval path: what PROMPIT writes when the operator approves one (the request as written, and the recording it froze,
  // named by hash) goes as the frozen GIF, a file, exactly as an approved image does.
  const ad = tmp(); const aob = ad + "pip/outbox";
  try {
    Deno.mkdirSync(aob + "/approved", { recursive: true });
    const gif = pic("gif", 2000), gsha = await frozen(ad, gif, "gif");
    Deno.writeTextFileSync(`${aob}/approved/g.json`, tgApproved({ gif: "game/index.html", image_sha256: gsha, image_ext: "gif", image_bytes: gif.length }));
    const t = tg([]), u = tgUploads();
    await telegramPass(ad, tgSettings(ad), TG, undefined, TNOW, t.call, all, { upload: u.upload });
    assertEquals([u.calls.map((c) => c.method), t.calls.filter((c) => c.method === "sendMessage").length], [["sendDocument"], 0], "approved: the frozen GIF as a file, never the words alone");
    assert(same(new Uint8Array(await (u.calls[0].form.get("document") as File).arrayBuffer()), gif), "the FROZEN bytes");
  } finally { Deno.removeSync(ad, { recursive: true }); }
  for (const [why, req, o] of [["no ticket", GIF_REQ, { ticket: false }], ["a GIF beside an image", { ...GIF_REQ, image: "shots/page.png" }, {}]] as [string, Record<string, unknown>, R54Fx][]) {
    const d = tmp(); const ob = d + "pip/outbox";
    try {
      const fx = await r54Fixture(d, ob, "pip", req, o);
      Deno.writeTextFileSync(`${ob}/z-plain.json`, JSON.stringify(TG54_PLAIN));
      const x = await tg54Pass(d);
      assertEquals([x.u.calls.length, x.texts], [0, ["@pip: plain sibling"]], `${why}: nothing uploaded, and its words never went alone (VALIDITY: the plain one did)`);
      assert(exists(`${ob}/${fx.name}`) && !exists(`${ob}/sent/${fx.name}`) && !exists(`${ob}/failed/${fx.name}`), `${why}: still waiting in the outbox`);
    } finally { Deno.removeSync(d, { recursive: true }); }
  }
});

Deno.test("telegram v12.54: without a switch, a ticket for exactly this request, or with anything a model could add, the image waits in the outbox: nothing uploaded, no failure reported", async () => {
  const PNG = pic("png", 3000), PNGSHA = await sha256Hex(PNG);
  type Case = { why: string; fx?: R54Fx; over?: Partial<TelegramSettings> };
  const cases: Case[] = [
    { why: "no ticket", fx: { ticket: false } },
    { why: "a ticket for another file name", fx: { ticket: { name: "other.json" } } },
    { why: "a ticket for another project name", fx: { ticket: { project: "another" } } },
    { why: "a ticket for other request bytes", fx: { ticket: { raw: te.encode(JSON.stringify({ ...TG54_REQ, text: "something else" })) } } },
    { why: "the request rewritten after the ticket", fx: { rewrite: { ...TG54_REQ, text: "now says something else" } } },
    { why: "a ticket that says another project inside", fx: { ticket: { fields: { project: "another" } } } },
    { why: "a ticket whose v is 2", fx: { ticket: { fields: { v: 2 } } } },
    { why: "a ticket that is not JSON", fx: { ticket: { text: "{ not json" } } },
    { why: "the frozen picture missing", fx: { freeze: false } },
    { why: "the frozen picture changed since", fx: { corrupt: true } },
    { why: "the ticket naming a hash that is not PROMPIT's kind", fx: { ticket: { fields: { image_sha256: "../../x" } } } },
    { why: "the request itself carries image_sha256 (the very hash of the frozen picture)", fx: { req: { ...TG54_REQ, image_sha256: PNGSHA } } },
    { why: "the request itself carries image_ext", fx: { req: { ...TG54_REQ, image_ext: "png" } } },
    { why: "the request itself carries image_bytes", fx: { req: { ...TG54_REQ, image_bytes: PNG.length } } },
    { why: "the image is not a path (a number)", fx: { req: { ...TG54_REQ, image: 5 } } },
    { why: "a link in the text", fx: { req: { ...TG54_REQ, text: "see https://example.com/x" } } },
    { why: "images off (a ticket is there)", over: { images: false } },
    { why: "auto_send off (a ticket is there)", over: { auto_send: false } },
  ];
  // VALIDITY: the same fixture with nothing wrong goes, by itself, as a photo.
  const ok = tmp();
  try {
    const fx = await r54Fixture(ok, ok + "pip/outbox", "pip", TG54_REQ);
    Deno.writeTextFileSync(`${ok}pip/outbox/z-plain.json`, JSON.stringify(TG54_PLAIN));
    const x = await tg54Pass(ok);
    assertEquals([x.u.calls.map((c) => c.method), x.texts, exists(`${ok}pip/outbox/${fx.name}`)], [["sendPhoto"], ["@pip: plain sibling"], false], "VALIDITY: the fixture sends");
  } finally { Deno.removeSync(ok, { recursive: true }); }
  for (const c of cases) {
    const dir = tmp(); const outbox = dir + "pip/outbox";
    try {
      const fx = await r54Fixture(dir, outbox, "pip", TG54_REQ, c.fx);
      Deno.writeTextFileSync(`${outbox}/z-plain.json`, JSON.stringify(TG54_PLAIN));
      const before = Deno.readFileSync(`${outbox}/${fx.name}`);
      const x = await tg54Pass(dir, c.over);
      const autoOn = c.over?.auto_send !== false;
      assertEquals(x.u.calls.length, 0, `${c.why}: nothing uploaded`);
      assertEquals(x.texts, autoOn ? ["@pip: plain sibling"] : [], `${c.why}: ${autoOn ? "VALIDITY: the plain one beside it still went, so the auto path ran" : "nothing went as text either"}`);
      assert(exists(`${outbox}/${fx.name}`) && same(Deno.readFileSync(`${outbox}/${fx.name}`), before), `${c.why}: still in the outbox, untouched`);
      assert(!exists(`${outbox}/sent/${fx.name}`) && !exists(`${outbox}/failed/${fx.name}`), `${c.why}: neither sent nor failed`);
      assert(!ls(`${outbox}/approved`).some((n) => n.startsWith(fx.name)), `${c.why}: no claim left`);
      assertEquals([x.r.state.failed, x.r.state.last_error, x.r.messages.length], [0, null, 0], `${c.why}: not reported as a failure`);
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

Deno.test("telegram v12.54: a send by the rule counts against the day's cap like any other automatic one, and a request that waits for want of a ticket costs none", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    // Taken in name order: a0 has no ticket, a1 and a2 do.
    await r54Fixture(dir, outbox, "pip", { ...TG54_REQ, text: "zero" }, { name: "a0.json", ticket: false });
    await r54Fixture(dir, outbox, "pip", { ...TG54_REQ, text: "one" }, { name: "a1.json" });
    await r54Fixture(dir, outbox, "pip", { ...TG54_REQ, text: "two" }, { name: "a2.json" });
    const p1 = await tg54Pass(dir, { daily_cap: 1 });
    assertEquals(p1.u.calls.map((c) => (c.form.get("caption") as string)), ["@pip: one"], "VALIDITY: the first ticketed one went; the ticketless one before it cost no cap");
    assertEquals([p1.r.state.auto, p1.r.state.sent, p1.r.state.failed], [1, 1, 0]);
    assertEquals([exists(`${outbox}/a0.json`), exists(`${outbox}/a2.json`)], [true, true], "the next waits for tomorrow's cap, and is not a failure");
    const p2 = await tg54Pass(dir, { daily_cap: 1 }, p1.r.state);
    assertEquals([p2.u.calls.length, p2.r.state.auto, p2.r.state.failed], [0, 1, 0], "the cap is used up: the ruled one counted");
    const p3 = await tg54Pass(dir, { daily_cap: 2 }, p2.r.state);
    assertEquals(p3.u.calls.map((c) => (c.form.get("caption") as string)), ["@pip: two"], "VALIDITY: with room under the cap the waiting one goes");
    assertEquals([p3.r.state.auto, exists(`${outbox}/a0.json`), exists(`${outbox}/failed`)], [2, true, false], "and the ticketless one still waits, unfailed");
    // A plain one first and a ruled one after it, at a cap of one: the plain one used the cap.
    const d2 = tmp(); const o2 = d2 + "pip/outbox";
    try {
      Deno.mkdirSync(o2, { recursive: true });
      Deno.writeTextFileSync(`${o2}/a-plain.json`, JSON.stringify(TG54_PLAIN));
      await r54Fixture(d2, o2, "pip", TG54_REQ, { name: "b-pic.json" });
      const q1 = await tg54Pass(d2, { daily_cap: 1 });
      assertEquals([q1.texts, q1.u.calls.length, exists(`${o2}/b-pic.json`)], [["@pip: plain sibling"], 0, true], "the plain one took the cap; the ruled one waits");
      const q2 = await tg54Pass(d2, { daily_cap: 2 }, q1.r.state);
      assertEquals([q2.u.calls.length, q2.r.state.auto], [1, 2], "VALIDITY: at a cap of two both go");
    } finally { Deno.removeSync(d2, { recursive: true }); }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram v12.54: an approved reply with an image goes exactly as in v12.53, its receipt does not say it went by the rule, and the rule never reaches approved/ without an approval", async () => {
  for (const autoOn of [true]) {
    const dir = tmp(); const outbox = dir + "pip/outbox";
    try {
      Deno.mkdirSync(outbox + "/approved", { recursive: true });
      const png = pic("png", 3000), sha = await frozen(dir, png, "png");
      Deno.writeTextFileSync(`${outbox}/approved/a.json`, tgApproved({ image: "shots/page.png", image_sha256: sha, image_ext: "png" }));
      // A request in approved/ that names only a path, with a ticket made for its exact bytes: the rule is for PENDING requests.
      const rawB = te.encode(tgApproved({ image: "shots/page.png" }));
      Deno.writeFileSync(`${outbox}/approved/b.json`, rawB);
      await r54Ticket(dir, "pip", "b.json", rawB, { sha, ext: "png", bytes: png.length });
      const x = await tg54Pass(dir, { images: autoOn });
      assertEquals(x.u.calls.map((c) => c.method), ["sendPhoto"], "the approved one went as a photo, and only it");
      const f = x.u.calls[0].form;
      assertEquals([f.get("caption"), same(new Uint8Array(await (f.get("photo") as File).arrayBuffer()), png)], ["@pip: the page, as asked", true]);
      assertEquals(readJson(`${outbox}/sent/a.json`).courier, { at: TNOW.toISOString(), epoch: x.r.state.epoch, outcome: "sent", detail: `Telegram message ${ME}:7001` }, "exactly v12.53's receipt (v12.76: with its numbering): no auto, no image_by");
      assert(!JSON.stringify(readJson(`${outbox}/sent/a.json`)).includes("image_by"), "no mention of the rule anywhere");
      const refused = readJson(`${outbox}/failed/b.json`).courier as { detail: string };
      assert(/was not approved in PROMPIT's OUTBOX/.test(refused.detail), `the one without an approval failed as before: ${refused.detail}`);
      assertEquals([x.r.state.sent, x.r.state.failed, x.r.state.auto], [1, 1, 0], "no automatic send was counted");
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

/* ---- v12.54: Discord's auto path ------------------------------------------------------------------------------------------ */

const DC54_REQ = { kind: "message", to: "me", text: "a picture, by the rule", image: "shots/page.png" };
const DC54_PLAIN = { kind: "message", to: "me", text: "plain sibling" };
async function dc54Pass(dir: string, outbox: string, conn: ConnectorsFile, o: { day?: DiscordDay; img?: boolean; route?: Partial<DiscordRoute>; bot?: { token: string; call: DiscordBotCall } } = {}) {
  const route: DiscordRoute = { project: "proj", outbox, allow: ["team", "me"], ...o.route };
  const texts: string[] = [];
  const u = uploads();
  const r = await deliverDiscord(route, conn, { team: HOOK, me: HOOK }, o.day ?? freshDiscordDay(), now,
    (_u, b) => { texts.push(b.content); return Promise.resolve({ ok: true as const, id: "1" }); }, o.bot, o.img === false ? null : { dir, upload: u.upload });
  return { r, texts, u };
}
const conn54 = (over: Partial<ConnectorsFile["discord"]> = {}) => connFile(over);

Deno.test("discord v12.54: with images on and PROMPIT's ticket, a pending message with an image to the operator's own destination goes by itself with the FROZEN bytes, and its receipt says it went by the rule", async () => {
  const dir = tmp(); const outbox = dir + "proj/outbox";
  try {
    const decoy = pic("jpg", 777), decoyPath = `${dir}proj/shots/page.png`;
    Deno.mkdirSync(`${dir}proj/shots`, { recursive: true });
    Deno.writeFileSync(decoyPath, decoy);
    const fx = await r54Fixture(dir, outbox, "proj", { ...DC54_REQ, image: decoyPath });
    Deno.writeTextFileSync(`${outbox}/z-plain.json`, JSON.stringify(DC54_PLAIN));
    const x = await dc54Pass(dir, outbox, conn54());
    assertEquals(x.texts, ["plain sibling"], "VALIDITY: the auto path ran, and the plain one beside it went as text");
    assertEquals(x.u.calls.length, 1, "one upload, by itself");
    assertEquals(x.u.calls[0].target, { url: HOOK });
    assertEquals(x.u.calls[0].body, { content: "a picture, by the rule", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }, "mentions and link previews off, as for every post");
    assert(same(x.u.calls[0].img.bytes, fx.png) && x.u.calls[0].img.name === "image.png", "the FROZEN bytes, under the courier's name for them");
    assert(!same(fx.png, decoy), "VALIDITY: the picture at the request's path was a different one, and it was not read");
    assertEquals([x.r.sent.sort(), x.r.failed, x.r.stuck, x.r.blocked, x.r.day.auto, x.r.day.sent, x.r.day.failed], [[fx.name, "z-plain.json"].sort(), [], [], null, 2, 2, 0]);
    const rec = readJson(`${outbox}/sent/${fx.name}`);
    const courier = rec.courier as Record<string, unknown>;
    assertEquals([rec.decided, rec.decided_by, courier.outcome, courier.detail, courier.image_sha256, courier.image_by], ["approve", "auto-send", "sent", "Discord message 4242", fx.sha, "rule"], "the receipt says by whom");
    assert(!JSON.stringify(rec).includes("://"), "and holds no address");
    const plain = readJson(`${outbox}/sent/z-plain.json`).courier as Record<string, unknown>;
    assertEquals(["image_by" in plain, "image_sha256" in plain], [false, false], "a plain one's receipt has no image fields");
    assertEquals([exists(`${outbox}/${fx.name}`), ls(`${outbox}/approved`)], [false, []], "the request is filed, no claim left behind");
    assert(exists(`${dir}${OUTBOX_IMAGES_DIR}/${fx.sha}.png`), "the courier never deletes a frozen picture");
    // As the bot, to the operator's own channel: a reply stays a reply.
    const botConn: ConnectorsFile = { discord: { enabled: true, destinations: [{ name: "me", mine: true, kind: "bot", channel: CH, auto_send: true }], mine_daily_cap: 20, images: true }, routes: [] };
    const bo = dir + "proj/bot-outbox";
    const fb = await r54Fixture(dir, bo, "proj", { ...DC54_REQ, reply_to: sf(5) });
    const y = await dc54Pass(dir, bo, botConn, { route: { allow: ["me"] }, bot: { token: BOT_TOKEN, call: () => Promise.reject(new Error("a text post as the bot")) } });
    assertEquals(y.u.calls.length, 1, "VALIDITY: the bot's own channel works the same");
    assertEquals(y.u.calls[0].target, { channel: CH, token: BOT_TOKEN });
    assertEquals(y.u.calls[0].body.message_reference, { message_id: sf(5), fail_if_not_exists: false });
    assertEquals((readJson(`${bo}/sent/${fb.name}`).courier as { image_by: string }).image_by, "rule");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord v12.54: without a switch, a ticket for exactly this request, the operator's own destination, or with anything a model could add, the image waits in the outbox: nothing uploaded, no failure", async () => {
  const PNG = pic("png", 3000), PNGSHA = await sha256Hex(PNG);
  const meNoAuto: ConnectorsFile = { discord: { enabled: true, destinations: [{ name: "team", mine: false }, { name: "me", mine: true }], mine_daily_cap: 20, images: true }, routes: [] };
  type Case = { why: string; fx?: R54Fx; conn?: ConnectorsFile; img?: false; route?: Partial<DiscordRoute>; plain?: false };
  const cases: Case[] = [
    { why: "no ticket", fx: { ticket: false } },
    { why: "a ticket for another file name", fx: { ticket: { name: "other.json" } } },
    { why: "a ticket for another project (the route's is proj)", fx: { ticket: { project: "elsewhere" } } },
    { why: "a ticket for other request bytes", fx: { ticket: { raw: te.encode(JSON.stringify({ ...DC54_REQ, text: "something else" })) } } },
    { why: "the request rewritten after the ticket", fx: { rewrite: { ...DC54_REQ, text: "now says something else" } } },
    { why: "a ticket that says another project inside", fx: { ticket: { fields: { project: "elsewhere" } } } },
    { why: "a ticket whose v is 2", fx: { ticket: { fields: { v: 2 } } } },
    { why: "the frozen picture missing", fx: { freeze: false } },
    { why: "the frozen picture changed since", fx: { corrupt: true } },
    { why: "the request itself carries image_sha256 (the very hash of the frozen picture)", fx: { req: { ...DC54_REQ, image_sha256: PNGSHA } } },
    { why: "the request itself carries image_ext", fx: { req: { ...DC54_REQ, image_ext: "png" } } },
    { why: "the request itself carries image_bytes", fx: { req: { ...DC54_REQ, image_bytes: PNG.length } } },
    { why: "the image is not a path (an array)", fx: { req: { ...DC54_REQ, image: ["shots/page.png"] } } },
    { why: "a link in the text", fx: { req: { ...DC54_REQ, text: "see https://example.com/x" } } },
    { why: "a message to a destination that is not the operator's own", fx: { req: { ...DC54_REQ, to: "team" } } },
    { why: "a note (kind notify) that names an image", fx: { req: { kind: "notify", text: "fyi, with a picture", image: "shots/page.png" } } },
    { why: "images absent (a ticket is there)", conn: connFile({ images: undefined }) },
    { why: "the operator's destination without auto_send", conn: meNoAuto, plain: false },
    { why: "this caller handed in no image folder", img: false },
    { why: "a route that may not send to the operator's own destination", route: { allow: ["team"] }, plain: false },
  ];
  // VALIDITY: the same fixture with nothing wrong goes, by itself, with the frozen picture.
  const ok = tmp();
  try {
    const fx = await r54Fixture(ok, ok + "proj/outbox", "proj", DC54_REQ);
    Deno.writeTextFileSync(`${ok}proj/outbox/z-plain.json`, JSON.stringify(DC54_PLAIN));
    const x = await dc54Pass(ok, ok + "proj/outbox", conn54());
    assertEquals([x.u.calls.length, x.texts, exists(`${ok}proj/outbox/${fx.name}`)], [1, ["plain sibling"], false], "VALIDITY: the fixture sends");
  } finally { Deno.removeSync(ok, { recursive: true }); }
  for (const c of cases) {
    const dir = tmp(); const outbox = dir + "proj/outbox";
    try {
      const fx = await r54Fixture(dir, outbox, "proj", DC54_REQ, c.fx);
      Deno.writeTextFileSync(`${outbox}/z-plain.json`, JSON.stringify(DC54_PLAIN));
      const before = Deno.readFileSync(`${outbox}/${fx.name}`);
      const x = await dc54Pass(dir, outbox, c.conn ?? conn54(), { img: c.img, route: c.route });
      const plainGoes = c.plain !== false;
      assertEquals(x.u.calls.length, 0, `${c.why}: nothing uploaded`);
      assertEquals(x.texts, plainGoes ? ["plain sibling"] : [], `${c.why}: ${plainGoes ? "VALIDITY: the plain one beside it still went, so the auto path ran" : "nothing went as text either"}`);
      assert(exists(`${outbox}/${fx.name}`) && same(Deno.readFileSync(`${outbox}/${fx.name}`), before), `${c.why}: still in the outbox, untouched`);
      assert(!exists(`${outbox}/sent/${fx.name}`) && !exists(`${outbox}/failed/${fx.name}`), `${c.why}: neither sent nor failed`);
      assert(!ls(`${outbox}/approved`).some((n) => n.startsWith(fx.name)), `${c.why}: no claim left`);
      assertEquals([x.r.failed, x.r.stuck, x.r.blocked, x.r.day.failed, x.r.day.last_error], [[], [], null, 0, null], `${c.why}: not reported as a failure`);
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

Deno.test("discord v12.54: a send by the rule counts against the day's cap like any other automatic one, and a request that waits for want of a ticket costs none", async () => {
  const dir = tmp(); const outbox = dir + "proj/outbox";
  try {
    await r54Fixture(dir, outbox, "proj", { ...DC54_REQ, text: "one" }, { name: "a1.json" });
    const p1 = await dc54Pass(dir, outbox, conn54({ mine_daily_cap: 1 }));
    assertEquals([p1.u.calls.map((c) => c.body.content), p1.r.day.auto], [["one"], 1], "VALIDITY: the first ruled one went and counted");
    // Two more: one ticketed, one not. At a cap of one neither goes; neither is a failure.
    await r54Fixture(dir, outbox, "proj", { ...DC54_REQ, text: "two" }, { name: "a2.json" });
    await r54Fixture(dir, outbox, "proj", { ...DC54_REQ, text: "zero" }, { name: "a0.json", ticket: false });
    const p2 = await dc54Pass(dir, outbox, conn54({ mine_daily_cap: 1 }), { day: p1.r.day });
    assertEquals([p2.u.calls.length, p2.texts.length, p2.r.day.auto, p2.r.day.failed, p2.r.failed], [0, 0, 1, 0, []], "the cap is used up: the ruled one counted");
    assertEquals([exists(`${outbox}/a2.json`), exists(`${outbox}/a0.json`)], [true, true]);
    // With room, the ticketed one goes and the ticketless one costs nothing and still waits.
    const p3 = await dc54Pass(dir, outbox, conn54({ mine_daily_cap: 2 }), { day: p2.r.day });
    assertEquals([p3.u.calls.map((c) => c.body.content), p3.r.day.auto, exists(`${outbox}/a0.json`), exists(`${outbox}/failed`)], [["two"], 2, true, false], "VALIDITY: with room under the cap the waiting one goes");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord v12.54: an approved message with an image goes exactly as in v12.53, its receipt does not say it went by the rule, and the rule never reaches approved/ without an approval", async () => {
  for (const autoOn of [true]) {
    const dir = tmp(); const outbox = dir + "proj/outbox";
    try {
      Deno.mkdirSync(outbox + "/approved", { recursive: true });
      const png = pic("png", 5000), sha = await frozen(dir, png, "png");
      Deno.writeTextFileSync(`${outbox}/approved/a.json`, approved({ image: "shots/page.png", image_sha256: sha, image_ext: "png" }));
      const rawB = te.encode(approved({ image: "shots/page.png" }));
      Deno.writeFileSync(`${outbox}/approved/b.json`, rawB);
      await r54Ticket(dir, "proj", "b.json", rawB, { sha, ext: "png", bytes: png.length });
      const x = await dc54Pass(dir, outbox, autoOn ? conn54() : connFile());
      assertEquals([x.r.sent, x.u.calls.length, x.texts], [["a.json"], 1, []], "the approved one was uploaded, and only it");
      assertEquals(x.u.calls[0].target, { url: HOOK });
      assert(same(x.u.calls[0].img.bytes, png), "the frozen bytes");
      const rec = readJson(`${outbox}/sent/a.json`);
      assertEquals(Object.keys(rec.courier as object), ["at", "outcome", "detail"], "v12.53's receipt: no image fields");
      assert(!JSON.stringify(rec).includes("image_by") && rec.decided_by === "operator", "no mention of the rule anywhere, and the approval is still the operator's");
      assertEquals(x.r.failed.map((f) => f.name), ["b.json"]);
      assert(/was not approved in PROMPIT's OUTBOX/.test(x.r.failed[0].why), `the one without an approval failed as before: ${x.r.failed[0].why}`);
      assertEquals(x.r.day.auto, 0, "no automatic send was counted");
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

Deno.test("discord (8 December 2026): the status says images when they are on, and never images_auto, whatever an old file holds", () => {
  const conn = (d: Partial<ConnectorsFile["discord"]> & Record<string, unknown>): ConnectorsFile => ({ discord: { enabled: true, destinations: [{ name: "me", mine: true }], mine_daily_cap: 20, ...d }, routes: [] });
  const status = (c: ConnectorsFile) => discordStatus(c, {}, freshDiscordDay("d"), { net: true, unreadable: [], imagesNet: true });
  assertEquals([status(conn({ images: true })).images, "images_auto" in status(conn({ images: true }))], [true, false], "VALIDITY: images on says so");
  // Through the parser, the way the courier really reads it.
  const parsed = (o: Record<string, unknown>) => status(parseConnectorsFile(JSON.stringify({ discord: { enabled: true, destinations: [{ name: "me", mine: true }], mine_daily_cap: 3, ...o }, routes: [] })) as ConnectorsFile);
  assertEquals(["images_auto" in parsed({ images: true, images_auto: true }), parsed({ images: true, images_auto: true }).images], [false, true], "an old file's images_auto is not kept");
});

/* ---- v12.54: Email's auto path ---------------------------------------------------------------------------------------------- */

const EM54_REQ = { kind: "email", subject: "The page, by the rule", body: "Attached.", image: "shots/page.png" };
const EM54_PLAIN = { kind: "email", subject: "plain", body: "plain sibling" };
const EM54_ON: Partial<EmailSettings> = { auto_send: true, images: true };
async function em54Pass(dir: string, over: Partial<EmailSettings> = {}, st: EmailState = placed({ pass_n: 1 })) {
  const box = mailbox([]);
  const r = await emailPass(dir, emSettings(dir, { ...EM54_ON, ...over }), PASS, st, TNOW, NOLEGACY, box.io, all, {});
  return { r, box };
}
/** The picture in a sent message of two parts, or null when the message has no such part. */
function em54Image(mime: string): Uint8Array | null {
  const boundary = /Content-Type: multipart\/mixed; boundary="([^"]+)"/.exec(mime)?.[1];
  if (!boundary) return null;
  const chunks = mime.split("--" + boundary);
  return chunks.length === 4 && /Content-Type: image\/png; name="image\.png"/.test(chunks[2]) ? base64Bytes(chunks[2].split("\r\n\r\n")[1], IMAGE_MAX_BYTES) : null;
}

Deno.test("email v12.54: with images on and PROMPIT's ticket, a pending email with an image goes by itself to the operator's own address, one message of two parts with the FROZEN bytes", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    const decoy = pic("jpg", 777), decoyPath = `${dir}pip/shots/page.png`;
    Deno.mkdirSync(`${dir}pip/shots`, { recursive: true });
    Deno.writeFileSync(decoyPath, decoy);
    const fx = await r54Fixture(dir, outbox, "pip", { ...EM54_REQ, image: decoyPath });
    Deno.writeTextFileSync(`${outbox}/z-plain.json`, JSON.stringify(EM54_PLAIN));
    const x = await em54Pass(dir);
    assertEquals(x.box.sent.length, 2, "VALIDITY: the auto path ran: the picture's email and the plain one beside it");
    const [withPic, plain] = x.box.sent;
    assertEquals([withPic.to, plain.to], [[OWNER], [OWNER]], "to the operator's own address, as a request with no `to` always went");
    const got = em54Image(withPic.mime);
    assert(got && same(got, fx.png), "the FROZEN bytes, attached under the courier's name for them");
    assert(!same(fx.png, decoy), "VALIDITY: the picture at the request's path was a different one");
    assert(!withPic.mime.includes(decoyPath) && !withPic.mime.includes("pip/shots"), "the path in the project is not in the mail");
    assert(!/multipart/.test(plain.mime), "the plain one is the plain message it always was");
    const courier = readJson(`${outbox}/sent/${fx.name}`).courier as Record<string, unknown>;
    assertEquals([courier.outcome, courier.auto, courier.image_sha256, courier.image_by], ["sent", true, fx.sha, "rule"], "the receipt says which picture went and by whom");
    const plainRec = readJson(`${outbox}/sent/z-plain.json`).courier as Record<string, unknown>;
    assertEquals(["image_by" in plainRec, "image_sha256" in plainRec], [false, false], "a plain one's receipt has no image fields");
    assertEquals([x.r.state.sent, x.r.state.auto, x.r.state.failed, x.r.messages.length, x.r.status.images, "images_auto" in x.r.status], [2, 2, 0, 0, true, false]);
    assertEquals([exists(`${outbox}/${fx.name}`), ls(`${outbox}/approved`)], [false, []], "the request is filed, no claim left behind");
    assert(exists(`${dir}${OUTBOX_IMAGES_DIR}/${fx.sha}.png`), "the courier never deletes a frozen picture");
    assert(!JSON.stringify([x.r.state, x.r.status]).includes(PASS), "the app password is in no state and no status");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.54: without a switch, a ticket for exactly this request, the operator's own address, or with anything a model could add, the image waits in the outbox: nothing sent, no failure", async () => {
  const PNG = pic("png", 3000), PNGSHA = await sha256Hex(PNG);
  type Case = { why: string; fx?: R54Fx; over?: Partial<EmailSettings> };
  const cases: Case[] = [
    { why: "no ticket", fx: { ticket: false } },
    { why: "a ticket for another file name", fx: { ticket: { name: "other.json" } } },
    { why: "a ticket for another project name", fx: { ticket: { project: "another" } } },
    { why: "a ticket for other request bytes", fx: { ticket: { raw: te.encode(JSON.stringify({ ...EM54_REQ, body: "something else" })) } } },
    { why: "the request rewritten after the ticket", fx: { rewrite: { ...EM54_REQ, body: "now says something else" } } },
    { why: "a ticket that says another project inside", fx: { ticket: { fields: { project: "another" } } } },
    { why: "a ticket whose v is 2", fx: { ticket: { fields: { v: 2 } } } },
    { why: "the frozen picture missing", fx: { freeze: false } },
    { why: "the frozen picture changed since", fx: { corrupt: true } },
    { why: "the request itself carries image_sha256 (the very hash of the frozen picture)", fx: { req: { ...EM54_REQ, image_sha256: PNGSHA } } },
    { why: "the request itself carries image_ext", fx: { req: { ...EM54_REQ, image_ext: "png" } } },
    { why: "the request itself carries image_bytes", fx: { req: { ...EM54_REQ, image_bytes: PNG.length } } },
    { why: "the image is not a path (an object)", fx: { req: { ...EM54_REQ, image: { path: "shots/page.png" } } } },
    { why: "a link in the body", fx: { req: { ...EM54_REQ, body: "see https://example.com/x" } } },
    { why: "a link in the subject", fx: { req: { ...EM54_REQ, subject: "see www.example.com" } } },
    { why: "an address that is not the operator's own", fx: { req: { ...EM54_REQ, to: ["someone@example.org"] } } },
    { why: "images off (a ticket is there)", over: { images: false } },
    { why: "auto_send off (a ticket is there)", over: { auto_send: false } },
  ];
  // VALIDITY: the same fixture with nothing wrong goes, by itself, with the frozen picture.
  const ok = tmp();
  try {
    const fx = await r54Fixture(ok, ok + "pip/outbox", "pip", EM54_REQ);
    Deno.writeTextFileSync(`${ok}pip/outbox/z-plain.json`, JSON.stringify(EM54_PLAIN));
    const x = await em54Pass(ok);
    assertEquals([x.box.sent.length, exists(`${ok}pip/outbox/${fx.name}`)], [2, false], "VALIDITY: the fixture sends");
    assert(em54Image(x.box.sent[0].mime) !== null, "VALIDITY: and the first of the two carries the picture");
  } finally { Deno.removeSync(ok, { recursive: true }); }
  for (const c of cases) {
    const dir = tmp(); const outbox = dir + "pip/outbox";
    try {
      const fx = await r54Fixture(dir, outbox, "pip", EM54_REQ, c.fx);
      Deno.writeTextFileSync(`${outbox}/z-plain.json`, JSON.stringify(EM54_PLAIN));
      const before = Deno.readFileSync(`${outbox}/${fx.name}`);
      const x = await em54Pass(dir, c.over);
      const autoOn = c.over?.auto_send !== false;
      assertEquals(x.box.sent.filter((m) => /multipart/.test(m.mime)).length, 0, `${c.why}: nothing with a picture sent`);
      assertEquals(x.box.sent.length, autoOn ? 1 : 0, `${c.why}: ${autoOn ? "VALIDITY: the plain one beside it still went, so the auto path ran" : "nothing went at all"}`);
      assert(exists(`${outbox}/${fx.name}`) && same(Deno.readFileSync(`${outbox}/${fx.name}`), before), `${c.why}: still in the outbox, untouched`);
      assert(!exists(`${outbox}/sent/${fx.name}`) && !exists(`${outbox}/failed/${fx.name}`), `${c.why}: neither sent nor failed`);
      assert(!ls(`${outbox}/approved`).some((n) => n.startsWith(fx.name)), `${c.why}: no claim left`);
      assertEquals([x.r.state.failed, x.r.state.last_error, x.r.messages.length], [0, null, 0], `${c.why}: not reported as a failure`);
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

Deno.test("email v12.54: a send by the rule counts against the day's cap like any other automatic one, and a request that waits for want of a ticket costs none", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    // Taken in name order: a0 has no ticket, a1 and a2 do.
    await r54Fixture(dir, outbox, "pip", { ...EM54_REQ, subject: "zero" }, { name: "a0.json", ticket: false });
    await r54Fixture(dir, outbox, "pip", { ...EM54_REQ, subject: "one" }, { name: "a1.json" });
    await r54Fixture(dir, outbox, "pip", { ...EM54_REQ, subject: "two" }, { name: "a2.json" });
    const subjectOf = (mime: string) => /^Subject: (.*)$/m.exec(mime)?.[1]?.trim() ?? "";
    const p1 = await em54Pass(dir, { daily_cap: 1 });
    assertEquals(p1.box.sent.map((m) => [subjectOf(m.mime), em54Image(m.mime) !== null]), [["one", true]], "VALIDITY: the first ticketed one went; the ticketless one before it cost no cap");
    assertEquals([p1.r.state.auto, p1.r.state.sent, p1.r.state.failed], [1, 1, 0]);
    assertEquals([exists(`${outbox}/a0.json`), exists(`${outbox}/a2.json`)], [true, true], "the next waits for tomorrow's cap, and is not a failure");
    const p2 = await em54Pass(dir, { daily_cap: 1 }, { ...p1.r.state, pass_n: 1 });
    assertEquals([p2.box.sent.length, p2.r.state.auto, p2.r.state.failed], [0, 1, 0], "the cap is used up: the ruled one counted");
    const p3 = await em54Pass(dir, { daily_cap: 2 }, { ...p2.r.state, pass_n: 1 });
    assertEquals(p3.box.sent.map((m) => subjectOf(m.mime)), ["two"], "VALIDITY: with room under the cap the waiting one goes");
    assertEquals([p3.r.state.auto, exists(`${outbox}/a0.json`), exists(`${outbox}/failed`)], [2, true, false], "and the ticketless one still waits, unfailed");
    // A plain one first and a ruled one after it, at a cap of one: the plain one used the cap.
    const d2 = tmp(); const o2 = d2 + "pip/outbox";
    try {
      Deno.mkdirSync(o2, { recursive: true });
      Deno.writeTextFileSync(`${o2}/a-plain.json`, JSON.stringify(EM54_PLAIN));
      await r54Fixture(d2, o2, "pip", EM54_REQ, { name: "b-pic.json" });
      const q1 = await em54Pass(d2, { daily_cap: 1 });
      assertEquals([q1.box.sent.length, em54Image(q1.box.sent[0].mime), exists(`${o2}/b-pic.json`)], [1, null, true], "the plain one took the cap; the ruled one waits");
      const q2 = await em54Pass(d2, { daily_cap: 2 }, { ...q1.r.state, pass_n: 1 });
      assertEquals([q2.box.sent.length, q2.r.state.auto], [1, 2], "VALIDITY: at a cap of two both go");
    } finally { Deno.removeSync(d2, { recursive: true }); }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.54: an approved email with an image goes exactly as in v12.53, its receipt does not say it went by the rule, and the rule never reaches approved/ without an approval", async () => {
  for (const autoOn of [true]) {
    const dir = tmp(); const outbox = dir + "pip/outbox";
    try {
      Deno.mkdirSync(outbox + "/approved", { recursive: true });
      const png = pic("png", 3000), sha = await frozen(dir, png, "png");
      Deno.writeTextFileSync(`${outbox}/approved/a.json`, emApproved({ image: "shots/page.png", image_sha256: sha, image_ext: "png" }));
      const rawB = te.encode(emApproved({ image: "shots/page.png" }));
      Deno.writeFileSync(`${outbox}/approved/b.json`, rawB);
      await r54Ticket(dir, "pip", "b.json", rawB, { sha, ext: "png", bytes: png.length });
      const x = await em54Pass(dir, { images: autoOn });
      assertEquals(x.box.sent.length, 1, "only the approved one went");
      const got = em54Image(x.box.sent[0].mime);
      assert(got && same(got, png), "with the frozen bytes");
      assertEquals(x.box.sent[0].to, [OWNER]);
      const rec = readJson(`${outbox}/sent/a.json`);
      assertEquals(Object.keys(rec.courier as object), ["at", "outcome", "detail"], "v12.53's receipt: no auto, no image fields");
      assert(!JSON.stringify(rec).includes("image_by"), "no mention of the rule anywhere");
      assert(/was not approved in PROMPIT's OUTBOX/.test(Deno.readTextFileSync(`${outbox}/failed/b.json`)), "the one without an approval failed as before");
      assertEquals([x.r.state.sent, x.r.state.failed, x.r.state.auto], [1, 1, 0], "no automatic send was counted");
    } finally { Deno.removeSync(dir, { recursive: true }); }
  }
});

/* ---- v12.85: one video out --------------------------------------------------------------------------------------------
 * Appended tests. A video goes out only with the operator's approval, never by a rule, and only as the bytes PROMPIT froze
 * then (outbox-videos/<sha256>.webm), checked again before each send: the hash its name says, a WebM by its first bytes,
 * within what that connector takes, and within today's VIDEOS_PER_DAY. They use the helpers above and add their own. */
import {
  approvedVideo, frozenVideo, namesVideo, isWebm, fileMime, VIDEO_MAX_BYTES, TELEGRAM_VIDEO_MAX_BYTES, DISCORD_VIDEO_MAX_BYTES, EMAIL_VIDEO_MAX_BYTES,
  VIDEOS_PER_DAY, OUTBOX_VIDEOS_DIR, WEBM_HEAD_BYTES, VIDEO_MIME, type FrozenVideo,
} from "./images.ts";
import { discordUpload } from "./discord.ts";

/** Bytes that open as a WebM does: the EBML magic, then a header whose DocType is `doc`; `n` long, and two sizes differ. */
function webm(n = 4096, doc = "webm"): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 13 + n) & 0xff;
  b.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0xf2, 0x81, 0x04, 0x42, 0xf3, 0x81, 0x08,
    0x42, 0x82, 0x80 | doc.length, ...[...doc].map((c) => c.charCodeAt(0)), 0x42, 0x87, 0x81, 0x04, 0x42, 0x85, 0x81, 0x02]);
  return b;
}
/** Freeze `bytes` as PROMPIT does at an approval, under the name `as` (their own hash unless a test says otherwise). */
async function frozenClip(dir: string, bytes: Uint8Array, as?: string): Promise<string> {
  const sha = as ?? await sha256Hex(bytes);
  Deno.mkdirSync(dir + OUTBOX_VIDEOS_DIR, { recursive: true });
  Deno.writeFileSync(`${dir}${OUTBOX_VIDEOS_DIR}/${sha}.webm`, bytes);
  return sha;
}
/** A frozen video of `size` bytes without writing them: a WebM's header, then a hole. */
function bigClip(dir: string, sha: string, size: number): void {
  Deno.mkdirSync(dir + OUTBOX_VIDEOS_DIR, { recursive: true });
  const p = `${dir}${OUTBOX_VIDEOS_DIR}/${sha}.webm`;
  Deno.writeFileSync(p, webm(64));
  Deno.truncateSync(p, size);
}

Deno.test("images v12.85: the courier sends a video only as PROMPIT froze it at the approval: by its hash, a plain file, a WebM by its first bytes, within what that connector takes and within today's ten", async () => {
  assertEquals([WEBM_HEAD_BYTES, VIDEOS_PER_DAY, VIDEO_MIME], [64, 10, "video/webm"]);
  assertEquals([VIDEO_MAX_BYTES, TELEGRAM_VIDEO_MAX_BYTES, DISCORD_VIDEO_MAX_BYTES, EMAIL_VIDEO_MAX_BYTES], [50 * 1024 * 1024, 50 * 1024 * 1024, 20 * 1024 * 1024, 18 * 1024 * 1024],
    "one size per connector, and the largest is what PROMPIT reads at most");
  // What a WebM is: the EBML magic, and the DocType "webm" or "matroska" in the first 64 bytes. Never a name.
  const late = new Uint8Array(200); late.set([0x1a, 0x45, 0xdf, 0xa3]); late.set(te.encode("webm"), 80);
  const samples: [string, Uint8Array, boolean][] = [["webm", webm(), true], ["matroska", webm(500, "matroska"), true], ["another DocType", webm(500, "mkvx"), false],
    ["the DocType past the header", late, false], ["no magic", te.encode("webm matroska"), false], ["a PNG", pic("png", 200), false], ["the magic alone", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), false], ["empty", new Uint8Array(0), false]];
  for (const [what, b, want] of samples) assertEquals(isWebm(b), want, what);
  const dir = tmp();
  try {
    const clip = webm(6000), sha = await frozenClip(dir, clip);
    const got = await frozenVideo(dir, sha, TELEGRAM_VIDEO_MAX_BYTES, "Telegram");
    assert("bytes" in got && same(got.bytes, clip) && got.name === "video.webm" && got.ext === "webm" && fileMime(got) === "video/webm", "VALIDITY: the frozen video is found, typed as a video");
    assert("bytes" in await frozenVideo(dir.replace(/\/$/, ""), sha, TELEGRAM_VIDEO_MAX_BYTES, "Telegram"), "with or without the folder's last slash");
    // Nothing a model wrote decides which file is read: a hash, never a path.
    for (const s of ["../../courier", sha.toUpperCase(), sha.slice(1), `../${sha}`, 5, undefined]) {
      const r = await frozenVideo(dir, s, TELEGRAM_VIDEO_MAX_BYTES, "Telegram");
      assert("error" in r && /not named the way PROMPIT names one/.test(r.error), JSON.stringify([s, r]));
    }
    // Not there; changed since (its hash); its hash right and still no WebM (its first bytes).
    assert(/is not there/.test((await frozenVideo(dir, "0".repeat(64), TELEGRAM_VIDEO_MAX_BYTES, "Telegram") as { error: string }).error));
    await frozenClip(dir, webm(6001), sha);
    assert(/not the one that was approved/.test((await frozenVideo(dir, sha, TELEGRAM_VIDEO_MAX_BYTES, "Telegram") as { error: string }).error), "a frozen file that changed is not sent");
    const notWebm = te.encode("MZ a program, named as a video"), nsha = await frozenClip(dir, notWebm);
    assert(/not a WebM file \(by its first bytes\)/.test((await frozenVideo(dir, nsha, TELEGRAM_VIDEO_MAX_BYTES, "Telegram") as { error: string }).error), "its hash matches its name, and it still does not go");
    await frozenClip(dir, clip, sha);
    // A link where the frozen file should be is not read (off Windows: making one there needs a privilege).
    if (Deno.build.os !== "windows") {
      const real = webm(6100), rsha = await sha256Hex(real);
      Deno.writeFileSync(`${dir}elsewhere.webm`, real);
      Deno.symlinkSync(`${dir}elsewhere.webm`, `${dir}${OUTBOX_VIDEOS_DIR}/${rsha}.webm`);
      assert(/not a plain file/.test(String((await frozenVideo(dir, rsha, TELEGRAM_VIDEO_MAX_BYTES, "Telegram") as { error?: string }).error)), "a link is not the file PROMPIT froze");
    }
    // Each connector's own size, decided before a byte is read.
    const big = "b".repeat(64);
    bigClip(dir, big, DISCORD_VIDEO_MAX_BYTES + 1024 * 1024);
    assertEquals(await frozenVideo(dir, big, DISCORD_VIDEO_MAX_BYTES, "Discord"), { error: "the video is 21.0 MB; Discord takes 20.0 MB at most" });
    assertEquals(await frozenVideo(dir, big, EMAIL_VIDEO_MAX_BYTES, "Email"), { error: "the video is 21.0 MB; Email takes 18.0 MB at most" });
    assert(/not the one that was approved/.test((await frozenVideo(dir, big, TELEGRAM_VIDEO_MAX_BYTES, "Telegram") as { error: string }).error), "VALIDITY: within Telegram's size it is read, and refused only for its hash");
    bigClip(dir, big, TELEGRAM_VIDEO_MAX_BYTES + 1);
    assertEquals(await frozenVideo(dir, big, TELEGRAM_VIDEO_MAX_BYTES, "Telegram"), { error: "the video is 50.0 MB; Telegram takes 50.0 MB at most" });
    // approvedVideo: none named; both; the switch; never approved; today's ten; then the frozen file, never the path.
    const rec = { kind: "telegram", text: "t", video: "clips/walk.webm", video_sha256: sha, video_bytes: clip.length };
    assertEquals(await approvedVideo(dir, { kind: "telegram", text: "hi" }, true, "Telegram", TELEGRAM_VIDEO_MAX_BYTES, 0), null);
    assertEquals(await approvedVideo(dir, { ...rec, image: "a.png" }, true, "Telegram", TELEGRAM_VIDEO_MAX_BYTES, 0), { error: "a request carries one image or one video, never both" });
    assertEquals(await approvedVideo(dir, rec, false, "Telegram", TELEGRAM_VIDEO_MAX_BYTES, 0), { error: "videos are switched off for Telegram (DEPLOY, Telegram)" });
    assertEquals(await approvedVideo(dir, { video: "clips/walk.webm" }, true, "Discord", DISCORD_VIDEO_MAX_BYTES, 0), { error: "its video was not approved in PROMPIT's OUTBOX" });
    assertEquals(await approvedVideo(dir, rec, true, "Email", EMAIL_VIDEO_MAX_BYTES, VIDEOS_PER_DAY), { error: "today's limit of 10 videos through Email is reached, so it was not sent" });
    const ok = await approvedVideo(dir, { ...rec, video: "C:/Windows/win.ini" }, true, "Email", EMAIL_VIDEO_MAX_BYTES, VIDEOS_PER_DAY - 1);
    assert(ok && "video" in ok && same(ok.video.bytes, clip), "the path a model wrote is never opened, and the tenth of the day goes");
    assertEquals([namesVideo({}), namesVideo({ video: "" }), namesVideo({ video: null }), namesVideo({ video: "a.webm" }), namesVideo({ video_sha256: sha }), namesVideo({ video_bytes: 1 })], [false, false, false, true, true, true]);
    assert(exists(`${dir}${OUTBOX_VIDEOS_DIR}/${sha}.webm`), "the courier never deletes a frozen video: PROMPIT clears the ones nothing names");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("images v12.85: the videos switch is read from connectors.json for Telegram, Email and Discord: only the boolean true, absent is off, and it is not the images switch", () => {
  const m = [{ address: "pip", project: "pip", outbox: "/x/outbox" }];
  const tgS = (o: Record<string, unknown>) => parseTelegramSettings({ enabled: true, allow_ids: [ME], members: m, ...o })!;
  assertEquals([tgS({}).videos, tgS({ videos: "yes" }).videos, tgS({ videos: 1 }).videos, tgS({ videos: true }).videos, tgS({ images: true }).videos, tgS({ videos: true }).images], [false, false, false, true, false, false]);
  const e = { enabled: true, address: "bot@gmail.com", mine: ["me@gmail.com"], members: [{ address: "pip", project: "p", outbox: "/o" }] };
  assertEquals([parseEmailSettings(e)!.videos, parseEmailSettings({ ...e, videos: "true" })!.videos, parseEmailSettings({ ...e, videos: true })!.videos, parseEmailSettings({ ...e, images: true })!.videos], [false, false, true, false]);
  const d = (o: Record<string, unknown>) => {
    const r = parseConnectorsFile(JSON.stringify({ discord: { enabled: true, destinations: [{ name: "me", mine: true }], mine_daily_cap: 3, ...o }, routes: [] }));
    assert(!("error" in r), "VALIDITY: the file was read: " + JSON.stringify(r));
    return (r as ConnectorsFile).discord.videos ?? null;
  };
  assertEquals([d({}), d({ videos: "yes" }), d({ videos: 1 }), d({ images: true }), d({ videos: true })], [null, null, null, null, true]);
  // What THIS courier does, for DEPLOY: on, and how many went today.
  const conn = (videos: boolean): ConnectorsFile => ({ discord: { enabled: true, destinations: [{ name: "me", mine: true }], mine_daily_cap: 20, ...(videos ? { videos: true as const } : {}) }, routes: [] });
  const on = discordStatus(conn(true), {}, { ...freshDiscordDay("d"), videos: 3 }, { net: true, unreadable: [] });
  const off = discordStatus(conn(false), {}, { ...freshDiscordDay("d"), videos: 3 }, { net: true, unreadable: [] });
  assertEquals([on.videos, on.videos_today, "videos" in off, "videos_today" in off], [true, 3, false, false]);
});

const tgClip = (o: Record<string, unknown>) => tgApproved({ text: "the walk, as asked", ...o });

Deno.test("telegram v12.85: an approved reply with a video goes by sendVideo, its text as the caption, the frozen bytes exactly, and nothing else in its place; refused when too large, off, over today's ten, never approved or beside an image; never by itself", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const clip = webm(9000), sha = await frozenClip(dir, clip);
    const on: Partial<TelegramSettings> = { videos: true };
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, tgClip({ video: "clips/walk.webm", video_sha256: sha, video_bytes: clip.length }));
    const t1 = tg([]), u1 = tgUploads();
    const r1 = await telegramPass(dir, tgSettings(dir, on), TG, undefined, TNOW, t1.call, all, { upload: u1.upload });
    assertEquals([u1.calls.map((c) => c.method), t1.calls.filter((c) => c.method === "sendMessage").length, r1.state.sent, r1.state.videos], [["sendVideo"], 0, 1, 1]);
    const f = u1.calls[0].form;
    assertEquals([[...f.keys()].sort(), f.get("chat_id"), f.get("caption")], [["caption", "chat_id", "video"], ME, "@pip: the walk, as asked"], "one form: the chat, the caption with the Prop's address in front, and the file");
    const v = f.get("video") as File;
    assert(same(new Uint8Array(await v.arrayBuffer()), clip) && v.name === "video.webm" && v.type === "video/webm", "the frozen bytes, under the courier's own name, as video/webm");
    assertEquals(readJson(`${outbox}/sent/a.json`).courier, { at: TNOW.toISOString(), epoch: r1.state.epoch, outcome: "sent", detail: `Telegram message ${ME}:7001` });
    assertEquals([r1.status.videos, (r1.status.today as Record<string, unknown>).videos], [true, 1], "DEPLOY is told what THIS courier does, and how many went today");
    assert(exists(`${dir}${OUTBOX_VIDEOS_DIR}/${sha}.webm`), "sent, and the frozen video is left where it is");
    // Telegram refuses it: filed as failed with Telegram's reason, said on the phone, and nothing else is tried.
    Deno.writeTextFileSync(`${outbox}/approved/b.json`, tgClip({ video: "x.webm", video_sha256: sha }));
    const u2 = tgUploads(() => ({ status: 400, body: { ok: false, description: "Bad Request: wrong file" } }));
    const t2 = tg([]);
    const r2 = await telegramPass(dir, tgSettings(dir, on), TG, r1.state, TNOW, t2.call, all, { upload: u2.upload });
    assertEquals([u2.calls.map((c) => c.method), t2.calls.filter((c) => c.method === "sendMessage").length, r2.state.sent, r2.state.videos], [["sendVideo"], 0, 1, 1], "no sendDocument, no text in its place, and a refusal is not counted");
    assert(/Telegram answered 400/.test(String((readJson(`${outbox}/failed/b.json`).courier as { detail: string }).detail)));
    assert(r2.messages.some((m) => m.title === "Telegram message NOT sent" && m.message.startsWith("b.json: ")), JSON.stringify(r2.messages));
    // Refused, each for its own reason: nothing uploaded, nothing sent as text instead, and the phone told.
    const big = "c".repeat(64);
    bigClip(dir, big, TELEGRAM_VIDEO_MAX_BYTES + 1);
    const cases: [string, string, Partial<TelegramSettings>, TelegramState | undefined, RegExp][] = [
      ["off.json", tgClip({ video: "x.webm", video_sha256: sha }), {}, undefined, /^videos are switched off for Telegram \(DEPLOY, Telegram\)$/],
      ["nosha.json", tgClip({ video: "x.webm" }), on, undefined, /^its video was not approved in PROMPIT's OUTBOX$/],
      ["big.json", tgClip({ video: "x.webm", video_sha256: big }), on, undefined, /^the video is 50\.0 MB; Telegram takes 50\.0 MB at most$/],
      ["long.json", tgClip({ text: "x".repeat(TELEGRAM_CAPTION_TEXT_MAX + 1), video: "x.webm", video_sha256: sha }), on, undefined, /^text longer than 950 characters, the most that goes with a video$/],
      ["both.json", tgClip({ image: "a.png", image_sha256: "a".repeat(64), image_ext: "png", video: "x.webm", video_sha256: sha }), on, undefined, /^a request carries one image or one video, never both$/],
      ["tenth.json", tgClip({ video: "x.webm", video_sha256: sha }), on, { ...r1.state, videos: VIDEOS_PER_DAY }, /^today's limit of 10 videos through Telegram is reached, so it was not sent$/],
    ];
    for (const [name, raw, over, st, why] of cases) {
      Deno.writeTextFileSync(`${outbox}/approved/${name}`, raw);
      const t = tg([]), u = tgUploads();
      const r = await telegramPass(dir, tgSettings(dir, over), TG, st, TNOW, t.call, all, { upload: u.upload });
      assertEquals([u.calls.length, t.calls.filter((c) => c.method === "sendMessage").length], [0, 0], name);
      const detail = String((readJson(`${outbox}/failed/${name}`).courier as { detail: string }).detail);
      assert(why.test(detail), name + ": " + detail);
      assert(r.messages.some((m) => m.title === "Telegram message NOT sent" && m.message.startsWith(name + ": ")), name + ": the phone is told: " + JSON.stringify(r.messages));
    }
    // By itself only with PROMPIT's ticket (8 December 2026): with approval off for Telegram and images on, a plain reply goes;
    // one that names a video with no ticket, or carries what an approval would add, waits in the outbox, unfailed.
    Deno.writeTextFileSync(`${outbox}/plain.json`, JSON.stringify({ kind: "telegram", text: "no video" }));
    Deno.writeTextFileSync(`${outbox}/withclip.json`, JSON.stringify({ kind: "telegram", text: "a video", video: "clips/walk.webm" }));
    Deno.writeTextFileSync(`${outbox}/stamped.json`, JSON.stringify({ kind: "telegram", text: "a video", video_sha256: sha, video_bytes: clip.length }));
    const t5 = tg([]), u5 = tgUploads();
    const r5 = await telegramPass(dir, tgSettings(dir, { ...on, auto_send: true, images: true }), TG, undefined, TNOW, t5.call, all, { upload: u5.upload });
    assertEquals([t5.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text), u5.calls.length, r5.state.auto, r5.messages], [["@pip: no video"], 0, 1, []], "VALIDITY: the plain one went by itself");
    assert(exists(`${outbox}/withclip.json`) && exists(`${outbox}/stamped.json`) && !exists(`${outbox}/sent/withclip.json`), "the ones with a video wait for the operator");
    // One of PROMPIT's own answers (fixed words, the courier's telegram-out/) never carries a video.
    Deno.mkdirSync(dir + "telegram-out/approved", { recursive: true });
    Deno.writeTextFileSync(dir + "telegram-out/approved/41.json", JSON.stringify({ kind: "reply", to: "telegram", text: "PROMPIT: ok", decided: "approve", decided_by: "operator", video_sha256: sha }));
    const t6 = tg([]), u6 = tgUploads();
    await telegramPass(dir, tgSettings(dir, on), TG, undefined, TNOW, t6.call, all, { upload: u6.upload });
    assertEquals([u6.calls.length, t6.calls.filter((c) => c.method === "sendMessage").length], [0, 0]);
    assert(/a video goes only with a Prop's message the operator approved/.test(Deno.readTextFileSync(dir + "telegram-out/failed/41.json")));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord v12.85: an approved message with a video is uploaded, exactly the frozen bytes; refused when larger than Discord takes, off, over today's ten, a note's or never approved; never by itself", async () => {
  const dir = tmp(); const outbox = dir + "proj/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const clip = webm(7000), sha = await frozenClip(dir, clip);
    const route = { project: "proj", outbox, allow: ["team", "me"] };
    const hooks = { team: HOOK, me: HOOK };
    const conn = (over: Partial<ConnectorsFile["discord"]> = {}) => connFile({ videos: true, ...over });
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, approved({ video: "clips/walk.webm", video_sha256: sha, video_bytes: clip.length }));
    const u1 = uploads();
    const r1 = await deliverDiscord(route, conn(), hooks, freshDiscordDay(), now, noPost, undefined, { dir, upload: u1.upload });
    assertEquals([r1.sent, u1.calls.length, r1.day.videos], [["a.json"], 1, 1]);
    assertEquals(u1.calls[0].target, { url: HOOK });
    assertEquals(u1.calls[0].body, { content: "here it is", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }, "mentions and link previews off, as for every post");
    assert(same(u1.calls[0].img.bytes, clip) && u1.calls[0].img.name === "video.webm" && u1.calls[0].img.ext === "webm", "the frozen bytes, under the courier's own name for them");
    assertEquals(readJson(`${outbox}/sent/a.json`).courier, { at: now.toISOString(), outcome: "sent", detail: "Discord message 4242" });
    // As the bot, a reply stays a reply.
    Deno.writeTextFileSync(`${outbox}/approved/b.json`, approved({ reply_to: sf(5), video: "x.webm", video_sha256: sha }));
    const u2 = uploads();
    const r2 = await deliverDiscord(route, connFile({ videos: true }, true), {}, r1.day, now, noPost, { token: BOT_TOKEN, call: () => Promise.reject(new Error("a text post as the bot")) }, { dir, upload: u2.upload });
    assertEquals([r2.sent, u2.calls[0].target, u2.calls[0].body.message_reference, r2.day.videos], [["b.json"], { channel: CH, token: BOT_TOKEN }, { message_id: sf(5), fail_if_not_exists: false }, 2], "and today's count goes on");
    // Refused, each for its own reason, and never uploaded.
    const big = "d".repeat(64);
    bigClip(dir, big, DISCORD_VIDEO_MAX_BYTES + 1024 * 1024);
    const full: DiscordDay = { ...r2.day, videos: VIDEOS_PER_DAY };
    const cases: [string, string, ConnectorsFile, DiscordDay, RegExp][] = [
      ["off.json", approved({ video: "x.webm", video_sha256: sha }), connFile(), freshDiscordDay(), /^videos are switched off for Discord \(DEPLOY, Discord\)$/],
      ["nosha.json", approved({ video: "x.webm" }), conn(), freshDiscordDay(), /^its video was not approved in PROMPIT's OUTBOX$/],
      ["big.json", approved({ video: "x.webm", video_sha256: big }), conn(), freshDiscordDay(), /^the video is 21\.0 MB; Discord takes 20\.0 MB at most$/],
      ["note.json", JSON.stringify({ kind: "notify", text: "fyi", video_sha256: sha, decided: "approve", decided_by: "operator" }), conn(), freshDiscordDay(), /^a note carries no video: send a message$/],
      ["both.json", approved({ image: "x.png", image_sha256: "e".repeat(64), image_ext: "png", video: "x.webm", video_sha256: sha }), conn(), freshDiscordDay(), /is not there|one image or one video, never both/],
      ["tenth.json", approved({ video: "x.webm", video_sha256: sha }), conn(), full, /^today's limit of 10 videos through Discord is reached, so it was not sent$/],
    ];
    for (const [name, raw, c, day, why] of cases) {
      Deno.writeTextFileSync(`${outbox}/approved/${name}`, raw);
      const u = uploads();
      const r = await deliverDiscord(route, c, hooks, day, now, noPost, undefined, { dir, upload: u.upload });
      assertEquals([r.sent, u.calls.length], [[], 0], name);
      assert(why.test(r.failed[0]?.why ?? ""), `${name}: ${JSON.stringify(r.failed)}`);
      assert(why.test(String((readJson(`${outbox}/failed/${name}`).courier as { detail: string }).detail)), name + ": the receipt says why");
    }
    // A caller that hands in no folder for frozen files cannot send one, and says so.
    Deno.writeTextFileSync(`${outbox}/approved/nodir.json`, approved({ video: "x.webm", video_sha256: sha }));
    const r3 = await deliverDiscord(route, conn(), hooks, freshDiscordDay(), now, noPost);
    assert(/was not told where approved videos are kept/.test(r3.failed[0]?.why ?? ""), JSON.stringify(r3.failed));
    // By itself only with PROMPIT's ticket (8 December 2026): a message to Mine with approval off goes without a tap; the
    // same message with a video and no ticket waits.
    Deno.writeTextFileSync(`${outbox}/plain.json`, JSON.stringify({ kind: "message", to: "me", text: "no video" }));
    Deno.writeTextFileSync(`${outbox}/withclip.json`, JSON.stringify({ kind: "message", to: "me", text: "a video", video: "clips/walk.webm" }));
    const texts: string[] = [];
    const u4 = uploads();
    const r4 = await deliverDiscord(route, conn({ images: true }), hooks, freshDiscordDay(), now, (_u, b) => { texts.push(b.content); return Promise.resolve({ ok: true as const, id: "1" }); }, undefined, { dir, upload: u4.upload });
    assertEquals([r4.sent, texts, u4.calls.length, r4.failed], [["plain.json"], ["no video"], 0, []], "VALIDITY: the plain one went by itself; the one with a video did not, and no failure is reported");
    assert(exists(`${outbox}/withclip.json`), "it waits in the outbox for the operator");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord v12.85: the upload itself is one form, its payload_json naming the attachment and files[0] the video as video/webm; a refusal names the video", async () => {
  const seen: { payload: unknown; file: File | null; keys: string[] }[] = [];
  let status = 200;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    const fd = await req.formData();
    seen.push({ payload: JSON.parse(String(fd.get("payload_json"))), file: fd.get("files[0]") as File | null, keys: [...fd.keys()] });
    return status === 200 ? Response.json({ id: "777" }) : Response.json({ code: 40005 }, { status: 413 });
  });
  try {
    const clip = webm(3000);
    const video: FrozenVideo = { bytes: clip, ext: "webm", name: "video.webm" };
    const url = `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}/api/webhooks/1/abc`;
    const r = await discordUpload({ url }, { content: "here", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }, video);
    assertEquals(r, { ok: true, id: "777" });
    assertEquals(seen[0].keys.sort(), ["files[0]", "payload_json"]);
    assertEquals(seen[0].payload, { content: "here", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS, attachments: [{ id: 0, filename: "video.webm" }] }, "one file attachment, exactly as an image is attached");
    const file = seen[0].file!;
    assert(file.name === "video.webm" && file.type === "video/webm" && same(new Uint8Array(await file.arrayBuffer()), clip), "the bytes, as video/webm, under the courier's name");
    status = 413;
    assertEquals(await discordUpload({ url }, { content: "x" }, video), { ok: false, error: "Discord refused the video as too large for this channel" });
  } finally { await server.shutdown(); }
});

Deno.test("email v12.85: an approved email with a video is one message of two parts, the frozen bytes attached as video/webm, only to the operator's own address; refused when larger than an email carries, off, over today's ten or never approved; never by itself", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const clip = webm(40_000), sha = await frozenClip(dir, clip);
    const on: Partial<EmailSettings> = { videos: true };
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, emApproved({ video: "clips/walk.webm", video_sha256: sha, video_bytes: clip.length }));
    const box = mailbox([]);
    const r = await emailPass(dir, emSettings(dir, on), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, box.io, all, {});
    assertEquals([box.sent.length, box.sent[0]?.to, r.state.sent, r.state.videos, r.status.videos, (r.status.today as Record<string, unknown>).videos], [1, [OWNER], 1, 1, true, 1]);
    const mime = box.sent[0].mime;
    const boundary = /Content-Type: multipart\/mixed; boundary="([^"]+)"/.exec(mime)?.[1] ?? "";
    assert(boundary.startsWith("=_"), "one message of two parts: " + mime.slice(0, 400));
    const chunks = mime.split("--" + boundary);
    assertEquals(chunks.length, 4, "the head, the text, the video, the close");
    assert(/Content-Type: text\/plain; charset=utf-8/.test(chunks[1]) && atob(chunks[1].split("\r\n\r\n")[1].replace(/\s+/g, "")) === "Attached.");
    assert(/Content-Type: video\/webm; name="video\.webm"/.test(chunks[2]) && /Content-Disposition: attachment; filename="video\.webm"/.test(chunks[2]), chunks[2].slice(0, 200));
    assert(same(base64Bytes(chunks[2].split("\r\n\r\n")[1], EMAIL_VIDEO_MAX_BYTES)!, clip), "the frozen bytes, exactly");
    assert(!mime.includes("clips/walk.webm"), "the path in the project is not in the mail");
    // Refused: the switch; never approved; to someone else; too large for an email; today's ten. The phone is told.
    const big = "f".repeat(64);
    bigClip(dir, big, EMAIL_VIDEO_MAX_BYTES + 1024 * 1024);
    const cases: [string, string, Partial<EmailSettings>, EmailState, RegExp][] = [
      ["off.json", emApproved({ video: "x.webm", video_sha256: sha }), {}, placed({ pass_n: 1 }), /videos are switched off for Email \(DEPLOY, Email\)/],
      ["nosha.json", emApproved({ video: "x.webm" }), on, placed({ pass_n: 1 }), /its video was not approved in PROMPIT's OUTBOX/],
      ["else.json", emApproved({ to: ["someone@example.org"], video: "x.webm", video_sha256: sha }), on, placed({ pass_n: 1 }), /sends only to your own addresses/],
      ["big.json", emApproved({ video: "x.webm", video_sha256: big }), on, placed({ pass_n: 1 }), /the video is 19\.0 MB; Email takes 18\.0 MB at most/],
      ["tenth.json", emApproved({ video: "x.webm", video_sha256: sha }), on, { ...r.state, videos: VIDEOS_PER_DAY }, /today's limit of 10 videos through Email is reached, so it was not sent/],
    ];
    for (const [name, raw, over, st, why] of cases) {
      Deno.writeTextFileSync(`${outbox}/approved/${name}`, raw);
      const b = mailbox([]);
      const rr = await emailPass(dir, emSettings(dir, over), PASS, st, TNOW, NOLEGACY, b.io, all, {});
      assertEquals(b.sent.length, 0, name);
      assert(why.test(Deno.readTextFileSync(`${outbox}/failed/${name}`)), name + ": " + Deno.readTextFileSync(`${outbox}/failed/${name}`));
      assert(rr.messages.some((m) => m.title === "Email NOT sent" && m.message.startsWith(name + ": ")), name + ": the phone is told");
    }
    // By itself only with PROMPIT's ticket (8 December 2026): with approval off for Email, the plain one goes; the one with a
    // video and no ticket waits.
    Deno.writeTextFileSync(`${outbox}/plain.json`, JSON.stringify({ kind: "email", subject: "s", body: "no video" }));
    Deno.writeTextFileSync(`${outbox}/withclip.json`, JSON.stringify({ kind: "email", subject: "s", body: "a video", video: "clips/walk.webm" }));
    const b2 = mailbox([]);
    const r2 = await emailPass(dir, emSettings(dir, { ...on, auto_send: true }), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, b2.io, all, {});
    assertEquals([b2.sent.length, r2.messages], [1, []], "VALIDITY: the plain one went by itself");
    assert(!/multipart/.test(b2.sent[0].mime) && exists(`${outbox}/withclip.json`), "the one with a video waits for the operator");
    // A mail without a file is exactly the plain message it always was.
    assert(!/multipart/.test(buildMail({ from: BOT, to: [OWNER], subject: "s", body: "b", messageId: "m@x", date: TNOW })));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- 8 December 2026: a video goes the way its reply goes, with PROMPIT's ticket ---------------------------------------- */
import { ruledVideo, videoTicketName, VIDEO_TICKETS_DIR } from "./images.ts";

/** PROMPIT's ticket for exactly the pending request `raw` named `name` of `project`, as prompit_images.ts writeVideoTicket
 *  writes it. `fields` changes what it says inside while the file keeps the name the courier looks for. */
async function vidTicket(dir: string, project: string, name: string, raw: Uint8Array, sha: string, bytes: number, fields: Record<string, unknown> = {}): Promise<string> {
  const requestSha = await sha256Hex(raw);
  const folder = `${dir}${OUTBOX_VIDEOS_DIR}/${VIDEO_TICKETS_DIR}`;
  Deno.mkdirSync(folder, { recursive: true });
  const path = `${folder}/${await videoTicketName(project, name, requestSha)}`;
  Deno.writeTextFileSync(path, JSON.stringify({ v: 1, project: project.slice(0, RULE_PROJECT_MAX), name, request_sha256: requestSha, video_sha256: sha, video_bytes: bytes, at: TNOW.toISOString(), ...fields }));
  return path;
}

Deno.test("videos (8 December 2026): a video ticket is named apart from a picture's, the way PROMPIT names it; ruledVideo says yes only with Videos on, room today, a video named by a path and nothing an approval adds, and PROMPIT's ticket for exactly these bytes", async () => {
  assertEquals(VIDEO_TICKETS_DIR, "by-rule");
  const req = te.encode('{"kind":"telegram","text":"hi","video":"a.webm"}'), reqSha = await sha256Hex(req);
  assertEquals(await videoTicketName("pip", "a.json", reqSha), await sha256Hex(te.encode("video\npip\na.json\n" + reqSha)) + ".json", "the documented recipe, computed here independently");
  assertEquals(await videoTicketName("x".repeat(90), "a.json", reqSha), await videoTicketName("x".repeat(60), "a.json", reqSha), "a project by its first 60 characters");
  assert(await videoTicketName("pip", "a.json", reqSha) !== await ruleTicketName("pip", "a.json", reqSha), "never a picture's ticket name");
  const dir = tmp();
  try {
    const clip = webm(5000), sha = await frozenClip(dir, clip);
    const base: Record<string, unknown> = { kind: "telegram", text: "the walk", video: "clips/walk.webm" };
    let n = 0;
    const ask = async (o: Record<string, unknown>, on = true, today = 0, cap = TELEGRAM_VIDEO_MAX_BYTES) => {
      const name = `v${n++}.json`, raw = te.encode(JSON.stringify(o));
      await vidTicket(dir, "pip", name, raw, sha, clip.length);
      return await ruledVideo(dir, on, "pip", name, raw, o, cap, "Telegram", today);
    };
    const yes = await ask(base);
    assert(yes && same(yes.video.bytes, clip) && yes.sha256 === sha && yes.video.name === "video.webm", "VALIDITY: Videos on, a path, a ticket: the frozen video and its hash");
    assertEquals(await ask(base, false), null, "Videos off in this courier");
    assertEquals(await ask(base, true, VIDEOS_PER_DAY), null, "today's ten already went");
    assert(await ask(base, true, VIDEOS_PER_DAY - 1) !== null, "VALIDITY: the tenth may go");
    assertEquals(await ask(base, true, 0, clip.length - 1), null, "larger than this connector takes");
    const refused: [string, Record<string, unknown>][] = [
      ["no video", { kind: "telegram", text: "t" }],
      ["an empty path", { ...base, video: "" }],
      ["a number", { ...base, video: 5 }],
      ["an object", { ...base, video: { path: "x" } }],
      ["video_sha256, even the frozen video's own", { ...base, video_sha256: sha }],
      ["video_bytes", { ...base, video_bytes: clip.length }],
      ["an image beside it", { ...base, image: "a.png" }],
      ["a file beside it", { ...base, file: "a.md" }],
    ];
    for (const [why, o] of refused) assertEquals(await ask(o), null, why);
    // A ticket for another request, or that says the wrong thing inside, is no ticket for this one.
    const raw = te.encode(JSON.stringify(base));
    assertEquals(await ruledVideo(dir, true, "pip", "never.json", raw, base, TELEGRAM_VIDEO_MAX_BYTES, "Telegram", 0), null, "no ticket");
    await vidTicket(dir, "pip", "w1.json", raw, sha, clip.length);
    assertEquals(await ruledVideo(dir, true, "rex", "w1.json", raw, base, TELEGRAM_VIDEO_MAX_BYTES, "Telegram", 0), null, "another project");
    assertEquals(await ruledVideo(dir, true, "pip", "w1.json", te.encode(JSON.stringify({ ...base, text: "rewritten" })), base, TELEGRAM_VIDEO_MAX_BYTES, "Telegram", 0), null, "the request rewritten after its ticket");
    for (const [why, fields] of [["v 2", { v: 2 }], ["another project inside", { project: "rex" }], ["another name inside", { name: "x.json" }], ["another request hash inside", { request_sha256: "0".repeat(64) }], ["a hash that is no video here", { video_sha256: "e".repeat(64) }], ["no hash", { video_sha256: null }]] as [string, Record<string, unknown>][]) {
      const nm = `f-${why.replace(/\W+/g, "-")}.json`;
      await vidTicket(dir, "pip", nm, raw, sha, clip.length, fields);
      assertEquals(await ruledVideo(dir, true, "pip", nm, raw, base, TELEGRAM_VIDEO_MAX_BYTES, "Telegram", 0), null, why);
    }
    // A picture's ticket for the same request is not a video's.
    await r54Ticket(dir, "pip", "pic.json", raw, { sha, ext: "png", bytes: clip.length });
    assertEquals(await ruledVideo(dir, true, "pip", "pic.json", raw, base, TELEGRAM_VIDEO_MAX_BYTES, "Telegram", 0), null, "a picture's ticket");
    // The frozen video changed after its ticket: nothing goes.
    Deno.writeFileSync(`${dir}${OUTBOX_VIDEOS_DIR}/${sha}.webm`, webm(5001));
    assertEquals(await ask(base), null, "the frozen video is no longer what was frozen");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram (8 December 2026): with Videos and auto_send on and PROMPIT's ticket, a pending reply with a video goes by itself as sendVideo of the FROZEN bytes, counted in today's ten, and its receipt says it went by the rule", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    Deno.mkdirSync(`${dir}pip/clips`, { recursive: true });
    const decoy = webm(4321), decoyPath = `${dir}pip/clips/walk.webm`;
    Deno.writeFileSync(decoyPath, decoy);
    const clip = webm(9000), sha = await frozenClip(dir, clip);
    const req = { kind: "telegram", text: "the walk, by the rule", video: decoyPath };
    const raw = te.encode(JSON.stringify(req));
    Deno.mkdirSync(outbox, { recursive: true });
    Deno.writeFileSync(`${outbox}/a-vid.json`, raw);
    await vidTicket(dir, "pip", "a-vid.json", raw, sha, clip.length);
    // Without a ticket, beside it: waits.
    Deno.writeTextFileSync(`${outbox}/b-vid.json`, JSON.stringify({ ...req, text: "no ticket" }));
    // Videos off: nothing goes, nothing fails.
    const t0 = tg([]), u0 = tgUploads();
    const r0 = await telegramPass(dir, tgSettings(dir, { auto_send: true }), TG, undefined, TNOW, t0.call, all, { upload: u0.upload });
    assertEquals([u0.calls.length, r0.state.auto, exists(`${outbox}/a-vid.json`), r0.messages], [0, 0, true, []], "Videos off: it waits");
    // Approval ticked (auto_send off): waits.
    const t1 = tg([]), u1 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { videos: true }), TG, undefined, TNOW, t1.call, all, { upload: u1.upload });
    assertEquals([u1.calls.length, exists(`${outbox}/a-vid.json`)], [0, true], "approval ticked: it waits");
    // Today's ten already sent: waits.
    const t2 = tg([]), u2 = tgUploads();
    const st0 = (await telegramPass(dir, tgSettings(dir, { videos: true }), TG, undefined, TNOW, tg([]).call, all, { upload: tgUploads().upload })).state;
    await telegramPass(dir, tgSettings(dir, { videos: true, auto_send: true }), TG, { ...st0, videos: VIDEOS_PER_DAY }, TNOW, t2.call, all, { upload: u2.upload });
    assertEquals([u2.calls.length, exists(`${outbox}/a-vid.json`)], [0, true], "today's ten: it waits");
    // On, with the ticket: it goes.
    const t3 = tg([]), u3 = tgUploads();
    const r3 = await telegramPass(dir, tgSettings(dir, { videos: true, auto_send: true }), TG, undefined, TNOW, t3.call, all, { upload: u3.upload });
    assertEquals(u3.calls.map((c) => c.method), ["sendVideo"], "one video, by itself");
    const f = u3.calls[0].form;
    assertEquals([f.get("chat_id"), f.get("caption")], [ME, "@pip: the walk, by the rule"]);
    const v = f.get("video") as File;
    assert(same(new Uint8Array(await v.arrayBuffer()), clip) && v.type === "video/webm", "the FROZEN bytes, never the file at the request's path");
    const courier = readJson(`${outbox}/sent/a-vid.json`).courier as Record<string, unknown>;
    assertEquals([courier.outcome, courier.auto, courier.video_sha256, courier.video_by], ["sent", true, sha, "rule"], "the receipt says by whom");
    assertEquals([r3.state.auto, r3.state.videos, r3.messages], [1, 1, []], "counted in today's videos");
    assert(exists(`${outbox}/b-vid.json`) && !exists(`${outbox}/sent/b-vid.json`) && !exists(`${outbox}/failed/b-vid.json`), "the one with no ticket waits, unfailed");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord (8 December 2026): a message to Mine with approval off and Discord's Videos on goes by itself with the video PROMPIT froze, only with its ticket; one to another destination waits", async () => {
  const dir = tmp(); const outbox = dir + "proj/outbox";
  try {
    const clip = webm(7000), sha = await frozenClip(dir, clip);
    const route = { project: "proj", outbox, allow: ["team", "me"] };
    const hooks = { team: HOOK, me: HOOK };
    Deno.mkdirSync(outbox, { recursive: true });
    const req = { kind: "message", to: "me", text: "a video", video: "clips/walk.webm" };
    const raw = te.encode(JSON.stringify(req));
    Deno.writeFileSync(`${outbox}/mine.json`, raw);
    await vidTicket(dir, "proj", "mine.json", raw, sha, clip.length);
    const rawTeam = te.encode(JSON.stringify({ ...req, to: "team" }));
    Deno.writeFileSync(`${outbox}/team.json`, rawTeam);
    await vidTicket(dir, "proj", "team.json", rawTeam, sha, clip.length);
    const off = uploads();
    const r0 = await deliverDiscord(route, connFile(), hooks, freshDiscordDay(), now, noPost, undefined, { dir, upload: off.upload });
    assertEquals([r0.sent, off.calls.length, r0.failed], [[], 0, []], "Videos off: it waits");
    const u = uploads();
    const r = await deliverDiscord(route, connFile({ videos: true }), hooks, freshDiscordDay(), now, noPost, undefined, { dir, upload: u.upload });
    assertEquals([r.sent, u.calls.length, r.day.videos, r.failed], [["mine.json"], 1, 1, []]);
    assert(same(u.calls[0].img.bytes, clip) && u.calls[0].img.name === "video.webm", "the frozen bytes");
    const courier = readJson(`${outbox}/sent/mine.json`).courier as Record<string, unknown>;
    assertEquals([courier.outcome, courier.video_sha256, courier.video_by], ["sent", sha, "rule"]);
    assert(exists(`${outbox}/team.json`), "another destination waits, ticket or not");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email (8 December 2026): with approval off and Email's Videos on, a Prop's email to you goes by itself with the video PROMPIT froze attached, only with its ticket", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    const clip = webm(30_000), sha = await frozenClip(dir, clip);
    Deno.mkdirSync(outbox, { recursive: true });
    const req = { kind: "email", subject: "s", body: "a video", video: "clips/walk.webm" };
    const raw = te.encode(JSON.stringify(req));
    Deno.writeFileSync(`${outbox}/a.json`, raw);
    await vidTicket(dir, "pip", "a.json", raw, sha, clip.length);
    Deno.writeTextFileSync(`${outbox}/b.json`, JSON.stringify({ ...req, body: "no ticket" }));
    const b0 = mailbox([]);
    await emailPass(dir, emSettings(dir, { auto_send: true }), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, b0.io, all, {});
    assertEquals([b0.sent.length, exists(`${outbox}/a.json`)], [0, true], "Videos off: it waits");
    const box = mailbox([]);
    const r = await emailPass(dir, emSettings(dir, { auto_send: true, videos: true }), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, box.io, all, {});
    assertEquals([box.sent.length, box.sent[0]?.to, r.state.videos, r.messages], [1, [OWNER], 1, []]);
    const mime = box.sent[0].mime;
    const boundary = /boundary="([^"]+)"/.exec(mime)?.[1] ?? "";
    const part = mime.split("--" + boundary).find((c) => /Content-Type: video\/webm/.test(c)) ?? "";
    assert(same(base64Bytes(part.split("\r\n\r\n")[1], EMAIL_VIDEO_MAX_BYTES)!, clip), "the frozen bytes attached");
    const courier = readJson(`${outbox}/sent/a.json`).courier as Record<string, unknown>;
    assertEquals([courier.outcome, courier.auto, courier.video_sha256, courier.video_by], ["sent", true, sha, "rule"]);
    assert(exists(`${outbox}/b.json`), "the one with no ticket waits");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("hub review (8 December 2026): with nine videos sent today, two by rule in one pass: one goes, the other waits, through Telegram, Discord and Email alike", async () => {
  const dir = tmp();
  try {
    const clip = webm(6000), sha = await frozenClip(dir, clip);
    const pending = async (outbox: string, project: string, req: Record<string, unknown>) => {
      Deno.mkdirSync(outbox, { recursive: true });
      for (const n of ["v1.json", "v2.json"]) {
        const raw = te.encode(JSON.stringify({ ...req, text: n, body: n }));
        Deno.writeFileSync(`${outbox}/${n}`, raw);
        await vidTicket(dir, project, n, raw, sha, clip.length);
      }
    };
    const waiting = (outbox: string) => ["v1.json", "v2.json"].filter((n) => exists(`${outbox}/${n}`)).length;
    for (const today of [VIDEOS_PER_DAY - 1, 0]) {
      const want = today ? 1 : 2;   // VALIDITY (0 today): both go, so the second waits above only for the count
      // Telegram.
      const tout = dir + "pip/outbox";
      await pending(tout, "pip", { kind: "telegram", video: "clips/walk.webm" });
      const st0 = (await telegramPass(dir, tgSettings(dir, {}), TG, undefined, TNOW, tg([]).call, all, { upload: tgUploads().upload })).state;
      const u = tgUploads();
      const r = await telegramPass(dir, tgSettings(dir, { videos: true, auto_send: true }), TG, { ...st0, videos: today }, TNOW, tg([]).call, all, { upload: u.upload });
      assertEquals([u.calls.length, r.state.videos, waiting(tout)], [want, today + want, 2 - want], "Telegram, " + today + " today");
      Deno.removeSync(tout, { recursive: true });
      // Discord.
      const dout = dir + "proj/outbox", droute = { project: "proj", outbox: dout, allow: ["team", "me"] };
      const day0 = (await deliverDiscord(droute, connFile({ videos: true }), { team: HOOK, me: HOOK }, freshDiscordDay(), now, noPost, undefined, { dir, upload: uploads().upload })).day;   // today's, with nothing to send
      await pending(dout, "proj", { kind: "message", to: "me", video: "clips/walk.webm" });
      const du = uploads();
      const dr = await deliverDiscord(droute, connFile({ videos: true }), { team: HOOK, me: HOOK }, { ...day0, videos: today }, now, noPost, undefined, { dir, upload: du.upload });
      assertEquals([du.calls.length, dr.day.videos, waiting(dout)], [want, today + want, 2 - want], "Discord, " + today + " today");
      Deno.removeSync(dout, { recursive: true });
      // Email.
      const es0 = (await emailPass(dir, emSettings(dir, {}), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, mailbox([]).io, all, {})).state;   // today's, with nothing to send
      await pending(tout, "pip", { kind: "email", subject: "s", video: "clips/walk.webm" });
      const box = mailbox([]);
      const er = await emailPass(dir, emSettings(dir, { auto_send: true, videos: true }), PASS, { ...es0, videos: today }, TNOW, NOLEGACY, box.io, all, {});
      assertEquals([box.sent.length, er.state.videos, waiting(tout)], [want, today + want, 2 - want], "Email, " + today + " today");
      Deno.removeSync(tout, { recursive: true });
    }
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("hub review (8 December 2026): ruledVideo never takes a ticket that is a link, whatever it points to", async () => {
  const dir = tmp();
  try {
    const clip = webm(5000), sha = await frozenClip(dir, clip);
    const o = { kind: "telegram", text: "the walk", video: "clips/walk.webm" }, raw = te.encode(JSON.stringify(o));
    const tpath = await vidTicket(dir, "pip", "a.json", raw, sha, clip.length);
    const ask = () => ruledVideo(dir, true, "pip", "a.json", raw, o, TELEGRAM_VIDEO_MAX_BYTES, "Telegram", 0);
    assert(await ask() !== null, "VALIDITY: the ticket as PROMPIT writes it is taken");
    const elsewhere = `${dir}elsewhere-ticket.json`;
    Deno.renameSync(tpath, elsewhere);
    let linked = false;
    try { Deno.symlinkSync(elsewhere, tpath); linked = true; } catch { /* Windows without the privilege to make a link */ }
    if (linked) assertEquals(await ask(), null, "a link to exactly that ticket is not taken");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email v12.85: a hand-written mail route never sends a request that names a video, approved or on its auto-approve list", async () => {
  assert(/carries a video/.test((parseApproved(emApproved({ to: ["a@b.co"], video: "x.webm" })) as { error: string }).error));
  assert(/carries a video/.test((parseApproved(emApproved({ to: ["a@b.co"], video_sha256: "0".repeat(64) })) as { error: string }).error));
  assert("item" in parseApproved(emApproved({ to: ["a@b.co"] })), "VALIDITY: the same request without one is deliverable");
  const dir = tmp(); const outbox = dir + "outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, emApproved({ to: ["a@b.co"], video: "x.webm", video_sha256: "0".repeat(64) }));
    Deno.writeTextFileSync(`${outbox}/pending.json`, JSON.stringify({ kind: "email", to: ["a@b.co"], subject: "s", body: "b", video: "x.webm" }));
    Deno.writeTextFileSync(`${outbox}/plain.json`, JSON.stringify({ kind: "email", to: ["a@b.co"], subject: "s", body: "b" }));
    let sends = 0;
    const r = await deliverOutbox({ outbox, allow_to: ["a@b.co"], auto_approve_to: ["a@b.co"] }, { host: "x", port: 465, user: "u", pass: "p", from: "f@x.co" }, () => { sends++; return Promise.resolve({ ok: true as const, reply: "250" }); });
    assertEquals([sends, r.sent], [1, ["plain.json"]], "VALIDITY: the plain one on the list went");
    assert(/carries a video/.test(r.failed[0]?.why ?? ""), JSON.stringify(r.failed));
    assert(exists(`${outbox}/pending.json`), "the pending one with a video is left for the operator");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- Files: one text file or one locked page out with a reply (7 December 2026) ---- */
import {
  approvedFile, ruledFile, frozenFile, fileTicketName, sentName as courierSentName, namesFile,
  FILES_PER_DAY, OUTBOX_FILES_DIR, FILE_TICKETS_DIR, FILE_CAP_BYTES, DOC_EXTS, DOC_MIME,
} from "./images.ts";

/** Freeze `bytes` as PROMPIT does, under their own hash unless a test names another. */
async function frozenDoc(dir: string, bytes: Uint8Array, ext: string, as?: string): Promise<string> {
  const sha = as ?? await sha256Hex(bytes);
  Deno.mkdirSync(dir + OUTBOX_FILES_DIR, { recursive: true });
  Deno.writeFileSync(`${dir}${OUTBOX_FILES_DIR}/${sha}.${ext}`, bytes);
  return sha;
}
/** PROMPIT's ticket for exactly the request `raw` named `name` of `project`, as prompit_outfiles.ts writeFileTicket writes it. */
async function docTicket(dir: string, project: string, name: string, raw: string, sha: string, ext: string, bytes: number): Promise<void> {
  const requestSha = await sha256Hex(te.encode(raw));
  Deno.mkdirSync(`${dir}${OUTBOX_FILES_DIR}/${FILE_TICKETS_DIR}`, { recursive: true });
  Deno.writeTextFileSync(`${dir}${OUTBOX_FILES_DIR}/${FILE_TICKETS_DIR}/${await fileTicketName(project, name, requestSha)}`,
    JSON.stringify({ v: 1, project, name, request_sha256: requestSha, file_sha256: sha, file_ext: ext, file_bytes: bytes, at: TNOW.toISOString() }));
}
const PLAN = te.encode("# The plan\n\nStep one, then step two.\n");

Deno.test("telegram (hub review, 8 December 2026): an approved video or file goes first and counts, so one by rule in the same pass never takes today's ten past ten", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    // Today's state as a pass with nothing to send leaves it.
    const st0 = (await telegramPass(dir, tgSettings(dir, {}), TG, undefined, TNOW, tg([]).call, all, { upload: tgUploads().upload })).state;
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const clip = webm(7000), vsha = await frozenClip(dir, clip);
    const dsha = await frozenDoc(dir, PLAN, "md");
    // Approved, one each: sent first in the pass.
    Deno.writeTextFileSync(`${outbox}/approved/a-vid.json`, tgApproved({ text: "approved video", video_sha256: vsha }));
    Deno.writeTextFileSync(`${outbox}/approved/a-doc.json`, tgApproved({ text: "approved file", file: "plan.md", file_sha256: dsha, file_ext: "md", file_bytes: PLAN.length }));
    // By rule, one each, each with PROMPIT's ticket.
    const vraw = te.encode(JSON.stringify({ kind: "telegram", text: "ruled video", video: "clips/walk.webm" }));
    Deno.writeFileSync(`${outbox}/r-vid.json`, vraw);
    await vidTicket(dir, "pip", "r-vid.json", vraw, vsha, clip.length);
    const draw = JSON.stringify({ kind: "telegram", text: "ruled file", file: "plan.md" });
    Deno.writeTextFileSync(`${outbox}/r-doc.json`, draw);
    await docTicket(dir, "pip", "r-doc.json", draw, dsha, "md", PLAN.length);
    const on = tgSettings(dir, { videos: true, files: true, auto_send: true });
    // Nine of each already today: the approved ones take the tenth; the ruled ones wait.
    const t1 = tg([]), u1 = tgUploads();
    const r1 = await telegramPass(dir, on, TG, { ...st0, videos: VIDEOS_PER_DAY - 1, files: FILES_PER_DAY - 1 }, TNOW, t1.call, all, { upload: u1.upload });
    assertEquals(u1.calls.map((c) => c.form.get("caption")).sort(), ["@pip: approved file", "@pip: approved video"], "only the approved two went");
    assertEquals([r1.state.videos, r1.state.files], [VIDEOS_PER_DAY, FILES_PER_DAY], "never past ten");
    assert(exists(`${outbox}/r-vid.json`) && exists(`${outbox}/r-doc.json`), "the ones by rule wait in OUTBOX");
    // VALIDITY: with room for both, the ruled ones go in the same kind of pass.
    Deno.writeTextFileSync(`${outbox}/approved/b-vid.json`, tgApproved({ text: "approved video 2", video_sha256: vsha }));
    Deno.writeTextFileSync(`${outbox}/approved/b-doc.json`, tgApproved({ text: "approved file 2", file: "plan.md", file_sha256: dsha, file_ext: "md", file_bytes: PLAN.length }));
    const t2 = tg([]), u2 = tgUploads();
    const r2 = await telegramPass(dir, on, TG, { ...st0, videos: VIDEOS_PER_DAY - 2, files: FILES_PER_DAY - 2 }, TNOW, t2.call, all, { upload: u2.upload });
    assertEquals(u2.calls.length, 4, "two of each: room for both");
    assertEquals([r2.state.videos, r2.state.files], [VIDEOS_PER_DAY, FILES_PER_DAY]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("hub review (8 December 2026): Discord, Telegram and Email each count every request of the pass that names a video or a file, approved ones too, before one by rule may go", () => {
  for (const f of ["discord.ts", "telegram.ts", "email.ts"]) {
    const src = Deno.readTextFileSync(new URL("./" + f, import.meta.url));
    assertEquals([src.split("work.filter((w) => namesVideo(w.o)).length").length - 1, src.split("work.filter((w) => namesFile(w.o)).length").length - 1], [1, 1], f);
    assert(!/w\.auto && w\.ruled(Vid|Doc)\)\.length/.test(src), f + ": never only those by rule");
  }
});

Deno.test("hub review (8 December 2026): the phone's words for Images, Videos, the video and recording tools and approval off say a picture or video goes the way its reply goes", () => {
  const courier = Deno.readTextFileSync(new URL("./courier.ts", import.meta.url));
  const table = courier.slice(courier.indexOf("const KIND_WORDS: Record<string, KindWords> = {"), courier.indexOf("export function kindLabel("));
  const line = (k: string) => table.split("\n").find((l) => l.includes(`"${k}": {`)) ?? "";
  assert(table.length > 1000 && line("files-on").includes("It goes the way the reply goes"), "VALIDITY: the table and its Files line were found");
  for (const [k, one] of [["images-on", "picture"], ["videos-on", "video"]]) {
    assert(line(k).includes(`It goes the way the reply goes: where replies wait for your approval, so does the ${one}; where they go without it, so does the ${one}.`), k + ": " + line(k));
  }
  for (const k of ["video-tool", "record-tool"]) assert(line(k).includes("sent only with a Prop's reply, and goes the way that reply goes."), k + ": " + line(k));
  assert(line("approval-off").includes("Pictures, videos and files a reply carries, where you switched them on, go the same way"), line("approval-off"));
  for (const gone of ["unless you switch that off as well", "nothing sends a video without it", "no video is sent anywhere without your approval", "let a reply's picture"]) {
    assert(!table.toLowerCase().includes(gone.toLowerCase()), "gone: " + gone);
  }
});

Deno.test("files: the courier sends a file only as PROMPIT froze it: by its hash, a plain file of real text, within what the connector takes and today's ten; by rule only with PROMPIT's ticket for exactly that request", async () => {
  // Re-aimed (Part C): a folder's zip.
  assertEquals([FILES_PER_DAY, OUTBOX_FILES_DIR, FILE_TICKETS_DIR, [...DOC_EXTS]], [10, "outbox-files", "by-rule", ["txt", "md", "csv", "json", "html", "zip", "wav", "docx", "pptx", "pdf", "xlsx"]]);   // Re-aimed (the media plan's Wave 3, 3A: an Excel file), (the media plan's Wave 2: a PDF), (Part D, then Word and PowerPoint files): a speech file
  assertEquals(FILE_CAP_BYTES, { telegram: 50 * 1024 * 1024, discord: 20 * 1024 * 1024, email: 18 * 1024 * 1024 }, "a file is never more than the connector's video");
  assertEquals(DOC_MIME.html, "text/html; charset=utf-8");
  const dir = tmp();
  try {
    const sha = await frozenDoc(dir, PLAN, "md");
    const o = { kind: "telegram", text: "x", file: "notes/plan.md", file_sha256: sha, file_ext: "md", file_bytes: PLAN.length };
    const got = await approvedFile(dir, o, true, "Telegram", FILE_CAP_BYTES.telegram, 0);
    assert(got && "file" in got && same(got.file.bytes, PLAN) && got.file.name === "plan.md" && got.file.ext === "md", JSON.stringify(got));
    assertEquals(await approvedFile(dir, { kind: "telegram", text: "x" }, true, "Telegram", 1, 0), null, "none named, none sent");
    const refused = async (over: Record<string, unknown>, on = true, today = 0) => {
      const r = await approvedFile(dir, { ...o, ...over }, on, "Telegram", FILE_CAP_BYTES.telegram, today);
      return r && "error" in r ? r.error : JSON.stringify(r);
    };
    assertEquals(await refused({}, false), "files are switched off for Telegram (DEPLOY, Telegram)");
    assertEquals(await refused({ file_sha256: undefined }), "its file was not approved in PROMPIT's OUTBOX");
    assertEquals(await refused({}, true, FILES_PER_DAY), "today's limit of 10 files through Telegram is reached, so it was not sent");
    assertEquals(await refused({ image: "a.png" }), "a request carries one of image, video, file or folder, never two");   // Re-aimed (Part C)
    assertEquals(await refused({ file_ext: "js" }), "the request's file is not named the way PROMPIT names one");
    // Bytes swapped under the approved name, bytes that are not text, and a link in its place: none goes.
    const other = "1".repeat(64);
    await frozenDoc(dir, te.encode("not the plan"), "md", other);
    assertEquals(await refused({ file_sha256: other }), "the file is not the one that was approved");
    const bin = new Uint8Array([0x23, 0x00, 0x41]), bsha = await frozenDoc(dir, bin, "txt");
    assertEquals(await refused({ file_sha256: bsha, file_ext: "txt" }), "the file is not the kind its name says");
    let linked = false;
    try { Deno.symlinkSync(`${dir}${OUTBOX_FILES_DIR}/${sha}.md`, `${dir}${OUTBOX_FILES_DIR}/${"2".repeat(64)}.md`); linked = true; } catch { /* Windows without the privilege */ }
    if (linked) assertEquals(await refused({ file_sha256: "2".repeat(64) }), "the file PROMPIT kept for this request is not a plain file");
    // Too large for the connector: the size is read before the bytes are.
    const big = "3".repeat(64);
    Deno.writeFileSync(`${dir}${OUTBOX_FILES_DIR}/${big}.md`, te.encode("#"));
    Deno.truncateSync(`${dir}${OUTBOX_FILES_DIR}/${big}.md`, FILE_CAP_BYTES.discord + 1);
    const r = await approvedFile(dir, { ...o, file_sha256: big }, true, "Discord", FILE_CAP_BYTES.discord, 0);
    assertEquals(r && "error" in r ? r.error : "", "the file is 20.0 MB; Discord takes 20.0 MB at most");
    // By rule: only with a ticket for exactly these request bytes, and the switch on, and room today.
    const raw = JSON.stringify({ kind: "telegram", text: "the plan", file: "notes/plan.md" });
    const req = te.encode(raw), po = JSON.parse(raw);
    assertEquals(await ruledFile(dir, true, "pip", "a.json", req, po, FILE_CAP_BYTES.telegram, "Telegram", 0), null, "VALIDITY: no ticket yet, so it waits");
    await docTicket(dir, "pip", "a.json", raw, sha, "md", PLAN.length);
    const ok = await ruledFile(dir, true, "pip", "a.json", req, po, FILE_CAP_BYTES.telegram, "Telegram", 0);
    assert(ok && ok.sha256 === sha && same(ok.file.bytes, PLAN), "the ticket's bytes");
    assertEquals(await ruledFile(dir, false, "pip", "a.json", req, po, FILE_CAP_BYTES.telegram, "Telegram", 0), null, "switched off");
    assertEquals(await ruledFile(dir, true, "pip", "a.json", req, po, FILE_CAP_BYTES.telegram, "Telegram", FILES_PER_DAY), null, "today's ten");
    assertEquals(await ruledFile(dir, true, "other", "a.json", req, po, FILE_CAP_BYTES.telegram, "Telegram", 0), null, "another project's");
    const edited = te.encode(raw.replace("the plan", "the plan, edited"));
    assertEquals(await ruledFile(dir, true, "pip", "a.json", edited, JSON.parse(new TextDecoder().decode(edited)), FILE_CAP_BYTES.telegram, "Telegram", 0), null, "a request edited after its ticket has none");
    assertEquals(await ruledFile(dir, true, "pip", "a.json", req, { ...po, file_sha256: sha }, FILE_CAP_BYTES.telegram, "Telegram", 0), null, "one carrying an approval's fields never goes by rule");
    // The name it goes under: the request's own, held to [A-Za-z0-9._-]; a page always .html.
    assertEquals([courierSentName("notes/plan.md", "md"), courierSentName("a/über plan.md", "md"), courierSentName("x/game.htm", "html"), courierSentName("x/.hidden.txt", "txt"), courierSentName("x/plan.md", "txt")],
      ["plan.md", "_ber_plan.md", "game.html", "hidden.txt", "file.txt"]);
    assert(namesFile({ file: "a.md" }) && namesFile({ file_sha256: sha }) && !namesFile({ file: "" }) && !namesFile({ text: "x" }));
    assert("error" in await frozenFile(dir, sha, "md", "a.md", PLAN.length - 1, "Email"), "a cap smaller than the file refuses it");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("files (8 December 2026, replacing R2): a page goes by rule with PROMPIT's ticket, as a text file does; a page's bytes under a text file's name, or a text file's bytes under a page's name, send nothing", async () => {
  const dir = tmp();
  try {
    const page = te.encode("<!doctype html><p>play</p>");
    const sha = await frozenDoc(dir, page, "html");
    for (const file of ["game/index.html", "game/PLAY.HTM", "a.htm"]) {
      const raw = JSON.stringify({ kind: "telegram", text: "the game", file });
      assertEquals(await ruledFile(dir, true, "pip", "p.json", te.encode(raw), JSON.parse(raw), FILE_CAP_BYTES.telegram, "Telegram", 0), null, file + ": VALIDITY: no ticket, so it waits");
      await docTicket(dir, "pip", "p.json", raw, sha, "html", page.length);
      const got = await ruledFile(dir, true, "pip", "p.json", te.encode(raw), JSON.parse(raw), FILE_CAP_BYTES.telegram, "Telegram", 0);
      assert(got && got.sha256 === sha && same(got.file.bytes, page) && got.file.ext === "html" && got.file.name.endsWith(".html"), file + ": the frozen page goes: " + JSON.stringify(got && got.file.name));
      assertEquals(await ruledFile(dir, false, "pip", "p.json", te.encode(raw), JSON.parse(raw), FILE_CAP_BYTES.telegram, "Telegram", 0), null, file + ": switched off");
      // The request's own name decides, whatever the ticket says it froze: a text file's bytes never go as a page.
      const tsha = await frozenDoc(dir, PLAN, "txt");
      await docTicket(dir, "pip", "p.json", raw, tsha, "txt", PLAN.length);
      assertEquals(await ruledFile(dir, true, "pip", "p.json", te.encode(raw), JSON.parse(raw), FILE_CAP_BYTES.telegram, "Telegram", 0), null, file + " with a text file's ticket");
    }
    const raw = JSON.stringify({ kind: "telegram", text: "the plan", file: "notes/plan.txt" });
    await docTicket(dir, "pip", "t.json", raw, sha, "html", page.length);
    assertEquals(await ruledFile(dir, true, "pip", "t.json", te.encode(raw), JSON.parse(raw), FILE_CAP_BYTES.telegram, "Telegram", 0), null, "a page's bytes under a text file's name");
    // And by approval the same: a page's bytes are never approved under a text file's name.
    const ap = await approvedFile(dir, { kind: "telegram", text: "x", file: "notes/plan.txt", file_sha256: sha, file_ext: "html" }, true, "Telegram", FILE_CAP_BYTES.telegram, 0);
    assert(ap && "error" in ap && /not named the way PROMPIT names one/.test(ap.error), JSON.stringify(ap));
    // VALIDITY: the same hand-made ticket for a text file's own bytes goes.
    const psha = await frozenDoc(dir, PLAN, "txt");
    await docTicket(dir, "pip", "t.json", raw, psha, "txt", PLAN.length);
    const ok = await ruledFile(dir, true, "pip", "t.json", te.encode(raw), JSON.parse(raw), FILE_CAP_BYTES.telegram, "Telegram", 0);
    assert(ok && ok.sha256 === psha, "a text file still goes by its ticket");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("telegram (files): an approved reply with a file goes by sendDocument, its text as the caption, the frozen bytes exactly under the request's own name; refused when off, never approved or over today's ten; by rule only with PROMPIT's ticket", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const sha = await frozenDoc(dir, PLAN, "md");
    const on: Partial<TelegramSettings> = { files: true };
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, tgApproved({ text: "the plan", file: "notes/plan.md", file_sha256: sha, file_ext: "md", file_bytes: PLAN.length }));
    const t1 = tg([]), u1 = tgUploads();
    const r1 = await telegramPass(dir, tgSettings(dir, on), TG, undefined, TNOW, t1.call, all, { upload: u1.upload });
    assertEquals([u1.calls.map((c) => c.method), t1.calls.filter((c) => c.method === "sendMessage").length, r1.state.sent, r1.state.files], [["sendDocument"], 0, 1, 1]);
    const f = u1.calls[0].form;
    assertEquals([[...f.keys()].sort(), f.get("caption")], [["caption", "chat_id", "document"], "@pip: the plan"]);
    const d = f.get("document") as File;
    assert(same(new Uint8Array(await d.arrayBuffer()), PLAN) && d.name === "plan.md" && d.type === "text/markdown; charset=utf-8", d.name + " " + d.type);
    assertEquals([(r1.status.today as Record<string, unknown>).files, r1.status.files], [1, true]);
    // Refused: nothing uploaded, no words in its place.
    const cases: [string, Record<string, unknown>, Partial<TelegramSettings>, TelegramState | undefined, RegExp][] = [
      ["off.json", { file: "x.md", file_sha256: sha, file_ext: "md" }, {}, undefined, /^files are switched off for Telegram \(DEPLOY, Telegram\)$/],
      ["nosha.json", { file: "x.md" }, on, undefined, /^its file was not approved in PROMPIT's OUTBOX$/],
      ["tenth.json", { file: "x.md", file_sha256: sha, file_ext: "md" }, on, { ...r1.state, files: FILES_PER_DAY }, /^today's limit of 10 files through Telegram is reached, so it was not sent$/],
      ["long.json", { text: "x".repeat(TELEGRAM_CAPTION_TEXT_MAX + 1), file: "x.md", file_sha256: sha, file_ext: "md" }, on, undefined, /^text longer than 950 characters, the most that goes with a file$/],
    ];
    for (const [name, o, over, st, why] of cases) {
      Deno.writeTextFileSync(`${outbox}/approved/${name}`, tgApproved(o));
      const t = tg([]), u = tgUploads();
      await telegramPass(dir, tgSettings(dir, over), TG, st, TNOW, t.call, all, { upload: u.upload });
      assertEquals([u.calls.length, t.calls.filter((c) => c.method === "sendMessage").length], [0, 0], name);
      const detail = String((readJson(`${outbox}/failed/${name}`).courier as { detail: string }).detail);
      assert(why.test(detail), name + ": " + detail);
    }
    // By rule: approval off for Telegram and Files on. Without a ticket it waits; with PROMPIT's ticket it goes, said so.
    const raw = JSON.stringify({ kind: "telegram", text: "the plan, by rule", file: "notes/plan.md" });
    Deno.writeTextFileSync(`${outbox}/rule.json`, raw);
    const t2 = tg([]), u2 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { ...on, auto_send: true }), TG, undefined, TNOW, t2.call, all, { upload: u2.upload });
    assert(exists(`${outbox}/rule.json`) && u2.calls.length === 0 && t2.calls.filter((c) => c.method === "sendMessage").length === 0, "VALIDITY: without a ticket it waits, and its words do not go alone");
    await docTicket(dir, "pip", "rule.json", raw, sha, "md", PLAN.length);
    const t3 = tg([]), u3 = tgUploads();
    const r3 = await telegramPass(dir, tgSettings(dir, { ...on, auto_send: true }), TG, undefined, TNOW, t3.call, all, { upload: u3.upload });
    assertEquals([u3.calls.map((c) => c.method), r3.state.auto, r3.state.files], [["sendDocument"], 1, 1]);
    const c = readJson(`${outbox}/sent/rule.json`).courier as Record<string, unknown>;
    assertEquals([c.auto, c.file_sha256, c.file_by], [true, sha, "rule"]);
    // One of PROMPIT's own answers never carries a file.
    Deno.mkdirSync(dir + "telegram-out/approved", { recursive: true });
    Deno.writeTextFileSync(dir + "telegram-out/approved/41.json", JSON.stringify({ kind: "reply", to: "telegram", text: "PROMPIT: ok", decided: "approve", decided_by: "operator", file_sha256: sha, file_ext: "md" }));
    const t6 = tg([]), u6 = tgUploads();
    await telegramPass(dir, tgSettings(dir, on), TG, undefined, TNOW, t6.call, all, { upload: u6.upload });
    assertEquals([u6.calls.length, t6.calls.filter((c) => c.method === "sendMessage").length], [0, 0]);
    assert(/a file goes only with a Prop's message/.test(Deno.readTextFileSync(dir + "telegram-out/failed/41.json")));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord (files): an approved message with a file is uploaded as its attachment, exactly the frozen bytes under the request's own name; refused when off; by rule only with PROMPIT's ticket", async () => {
  const dir = tmp(); const outbox = dir + "proj/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const sha = await frozenDoc(dir, PLAN, "md");
    const route = { project: "proj", outbox, allow: ["team", "me"] };
    const hooks = { team: HOOK, me: HOOK };
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, approved({ file: "notes/plan.md", file_sha256: sha, file_ext: "md", file_bytes: PLAN.length }));
    const u1 = uploads();
    const r1 = await deliverDiscord(route, connFile({ files: true }), hooks, freshDiscordDay(), now, noPost, undefined, { dir, upload: u1.upload });
    assertEquals([r1.sent, u1.calls.length, r1.day.files], [["a.json"], 1, 1]);
    assert(same(u1.calls[0].img.bytes, PLAN) && u1.calls[0].img.name === "plan.md" && u1.calls[0].img.ext === "md", "the frozen bytes, under the request's own name");
    assertEquals(u1.calls[0].body, { content: "here it is", allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS });
    Deno.writeTextFileSync(`${outbox}/approved/off.json`, approved({ file: "x.md", file_sha256: sha, file_ext: "md" }));
    const u2 = uploads();
    const r2 = await deliverDiscord(route, connFile(), hooks, freshDiscordDay(), now, noPost, undefined, { dir, upload: u2.upload });
    assertEquals([r2.sent, u2.calls.length], [[], 0]);
    assert(/^files are switched off for Discord \(DEPLOY, Discord\)$/.test(r2.failed[0]?.why ?? ""), JSON.stringify(r2.failed));
    // By rule: to Mine, whose messages go without approval. Without a ticket it waits; with one it goes.
    const raw = JSON.stringify({ kind: "message", to: "me", text: "the plan", file: "notes/plan.md" });
    Deno.writeTextFileSync(`${outbox}/rule.json`, raw);
    const u3 = uploads();
    const r3 = await deliverDiscord(route, connFile({ files: true }), hooks, freshDiscordDay(), now, noPost, undefined, { dir, upload: u3.upload });
    assertEquals([r3.sent, u3.calls.length, r3.failed], [[], 0, []], "VALIDITY: without a ticket it waits, and no failure is reported");
    assert(exists(`${outbox}/rule.json`));
    await docTicket(dir, "proj", "rule.json", raw, sha, "md", PLAN.length);
    const u4 = uploads();
    const r4 = await deliverDiscord(route, connFile({ files: true }), hooks, freshDiscordDay(), now, noPost, undefined, { dir, upload: u4.upload });
    assertEquals([r4.sent, u4.calls.length, r4.day.files], [["rule.json"], 1, 1]);
    assertEquals((readJson(`${outbox}/sent/rule.json`).courier as Record<string, unknown>).file_by, "rule");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email (files): an approved email with a file carries it as an attachment, the frozen bytes exactly, only to the operator's own address; a hand-written mail route never sends one", async () => {
  const dir = tmp(); const outbox = dir + "pip/outbox";
  try {
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    const sha = await frozenDoc(dir, PLAN, "md");
    const on: Partial<EmailSettings> = { files: true };
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, emApproved({ file: "notes/plan.md", file_sha256: sha, file_ext: "md", file_bytes: PLAN.length }));
    const box = mailbox([]);
    const r = await emailPass(dir, emSettings(dir, on), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, box.io, all, {});
    assertEquals([box.sent.length, box.sent[0]?.to, r.state.files], [1, [OWNER], 1]);
    const mime = box.sent[0].mime;
    const boundary = /Content-Type: multipart\/mixed; boundary="([^"]+)"/.exec(mime)?.[1] ?? "";
    const chunks = mime.split("--" + boundary);
    assertEquals(chunks.length, 4, "the head, the text, the file, the close");
    assert(/Content-Disposition: attachment; filename="plan\.md"/.test(chunks[2]) && /Content-Type: text\/markdown; charset=utf-8/.test(chunks[2]), chunks[2].slice(0, 200));
    assert(same(base64Bytes(chunks[2].split("\r\n\r\n")[1], FILE_CAP_BYTES.email)!, PLAN), "the frozen bytes, exactly");
    assert(!mime.includes("notes/plan.md"), "the path in the project is not in the mail");
    for (const [name, o, over, why] of [
      ["off.json", { file: "x.md", file_sha256: sha, file_ext: "md" }, {}, /files are switched off for Email \(DEPLOY, Email\)/],
      ["else.json", { to: ["someone@example.org"], file: "x.md", file_sha256: sha, file_ext: "md" }, on, /sends only to your own addresses/],
    ] as [string, Record<string, unknown>, Partial<EmailSettings>, RegExp][]) {
      Deno.writeTextFileSync(`${outbox}/approved/${name}`, emApproved(o));
      const b = mailbox([]);
      await emailPass(dir, emSettings(dir, over), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, b.io, all, {});
      assertEquals(b.sent.length, 0, name);
      assert(why.test(Deno.readTextFileSync(`${outbox}/failed/${name}`)), name);
    }
    // A hand-written route: refused approved, and left pending whatever its auto-approve list says.
    assert(/carries a file/.test((parseApproved(emApproved({ to: ["a@b.co"], file: "x.md" })) as { error: string }).error));
    assert(/carries a file/.test((parseApproved(emApproved({ to: ["a@b.co"], file_sha256: sha })) as { error: string }).error));
    const ro = dir + "route";
    Deno.mkdirSync(ro + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${ro}/pending.json`, JSON.stringify({ kind: "email", to: ["a@b.co"], subject: "s", body: "b", file: "x.md" }));
    Deno.writeTextFileSync(`${ro}/plain.json`, JSON.stringify({ kind: "email", to: ["a@b.co"], subject: "s", body: "b" }));
    let sends = 0;
    const rr = await deliverOutbox({ outbox: ro, allow_to: ["a@b.co"], auto_approve_to: ["a@b.co"] }, { host: "x", port: 465, user: "u", pass: "p", from: "f@x.co" }, () => { sends++; return Promise.resolve({ ok: true as const, reply: "250" }); });
    assertEquals([sends, rr.sent], [1, ["plain.json"]], "VALIDITY: the plain one on the list went");
    assert(exists(`${ro}/pending.json`), "the one with a file is left for the operator");
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- Files, Part C: a folder goes as one zip PROMPIT made ---- */
import { docRefOf } from "./images.ts";

/** A zip as PROMPIT's own writer lays one out (stored, one entry): a local header first, the end record last. */
function zipOf(name: string, body: Uint8Array): Uint8Array {
  const n = te.encode(name);
  const lh = new Uint8Array(30 + n.length), ch = new Uint8Array(46 + n.length), end = new Uint8Array(22);
  const lv = new DataView(lh.buffer), cv = new DataView(ch.buffer), ev = new DataView(end.buffer);
  lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint32(18, body.length, true); lv.setUint32(22, body.length, true); lv.setUint16(26, n.length, true); lh.set(n, 30);
  cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint32(20, body.length, true); cv.setUint32(24, body.length, true); cv.setUint16(28, n.length, true); ch.set(n, 46);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, 1, true); ev.setUint16(10, 1, true); ev.setUint32(12, ch.length, true); ev.setUint32(16, lh.length + body.length, true);
  const out = new Uint8Array(lh.length + body.length + ch.length + end.length);
  out.set(lh, 0); out.set(body, lh.length); out.set(ch, lh.length + body.length); out.set(end, lh.length + body.length + ch.length);
  return out;
}

Deno.test("files (folder): a request's folder goes as <its name>.zip, a zip by its first and last bytes, only as a zip PROMPIT froze; by Telegram's sendDocument, Discord's attachment and Email's attachment as application/zip; by rule only with PROMPIT's ticket; never by a hand-written mail route", async () => {
  assertEquals(DOC_MIME.zip, "application/zip");
  assertEquals([docRefOf({ folder: "games/Reports/" }), docRefOf({ file: "a.md" }), docRefOf({ file: "a.md", folder: "r" }), docRefOf({})], ["games/Reports.zip", "a.md", null, null]);
  assert(namesFile({ folder: "r" }) && !namesFile({ folder: "" }), "a folder is a file the request names");
  assertEquals([courierSentName("games/My Reports.zip", "zip"), courierSentName(docRefOf({ folder: "a/" }), "zip")], ["My_Reports.zip", "a.zip"]);
  const ZIP = zipOf("rep/a.md", PLAN);
  const dir = tmp();
  try {
    const sha = await frozenDoc(dir, ZIP, "zip");
    const o = { kind: "telegram", text: "x", folder: "rep", file_sha256: sha, file_ext: "zip", file_bytes: ZIP.length };
    const got = await approvedFile(dir, o, true, "Telegram", FILE_CAP_BYTES.telegram, 0);
    assert(got && "file" in got && same(got.file.bytes, ZIP) && got.file.name === "rep.zip" && got.file.ext === "zip", JSON.stringify(got));
    const refused = async (over: Record<string, unknown>) => { const r = await approvedFile(dir, { ...o, ...over }, true, "Telegram", FILE_CAP_BYTES.telegram, 0); return r && "error" in r ? r.error : JSON.stringify(r); };
    assertEquals(await refused({ file: "a.md" }), "a request carries one of image, video, file or folder, never two");
    assertEquals(await refused({ folder: undefined, file: "a.md" }), "the request's file is not named the way PROMPIT names one", "a zip is a folder's only");
    const md = await frozenDoc(dir, PLAN, "md");
    assertEquals(await refused({ file_sha256: md, file_ext: "md" }), "the request's file is not named the way PROMPIT names one", "a folder goes only as a zip");
    for (const [label, bytes] of [["no zip at all", PLAN], ["no end record", ZIP.slice(0, -1)], ["no first entry", new Uint8Array([0, ...ZIP])]] as const) {
      const s2 = await frozenDoc(dir, bytes, "zip");
      assertEquals(await refused({ file_sha256: s2 }), "the file is not the kind its name says", label);
    }
    // Telegram: sendDocument, the zip exactly, under the folder's name.
    const outbox = dir + "pip/outbox";
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, tgApproved({ text: "the reports", folder: "rep", file_sha256: sha, file_ext: "zip", file_bytes: ZIP.length }));
    const t1 = tg([]), u1 = tgUploads();
    const r1 = await telegramPass(dir, tgSettings(dir, { files: true }), TG, undefined, TNOW, t1.call, all, { upload: u1.upload });
    assertEquals([u1.calls.map((c) => c.method), r1.state.files], [["sendDocument"], 1]);
    const d = u1.calls[0].form.get("document") as File;
    assert(same(new Uint8Array(await d.arrayBuffer()), ZIP) && d.name === "rep.zip" && d.type === "application/zip", d.name + " " + d.type);
    // By rule: without a ticket it waits and its words do not go alone; with PROMPIT's ticket it goes.
    const raw = JSON.stringify({ kind: "telegram", text: "the reports, by rule", folder: "rep" });
    Deno.writeTextFileSync(`${outbox}/rule.json`, raw);
    const t2 = tg([]), u2 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { files: true, auto_send: true }), TG, undefined, TNOW, t2.call, all, { upload: u2.upload });
    assert(exists(`${outbox}/rule.json`) && u2.calls.length === 0 && t2.calls.filter((c) => c.method === "sendMessage").length === 0, "VALIDITY: without a ticket it waits");
    await docTicket(dir, "pip", "rule.json", raw, sha, "zip", ZIP.length);
    const t3 = tg([]), u3 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { files: true, auto_send: true }), TG, undefined, TNOW, t3.call, all, { upload: u3.upload });
    assertEquals(u3.calls.map((c) => (c.form.get("document") as File).name), ["rep.zip"]);
    // Discord: the attachment.
    const dout = dir + "proj/outbox";
    Deno.mkdirSync(dout + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${dout}/approved/a.json`, approved({ folder: "rep", file_sha256: sha, file_ext: "zip", file_bytes: ZIP.length }));
    const du = uploads();
    const dr = await deliverDiscord({ project: "proj", outbox: dout, allow: ["team", "me"] }, connFile({ files: true }), { team: HOOK, me: HOOK }, freshDiscordDay(), now, noPost, undefined, { dir, upload: du.upload });
    assertEquals([dr.sent, du.calls.length], [["a.json"], 1]);
    assert(same(du.calls[0].img.bytes, ZIP) && du.calls[0].img.name === "rep.zip" && du.calls[0].img.ext === "zip");
    // Email: an attachment of type application/zip, only to the operator.
    const eout = dir + "pip/outbox";
    Deno.writeTextFileSync(`${eout}/approved/e.json`, emApproved({ folder: "rep", file_sha256: sha, file_ext: "zip", file_bytes: ZIP.length }));
    const box = mailbox([]);
    await emailPass(dir, emSettings(dir, { files: true }), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, box.io, all, {});
    assertEquals(box.sent.length, 1);
    assert(/Content-Disposition: attachment; filename="rep\.zip"/.test(box.sent[0].mime) && /Content-Type: application\/zip/.test(box.sent[0].mime), box.sent[0].mime.slice(0, 600));
    // A hand-written mail route never sends one.
    assert(/carries a file/.test((parseApproved(emApproved({ to: ["a@b.co"], folder: "rep" })) as { error: string }).error));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- Files: a Markdown file sent as a Word or PowerPoint file PROMPIT wrote ---- */
import { officePartsOk, OFFICE_DOCX_PARTS } from "./images.ts";

/** A zip with these parts, stored, laid out as PROMPIT's writer lays one out (local headers, the directory, the end record). */
function zipNamesOf(names: readonly string[]): Uint8Array {
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let at = 0;
  for (const name of names) {
    const n = te.encode(name), body = te.encode("<x/>");
    const lh = new Uint8Array(30 + n.length), ch = new Uint8Array(46 + n.length);
    const lv = new DataView(lh.buffer), cv = new DataView(ch.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0800, true); lv.setUint32(18, body.length, true); lv.setUint32(22, body.length, true); lv.setUint16(26, n.length, true); lh.set(n, 30);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint32(20, body.length, true); cv.setUint32(24, body.length, true); cv.setUint16(28, n.length, true); cv.setUint32(42, at, true); ch.set(n, 46);
    parts.push(lh, body); central.push(ch); at += lh.length + body.length;
  }
  const cd = central.reduce((k, c) => k + c.length, 0), end = new Uint8Array(22), ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, names.length, true); ev.setUint16(10, names.length, true); ev.setUint32(12, cd, true); ev.setUint32(16, at, true);
  const all = [...parts, ...central, end], out = new Uint8Array(all.reduce((k, c) => k + c.length, 0));
  let o = 0;
  for (const c of all) { out.set(c, o); o += c.length; }
  return out;
}

Deno.test("files (office): a Word or PowerPoint file goes only as PROMPIT wrote it, named by \"as\": by Telegram's sendDocument, Discord's attachment and Email's attachment with its own type; by rule only with PROMPIT's ticket; a macro part, the Markdown itself, or \"as\" on a hand-written mail route never go", async () => {
  const DOCX = zipNamesOf(OFFICE_DOCX_PARTS);
  assert(officePartsOk(DOCX, "docx") && !officePartsOk(zipNamesOf([...OFFICE_DOCX_PARTS, "word/vbaProject.bin"]), "docx"), "VALIDITY: the stand-in is a Word file's shape");
  assertEquals([docRefOf({ file: "notes/Plan.md", as: "docx" }), courierSentName(docRefOf({ file: "notes/Plan.md", as: "docx" }), "docx")], ["notes/Plan.docx", "Plan.docx"]);
  const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const dir = tmp();
  try {
    const sha = await frozenDoc(dir, DOCX, "docx");
    const fields = { file: "notes/Plan.md", as: "docx", file_sha256: sha, file_ext: "docx", file_bytes: DOCX.length };
    // Telegram: sendDocument, the bytes exactly, under the Markdown's name with the new ending, typed as a Word file.
    const outbox = dir + "pip/outbox";
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, tgApproved({ text: "the plan", ...fields }));
    const t1 = tg([]), u1 = tgUploads();
    const r1 = await telegramPass(dir, tgSettings(dir, { files: true }), TG, undefined, TNOW, t1.call, all, { upload: u1.upload });
    assertEquals([u1.calls.map((c) => c.method), r1.state.files], [["sendDocument"], 1]);
    const d = u1.calls[0].form.get("document") as File;
    assert(same(new Uint8Array(await d.arrayBuffer()), DOCX) && d.name === "Plan.docx" && d.type === docxType, d.name + " " + d.type);
    // A frozen Word file with one more part (a macro's) is not sent, approved or not.
    const bad = zipNamesOf([...OFFICE_DOCX_PARTS, "word/vbaProject.bin"]);
    Deno.writeTextFileSync(`${outbox}/approved/b.json`, tgApproved({ text: "macro", ...fields, file_sha256: await frozenDoc(dir, bad, "docx"), file_bytes: bad.length }));
    const u2 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { files: true }), TG, undefined, TNOW, tg([]).call, all, { upload: u2.upload });
    assertEquals(u2.calls.length, 0, "a part outside the fixed list: nothing is sent");
    // By rule: without a ticket it waits and its words do not go alone; with PROMPIT's ticket it goes.
    const raw = JSON.stringify({ kind: "telegram", text: "the plan, by rule", file: "notes/Plan.md", as: "docx" });
    Deno.writeTextFileSync(`${outbox}/rule.json`, raw);
    const t3 = tg([]), u3 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { files: true, auto_send: true }), TG, undefined, TNOW, t3.call, all, { upload: u3.upload });
    assert(exists(`${outbox}/rule.json`) && u3.calls.length === 0 && t3.calls.filter((c) => c.method === "sendMessage").length === 0, "VALIDITY: without a ticket it waits");
    await docTicket(dir, "pip", "rule.json", raw, sha, "docx", DOCX.length);
    const u4 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { files: true, auto_send: true }), TG, undefined, TNOW, tg([]).call, all, { upload: u4.upload });
    assertEquals(u4.calls.map((c) => (c.form.get("document") as File).name), ["Plan.docx"]);
    // The Markdown PROMPIT read is never sent for it, even frozen under the request's hash.
    const md = await frozenDoc(dir, PLAN, "md");
    const refused = await approvedFile(dir, { kind: "telegram", text: "x", ...fields, file_sha256: md, file_ext: "md" }, true, "Telegram", FILE_CAP_BYTES.telegram, 0);
    assertEquals(refused, { error: "the request's file is not named the way PROMPIT names one" });
    // Discord: the attachment.
    const dout = dir + "proj/outbox";
    Deno.mkdirSync(dout + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${dout}/approved/a.json`, approved(fields));
    const du = uploads();
    const dr = await deliverDiscord({ project: "proj", outbox: dout, allow: ["team", "me"] }, connFile({ files: true }), { team: HOOK, me: HOOK }, freshDiscordDay(), now, noPost, undefined, { dir, upload: du.upload });
    assertEquals([dr.sent, du.calls.length], [["a.json"], 1]);
    assert(same(du.calls[0].img.bytes, DOCX) && du.calls[0].img.name === "Plan.docx" && du.calls[0].img.ext === "docx");
    // Email: an attachment of the Word type, only to the operator.
    Deno.writeTextFileSync(`${outbox}/approved/e.json`, emApproved(fields));
    const box = mailbox([]);
    await emailPass(dir, emSettings(dir, { files: true }), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, box.io, all, {});
    assertEquals(box.sent.length, 1);
    assert(/Content-Disposition: attachment; filename="Plan\.docx"/.test(box.sent[0].mime) && box.sent[0].mime.includes(`Content-Type: ${docxType}`), box.sent[0].mime.slice(0, 600));
    // A hand-written mail route never sends one; "as" alone names a file.
    assert(/carries a file/.test((parseApproved(emApproved({ to: ["a@b.co"], as: "docx" })) as { error: string }).error));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- Files, Part D: one speech file ---- */
import { wavHeadOk } from "./images.ts";
/** A plain speech file: RIFF, WAVE, a 16-byte PCM fmt block (16-bit), one data block of `data` bytes to the end. */
function plainWav9(channels: number, rate: number, data: number): Uint8Array {
  const b = new Uint8Array(44 + data), dv = new DataView(b.buffer);
  b.set(te.encode("RIFF"), 0); dv.setUint32(4, 36 + data, true); b.set(te.encode("WAVEfmt "), 8); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); dv.setUint16(22, channels, true); dv.setUint32(24, rate, true); dv.setUint32(28, rate * channels * 2, true);
  dv.setUint16(32, channels * 2, true); dv.setUint16(34, 16, true); b.set(te.encode("data"), 36); dv.setUint32(40, data, true);
  for (let i = 44; i < b.length; i++) b[i] = i % 251;
  return b;
}

Deno.test("files (speech): a .wav goes only as PROMPIT froze it, checked again by its WAV header and hash, as audio/wav under its own name by Telegram's sendDocument and Email's attachment; by rule only with a ticket; one count with the other files", async () => {
  assertEquals(DOC_MIME.wav, "audio/wav");
  // Re-aimed (speech-wav-strict): a plain speech file, as PROMPIT writes one (1 channel, 16 kHz, 16-bit, 4 samples).
  const WAV = plainWav9(1, 16_000, 8);
  assert(wavHeadOk(WAV) && !wavHeadOk(te.encode("RIFX\x24\x00\x00\x00WAVE")) && !wavHeadOk(te.encode("RIFF\x24\x00\x00\x00AVI LIST")) && !wavHeadOk(WAV.subarray(0, 11)));
  const dir = tmp();
  try {
    const sha = await frozenDoc(dir, WAV, "wav");
    const o = { kind: "telegram", text: "hear this", file: "speech/answer.wav", file_sha256: sha, file_ext: "wav", file_bytes: WAV.length };
    const got = await approvedFile(dir, o, true, "Telegram", FILE_CAP_BYTES.telegram, 0);
    assert(got && "file" in got && same(got.file.bytes, WAV) && got.file.name === "answer.wav" && got.file.ext === "wav", JSON.stringify(got));
    const refused = async (over: Record<string, unknown>, today = 0) => { const r = await approvedFile(dir, { ...o, ...over }, true, "Telegram", FILE_CAP_BYTES.telegram, today); return r && "error" in r ? r.error : JSON.stringify(r); };
    const fake = await frozenDoc(dir, te.encode("MZ not a sound at all"), "wav");
    assertEquals(await refused({ file_sha256: fake }), "the file is not the kind its name says", "the header, checked again");
    // Speech-wav-strict: a file that begins as a WAV does but is not a plain one (here a LIST block after the header) is
    // refused the same way.
    const loose = WAV.slice(); loose.set(te.encode("LIST"), 36);
    assertEquals(await refused({ file_sha256: await frozenDoc(dir, loose, "wav") }), "the file is not the kind its name says", "the whole file, checked again");
    await frozenDoc(dir, te.encode("RIFF\x24\x00\x00\x00WAVEother"), "wav", "4".repeat(64));
    assertEquals(await refused({ file_sha256: "4".repeat(64) }), "the file is not the one that was approved", "the hash, checked again");
    assertEquals(await refused({}, FILES_PER_DAY), "today's limit of 10 files through Telegram is reached, so it was not sent", "one count with the other files");
    // Telegram: sendDocument, audio/wav, its own name.
    const outbox = dir + "pip/outbox";
    Deno.mkdirSync(outbox + "/approved", { recursive: true });
    Deno.writeTextFileSync(`${outbox}/approved/a.json`, tgApproved({ text: "hear this", file: "speech/answer.wav", file_sha256: sha, file_ext: "wav", file_bytes: WAV.length }));
    const t1 = tg([]), u1 = tgUploads();
    const r1 = await telegramPass(dir, tgSettings(dir, { files: true }), TG, undefined, TNOW, t1.call, all, { upload: u1.upload });
    assertEquals([u1.calls.map((c) => c.method), r1.state.files], [["sendDocument"], 1]);
    const d = u1.calls[0].form.get("document") as File;
    assert(same(new Uint8Array(await d.arrayBuffer()), WAV) && d.name === "answer.wav" && d.type === "audio/wav", d.name + " " + d.type);
    // By rule: without a ticket it waits and its words do not go alone; with PROMPIT's ticket it goes.
    const raw = JSON.stringify({ kind: "telegram", text: "by rule", file: "speech/answer.wav" });
    Deno.writeTextFileSync(`${outbox}/rule.json`, raw);
    const t2 = tg([]), u2 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { files: true, auto_send: true }), TG, undefined, TNOW, t2.call, all, { upload: u2.upload });
    assert(exists(`${outbox}/rule.json`) && u2.calls.length === 0 && t2.calls.filter((c) => c.method === "sendMessage").length === 0, "VALIDITY: without a ticket it waits");
    await docTicket(dir, "pip", "rule.json", raw, sha, "wav", WAV.length);
    const t3 = tg([]), u3 = tgUploads();
    await telegramPass(dir, tgSettings(dir, { files: true, auto_send: true }), TG, undefined, TNOW, t3.call, all, { upload: u3.upload });
    assertEquals(u3.calls.map((c) => (c.form.get("document") as File).name), ["answer.wav"]);
    // Email: an attachment of type audio/wav.
    Deno.writeTextFileSync(`${outbox}/approved/e.json`, emApproved({ file: "speech/answer.wav", file_sha256: sha, file_ext: "wav", file_bytes: WAV.length }));
    const box = mailbox([]);
    await emailPass(dir, emSettings(dir, { files: true }), PASS, placed({ pass_n: 1 }), TNOW, NOLEGACY, box.io, all, {});
    assertEquals(box.sent.length, 1);
    assert(/Content-Disposition: attachment; filename="answer\.wav"/.test(box.sent[0].mime) && /Content-Type: audio\/wav/.test(box.sent[0].mime), box.sent[0].mime.slice(0, 600));
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

/* ---- Files in: text files that come with a message ------------------------------------------------------------------ */

import {
  fileInExt, fileInName, fileInVerdict, takeFiles, fetchCapped, discordFileCandidates, telegramFileRef,
  FILE_IN_MAX_BYTES, FILES_IN_PER_MESSAGE, FILES_IN_PER_DAY, FILE_IN_EXTS, type FileCandidate,
} from "./images.ts";
import { discordPass } from "./courier.ts";

const fileCand = (ext: "txt" | "md" | "csv" | "json", bytes: Uint8Array | { error: string }, declared?: number): FileCandidate & { asked: () => number } => {
  let n = 0;
  return { ext, ...(declared !== undefined ? { declared } : {}), get: () => { n++; return Promise.resolve(bytes instanceof Uint8Array ? { bytes } : bytes); }, asked: () => n };
};

Deno.test("files in: a text file is taken by the last extension of its sender's name and its own bytes: UTF-8, no NUL, not empty, within 4 MB; its name is the courier's", async () => {
  assertEquals([FILE_IN_MAX_BYTES, FILES_IN_PER_MESSAGE, FILES_IN_PER_DAY, [...FILE_IN_EXTS]], [4 * 1024 * 1024, 4, 40, ["txt", "md", "csv", "json"]]);
  // Taken: each of the four, upper case too, and a name with a path in it gives only its extension.
  assertEquals(["a.txt", "b.md", "c.csv", "d.json", "NOTES.TXT", "Plan.Md", "../../etc/passwd.txt", "C:\\Users\\x\\data.CSV", "dir/sub/.json"].map(fileInExt),
    ["txt", "md", "csv", "json", "txt", "md", "txt", "csv", "json"]);
  // Not taken: any other extension, one that only looks like it, none at all.
  assertEquals(["a.pdf", "a.txt.exe", "a.html", "txt", "a.txt.", "a.txt ", "a.markdown", "", "a.js", "a.jsonl"].map(fileInExt), [null, null, null, null, null, null, null, null, null, null]);
  assertEquals([fileInExt(undefined), fileInExt(7), fileInExt("x".repeat(1001) + ".txt")], [null, null, null]);
  assertEquals(fileInName("123", 2, "csv"), "123-f2.csv");
  // The bytes decide whether it is text.
  assertEquals(fileInVerdict(te.encode("plain words, é ✓")), { ok: true });
  assertEquals(fileInVerdict(new Uint8Array(0)), { error: "it is empty" });
  assertEquals(fileInVerdict(Uint8Array.from([0x61, 0x00, 0x62])), { error: "it holds a NUL byte, so it is not text" });
  assertEquals(fileInVerdict(Uint8Array.from([0x61, 0xff, 0xfe, 0x62])), { error: "it is not UTF-8 text" });
  assertEquals(fileInVerdict(Uint8Array.from([0xe2, 0x82])), { error: "it is not UTF-8 text" }, "a sequence cut short");
  assert("error" in fileInVerdict(new Uint8Array(FILE_IN_MAX_BYTES + 1).fill(0x61)), "one byte past the size");
  assertEquals(fileInVerdict(new Uint8Array(FILE_IN_MAX_BYTES).fill(0x61)), { ok: true }, "VALIDITY: exactly the size is taken");
  const dir = tmp();
  try {
    // Five candidates: four looked at, the fifth said; one declared too large is never fetched; one not UTF-8 is a note.
    const big = fileCand("txt", te.encode("never"), FILE_IN_MAX_BYTES + 1);
    const c = [fileCand("txt", te.encode("one")), big, fileCand("csv", Uint8Array.from([0xff, 0x00])), fileCand("json", te.encode("{\"a\":1}")), fileCand("md", te.encode("# five"))];
    const r = await takeFiles(dir, "77", c, 0);
    assertEquals(r.files, ["77-f1.txt", "77-f4.json"]);
    assertEquals(r.notes, ["file 2 not taken: it is larger than 4.0 MB", "file 3 not taken: it holds a NUL byte, so it is not text", "1 more not taken: at most 4 files a message"]);
    assertEquals([r.taken, big.asked(), c[4].asked()], [2, 0, 0], "the large one and the fifth were never asked for");
    assertEquals(ls(dir), ["77-f1.txt", "77-f4.json"]);
    // An existing file is never written over.
    Deno.writeTextFileSync(dir + "78-f1.md", "already here");
    const r2 = await takeFiles(dir, "78", [fileCand("md", te.encode("new words"))], 0);
    assertEquals([r2.files, r2.taken, Deno.readTextFileSync(dir + "78-f1.md")], [["78-f1.md"], 0, "already here"]);
    // The day's count: the 40th is taken, the 41st is not.
    const r3 = await takeFiles(dir, "79", [fileCand("txt", te.encode("40th")), fileCand("txt", te.encode("41st"))], FILES_IN_PER_DAY - 1);
    assertEquals([r3.files, r3.notes, r3.taken], [["79-f1.txt"], ["file 2 and any after it not taken: today's limit of 40 files is reached"], 1]);
    // A download that fails is a note.
    const r4 = await takeFiles(dir, "80", [fileCand("txt", { error: "it could not be downloaded" })], 0);
    assertEquals([r4.files, r4.notes], [[], ["file 1 not taken: it could not be downloaded"]]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
  // Read up to the cap and no further, whatever was declared: a body longer than it is cut and refused.
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(ctl) { pulled++; ctl.enqueue(new Uint8Array(1024 * 1024).fill(0x61)); } });
  const got = await fetchCapped("https://cdn.discordapp.com/attachments/1/2/x.txt", FILE_IN_MAX_BYTES, () => Promise.resolve(new Response(endless, { status: 200, headers: { "content-length": "10" } })));
  assert("error" in got && /larger than 4\.0 MB/.test(got.error) && pulled <= 6, `${JSON.stringify(got)}, ${pulled} chunks`);
  let init: RequestInit | null = null;
  await fetchCapped("https://cdn.discordapp.com/attachments/1/2/x.txt", FILE_IN_MAX_BYTES, (_u, i) => { init = i; return Promise.resolve(answer(te.encode("ok"))); });
  assertEquals((init as unknown as RequestInit).redirect, "error", "a redirect is never followed");
});

Deno.test("discord (files in): with Files on, a Prop channel's or a hall's text files come in beside the message from Discord's CDN only; never a support channel's or an issue desk's; Files off takes none even with Images on", async () => {
  const root = tmp();
  try {
    const files = { "notes.TXT": te.encode("line one\nline two\n"), "data.csv": te.encode("a,b\n1,2\n"), "shot.png": pic("png", 900), "paper.pdf": te.encode("%PDF-1.7"), "bad.md": Uint8Array.from([0xff, 0xfe]) };
    const link = `https://cdn.discordapp.com/attachments/${CH}/9/linked.txt?ex=1`;
    const m = dmsg(1, { content: `see ${link}`, embeds: [{ url: link }], attachments: [att("notes.TXT", 18), att("shot.png", 900), att("data.csv", 8), att("paper.pdf", 8), att("bad.md", 2)] });
    // Files on, Images off: the text files and no picture.
    const c1 = cdn(files), d1 = root + "files";
    const r1 = await readChannel(dest("butler", d1), BOT_TOKEN, freshReadState("home", now), now, d1, botList([m]).call, { on: false, files: true, fetch: c1.fetch });
    assertEquals(ls(d1), [`${sf(1)}-f1.txt`, `${sf(1)}-f2.csv`, `${sf(1)}.json`], "named by the courier, the extension in lower case");
    const j = readJson(`${d1}/${sf(1)}.json`);
    assertEquals([j.files, j.file_notes, "images" in j], [[`${sf(1)}-f1.txt`, `${sf(1)}-f2.csv`], ["file 3 not taken: it is not UTF-8 text"], false]);
    assertEquals(j.attachments, ["notes.TXT", "shot.png", "data.csv", "paper.pdf", "bad.md"], "the names it always carried");
    assert(same(Deno.readFileSync(`${d1}/${sf(1)}-f1.txt`), files["notes.TXT"]));
    assertEquals(c1.urls.map((u) => new URL(u).pathname.split("/").pop()), ["notes.TXT", "data.csv", "bad.md"], "only the text files were asked for; never the picture, the PDF, the link in the text or the embed");
    assertEquals(r1.rs.files_in, 2, "counted toward the day, apart from images");
    assertEquals(r1.rs.images ?? 0, 0);
    // Both on: the picture as an image, the text files as files; a text file is not tried as an image as well.
    const c2 = cdn(files), d2 = root + "both";
    await readChannel(dest("butler", d2), BOT_TOKEN, freshReadState("home", now), now, d2, botList([m]).call, { on: true, files: true, fetch: c2.fetch });
    const j2 = readJson(`${d2}/${sf(1)}.json`);
    assertEquals([j2.images, j2.image_notes, j2.files], [[`${sf(1)}-1.png`], ["image 2 not taken: it is not a PNG, JPEG, GIF or WebP image"], [`${sf(1)}-f1.txt`, `${sf(1)}-f2.csv`]]);
    // Files off, Images on: no file, exactly as before.
    const c3 = cdn(files), d3 = root + "imgonly";
    await readChannel(dest("butler", d3), BOT_TOKEN, freshReadState("home", now), now, d3, botList([m]).call, { on: true, files: false, fetch: c3.fetch });
    assert(!ls(d3).some((n) => /-f\d/.test(n)) && !("files" in readJson(`${d3}/${sf(1)}.json`)), "Files off: no text file, whatever Images says: " + ls(d3).join(" "));
    // A hall takes them too.
    const d4 = root + "hall";
    await readChannel(dest("hall", d4), BOT_TOKEN, freshReadState("home", now), now, d4, botList([m]).call, { on: false, files: true, fetch: cdn(files).fetch });
    assertEquals(readJson(`${d4}/${sf(1)}.json`).files, [`${sf(1)}-f1.txt`, `${sf(1)}-f2.csv`]);
    // A support channel: strangers. Never fetched.
    const c5 = cdn(files), d5 = root + "support";
    await readChannel(dest("support", d5), BOT_TOKEN, freshReadState("home", now), now, d5, botList([m]).call, { on: true, files: true, fetch: c5.fetch });
    assertEquals([c5.urls.length, ls(d5)], [0, [`${sf(1)}.json`]], "a support question's text file is never fetched");
    // An issue desk with Screenshots on: pictures only, never a text file.
    const c6 = cdn(files), d6 = root + "desk";
    const desk: DiscordDestination = { name: "desk", mine: false, kind: "bot", channel: CH, read: { mode: "issues", project: "Home", allow_from: [], per_author_hour: 5, daily_files: 500, reply_daily_cap: 200, screenshots: true, shots_per_ticket: 4 } as DiscordRead };
    await readChannel(desk, BOT_TOKEN, freshReadState("desk", now), now, d6, botList([dmsg(1, { content: "it crashes", attachments: [att("notes.TXT", 18), att("shot.png", 900)] })]).call, { on: true, files: true, fetch: c6.fetch });
    assert(!ls(d6).some((n) => /-f\d/.test(n)) && !("files" in readJson(`${d6}/${sf(1)}.json`)), "an issue desk takes no text file: " + ls(d6).join(" "));
    // An attachment address off the CDN, or another path on it, is never fetched, whatever its name.
    const c7 = cdn(files), d7 = root + "elsewhere";
    await readChannel(dest("butler", d7), BOT_TOKEN, freshReadState("home", now), now, d7, botList([dmsg(1, { attachments: [
      { filename: "notes.TXT", size: 18, url: "https://evil.example/attachments/1/2/notes.TXT" },
      { filename: "notes.TXT", size: 18, url: "https://cdn.discordapp.com/ephemeral/1/2/notes.TXT" },
      { filename: "notes.TXT", size: 18, url: "http://cdn.discordapp.com/attachments/1/2/notes.TXT" },
    ] })]).call, { on: false, files: true, fetch: c7.fetch });
    assertEquals([c7.urls.length, ls(d7)], [0, [`${sf(1)}.json`]]);
    assertEquals(discordFileCandidates([{ filename: "a.txt", url: "https://cdn.discordapp.com.evil.example/attachments/1/2/a.txt" }]).length, 0);
    // The 41st of the day: the message arrives, with the note.
    const d8 = root + "day";
    const r8 = await readChannel(dest("butler", d8), BOT_TOKEN, { ...freshReadState("home", now), files_in: FILES_IN_PER_DAY }, now, d8, botList([dmsg(1, { attachments: [att("data.csv", 8)] })]).call, { on: false, files: true, fetch: cdn(files).fetch });
    assertEquals([r8.written, readJson(`${d8}/${sf(1)}.json`).file_notes], [[sf(1)], ["file 1 and any after it not taken: today's limit of 40 files is reached"]]);
    // A new day starts the count again.
    const r9 = await readChannel(dest("butler", root + "newday"), BOT_TOKEN, { ...freshReadState("home", now), day: "2026-10-11", files_in: FILES_IN_PER_DAY }, now, root + "newday", botList([dmsg(1, { attachments: [att("data.csv", 8)] })]).call, { on: false, files: true, fetch: cdn(files).fetch });
    assertEquals(r9.rs.files_in, 1);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("discord (files in): the courier asks for the CDN when Files is on for a channel read into a Prop, takes files only where it may reach it, and says a restart is needed where it may not", async () => {
  const root = tmp(), inbox = root + "inbox";
  try {
    const cpath = `${root}connectors.json`;
    const write = (d: Record<string, unknown>) => Deno.writeTextFileSync(cpath, JSON.stringify({ discord: { enabled: true, destinations: [dest("butler", inbox)], mine_daily_cap: 20, ...d }, routes: [] }));
    const cfg = { alerts: "x", gotify_url: "http://127.0.0.1:1", gotify_token: "t", poll_seconds: 15, heartbeat_minutes: 30, digest_hour: null, include_detail: false, routes: [], discord_bot_token: BOT_TOKEN };
    const st0 = { last_seq: 0, last_hash: null, last_heartbeat: null, silent_since: null, last_digest_day: null, counts: {} };
    const asked: Deno.PermissionDescriptor[] = [];
    const m = dmsg(1, { attachments: [att("data.csv", 8)] });
    const pass = async (cdnOk: boolean) => {
      const c = cdn({ "data.csv": te.encode("a,b\n") });
      const r = await discordPass(cfg as never, cpath, { ...st0, discord_read: { [CH]: freshReadState("home", now) } } as never, now, noPost, undefined,
        (d) => { asked.push(d); return d.name === "net" && (d as { host?: string }).host === "cdn.discordapp.com:443" ? cdnOk : true; }, botList([m]).call, { fetch: c.fetch });
      return { r, urls: c.urls };
    };
    write({ files: true });
    const ok = await pass(true);
    assert(asked.some((d) => d.name === "net" && (d as { host?: string }).host === "cdn.discordapp.com:443"), "the CDN is asked for with Files on and Images off");
    assertEquals([ok.urls.length, ls(inbox).filter((n) => n.includes("-f"))], [1, [`${sf(1)}-f1.csv`]], "VALIDITY: the pass read the channel and took the file");
    Deno.removeSync(inbox, { recursive: true });
    const stale = await pass(false);
    assertEquals([stale.urls.length, ls(inbox).filter((n) => n.includes("-f")), (stale.r.status as { restart_needed?: boolean }).restart_needed], [0, [], true], "no reach: nothing fetched, a restart is said");
    asked.length = 0;
    write({});
    await pass(true);
    assert(!asked.some((d) => (d as { host?: string }).host === "cdn.discordapp.com:443"), "Files and Images off: the CDN is never asked for");
  } finally { Deno.removeSync(root, { recursive: true }); }
});

const docUpdate = (uid: number, from: string, doc: Record<string, unknown>, o: Record<string, unknown> = {}) => ({
  update_id: uid,
  message: { message_id: uid + 70, date: 1791540000, chat: { id: Number(from), type: "private" }, from: { id: Number(from), first_name: "Ann" }, document: { file_id: `doc_${uid}`, ...doc }, ...o },
});

Deno.test("telegram (files in): with Files on, a text document from someone on the list is a message, its caption its text, the file beside it; without a caption still a message; Files off, a stranger, or a path that climbs takes none", async () => {
  const text = te.encode("name,score\nann,3\n");
  const fetchOf = (urls: string[], bytes: Uint8Array = text): ImageFetch => (u) => { urls.push(u); return Promise.resolve(answer(bytes)); };
  const docFile = () => ({ status: 200, body: { ok: true, result: { file_path: "documents/file_3.csv" } } });
  const dir = tmp();
  try {
    const urls: string[] = [];
    const t1 = tg([
      docUpdate(41, ME, { file_name: "Scores.CSV", mime_type: "text/csv", file_size: text.length }, { caption: "@pip sum these" }),
      docUpdate(42, ME, { file_name: "../../notes.md", mime_type: "text/markdown" }),
      docUpdate(43, STRANGER, { file_name: "x.txt" }, { caption: "let me in" }),
      docUpdate(44, ME, { file_name: "big.txt", file_size: FILE_IN_MAX_BYTES + 1 }, { caption: "too big" }),
      docUpdate(45, ME, { file_name: "paper.pdf", mime_type: "application/pdf" }, { caption: "a pdf" }),
    ], docFile);
    const r1 = await telegramPass(dir, tgSettings(dir, { images: false, files: true }), TG, undefined, TNOW, t1.call, all, { fetch: fetchOf(urls) });
    const j = readJson(`${dir}${TELEGRAM_IN_DIR}/41.json`);
    assertEquals([j.text, j.files, "images" in j], ["@pip sum these", ["41-f1.csv"], false], "the caption is the text");
    assertEquals([readJson(`${dir}${TELEGRAM_IN_DIR}/42.json`).text, readJson(`${dir}${TELEGRAM_IN_DIR}/42.json`).files], ["", ["42-f1.md"]], "no caption: still a message, its file named by the courier, never by its path");
    assertEquals(readJson(`${dir}${TELEGRAM_IN_DIR}/44.json`).file_notes, ["file 1 not taken: it is larger than 4.0 MB"]);
    assertEquals(ls(dir + TELEGRAM_IN_DIR), ["41-f1.csv", "41.json", "42-f1.md", "42.json", "44.json"], "a PDF is no text file: ignored as any document always was");
    assert(same(Deno.readFileSync(`${dir}${TELEGRAM_IN_DIR}/41-f1.csv`), text));
    assertEquals(t1.calls.filter((c) => c.method === "getFile").map((c) => c.body.file_id), ["doc_41", "doc_42"], "the stranger's, the too large one's and the PDF's never asked for");
    assertEquals(urls, [`https://api.telegram.org/file/bot${TG}/documents/file_3.csv`, `https://api.telegram.org/file/bot${TG}/documents/file_3.csv`], "Telegram's own host, by the path it answered");
    assertEquals(r1.state.files_in, 2);
    // Files off: a text document is ignored as any document always was, caption or none.
    const dir2 = tmp();
    try {
      const u2: string[] = [];
      const t2 = tg([docUpdate(41, ME, { file_name: "a.txt" }), docUpdate(42, ME, { file_name: "b.txt" }, { caption: "hi" })], docFile);
      const r2 = await telegramPass(dir2, tgSettings(dir2, { images: true, files: false }), TG, undefined, TNOW, t2.call, all, { fetch: fetchOf(u2) });
      assertEquals([ls(dir2 + TELEGRAM_IN_DIR), r2.state.ignored, u2.length], [[], 2, 0]);
    } finally { Deno.removeSync(dir2, { recursive: true }); }
    // A path that climbs never goes into an address; the message still arrives, with a note.
    for (const bad of ["../../../etc/passwd", "documents/../x.txt", "http://evil.example/x.txt"]) {
      const dir3 = tmp();
      try {
        const u3: string[] = [];
        const t3 = tg([docUpdate(51, ME, { file_name: "a.txt" }, { caption: "hi" })], () => ({ status: 200, body: { ok: true, result: { file_path: bad } } }));
        await telegramPass(dir3, tgSettings(dir3, { files: true }), TG, undefined, TNOW, t3.call, all, { fetch: fetchOf(u3) });
        assertEquals([u3.length, ls(dir3 + TELEGRAM_IN_DIR), readJson(`${dir3}${TELEGRAM_IN_DIR}/51.json`).file_notes], [0, ["51.json"], ["file 1 not taken: Telegram did not say where it is"]], bad);
      } finally { Deno.removeSync(dir3, { recursive: true }); }
    }
    // Bytes that are not text, whatever the name says: a note, no file.
    const dir4 = tmp();
    try {
      const t4 = tg([docUpdate(61, ME, { file_name: "a.txt" }, { caption: "x" })], docFile);
      await telegramPass(dir4, tgSettings(dir4, { files: true }), TG, undefined, TNOW, t4.call, all, { fetch: fetchOf([], Uint8Array.from([0x4d, 0x5a, 0x00, 0x90])) });
      assertEquals([ls(dir4 + TELEGRAM_IN_DIR), readJson(`${dir4}${TELEGRAM_IN_DIR}/61.json`).file_notes], [["61.json"], ["file 1 not taken: it holds a NUL byte, so it is not text"]]);
    } finally { Deno.removeSync(dir4, { recursive: true }); }
    // No size said, and more sent than the cap: the courier reads up to the cap and no further, then says why.
    const dir5 = tmp();
    try {
      const chunk = 64 * 1024, total = 8 * 1024 * 1024;
      let pulled = 0;
      const long: ImageFetch = () => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        pull(c) { if (pulled >= total) { c.close(); return; } pulled += chunk; c.enqueue(new Uint8Array(chunk).fill(0x61)); },
      }), { status: 200 }));
      const t5 = tg([docUpdate(71, ME, { file_name: "long.txt" }, { caption: "x" })], docFile);
      await telegramPass(dir5, tgSettings(dir5, { files: true }), TG, undefined, TNOW, t5.call, all, { fetch: long });
      assertEquals([ls(dir5 + TELEGRAM_IN_DIR), readJson(`${dir5}${TELEGRAM_IN_DIR}/71.json`).file_notes], [["71.json"], ["file 1 not taken: it is larger than 4.0 MB"]]);
      assert(pulled <= FILE_IN_MAX_BYTES + 4 * chunk, `read ${pulled} bytes where the cap is ${FILE_IN_MAX_BYTES}`);
    } finally { Deno.removeSync(dir5, { recursive: true }); }
    // A document its sender marked as an image, with Images on, is a picture and not a file as well.
    assertEquals(telegramFileRef({ document: { file_id: "d1", file_name: "a.txt" } }), { file_id: "d1", ext: "txt" });
    assertEquals(telegramFileRef({ document: { file_id: "bad id!", file_name: "a.txt" } }), null);
    assertEquals(telegramFileRef({ photo: [{ file_id: "p" }] }), null);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("email (files in): the text attachments of the operator's own authenticated mail are kept beside it, base64 or quoted-printable; another charset is dropped with its note; off, or a stranger's, stay named and dropped", async () => {
  const csv = te.encode("a,b\n1,2\n");
  const parts = [
    { type: "text/csv; charset=utf-8", name: "data.csv", bytes: csv },
    { type: "text/plain; charset=windows-1252", name: "old.txt", bytes: te.encode("plain") },
    { type: "application/pdf", name: "paper.pdf", bytes: te.encode("%PDF-1.7") },
    { type: "application/octet-stream", name: "list.JSON", bytes: te.encode("[1,2]") },
  ];
  const walked = messageText(mailWith(parts));
  assertEquals(walked.files.map((f) => [f.note, f.ext]), [["attachment omitted: data.csv", "csv"], ["attachment omitted: old.txt", "txt"], ["attachment omitted: list.JSON", "json"]]);
  assertEquals(walked.omitted.length, 4, "each still named as omitted");
  const dir = tmp();
  try {
    const r = await emailPass(dir, emSettings(dir, { images: false, files: true }), PASS, placed(), TNOW, NOLEGACY, mailbox([[mailWith(parts)]]).io, all, {});
    assertEquals(ls(dir + EMAIL_IN_DIR), ["e1-f1.csv", "e1-f3.json", "e1.json"]);
    const j = readJson(`${dir}${EMAIL_IN_DIR}/e1.json`);
    assertEquals([j.files, j.file_notes], [["e1-f1.csv", "e1-f3.json"], ["file 2 not taken: its character set is windows-1252, not UTF-8"]]);
    const t = String(j.text);
    assert(t.includes("[attachment omitted: old.txt]") && t.includes("[attachment omitted: paper.pdf]") && !t.includes("data.csv") && !t.includes("list.JSON"), t);
    assert(same(Deno.readFileSync(`${dir}${EMAIL_IN_DIR}/e1-f1.csv`), csv));
    assertEquals(r.state.files_in, 2);
  } finally { Deno.removeSync(dir, { recursive: true }); }
  // Quoted-printable, as a mailer writes a text attachment.
  const qpBody = "# Plan\r\nCaf=C3=A9 cr=C3=A8me =E2=80=94 fine\r\n" + "x".repeat(70) + "=\r\n" + "y".repeat(10) + "\r\n";
  const qpMail = te.encode([
    "Delivered-To: " + BOT,
    `Authentication-Results: mx.google.com;\r\n       spf=pass smtp.mailfrom=x;\r\n       dmarc=pass (p=NONE sp=QUARANTINE dis=NONE) header.from=gmail.com`,
    `From: Owner <${OWNER}>`, `To: ${BOT}`, "Subject: @pip the plan", "Message-ID: <qp1@mail.gmail.com>", "Date: Mon, 12 Oct 2026 10:00:00 +0000",
    "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="QB"', "",
    "--QB", "Content-Type: text/plain; charset=UTF-8", "", "Read the plan.",
    "--QB", 'Content-Type: text/markdown; charset="UTF-8"; name="plan.md"', "Content-Transfer-Encoding: quoted-printable", 'Content-Disposition: attachment; filename="plan.md"', "", qpBody,
    "--QB", 'Content-Type: text/plain; charset=us-ascii; name="a.txt"', "Content-Transfer-Encoding: 7bit", 'Content-Disposition: attachment; filename="a.txt"', "", "seven bit",
    "--QB--", "",
  ].join("\r\n"));
  const dq = tmp();
  try {
    await emailPass(dq, emSettings(dq, { files: true }), PASS, placed(), TNOW, NOLEGACY, mailbox([[qpMail]]).io, all, {});
    assertEquals(ls(dq + EMAIL_IN_DIR), ["e1-f1.md", "e1-f2.txt", "e1.json"]);
    assertEquals(Deno.readTextFileSync(`${dq}${EMAIL_IN_DIR}/e1-f1.md`), "# Plan\r\nCafé crème — fine\r\n" + "x".repeat(70) + "y".repeat(10) + "\r\n");
    assertEquals(Deno.readTextFileSync(`${dq}${EMAIL_IN_DIR}/e1-f2.txt`), "seven bit");
  } finally { Deno.removeSync(dq, { recursive: true }); }
  // An empty text file (no base64 at all) is not taken, and the note says it is empty.
  const de = tmp();
  try {
    await emailPass(de, emSettings(de, { files: true }), PASS, placed(), TNOW, NOLEGACY, mailbox([[mailWith([{ type: "text/plain; charset=utf-8", name: "empty.txt", bytes: new Uint8Array(0) }])]]).io, all, {});
    assertEquals([ls(de + EMAIL_IN_DIR), readJson(`${de}${EMAIL_IN_DIR}/e1.json`).file_notes], [["e1.json"], ["file 1 not taken: it is empty"]]);
  } finally { Deno.removeSync(de, { recursive: true }); }
  // OFF: as before, byte for byte in what is written.
  const d2 = tmp();
  try {
    await emailPass(d2, emSettings(d2, { files: false }), PASS, placed(), TNOW, NOLEGACY, mailbox([[mailWith(parts)]]).io, all, {});
    const j = readJson(`${d2}${EMAIL_IN_DIR}/e1.json`);
    assertEquals([ls(d2 + EMAIL_IN_DIR), "files" in j, String(j.text).includes("[attachment omitted: data.csv]")], [["e1.json"], false, true]);
  } finally { Deno.removeSync(d2, { recursive: true }); }
  // A stranger's mail is a support question: its text file is never kept.
  const d3 = tmp();
  try {
    await emailPass(d3, emSettings(d3, { files: true }), PASS, placed(), TNOW, NOLEGACY, mailbox([[mailWith(parts, { from: "Someone <someone@example.org>", subject: "help" })]]).io, all, {});
    assertEquals([ls(d3 + EMAIL_IN_DIR), ls(d3 + SUPPORT_IN_DIR)], [[], ["e1.json"]]);
    assertEquals("files" in readJson(`${d3}${SUPPORT_IN_DIR}/e1.json`), false);
  } finally { Deno.removeSync(d3, { recursive: true }); }
});

/* ---- Word and PowerPoint files in: their words, as a text file ------------------------------------------------------ */

import { fileInKind, fileInCap } from "./images.ts";
import { OFFICE_IN_MAX_BYTES } from "./office.ts";

/** A .docx or .pptx built here, its parts stored (office_test.ts builds them every other way). */
function officeZip(parts: [string, string][]): Uint8Array {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const le = (v: number, n: number) => Array.from({ length: n }, (_, i) => (v >>> (8 * i)) & 255);
  const out: number[] = [], cd: number[] = [];
  for (const [name, text] of parts) {
    const d = te.encode(text), nm = te.encode(name), off = out.length, c = crc(d);
    out.push(...le(0x04034b50, 4), ...le(20, 2), 0, 0, 0, 0, 0, 0, 0, 0, ...le(c, 4), ...le(d.length, 4), ...le(d.length, 4), ...le(nm.length, 2), 0, 0, ...nm, ...d);
    cd.push(...le(0x02014b50, 4), ...le(20, 2), ...le(20, 2), 0, 0, 0, 0, 0, 0, 0, 0, ...le(c, 4), ...le(d.length, 4), ...le(d.length, 4), ...le(nm.length, 2), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...le(off, 4), ...nm);
  }
  const at = out.length;
  out.push(...cd, ...le(0x06054b50, 4), 0, 0, 0, 0, ...le(parts.length, 2), ...le(parts.length, 2), ...le(cd.length, 4), ...le(at, 4), 0, 0);
  return Uint8Array.from(out);
}
const OFFICE_RELS = (main: string) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${main}"/></Relationships>`;
const wordFile = (...paras: string[]) => officeZip([["_rels/.rels", OFFICE_RELS("word/document.xml")],
  ["word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`]]);
const deckFile = (...titles: string[]) => officeZip([["_rels/.rels", OFFICE_RELS("ppt/presentation.xml")],
  ["ppt/presentation.xml", `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${titles.map((_, i) => `<p:sldId r:id="s${i}"/>`).join("")}</p:sldIdLst></p:presentation>`],
  ["ppt/_rels/presentation.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${titles.map((_, i) => `<Relationship Id="s${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/s${i}.xml"/>`).join("")}</Relationships>`],
  ...titles.map((t, i): [string, string] => [`ppt/slides/s${i}.xml`, `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`])]);
const officeNote = async (n: number, kind: "Word" | "PowerPoint", b: Uint8Array) =>
  `file ${n} is the text of a ${kind} file (${Math.max(1, Math.round(b.length / 1024))} KB, sha256 ${(await sha256Hex(b)).slice(0, 16)}): pictures, layout, comments and notes are not in it`;

Deno.test("office in: a Word or PowerPoint file's words are taken as a text file under the files' name, counts and day; the original is never written; refused ones say why and the rest go on", async () => {
  assertEquals([fileInKind("a.DOCX"), fileInKind("x/../deck.pptx"), fileInKind("a.md"), fileInKind("a.docm"), fileInKind("a.doc"), fileInKind("a.xlsx")],
    [{ ext: "txt", office: "docx" }, { ext: "txt", office: "pptx" }, { ext: "md" }, null, null, null]);
  assertEquals([fileInCap({ office: "docx" }), fileInCap({}), OFFICE_IN_MAX_BYTES], [20 * 1048576, FILE_IN_MAX_BYTES, 20 * 1048576]);
  const word = wordFile("Hello", "World"), deck = deckFile("One", "Two");
  const cand = (office: "docx" | "pptx", bytes: Uint8Array | { error: string }, declared?: number) => ({ ...fileCand("txt", bytes, declared), office });
  const dir = tmp();
  try {
    const big = cand("docx", word, OFFICE_IN_MAX_BYTES + 1);
    const r = await takeFiles(dir, "41", [cand("docx", word), cand("pptx", te.encode("not a zip")), big, cand("pptx", deck), fileCand("csv", te.encode("a,b\n"))], 0);
    assertEquals(r.files, ["41-f1.txt", "41-f4.txt"]);
    assertEquals(ls(dir), ["41-f1.txt", "41-f4.txt"], "only the words, never the original");
    assertEquals([Deno.readTextFileSync(dir + "41-f1.txt"), Deno.readTextFileSync(dir + "41-f4.txt")], ["Hello\nWorld", "Slide 1\nOne\n\nSlide 2\nTwo"]);
    assertEquals(r.notes, [await officeNote(1, "Word", word), "file 2 not taken: it is not a Word or PowerPoint file (not a zip)", "file 3 not taken: it is larger than 20.0 MB", await officeNote(4, "PowerPoint", deck), "1 more not taken: at most 4 files a message"]);
    assertEquals([r.taken, big.asked()], [2, 0], "counted as files; one said to be larger than the cap is never downloaded");
    // Larger than a text file may be (5 MB) is no reason by itself: the original's own cap is 20 MB.
    const five = cand("docx", word, 5 * 1048576);
    assertEquals((await takeFiles(dir, "42", [five], 0)).files, ["42-f1.txt"]);
    assertEquals(five.asked(), 1);
    // The day: the 41st is not taken, whatever kind it is.
    assertEquals((await takeFiles(dir, "43", [cand("docx", word)], FILES_IN_PER_DAY)).notes, ["file 1 and any after it not taken: today's limit of 40 files is reached"]);
    // A file already there is never written over.
    Deno.writeTextFileSync(dir + "44-f1.txt", "first");
    const again = await takeFiles(dir, "44", [cand("docx", word)], 0);
    assertEquals([again.files, again.taken, Deno.readTextFileSync(dir + "44-f1.txt")], [["44-f1.txt"], 0, "first"]);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});

Deno.test("discord (office in): with Files on, a Word or PowerPoint attachment from a Prop channel comes in as its words, downloaded up to 20 MB; never tried as a picture; off, or an older kind, never downloaded", async () => {
  const root = tmp();
  try {
    const word = wordFile("from Discord"), files = { "Notes.DOCX": word, "deck.pptx": te.encode("PK\x03\x04" + "broken ".repeat(8)), "old.doc": te.encode("x"), "shot.png": pic("png", 900) };
    const m = dmsg(1, { content: "read these", attachments: [att("Notes.DOCX", word.length), att("deck.pptx", 60), att("old.doc", 1), att("shot.png", 900)] });
    const c = cdn(files), d = root + "on";
    const r = await readChannel(dest("butler", d), BOT_TOKEN, freshReadState("home", now), now, d, botList([m]).call, { on: false, files: true, fetch: c.fetch });
    const j = readJson(`${d}/${sf(1)}.json`);
    assertEquals([j.files, j.file_notes, "images" in j], [[`${sf(1)}-f1.txt`], [await officeNote(1, "Word", word), "file 2 not taken: it is cut short or damaged (it has no end record)"], false]);
    assertEquals(Deno.readTextFileSync(`${d}/${sf(1)}-f1.txt`), "from Discord");
    assertEquals(ls(d), [`${sf(1)}-f1.txt`, `${sf(1)}.json`], "only the words, never the original");
    assertEquals(c.urls.map((u) => new URL(u).pathname.split("/").pop()), ["Notes.DOCX", "deck.pptx"], "the .doc and the picture are never downloaded as files");
    assertEquals(r.rs.files_in, 1);
    // Images on as well: the Office files are files, never tried as pictures (the .doc is, as any other attachment is).
    const cb = cdn(files), db = root + "both";
    await readChannel(dest("butler", db), BOT_TOKEN, freshReadState("home", now), now, db, botList([m]).call, { on: true, files: true, fetch: cb.fetch });
    const jb = readJson(`${db}/${sf(1)}.json`);
    assertEquals([jb.files, jb.images, jb.image_notes], [[`${sf(1)}-f1.txt`], [`${sf(1)}-2.png`], ["image 1 not taken: it is not a PNG, JPEG, GIF or WebP image"]]);
    assertEquals(cb.urls.map((u) => new URL(u).pathname.split("/").pop()).filter((x) => x !== "old.doc" && x !== "shot.png"), ["Notes.DOCX", "deck.pptx"], "each Office file asked for once, as a file");
    assertEquals(discordFileCandidates([att("a.docx", OFFICE_IN_MAX_BYTES)])[0].declared, OFFICE_IN_MAX_BYTES);
    // Files off: never downloaded.
    const c2 = cdn(files), d2 = root + "off";
    await readChannel(dest("butler", d2), BOT_TOKEN, freshReadState("home", now), now, d2, botList([m]).call, { on: false, files: false, fetch: c2.fetch });
    assertEquals([c2.urls.length, ls(d2)], [0, [`${sf(1)}.json`]]);
  } finally { Deno.removeSync(root, { recursive: true }); }
});

Deno.test("telegram (office in): a Word or PowerPoint document from someone on the list is a message with its words beside it, with a caption or without; a broken one says why; one said to be over 20 MB is never asked for", async () => {
  const word = wordFile("from Telegram"), deck = deckFile("Slide title");
  const byPath: Record<string, Uint8Array> = { "documents/w.docx": word, "documents/d.pptx": deck, "documents/b.docx": te.encode("nope") };
  const urls: string[] = [];
  const fetch: ImageFetch = (u) => { urls.push(u); return Promise.resolve(answer(byPath[u.split(`/file/bot${TG}/`)[1]] ?? new Uint8Array(0))); };
  const path: Record<string, string> = { doc_41: "documents/w.docx", doc_42: "documents/d.pptx", doc_43: "documents/b.docx", doc_44: "documents/w.docx" };
  const dir = tmp();
  try {
    const t = tg([
      docUpdate(41, ME, { file_name: "Report.docx", file_size: word.length }, { caption: "@pip summarise" }),
      docUpdate(42, ME, { file_name: "deck.PPTX" }),
      docUpdate(43, ME, { file_name: "broken.docx" }, { caption: "this one" }),
      docUpdate(44, ME, { file_name: "huge.docx", file_size: OFFICE_IN_MAX_BYTES + 1 }, { caption: "too big" }),
      docUpdate(45, STRANGER, { file_name: "x.docx" }, { caption: "let me in" }),
    ], (id) => ({ status: 200, body: { ok: true, result: { file_path: path[id] } } }));
    const r = await telegramPass(dir, tgSettings(dir, { files: true }), TG, undefined, TNOW, t.call, all, { fetch });
    const at = (n: number) => readJson(`${dir}${TELEGRAM_IN_DIR}/${n}.json`);
    assertEquals([at(41).text, at(41).files, at(41).file_notes], ["@pip summarise", ["41-f1.txt"], [await officeNote(1, "Word", word)]]);
    assertEquals([at(42).text, at(42).files, at(42).file_notes], ["", ["42-f1.txt"], [await officeNote(1, "PowerPoint", deck)]], "without a caption, still a message");
    assertEquals([at(43).files, at(43).file_notes], [undefined, ["file 1 not taken: it is not a Word or PowerPoint file (not a zip)"]]);
    assertEquals(at(44).file_notes, ["file 1 not taken: it is larger than 20.0 MB"]);
    assertEquals([Deno.readTextFileSync(`${dir}${TELEGRAM_IN_DIR}/41-f1.txt`), Deno.readTextFileSync(`${dir}${TELEGRAM_IN_DIR}/42-f1.txt`)], ["from Telegram", "Slide 1\nSlide title"]);
    assertEquals(t.calls.filter((c) => c.method === "getFile").map((c) => c.body.file_id), ["doc_41", "doc_42", "doc_43"], "the one over 20 MB and the stranger's are never asked for");
    assertEquals(r.state.files_in, 2);
  } finally { Deno.removeSync(dir, { recursive: true }); }
  // No size said, and more sent than 20 MB: read up to the cap and no further, then said.
  const dir2 = tmp();
  try {
    const chunk = 64 * 1024, total = 24 * 1048576;
    let pulled = 0;
    const long: ImageFetch = () => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      pull(c) { if (pulled >= total) { c.close(); return; } pulled += chunk; c.enqueue(new Uint8Array(chunk)); },
    }), { status: 200 }));
    const t2 = tg([docUpdate(46, ME, { file_name: "long.docx" }, { caption: "x" })], () => ({ status: 200, body: { ok: true, result: { file_path: "documents/l.docx" } } }));
    await telegramPass(dir2, tgSettings(dir2, { files: true }), TG, undefined, TNOW, t2.call, all, { fetch: long });
    assertEquals([ls(dir2 + TELEGRAM_IN_DIR), readJson(`${dir2}${TELEGRAM_IN_DIR}/46.json`).file_notes], [["46.json"], ["file 1 not taken: it is larger than 20.0 MB"]]);
    assert(pulled > FILE_IN_MAX_BYTES && pulled <= OFFICE_IN_MAX_BYTES + 4 * chunk, `read ${pulled} bytes where the cap is ${OFFICE_IN_MAX_BYTES}`);
  } finally { Deno.removeSync(dir2, { recursive: true }); }
});

Deno.test("email (office in): a base64 Word or PowerPoint attachment of the operator's own mail comes in as its words, whatever character set the part names; a broken one stays named, with why", async () => {
  const word = wordFile("from email"), deck = deckFile("mailed");
  const parts = [
    { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", name: "Plan.docx", bytes: word },
    { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation; charset=binary", name: "talk.pptx", bytes: deck },
    { type: "application/octet-stream", name: "bad.docx", bytes: te.encode("not a zip at all") },
    { type: "application/msword", name: "old.doc", bytes: te.encode("x") },
  ];
  const dir = tmp();
  try {
    const r = await emailPass(dir, emSettings(dir, { files: true }), PASS, placed(), TNOW, NOLEGACY, mailbox([[mailWith(parts)]]).io, all, {});
    assertEquals(ls(dir + EMAIL_IN_DIR), ["e1-f1.txt", "e1-f2.txt", "e1.json"]);
    const j = readJson(`${dir}${EMAIL_IN_DIR}/e1.json`);
    assertEquals([j.files, j.file_notes], [["e1-f1.txt", "e1-f2.txt"], [await officeNote(1, "Word", word), await officeNote(2, "PowerPoint", deck), "file 3 not taken: it is not a Word or PowerPoint file (not a zip)"]]);
    assertEquals([Deno.readTextFileSync(`${dir}${EMAIL_IN_DIR}/e1-f1.txt`), Deno.readTextFileSync(`${dir}${EMAIL_IN_DIR}/e1-f2.txt`)], ["from email", "Slide 1\nmailed"]);
    const t = String(j.text);
    assert(t.includes("[attachment omitted: bad.docx]") && t.includes("[attachment omitted: old.doc]") && !t.includes("Plan.docx") && !t.includes("talk.pptx"), t);
    assertEquals(r.state.files_in, 2);
  } finally { Deno.removeSync(dir, { recursive: true }); }
});
