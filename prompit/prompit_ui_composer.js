"use strict";
/** Grow with the text, up to a share of the chat panel, then scroll inside. */
function autoGrow() {
  const el = $("prompt");
  // Measured in a box with no width (hidden, or before the first layout), the
  // placeholder wraps every word and the one-line pill comes up two lines
  // tall for nothing. Leave the height alone until there is a width to
  // measure against; the next input or mode change measures again.
  if (!el.clientWidth) return;
  const panel = document.querySelector(".col.c2");
  const max = Math.max(90, Math.round((panel ? panel.clientHeight : 600) * 0.4));
  el.style.height = "auto";                       // measure the content, not the box
  const want = Math.min(el.scrollHeight, max);
  el.style.height = want + "px";
  el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
}

/** The line the caret sits on, and where it starts. */
function caretLine(el) {
  const upto = el.value.slice(0, el.selectionStart);
  const start = upto.lastIndexOf("\n") + 1;
  const end = el.value.indexOf("\n", el.selectionStart);
  return { start, text: el.value.slice(start, end < 0 ? el.value.length : end) };
}

const LIST_RE = /^(\s*)(?:(\d+)([.)])|([-*]))(\s+)(.*)$/;

/**
 * Continue a list on a new line, the way every editor does: "1. " becomes
 * "2. ", a bullet repeats, and pressing the newline key on an EMPTY item ends
 * the list instead of leaving a dangling marker behind.
 * Returns true if it handled the key.
 */
function continueList(el) {
  const { start, text } = caretLine(el);
  const m = LIST_RE.exec(text);
  if (!m) return false;
  const [, indent, num, dot, bullet, gap, rest] = m;
  if (!rest.trim()) {
    // Empty item: drop the marker and end the list.
    const before = el.value.slice(0, start);
    const after = el.value.slice(start + text.length);
    el.value = before + after;
    el.selectionStart = el.selectionEnd = before.length;
    autoGrow();
    return true;
  }
  const marker = num !== undefined ? (parseInt(num, 10) + 1) + dot : bullet;
  const insert = "\n" + indent + marker + gap;
  const at = el.selectionStart;
  el.value = el.value.slice(0, at) + insert + el.value.slice(el.selectionEnd);
  el.selectionStart = el.selectionEnd = at + insert.length;
  autoGrow();
  return true;
}

function onPromptKey(e) {
  const el = e.target;
  if (e.key === "Escape") { $("mention").classList.add("hidden"); mentionIdx = -1; return; }

  const picker = $("mention");
  const pickerOpen = !picker.classList.contains("hidden") && picker.children.length > 0;
  if (pickerOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    moveMention(e.key === "ArrowDown" ? 1 : -1);
    return;
  }

  if (e.key !== "Enter") return;
  // Never send mid-composition: with an IME, Enter is confirming a candidate,
  // not finishing a sentence.
  if (e.isComposing || e.keyCode === 229) return;

  if (pickerOpen) { e.preventDefault(); takeMention(); return; }
  if (e.shiftKey) {
    // Shift+Enter is the newline — and the newline is where lists continue.
    if (continueList(el)) e.preventDefault();
    return;
  }
  e.preventDefault();
  // v12.69 (B1): in Prop mode the composer is ADD TASK (onMode hides GO and shows ADD TASK), so Enter adds the task.
  // send() posted START_GEN with mode "butler", which the server ran as Pep in the Prop's folder, superseding the
  // Prop's task in flight.
  if ($("mode").value === "butler") { addPropTask().catch(oops); return; }
  // v12.75 (review g6 G1): send() is async and Enter holds no catch of its own, so a failure (a 401, "Reopen PROMPIT")
  // vanished and Enter did nothing. oops says it now. Promise.resolve, because the suite's older stand-in for send() is
  // not a promise.
  Promise.resolve(send()).catch(oops);
}

/* ---------------------------- attachments ---------------------------- */
/* v12.75 (review g6 G9): what the server takes of ONE attachment (splitAttachments in prompit_attachments.ts): a data URL
   of at most 15,000,000 characters, and for a picture (png, jpeg, gif, webp) at most 11,000,000 characters of base64 (about
   8 MB). Past those it refuses the file in silence, after the page has read the whole thing into memory and sent it. A test
   holds these two numbers at or below the server's. */
const ATTACH_URL_MAX = 15_000_000;
const ATTACH_IMAGE_B64_MAX = 11_000_000;
/** Why a file is more than the server takes, in words for the chat, or "" when it would be taken. Judged from its size
 *  and type alone, before a byte of it is read. */
