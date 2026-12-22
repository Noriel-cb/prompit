"use strict";
/* ---------------------------- slider ticks ----------------------------
 *
 * Five marks under each slider, with the ends labelled. The row is INSET by
 * half the thumb width at each side: a range input's thumb travels between
 * half-a-thumb from each end, so ticks laid edge to edge would put the first
 * and last dot outside the positions they claim to mark. */
const TICK_COUNT = 5;
// Half the thumb, DERIVED from the .slider rule rather than guessed: the
// thumb is 13px wide with a 3px border each side, so it renders 19px and
// travels between 9.5px of each end. If that rule changes, this must.
const TICK_INSET = 9.5;

function tickLabel(el, v) {
  // Decided from the value being LABELLED, not from el.max: on a ladder slider
  // max is 17, a position, so testing it printed the raw token count instead of
  // "2k" and would have printed "0k" for the ends before tickEnds() existed.
  if (el.id === "butler-ceil") return ceilWords(v);
  if (v >= 2048 || ladderOf(el)) return Math.round(v / 1024) + "k";
  return String(v);
}

/** The values the two ends of a slider actually stand for.
 *
 *  For a ladder slider min/max are POSITIONS — 0 and 17 — so labelling them
 *  directly would print "0k" at both ends. The intermediate marks are left
 *  unlabelled and stay honest either way: they mark the middle of the TRACK,
 *  which for a ladder is the middle notch, and they claim no number. */
function tickEnds(el) {
  // The daily ceiling's slider is a step index too (PROP_CEIL_STEPS_M).
  if (el.id === "butler-ceil") return [PROP_CEIL_STEPS_M[0], PROP_CEIL_STEPS_M[PROP_CEIL_STEPS_M.length - 1]];
  const L = ladderOf(el);
  if (L) return [L[0], L[L.length - 1]];
  return [Number(el.min) || 0, Number(el.max) || 100];
}

function addTicks(el) {
  if (!el || el.dataset.ticked) return;
  el.dataset.ticked = "1";
  const [min, max] = tickEnds(el);
  // The slider and its ticks become ONE item. Dropped in as a sibling they
  // became an extra cell in whatever laid the row out — .mbrow is a GRID, so
  // the ticks landed BESIDE the slider, between it and its value, rather than
  // under the track. A wrapper is the structural fix; nudging margins would
  // have been a fix for one container and a new bug in the next.
  const cell = document.createElement("div");
  cell.className = "slidercell";
  el.parentNode.insertBefore(cell, el);
  cell.appendChild(el);
  const row = document.createElement("div");
  row.className = "ticks";
  row.style.marginLeft = TICK_INSET + "px";
  row.style.marginRight = TICK_INSET + "px";
  for (let i = 0; i < TICK_COUNT; i++) {
    const t = document.createElement("i");
    // Only the ends are labelled. Five numbers under a 30px-tall control is
    // more ink than the control itself.
    if (i === 0 || i === TICK_COUNT - 1) {
      t.dataset.v = tickLabel(el, i === 0 ? min : max);
      t.className = "end";
    }
    row.appendChild(t);
  }
  cell.appendChild(row);
}

/** Every slider in the app, present and future. */
function fitAllTicks() {
  document.querySelectorAll("input.slider").forEach(addTicks);
}

/* ---------- boot ---------- */
fitAllTicks();

// The roster is server state; ask for it once at start-up so the rail badge and
// the panel are right before anything is opened.
refreshProps().catch(() => {});

function initTerminals() {
  // Left-panel buttons wear the left glyph, right-panel buttons the right one;
  // a HIDE button shows the panel filled (it is on screen), a SHOW button
  // shows it outlined (it is not). Static markup, never model text.
  $("ctx-hide").innerHTML = IC_PANEL_L_ON;
  $("chat-open-l").innerHTML = IC_PANEL_L;
  $("term-open-l").innerHTML = IC_PANEL_L;
  $("insp-split").innerHTML = IC_PANEL_SPLIT;
  $("insp-hide").innerHTML = IC_PANEL_R_ON;
  $("chat-open-r").innerHTML = IC_PANEL_R;
  $("term-open-r").innerHTML = IC_PANEL_R;
  paintPanelBlur("left");
  paintPanelBlur("mid");
  paintPanelBlur("right");
  if (window.ResizeObserver) {
    new ResizeObserver(() => { termRelayout(); keepNewVisible(); }).observe($("term-col"));
  }
  // Esc cancels the start-terminal confirmation. Capture phase, because xterm
  // takes keystrokes once a session has focus.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("term-modal").classList.contains("hidden")) {
      e.preventDefault();
      closeTermConfirm();
    }
  }, true);
  setTermView("single");
}

