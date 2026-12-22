"use strict";
/* ---------------------------- sending ---------------------------- */
/**
 * The home PROMPIT keeps for chats that named no folder (v11.49).
 *
 * Created and registered by the server on first use, never here: the folder
 * has to pass the same refusals an operator-chosen one does, and that guard
 * lives on the other side.
 */
async function openChatsHome() {
  const r = await post("/api/chats/home", {});
  if (!r.ok || !r.data || r.data.error) {
    prompitAlert("PROMPIT keeps chats in a folder of its own, and could not set that up:\n\n"
      + ((r.data && r.data.error) || r.status)
      + "\n\nOpen a folder yourself and chat in that instead.", "NO CHATS FOLDER");
    return null;
  }
  await refreshReopen();
  await reopenProject(r.data.name);
  return AT();
}

/** How many folder tabs may generate at once on this local engine provider.
 *  llama.cpp is always 1 (slot 0 is pinned to one conversation; slot 1 is reserved for SUBAGENTS digests).
 *  Pro-Strata allows up to its live --batch slot count when running in concurrent batch mode (batchSlots >= 2).
 *  vLLM supports continuous batching once running. */
function engineSlotLimit(prov) {
  if (prov === "strata" && llama && llama.running && !llama.starting && llama.engine === "strata"
      && llama.strata && Number.isInteger(llama.strata.batchSlots) && llama.strata.batchSlots >= 2) {
    return llama.strata.batchSlots;
  }
  if (prov === "vllm" && llama && llama.running && !llama.starting && llama.engine === "vllm") return Infinity;
  return 1;
}

async function send() {
  let t = AT();
  // v12.69 (B4): read before anything can switch tabs. Opening the chats home activates its tab, and activate puts
  // that tab's own draft into the box, so a first message typed with no folder open was read back as nothing.
  const text = $("prompt").value.trim();
  if (!text) return;
  const typed = $("prompt").value;
  // Pep mode only. Pump and Prop are both ABOUT a folder, and picking
  // one for them would be guessing at the thing the operator is choosing.
  if (!t && $("mode").value === "oneshot") {
    t = await openChatsHome();
    // v12.75 (review g6 G4): opening the chats home activated its tab, and activate put that tab's own draft (nothing)
    // into the box. A check below can still refuse (the socket is offline, llama.cpp is busy in another folder), and the
    // first message was then gone from the screen. It goes back into the box now exactly as typed; a send that goes
    // clears the box below, as it always did.
    if (t) { $("prompt").value = typed; autoGrow(); }
  }
  if (!t) { prompitAlert("Open a project first."); return; }
  if (!ws || ws.readyState !== 1) { prompitAlert("Backend socket is offline."); return; }
  if (t.running) { prompitAlert("This project is already generating. Stop it first with ■, where SEND was."); return; }

  // llama.cpp (and solo Pro-Strata) is ONE engine with one active chat slot, shared by every folder.
  // Batched Pro-Strata (--batch N, N >= 2) serves up to N folders at once on the same loaded model;
  // vLLM supports continuous batching once running.
  const prov = providerFor(t);
  if (isEngineProv(prov)) {
    const busy = [];
    for (const other of tabs.values()) {
      if (other.id !== t.id && other.running && isEngineProv(providerFor(other))) busy.push(other.name);
    }
    const limit = engineSlotLimit(prov);
    if (busy.length >= limit) {
      const eng = ENGINE_WORD[llama.engine || "llama"] || "llama.cpp";
      if (limit <= 1) {
        prompitAlert(eng + " is running in “" + busy[0] + "”.\n\n"
          + "One model is loaded at a time and it is shared, so it finishes there first. "
          + "Nothing here has changed engine, wait for that run, or stop it with ■ in “"
          + busy[0] + "”.", eng.toUpperCase() + " IS BUSY");
      } else {
        const names = busy.map((n) => "“" + n + "”").join(", ");
        prompitAlert(eng + " is using all " + limit + " parallel slots (" + names + ").\n\n"
          + "Wait for one of those runs to finish, stop one with ■, or raise PARALLEL SLOTS in ENGINE settings (needs a restart).",
          eng.toUpperCase() + " IS BUSY");
      }
      return;
    }
  }

  const chips = t.attachments.map((a) => (a.isChat ? "⚯ " : a.isImage ? "🖼 " : "📎 ") + a.name);
  t.messages.push({ role: "user", content: text, chips, ts: Date.now() });
  t.messages.push({ role: "assistant", content: "", think: "", streaming: true, ts: Date.now(), meta: llama.model || $("provider").value });
  t.streamIdx = t.messages.length - 1;
  trimChat(t);   // next version: the page keeps what the server keeps
  t.running = true;
  t.followTail = true;
  t.draft = "";
  $("prompt").value = "";
  autoGrow();
  chatChanged(t); renderTabs(); syncButtons();   // next version: the two new turns are added, nothing else is drawn again

  const payload = {
    action: "START_GEN", tab_id: t.id, project: t.name,
    prompt: text, attachments: t.attachments,
    system_rules: "", // project rules come from PROMPIT.md server-side
    provider: $("provider").value,
    mode: $("mode").value,
  };
  // v12.69 (B3): what kind of run this tab is in, so a dropped socket can tell a Pump (kept by the server) from a chat
  // run (aborted with the socket).
  t.runMode = payload.mode;
  t.awaitingRuns = false;
  if (payload.mode === "loop") {
    Object.assign(payload, loopSettings());
    // A previous run's numbers on screen while a new one starts would be a lie.
    t.loop = null; t.loopAt = 0; t.loopLastMs = 0; t.loopHandoff = null; renderLoop(t);
  }
  try {
    // v12.75 (review g6): this second check gives the turn back as a refused frame does. It cleared the running mark
    // and left the turn on screen, its caret blinking and the words gone. Nothing waits between it and the first check
    // above today, so it guards against a change that adds one.
    if (!ws || ws.readyState !== 1) throw new Error("Socket dropped before sending.");
    ws.send(JSON.stringify(payload));
  } catch (e) {
    // v12.75 (review g6 G1): the folder was marked running before the frame left. A frame the socket refuses left it
    // running for ever with no run behind it, its SEND turned into a stop button that stopped nothing. The turn is taken
    // back, the words and the attachments stay for another try, and the error goes to the caller (oops says it).
    // Next version: the two turns' keys go with them, and their turns leave the end of the screen.
    const end = msgSeq(t, t.messages.length - 2);
    t.running = false; t.streamIdx = -1; t.messages.splice(-2);
    moveKeys(t, (s) => s >= end ? -1 : s);
    $("prompt").value = typed; t.draft = typed; autoGrow();
    chatChanged(t); renderTabs(); syncButtons();
    throw e;
  }
  // Spent only once the frame has gone: they stay with a send that did not.
  t.attachments = []; renderTray();
}