function attachRefusal(f) {
  const size = f.size || 0;
  const b64 = 4 * Math.ceil(size / 3);
  // The string the server measures is "data:<type>;base64," followed by the base64.
  const url = ("data:" + (f.type || "application/octet-stream") + ";base64,").length + b64;
  const picture = /^image\/(?:png|jpe?g|gif|webp)$/i.test(f.type || "");
  if (!(picture ? b64 > ATTACH_IMAGE_B64_MAX : url > ATTACH_URL_MAX)) return "";
  const mb = (chars) => (Math.floor(chars / 4 * 3 / 100000) / 10) + " MB";
  return f.name + " (" + (Math.round(size / 100000) / 10) + " MB) is more than PROMPIT takes as an attachment: up to "
    + mb(ATTACH_IMAGE_B64_MAX) + " for a picture and " + mb(ATTACH_URL_MAX) + " for anything else. It was not attached.";
}
function onAttach(ev) {
  const t = AT(); if (!t) return;
  for (const f of ev.target.files) {
    const why = attachRefusal(f);
    if (why) { sysLine(t, why, true); continue; }
    const reader = new FileReader();
    reader.onload = () => {
      t.attachments.push({ name: f.name, dataUrl: reader.result, isImage: /^image\//.test(f.type), bytes: f.size });
      if (t === AT()) renderTray();
    };
    reader.onerror = () => sysLine(t, "could not read " + f.name, true);
    reader.readAsDataURL(f);
  }
  ev.target.value = "";
}

function renderTray() {
  const host = $("tray"), t = AT();
  host.innerHTML = "";
  if (!t) return;
  t.attachments.forEach((a, i) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    const label = document.createElement("span");
    // A folder is marked as one. Attaching a folder sends its listing, not its
    // contents, and a chip that looked identical to a file's would promise the
    // model something it is not going to get.
    label.textContent = (a.isChat ? "⚯ " : a.isImage ? "🖼 " : a.isDir ? "🗀 " : "📎 ") + a.name;
    chip.appendChild(label);
    if (a.isChat) {
      // What it will cost, said before it is sent rather than discovered in the
      // CTX meter afterwards. The ~ is the app's mark for a character estimate:
      // no engine has counted these tokens, and one that has not been counted
      // must not be printed as if it had.
      const tagEl = document.createElement("span");
      tagEl.className = "ok";
      tagEl.textContent = a.tokens ? "~" + kfmt(a.tokens) + " tok" : "read-only";
      chip.appendChild(tagEl);
    }
    if (a.isImage) {
      const tagEl = document.createElement("span");
      const ok = visionOk();
      tagEl.className = ok ? "ok" : "no";
      tagEl.textContent = ok ? "→ vision" : "· not sent";
      chip.appendChild(tagEl);
    }
    const x = document.createElement("button");
    x.className = "x"; x.textContent = "×";
    x.onclick = () => { t.attachments.splice(i, 1); renderTray(); };
    chip.appendChild(x);
    host.appendChild(chip);
  });
}

function visionOk() {
  const p = $("provider").value;
  // Matches the server: a capability report only exists for a server PROMPIT
  // started. If it did not start one, it does not claim to know.
  return isEngineProv(p) && (llama.running ? !!llama.caps.vision : true);
}

/* -------------------------- composer commands --------------------------
 *
 * "/" in the composer offers the verbs the MODEL actually has, pre-formatted.
 * It is a typing aid, not a new capability: everything it inserts is text the
 * model was always able to act on, and nothing here does anything by itself.
 *
 * That is why the list is filtered by MODE. A verb offered in a mode that
 * cannot dispatch it is the failure this repo keeps recording (4.1l): a
 * control that looks wired up, is reliably emitted, and is reliably ignored.
 * Pep has file blocks and nothing else. Pump and Prop have the sandbox
 * verbs and no shell at all, so a command they cannot run is not offered. */
const CMD_ALL = "oneshot loop butler";
const COMPOSER_CMDS = [
  { key: "new", modes: CMD_ALL, hint: "write a whole new file", insert: "Create " },
  { key: "read", modes: "loop butler", hint: "read a file before changing it", insert: "Read " },
  { key: "range", modes: "loop butler", hint: "read only certain lines (cheap)", insert: "Read lines " },
  { key: "outline", modes: "loop butler", hint: "see a file's shape for a tenth of a read", insert: "Outline " },
  { key: "search", modes: "loop butler", hint: "find where something is, no reading", insert: "Search for " },
  { key: "patch", modes: "loop butler", hint: "change part of a file, not all of it", insert: "Patch " },
  { key: "sandbox", modes: "loop butler", hint: "run a script to check your work", insert: "Sandbox " },
  { key: "skill", modes: "loop butler", hint: "load one of your saved skills", insert: "Skill " },
  { key: "list", modes: "loop butler", hint: "what is in a folder, with sizes and times", insert: "List " },
  // Real in Pump and Prop: PROMPIT does these itself, through the same
  // OS-scoped child every write uses.
  { key: "copy", modes: "loop butler oneshot", hint: "copy a file", insert: "Copy " },
  { key: "move", modes: "loop butler", hint: "move or rename a file", insert: "Move " },
  { key: "delete", modes: "loop butler", hint: "delete a file (there is no undo)", insert: "Delete " },
];


/** The commands this mode can honour. */
function cmdsForMode() {
  const m = $("mode").value;
  const rows = [];
  for (const c of COMPOSER_CMDS) {
    if (!c.modes.split(" ").includes(m)) continue;
    // One row PER SAVED SKILL (v11.39), so a skill is a thing you can pick
    // rather than a name you have to remember and spell into the prose. The
    // key carries no space: a space closes the picker. Falls back to the bare
    // verb when nothing is saved yet.
    if (c.key === "skill" && skillList.length) {
      for (const s of skillList) {
        rows.push({ key: "skill:" + s.name, modes: c.modes, hint: s.description || "load this skill first", insert: "Load skill " + s.name + " first, then " });
      }
      continue;
    }
    rows.push(c);
  }
  return rows;
}

/* ---------------------------- @ mentions ---------------------------- */
/* Which row of the @ picker is highlighted, and what it would insert. Enter
   is a send key now, so the picker has to be keyboard-driveable or it becomes
   mouse-only. */
let mentionIdx = -1, mentionAt = -1, mentionCaret = -1;
// What the picker is offering: paths, or commands.
let mentionKind = "file";
let mentionCmds = [];
/** Which input the picker is serving, and how a pick should be written into
 *  it. "chat" writes "@path " and may attach; "glob" writes a bare relative
 *  path, because the watcher box holds PATTERNS, not mentions — an @ there
 *  would be matched literally against a filename and never fire. */
let mentionEl = null;
let mentionStyle = "chat";
/** v12.75 (review g6 G6): the folder (tab id, "" when none) the open picker was drawn for. Its offsets (mentionAt,
 *  mentionCaret) are positions in THAT folder's draft; the picker used to outlive a switch of folder, and Enter then
 *  wrote folder A's pick into folder B's draft at A's offsets. */
let mentionTab = "";
const mentionNow = () => { const t = AT(); return t ? t.id : ""; };
/** True when a pick can no longer be applied where it was offered: the folder changed, or the character that opened the
 *  picker ("@" or "/") is no longer at its offset in the box (the box was refilled). Every way a pick is written (Enter,
 *  a click, a press) goes through insertCommand or insertMention, which ask this first: a stale one shuts the picker
 *  and writes nothing. */
function mentionStale(el, ch, at) {
  return mentionTab !== mentionNow() || el.value.charAt(at) !== ch;
}
/** Shut the picker without taking anything. Called on blur by the boxes it serves (`e` is that event: the blur of any
 *  other control leaves it alone). */
function closeMention(e) {
  if (e && mentionEl && e.target !== mentionEl) return;
  $("mention").classList.add("hidden");
  mentionIdx = -1;
}

function paintMention() {
  const rows = $("mention").children;
  for (let i = 0; i < rows.length; i++) rows[i].classList.toggle("on", i === mentionIdx);
  if (mentionIdx >= 0 && rows[mentionIdx]) rows[mentionIdx].scrollIntoView({ block: "nearest" });
}
function moveMention(step) {
  const n = $("mention").children.length;
  if (!n) return;
  mentionIdx = (mentionIdx + step + n) % n;
  paintMention();
}
function takeMention() {
  const picker = $("mention");
  if (picker.classList.contains("hidden") || !picker.children.length) return;
  const i = mentionIdx >= 0 ? mentionIdx : 0;
  if (mentionKind === "cmd") {
    const c = mentionCmds[i];
    if (c) insertCommand(c, mentionAt, mentionCaret);
    return;
  }
  const row = $("mention").children[i];
  if (row) insertMention(row.textContent, mentionAt, mentionCaret);
}

/** Put the command's verb in and leave the caret after it.
 *
 *  It used to insert a whole sentence with a placeholder pre-selected, so
 *  choosing /copy committed you to "Copy SRC to DST." and to naming a file that
 *  might not exist yet. The verb alone is the point: it saves the typing and
 *  gets out of the way. */
function insertCommand(c, at, caret) {
  const el = $("prompt");
  if (mentionStale(el, "/", at)) { closeMention(); return; }
  el.value = el.value.slice(0, at) + c.insert + el.value.slice(caret);
  $("mention").classList.add("hidden");
  mentionIdx = -1;
  autoGrow();
  el.focus();
  el.setSelectionRange(at + c.insert.length, at + c.insert.length);
}

function onPromptInput(e) {
  autoGrow();
  mentionEl = e.target; mentionStyle = "chat";
  scanForPicker(e.target);
}

/** The watcher's path box. Same picker, no commands, and a pick goes in as a
 *  plain path. A pattern with no wildcard is a PREFIX, so "@Receipts/" becomes
 *  "Receipts/" and means everything under it, which is what naming a folder
 *  there is for. */
function onGlobsInput(e) {
  mentionEl = e.target; mentionStyle = "glob";
  scanForPicker(e.target);
}

function onGlobsKey(e) {
  const picker = $("mention");
  const open = !picker.classList.contains("hidden") && picker.children.length > 0;
  if (e.key === "Escape") { picker.classList.add("hidden"); mentionIdx = -1; return; }
  if (!open) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); moveMention(e.key === "ArrowDown" ? 1 : -1); return; }
  if (e.key === "Enter") { e.preventDefault(); takeMention(); }
}

