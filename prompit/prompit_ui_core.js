"use strict";
/* =========================================================================
   PROMPIT v4 frontend. Single conversation surface; the right panel is the
   workspace (shell, files, preview) rather than a second copy of the output.
   ========================================================================= */

/* The launch token is taken off the address bar immediately.

   Left in the URL it is written into browser history, into session restore, and
   — on a browser signed in to an account — synced to that account, carrying a
   live shell-access credential off this machine.

   v12.75 (review g6 G12): where it goes is NOT storage. This page keeps it in
   one place, the AUTH constant below, in the page's own memory, and writes it to
   no storage at all (not sessionStorage, not localStorage). The server has handed
   the same token back as an HttpOnly, SameSite=Strict cookie, and that cookie is
   what authenticates a reload (AUTH is empty then, and no header is sent). A
   request that carries neither the token nor the cookie is refused, as it should. */
/* v12.34: a desktop app built before v12.54 played PROMPIT's opening on its own splash and then loaded this page with
   #opened (DESKTOP_CONTRACT.md), so the page would not play it a second time. v12.54: the opening is gone (the
   operator, 12 October 2026: remove it, "browser too"), so nothing reads this any more; it is still taken off the
   address below, as it always was, for the shells that still send it. */
const OPENED_ELSEWHERE = location.hash === "#opened";
/** v12.42: whether the desktop app draws this page in a FRAMELESS window, so the header is the title bar (the operator's
 *  draft B: the IT mark, the modes and the view switch on the left; the engine, STOP, the connection, Preview and the
 *  window buttons on the right). The app asks with `frame=custom` in the address it loads (DESKTOP_CONTRACT.md §4); a
 *  browser never sends it, and since v12.43 gets the same header without the window buttons' box or the drag. Remembered for this window's session, because AUTH below takes the
 *  query off the address and a reload loads the bare path. Storage that cannot be read or written leaves only what the
 *  address asked. Changes nothing but layout: the page gains no way to move or close the window (the app owns that). */
function frameIsCustom(search, store) {
  const asked = new URLSearchParams(search).get("frame") === "custom";
  try {
    if (asked && store) store.setItem("prompit.frame", "custom");
    return asked || (!!store && store.getItem("prompit.frame") === "custom");
  } catch (e) { return asked; }
}
const FRAME_CUSTOM = frameIsCustom(location.search, (() => { try { return window.sessionStorage; } catch (e) { return null; } })());
/** v12.42: the title-bar layout, applied before anything is painted (this is the first of the page's scripts and the header is
 *  already parsed): `on` (frame=custom) adds html.tb, which gives the header the window buttons' box and the drag. v12.43: the
 *  header is the same row in a browser. v12.54: there is no mark in the header to crop any more (it is in the rail, and the
 *  header keeps its place empty), so this only names the layout. */
function applyFrame(on, doc) {
  if (on) doc.documentElement.classList.add("tb");
}
applyFrame(FRAME_CUSTOM, document);
const AUTH = (() => {
  const fromUrl = new URLSearchParams(location.search).get("t") || "";
  // The server has just handed the same token back as an HttpOnly,
  // SameSite=Strict cookie, so it is taken off the address bar immediately.
  // Every later request — API calls, the websocket handshake, a reload, F5 —
  // authenticates by that cookie, which script cannot read and which a
  // cross-site request never carries.
  if (fromUrl && window.history && history.replaceState) {
    try { history.replaceState(null, "", location.pathname); } catch (e) { /* not fatal */ }
  }
  // v12.34: and #opened goes too (an older desktop app still sends it).
  else if (OPENED_ELSEWHERE && window.history && history.replaceState) {
    try { history.replaceState(null, "", location.pathname + location.search); } catch (e) { /* not fatal */ }
  }
  return fromUrl;
})();
/* Typed loosely on purpose. Nearly every call site immediately reaches for a
   property of the concrete element (.value, .checked, .disabled), while the DOM
   lib types getElementById as HTMLElement|null — so the honest alternative is a
   cast at several hundred call sites. See prompit_ui_check.ts, which type-checks
   this script block without any of it having to ship. */
/** @param {string} id @returns {any} */
const $ = (id) => document.getElementById(id);
/** Icon buttons (2026-11-10): the drawn icons that replaced text symbols and button words. One picture, one meaning:
 *  pencil edits, gear opens settings, bin deletes, plus adds, eye views. Paths on a 24 grid, drawn in currentColor
 *  with the rail's stroke; pencil, bin and gear are the app's existing drawings. index.html carries the same paths
 *  inline (each svg marked data-ic), and a test keeps the two equal. Browse keeps the folder-search drawing PROJECTS
 *  already has, inline in index.html; the folder pickers' up is IC_FOLDER's folder with an arrow up. */