// `project` rides along so the server can stop a loop that survived a reload:
// this page's session has no controller for it, but the project registry does.
function halt() { const t = AT(); if (t && ws && ws.readyState === 1) ws.send(JSON.stringify({ action: "ABORT", tab_id: t.id, project: t.name })); }


/* ---------------------------- saved chats ----------------------------
 *
 * A project keeps ONE live transcript — the one on screen — and an archive of
 * up to CHATS_MAX past ones beside it. Starting a new chat moves the live one
 * into the archive; opening an archived one moves it back and archives what was
 * there. There is never a second copy of a conversation, which is why every one
 * of these goes through the server rather than being mirrored in the tab.
 *
 * Nothing here works while the project is generating. The server refuses too —
 * this refusal is the courtesy, not the guard.
 */
let CHATS_MAX = 15;
/** The last listing, so re-filtering as the operator types costs no request. */
let chatRows = [];
let chatLive = null;

/** "now", "2h", "Tue", "Aug 12" — the same shape as everywhere else in the app,
 *  and NOTHING at all when there is no timestamp to read. */
function whenShort(ts) {
  if (!ts) return "";
  const d = Date.now() - ts;
  if (d < 90_000) return "now";
  if (d < 3_600_000) return Math.round(d / 60_000) + "m";
  if (d < 86_400_000) return Math.round(d / 3_600_000) + "h";
  const then = new Date(ts);
  if (d < 6 * 86_400_000) return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][then.getDay()];
  return then.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** TODAY / YESTERDAY / EARLIER — enough grouping to find last week's chat,
 *  not so much that fifteen rows need a calendar. */
function dayGroup(ts) {
  if (!ts) return "EARLIER";
  const a = new Date(ts), b = new Date();
  const day = (x) => x.getFullYear() * 10000 + x.getMonth() * 100 + x.getDate();
  if (day(a) === day(b)) return "TODAY";
  const y = new Date(b.getTime() - 86_400_000);
  if (day(a) === day(y)) return "YESTERDAY";
  return "EARLIER";
}