function scanForPicker(el) {
  const caret = el.selectionStart, upto = el.value.slice(0, caret);
  const picker = $("mention");
  const t = AT();
  const close = () => { picker.classList.add("hidden"); mentionIdx = -1; };
  const startsWord = (i) =>
    i === 0 || (mentionStyle === "glob" ? /[\s,]/ : /\s/).test(upto[i - 1]);

  // Whichever trigger is NEARER the caret wins. Both are word-initial, so they
  // cannot both be open, and a path typed after an @ is full of slashes that
  // must not reopen the command list underneath it.
  const at = upto.lastIndexOf("@");
  const sl = upto.lastIndexOf("/");
  const cmdWins = mentionStyle === "chat" && sl > at && startsWord(sl);
  const fileWins = at >= 0 && startsWord(at);

  if (cmdWins) {
    const term = upto.slice(sl + 1);
    if (/\s/.test(term)) { close(); return; }
    const hits = cmdsForMode().filter((c) => c.key.toLowerCase().startsWith(term.toLowerCase()));
    if (!hits.length) { close(); return; }
    picker.innerHTML = "";
    mentionKind = "cmd"; mentionCmds = hits;
    mentionAt = sl; mentionCaret = caret; mentionIdx = 0; mentionTab = mentionNow();
    // v12.75 (review g6 G6): a press anywhere on the picker (its scrollbar, its padding) keeps the focus in the box, or
    // the blur would shut the picker under the pointer.
    picker.onmousedown = (ev) => ev.preventDefault();
    hits.forEach((c) => {
      const row = document.createElement("div");
      const k = document.createElement("b"); k.textContent = "/" + c.key;
      const h = document.createElement("i"); h.textContent = c.hint;
      row.appendChild(k); row.appendChild(h);
      // mousedown, not click: the textarea blurs first and would close it.
      row.onmousedown = (ev) => { ev.preventDefault(); insertCommand(c, sl, caret); };
      picker.appendChild(row);
    });
    picker.classList.remove("hidden");
    paintMention();
    return;
  }

  if (!t || !fileWins) { close(); return; }
  const term = upto.slice(at + 1);
  if (/\s/.test(term)) { close(); return; }
  const hits = t.filePaths.filter((p) => p.toLowerCase().includes(term.toLowerCase())).slice(0, 25);
  if (!hits.length) { close(); return; }
  picker.innerHTML = "";
  mentionKind = "file";
  mentionAt = at; mentionCaret = caret; mentionIdx = 0; mentionTab = mentionNow();
  picker.onmousedown = (ev) => ev.preventDefault();
  for (const p of hits) {
    const row = document.createElement("div");
    row.textContent = p;
    // v12.75 (review g6 G6): like a command row, a press keeps the focus in the box. The picker now closes when the box
    // loses it, and the click that picks would otherwise come after the blur has shut the picker.
    row.onmousedown = (ev) => ev.preventDefault();
    row.onclick = () => insertMention(p, at, caret);
    picker.appendChild(row);
  }
  picker.classList.remove("hidden");
  paintMention();
}

