"use strict";
/* Exactly what `claude --permission-mode` accepts on the installed CLI, plus ""
   meaning PROMPIT does not pass the flag at all and Claude Code keeps its own
   setting. "ask" was wrong — it is not one of the choices. */
/** `claude --effort` levels, straight from the CLI's own --help. */
/** Which of those are dangerous enough to colour. */
let termView = "single";
/** "here" = this project only, "all" = every project. Multiple view only. */
let termScope = "here";
let termColPick = "auto";
let termCur = null;
let termMax = 10;
/** Why a terminal cannot start on this machine, as the server says (v12.11),
    or null. The panel says so and dims + NEW, instead of inviting a press
    that can only fail. */
let termWhy = null;
/** id -> { meta, term, fit, host } */
const TERMS = new Map();

/* The panel toggles wear the sidebar glyph every other app uses: a rounded
   frame with one divider, the panel region on the SIDE it controls. The region
   is FILLED on a hide button (the panel is showing) and outlined on a show
   button (it is hidden), so the icon carries the state as well as the side.
   Replaced the double chevrons in v11.24: a chevron says "move", not "panel". */
const IC_PANEL_FRAME = '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/>';
const IC_PANEL_L = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">' +
  IC_PANEL_FRAME + '<path d="M9.5 4.5v15"/></svg>';
const IC_PANEL_L_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">' +
  '<path d="M5.5 4.5h4v15h-4a2.5 2.5 0 0 1-2.5-2.5v-10a2.5 2.5 0 0 1 2.5-2.5z" fill="currentColor" stroke="none"/>' +
  IC_PANEL_FRAME + '<path d="M9.5 4.5v15"/></svg>';
const IC_PANEL_R = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">' +
  IC_PANEL_FRAME + '<path d="M14.5 4.5v15"/></svg>';
const IC_PANEL_R_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">' +
  '<path d="M14.5 4.5h4a2.5 2.5 0 0 1 2.5 2.5v10a2.5 2.5 0 0 1-2.5 2.5h-4z" fill="currentColor" stroke="none"/>' +
  IC_PANEL_FRAME + '<path d="M14.5 4.5v15"/></svg>';
/* The right panel's split button: the same frame cut across, Shell and Resources as two rows. */
const IC_PANEL_SPLIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round">' +
  IC_PANEL_FRAME + '<path d="M3 12h18"/></svg>';
/* Stream-privacy blur button (identical across left, middle, and right headers): open eye when clear, slashed eye when blurred. */
const IC_BLUR_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const IC_BLUR_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M10.6 5.6A10.6 10.6 0 0 1 12 5.5c6.4 0 10 6.5 10 6.5a18.2 18.2 0 0 1-3.2 4"/>' +
  '<path d="M6.6 6.6A17.8 17.8 0 0 0 2 12s3.6 6.5 10 6.5a10.4 10.4 0 0 0 4.4-1"/>' +
  '<path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M3 3l18 18"/></svg>';