/** The FOLDER selector in HISTORY (v11.40): every folder PROMPIT has ever
 *  opened, in any mode, the active one selected. A chat can only be shown in
 *  its own project, so picking a folder that is not open opens it; activate
 *  then refreshes this panel, which refills the selector. */
async function fillHistoryFolders() {
  const sel = $("hist-folder");
  if (!sel) return;
  const r = await api("/api/projects").catch(() => null);
  const rows = ((r && r.ok && r.data.projects) || []).slice()
    .sort((a, b) => (b.opened || 0) - (a.opened || 0));
  const t = AT();
  sel.innerHTML = "";
  if (!t) {
    const o = document.createElement("option");
    o.value = ""; o.textContent = rows.length ? "Pick a folder…" : "No folders yet";
    sel.appendChild(o);
  }
  for (const p of rows) {
    const o = document.createElement("option");
    o.value = p.name; o.textContent = p.name + (p.available ? "" : "  (missing)");
    sel.appendChild(o);
  }
  sel.value = t ? t.name : "";
}

function onHistoryFolder() {
  const name = $("hist-folder").value;
  const t = AT();
  if (!name || (t && t.name === name)) return;
  reopenProject(name).catch(oops);
}

async function refreshChats() {
  fillHistoryFolders().catch(() => {});
  const t = AT();
  if (!t) { chatRows = []; chatLive = null; renderChats(); return; }
  try {
    const r = await api("/api/chat/sessions?project=" + encodeURIComponent(t.name));
    // v12.75 (review g6 G7): the operator may have moved to another folder while this was asked. Its answer is for the
    // folder it was asked for: taken as the one on screen's, the rows (and their open, rename and delete) would have
    // been another folder's. The folder now on screen asks for its own list (activate does).
    if (AT() !== t) return;
    chatRows = r.data.sessions || [];
    chatLive = r.data.live || null;
    if (typeof r.data.max === "number") CHATS_MAX = r.data.max;
  } catch (e) { if (AT() !== t) return; chatRows = []; chatLive = null; }
  renderChats();
}

/** The figures on a row, from what the server actually recorded. A count that
 *  came from the engine is printed plainly; one derived from character counts
 *  carries the ~ this app uses everywhere for an estimate. */
function chatMeta(row) {
  const bits = [row.msgs + " message" + (row.msgs === 1 ? "" : "s")];
  if (row.tokens) bits.push(kfmt(row.tokens) + " tok");
  else if (row.chars) bits.push("~" + kfmt(Math.round(row.chars / 3)) + " tok");
  return bits.join(" · ");
}

/** "3 of 15 saved" beside the panel title. It reports the ARCHIVE, not the
 *  list on screen: the live chat is not in the archive and the find box hides
 *  rows without deleting them, so counting what is rendered would say the
 *  archive had emptied every time the operator typed. */
function syncChatCount() {
  const el = $("chat-count");
  if (!el) return;
  el.textContent = AT() ? chatRows.length + " of " + CHATS_MAX + " saved" : "";
}

function renderChats() {
  const host = $("chat-list");
  if (!host) return;
  syncChatCount();
  host.innerHTML = "";
  const t = AT();
  if (!t) {
    const e = document.createElement("div");
    e.className = "empty"; e.textContent = "Pick a folder above to see its chats.";
    host.appendChild(e);
    return;
  }
  const q = ($("chat-find").value || "").trim().toLowerCase();
  const match = (title) => !q || title.toLowerCase().includes(q);

  // The conversation on screen is a chat in this project like any other and is
  // listed in its CHRONOLOGICAL place, not pinned to the top.
  //
  // It used to be pushed first with `updated: Date.now()`, so opening a chat
  // threw it to the top of the list and the one you had just left appeared to
  // move — switching back and forth shuffled the panel and the chat you wanted
  // was never where you put it down. Its dot marks it as live; its position
  // says when it last actually changed.
  const rows = [];
  if (chatLive && match(chatLive.title)) {
    rows.push({
      live: true, id: "", title: chatLive.title, msgs: chatLive.msgs, chars: chatLive.chars,
      tokens: null, updated: chatLive.updated || Date.now(), created: chatLive.created || 0,
    });
  }
  for (const r of chatRows) if (match(r.title)) rows.push(r);
  // One ordering for every row, so the live one cannot be a special case that
  // drifts out of sequence.
  rows.sort((a, b) => (b.updated || 0) - (a.updated || 0));

  if (!rows.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = q ? "No chat matches that." : "No saved chats yet. This one is saved when you start a new chat.";
    host.appendChild(e);
    return;
  }

  let day = "";
  for (const r of rows) {
    // Grouped by its own date like every other row. Forcing the live chat into
    // TODAY would put it under the wrong heading the moment it is listed in
    // its real position rather than at the top.
    const g = dayGroup(r.updated);
    if (g !== day) {
      day = g;
      const h = document.createElement("div");
      h.className = "daygroup"; h.textContent = day;
      host.appendChild(h);
    }
    host.appendChild(chatRow(r));
  }
}