function insertMention(path, at, caret) {
  const t = AT(); if (!t || at < 0) return;
  const el = mentionEl || $("prompt");
  if (mentionStale(el, "@", at)) { closeMention(); return; }

  // The WATCHER box holds patterns, so a pick is written as a bare relative
  // path: an "@" there would be matched literally against a filename and the
  // rule would silently never fire. Comma-separated, because that is what
  // watchMatches splits on, and a second pattern typed after the first must
  // not run into it.
  if (mentionStyle === "glob") {
    const before = el.value.slice(0, at).replace(/[\s,]*$/, "");
    const sep = before ? ", " : "";
    el.value = before + sep + path + el.value.slice(caret);
    $("mention").classList.add("hidden");
    mentionIdx = -1;
    el.focus();
    const end = (before + sep + path).length;
    el.setSelectionRange(end, end);
    // The box saves as you type, so the pick has to land the same way a
    // keystroke does or it would be lost on the next broadcast.
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }

  el.value = el.value.slice(0, at) + "@" + path + " " + el.value.slice(caret);
  // A chip in EVERY mode, Prop included.
  //
  // Prop mode used to get the text and nothing else, on the reasoning that a
  // task carries only its goal so a chip would promise a file the run never
  // receives. That reasoning was about the wrong thing. The path IS in the goal
  // — @ just put it there — and Pump and Prop mode can open any file in the
  // project by path with `read`, `list` and `outline`. So the file is genuinely
  // reachable, and the chip says something true.
  //
  // What it cost to withhold it: picking a file appeared to do nothing at all,
  // which is the whole reason @ exists — choosing a long path instead of typing
  // it. A correct silence that reads as a broken control is not a good trade.
  //
  // The trailing slash is display and intent; the path sent is clean, and the
  // server decides what it is by asking the filesystem rather than by the name.
  const clean = path.replace(/[/]+$/, "");
  const abs = t.root ? t.root.replace(/[\\/]+$/, "") + "/" + clean : clean;
  if (!t.attachments.some((a) => a.path === abs)) {
    t.attachments.push({ name: path, path: abs, isImage: false, isDir: /[/]$/.test(path) });
  }
  renderTray();
  $("mention").classList.add("hidden");
  mentionIdx = -1;
  autoGrow();
  el.focus();
}


/* ---- AUD: the composer's microphone ----
 * Press to record (or press MIC KEY, Alt+S unless AUD says otherwise), press again to stop. The page records with the
 * browser's own Web Audio, as 16 kHz mono 16-bit WAV (what llama-server's miniaudio reads; the browser's own recorder
 * makes webm, which it does not), sends it to PROMPIT, and puts the words where the caret is, for the operator to read
 * and edit. NOTHING IS SENT TO A MODEL: the words are text in the box until SEND. It never listens unless pressed, has
 * no wake word, and stops by itself at the server's limit. PROMPIT keeps neither the recording nor the words.
 * The words come while you speak (the operator, 29 October 2026: "start transcribing the moment the first word is
 * spoken"): each phrase is sent as soon as a pause ends it (MIC_PAUSE of quiet after speech) and lands at the caret
 * while the next one is still being spoken, in the order spoken. The audio model stays loaded between phrases (KEEP
 * LOADED in AUD), so none waits for a load. Quiet before speech is not sent. A phrase is held in this page's memory
 * only until it is sent.
 * A ScriptProcessorNode, not an AudioWorklet: a worklet is a module the page would load from a URL of its own, which
 * the page's script list does not hold, and this runs in every engine the desktop shell uses. */
const MIC_RATE = 16000;
/** The quiet that ends a phrase, and the quiet kept before one so its first sound is not cut, in seconds. */
const MIC_PAUSE = 0.7, MIC_PREROLL = 0.3;
/** A phrase this long is sent at its next quiet moment, and at MIC_PHRASE_MAX whatever is being said. */
const MIC_PHRASE_SOFT = 15, MIC_PHRASE_MAX = 25;
/** Speech is a level (RMS) above this and above three times the room's own quiet, learned while it records. */
const MIC_SPEECH_MIN = 0.012;
/** Less speech than this in a phrase is not sent: a click, a breath. In seconds. */
const MIC_SPEECH_SHORTEST = 0.2;
let mic = null;          // the recording in progress: { stream, ctx, src, node, rate, n, started, timer, ph, floor, chain, inflight, sent, said, failed }
let micBusy = false;     // a recording has stopped and its last phrases are being turned into text
let micPending = 0;      // how many stopped recordings are still being turned into text
let micOpening = false;  // the microphone is being asked for
/** HOLD TO TALK (the operator, 29 October 2026: "press and hold rather than reclicking"): the button, or MIC KEY, is
 *  held while the operator speaks, and letting go stops the recording and turns the rest into text. True while held. A
 *  press-again toggle could miss its second press (one made while the microphone was still opening was dropped) and
 *  keep recording; a hold cannot, since letting go always stops it, even one let go before the microphone opened. */