/* ---------- base64, chunked so a big frame cannot blow the stack ---------- */
function b64encode(bytes) {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}
function b64decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function wsSendTerm(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

/* ---------- side panels ---------- */
/** Errors and notices for the terminal column. PROMPIT has no global toast, and
 *  inventing one for this would be a second notification system; this line
 *  lives where the thing that failed is. */
function termNotice(text, isError) {
  const el = $("tm-notice");
  el.textContent = String(text);
  el.classList.toggle("err", !!isError);
  el.classList.remove("hidden");
  clearTimeout(termNotice._t);
  termNotice._t = setTimeout(() => el.classList.add("hidden"), 9000);
}

/* Hiding the left column is a decision about the PANEL you are looking at, not
 * about the app. Hiding PROJECTS to read a wide reply said nothing about
 * whether you want to see your Props, and one shared flag meant PROPS
 * opened onto a column that was not there — with the only way back a button
 * over in the chat header.
 *
 * Session-only, deliberately. Visibility has never survived a reload, and a
 * panel that comes back hidden after a restart is how an app gets reported as
 * broken. Default shown, so a panel never opens onto nothing. */
const panelShown = new Map();

function setLeftPanel(show, remember) {
  const col = $("ctxcol");
  if (remember !== false) panelShown.set(railPanel, !!show);
  col.classList.toggle("collapsed", !show);
  $("seam-l").style.display = show ? "" : "none";
  $("chat-open-l").classList.toggle("hidden", show);
  $("term-open-l").classList.toggle("hidden", show);
  // The box was zero-width a moment ago, so it measured one character per line.
  if (show && railPanel === "rules") growRules();
  termRelayout();
}
function setRightPanel(show) { collapseInspector(!show, true); }

/* ---------- the column the mode shows ---------- */
/** CLI mode shows the terminals; every other mode the chat column (v11.94).
 *  It used to be the Terminal PROVIDER that swapped them, so a folder was a
 *  terminal folder in every mode. The engine only decides whether SEND has
 *  anything behind it (paintNoEngine, v12.85: it reads the provider itself). */
function applyModeColumns() {
  const cc = $("mode").value === "cli";
  // With no engine chosen the chat column still shows, but SEND is off and the
  // chat's empty page says why: an empty screen would look broken rather than unconfigured.
  $("chat-col").classList.toggle("hidden", cc);
  $("term-col").classList.toggle("hidden", !cc);
  paintNoEngine();
  if (cc) {
    $("loop-bar").classList.add("hidden");
    if (!TERMS.size) wsSendTerm({ action: "TERM_LIST" });
    termRelayout();
  }
}

/** v12.85 (UI review #2): the chat's composer with nothing to run text with (chatNoEngine: Pep or Pump, and no engine
 *  chosen or llama.cpp chosen with llama-server not found). SEND is off (syncButtons), THINKING is hidden (there is no
 *  engine for it to apply to), and the placeholder is the chat's own words, because the chat's empty page now says what is
 *  missing and offers the two buttons. Prop keeps its own placeholder (onWhen). An empty chat is drawn again when the
 *  answer changes, so its page says the same thing as the chip. Called with the mode and the provider (applyModeColumns)
 *  and with each engine status. */
function paintNoEngine() {
  const t = AT(), m = $("mode").value;
  const none = chatNoEngine();
  const box = $("prompt");
  syncButtons();
  if (box && (m === "oneshot" || m === "loop")) box.placeholder = none ? "Describe what you want built." : "Ask PROMPIT to build something…";
  if ($("g-think")) $("g-think").classList.toggle("hidden", none);
  if (t && !t.messages.length && renderChat.emptyKind !== chatEmptyKind()) renderChat();
}

/* ---------- one xterm per session ---------- */

/** The terminal's colours, for the theme the page shows now. xterm needs concrete strings, so these are READ from the
 *  tokens rather than copied from them. A copy is a copy: this block held #19d95f, the pre-v10.60 green, and four blue-cast
 *  greys, so the terminal quietly kept a palette the rest of the app had left behind two rewrites ago.
 *  v12.45: blue, magenta and cyan come from the syntax tokens they always equalled in Void (--t-kw, --t-ctl, --t-type, the
 *  VS Code Dark+ hues), so Neutral gets its own darker set; bright white stays #ffffff in Void and is the type in Neutral,
 *  where white would vanish on the grey. In Void every value is exactly what it was. */
function termTheme() {
  return {
    background: tok("--bg"), foreground: tok("--txt2"), cursor: tok("--accent"),
    selectionBackground: tok("--accent-soft"),
    black: tok("--sunk"), red: tok("--danger"), green: tok("--accent"), yellow: tok("--warn"),
    blue: tok("--t-kw"), magenta: tok("--t-ctl"), cyan: tok("--t-type"), white: tok("--txt"),
    brightBlack: tok("--mut3"), brightRed: tok("--danger-hi"), brightGreen: tok("--accent-hi"),
    brightYellow: tok("--warn"), brightBlue: tok("--t-kw"), brightMagenta: tok("--t-ctl"),
    brightCyan: tok("--t-type"), brightWhite: themeNow() === "neutral" ? tok("--txt") : "#ffffff",
  };
}

/** v12.45: a theme switch recolours every terminal already open; one made later reads the new colours itself. */
function termRetheme() {
  const theme = termTheme();
  for (const rec of TERMS.values()) { try { rec.term.options.theme = theme; } catch (e) { /* a terminal being torn down */ } }
}

function makeTerm(meta) {
  const host = document.createElement("div");
  host.className = "tmhost";
  // v12.75 (review g6 P1): built at the size the session already has, when the server says it (the pty's range:
  // 2 to 1000 columns, 1 to 500 rows). The emulator started at its own 80 x 24 and the replay was written before the first
  // fit, so a screen drawn for another width was wrapped at 80 and stayed wrong until something redrew it.
  const sized = {};
  if (Number.isInteger(meta.cols) && meta.cols >= 2 && meta.cols <= 1000) sized.cols = meta.cols;
  if (Number.isInteger(meta.rows) && meta.rows >= 1 && meta.rows <= 500) sized.rows = meta.rows;
  const term = new Terminal({
    convertEol: false,
    cursorBlink: true,
    fontFamily: 'ui-monospace, Consolas, "Cascadia Mono", "Courier New", monospace',
    fontSize: 12.5,
    scrollback: 5000,
    theme: termTheme(),
    ...sized,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  // Typing straight into the terminal is the interface.
  term.onData((d) => {
    const enc = new TextEncoder().encode(d);
    wsSendTerm({ action: "TERM_INPUT", term_id: meta.term_id, b64: b64encode(enc) });
  });
  const rec = { meta, term, fit, host };
  // The jump pair follows the terminal shown: its own scrolling (wheel, scroll bar, keys, new lines, a new size), and
  // output that changes the history without scrolling (a clear that empties the scrollback) or switches between the
  // main and the alternate screen (a full-screen CLI starting or quitting: the switch is itself output).
  const jump = () => { if (rec.meta.term_id === termCur) termJumpUpdate(); };
  term.onScroll(jump);
  term.onWriteParsed(jump);
  termDropTarget(rec);
  TERMS.set(meta.term_id, rec);
  return rec;
}

function termFit(rec) {
  if (!rec || !rec.host.isConnected || rec.host.clientWidth < 8) return;
  try { rec.fit.fit(); } catch (e) { return; }
  const c = rec.term.cols, r = rec.term.rows;
  if (c !== rec.meta.cols || r !== rec.meta.rows) {
    rec.meta.cols = c; rec.meta.rows = r;
    wsSendTerm({ action: "TERM_RESIZE", term_id: rec.meta.term_id, cols: c, rows: r });
  }
}

/* ---------- strip ---------- */
let termRenaming = null;

/* A terminal belongs to the folder it was opened in. Showing every session in
   every project put another folder's agents under this folder's name, which is
   exactly the "which one is running where" problem. Sessions in other projects
   keep running; they are simply not this project's business. */
function termsHere() {
  const t = AT();
  const name = t ? t.name : null;
  const out = [];
  for (const rec of TERMS.values()) if (!name || rec.meta.project === name) out.push(rec);
  return out;
}

/** What MULTIPLE should draw: this folder, or everything. The strip is always
    this folder — that is where + NEW lives and which folder it opens into. */
function termsForGrid() {
  if (termScope !== "all") return termsHere();
  const out = [];
  for (const rec of TERMS.values()) out.push(rec);
  return out;
}

function setTermScope(s) {
  termScope = s;
  $("tm-scope-here").classList.toggle("on", s === "here");
  $("tm-scope-all").classList.toggle("on", s === "all");
  $("tm-grid").innerHTML = "";
  if (termView === "multi") renderTermGrid();
}

function termsElsewhere() {
  const t = AT();
  const name = t ? t.name : null;
  let n = 0;
  for (const rec of TERMS.values()) if (name && rec.meta.project !== name && !rec.meta.exited) n++;
  return n;
}

/** Scroll + NEW back into the row if it has fallen off the right-hand edge.
 *  A no-op when the row fits, which is the normal case. */
function keepNewVisible() {
  const strip = $("tm-strip"), add = $("tm-new");
  if (!strip || !add) return;
  if (strip.scrollWidth <= strip.clientWidth + 1) return;
  const s = strip.getBoundingClientRect(), b = add.getBoundingClientRect();
  if (b.right <= s.right - 2 && b.left >= s.left + 2) return;
  strip.scrollLeft = strip.scrollWidth;
}

function renderTermStrip() {
  const host = $("tm-strip");
  // v12.75 (review g6 P5): a redraw ends a rename. The input lives in the strip this is about to empty, and an input
  // removed while it has the focus need not fire a blur, which is the only other thing that clears termRenaming: it then
  // stayed set and every tab ignored its click (tab.onclick does nothing while a rename is on).
  termRenaming = null;
  host.textContent = "";
  const here = termsHere();
  // The focused session must belong to the folder on screen.
  if (!here.some((r) => r.meta.term_id === termCur)) termCur = here.length ? here[0].meta.term_id : null;
  for (const rec of here) {
    const m = rec.meta;
    const tab = document.createElement("span");
    tab.className = "tmtab" + (m.term_id === termCur ? " on" : "");
    tab.dataset.s = m.exited ? "err" : "run";
    // What PROMPIT typed into this shell, if anything. Everything else about the
    // session is the CLI's business, not something PROMPIT can report on.
    tab.title = m.name + "\n" + m.cwd
      + (m.typed ? "\nran: " + m.typed : "\nplain shell")
      + (m.exited ? "\nexited with code " + m.exit_code : "")
      + "\ndouble-click to rename";

    const dot = document.createElement("span"); dot.className = "tmdot";
    const id = document.createElement("span"); id.className = "tmid"; id.textContent = m.name;
    const x = document.createElement("button");
    x.className = "tmx"; x.textContent = "×"; x.title = "Close " + m.name;
    x.onclick = (e) => { e.stopPropagation(); wsSendTerm({ action: "TERM_CLOSE", term_id: m.term_id }); };

    // Name only. The project was shown beside it, and a long folder name
    // stretched the tab until the row no longer fitted. It is in the tooltip.
    tab.append(dot, id, x);
    tab.onclick = () => { if (!termRenaming) focusTerm(m.term_id); };
    tab.ondblclick = (e) => { e.stopPropagation(); beginTermRename(m.term_id, id); };
    host.appendChild(tab);
  }
  // Back in the flow, after the last session, moving right as more open.
  const add = document.createElement("button");
  add.className = "tmnew";
  add.id = "tm-new";
  add.disabled = TERMS.size >= termMax;
  if (TERMS.size >= termMax) add.textContent = termMax + " / " + termMax;
  else { add.appendChild(uiIcon("plus", 12)); add.appendChild(document.createTextNode("NEW")); }
  add.title = TERMS.size >= termMax
    ? "All " + termMax + " slots are in use. Close one first."
    : "Start a terminal in the active project";
  // Dimmed, not disabled: pressing it still says why.
  if (termWhy && TERMS.size < termMax) { add.classList.add("tmnew-off"); add.title = termWhy; }
  add.onclick = openTerm;
  host.appendChild(add);

  // The one time it used to vanish: the row overflows and the button is past
  // the right edge. Bring it back when the session count changes; a resize is
  // handled by the observer below. Between those, your own scrolling stands.
  if (TERMS.size !== renderTermStrip._n) {
    renderTermStrip._n = TERMS.size;
    // Not requestAnimationFrame: it does not run while the window is hidden or
    // not compositing, and the button would then still be off-screen when you
    // came back to it. A zero timeout fires either way.
    setTimeout(keepNewVisible, 0);
  }

  let live = 0;
  for (const r of here) if (!r.meta.exited) live++;
  const away = termsElsewhere();
  // LIVE counts this folder; the bracket is what is running elsewhere, because
  // those still hold slots. SLOTS stays global — the cap is app-wide.
  $("tm-live").textContent = away ? live + " (+" + away + ")" : String(live);
  $("tm-live").parentElement.title = away
    ? live + " running here, " + away + " running in other projects"
    : live + " running here";
  $("tm-slots").textContent = TERMS.size + " / " + termMax;
  $("tm-slotpill").classList.toggle("hot", TERMS.size >= termMax - 1);
  syncChip();
}

function beginTermRename(id, slot) {
  const rec = TERMS.get(id); if (!rec) return;
  termRenaming = id;
  const inp = document.createElement("input");
  inp.autocomplete = "off";
  inp.value = rec.meta.name; inp.maxLength = 24;
  slot.textContent = ""; slot.appendChild(inp);
  inp.focus(); inp.select();
  const commit = () => {
    if (termRenaming !== id) return;
    termRenaming = null;
    const name = inp.value.trim().slice(0, 24);
    if (name && name !== rec.meta.name) wsSendTerm({ action: "TERM_RENAME", term_id: id, name });
    renderTermStrip();
  };
  inp.onclick = (e) => e.stopPropagation();
  inp.onblur = commit;
  inp.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    if (e.key === "Escape") { termRenaming = null; renderTermStrip(); }
  };
}

/* ---------- layout ---------- */
const TERM_MAX_COLS = 4;
function termEffCols() {
  // Four at most (v11.84): past that a tile is too narrow to read a CLI in.
  if (termColPick !== "auto") return Math.min(TERM_MAX_COLS, parseInt(termColPick, 10) || 3);
  const w = $("tm-grid").clientWidth || 800;
  let n = Math.floor(w / 240);
  if (n < 1) n = 1;
  if (n > TERM_MAX_COLS) n = TERM_MAX_COLS;
  const shown = (termView === "multi" ? termsForGrid() : termsHere()).length;
  if (n > shown) n = shown || 1;
  return n;
}

function renderTermSingle() {
  const host = $("tm-single-host");
  host.textContent = "";
  const rec = termCur ? TERMS.get(termCur) : null;
  if (!rec) { host.appendChild(termEmptyCard()); return; }
  host.appendChild(rec.host);
  if (rec.meta.exited) host.appendChild(exitedBar(rec.meta));
  termJumpPlace();
  requestAnimationFrame(() => termFit(rec));
}

/** How `count` tiles sit in `cols` columns (v11.93): a last row that is not
 *  full shares the whole width. With r tiles left over, the grid is cols x r
 *  fine columns; a tile in a full row spans r of them and one in the last row
 *  spans cols. Three columns and four terminals: the fourth takes the row;
 *  five: the last two take half each. */
function termGridSpans(count, cols) {
  const r = count % cols, fine = r ? cols * r : cols;
  const spans = [];
  for (let i = 0; i < count; i++) spans.push(r ? (i >= count - r ? cols : r) : 1);
  return { fine, spans };
}

function renderTermGrid() {
  const grid = $("tm-grid");
  grid.textContent = "";
  const cols = termEffCols();
  const count = termsForGrid().length, lay = termGridSpans(count, cols);
  grid.style.setProperty("--tmcols", lay.fine);
  const rows = Math.ceil(count / cols) || 1;
  $("tm-gridtext").innerHTML = cols + " &times; " + Math.min(rows, 2) + (rows > 2 ? " <span style='color:var(--mut2)'>+scroll</span>" : "");

  const here = termsForGrid();
  if (!here.length) { grid.appendChild(termEmptyCard()); return; }
  const active = AT() ? AT().name : null;
  here.forEach((rec, idx) => {
    const m = rec.meta;
    const foreign = !!active && m.project !== active;
    const tile = document.createElement("div");
    tile.className = "tmtile" + (m.term_id === termCur ? " on" : "") + (m.exited ? " ask" : "")
      + (foreign ? " away" : "");
    tile.style.gridColumn = "span " + lay.spans[idx];
    const head = document.createElement("div");
    head.className = "tmtilehead"; head.dataset.s = m.exited ? "err" : "run";
    const dot = document.createElement("span"); dot.className = "tmdot";
    const b = document.createElement("b"); b.textContent = m.name;
    // In ALL, every tile says which folder it is running in — a tile that does
    // not is the ambiguity this whole scoping change existed to remove.
    const pj = document.createElement("i");
    pj.className = "tmwhere";
    pj.textContent = m.project;
    const em = document.createElement("em"); em.textContent = m.exited ? "exit " + m.exit_code : "";
    const x = document.createElement("button");
    x.className = "tmx"; x.textContent = "×";
    x.onclick = (e) => { e.stopPropagation(); wsSendTerm({ action: "TERM_CLOSE", term_id: m.term_id }); };
    head.append(dot, b, pj, em, x);
    // Clicking a tile from another folder takes you to that folder, rather than
    // focusing a session the strip below cannot show. The tile's mousedown below
    // does that, once, wherever the click lands.
    focusRow(head).onclick = () => { if (!foreign) focusTerm(m.term_id); };
    b.ondblclick = (e) => { e.stopPropagation(); if (!foreign) setTermView("single"); };
    head.title = m.name + " · " + m.cwd + (foreign ? "\nclick to switch to this project" : "");
    tile.appendChild(head);
    tile.appendChild(rec.host);
    // A click ANYWHERE in the tile selects it (v11.84), not only on its header.
    // Capture phase, before xterm takes the click; nothing is re-rendered, so
    // the terminal under the pointer keeps the click and its focus.
    tile.dataset.term = m.term_id;
    tile.addEventListener("mousedown", (e) => {
      if (m.term_id === termCur || e.target.closest(".tmx")) return;   // × closes, it does not select
      if (foreign) { reopenProject(m.project).then(() => focusTerm(m.term_id)).catch(oops); return; }
      termSelect(m.term_id);
    }, true);
    grid.appendChild(tile);
  });
  termJumpPlace();
  requestAnimationFrame(() => { for (const rec of TERMS.values()) termFit(rec); });
}

/** Select a session without rebuilding the grid: mark its tile and redraw the strip. */
function termSelect(id) {
  termCur = id;
  for (const el of document.querySelectorAll("#tm-grid .tmtile")) el.classList.toggle("on", el.dataset.term === id);
  renderTermStrip();
  termJumpPlace();
}

/* ---------- jump to the start of the session / the latest line ---------- */
/* The chat's ▲/▼ pair (.jump/.jbtn, see-through until the pointer is on it) over the terminal shown, bottom right.
   It lives inside that terminal's own box (.tmhost), so it never sits on the exited bar, the empty card or a tile's
   header, and the fit add-on, which measures the box, counts the same rows and columns with it as without. It moves
   the emulator's own view of its history: nothing is typed into the session, so a CLI never sees a press.
   The one exception: a coding CLI started from the LAUNCH list that is on the alternate screen (full screen) keeps no
   history in the terminal, so there ▲ sends that CLI Page Up and ▼ Page Down, one key per press, and nothing else. */
let tmJumpBox = null;
const TM_JUMP_TITLES = {
  scroll: ["Jump to the start of the session", "Jump to the latest line"],
  keys: ["Page up in the CLI", "Page down in the CLI"],
};
/** The two keys a press may send, and only in "keys" mode: Page Up and Page Down as a terminal's keyboard sends them. */
const TM_JUMP_KEYS = ["\x1b[5~", "\x1b[6~"];
/** True when a session was started as one of the LAUNCH list's coding CLIs (the dialog's own options, less Plain and
 *  Custom): the line PROMPIT typed is exactly that option's command. A plain terminal or a Custom command is not one. */
function termLaunchedCli(meta) {
  const typed = String((meta && meta.typed) || "");
  const sel = $("term-modal-launch");
  if (!typed || !sel) return false;
  for (const o of sel.options) if (o.value && o.value !== "__custom" && o.value === typed) return true;
  return false;
}
/** What the pair does on this terminal now: "scroll" (history above the screen: move the view), "keys" (a LAUNCH-list
 *  CLI, still running, on the alternate screen: send Page Up / Page Down) or "" (nothing to do: hidden). */
function termJumpMode(rec) {
  const buf = rec.term.buffer.active;
  if (buf.type === "alternate") return !rec.meta.exited && termLaunchedCli(rec.meta) ? "keys" : "";
  return buf.baseY > 0 ? "scroll" : "";
}
/** Held, not looked up each time: a terminal box taken off the page takes the pair with it, out of $()'s reach. */
function termJumpBox() {
  if (!tmJumpBox) {
    tmJumpBox = $("tm-jump");
    // A press leaves the keyboard where it was (the terminal being typed in), as the composer's pickers do.
    if (tmJumpBox) tmJumpBox.onmousedown = (e) => e.preventDefault();
  }
  return tmJumpBox;
}
/** The selected terminal, when it is on the page. */
function termShown() {
  const rec = termCur ? TERMS.get(termCur) : null;
  return rec && rec.host.isConnected ? rec : null;
}
/** Put the pair in the shown terminal's box, then show or hide it. */
function termJumpPlace() {
  const box = termJumpBox();
  if (!box) return;
  const rec = termShown();
  if (rec && box.parentNode !== rec.host) rec.host.appendChild(box);
  termJumpUpdate();
}
/** Shown when the terminal has history above its screen, the one that would do nothing dimmed, as in the chat; or
 *  for a LAUNCH-list CLI on the alternate screen, both lit (PROMPIT cannot see the CLI's own scroll position). */
function termJumpUpdate() {
  const box = termJumpBox();
  if (!box) return;
  const rec = termShown();
  const mode = rec && box.parentNode === rec.host ? termJumpMode(rec) : "";
  box.classList.toggle("hidden", !mode);
  if (!mode) return;
  const up = box.querySelector("#tm-jump-up"), down = box.querySelector("#tm-jump-down");
  const titles = TM_JUMP_TITLES[mode];
  [up, down].forEach((b, i) => {
    if (b.title !== titles[i]) { b.title = titles[i]; b.setAttribute("aria-label", titles[i]); }
  });
  if (mode === "keys") { up.disabled = false; down.disabled = false; return; }
  const buf = rec.term.buffer.active;
  up.disabled = buf.viewportY <= 0;
  down.disabled = buf.viewportY >= buf.baseY;
}
/** Instant, like the chat's: the emulator's own scrollToTop / scrollToBottom. On a LAUNCH-list CLI on the alternate
 *  screen, one Page Up or Page Down into that session, through the terminal's own input (the path a typed key takes). */
function jumpTerm(dir) {
  const rec = termShown();
  if (!rec) return;
  if (termJumpMode(rec) === "keys") { rec.term.input(TM_JUMP_KEYS[dir < 0 ? 0 : 1], true); return; }
  if (dir < 0) rec.term.scrollToTop(); else rec.term.scrollToBottom();
  termJumpUpdate();
}

function termEmptyCard() {
  const d = document.createElement("div");
  d.className = "tmempty";
  const b = document.createElement("b");
  const off = !TERMS.size && termWhy;
  b.textContent = TERMS.size ? "No session selected" : off ? "Terminals are not available here" : "No terminals open";
  const p = document.createElement("span");
  p.textContent = TERMS.size
    ? "Pick a session above."
    : off ? termWhy
    : "Press + NEW to open one or more shells in this project. Run whatever you like in them; the API key variables are stripped so a CLI falls back to your subscription.";
  d.append(b, p);
  return d;
}

function exitedBar(m) {
  const d = document.createElement("div");
  d.className = "tmgone";
  const b = document.createElement("b"); b.textContent = m.name + " exited";
  const s = document.createElement("span");
  s.textContent = " with code " + m.exit_code + ". Output is kept until you close it.";
  d.append(b, s);
  return d;
}

function termRelayout() {
  if ($("term-col").classList.contains("hidden")) return;
  // v12.69 (B12): re-laying out moves every terminal's element, and a moved element drops the keyboard. Any terminal
  // opening, exiting or being resized, in this folder or another, took the focus from the one being typed in. It
  // goes back to that one, or, when single view now shows another, to the one shown.
  const had = document.activeElement;
  const typing = had ? [...TERMS.values()].find((r) => r.host.contains(had)) : null;
  if (termView === "multi") renderTermGrid(); else renderTermSingle();
  if (typing) {
    const keep = typing.host.isConnected ? typing : (termCur ? TERMS.get(termCur) : null);
    if (keep && keep.host.isConnected && !keep.host.contains(document.activeElement)) keep.term.focus();
  }
}

function setTermView(v) {
  termView = v;
  $("tm-single").classList.toggle("on", v === "single");
  $("tm-multi").classList.toggle("on", v === "multi");
  $("tm-single-host").classList.toggle("hidden", v === "multi");
  $("tm-grid").classList.toggle("hidden", v !== "multi");
  $("tm-colwrap").classList.toggle("hidden", v !== "multi");
  $("tm-scopewrap").classList.toggle("hidden", v !== "multi");
  $("tm-scopewrap").style.display = v === "multi" ? "flex" : "";
  $("tm-gridpill").classList.toggle("hidden", v !== "multi");
  $("tm-colwrap").style.display = v === "multi" ? "flex" : "";
  termRelayout();
}
function setTermCols(v) { termColPick = v; if (termView === "multi") renderTermGrid(); }

function focusTerm(id) {
  termCur = id;
  renderTermStrip();
  termRelayout();
  const rec = TERMS.get(id);
  if (rec) rec.term.focus();
}


/* ---------- actions ---------- */
/** The project a pending confirmation belongs to. Held rather than read again
 *  on confirm: the active tab can change while the dialog is open, and the
 *  folder that was agreed to must be the folder that starts. */
let termPending = null;

function openTerm() {
  if (termWhy) { termNotice(termWhy, true); return; }
  const t = AT();
  if (!t) { termNotice("Open a project folder before starting a terminal.", true); return; }
  const free = termMax - TERMS.size;
  if (free <= 0) { termNotice("All " + termMax + " terminal slots are in use. Close one first.", true); return; }
  termPending = { name: t.name, root: t.root || "" };
  // textContent, not innerHTML: this is a filesystem path.
  $("term-modal-path").textContent = termPending.root || "(this project has no folder on disk)";
  const count = $("term-modal-count");
  count.max = String(free);
  if (parseInt(count.value, 10) > free) count.value = String(free);
  // A folder that remembers `gemini` (the shortcut Antigravity replaced) opens on Antigravity; nothing is saved until
  // the operator presses OK.
  const stored = (PREFS.project_prefs[t.name] || {}).cli || "";
  const last = stored === "gemini" ? "agy" : stored;
  $("term-modal-launch").value = PP_CLI_COMPANY[last] ? last : "";
  syncTermDialog();
  $("term-modal").classList.remove("hidden");
}

/** The command PROMPIT will type, or "" for a plain shell. */
function termLaunchCommand() {
  const sel = $("term-modal-launch").value;
  if (sel === "__custom") return $("term-modal-custom").value.trim();
  return sel;
}

function syncTermDialog() {
  const free = termMax - TERMS.size;
  const custom = $("term-modal-launch").value === "__custom";
  $("term-modal-customrow").classList.toggle("hidden", !custom);
  $("term-modal-free").textContent = free + " of " + termMax + " slots free";
  const n = Math.max(1, Math.min(free, parseInt($("term-modal-count").value, 10) || 1));
  const cmd = termLaunchCommand();
  $("term-modal-note").textContent = cmd
    ? "Opens " + n + (n === 1 ? " terminal" : " terminals") + " and types “" + cmd + "” into "
      + (n === 1 ? "it" : "each") + ". Whatever you launch asks for its own permissions; PROMPIT does not "
      + "confine it, it only chooses the folder."
    : "Opens " + n + (n === 1 ? " plain terminal" : " plain terminals") + ". Nothing is typed for you.";
  $("term-modal-start").disabled = custom && !cmd;
}

/** The trust box gates the start button, and is remembered against the folder
 *  so this is asked once rather than turned into a reflex. */
function closeTermConfirm() {
  $("term-modal").classList.add("hidden");
  termPending = null;
}

function confirmOpenTerm() {
  const p = termPending;
  const free = termMax - TERMS.size;
  const n = Math.max(1, Math.min(free, parseInt($("term-modal-count").value, 10) || 1));
  const launch = termLaunchCommand();
  closeTermConfirm();
  if (!p || free <= 0) return;
  // One of the four is remembered against the folder: it is the only record of
  // which CLI runs here, and the city reads it to pick the folder's tower.
  if (PP_CLI_COMPANY[launch]) {
    PREFS.project_prefs[p.name] = Object.assign(PREFS.project_prefs[p.name] || {}, { cli: launch });
    queuePrefs({ project: p.name, prefs: { cli: launch } });
    ppRefresh();
    // The chip falls back to this pick while no session is on screen; repainted now, not at the next redraw.
    syncChip();
  }
  // A folder a terminal is opened in is listed under CLI (v11.94), beside any
  // other list it is already in: it can be a CLI folder and a Pump one.
  fileFolderMode(p.name, "cli").catch(() => {});
  const rec = termCur ? TERMS.get(termCur) : null;
  // One message per terminal. The server holds the cap, so asking for more than
  // it will give is refused there rather than trusted here.
  for (let i = 0; i < n; i++) {
    wsSendTerm({
      action: "TERM_OPEN", project: p.name, launch,
      cols: rec ? rec.meta.cols : 100, rows: rec ? rec.meta.rows : 30,
    });
  }
}



/* MODEL, EFFORT and PERMISSION are command-line flags. `claude` reads them once
   when the process starts, so changing one here cannot reach a session that is
   already running — it goes on reporting what it was launched with. Saying so
   every time is the difference between "it did not work" and "it applies to the
   next one". */





/* ---------- drop a file on a terminal (v11.84) ---------- */
/* A file or image dropped on a terminal is copied into attachments/ in that
   session's folder, and its path is typed at that terminal's prompt, in the
   form its CLI reads. Nothing is sent: you finish the message and press Enter. */
const TERM_CLIS = new Set(["claude", "codex", "agy", "gemini", "grok"]);

/** Which CLI a session runs, read from the line PROMPIT typed into it at start. */
function termCli(meta) {
  const first = String((meta && meta.typed) || "").trim().split(/\s+/)[0].toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  return TERM_CLIS.has(first) ? first : "";
}

/** A session just OPENED with a known CLI (its launch line, a Custom command's first word too) makes that CLI the
 *  folder's remembered one, so Promport draws the folder on that company's tower and LAUNCH offers it next. Only when
 *  opened, never when a tab or tile is merely selected; a plain terminal, or a command PROMPIT does not know, changes
 *  nothing (what is typed in a terminal or what it prints is not read). BOOK A FLOOR writes the same value, and the
 *  last of the two wins. Before this, only a LAUNCH pick of the four wrote it, so a CLI started as a Custom command
 *  left the folder on the tower of whichever CLI was LAUNCHed before. */
function termRememberCli(meta) {
  const cli = termCli(meta), name = meta && meta.project;
  if (!cli || !name || !PP_CLI_COMPANY[cli]) return;
  const was = PREFS.project_prefs[name] || {};
  if (was.cli === cli) return;
  PREFS.project_prefs[name] = Object.assign(was, { cli });
  queuePrefs({ project: name, prefs: { cli } });
  ppRefresh();
}

/* How a file is named to each CLI. Claude Code, Antigravity (Google's page
   "@ mentions": "Type @ and part of the path") and Gemini read an @ mention;
   a path with a space is quoted instead, since none documents a quoted @
   form. Codex opens its own search popup on @, so it gets the plain path. */
function termMention(cli, rel) {
  const spaced = /\s/.test(rel);
  if ((cli === "claude" || cli === "agy" || cli === "gemini") && !spaced) return "@" + rel;
  return spaced ? '"' + rel + '"' : rel;
}

/** Copy each file in through the server, then type its path into that terminal.
 *  Through xterm's paste, so a CLI that asked for bracketed paste gets one. */
function termDropFiles(rec, files) {
  const project = rec.meta.project, cli = termCli(rec.meta);
  for (const f of files) {
    if (f.size > 20 * 1024 * 1024) { termNotice(f.name + " is over the 20 MB attachment limit.", true); continue; }
    const r = new FileReader();
    r.onload = () => {
      const b64 = String(r.result).replace(/^data:[^,]*,/, "");
      post("/api/terminal/attach", { project, name: f.name, b64 }).then((res) => {
        if (!res.ok) { termNotice(f.name + ": " + (res.data.error || "not attached"), true); return; }
        if (rec.meta.exited || !TERMS.has(rec.meta.term_id)) { termNotice(f.name + " was copied to " + res.data.rel + ".", false); return; }
        rec.term.paste(termMention(cli, res.data.rel) + " ");
        rec.term.focus();
        const t = AT();
        if (t && t.name === project) loadTree(t).catch(() => {});
      }).catch(oops);
    };
    r.onerror = () => termNotice("Could not read " + f.name + ".", true);
    r.readAsDataURL(f);
  }
}

/** The drop target is the terminal itself. Capture phase, because xterm's own
 *  layers sit on top; and the default is always prevented, or the browser would
 *  open the dropped file in place of PROMPIT. */
function termDropTarget(rec) {
  const host = rec.host;
  const isFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  host.addEventListener("dragover", (e) => { if (!isFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; host.classList.add("drop"); }, true);
  host.addEventListener("dragleave", (e) => { if (!host.contains(e.relatedTarget)) host.classList.remove("drop"); }, true);
  host.addEventListener("drop", (e) => {
    host.classList.remove("drop");
    if (!isFiles(e)) return;
    e.preventDefault(); e.stopPropagation();
    if (rec.meta.exited) { termNotice(rec.meta.name + " has exited; drop the file on a live session.", true); return; }
    termDropFiles(rec, [...e.dataTransfer.files]);
  }, true);
}

/* ---------- server events ---------- */
/* v12.38: the emulator is loaded on the first terminal event, not with the page: 490 KB of script that
   a session without a terminal never runs. Its two files are the same signed, vendored files served as
   before, loaded the way PROMPORT's scene is. Events that arrive while it loads wait in order and are
   handled in that order once it is there, so a replay can never be written before its terminal exists. */
let xtermLoading = null;
const termHeld = [];
function loadXterm() {
  if (typeof Terminal !== "undefined" && typeof FitAddon !== "undefined") return Promise.resolve();
  if (xtermLoading) return xtermLoading;
  const one = (src) => new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => res();
    s.onerror = () => rej(new Error(src.slice(1) + " did not load"));
    document.head.appendChild(s);
  });
  xtermLoading = Promise.all([one("/prompit_xterm.js"), one("/prompit_xterm_fit.js")]).catch((e) => { xtermLoading = null; throw e; });
  return xtermLoading;
}
function routeTerm(m) {
  const ready = typeof Terminal !== "undefined" && typeof FitAddon !== "undefined";
  if (ready && !termHeld.length) return routeTermNow(m);
  termHeld.push(m);
  if (termHeld.length === 1) {
    loadXterm().then(() => { while (termHeld.length) routeTermNow(termHeld.shift()); })
      .catch((e) => { termHeld.length = 0; termNotice("The terminal could not start: " + e.message + ". Reload the page.", true); });
  }
  return true;
}
function routeTermNow(m) {
  if (m.event === "TERM_LIST") {
    termMax = m.payload.max || 10;
    termWhy = m.payload.unavailable || null;
    // v12.69 (B13): the list is every session the server has. One it does not name is gone (the server restarted), and
    // its tab only invited typing into nothing. One already on screen is cleared before its replay: the replay is the
    // whole recent screen, and writing it under what was already there showed everything twice after a reconnect.
    const live = new Set(m.payload.terminals.map((x) => x.term_id));
    for (const [id, gone] of [...TERMS]) {
      if (live.has(id)) continue;
      try { gone.term.dispose(); } catch (e) { /* already gone */ }
      gone.host.remove();
      TERMS.delete(id);
      if (termCur === id) termCur = null;
    }
    for (const meta of m.payload.terminals) {
      let rec = TERMS.get(meta.term_id);
      if (!rec) rec = makeTerm(meta); else { rec.meta = meta; rec.term.reset(); }
      if (meta.replay) rec.term.write(b64decode(meta.replay));
    }
    if (!termCur && TERMS.size) termCur = TERMS.keys().next().value;
    renderTermStrip(); termRelayout();
    return true;
  }
  if (m.event === "TERM_OPENED") {
    let rec = TERMS.get(m.payload.term_id);
    if (!rec) rec = makeTerm(m.payload);
    // Anything the pty emitted before this event reached us.
    if (m.payload.replay) rec.term.write(b64decode(m.payload.replay));
    termCur = m.payload.term_id;
    termRememberCli(m.payload);
    renderTermStrip(); termRelayout();
    return true;
  }
  if (m.event === "TERM_DATA") {
    const rec = TERMS.get(m.payload.term_id);
    if (rec) rec.term.write(b64decode(m.payload.b64));
    if (rec) ppTermActivity(rec.meta.project);
    return true;
  }
  if (m.event === "TERM_EXIT") {
    const rec = TERMS.get(m.payload.term_id);
    if (rec) {
      rec.meta.exited = true;
      rec.meta.exit_code = m.payload.exit_code;
      rec.term.write("\r\n\x1b[31m[process exited with code " + m.payload.exit_code + "]\x1b[0m\r\n");
    }
    renderTermStrip(); termRelayout();
    return true;
  }
  if (m.event === "TERM_CLOSED") {
    const rec = TERMS.get(m.payload.term_id);
    if (rec) { try { rec.term.dispose(); } catch (e) { /* already gone */ } rec.host.remove(); }
    TERMS.delete(m.payload.term_id);
    if (termCur === m.payload.term_id) termCur = TERMS.size ? TERMS.keys().next().value : null;
    renderTermStrip(); termRelayout();
    return true;
  }
  if (m.event === "TERM_RENAMED") {
    const rec = TERMS.get(m.payload.term_id);
    if (rec) rec.meta.name = m.payload.name;
    renderTermStrip();
    return true;
  }
  if (m.event === "TERM_ERROR") { termNotice(m.payload, true); return true; }
  return false;
}