const UI_ICONS = {
  pencil: ["M4 20h4L19 9a2 2 0 0 0-3-3L5 17z", "M14 5l3 3"],
  bin: ["M4 7h16", "M9 7V5h6v2", "M6 7l1 13h10l1-13"],
  gear: ["M9.78 5.15L10.19 2.67L13.81 2.67L14.22 5.15A7.2 7.2 0 0 1 15.27 5.58L17.31 4.12L19.88 6.69L18.42 8.73A7.2 7.2 0 0 1 18.85 9.78L21.33 10.19L21.33 13.81L18.85 14.22A7.2 7.2 0 0 1 18.42 15.27L19.88 17.31L17.31 19.88L15.27 18.42A7.2 7.2 0 0 1 14.22 18.85L13.81 21.33L10.19 21.33L9.78 18.85A7.2 7.2 0 0 1 8.73 18.42L6.69 19.88L4.12 17.31L5.58 15.27A7.2 7.2 0 0 1 5.15 14.22L2.67 13.81L2.67 10.19L5.15 9.78A7.2 7.2 0 0 1 5.58 8.73L4.12 6.69L6.69 4.12L8.73 5.58A7.2 7.2 0 0 1 9.78 5.15Z", "M15.1 12a3.1 3.1 0 1 1-6.2 0a3.1 3.1 0 1 1 6.2 0z"],
  plus: ["M12 5v14", "M5 12h14"],
  minus: ["M5 12h14"],
  cross: ["M7 7l10 10", "M17 7L7 17"],
  eye: ["M2.5 12s3.5-6.5 9.5-6.5s9.5 6.5 9.5 6.5s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z", "M15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0z"],
  chevronUp: ["M6 15l6-6l6 6"],
  chevronDown: ["M6 9l6 6l6-6"],
  folderUp: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z", "M12 16v-6", "M9 12.5l3-3l3 3"],
  folderOpen: ["M3 17.5V7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1.5", "M3 17.5l2.4-6.3A1.8 1.8 0 0 1 7.1 10h13.1a1 1 0 0 1 .9 1.4l-2.5 6.4A1.8 1.8 0 0 1 16.9 19H4.5A1.5 1.5 0 0 1 3 17.5z"],
  shell: ["M5.5 4.5h13A2.5 2.5 0 0 1 21 7v10a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17V7a2.5 2.5 0 0 1 2.5-2.5z", "M7 9.5l3 2.5l-3 2.5", "M12.5 15h4.5"],
  meter: ["M4 20h16", "M7 16.5V12", "M12 16.5V7", "M17 16.5V10"],
  review: ["M6 3h9l4 4v14H6z", "M15 3v4h4", "M9 14l2 2l4-4"],
  download: ["M12 4v11", "M7.5 10.5L12 15l4.5-4.5", "M5 19.5h14"],
};
/** One drawn icon as an element (createElementNS, never a string of markup). Hidden from screen readers: the button
 *  that holds it carries the name. */