let micHeld = false;
/** The last recording's chain of phrases: the next recording's phrases go after it, so words land in the order spoken
 *  even when a new recording starts while the last one's words are still being made. */
let micChain = Promise.resolve();

/** The most a recording may be, in seconds: the server's own number, else 5 minutes. */
function micMaxSeconds() { return Math.max(1, Number(audShown && audShown.mic_minutes) || 5) * 60; }

/** Whether the microphone is gray: the audio model is not set up, and nothing is being recorded or written. A recording
 *  or its last words still being written when the model is unset finish first, and the button turns gray after. */
function micUnset() { return !audReady() && !mic && !micBusy; }

function micPaint() {
  const b = $("mic-btn"), t = $("mic-time");
  if (!b || !t) return;
  const unset = micUnset();
  b.classList.toggle("unset", unset);
  if (unset) b.setAttribute("aria-disabled", "true");
  else b.removeAttribute("aria-disabled");
  b.classList.toggle("rec", !!mic);
  b.classList.toggle("busy", micBusy && !mic);
  const key = micKeyNow();
  const why = audShown && typeof audShown.problem === "string" && audShown.problem ? " Not set up: " + audShown.problem + "." : "";
  b.title = unset ? "Set the audio model first: open ENGINE, then AUD." + why
    : mic ? "Recording: let go to stop"
    : micBusy ? "Turning the last words into text… (hold again to say more)"
    : "Speak your prompt: hold this (or hold " + key + ") while you speak, and let go to stop. The words land here as you pause, for you to edit; nothing is sent until you send it";
  b.setAttribute("aria-label", unset ? b.title : "Hold to record a spoken prompt");
  const clock = (s) => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
  if (mic) sepText(t, "● " + clock(mic.n / mic.rate) + " / " + clock(micMaxSeconds()) + (mic.inflight ? " · writing" : ""));
  else t.textContent = micBusy ? "transcribing…" : "";
  t.classList.toggle("hidden", !mic && !micBusy);
}

/** The hold begins: the microphone opens and records until micHoldEnd. A hold let go while the microphone was still
 *  opening stops it the moment it is open. */
async function micHoldStart() {
  if (micUnset()) return;
  if (micHeld) return;
  micHeld = true;
  if (mic || micOpening) return;
  micOpening = true;
  try { await micStart(); } finally { micOpening = false; }
  if (!micHeld && mic) await micStop();
}

/** The hold ends: the recording stops and what was said goes to the transcriber. */
function micHoldEnd() {
  if (!micHeld) return;
  micHeld = false;
  if (mic) micStop().catch(oops);
}

/** The button held with the mouse, a pen or a finger. The pointer is captured, so letting go anywhere ends the hold;
 *  the focus stays in the text box. */
function micPointerDown(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* not capturable: pointerup still ends it */ }
  micHoldStart().catch(oops);
}

/** The button held with Space or Enter, for the keyboard. */
function micButtonKey(e, down) {
  if (e.key !== " " && e.key !== "Enter") return;
  e.preventDefault();
  if (down) { if (!e.repeat) micHoldStart().catch(oops); }
  else micHoldEnd();
}

/** A phrase being gathered: its chunks and samples, how much of it was speech, and the quiet at its end. */
function micPhraseNew() {
  return { chunks: [], n: 0, speech: 0, quiet: 0 };
}

/** One chunk of the recording into the phrase being gathered. The phrase that chunk ended, to be sent, or null. Quiet
 *  before any speech is dropped but for the last MIC_PREROLL. The room's quiet (rec.floor) is learned from chunks that
 *  are not speech. */
function micFeed(rec, c) {
  let sum = 0;
  for (let i = 0; i < c.length; i++) sum += c[i] * c[i];
  const level = Math.sqrt(sum / Math.max(1, c.length));
  const loud = level > Math.max(MIC_SPEECH_MIN, rec.floor * 3);
  if (!loud) rec.floor = rec.floor * 0.9 + level * 0.1;
  const ph = rec.ph, r = rec.rate;
  ph.chunks.push(c);
  ph.n += c.length;
  if (loud) { ph.speech += c.length; ph.quiet = 0; } else ph.quiet += c.length;
  if (!ph.speech) {
    while (ph.chunks.length > 1 && ph.n - ph.chunks[0].length >= r * MIC_PREROLL) ph.n -= ph.chunks.shift().length;
    return null;
  }
  const ends = ph.quiet >= r * MIC_PAUSE || (ph.n >= r * MIC_PHRASE_SOFT && ph.quiet > 0) || ph.n >= r * MIC_PHRASE_MAX;
  if (!ends) return null;
  rec.ph = micPhraseNew();
  return ph.speech >= r * MIC_SPEECH_SHORTEST ? ph : null;
}