const IC_CHAT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 15a2 2 0 0 1-2 2H8l-4 3V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z"/></svg>';
function chatRow(r) {
  const row = document.createElement("div");
  row.className = "chat" + (r.live ? " on" : "");
  if (r.id) row.dataset.id = r.id;
  const top = document.createElement("div");
  top.className = "top";
  if (r.live) { const dot = document.createElement("span"); dot.className = "live"; top.appendChild(dot); }
  // The Pep mode's own bubble, so a row reads as a chat the way a folder row
  // reads as a folder (v11.93). Static markup, never model text (§3).
  const ic = document.createElement("span");
  ic.className = "ric"; ic.innerHTML = IC_CHAT;
  top.appendChild(ic);
  const name = document.createElement("span");
  name.className = "name"; name.textContent = r.title;
  top.appendChild(name);

  const acts = document.createElement("span");
  acts.className = "acts";
  // The live chat is already the conversation you are in: there is nothing to
  // open, nothing to attach it to, and clearing it is what + NEW CHAT is for.
  // Export is offered on EVERY row, the live one included: the conversation you
  // are in is the one most likely to be worth keeping, and having to start a
  // new chat to archive it first would be a strange price to pay for a copy.
  // v12.75 (review g6 G1): every one of these buttons starts an async call, and a call nobody catches loses its failure:
  // a 401 ("Reopen PROMPIT") never reached oops, and the button just did nothing. Each hands its failure to oops now.
  acts.appendChild(chatAct("↓", "Export this chat as Markdown", (e) => { e.stopPropagation(); exportChat(r).catch(oops); }));
  // ATTACH is the only thing that genuinely cannot apply to the live chat:
  // attaching the conversation you are in to itself is not a thing.
  if (!r.live) {
    acts.appendChild(chatAct("⚯", "Attach this chat to the one you are in", (e) => { e.stopPropagation(); attachChat(r).catch(oops); }));
  }
  // Rename and delete DO apply, and withholding them was the fault. With one
  // conversation and nothing archived, the panel showed a single row that could
  // not be clicked, renamed or removed — so the only way to act on it at all
  // was to start a second chat first, which is a strange price for tidying up.
  // Icon buttons (2026-11-10): a drawn pencil, 24 px to press; the delete beside it is unchanged.
  const ren = chatAct("", "Rename", (e) => { e.stopPropagation(); renameChat(r).catch(oops); }, "ic");
  ren.setAttribute("aria-label", "Rename");
  ren.appendChild(uiIcon("pencil"));
  acts.appendChild(ren);
  acts.appendChild(chatAct("🗑", r.live ? "Clear this conversation" : "Delete",
    (e) => { e.stopPropagation(); (r.live ? newChat() : deleteChat(r)).catch(oops); }, "del"));
  top.appendChild(acts);

  const when = document.createElement("span");
  // Its real time, like every other row. "now" was true only while the live
  // chat was pinned to the top; beside a row sitting three days down the list
  // it would contradict its own position.
  when.className = "when"; when.textContent = whenShort(r.updated);
  top.appendChild(when);

  const meta = document.createElement("div");
  meta.className = "meta"; sepText(meta, chatMeta(r));

  row.appendChild(top); row.appendChild(meta);
  // Every row is clickable. Opening an archived chat loads it; clicking the
  // live one is already where you are, so both end the same way: at the work,
  // with the file tree in view. Picking a conversation is choosing what to work
  // on, and being left in the chat list to find PROJECTS by hand is a step for
  // nothing.
  focusRow(row).onclick = () => {
    if (!r.live) openChat(r);
    selectPanel("work");
  };
  row.title = r.live ? "You are in this chat. Click to go back to the files." : "Open this chat";
  return row;
}