window.addEventListener("DOMContentLoaded", () => { initTerminals(); init().catch((e) => console.error(e)); });

/* ---------------------- @ files and / commands, boxed ----------------------
 *
 * A <textarea> cannot style its own contents. The alternatives were a
 * contenteditable — which means re-solving undo, IME, paste and caret
 * behaviour, on the single most-used control in the app — or a mirror: a div
 * holding the same text, laid out identically, sitting exactly behind a
 * textarea whose own text is transparent.
 *
 * The mirror is the smaller risk, and it is the one thing in this draft that
 * could go wrong in a way you would notice while typing. What to stress:
 * fast typing, a very long prompt that scrolls, Shift+Enter newlines, pasting,
 * an IME if you use one, and selecting text with the mouse.
 *
 * If the glyphs ever drift out of alignment, that is this file and nothing
 * else; deleting it restores the ordinary composer.
 */

/** Every property that can move a glyph. If the textarea and the mirror agree
 *  on all of these they cannot disagree about where a character sits. */
const HL_COPIED = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "wordSpacing",
  "lineHeight", "textIndent", "textTransform",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "boxSizing", "whiteSpace", "overflowWrap", "wordBreak", "tabSize",
];

function hlSync() {
  const ta = $("prompt"), hl = $("prompt-hl");
  if (!ta || !hl) return;
  const cs = getComputedStyle(ta);
  for (const k of HL_COPIED) hl.style[k] = cs[k];
  // The mirror must scroll with the text, not with the page.
  hl.scrollTop = ta.scrollTop;
  hl.scrollLeft = ta.scrollLeft;
}

/** Where the tags are in a string.
 *
 *  A pattern that stops at whitespace cannot handle "@Revenue cost/", and
 *  free text has no way to know where a name containing spaces ends. The
 *  project's own file list does, so an @ is matched against THAT, longest
 *  path first, falling back to "up to the next space" only when nothing
 *  matches.
 *
 *  Returns [start, end) pairs: a regex alone cannot express longest-match. */
function hlTagSpans(text) {
  const t = AT();
  const paths = (t && t.filePaths) ? t.filePaths.slice().sort((x, y) => y.length - x.length) : [];
  const cmds = (typeof cmdsForMode === "function" ? cmdsForMode() : []).map((c) => c.key);
  const spans = [];
  const startsWord = (k) => k === 0 || /\s/.test(text[k - 1]);
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    if ((ch !== "@" && ch !== "/") || !startsWord(k)) continue;
    const rest = text.slice(k + 1);
    let len = 0;
    if (ch === "@") {
      // Case-insensitive: Windows paths are, and the picker inserts whatever
      // casing the tree happened to report.
      for (const path of paths) {
        if (rest.slice(0, path.length).toLowerCase() === path.toLowerCase()) { len = path.length; break; }
      }
    } else {
      for (const c of cmds) {
        if (rest.slice(0, c.length).toLowerCase() === c.toLowerCase()) len = Math.max(len, c.length);
      }
    }
    if (!len) {
      const m = /^[^\s@\/][^\s]*/.exec(rest);
      if (!m) continue;
      len = m[0].length;
    }
    spans.push([k, k + 1 + len]);
    k += len;
  }
  return spans;
}

function hlPaint() {
  const ta = $("prompt"), hl = $("prompt-hl");
  if (!ta || !hl) return;
  const text = ta.value;
  hl.textContent = "";
  let last = 0;
  for (const [from, to] of hlTagSpans(text)) {
    if (from > last) hl.appendChild(document.createTextNode(text.slice(last, from)));
    const span = document.createElement("span");
    span.className = "tagpill";
    // textContent, never innerHTML: this is the operator's own typing and it
    // can contain anything at all (§3).
    span.textContent = text.slice(from, to);
    hl.appendChild(span);
    last = to;
  }
  hl.appendChild(document.createTextNode(text.slice(last)));
  // A trailing newline has no height of its own, so the mirror would come up
  // one line short of the textarea while you are on a fresh empty line.
  if (text.endsWith("\n")) hl.appendChild(document.createTextNode(" "));
  hlSync();
}

/* The mirror follows the textarea's VALUE, whatever changes it.
 *
 * The first version hooked onPromptInput and two named functions. That was
 * wrong, and it broke typing: SIX places set prompt.value directly, and
 * assigning to .value fires no input event. insertMention is one of them — so
 * picking a file with @ left the mirror a whole insertion behind the real
 * text, the caret sat against the wrong glyph, and deleting appeared to remove
 * a different character. It looked fine until you used the picker, which is
 * exactly the path the draft never exercised.
 *
 * Hooking those six sites would leave the seventh to be remembered. The setter
 * is the one place every one of them goes through, so it is the only place
 * this can be made true: intercept it on THIS element, keep the native
 * behaviour, and repaint after. Nothing can bypass it, and nothing has to know
 * the mirror exists. */