function uiIcon(name, size) {
  const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg");
  for (const [k, v] of [["viewBox", "0 0 24 24"], ["width", String(size || 14)], ["height", String(size || 14)], ["fill", "none"],
    ["stroke", "currentColor"], ["stroke-width", "1.8"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
  svg.setAttribute("data-ic", name);
  for (const d of UI_ICONS[name] || []) { const p = document.createElementNS(NS, "path"); p.setAttribute("d", d); svg.appendChild(p); }
  return svg;
}
/** A button that is only an icon: its word becomes the name on hover (title) and the screen reader's (aria-label). */
function uiIconButton(cls, name, label) {
  const b = document.createElement("button");
  b.type = "button"; b.className = cls; b.title = label;
  b.setAttribute("aria-label", label);
  b.appendChild(uiIcon(name));
  return b;
}
/** Green dot separators: PROMPIT's own text as nodes, with the dot of each " · " separator (space, middle dot, space) in a
 *  .sepdot span, so it takes the accent. `s` is a string, read for every " · " in it; or an array of parts, joined by
 *  separators and never read, for parts that can hold a name or a reason that is not PROMPIT's. Text nodes and
 *  createElement only, never markup: the nodes' text is the string, character for character. ONLY for PROMPIT's own words,
 *  never a model reply, an operator message, file contents or the terminal. */
function sepNodes(s) {
  const parts = Array.isArray(s) ? s.map((p) => String(p)) : String(s == null ? "" : s).split(" · ");
  const out = [];
  parts.forEach((p, n) => {
    if (n) {
      const dot = document.createElement("span");
      dot.className = "sepdot";
      dot.textContent = "·";
      out.push(dot);
    }
    const text = (n ? " " : "") + p + (n < parts.length - 1 ? " " : "");
    if (text) out.push(document.createTextNode(text));
  });
  return out;
}
/** `s` (as sepNodes takes it) as the whole of `box`, in place of what it held. Answers `box`. */
function sepText(box, s) {
  box.replaceChildren(...sepNodes(s));
  return box;
}
const approxTok = (s) => Math.ceil((s ? String(s).length : 0) / 4);

let ws = null, wsTimer = null, wsBackoff = 1000;
let tabs = new Map(), activeId = null;
/** v12.37: a mode shows only its own folders. What each mode last showed (a tab id per mode value), and the
 *  folder the operator came from when a mode had none of its own, which its empty page offers to bring across.
 *  The words for the four modes are here once; the values (oneshot / loop / butler / cli) are what is stored. */
let lastByMode = {}, modeOffer = null;
const MODE_NAME = { oneshot: "Pep", loop: "Pump", butler: "Prop", cli: "Pipe" };
let llama = { available:false, running:false, starting:false, caps:{vision:false,thinking:false,nCtx:0},
              hasReasoningEffort:false, effortTop:"high", effortSteps:null, orphanPid:null, model:null, opts:null, lastError:null,
              engine:"llama", strata:{ frontend:"", engine:"", options:"", supported:false, available:false, problem:"" },
              vllm:{ program:"", modelsDir:"", options:"", supported:false, available:false, problem:"", parsers:{}, budget:false } };
/** The PROVIDER values that are the one engine PROMPIT starts on its port: llama.cpp ("local"), Unbiased Strata
 *  ("strata", Linux) and vLLM ("vllm", Linux, next version). The server's isEngineProvider; every "is it the local engine"
 *  question asks this. */
function isEngineProv(p) { return p === "local" || p === "strata" || p === "vllm"; }
/** The engine a PROVIDER names, in the server's words (engineKindForProvider). */
function provKind(p) { return p === "strata" ? "strata" : p === "vllm" ? "vllm" : "llama"; }
/** The engine's name on screen, by kind (the server's ENGINE_KIND_NAME). */
const ENGINE_WORD = { llama: "llama.cpp", strata: "Pro-Strata", vllm: "vLLM" };
/** Is the engine that runs (or starts, or last started) the one this PROVIDER names? */
function engineIsProv(p) { return provKind(p) === (llama.engine || "llama"); }
/** Can this PROVIDER's engine be started here: llama-server found, Strata set up (Linux, Windows), or vLLM (Linux). */
function engineAvailableFor(p) { return p === "strata" ? !!(llama.strata && llama.strata.available) : p === "vllm" ? !!(llama.vllm && llama.vllm.available) : !!llama.available; }
let models = [], optsDirty = false;
/** Last THINKING value sent, so only a real change flags a restart. */

/* ---------------------------- api ---------------------------- */
async function api(path, opts) {
  const o = Object.assign({}, opts || {});
  // v12.38: one request for identical GETs in flight at the same time. A cold page load asked for
  // /api/projects seven or eight times, mostly at once, each one re-read on the server. Kept on the
  // function itself so a copy of this function needs nothing beside it. Any request that is not a GET
  // starts a new EPOCH: a GET sent after a change is never answered by one sent before it. Each joiner
  // gets its own copy, so no caller can change what another reads.
  const live = api.live || (api.live = { gets: new Map(), epoch: 0 });
  const isGet = !o.method || String(o.method).toUpperCase() === "GET";
  if (!isGet) live.epoch++;
  const key = isGet ? live.epoch + " " + path : "";
  if (isGet && live.gets.has(key)) return structuredClone(await live.gets.get(key));
  const sent = (async () => {
    // headers is ALWAYS an object. Creating it only when a token exists left it
    // undefined on a reloaded tab (which authenticates by cookie), and the very
    // next line then threw on every request carrying a body — silently breaking
    // New Chat, saving rules, and committing files.
    o.headers = Object.assign({}, o.headers || {});
    // Only send the header when this tab actually holds the token; otherwise the
    // SameSite=Strict cookie authenticates the request.
    if (AUTH) o.headers["X-PROMPIT-Token"] = AUTH;
    if (o.body && !o.headers["content-type"]) o.headers["content-type"] = "application/json";
    const r = await fetch(path, o);
    let data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    if (r.status === 401) { setNet(false); throw new Error("unauthorized. Reopen PROMPIT from prompit.bat"); }
    return { ok: r.ok, status: r.status, data: data || {} };
  })();
  if (isGet) {
    live.gets.set(key, sent);
    sent.then(() => live.gets.delete(key), () => live.gets.delete(key));
    return sent;
  }
  // v12.75 (review g6 G11): and when it FINISHES. The epoch above began a new one when the change started, so a GET sent
  // while the change was still going out shared that epoch with a GET sent after it was done, and the later one was
  // answered by the earlier one, read before the server had applied the change. Each epoch now ends with the change.
  // The caller gets the promise this returns, so a failure still reaches it exactly as before.
  return sent.finally(() => { live.epoch++; });
}
const post = (p, body) => api(p, { method: "POST", body: JSON.stringify(body || {}) });

/* ---------------------------- tab model ---------------------------- */
/* Which inspector tab a NEW project opens on. Remembered app-wide: an
   operator who works in the review pane does not want the shell every time. */
let lastRightTab = "shell";

function newTab(name, root, previewOrigin) {
  return {
    id: "t_" + Math.random().toString(36).slice(2, 9),
    name, root: root || "", previewOrigin: previewOrigin || "",
    messages: [],            // {role, content, ts, streaming?}
    attachments: [],         // {name, dataUrl?, path?, isImage, bytes}
    shell: [],
    tree: null, filePaths: [], expanded: new Set(), treeDirty: false,
    rules: "", rulesLoaded: false,
    running: false, hasActivity: false,
    /* Index of the assistant message currently being streamed into. Tracked
       explicitly: "the last message" is wrong the moment a NOTICE or an ERROR
       line lands mid-run, and the rest of the reply used to be thrown away. */
    streamIdx: -1,
    /** Next version: how many messages have left the top of this folder's chat in this page load (trimChat), so a
     *  message's key is its sequence number (msgSeq) and never moves. Page-only: never on a message, never sent or
     *  saved; 0 again whenever a chat is loaded afresh (chatFresh). */
    seqBase: 0,
    editorRel: "", editorText: "", editorDirty: false,
    /** v12.74: set when the open file is binary (binaryInfo): shown as what it is, never as text. */
    editorBinary: null,
    /** What is typed and not yet sent. It was a single global textarea with
     *  no owner, so switching folders carried the words along to whatever was
     *  now active and they were sent there (v11.50). */
    draft: "",
    rightTab: lastRightTab, shellUnread: false,
    statusBusy: false,
    // Token counts as reported by the engine. `est` means the provider gave us
    // nothing and these are character-count estimates, which the UI marks with ~.
    tokIn: 0, tokOut: 0, tokThink: 0, tokCtx: 0, tokEst: false, thinkEst: true,
    // Pump mode: the last LOOP_STATUS and the last handoff, per project, so
    // switching tabs mid-run shows THIS project's loop and not another's.
    loop: null, loopHandoff: null,
    // When the last LOOP_STATUS arrived, and the largest elapsed figure already
    // painted from it. Between events the server's elapsedMs is a snapshot, so
    // the mission ring is advanced from the wall clock since `loopAt`; see
    // loopElapsed(). `loopLastMs` is what keeps the reading from jumping
    // BACKWARDS to the snapshot when the run stops.
    loopAt: 0, loopLastMs: 0,
    // statusStep: the words are a run report line (a "● " step), drawn grey beside the face (syncCaretLabel).
    status: "", statusErr: false, statusStep: false,
  };
}
const AT = () => (activeId ? tabs.get(activeId) : null);
const byName = (n) => { for (const [, t] of tabs) if (t.name === n) return t; return null; };

/* v12.69 (U5): a list row, a card or the attach control that acts on a click is reachable from the keyboard. focusRow
 * gives it a place in the tab order and the role of a button (focusing a row also shows the buttons it reveals on hover,
 * through :focus-within), and Enter or Space on it does what a click does. A control with its own key handling keeps it:
 * one that took the key (preventDefault) is left alone. */
function focusRow(el) { el.tabIndex = 0; el.setAttribute("role", "button"); return el; }
document.addEventListener("keydown", (e) => {
  if ((e.key !== "Enter" && e.key !== " ") || e.defaultPrevented || e.repeat) return;
  const el = e.target;
  if (!(el instanceof HTMLElement) || el.tagName === "BUTTON" || el.getAttribute("role") !== "button" || el.tabIndex < 0) return;
  e.preventDefault();
  el.click();
});

/* v12.69 (U2, U3): long text shown as two lines with a green "see more" at the right of the last one; pressing it shows
 * the rest. `box` holds the text and is the first child of a .see-row; the button is made as its next sibling. Clipped
 * only when the text measured longer than two lines where it is drawn: a box that is not laid out (a closed panel) is
 * left whole, so nothing is ever hidden without the button that shows it. `isOpen()` says whether the reader already
 * opened it, `setOpen(open)` remembers what they chose. seeRefresh measures again, for a panel that has just been shown.
 * v12.73: the same button folds it again, as "see less" (the operator: a "see more" with no "see less" "defeats the
 * purpose"). So the text is measured WITH the clip whether it is open or not: an open box overflows nothing, which is
 * why v12.69's button vanished once pressed. */
function seeMore(box, isOpen, setOpen) {
  box._see = { isOpen, setOpen };
  let btn = box.nextElementSibling;
  if (!btn || !btn.classList.contains("see-more")) {
    btn = document.createElement("button");
    btn.type = "button"; btn.className = "see-more"; btn.textContent = "see more";
    box.after(btn);
  }
  btn.onclick = (e) => {
    e.stopPropagation();
    setOpen(!isOpen());
    seeMore(box, isOpen, setOpen);
  };
  box.classList.remove("see-clip");
  const laidOut = !box.classList.contains("hidden") && box.clientHeight > 0;
  if (laidOut) box.classList.add("see-clip");
  const over = laidOut && box.scrollHeight > box.clientHeight + 1;
  const open = isOpen();
  if (!over || open) box.classList.remove("see-clip");
  btn.textContent = open ? "see less" : "see more";
  btn.setAttribute("aria-expanded", String(over && open));
  btn.classList.toggle("hidden", !over);
}
function seeRefresh(root) {
  for (const box of root.querySelectorAll(".see-row > :first-child")) if (box._see) seeMore(box, box._see.isOpen, box._see.setOpen);
}

/* ---------------------------- help popovers ---------------------------- */
function toggleHelp(ev) {
  ev.stopPropagation();
  const hw = ev.target.parentElement;
  const wasOpen = hw.classList.contains("open");
  document.querySelectorAll(".hw.open").forEach((h) => h.classList.remove("open"));
  if (wasOpen) return;
  hw.classList.add("open");
  // v12.41: every explainer opens on its heading and its first paragraph, one plain sentence; the rest waits behind "more".
  const pop = hw.querySelector(".pop");
  const more = foldHelp(pop);
  if (pop) pop.classList.remove("more-open");
  if (more) { more.textContent = "more ▾"; more.setAttribute("aria-expanded", "false"); }
  placeHelpPop(hw, ev.target);
}

/** The fold of an explainer (v12.41): everything after its first paragraph moves, once, into a part shown by "more".
 *  Built by MOVING the explainer's own nodes, never by parsing text: its words are the page's own markup, or the
 *  textContent a script gave it. Returns the "more" button, or null for an explainer with nothing after that paragraph. */
function foldHelp(pop) {
  if (!pop) return null;
  if (pop.dataset.fold) return pop.querySelector(".pop-morebtn");
  pop.dataset.fold = "1";
  const kids = [...pop.children];
  const first = kids.findIndex((k) => k.tagName === "P");
  const rest = first < 0 ? [] : kids.slice(first + 1);
  if (!rest.length) return null;
  const fold = document.createElement("div");
  fold.className = "pop-more";
  for (const k of rest) fold.appendChild(k);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "pop-morebtn";
  btn.onclick = (ev) => {
    // Inside the explainer: a click that bubbled out would close it (the document's own handler).
    ev.stopPropagation();
    const open = pop.classList.toggle("more-open");
    btn.textContent = open ? "less ▴" : "more ▾";
    btn.setAttribute("aria-expanded", String(open));
    const hw = pop.closest(".hw");
    if (hw) placeHelpPop(hw, hw.querySelector(".q"));
  };
  pop.appendChild(fold);
  pop.appendChild(btn);
  return btn;
}

/**
 * Position an explainer against the VIEWPORT and clamp it on screen.
 *
 * EVERY `.pop` is `position:fixed`, because almost all of them live inside a
 * box that scrolls or hides its overflow — the engine panel (`overflow:auto`),
 * `.chathead` (`overflow:hidden`), the rail panels — and an absolutely
 * positioned popover wider than its container is silently sliced at that
 * container's edge, with the columns behind painting over the rest. Measured
 * before this change: 11 of 15 explainers were cut off, four of them showing
 * under a third of their text. getBoundingClientRect() does not reveal it —
 * the layout box keeps its full width whatever the ancestor does to the pixels
 * — which is why this went unnoticed.
 *
 * An opt-in `.pop.float` class used to do this, and exactly one popover in the
 * app ever used it. Making it the default is the point: an explainer added
 * later cannot regress by forgetting a class.
 *
 * Placement picks the side with the most ROOM rather than a fixed preference.
 * The old rule was "right of the button, upward from it" — but `top =
 * a.bottom - h` goes negative the moment the popover is taller than the
 * button's offset from the top, and the clamp then pinned it to the margin. The
 * THINKING explainer is 890px of text in a 564px box, so it opened at y=10 no
 * matter which control it belonged to, reading as a panel from nowhere.
 */
function placeHelpPop(hw, anchor) {
  const pop = hw.querySelector(".pop");
  if (!pop || !anchor) return;
  // Measurable only once displayed; .hw.open above has already done that.
  const a = anchor.getBoundingClientRect();
  const M = 10;                       // clearance from every viewport edge
  const GAP = 8;                      // breathing room between the ? and the panel
  const vw = window.innerWidth, vh = window.innerHeight;
  const w = pop.offsetWidth, h = pop.offsetHeight;

  // Horizontal: whichever side actually fits. If neither does, take the roomier
  // one and let the clamp below salvage what it can.
  const roomRight = vw - a.right - GAP - M;
  const roomLeft = a.left - GAP - M;
  let left = (roomRight >= w || roomRight >= roomLeft) ? a.right + GAP : a.left - GAP - w;
  left = Math.max(M, Math.min(left, vw - w - M));

  // Vertical: centred on the button. Short explainers stay visibly attached to
  // their control, tall ones use the height either side of it, and the clamp
  // guarantees both edges land on screen.
  let top = a.top + a.height / 2 - h / 2;
  top = Math.max(M, Math.min(top, vh - h - M));

  pop.style.left = left + "px";
  pop.style.top = top + "px";
}
window.addEventListener("resize", () => {
  const hw = document.querySelector(".hw.open");
  if (hw) placeHelpPop(hw, hw.querySelector(".q"));
  // The tail is sized from the scroller's height, so a resized window needs it
  // recomputed or the last section stops reaching the top again.
  sizeCreditTail();
});
// v12.75 (review g6 G8): a click inside ANY explainer leaves it open. The stopPropagation below is added once, to the
// explainers that exist when the page loads; one built later (DEPLOY's help, a window's ?, a cloned header) had none, and
// a click inside it reached this handler and closed it. The handler now looks at where the click was.
document.addEventListener("click", (e) => {
  const hit = /** @type {any} */ (e.target);
  if (hit && typeof hit.closest === "function" && hit.closest(".pop")) return;
  document.querySelectorAll(".hw.open").forEach((h) => h.classList.remove("open"));
});
document.querySelectorAll(".pop").forEach((p) => p.addEventListener("click", (e) => e.stopPropagation()));
// v12.75 (review g6 G2): leaving the page (a reload, closing the window or the tab) with a file edited and not saved in
// any folder's tab asks the browser's own "leave this page?" question first. A buffer with no file open is nothing.
function onBeforeUnload(e) {
  for (const t of tabs.values()) {
    if (t.editorDirty && t.editorRel) { e.preventDefault(); e.returnValue = ""; return ""; }
  }
}
addEventListener("beforeunload", onBeforeUnload);

/* ------------------------------- the face ------------------------------- */
/* What PROMPIT is doing, as an expression. Every state is read off signals the
   run already produces — TOKEN.kind, LOOP_STATUS.phase, LOOP_HANDOFF, ERROR,
   DONE, and the thinking cap the server now reports per request. Nothing is
   asked of the model and no token is spent on it.
   Drawn as inline SVG animated with transform and opacity ONLY: those run on
   the compositor, so a face costs no measurable main-thread time (verified at
   0.00% of a core against a control that reads 49.7%). It stops dead when
   there is no run, so an idle PROMPIT animates nothing at all. */
/* ------------------------------- the face -------------------------------
   The LOGO's face, doing the expressions: the same square eye, round eye, brow
   and mouth, at the same coordinates as the mark in the header. A state is four
   things — which mouth, where the brow sits, what each eye does, and which
   motion class runs — so no state redraws anything, and the thing on screen is
   always recognisably the same face.

   It stays GREEN in every state. The expression and the phrase beside it carry
   the meaning; a real failure still shows as a red PROMPIT line in the transcript,
   where it cannot be missed. */
const FACE_MOUTH = {
  grin:  "M11 36.5 q11 6 22 -5.5",          // the logo's own
  small: "M15 37 q7 4 14 -1",
  flat:  "M12 37.5 h20",
  wave:  "M11 36.8 q5.5 4 11 0 q5.5 -4 11 0",
  frown: "M12 40 q11 -6 22 0",
  open:  "",                                 // drawn as an ellipse, see below
};
/* [dx, dy, scaleY] — a squint is a scaleY, a glance is a translate. */
const faceEyeTf = (v) =>
  v ? `translate(${v[0] || 0}px,${v[1] || 0}px) scaleY(${v[2] === undefined ? 1 : v[2]})` : "";
function faceSvg(s) {
  const mouth = s.mouth === "open"
    ? '<ellipse class="fcline" cx="22" cy="37.5" rx="5.4" ry="4.2"/>'
    : `<path class="fcline" d="${FACE_MOUTH[s.mouth] || FACE_MOUTH.grin}"/>`;
  const b = s.brow || [0, 0];
  return `<svg class="fc ${s.anim || ""}" viewBox="0 0 48 48" aria-hidden="true"><g class="head">
    <g class="brow"><path class="fcline" d="M9 13 h11" style="transform:translateY(${b[0]}px) rotate(${b[1]}deg)"/></g>
    <g class="eyes">
      <g class="eyeL" style="transform:${faceEyeTf(s.eyeL)}"><rect class="fcfill" x="9" y="18" width="10" height="10" rx="1.5"/></g>
      <g class="eyeR" style="transform:${faceEyeTf(s.eyeR)}"><circle class="fcfill" cx="33" cy="22.5" r="4.8"/></g>
    </g>
    <g class="mouth">${mouth}</g></g></svg>`;
}
/* `rate` divides every animation duration, so one state can be the same face
   under visible strain rather than a different mood. `still` freezes it
   entirely. There is no `tone` any more: the face is always the accent, and the
   expression plus the phrase carry the state. */
const FACE_STATES = {
  idle:      { mouth: "grin",  brow: [0, 0], anim: "a-blink", still: true, label: "waiting" },
  // What the app can HONESTLY say between sending a request and the first token
  // arriving. This used to be called "reading the project", which was a guess:
  // nothing in the UI knows whether a read is happening, and most of that time
  // is the engine working on the prompt, not PROMPIT reading anything.
  waiting:   { mouth: "small", brow: [-2, 0], anim: "a-dart a-blink", label: "waiting for the engine",
               say: ["waiting for the engine…", "sent, waiting on the model…", "listening for the first token…"] },
  thinking:  { mouth: "flat",  brow: [2, -10], eyeL: [0, 0, .75], eyeR: [0, 0, .75], rate: 1, anim: "a-tilt",
               label: "thinking",
               say: ["thinking…", "weighing it up…", "working it out…", "turning it over…", "chewing on it…"] },
  overthink: { mouth: "wave",  brow: [3.5, -14], eyeL: [0, 0, .6], eyeR: [0, 0, .6], rate: 2.2, anim: "a-tilt a-squint",
               label: "thinking hard, most of THIS request's allowance is gone",
               say: ["still thinking…", "thinking hard…", "going round in circles…", "taking its time…"] },
  panicking: { mouth: "open",  brow: [-3.5, 6], eyeL: [0, 0, 1.1], eyeR: [0, 0, 1.1], rate: 2.6, anim: "a-shake a-pulse",
               label: "almost out of room to write THIS answer in",
               say: ["nearly out of room…", "running out of thinking budget…", "about to be cut off…"] },
  writing:   { mouth: "small", brow: [0, 0], eyeL: [0, 1.6, .9], eyeR: [0, 1.6, .9], rate: 1.2, anim: "a-nod",
               label: "writing",
               say: ["writing the answer…", "putting it down…", "writing it out…", "getting it on paper…"] },
  verifying: { mouth: "flat",  brow: [-2.5, 0], eyeR: [0, 0, .35], rate: 1.6, anim: "a-scan",
               label: "checking its work",
               say: ["checking its work…", "running the checks…", "making sure…"] },
  rethink:   { mouth: "flat",  brow: [-2, 8], eyeL: [-1.6, -1.6, 1], eyeR: [-1.6, -1.6, 1], anim: "a-blink",
               label: "that step did nothing, trying again",
               say: ["that got nowhere, trying again…", "rethinking…", "starting that step over…"] },
  nowhere:   { mouth: "frown", brow: [2, -6], eyeL: [0, 0, .5], eyeR: [0, 0, .5], rate: .55, anim: "a-sink",
               label: "cycles are changing nothing on disk",
               say: ["nothing is changing on disk…", "stuck, no files are being written…"] },
  handoff:   { mouth: "grin",  brow: [-1, 0], eyeL: [0, 0, .25], eyeR: [0, 0, .25], rate: 1.4, anim: "a-nod",
               label: "writing the handoff note",
               say: ["writing the handoff note…", "saving what it learned…"] },
  trouble:   { mouth: "frown", brow: [3, 12], eyeL: [0, 0, 1.05], eyeR: [0, 0, 1.05], anim: "a-shake",
               label: "engine trouble",
               say: ["engine trouble…"] },
  done:      { mouth: "grin",  brow: [0, 0], anim: "a-blink", still: true, label: "finished" },
};
/* Rotated per ENTRY into a state, never per frame: a phrase that changes while
   you are reading it is worse than one that repeats. Kept per state so going
   thinking -> writing -> thinking does not always show the same first phrase. */
const facePhraseAt = {};
function facePhrase(key) {
  const list = FACE_STATES[key] && FACE_STATES[key].say;
  if (!list || !list.length) return "";
  const i = (facePhraseAt[key] = (facePhraseAt[key] || 0) + 1) - 1;
  return list[i % list.length];
}
/* States that mean something is wrong, or that the run has ended, pre-empt the
   dwell timer. Everything else waits its turn — see FACE_DWELL.

   `writing` is on this list for a different reason. A file often streams in
   less than the dwell, and a state that is only ever WANTED inside a dwell
   window is never SHOWN — the pending key is overwritten by the next one before
   the timer fires. That is exactly what happened when `waiting` was put ahead
   of it: the extra transition restarted the clock and "writing the answer…"
   stopped appearing at all. Being urgent does not bring the flicker back,
   because the `thinking` that follows a closing fence is still held for the
   full dwell before it can replace this. */
const FACE_URGENT = new Set(["trouble", "nowhere", "done", "idle", "writing"]);
/* Near a fence boundary `thinking` and `writing` alternate on almost every
   token. A face that changes ten times a second is noise, so a state holds for
   at least this long before another may replace it. */
const FACE_DWELL = 900;

let faceState = null, faceSince = 0, facePending = null, faceTimer = null;

/** Paint the CURRENT state into one host. Every place the face appears is a
 *  `.facehost`: the header pill, the live end of the streaming message, and the
 *  status line in the review pane. They all show the same thing, because they
 *  are all reporting the same run. */
function facePaint(host) {
  if (!host) return;
  const key = faceState && FACE_STATES[faceState] ? faceState : "idle";
  const s = FACE_STATES[key];
  // Only touch the DOM when the STATE changes. Re-parsing identical SVG sixty
  // times a second would be exactly the churn the transcript was fixed for, and
  // it would restart the expression from its first frame every token.
  if (host.dataset.face !== key) { host.innerHTML = faceSvg(s); host.dataset.face = key; }
  host.style.setProperty("--rate", String(s.rate || 1));
  host.classList.toggle("still", !!s.still);
}

function faceApply(key) {
  const s = FACE_STATES[key] || FACE_STATES.idle;
  faceState = key; faceSince = Date.now();
  // `:not(.hidden)` on purpose: a host that is not in use must not be painted,
  // or the app animates faces nobody can see.
  for (const host of document.querySelectorAll(".facehost:not(.hidden)")) facePaint(host);
  // The WORDS follow the face, so there is still exactly one description of
  // what is happening and it cannot drift from the picture beside it. Only for
  // states that describe generation.
  const t = AT();
  if (t && t.running && s.say) setStatus(t, facePhrase(key), false, true);
  syncCaretLabel();
}

/** Ask for a state. Honours the dwell time unless the state is urgent. */
function faceWant(key) {
  if (!FACE_STATES[key] || key === faceState) return;
  if (FACE_URGENT.has(key)) {
    clearTimeout(faceTimer); faceTimer = null; facePending = null;
    faceApply(key); return;
  }
  const held = Date.now() - faceSince;
  if (held >= FACE_DWELL) { faceApply(key); return; }
  facePending = key;
  clearTimeout(faceTimer);
  faceTimer = setTimeout(() => {
    const k = facePending; facePending = null; faceTimer = null;
    if (k) faceApply(k);
  }, FACE_DWELL - held);
}

/** Work out the state for a tab from what it has actually seen this run.
 *  Deliberately a pure read of tab fields, so it is testable and so the event
 *  handlers stay one-liners. */
function faceStateFor(t) {
  if (!t) return "idle";
  if (t.faceTrouble) return "trouble";
  if (!t.running) return t.faceEnded ? "done" : "idle";
  if (t.faceHandoff) return "handoff";
  if ((t.loopBarren || 0) >= 1) return "nowhere";
  if ((t.loopIdle || 0) >= 1) return "rethink";
  if (t.loopPhase === "verifying") return "verifying";
  // An unclosed ``` fence means a file is being produced right now.
  if (t.faceKind === "text") return openFence(t) ? "writing" : "thinking";
  if (t.faceKind === "think") {
    // The cap is the server's own figure, sent per request. Without it there is
    // no honest way to say "most of the allowance is gone", so we simply do not
    // claim it — plain `thinking` is the truthful fallback.
    const cap = t.thinkCap || 0;
    if (cap > 0) {
      const used = (t.thinkChars || 0) / CHARS_PER_TOKEN_UI;
      if (used > cap * 0.85) return "panicking";
      if (used > cap * 0.60) return "overthink";
    }
    return "thinking";
  }
  // Nothing has come back from the engine yet for THIS request. `faceKind` is
  // cleared when each request's budget arrives, so this is a fact about the
  // request in flight and not a leftover from the previous step.
  if (!t.faceKind) return "waiting";
  return "thinking";
}
/* The same divisor the server uses to turn characters into tokens. Only ever
   used for this indicator — every figure the operator READS comes from the
   engine's own count. */
const CHARS_PER_TOKEN_UI = 3;
function openFence(t) {
  const msg = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
  if (!msg) return false;
  // An odd number of fences means the last one has not been closed yet.
  const fences = (String(msg.content || "").match(/```/g) || []).length;
  return fences % 2 === 1;
}

/** Recompute and apply, for the ACTIVE tab only — the face reports the run you
 *  are looking at, not whichever background tab last emitted an event. */
function syncFace() { faceWant(faceStateFor(AT())); }

/** The same thing, coalesced to once per animation frame.
 *
 *  ONLY for the TOKEN handler, which fires many times a second and would
 *  otherwise have faceStateFor scan a 130KB message for an unclosed fence on
 *  every single token — a second helping of the exact per-frame cost the
 *  transcript was just fixed for.
 *
 *  Everything else calls syncFace directly, deliberately: requestAnimationFrame
 *  does NOT fire in a background tab, so a run that finished while you were
 *  looking at another project would leave the face animating "thinking" until
 *  some later event happened to arrive — and after DONE there may never be
 *  one. */
let faceQueued = false;
function syncFaceSoon() {
  if (faceQueued) return;
  faceQueued = true;
  requestAnimationFrame(() => { faceQueued = false; syncFace(); });
}