async function micStart() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { prompitAlert("This window has no microphone access."); return; }
  // A reply being read aloud stops: the microphone would hear it, and the phrases would wait behind it.
  sayStop();
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }); }
  catch (e) { prompitAlert("The microphone could not be opened: " + String((e && e.message) || e)); return; }
  // At 16 kHz where the browser takes it; otherwise at the device's rate, and made 16 kHz when each phrase is sent.
  let ctx = null, src, node;
  try {
    try { ctx = new AudioContext({ sampleRate: MIC_RATE }); } catch (e) { ctx = new AudioContext(); }
    try { src = ctx.createMediaStreamSource(stream); }
    catch (e) {
      // A browser that will not mix rates: once more at the device's own.
      ctx.close().catch(() => {});
      ctx = null;
      ctx = new AudioContext();
      src = ctx.createMediaStreamSource(stream);
    }
    node = ctx.createScriptProcessor(2048, 1, 1);
  } catch (e) {
    // Never left open: a microphone that could not be recorded from is let go at once.
    for (const tr of stream.getTracks()) tr.stop();
    if (ctx) ctx.close().catch(() => {});
    prompitAlert("The microphone could not be recorded from: " + String((e && e.message) || e));
    return;
  }
  const rec = { stream, ctx, src, node, rate: ctx.sampleRate, n: 0, started: Date.now(), timer: 0,
    ph: micPhraseNew(), floor: 0.002, chain: micChain, inflight: 0, sent: 0, said: 0, failed: false };
  node.onaudioprocess = (ev) => {
    if (mic !== rec) return;
    const c = new Float32Array(ev.inputBuffer.getChannelData(0));
    rec.n += c.length;
    const ph = micFeed(rec, c);
    if (ph) micSend(rec, ph);
    if (rec.n / rec.rate >= micMaxSeconds()) micStop().catch(oops);
  };
  // A processor runs only while connected to the output; it writes nothing to it, so nothing is heard.
  src.connect(node);
  node.connect(ctx.destination);
  mic = rec;
  rec.timer = setInterval(micPaint, 500);
  micPaint();
}

/** One phrase to the transcriber, after the ones before it, and its words at the caret. A failure other than "no words"
 *  is said once and ends the recording; the phrases after it are not sent. */
function micSend(rec, ph) {
  const wav = micWav(ph.chunks, ph.n, rec.rate, Math.ceil((MIC_PHRASE_MAX + 1) * MIC_RATE));
  ph.chunks = [];
  rec.sent++;
  rec.inflight++;
  micPaint();
  micChain = rec.chain = rec.chain.then(async () => {
    try {
      if (rec.failed) return;
      const r = await api("/api/audio/dictate", { method: "POST", body: wav, headers: { "content-type": "audio/wav" } });
      if (r.ok) {
        const words = String((r.data && r.data.text) || "");
        if (words.trim()) { micInsert(words); rec.said++; }
        return;
      }
      const why = (r.data && r.data.error) || "the recording could not be turned into text";
      // A phrase that was a cough or a noise: nothing to write, and the recording goes on.
      if (/heard no words/.test(why)) return;
      rec.failed = true;
      if (mic === rec) micStop().catch(oops);
      prompitAlert(why);
    } catch (e) {
      if (!rec.failed) { rec.failed = true; if (mic === rec) micStop().catch(oops); prompitAlert(String((e && e.message) || e)); }
    } finally {
      rec.inflight--;
      micPaint();
    }
  });
}

/** Stop recording, release the microphone at once, send the phrase being spoken, and wait for the last words. */
async function micStop() {
  const rec = mic;
  if (!rec) return;
  mic = null;
  clearInterval(rec.timer);
  rec.node.onaudioprocess = null;
  try { rec.node.disconnect(); rec.src.disconnect(); } catch (e) { /* already disconnected */ }
  for (const tr of rec.stream.getTracks()) tr.stop();
  rec.ctx.close().catch(() => {});
  const ph = rec.ph;
  rec.ph = micPhraseNew();
  if (!rec.failed && ph.speech >= rec.rate * MIC_SPEECH_SHORTEST) micSend(rec, ph);
  ph.chunks = [];
  micPending++;
  micBusy = true;
  micPaint();
  try { await rec.chain; } finally {
    micBusy = --micPending > 0;
    micPaint();
  }
  if (!rec.said && !rec.failed) {
    const t = AT();
    const brief = rec.n < rec.rate * 0.5;
    if (t) sysLine(t, brief ? "Hold the microphone button (or " + micKeyNow() + ") while you speak, and let go when you are done."
      : rec.sent ? "No words were heard in the recording." : "No speech was heard: nothing was transcribed.", true);
  }
}

/** A phrase of the recording as a WAV: mono, 16 kHz, 16-bit, at most `max` samples. A device rate other than 16 kHz is brought to
 *  it by linear interpolation, which is enough for speech. */