(function initHighlight() {
  const ta = $("prompt");
  if (!ta) return;

  const proto = Object.getPrototypeOf(ta);
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (desc && desc.get && desc.set) {
    Object.defineProperty(ta, "value", {
      configurable: true,
      enumerable: desc.enumerable,
      get() { return desc.get.call(this); },
      // The assignment happens FIRST and unconditionally, and the repaint
      // cannot take the caller down with it. This setter is on the path of
      // send(), the picker and every other write: a throw from decoration
      // must never stop the thing being decorated.
      set(v) { desc.set.call(this, v); try { hlPaint(); } catch (e) { console.error("[prompit] tag highlight:", e); } },
    });
  }

  // Typing, pasting, undo, drag-and-drop, an IME committing: all of these fire
  // input WITHOUT going through the setter, so both paths are needed.
  ta.addEventListener("input", () => { try { hlPaint(); } catch (e) { console.error("[prompit] tag highlight:", e); } });
  ta.addEventListener("scroll", hlSync);
  // The box grows with the text, so its own resize has to repaint too.
  if (window.ResizeObserver) new ResizeObserver(hlSync).observe(ta);
  hlPaint();
})();

/* --------------------- @ and / tags in a SENT message ----------------------
 *
 * The composer boxes a tag while you type it; this boxes the same tag once the
 * message is on screen, so a file you named reads as the same thing before and
 * after sending.
 *
 * It wraps inlineText rather than editing it. That function is one of exactly
 * TWO places in the app allowed to build an HTML string (§3), and the rule
 * there is: escape FIRST, then re-introduce only what is deliberately markup.
 * This runs on the ALREADY-ESCAPED output, so a tag containing < or & has
 * already become &lt; and &amp; and cannot become an element. The pattern is
 * also anchored to a word start and forbids `&` and `;` inside the tag, so it
 * can never split an entity like &amp; down the middle.
 */
(function tagsInMessages() {
  const orig = window.inlineText;
  if (typeof orig !== "function") return;
  // Runs on escaped HTML: no <, >, " or ' can be present in a tag any more, and
  // & is excluded so an entity is never cut in half.
  const TAG = /(^|\s)([@/][^\s@/&;<>][^\s&;<>]*)/g;
  window.inlineText = function (text) {
    const html = orig(text);
    // Never inside an <span class="inline"> that inlineText has just created:
    // a path in backticks is already marked up as code and does not want a
    // second treatment on top.
    return html.split(/(<span class="inline">[\s\S]*?<\/span>)/).map((part, i) =>
      i % 2 === 1 ? part : part.replace(TAG, '$1<span class="tagpill">$2</span>')
    ).join("");
  };
})();

/* ---------------------- windows move by their title strip ----------------------
 *
 * v12.62 (the operator, 19 October 2026: "Fix this clipping. Better yet, make the popups moveable or draggable rather
 * than static"). Every window (.modal > .sheet) moves by its title strip; a press on a button, a field or a ? there
 * does what it always did. A window stays inside the page across and, in the desktop window, below the title bar,
 * where the desktop app paints its window buttons over the page (html.tb; prompit.css lays an unmoved window out
 * there too). Since v12.64 it may go down past the bottom edge as long as its title strip stays on the page, so a tall
 * one can be moved at all. It is pulled back in when the page or the window's content changes size, and a window that closes
 * forgets where it was, so it opens centred. The offset is the `translate` property, so the rules that centre a
 * window are untouched.
 */
/** The desktop title bar's height: the header row (prompit.css: header{height:52px}). */
const SHEET_BAND = 52;
/** How near an edge a moved window may come. */
const SHEET_EDGE = 8;

/** Where a window of w x h may put its top-left corner, asked for at (x, y), in a page of vw x vh whose top `band`
 *  pixels it may not cover. Across: wholly inside where it fits, centred where it does not. Up and down (v12.64, the
 *  operator: "I can only move them horizontally. I cant adjust them up or down"): never above the band, and down until
 *  only its title strip (`head` px tall) is left on the page. A tall window had 16 px to move in, because it had to stay
 *  wholly inside. Pure. */