function chatAct(glyph, title, fn, cls) {
  const b = document.createElement("button");
  b.className = "act" + (cls ? " " + cls : "");
  b.type = "button"; b.textContent = glyph; b.title = title; b.onclick = fn;
  return b;
}

/* A brief confirmation that takes no permanent room.
 *
 * There was no global toast before this, on the grounds that anything worth
 * saying belonged in the conversation. That holds for a refused write or a
 * crash; it does not hold for "the thing you just pressed worked", which is
 * true for a moment and then is clutter in a transcript read months later.
 *
 * One at a time on purpose: a stack of these would cover the composer, and
 * these are receipts, not a log. A second toast replaces the first.
 *
 * Where (2026-11-23): centred on the chat column and TOAST_GAP px above its
 * composer, so it never covers the message box, the rules strip above it, the
 * attachment chips in it or the THINKING row under it, and it does not drift
 * off the chat when a side panel is open. With no chat column on screen (the
 * terminals, Promport's city) the inline place is cleared and the stylesheet's
 * own place, the window's centre, holds.
 */
const TOAST_GAP = 12;
function placeToast(el) {
  const col = $("chat-col");
  const box = col && col.getClientRects().length ? col.querySelector(".composer") : null;
  const c = box ? col.getBoundingClientRect() : null;
  const b = box ? box.getBoundingClientRect() : null;
  if (!c || !b || c.width <= 0 || b.height <= 0) {
    el.style.left = ""; el.style.bottom = ""; el.style.maxWidth = "";
    return;
  }
  el.style.left = Math.round(c.left + c.width / 2) + "px";
  el.style.bottom = Math.max(0, Math.round(window.innerHeight - b.top + TOAST_GAP)) + "px";
  // A long line (LIBRARY's) wraps inside the column, never past its edges.
  el.style.maxWidth = Math.max(160, Math.min(460, Math.round(c.width - 32))) + "px";
}
let toastTimer = null;
function toast(text) {
  let el = $("toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    el.className = "toast";
    // aria-live so it is announced rather than only seen: it can be the only
    // confirmation that anything happened.
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    document.body.appendChild(el);
  }
  el.textContent = text;                       // never innerHTML; the tick is the stylesheet's
  placeToast(el);
  el.classList.remove("show");
  // Forcing layout between the two class changes restarts the animation when a
  // second toast arrives while the first is still fading.
  void el.offsetWidth;
  el.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.remove("show"); }, 2600);
}

/** Say what the archive did, in the transcript, where the operator will see it.
 *  A cap that quietly drops the conversation you were about to look for is
 *  worse than no cap, so what it dropped is named. */
function reportArchive(t, archived) {
  if (archived) {
    // A toast, not a turn: this is a receipt for something you just did, it is
    // true for a second, and it was being written permanently into the middle
    // of a conversation you may read back for months.
    toast("Chat saved to History");
    if (archived.pruned && archived.pruned.length) {
      sysLine(t, "the archive holds " + CHATS_MAX + " chats per project, so the oldest went: " +
        archived.pruned.map((x) => "“" + x + "”").join(", "), true);
    }
  }
}

async function newChat() {
  const t = AT(); if (!t) return;
  // The server refuses this too. Asking first means the operator is told why
  // rather than watching a request fail.
  if (t.running) { prompitAlert("This project is still generating. Stop it first with ■, where SEND was."); return; }
  const r = await post("/api/chat/sessions/new", { project: t.name });
  if (!r.ok || r.data.error) { prompitAlert("Could not start a new chat: " + (r.data.error || r.status)); return; }
  t.messages = []; t.streamIdx = -1; t.chatTrimmed = false; chatFresh(t);
  t.tokIn = 0; t.tokOut = 0; t.tokThink = 0; t.tokCtx = 0; t.tokEst = false; t.thinkEst = true;
  renderChat(); updateCounters();
  reportArchive(t, r.data.archived);
  chatRows = r.data.sessions || chatRows;
  await refreshChats();
}