function micWav(chunks, n, rate, max) {
  const all = new Float32Array(n);
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  const outLen = Math.min(max, Math.floor(n * MIC_RATE / rate));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * rate / MIC_RATE, j = Math.floor(pos), f = pos - j;
    const v = (all[j] || 0) * (1 - f) + (all[j + 1] || 0) * f;
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const dv = new DataView(buf);
  const ascii = (at, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(at + i, s.charCodeAt(i)); };
  ascii(0, "RIFF"); dv.setUint32(4, 36 + pcm.length * 2, true); ascii(8, "WAVE");
  ascii(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, MIC_RATE, true); dv.setUint32(28, MIC_RATE * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  ascii(36, "data"); dv.setUint32(40, pcm.length * 2, true);
  new Int16Array(buf, 44).set(pcm);
  return new Blob([buf], { type: "audio/wav" });
}

/** The words where the caret is, a space between them and the text around it, then the box's own input handling. */
function micInsert(text) {
  const el = $("prompt");
  const words = text.trim();
  if (!el || !words) return;
  const a = el.selectionStart ?? el.value.length, b = el.selectionEnd ?? a;
  const before = el.value.slice(0, a), after = el.value.slice(b);
  const pre = before && !/\s$/.test(before) ? " " : "", post = after && !/^\s/.test(after) ? " " : "";
  el.value = before + pre + words + post + after;
  const at = (before + pre + words).length;
  el.focus();
  el.setSelectionRange(at, at);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/* ---- AUD: the microphone's key combination ----
 * MIC KEY in AUD (Alt+S unless set): pressed anywhere in the page while the microphone button shows, it does what the
 * button does. Always a combination with Ctrl, Alt or Meta (the server refuses anything else), so a key typed on its
 * own never starts the microphone. Matched by the key's place on the keyboard (e.code), so a layout or Shift that
 * changes the letter typed does not change the combination. */
function micKeyMods(e) {
  const m = [];
  if (e.ctrlKey) m.push("Ctrl");
  if (e.altKey) m.push("Alt");
  if (e.shiftKey) m.push("Shift");
  if (e.metaKey) m.push("Meta");
  return m;
}
/** A key event as a combination in the server's spelling ("Ctrl+Alt+Shift+Meta+K"), or null for a key that cannot be
 *  one (only A-Z, 0-9, Space and F1-F12). */
function micKeyOf(e) {
  const c = String(e.code || "");
  let k = "", m;
  if ((m = /^Key([A-Z])$/.exec(c))) k = m[1];
  else if ((m = /^Digit([0-9])$/.exec(c))) k = m[1];
  else if (c === "Space") k = "Space";
  else if (/^F([1-9]|1[0-2])$/.test(c)) k = c;
  else return null;
  return micKeyMods(e).concat(k).join("+");
}
/** The combination set in AUD now. */
function micKeyNow() { return (audShown && audShown.setup && audShown.setup.micKey) || "Alt+S"; }
/** The page's keydown for MIC KEY (added at boot, prompit_ui_init.js): held, it holds the button, while the button
 *  shows and is not gray; while it is gray the key is left to the page. A held key's repeats are taken too, so they type
 *  nothing. */
function micKeyListener(e) {
  if (e.defaultPrevented || !(e.ctrlKey || e.altKey || e.metaKey)) return;
  if (micKeyOf(e) !== micKeyNow()) return;
  if (e.repeat) { if (micKeyHeld) e.preventDefault(); return; }
  const b = $("mic-btn");
  if (!b || micUnset() || !b.getClientRects().length) return;
  e.preventDefault();
  micKeyHeld = String(e.code);
  micHoldStart().catch(oops);
}
let micKeyHeld = "";     // the key of MIC KEY held now (its e.code), or ""
/** The page's keyup: letting go of MIC KEY's key, or of any modifier, ends the hold. */
function micKeyUpListener(e) {
  if (!micKeyHeld) return;
  if (e.code !== micKeyHeld && !/^(Control|Alt|Shift|Meta|OS)/.test(String(e.code || ""))) return;
  micKeyHeld = "";
  e.preventDefault();
  micHoldEnd();
}
/** The window losing the focus ends any hold: its key or button may be let go where the page never hears it. */
function micBlurListener() {
  micKeyHeld = "";
  micHoldEnd();
}

/* ---- AUD: a reply read aloud ----
 * The speaker button on a reply, and Read replies aloud in AUD for every reply as it finishes. The reply's words, with
 * its code blocks, links and markup left out, go to PROMPIT a sentence or a few at a time; the local audio model speaks
 * each, and the page plays them in order, the next one asked for while one plays. Nothing is kept. The button again,
 * STOP ALL, or reading another reply stops it. Only text goes out, set as a JSON string; what comes back is played by
 * Web Audio and never put in the page. */
/** The first piece is short so the sound starts soon; the rest are up to SAY_PIECE characters. */
const SAY_FIRST = 120, SAY_PIECE = 300;
/** The most of one reply read aloud, in characters. */
const SAY_MAX = 6000;
let say = null;          // the reply being read: { key, ctl, ctx, src, end }

/** A reply's words as they are read: code blocks (closed, or still open at the end), thinking, pictures and web
 *  addresses left out, a link read by its words, markup marks dropped, every run of space one. */
function sayText(md) {
  let s = String(md || "");
  s = s.replace(/```[\s\S]*?(```|$)/g, " ");
  s = s.replace(/<think>[\s\S]*?(<\/think>|$)/gi, " ");
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/`([^`\n]*)`/g, "$1");
  s = s.replace(/https?:\/\/\S+/g, " ");
  s = s.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "");
  s = s.replace(/^\s*[-=*_]{3,}\s*$/gm, " ");
  s = s.replace(/[*_~|#>]+/g, " ");
  return s.replace(/\s+/g, " ").trim().slice(0, SAY_MAX);
}

/** The words in pieces at sentence ends: the first up to SAY_FIRST, the rest up to SAY_PIECE; a sentence longer than
 *  that is cut at a space. Never an empty piece, never one over SAY_PIECE. */
function sayPieces(text) {
  const out = [];
  let cur = "";
  const push = () => { if (cur.trim()) out.push(cur.trim()); cur = ""; };
  // Split after each sentence end with a capture group, each mark put back on its sentence. Not a lookbehind:
  // WebKitGTK before 2.40 cannot parse one, and this whole file would not load.
  const bits = String(text || "").split(/([.!?…。！？])\s+/);
  for (let i = 0; i < bits.length; i += 2) {
    let part = (bits[i] + (bits[i + 1] || "")).trim();
    while (part.length > SAY_PIECE) {
      let cut = part.lastIndexOf(" ", SAY_PIECE);
      if (cut < SAY_PIECE / 2) cut = SAY_PIECE;
      push();
      out.push(part.slice(0, cut).trim());
      part = part.slice(cut).trim();
    }
    if (!part) continue;
    const limit = out.length ? SAY_PIECE : SAY_FIRST;
    if (cur && cur.length + 1 + part.length > limit) push();
    cur = cur ? cur + " " + part : part;
  }
  push();
  return out.filter(Boolean);
}

/** One piece spoken by the audio model: the WAV's bytes, or a failure with the server's own words. */
async function sayFetch(text, signal) {
  const headers = { "content-type": "application/json" };
  if (AUTH) headers["X-PROMPIT-Token"] = AUTH;
  const r = await fetch("/api/audio/speak", { method: "POST", headers, body: JSON.stringify({ text }), signal });
  if (r.status === 401) { setNet(false); throw new Error("unauthorized. Reopen PROMPIT from prompit.bat"); }
  if (!r.ok) {
    let why = "";
    try { why = String((await r.json()).error || ""); } catch (e) { /* not JSON */ }
    throw new Error(why || "the reply could not be read aloud");
  }
  return await r.arrayBuffer();
}

/** Read a reply aloud, stopping any other first. `key` names the reply, for its button. */
async function sayStart(key, md) {
  sayStop();
  const pieces = sayPieces(sayText(md));
  if (!pieces.length) return;
  let ctx;
  try { ctx = new AudioContext(); } catch (e) { prompitAlert("This window cannot play sound: " + String((e && e.message) || e)); return; }
  const me = { key, ctl: new AbortController(), ctx, src: null, end: null };
  say = me;
  sayPaint();
  try {
    // A window the browser does not let play yet keeps resume() waiting for good: the button, STOP ALL, the microphone
    // or another reply ends the wait, and the context is closed below.
    await Promise.race([ctx.resume().catch(() => {}), new Promise((resolve) => {
      if (me.ctl.signal.aborted) resolve();
      else me.ctl.signal.addEventListener("abort", resolve, { once: true });
    })]);
    if (say !== me) return;
    let next = sayFetch(pieces[0], me.ctl.signal);
    for (let i = 0; i < pieces.length; i++) {
      const bytes = await next;
      if (say !== me) return;
      // The next piece is made while this one plays; its failure is met when it is waited for.
      next = i + 1 < pieces.length ? sayFetch(pieces[i + 1], me.ctl.signal) : null;
      if (next) next.catch(() => {});
      const audio = await ctx.decodeAudioData(bytes);
      if (say !== me) return;
      await new Promise((resolve) => {
        const src = ctx.createBufferSource();
        src.buffer = audio;
        src.connect(ctx.destination);
        src.onended = resolve;
        me.src = src; me.end = resolve;
        src.start();
      });
      if (say !== me) return;
    }
  } catch (e) {
    if (say === me && !me.ctl.signal.aborted) prompitAlert(String((e && e.message) || e));
  } finally {
    if (say === me) { say = null; sayPaint(); }
    ctx.close().catch(() => {});
  }
}

/** Stop reading aloud, now: the piece playing stopped and the ones being made let go. */
function sayStop() {
  const me = say;
  if (!me) return;
  say = null;
  try { me.ctl.abort(); } catch (e) { /* already aborted */ }
  try { if (me.src) me.src.stop(); } catch (e) { /* not started, or ended */ }
  if (me.end) me.end();
  sayPaint();
}

function sayToggle(key, md) {
  if (say && say.key === key) { sayStop(); return; }
  sayStart(key, md).catch(oops);
}

/** Every reply's button shows whether it is the one being read. */
function sayPaint() {
  for (const b of document.querySelectorAll(".turnsay")) {
    const on = !!say && b.dataset.key === say.key;
    b.classList.toggle("speaking", on);
    b.title = on ? "Stop reading this reply aloud" : "Read this reply aloud";
    b.setAttribute("aria-label", b.title);
  }
}

/** A reply as it finishes: read aloud when Read replies aloud is ticked in AUD and the audio model is set up. */
function sayAuto(key, md) {
  if (!audSpeaks() || !(audShown.setup && audShown.setup.speakReplies === true)) return;
  if (!String(md || "").trim() || md === "(no output)") return;
  // A page not yet clicked or typed in (opened or reloaded while the reply was made) may not play sound: its
  // AudioContext would wait, silent, for good. The reply's speaker button still reads it.
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
  sayStart(key, md).catch(oops);
}

/** A speaker drawn with createElementNS, as the copy glyph is: no icon font, no fetch, nothing near innerHTML. */
function sayIcon() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14"); svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5"); svg.setAttribute("stroke-linejoin", "round"); svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("aria-hidden", "true");
  const body = document.createElementNS(NS, "path");
  body.setAttribute("d", "M2.5 6h2.5l3.5-3v10l-3.5-3H2.5z");
  const wave = document.createElementNS(NS, "path");
  wave.setAttribute("d", "M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.8a6 6 0 0 1 0 8.4");
  svg.appendChild(body); svg.appendChild(wave);
  return svg;
}

/** The button under a reply. `getText` reads the stored reply when pressed, never what the page drew. */
function sayButton(key, getText) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "turnsay";
  b.dataset.key = key;
  b.appendChild(sayIcon());
  b.onclick = () => sayToggle(key, getText());
  const on = !!say && say.key === key;
  b.classList.toggle("speaking", on);
  b.title = on ? "Stop reading this reply aloud" : "Read this reply aloud";
  b.setAttribute("aria-label", b.title);
  return b;
}