function sheetClamp(x, y, w, h, vw, vh, band, head) {
  const fit = (v, lo, hi, from, to, size) => (hi < lo ? Math.round((from + to - size) / 2) : Math.min(hi, Math.max(lo, v)));
  const strip = Math.min(h, Math.max(0, head || 0)) || h;
  return { x: fit(x, SHEET_EDGE, vw - SHEET_EDGE - w, 0, vw, w), y: fit(y, band + SHEET_EDGE, vh - SHEET_EDGE - strip, band, vh, strip) };
}

/** How far down a window its title strip ends, for sheetClamp: from the window's top, so its border counts too. */
function sheetHeadHeight(s) {
  const hd = s.querySelector(":scope > .sheethead");
  return hd ? Math.max(0, hd.getBoundingClientRect().bottom - s.getBoundingClientRect().top) : 0;
}

/** Whether a press on `t` in a window's title strip belongs to a control there, rather than starting a move. */
function sheetPressIsControl(t) {
  return !!(t && t.closest && t.closest("button, a, input, select, textarea, label, .hw, [contenteditable]"));
}

(function movableSheets() {
  const band = () => (document.documentElement.classList.contains("tb") ? SHEET_BAND : 0);
  /** Each moved window's offset from where the stylesheet puts it. */
  const moved = new WeakMap();
  const place = (s, off) => {
    if (off) moved.set(s, off); else moved.delete(s);
    s.style.translate = off && (off.x || off.y) ? off.x + "px " + off.y + "px" : "";
  };
  /** A moved window pulled back inside after the page or its content changed size. */
  const keepIn = (s) => {
    const o = moved.get(s);
    if (!o) return;
    const r = s.getBoundingClientRect();
    const c = sheetClamp(r.left, r.top, r.width, r.height, window.innerWidth, window.innerHeight, band(), sheetHeadHeight(s));
    if (Math.abs(c.x - r.left) > 0.5 || Math.abs(c.y - r.top) > 0.5) place(s, { x: o.x + c.x - r.left, y: o.y + c.y - r.top });
  };
  window.addEventListener("resize", () => { for (const s of document.querySelectorAll(".modal > .sheet")) keepIn(s); });
  const ro = window.ResizeObserver ? new ResizeObserver((es) => { for (const e of es) keepIn(e.target); }) : null;
  for (const m of document.querySelectorAll(".modal")) {
    const own = () => m.querySelectorAll(":scope > .sheet");
    // A window that closes forgets where it was.
    new MutationObserver(() => { if (m.classList.contains("hidden")) for (const s of own()) if (moved.has(s)) place(s, null); })
      .observe(m, { attributes: true, attributeFilter: ["class"] });
    if (ro) for (const s of own()) ro.observe(s);
  }
  document.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !(e.target instanceof Element)) return;
    const head = e.target.closest(".modal > .sheet > .sheethead");
    if (!head || sheetPressIsControl(e.target)) return;
    const s = head.parentElement;
    const r0 = s.getBoundingClientRect(), h0 = sheetHeadHeight(s), o0 = moved.get(s) || { x: 0, y: 0 }, x0 = e.clientX, y0 = e.clientY;
    e.preventDefault();
    try { head.setPointerCapture(e.pointerId); } catch (err) { /* the pointer is already gone */ }
    const move = (ev) => {
      const c = sheetClamp(r0.left + ev.clientX - x0, r0.top + ev.clientY - y0, r0.width, r0.height, window.innerWidth, window.innerHeight, band(), h0);
      place(s, { x: o0.x + c.x - r0.left, y: o0.y + c.y - r0.top });
    };
    const end = () => { head.removeEventListener("pointermove", move); head.removeEventListener("pointerup", end); head.removeEventListener("pointercancel", end); };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", end);
    head.addEventListener("pointercancel", end);
  });
})();

/* v12.74: the desktop shell's question "is the page still there?" (DESKTOP_CONTRACT.md). The operator has seen a blank
   window after PROMPIT was minimised for long, or hung; the cause is not pinned. After a restore the shell asks this
   through ExecuteScript, twice about a second apart: no answer, or `frame` not moving between the two, and it reloads
   the page. Each ask requests one animation frame, which moves `frame` only when the page really draws. Coming back
   into view, the page also nudges one repaint of its own (html.prompit-repaint, two frames). It reads nothing and
   sends nothing. */
(function () {
  let frame = 0;
  window.prompitAlive = function () {
    try { requestAnimationFrame(function () { frame++; }); } catch (e) { /* no frames here */ }
    return { at: Date.now(), frame: frame, visible: document.visibilityState === "visible" };
  };
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") return;
    const root = document.documentElement;
    root.classList.add("prompit-repaint");
    requestAnimationFrame(function () { requestAnimationFrame(function () { root.classList.remove("prompit-repaint"); }); });
  });
})();