async function openChat(r) {
  const t = AT(); if (!t || !r.id) return;
  if (t.running) { prompitAlert("This project is still generating. Stop it first with ■, where SEND was."); return; }
  // v12.75 (review g6 G1): the row's click starts this and holds no catch of its own, so a failure (a 401, "Reopen
  // PROMPIT") used to vanish and the click did nothing. It is told to oops here, as exportChat does.
  try {
    const res = await post("/api/chat/sessions/open", { project: t.name, id: r.id });
    if (!res.ok || res.data.error) { prompitAlert("Could not open that chat: " + (res.data.error || res.status)); return; }
    const msgs = res.data.messages || [];
    // A compaction note keeps its record, as loadChat keeps it (next version, PEP COMPACT AT).
    t.messages = msgs.map((m) => ({ role: m.role, content: m.content, ts: m.ts || 0, ...(m.role === "assistant" && Array.isArray(m.parts) ? { parts: m.parts } : {}), ...(m.role === "assistant" && Array.isArray(m.acts) ? { acts: m.acts } : {}), ...(m.role === "assistant" && typeof m.think === "string" ? { think: m.think } : {}), ...(pepCompactOf(m) ? { compact: pepCompactOf(m) } : {}) }));
    t.streamIdx = -1; t.chatTrimmed = chatFull(t);   // next version: read back at the cap, older ones may have gone
    chatFresh(t);   // next version: a chat loaded afresh, its keys from 0 and the old chat's forgotten
    const u = res.data.usage || { in: 0, out: 0, think: 0 };
    // The counters follow the conversation, because they describe it. CTX is left
    // at zero on purpose: it is the size of the LAST PROMPT, and no prompt has
    // been sent for this chat in this session yet.
    t.tokIn = u.in || 0; t.tokOut = u.out || 0; t.tokThink = u.think || 0;
    t.tokCtx = 0; t.tokEst = false; t.thinkEst = true;
    renderChat(); updateCounters();
    reportArchive(t, res.data.archived);
    chatRows = res.data.sessions || chatRows;
    await refreshChats();
  } catch (e) { oops(e); }
}

/* One chat, as a Markdown file. The server builds it — it is the only side
   holding the settings log and the archived transcripts — and this just puts
   the result on disk. A Blob and a synthetic click is the whole mechanism: no
   endpoint serves a file, so no URL carrying a chat exists to be shared or
   logged by accident. The object URL is revoked immediately after. */
async function exportChat(r) {
  const t = AT();
  if (!t) return;
  try {
    const res = await post("/api/chat/export", { project: t.name, id: r.live ? "" : r.id });
    if (res.data.error) { prompitAlert(res.data.error); return; }
    const blob = new Blob([res.data.markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = res.data.name || "chat.md";
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Not revoked synchronously: some browsers have not finished reading the
    // blob when the click returns, and pulling it out from under them cancels
    // the download with no error anywhere.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) { oops(e); }
}

async function renameChat(r) {
  const t = AT(); if (!t) return;
  const next = await prompitPrompt("RENAME CHAT", "New name for this chat:", r.title, "RENAME");
  if (next === null) return;
  // The live conversation has no session id, so it renames through its own
  // endpoint. Routing it to the archive's rename would have been a 404 behind a
  // button that looked like it worked.
  const res = r.live
    ? await post("/api/chat/title", { project: t.name, title: next })
    : await post("/api/chat/sessions/rename", { project: t.name, id: r.id, title: next });
  if (!res.ok || res.data.error) { prompitAlert("Could not rename: " + (res.data.error || res.status)); return; }
  if (!r.live) chatRows = res.data.sessions || chatRows;
  await refreshChats();
}

async function deleteChat(r) {
  const t = AT(); if (!t) return;
  if (t.running) { prompitAlert("This project is still generating. Stop it first with ■, where SEND was."); return; }
  if (!await prompitConfirm("DELETE CHAT",
    "Delete “" + r.title + "”?\n\nThis cannot be undone.", "DELETE")) return;
  const res = await post("/api/chat/sessions/delete", { project: t.name, id: r.id });
  if (!res.ok || res.data.error) { prompitAlert("Could not delete: " + (res.data.error || res.status)); return; }
  chatRows = res.data.sessions || chatRows;
  renderChats();
}

/** Attaching does not leave the chat you are in. It adds the saved chat to the
 *  composer as a read-only attachment, which the model reads once the next
 *  message is sent — and the chip says what it will cost before you send it. */
async function attachChat(r) {
  const t = AT(); if (!t) return;
  if (t.attachments.some((a) => a.chat === r.id)) { renderTray(); return; }
  let cost = null;
  try {
    const c = await api("/api/chat/sessions/cost?project=" + encodeURIComponent(t.name) + "&id=" + encodeURIComponent(r.id));
    if (c.data && !c.data.error) cost = c.data;
  } catch (e) { /* the chip falls back to naming no figure, never a made-up one */ }
  if (cost && cost.fits === false) {
    prompitAlert("“" + r.title + "” is too big to attach: it needs " + kfmt(cost.chars) +
      " characters and the attachment budget is " + kfmt(cost.budget) + ".");
    return;
  }
  t.attachments.push({
    chat: r.id,
    name: r.title,
    isImage: false,
    isChat: true,
    // Estimated from characters, and labelled as an estimate on the chip.
    tokens: cost ? cost.tokens : null,
  });
  renderTray();
  selectPanel("chats");
}

/* ---------------------------- recent projects ---------------------------- */

/* v12.38: the RECENT list is asked for from many places at once, and a cold load asked seven or eight
   times. One rebuild at a time: a call made while one runs makes ONE more after it (the state may have
   changed since it started), never one each, and each caller's promise settles only when a rebuild that
   began after its call has finished. */
let reopenRun = null, reopenNext = null;
/* v12.38: the project list as last read, reused for a moment, because a cold load rebuilds the
   list six times in a row, each a fresh request with the same answer. Never across a change: any
   request this page makes that is not a GET starts a new epoch (api), and a reading taken before it
   is stale at once. The page's own state (mode, Props, preferences) is read fresh by every
   rebuild; only the server's list is reused. */
let projectsSeen = null;
const PROJECTS_REUSE_MS = 1500;
async function projectsList() {
  const epoch = api.live ? api.live.epoch : 0;
  if (projectsSeen && projectsSeen.epoch === epoch && Date.now() - projectsSeen.at < PROJECTS_REUSE_MS) return structuredClone(projectsSeen.r);
  const r = await api("/api/projects");
  if (r && r.ok) projectsSeen = { at: Date.now(), epoch, r: structuredClone(r) };
  return r;
}
function refreshReopen() {
  if (!reopenRun) {
    reopenRun = refreshReopenNow().finally(() => { reopenRun = null; });
    return reopenRun;
  }
  if (!reopenNext) reopenNext = reopenRun.catch(() => {}).then(() => { reopenNext = null; return refreshReopen(); });
  return reopenNext;
}

async function refreshReopenNow() {
  const host = $("recent-list");
  const r = await projectsList();
  // The list follows the mode (v11.40): Pep shows the folders used in Pep,
  // Pump those used in Pump, CLI those a terminal was opened in
  // (v11.94), and a folder a Prop owns shows in none of them, because the
  // PROPS panel is where it lives. A folder used in two modes is in both
  // lists (folderModes), so a CLI and a local model can share it.
  const m = $("mode").value;
  const mode = m === "loop" || m === "cli" ? m : "oneshot";
  const lbl = $("recent-lbl");
  if (lbl) sepText(lbl, "RECENT · " + ({ loop: "PUMP", cli: "PIPE" }[mode] || "PEP"));
  const rows = (r.data.projects || [])
    .filter((p) => folderModes(p.name).includes(mode))
    // Most recently opened first; anything with no recorded time sinks to the
    // bottom rather than pretending to be old or new.
    .sort((a, b) => (b.opened || 0) - (a.opened || 0));
  host.innerHTML = "";
  if (!rows.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = (r.data.projects || []).length
      // v12.75 (review g6 G14): the mode's own name (CLI mode said "Pep").
      ? "No folders used in " + MODE_NAME[mode] + " yet. Open one above, or switch mode."
      : "No projects yet. Press New folder above.";
    host.appendChild(e);
    syncProjectBadge();
    return;
  }
  for (const p of rows) {
    const row = document.createElement("div");
    row.className = "recent" + (p.available ? "" : " gone");
    row.dataset.name = p.name;

    // Was a dot in the header tab strip. Same meaning, same two states: solid
    // while a project is generating, quiet once it has finished somewhere you
    // were not looking.
    const dot = document.createElement("span");
    dot.className = "rdot hidden";

    const rn = document.createElement("div");
    rn.className = "rn";
    const nm = document.createElement("div");
    nm.className = "rname"; nm.textContent = p.name + (p.available ? "" : "  (missing)");
    const pa = document.createElement("div");
    pa.className = "rpath"; pa.textContent = p.path;
    rn.appendChild(nm); rn.appendChild(pa);

    const when = document.createElement("span");
    when.className = "rwhen"; when.textContent = whenShort(p.opened);

    // ONE action per row: forget, as an ✕. Close used to sit beside it, two
    // words that read as siblings when they are opposites — the operator
    // pressed close expecting the row to go and got their project (and its
    // terminals) shut down instead. Close now lives on the ACTIVE project's
    // header above the tree, where "close what I am looking at" is the only
    // reading. The ✕ is safe to be a glyph because forgetProject still
    // confirms in words before deleting anything.
    const acts = document.createElement("span");
    acts.className = "racts";
    const forget = document.createElement("button");
    forget.className = "ract del"; forget.type = "button"; forget.textContent = "✕";
    forget.title = "Forget: remove from this list and delete its saved chats (no files are touched)";
    forget.setAttribute("aria-label", "Forget " + p.name);
    forget.onclick = (e) => { e.stopPropagation(); forgetProject(p.name).catch(oops); };
    acts.appendChild(forget);

    row.appendChild(dot); row.appendChild(folderIcon()); row.appendChild(rn); row.appendChild(acts); row.appendChild(when);
    row.title = "Open " + p.path;
    focusRow(row).onclick = () => reopenProject(p.name).catch(oops);
    host.appendChild(row);
  }
  // Open / active / generating come from the page, not the request above: the
  // server does not know which tab you are looking at.
  paintRecentState();
  syncProjectBadge();
}

/** Close the ACTIVE project, from the button on its header above the tree. */
async function closeActiveProject() {
  const t = AT();
  if (t) await closeProjectRow(t.name);
}

/** Close a project. Says what closing will stop BEFORE it stops it: a run in
 *  flight, and any terminal sessions — closing kills a project's terminals
 *  (a Claude CLI included), because a session that survives with its panel
 *  gone is an invisible orphan that reads as "the app died". */
async function closeProjectRow(name) {
  const t = byName(name);
  if (!t) return;
  const nTerms = [...TERMS.values()].filter((r) => r.meta.project === name && !r.meta.exited).length;
  const stops = [];
  if (t.running) stops.push("a generation still running");
  if (nTerms) stops.push(nTerms === 1 ? "1 terminal session (whatever runs in it is killed)" : nTerms + " terminal sessions (whatever runs in them is killed)");
  // v12.75 (review g6 G2): a file edited in this folder's tab and not saved went with the tab without a word, though
  // opening another file and deleting one both ask. Closing says so first, and a no keeps the tab.
  const drops = t.editorDirty && t.editorRel ? "Your unsaved changes to “" + t.editorRel + "” are dropped." : "";
  if ((stops.length || drops) && !await prompitConfirm("CLOSE PROJECT",
    (stops.length ? "Closing “" + name + "” stops " + stops.join(" and ") + "." : "Closing “" + name + "” closes its tab.")
    + (drops ? "\n\n" + drops : "") + "\n\nThe project stays in RECENT; no files are touched.",
    "CLOSE ANYWAY")) return;
  await closeTab(t.id).catch(oops);
}

async function forgetProject(name) {
  if (!name) return;
  const nTerms = [...TERMS.values()].filter((r) => r.meta.project === name && !r.meta.exited).length;
  // v12.75 (review g6 G2): forgetting closes the folder's tab, so an edited file in it that was not saved goes too.
  const edited = byName(name);
  if (!await prompitConfirm("FORGET PROJECT",
    "Forget “" + name + "”?\n\nPROMPIT removes it from this list and deletes its saved chats.\nNo files in the folder are touched."
    + (nTerms ? "\nIts " + (nTerms === 1 ? "terminal session is" : nTerms + " terminal sessions are") + " killed." : "")
    + (edited && edited.editorDirty && edited.editorRel ? "\nYour unsaved changes to “" + edited.editorRel + "” are dropped." : ""),
    "FORGET")) return;
  const r = await post("/api/projects/remove", { name });
  // The page's own copy goes too (v12.17), once the server has forgotten it: kept, a folder
  // opened again from another mode's list read as already filed and was put back in the old one.
  // v12.75 (review S13): the server refuses while a task is working in the folder (409), and nothing was forgotten then. The
  // page closed the tab anyway and said nothing; it says the server's words now and leaves the tab and its settings as they are.
  if (!r || !r.ok || (r.data && r.data.error)) {
    prompitAlert("Could not forget “" + name + "”: " + ((r && r.data && r.data.error) || (r ? r.status : "no answer")));
    return;
  }
  delete PREFS.project_prefs[name];
  const open = byName(name); if (open) await closeTab(open.id);
  await refreshReopen();
}

/* ---------------------------- composer ---------------------------- */

