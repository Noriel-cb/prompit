"use strict";
/* --------------------------------- the engine chip ----------------------- */
const PROV_NAME = { local: "llama.cpp", strata: "Pro-Strata", vllm: "vLLM", claude: "Anthropic", gemini: "Gemini" };
/** The subscription CLIs by name (v11.94), for the chip in CLI mode. */
// Antigravity replaced the Gemini CLI shortcut (23 November 2026): a folder that still remembers `gemini` is the Google
// entry, so it is named as Antigravity too.
const CLI_NAME = { claude: "Claude Code", codex: "Codex", agy: "Antigravity", grok: "Grok CLI", gemini: "Antigravity" };

/* PROMPIT's own confirm. Returns a promise so a call site reads exactly like the
   window.confirm() it replaces, minus the browser chrome. `danger` paints the
   accept button red, which the native dialog could never do — "Forget" and
   "Discard" should not look like "OK". */
/* The one-button form. window.alert() draws the browser's own chrome, prefixes
   everything with "127.0.0.1:8000 says", and cannot be styled — which is
   exactly what it looked like. Fire-and-forget, so it drops into the places
   prompitAlert() was used without making those functions async. */
function prompitAlert(body, title) {
  return prompitConfirm(title || "PROMPIT", body, "OK", false, true);
}

/** The text-entry form. Resolves to the string, or null if cancelled — the
 *  same contract window.prompt() had. */
async function prompitPrompt(title, body, initial, okLabel, danger) {
  // v12.69 (B5): the field is filled when the dialog is drawn and read when it is answered (askValue), because a
  // dialog may now wait its turn behind another.
  const field = { initial: initial == null ? "" : String(initial) };
  // Green, as naming is. Issue desk PR 3b: a prompt whose yes deletes, merges or posts says danger true and is red, as
  // v12.53 keeps every such confirm.
  const ok = danger === true ? await prompitConfirm(title, body, okLabel, true, false, field) : await prompitConfirm(title, body, okLabel || "SAVE", false, false, field);
  return ok ? askValue : null;
}

/* v12.69 (B5): one dialog at a time. A second opened over the first took over the same buttons while the first's key
   listener stayed registered, so one Enter answered both; now each waits until the one before it is answered. */
let askQueue = Promise.resolve();
let askValue = "";

function prompitConfirm(title, body, okLabel, danger, alertOnly, withInput) {
  const shown = askQueue.then(() => new Promise((resolve) => {
    const wrap = $("ask-modal"), yes = $("ask-yes"), no = $("ask-no"), inp = $("ask-input");
    $("ask-title").textContent = title;
    // v12.96: a body may be a list of parts, where { em: "..." } is drawn in the theme's green (.ask-em). Text nodes
    // and a span's textContent only, never markup, so a name from a catalog or a folder stays text. { sep: true } is
    // PROMPIT's " · " separator, its dot green (sepNodes).
    const bodyEl = $("ask-body");
    if (Array.isArray(body)) {
      bodyEl.textContent = "";
      for (const part of body) {
        if (part && typeof part === "object" && part.sep === true) bodyEl.append(...sepNodes(["", ""]));
        else if (part && typeof part === "object") {
          const em = document.createElement("span"); em.className = "ask-em"; em.textContent = String(part.em);
          bodyEl.append(em);
        } else bodyEl.append(String(part));
      }
    } else bodyEl.textContent = body;
    yes.textContent = okLabel || "OK";
    yes.className = "btn " + (danger === false ? "primary" : "danger");
    // "cancel" (the desktop app's own update; the operator, 8 December 2026): the red question's two buttons with their colours
    // swapped. The yes is plain and starts focused (the green ring); CANCEL takes the stop colour.
    if (danger === "cancel") yes.className = "btn";
    no.className = danger === "cancel" ? "btn danger" : "btn";
    // An alert has nothing to decline, so it gets one button.
    no.classList.toggle("hidden", !!alertOnly);
    if (withInput) {
      inp.value = typeof withInput === "object" && withInput.initial != null ? String(withInput.initial) : "";
      inp.classList.remove("hidden");
    }
    wrap.classList.remove("hidden");
    const done = (v) => {
      wrap.classList.add("hidden");
      if (withInput) { askValue = inp.value; inp.classList.add("hidden"); }
      yes.onclick = null; no.onclick = null; wrap.onclick = null;
      document.removeEventListener("keydown", onKey, true);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); done(false); }
      // v12.69 (B5): Enter answers with the control that has the focus. It said yes whatever was focused, so Enter on a
      // focused CANCEL confirmed a delete. Where focus starts is said below.
      if (e.key === "Enter") {
        e.preventDefault();
        const a = document.activeElement;
        if (a === no) done(false);
        else if (a === yes || alertOnly || (withInput && a === inp)) done(true);
      }
    };
    yes.onclick = () => done(true);
    no.onclick = () => done(false);
    // clicking the backdrop, not the sheet, cancels
    wrap.onclick = (e) => { if (e.target === wrap) done(false); };
    document.addEventListener("keydown", onKey, true);
    // Focus the button that is actually there. An alert hides Cancel, and
    // focusing a hidden element leaves the keyboard nowhere.
    // Focus what is meant to be acted on: the field when there is one,
    // otherwise the button that is actually visible.
    // v12.69 (B5): a harmless (green) question starts on its OK, so Enter still accepts it; a red one starts on CANCEL,
    // so Enter declines it unless the operator moves to the red button first.
    if (withInput) { inp.focus(); inp.select(); }
    else (alertOnly || danger === false || danger === "cancel" ? yes : no).focus();
  }));
  askQueue = shown.catch(() => {});
  return shown;
}
const kb = (n) => (n >= 1024 ? Math.round(n / 1024) + "k" : String(n));

function syncChip() {
  paintPicks();
  // v12.85 (UI review #1): the state word follows the provider and the mode too (NO ENGINE), not only the engine's status.
  paintEngineChip();
  // v12.85 (UI review #7): and TXT's dot under TYPE, which is the same answer.
  paintTypeDots();
  // In CLI mode the chip reports the terminals, the one thing that mode runs
  // (v11.94). There is no engine to set: each CLI brings its own model.
  const chip = $("engine-chip");
  // In Pipe the engine's state word and its dot are hidden (.ec-pipe): the CLIs bring their own models, so a llama.cpp
  // state there is about nothing on screen. Only hidden: the engine, its polling and STOP ALL are untouched, and the
  // word paintEngineChip wrote above is the current one the moment the mode leaves Pipe.
  if (chip) chip.classList.toggle("ec-pipe", $("mode").value === "cli");
  if ($("mode").value === "cli") {
    $("chip-prov").textContent = "Pipe";
    $("chip-model").textContent = pipeChipName();
    let live = 0;
    for (const r of TERMS.values()) if (!r.meta.exited) live++;
    sepText($("chip-nums"), TERMS.size ? live + " live · " + TERMS.size + "/" + termMax : "no terminals");
    if (chip) { chip.title = "Pipe mode: each terminal runs its CLI, which signs in with its own account, so your subscription pays for the work, not an API key. There are no engine settings here."; chip.classList.remove("ec-local", "ec-none"); }
    return;
  }
  const prov = $("provider").value;
  // v12.85 (UI review #1): with nothing to run text with (no engine chosen, or llama.cpp chosen and llama-server not
  // found) the chip says one state and one action, NO ENGINE · set up, the same in Pep, Pump and Prop; the rest is in its
  // hover. The provider and the numbers are hidden (.ec-none).
  const none = chipNoEngine();
  // v12.32 (draft A): with llama.cpp chosen, the provider and the numbers live in the hover text
  // (and in the ENGINE popover); the chip shows the engine's state and the model. Every other
  // case shows what it showed before, because there it is guidance or the terminals.
  if (chip) chip.classList.toggle("ec-local", isEngineProv(prov) && !none);
  if (chip) chip.classList.toggle("ec-none", none);
  if (chip) chip.title = "Engine settings";
  $("chip-prov").textContent = prov ? (PROV_NAME[prov] || prov) : "no engine";
  sepText($("engine-title"), prov
    // v12.69 (B18): "(local)", never "(cloud)": the cloud providers went, and so did the Other local engine.
    ? "ENGINE · " + (PROV_NAME[prov] || prov) + (isEngineProv(prov) ? " (local)" : "")
    : "ENGINE");
  if (none) {
    // Nothing chosen for this project yet, or llama-server missing. Say so rather than implying llama.
    $("chip-model").textContent = "set up";
    $("chip-nums").textContent = "";
    if (chip) chip.title = noEngineTip();
  } else if (isEngineProv(prov)) {
    // v12.40: while the engine runs, the chip names the model it RUNS, never only the field's pick.
    $("chip-model").textContent = (llama && llama.running && llama.opts && llama.opts.model) || $("mdl").value || "no model";
    // GPU LAYERS is llama.cpp's; Strata's engine places the model itself.
    const strataSlots = prov === "strata" && llama && llama.running && !llama.starting && llama.strata && llama.strata.batchSlots >= 2
      ? " · " + llama.strata.batchSlots + " slots" : "";
    sepText($("chip-nums"), kb(sliderTokens("ctx")) + " ctx · "
      + kb(sliderTokens("maxreply")) + " reply" + (prov === "local" ? " · gpu " + $("ngl").value : "") + strataSlots);
    if (chip) chip.title = "Engine settings · " + PROV_NAME[prov] + " · " + $("chip-nums").textContent;
  }
}

/** The CLI the chip names in Pipe: that of the session on screen (the shown one in Single view, the selected tile in
 *  Multiple view; renderTermStrip keeps it in the folder on screen), read from the line PROMPIT typed into it, the same
 *  termCli the drop on a terminal uses. A session PROMPIT typed nothing known into is a "terminal": a CLI typed there by
 *  hand cannot be known, and its output is not read to guess. With no session on screen, the folder's remembered LAUNCH
 *  pick, then "terminal". It named that pick always, so a second CLI opened in the folder, or one opened another way,
 *  was named after whichever was LAUNCHed last. */
function pipeChipName() {
  const t = AT(), rec = termCur ? TERMS.get(termCur) : null;
  if (rec && (!t || rec.meta.project === t.name)) return CLI_NAME[termCli(rec.meta)] || "terminal";
  const cli = t ? (PREFS.project_prefs[t.name] || {}).cli : "";
  return (cli && CLI_NAME[cli]) || "terminal";
}

/** The --model alias, or "" to let Claude Code use its own setting. */

/* What the LAST request was actually allowed, and what decided it. The slider
   sets a ceiling; the context can quietly override it, and until this was on
   screen the only way to find out was to have a reply cut off. */
let lastReply = { cap: 0, limitedBy: "", requested: 0 };

function syncEffNotes() {
  // ---- CTX: the engine may be running something else entirely ----------
  const ctxNote = $("ctx-eff");
  const running = llama.caps && llama.caps.nCtx > 0 ? llama.caps.nCtx : 0;
  const want = sliderTokens("ctx");
  if (running && running !== want) {
    ctxNote.classList.remove("hidden", "ok");
    noteParts(ctxNote, ["the engine is running ", ["b", running], ", press RESTART to apply ", ["b", want]]);
  } else if (running) {
    ctxNote.classList.remove("hidden");
    ctxNote.classList.add("ok");
    noteParts(ctxNote, ["the engine is running ", ["b", running]]);
  } else {
    ctxNote.classList.add("hidden");
  }
  seeEff(ctxNote);

  // ---- MAX REPLY: a ceiling, not a promise -----------------------------
  const note = $("maxreply-eff");
  if (!lastReply.cap) { note.classList.add("hidden"); seeEff(note); return; }
  note.classList.remove("hidden");
  if (lastReply.limitedBy === "context" || lastReply.limitedBy === "floor") {
    note.classList.remove("ok");
    noteParts(note, ["last request was allowed only ", ["b", lastReply.cap], ", the context was full, so this slider (", ["b", lastReply.requested], ") was not the limit. Press + NEW, or raise CTX and RESTART."]);
  } else {
    note.classList.add("ok");
    noteParts(note, ["last request was allowed ", ["b", lastReply.cap], ", this slider is the limit in force"]);
  }
  seeEff(note);
}

/** v12.69 (U3): an engine note shows two lines and a green "see more"; opened, it stays open until its words change, or
 *  until "see less" (v12.73). */
function seeEff(el) { seeMore(el, () => el.dataset.seeOpen === el.textContent, (open) => { if (open) el.dataset.seeOpen = el.textContent; else delete el.dataset.seeOpen; }); }

/** A note of text runs and bold runs, built with createElement (v11.76).
 *  These carry figures the SERVER sent (the DONE frame's reply cap), and the
 *  page's rule is that nothing from the wire goes through innerHTML, whatever
 *  shape it happens to have today. */
function noteParts(el, parts) {
  el.textContent = "";
  for (const p of parts) {
    if (Array.isArray(p)) { const b = document.createElement("b"); b.textContent = String(p[1]); el.appendChild(b); }
    else el.appendChild(document.createTextNode(p));
  }
}

/** One palette value, read live. For the places that need a concrete colour
 *  string rather than a var() — an SVG attribute set from script, or a library
 *  like xterm that takes colours as data. Reading beats copying: a copy stops
 *  following the palette the moment the palette moves, silently. */
function tok(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Paint the filled part of a range input. CSS alone cannot do it: the track
 *  is a gradient with its stop at var(--p), and only script knows the value.
 *
 *  Takes an element or an id. The id form is kept for the call sites that
 *  already used it. */
/* ------------------------- the token ladders -------------------------
 *
 * CTX and MAX REPLY reach 1,048,576. A linear range input cannot: 1,046,528
 * tokens over a ~200px track is about 5,200 tokens per PIXEL, so the common
 * values are unreachable by dragging and a 1024-step keyboard arrow would need
 * a thousand presses to cross it. Measured in the draft before choosing.
 *
 * So the input carries an INDEX into a ladder of real sizes, one notch each,
 * and the stepper beside it moves in whole 1024 blocks for anything between two
 * notches. An off-ladder value is legal and is held on the element as
 * `dataset.exact`; the slider parks on the nearest notch and the exact number
 * is what the app uses.
 *
 * Never read `.value` on these two directly — it is a position, not a token
 * count. sliderTokens() and setSliderTokens() are the only way in and out, so
 * a future call site cannot get it wrong the way a second copy of the mapping
 * eventually would. */
const TOKEN_LADDERS = {
  ctx: [2048, 4096, 8192, 12288, 16384, 24576, 32768, 40960, 49152, 65536,
        98304, 131072, 196608, 262144, 393216, 524288, 786432, 1048576],
  maxreply: [1024, 2048, 4096, 8192, 12288, 16384, 24576, 32768, 49152, 65536,
             98304, 131072, 196608, 262144, 393216, 524288, 786432, 1048576],
};
// The profile editor's CTX slider is the ENGINE sheet's ladder under another
// id, so the two can never disagree about which notch is which.
TOKEN_LADDERS["prof-ctx"] = TOKEN_LADDERS.ctx;
/** One KV block. Everything here is a whole number of them. */
const TOKEN_STEP = 1024;

function ladderOf(el) { return el && TOKEN_LADDERS[el.id] || null; }

/** The token count a slider is currently set to. */
function sliderTokens(elOrId) {
  const el = typeof elOrId === "string" ? $(elOrId) : elOrId;
  if (!el) return 0;
  const L = ladderOf(el);
  if (!L) return parseInt(el.value, 10) || 0;
  if (el.dataset.exact) return parseInt(el.dataset.exact, 10);
  return L[Math.min(L.length - 1, Math.max(0, parseInt(el.value, 10) || 0))];
}

/** Put a token count on a slider, parking it on the nearest notch. */
function setSliderTokens(elOrId, tok) {
  const el = typeof elOrId === "string" ? $(elOrId) : elOrId;
  if (!el) return;
  const L = ladderOf(el);
  if (!L) { el.value = String(tok); return; }
  const lo = L[0], hi = L[L.length - 1];
  let v = Math.round(Number(tok) / TOKEN_STEP) * TOKEN_STEP;
  if (!Number.isFinite(v)) v = L[0];
  v = Math.min(hi, Math.max(lo, v));
  let best = 0;
  for (let i = 1; i < L.length; i++) if (Math.abs(L[i] - v) < Math.abs(L[best] - v)) best = i;
  el.value = String(best);
  // Only remembered when it is NOT a ladder value, so the common case leaves
  // nothing behind and the slider is the whole truth.
  if (L[best] === v) delete el.dataset.exact; else el.dataset.exact = String(v);
}

/** The stepper beside CTX and MAX REPLY: one KV block, or eight with Shift. */
function stepTokens(id, dir, ev) {
  const el = $(id);
  if (!el) return;
  const L = ladderOf(el);
  const mult = ev && ev.shiftKey ? 8 : 1;
  setSliderTokens(el, sliderTokens(el) + dir * TOKEN_STEP * mult);
  if (L) paintStepper(el);
  // Through the element's own handler, so nothing downstream needs to know a
  // stepper exists: the same path a drag takes.
  if (id === "ctx") onOptsChanged(); else if (id === "prof-ctx") onProfCtx(); else onSampling();
}

/** Grey the end a slider is already sitting on, rather than letting a press
 *  do nothing with no explanation. */
function paintStepper(el) {
  const L = ladderOf(el);
  if (!L) return;
  const v = sliderTokens(el);
  const up = document.querySelector('.step button[data-step="' + el.id + '"][data-dir="1"]');
  const dn = document.querySelector('.step button[data-step="' + el.id + '"][data-dir="-1"]');
  if (up) up.disabled = v >= L[L.length - 1];
  if (dn) dn.disabled = v <= L[0];
}

function sliderFill(elOrId) {
  const el = typeof elOrId === "string" ? $(elOrId) : elOrId;
  if (!el) return;
  const min = Number(el.min || 0), max = Number(el.max || 100), v = Number(el.value);
  el.style.setProperty("--p", (max > min ? ((v - min) / (max - min)) * 100 : 0) + "%");
}

/** Every slider, found by CLASS rather than from a list of four names.
 *
 *  The list was the bug: `#butler-ceil` was never on it, so its track kept the
 *  CSS fallback — `var(--p, 50%)` — and sat half green at every ceiling from
 *  1M to 50M. Nothing reported it because the fallback is a plausible-looking
 *  fill rather than an empty or broken one. A name list has to be updated by
 *  whoever adds the sixth slider, and this is the proof that it does not
 *  happen; the class is already on the element or it would not be a slider. */
function fillAllSliders() { document.querySelectorAll(".slider").forEach(sliderFill); }

function syncSliders() { fillAllSliders(); syncEffNotes(); }

/* One delegated listener for the whole app, so a slider paints while it is
 * dragged whatever else its own oninput does — or if it has none at all.
 *
 * It also clears `dataset.exact`, and that is not housekeeping: on a ladder
 * slider the exact value OVERRIDES the notch, so once the stepper had set one,
 * sliderTokens() went on returning it and every drag reported the same number.
 * The slider looked dead from the first press of ▲ onward.
 *
 * Here rather than in each handler because this is the one place that can tell
 * a DRAG from a programmatic write: `input` fires only for the former.
 * setSliderTokens, the stepper and the two restore paths all assign `.value`
 * directly, which fires nothing, so none of them can clear their own exact
 * value by accident.
 *
 * CAPTURE phase, so it runs before the element's own `oninput` attribute reads
 * the value back. In the bubble phase the handler would already have painted
 * the stale figure. */
document.addEventListener("input", (e) => {
  const t = e.target;
  if (t && t.classList && t.classList.contains("slider")) { delete t.dataset.exact; sliderFill(t); }
}, true);

/* ---------------------------- ENGINE pickers (v11.86) ----------------------------
   PROVIDER and MODEL as styled menus. Presentation only, like the THINKING
   pill: the value lives in the hidden <select>, every reader keeps reading
   it, and a pick dispatches the select's own change event, so one path
   applies it. Built with createElement throughout: model names are file
   names, and a file name never becomes markup (§3). */
const PROV_PICK = {
  "": ["No engine", "Nothing runs in this folder until you pick one."],
  local: ["llama.cpp", "A model on this PC. PROMPIT starts, watches and stops it."],
  strata: ["Pro-Strata", "A model on this PC through Strata's engine (Linux and Windows). PROMPIT starts, watches and stops it."],
  vllm: ["vLLM", "A model folder on this PC through vLLM (Linux). PROMPIT starts, watches and stops it."],
};
/** What a model file says about itself: size in B and compression from its
 *  name, the file size, vision, and the server's VRAM verdict when it has one. */
function modelFacts(m) {
  const out = [];
  const b = /(\d+(?:\.\d+)?)[Bb](?![a-z])/.exec(m.name);
  if (b) out.push([b[1] + "B", ""]);
  const q = /\b(I?Q\d(?:_[A-Z0-9]+)*|BF16|F16|F32)\b/i.exec(m.name);
  if (q) out.push([q[1].toUpperCase(), ""]);
  if (m.size) out.push([(m.size / 1073741824).toFixed(1) + " GB", ""]);
  if (m.mmproj) out.push(["vision", "vis"]);
  if (m.verdict) out.push([m.verdict.fit === "full" ? "fits" : m.verdict.fit === "partial" ? "partial GPU" : "won't fit", "fit-" + m.verdict.fit]);
  return out;
}
function pickItems(which) {
  if (which === "provider") {
    return [...$("provider").options].map((o) => {
      const p = PROV_PICK[o.value] || [o.textContent, ""];
      // A choice this system cannot run (Strata off Linux) is listed, greyed, with why (paintStrataChoice).
      return { value: o.value, title: p[0], sub: o.disabled ? (o.dataset.why || p[1]) : p[1], hint: "", chips: [], off: o.disabled };
    });
  }
  // Next version, vLLM: its model folders by name, never a GGUF; the empty list says what vLLM needs.
  if (isVllmProv()) {
    const names = vllmNames();
    const loadedV = llama && llama.running && !llama.starting && llama.opts && llama.engine === "vllm" ? llama.opts.model : null;
    if (!names.length) return [{ value: "", title: "no model folder", sub: String(vllmList.empty || ""), hint: "", chips: [], off: true }];
    return names.map((n) => ({ value: n, title: n, sub: "", hint: "", chips: n === loadedV ? [["LOADED", "loaded"]] : [] }));
  }
  if (!models.length) {
    const o = $("mdl").options[0];
    return [{ value: "", title: o ? o.textContent : "no models", sub: "Set the models folder with the cog in this sheet.", hint: "", chips: [], off: true }];
  }
  // v12.40: LOADED on the model the engine is running now (not while it is still starting), first after the name, so the
  // button keeps it in view: chips that do not fit are cut at the button's edge, the last first.
  // On the loaded model LOADED takes the place of the fit verdict, which is worked out from the VRAM left free while that
  // very model holds the card, and so says nothing about it; the button then has room for both the name and the facts.
  const loaded = llama && llama.running && !llama.starting && llama.opts ? llama.opts.model : null;
  // v12.53: no sentence under a model (`sub`). It said again what the tags say ("~15.3 GB weights, fits in VRAM" under
  // "15.3 GB" and "fits"); it is the row's hover text now, as it always was the hidden select's.
  return models.map((m) => ({ value: m.name, title: m.name, sub: "", hint: m.verdict ? m.verdict.detail : "",
    chips: m.name === loaded ? [["LOADED", "loaded"]].concat(modelFacts(m).filter((c) => !c[1].startsWith("fit-"))) : modelFacts(m) }));
}
function pickChips(host, chips) {
  for (const [t, cls] of chips) {
    const c = document.createElement("span");
    c.className = "pk-c" + (cls ? " " + cls : "");
    c.textContent = t;
    host.appendChild(c);
  }
}
/** Paint both buttons from their selects. Called from syncChip, which every
 *  change of provider or model already reaches. */
function paintPicks() {
  for (const [which, id] of [["provider", "prov-btn"], ["mdl", "mdl-btn"]]) {
    const btn = $(id), sel = $(which);
    if (!btn || !sel) continue;
    const items = pickItems(which);
    const it = items.find((x) => x.value === sel.value) || items[0];
    btn.textContent = "";
    const tt = document.createElement("span"); tt.className = "pk-t"; tt.textContent = it ? it.title : "";
    btn.appendChild(tt);
    // v12.53: the name first. LOADED stays whole beside it; the other tags share what is left, in a strip of their own
    // that is cut at its edge, the last first. Before, the tags kept their room and the name was cut to "Qwen3....".
    if (it) {
      pickChips(btn, it.chips.filter((c) => c[1] === "loaded"));
      const rest = document.createElement("span"); rest.className = "pk-rest";
      pickChips(rest, it.chips.filter((c) => c[1] !== "loaded"));
      btn.appendChild(rest);
    }
    const car = document.createElement("b"); car.className = "pk-car"; car.textContent = "▾";
    btn.appendChild(car);
    btn.disabled = sel.disabled;
    btn.title = sel.title || "";
  }
}
function closePicks() {
  for (const id of ["prov-menu", "mdl-menu", "pp-menu"]) { const m = $(id); if (m) m.classList.add("hidden"); }
  // The Prop menu under CHAT (2026-11-29) closes with them; its button says so.
  if (typeof btlPickClose === "function") btlPickClose(false);
}
function togglePick(e, which) {
  e.stopPropagation();
  const menu = $(which === "provider" ? "prov-menu" : "mdl-menu"), sel = $(which);
  if (!menu || !sel || sel.disabled) return;
  const wasOpen = !menu.classList.contains("hidden");
  closePicks();
  if (wasOpen) return;
  menu.textContent = "";
  for (const it of pickItems(which)) {
    const row = document.createElement("div");
    row.className = "pickopt" + (it.value === sel.value ? " on" : "") + (it.off ? " off" : "");
    const top = document.createElement("span"); top.className = "pk-top";
    const tt = document.createElement("span"); tt.className = "pk-t"; tt.textContent = it.title;
    top.appendChild(tt);
    const tick = document.createElement("b"); tick.className = "pk-tick"; tick.textContent = it.value === sel.value ? "✓" : "";
    top.appendChild(tick);
    row.appendChild(top);
    // v12.53: the tags on a row of their own, under the name. Beside it they never shrank, so a long file name was left a
    // column a few letters wide and ran down the menu ("Qwen3.8 / -27B- / UD- / Q4_K_M. / gguf").
    if (it.chips.length) { const cr = document.createElement("span"); cr.className = "pk-chips"; pickChips(cr, it.chips); row.appendChild(cr); }
    if (it.hint) row.title = it.hint;
    if (it.sub) { const s = document.createElement("span"); s.className = "pk-s"; s.textContent = it.sub; row.appendChild(s); }
    // Next version: llama.cpp not installed shows how to fetch it, with Download in the item (engDlMenuRow).
    if (which === "provider" && it.value === "local") { engLocalRow = row; engDlMenuRow(row, it.sub); }
    if (!it.off) {
      focusRow(row).onclick = (ev) => {
        ev.stopPropagation();
        closePicks();
        if (sel.value === it.value) return;
        sel.value = it.value;
        sel.dispatchEvent(new Event("change"));
        paintPicks();
      };
    }
    menu.appendChild(row);
  }
  menu.classList.remove("hidden");
  placePick(menu, $(which === "provider" ? "prov-btn" : "mdl-btn"));
  // The download facts again, in the background: the row is redrawn in place if they changed while the menu is open.
  if (which === "provider") {
    const row = engLocalRow, sub = PROV_PICK.local[1];
    refreshEngDl().then(() => { if (row && row === engLocalRow && row.isConnected) engDlMenuRow(row, sub); }).catch(() => {});
  }
}
/** The llama.cpp item of the open PROVIDER menu. */
let engLocalRow = null;
/** While llama.cpp is not installed and a download is offered: the item's line says so and carries Download. Pressing
 *  Download (mouse or keyboard) opens the Download window and never picks the provider: its click stops here. Otherwise
 *  the item reads as it always has. */
function engDlMenuRow(row, sub) {
  const line = engDlMenuLine();
  const s = row.querySelector(".pk-s");
  if (s) s.textContent = line || sub;
  const old = row.querySelector(".edl-menu-btn");
  if (!line) { if (old) old.remove(); return; }
  if (old) return;
  // An icon, an arrow into a tray; its name is said on hover and to a screen reader.
  const btn = uiIconButton("btn sm icb edl-menu-btn", "download", "Download a vetted llama.cpp build from GitHub");
  btn.onclick = (ev) => { ev.stopPropagation(); closePicks(); openEngineDownload().catch(oops); };
  // By keyboard: Tab reaches it, and Enter or Space press it as a button; the row's own key handler leaves a BUTTON alone
  // (prompit_ui_core.js), so the row is not picked.
  const top = row.querySelector(".pk-top");
  top.insertBefore(btn, top.querySelector(".pk-tick"));
}
/** Under the button, as wide as it; above it when the window has more room
 *  there. Kept inside the window, the way the ? explainers are.
 *  `width` (2026-11-29, the Prop menu under CHAT): a menu wider than the control it opens from, never wider than the
 *  window less its margins. Without it, every menu places exactly as before. */
function placePick(menu, btn, width) {
  const a = btn.getBoundingClientRect(), M = 10, GAP = 6;
  const below = window.innerHeight - a.bottom - GAP - M, above = a.top - GAP - M;
  const up = below < 200 && above > below;
  const w = width ? Math.min(width, window.innerWidth - 2 * M) : a.width;
  menu.style.left = Math.max(M, Math.min(a.left, window.innerWidth - w - M)) + "px";
  menu.style.width = w + "px";
  menu.style.maxHeight = Math.max(120, Math.min(320, up ? above : below)) + "px";
  menu.style.top = up ? "" : (a.bottom + GAP) + "px";
  menu.style.bottom = up ? (window.innerHeight - a.top + GAP) + "px" : "";
}
document.addEventListener("click", closePicks);
/** A fixed menu would stay put while the box holding its button scrolled away, so that box's scroll closes it, as does the
 *  page's own. Only that box (2026-12-03): during a run PROMPIT scrolls the chat, a Prop's steps and the shell by itself to
 *  keep the newest line in view (scrollToBottom, pushPropStep, pushShell), and any scroll used to close every menu, so a
 *  menu opened mid-run shut again at once. Each menu sits inside its button's wrapper (.pickwrap, .btl-strip, #promport);
 *  a scroll inside a menu never closes it. */
function closePicksOnScroll(e) {
  const box = e.target instanceof Element ? e.target : null;
  if (box && box.closest(".pickmenu")) return;
  for (const id of ["prov-menu", "mdl-menu", "pp-menu", "btl-pmenu"]) {
    const m = $(id);
    if (!m || m.classList.contains("hidden") || (box && !box.contains(m.parentElement))) continue;
    // The Prop menu closes the way closePicks closes it, so its button says so.
    if (id === "btl-pmenu") { if (typeof btlPickClose === "function") btlPickClose(false); }
    else m.classList.add("hidden");
  }
}
window.addEventListener("scroll", closePicksOnScroll, true);
window.addEventListener("resize", closePicks);

function toggleEngine(ev) {
  if (ev) ev.stopPropagation();
  // CLI mode has no engine (v11.94): the chip only reports the terminals, and
  // its tooltip says why there is nothing to set.
  if ($("mode").value === "cli") { closeEngine(); return; }
  const open = $("engine-panel").classList.contains("hidden");
  $("engine-panel").classList.toggle("hidden", !open);
  $("engine-chip").classList.toggle("open", open);
  if (open) { syncChip(); syncSliders(); seeRefresh($("engine-panel")); engTypeLoadAll(); paintEngineHowSet(); }   // v12.69 (U3): measured now it has a width; v12.85 (#7): every TYPE's dot read again
}
function closeEngine() {
  $("engine-panel").classList.add("hidden");
  $("engine-chip").classList.remove("open");
}
/* Closed by testing the target rather than by stopping propagation inside the
   panel: a stopPropagation there would also kill the document-level handler
   that opens the ? help popovers, leaving every ? in the panel dead. */
document.addEventListener("click", (e) => {
  if ($("engine-panel").classList.contains("hidden")) return;
  if (e.target.closest("#engine-panel") || e.target.closest("#engine-chip")) return;
  closeEngine();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeEngine(); });

/* --------------------------------- the rail ------------------------------ */
/* FILES is gone as a panel of its own: its tree now sits under the project it
   belongs to, inside PROJECTS. selectPanel still accepts "files" so an old
   saved preference does not land on nothing. */
/* "chats" is the stored key of the HISTORY panel and "work" of PROJECTS; the
   keys stay so a saved rail preference keeps meaning what it meant. The
   PROPS panel has no key of its own since v11.40: it is what PROJECTS shows
   while the mode switch is on Prop (propPanelShown). */
const PANEL_TITLE = { chats: "HISTORY", work: "PROJECTS", skills: "SKILLS", library: "LIBRARY", rules: "PROJECT RULES", set: "SETTINGS", deploy: "DEPLOY", guide: "GUIDE", credits: "CREDITS" };
/** PROPS replaces PROJECTS while the switch is on Prop. There was an
 *  exception for a terminal folder (v11.50), because the Terminal provider
 *  made a folder a terminal folder in every mode; since v11.94 the terminals
 *  are CLI mode's, so Prop mode means the same thing for every folder. */
function propPanelShown() {
  return railPanel === "work" && $("mode").value === "butler";
}
/** The PROPS panel's ↻ refresh (v12.36): the roster and the desk, and the open folder's files and
 *  folders. */
function propRefresh() {
  refreshTree();
  renderPropPanel();
  paintPropEngine();
  refreshProps().catch(oops);
}
let railPanel = "work";

/* No remembered copy of the mode or the provider on the way IN.
 *
 * There used to be one of each, and preButlerProvider was only refreshed when
 * the value was not already "local":
 *
 *     if (sel.value !== "local") preButlerProvider = sel.value;
 *
 * So Terminal on a folder, one look at PROPS (captures "claudecode"), then a
 * switch to llama.cpp — which does NOT refresh the capture — and every later
 * PROPS trip restored the stale value on the way out, and persisted it.
 *
 * That took the loop card with it. The card was never hidden; its COLUMN was:
 * restoring "claudecode" hid #chat-col (the provider decided the column until
 * v11.94), and the WORKING card lives inside it. Two reports, one bug.
 *
 * Both are restored from the PROJECT's own stored preference now, which is the
 * single source of truth and cannot go stale against itself. */
/**
 * True for as long as the PROPS panel is OPEN, not merely for the instant
 * the value is assigned.
 *
 * That distinction is the whole bug. This was a momentary latch: set true
 * around `sel.value = "butler"` and cleared on the next line. But the lock
 * stays in force while the panel is up, and `propView()` — every one of the
 * six view buttons in that panel — calls saveProjectPrefs. So pressing one
 * stored the FORCED values as though the operator had chosen them:
 *
 *     before:  provider=claudecode  mode=loop
 *     press one view button:        provider=local  mode=butler
 *     back in PROJECTS:             provider=local  mode=oneshot
 *
 * modeFor coerces a stored "butler" to "oneshot", which is what reset the mode
 * and took the budget card with it. The server's sanitizeProjectPrefs rejects
 * "butler", so DISK stayed correct and only the in-memory copy was poisoned —
 * which is why it looked intermittent and why a reload appeared to fix it.
 *
 * §4.3t recorded this as fixed. It fixed READING the flag; it did not make the
 * flag cover the time the lock is up.
 */
/* The MODE lock is gone (v11.40): Prop is a mode the operator chooses on the
   switch, stored per project like the other two, and the PROPS panel is what
   PROJECTS shows while it is chosen. Only the provider lock below remains. */

/**
 * A Prop run is llama.cpp, always. Not by policy: propTick passes
 * provider "local" outright, and the launcher's network allowlist is loopback
 * only, so there is no seam for anything else to be selected through.
 * Next version: or vLLM, for a folder whose PROVIDER is vLLM (propProvider on the
 * server); every other folder, a Pro-Strata one included, still runs it on llama.cpp.
 * The lock shows that engine, so START here starts what the Prop runs on.
 *
 * The select was still offering the Claude Code terminal and the custom
 * endpoint while in that mode. Neither could ever be what ran, so the control
 * was stating something untrue about the work about to happen. It is locked to
 * llama.cpp and disabled, the same shape as the MODE lock beside it: greyed
 * rather than hidden, so what a task WILL use stays visible.
 *
 * Locked, not merely dimmed, and the previous choice is restored on the way
 * out. The provider is remembered per project (saveProjectPrefs), so writing
 * the forced value would leave the project set to llama.cpp after a visit to
 * the panel, which is a setting changed by looking at something.
 */
let forcingProvider = false;
function lockProviderToLocal(on) {
  const sel = $("provider");
  if (!sel) return;
  if (on) {
    // Held for as long as the switch is on Prop: a save while the lock is
    // up would store llama.cpp as the engine this project runs on, which is a
    // setting changed by choosing a mode. Next version: a pick here is saved by its own request (propPickProvider).
    forcingProvider = true;
    sel.value = engineProviderFor(AT()) === "vllm" ? "vllm" : "local";
    onProvider();
    paintPropProviderLock();
  } else {
    const was = forcingProvider;
    // Unconditionally, for the reason above; and first, so the choices Prop mode greyed are painted as Pep and Pump have them.
    forcingProvider = false;
    if (was) {
      sel.disabled = false;
      sel.title = "";
      for (const o of sel.options) if (o.value === "") o.disabled = false;
      paintStrataChoice();
      sel.value = engineProviderFor(AT());
      onProvider();
    }
  }
}

/** Next version (the operator, 13 November 2026): PROVIDER in Prop mode. A Prop runs on llama.cpp or vLLM, picked here while it is
 *  not working; a Pro-Strata folder's Prop keeps the lock it had (it runs on llama.cpp). The server checks the same and
 *  keeps the stored engine when it refuses (propProviderSave). Called again when a Prop starts or ends a task. */
function paintPropProviderLock() {
  const sel = $("provider"), t = AT();
  if (!sel || !forcingProvider) return;
  for (const o of sel.options) if (o.value === "" || o.value === "strata") { o.disabled = true; o.dataset.why = "A Prop runs on llama.cpp or vLLM."; }
  const strataFolder = !!t && providerFor(t) === "strata";
  const working = !!t && propIsWorking(t.name);
  sel.disabled = strataFolder || working;
  sel.title = strataFolder ? "A Pro-Strata folder's Prop runs on llama.cpp and keeps it. A folder's PROVIDER is picked in Pep or Pump, before a Prop is made there."
    : working ? "This Prop is working: change its engine once its task has ended."
    : "The engine this Prop's tasks run on, llama.cpp or vLLM. Changing it keeps the queue and schedules, and starts or stops nothing.";
}

/** Next version: a PROVIDER picked in Prop mode, saved by itself so the server's answer is read: refused, the select goes
 *  back to the stored engine and the reason is said. Nothing is started or stopped. */
async function propPickProvider(next) {
  const t = AT();
  if (!t) return;
  const r = await post("/api/prefs", { project: t.name, prefs: { provider: next } }).catch(() => null);
  const why = !r || !r.ok ? "could not save the engine" : (r.data && r.data.refused) || "";
  if (why) {
    $("provider").value = engineProviderFor(t) === "vllm" ? "vllm" : "local";
    onProvider();
    prompitAlert(why);
    return;
  }
  PREFS.project_prefs[t.name] = Object.assign(PREFS.project_prefs[t.name] || {}, { provider: next });
  onProvider();
  setStatus(t, "This Prop's tasks run on " + ENGINE_WORD[provKind(next)] + " from its next task. Nothing was started or stopped.", false);
}

function selectPanel(which) {
  if (which === "files" || which === "butler") which = "work";   // old stored keys
  if (!PANEL_TITLE[which]) which = "work";
  // v12.96: leaving LIBRARY with a downloaded library not yet sealed asks to seal it first (prompit_ui_workspace.js).
  if (railPanel === "library" && which !== "library") libLeaving().catch(oops);
  railPanel = which;
  const propPanel = propPanelShown();
  for (const b of document.querySelectorAll(".rail .ri")) b.classList.toggle("on", b.dataset.p === which);
  for (const key of Object.keys(PANEL_TITLE)) $("panel-" + key).classList.toggle("hidden", key !== which || (key === "work" && propPanel));
  // PROPS is PROJECTS in Prop mode (v11.40): same rail button, the
  // Props' own panel, and the header names it.
  // `panel-butler`: the panel's id is the stored panel key, which kept its word in the v12.65 rename.
  $("panel-butler").classList.toggle("hidden", !propPanel);
  $("ctx-title").textContent = propPanel ? "PROPS" : PANEL_TITLE[which];
  placeTree();
  if (propPanel) { renderPropPanel(); paintPropEngine(); refreshProps().catch(() => {}); }
  // Rollback points are read when the panel holding them is opened, NOT from
  // loadTree: the tree refreshes on every FILE_WRITTEN, which would have made
  // this one API call per file the model writes. Next version: that panel is HISTORY (PROJECTS keeps the outbox).
  if (which === "work" && !propPanel) loadOutbox(AT()).catch(() => {});
  if (which === "chats") loadSnaps(AT()).catch(() => {});
  if (which === "deploy") loadDeploy().catch(oops);
  if (which === "library") loadLibrary().catch(oops);
  const acts = $("ctx-actions");
  acts.innerHTML = "";
  const oldHelp = $("ctx-help");
  if (oldHelp) oldHelp.remove();
  // v12.46: a panel's own explainer rides the header beside the title, as PROPS's does below. The panel keeps the source
  // (hidden, .hw[data-head]) so its words stay index.html's markup; a fresh copy each time, folded on its first open.
  if (!propPanel) {
    const src = $("panel-" + which).querySelector(".hw[data-head]");
    if (src) { const hw = src.cloneNode(true); hw.removeAttribute("data-head"); hw.id = "ctx-help"; $("ctx-title").after(hw); }
  }
  if (propPanel) {
    // The explainer that was a section of its own (v11.40): it rides the
    // header now, BESIDE THE TITLE (not beside refresh), in the app's
    // standard .hw/.q/.pop shape, built with createElement so nothing here is
    // markup from a string.
    const hw = document.createElement("span"); hw.className = "hw"; hw.id = "ctx-help";
    const q = document.createElement("button"); q.className = "q"; q.textContent = "?"; q.title = "What a Prop is"; q.onclick = toggleHelp;
    const pop = document.createElement("span"); pop.className = "pop";
    const h = document.createElement("h4"); h.textContent = "WHAT A PROP IS"; pop.appendChild(h);
    for (const line of [
      "A Prop is a dedicated project folder with its own task queue. It works through tasks one at a time, even while you are away, and stays idle when the queue is empty.",
      "Every task runs inside the same sandbox as Pump mode and uses only your local AI engine, so files stay private on your computer.",
      "ROSTER lists your Props and lets you create new ones with NEW PROP. FILES shows the folders they manage and the files inside the open folder. Prop folders appear only in Prop mode, not in Pep or Pump.",
    ]) { const p = document.createElement("p"); p.textContent = line; pop.appendChild(p); }
    hw.appendChild(q); hw.appendChild(pop); $("ctx-title").after(hw);
    // The same refresh PROJECTS has: the roster and the desk re-read from the server, and (v12.36) the files
    // and folders too. It re-read only the roster before: a Prop's own FILE_WRITTEN events are not drawn
    // (a headless run belongs to no tab), so files it wrote showed only after a switch of mode.
    const b = document.createElement("button");
    b.className = "linkbtn"; b.textContent = "↻ refresh";
    b.onclick = propRefresh;
    acts.appendChild(b);
  } else if (which === "work") {
    // refresh belonged to the FILES panel; the tree came with it.
    const b = document.createElement("button");
    b.className = "linkbtn"; b.textContent = "↻ refresh"; b.onclick = refreshTree;
    acts.appendChild(b);
  } else if (which === "library") {
    // Library files are added in Explorer, outside the page (v11.91): refresh
    // reads the shelf folder again once they are in.
    const b = document.createElement("button");
    b.className = "linkbtn"; b.textContent = "↻ refresh"; b.title = "Read the shelf folder again";
    b.onclick = () => loadLibrary().catch(oops);
    acts.appendChild(b);
  } else if (which === "rules") {
    const t = AT();
    const s = document.createElement("span");
    s.className = "sub"; s.textContent = t ? "PROMPIT.md" : "";
    acts.appendChild(s);
    // v12.46: the copy button sat alone on a row of the panel; it belongs beside the file it copies.
    acts.appendChild(makeCopyButton("turncopy rulescopy", "Copy the project rules", () => $("rules").value, () => selectText($("rules"))));
  } else if (which === "chats") {
    const s = document.createElement("span");
    s.className = "sub"; s.id = "chat-count";
    acts.appendChild(s);
    syncChatCount();
  }
  // The boxes were display:none a moment ago, so scrollHeight measured 0 and
  // they came back one line tall.
  if (which === "rules") { growRules(); if (typeof syncDoneWhen === "function") syncDoneWhen(); }
  // GUIDE takes over the content area exactly the way CREDITS does, and for
  // the same reason: documentation in a 225px column is unreadable.
  document.querySelector("main").classList.toggle("guidemode", which === "guide");
  if (which === "guide") renderGuideView();
  if (which === "set") refreshSetPanel();
  if (which === "skills") refreshSkills().catch(oops);
  // CREDITS takes over the content area instead of living in the 225px column.
  // The class goes on <main>, which owns the columns, so the view inherits the
  // layout rather than floating over it at guessed coordinates. The rail stays
  // visible and is how you leave.
  document.querySelector("main").classList.toggle("creditsmode", which === "credits");
  if (which === "credits") refreshCredits().catch(oops);
  // Asked for fresh each time: a chat can be archived by this tab, or the file
  // can change under a second window, and a stale list is a list that offers to
  // open something that is not there.
  if (which === "chats") refreshChats().catch(oops);   // v12.75 (review g6): async, so a throw was an unhandled rejection
  if (which === "work") refreshReopen().catch(() => {});
  // Last, and after growRules: collapsing the column zeroes its width, and a
  // textarea measured at zero width reports the scrollHeight of text wrapped
  // one character per line. Applying is not a decision, so it does not write
  // back to the map.
  setLeftPanel(panelShown.has(which) ? panelShown.get(which) : true, false);
  saveUiPrefs({ rail: which });
}

/* ---------------------------- guide ----------------------------

   Documentation that ships with the app. Entries are data here, rendered with
   createElement/textContent only; body text is paragraphs split on blank
   lines, with single newlines kept as line breaks. One entry open at a time —
   the panel is 225px wide and two open walls of text help nobody. */


/* ------------------------------ UPDATES (next version) ------------------------------
 * Step 1, Update from a file: the installed version, and a release package the operator downloaded themselves. The
 * server unpacks and checks it (prompit_update.ts); the page shows what it is and asks once; it is applied the next time
 * PROMPIT starts. Nothing here reaches the network. Text off the disk and off the server goes in by textContent only.
 * The picker is the folder picker's listing (GET /api/fs/list) with only folders and .tar.gz files shown. */
let updState = null, updPicking = false, updDir = "", updParent = null, updEntries = [], updSel = null, updSeq = 0;
/* Updates step 2, Check for updates (prompit_updaterepo.ts): what the server says about the latest full release on GitHub,
 * the daily check, and the press under way ("check" or "download"), if any. */
let updRepo = null, updRepoBusy = "";

async function openUpdates() {
  updPicking = false; updSel = null;
  $("upd-modal").classList.remove("hidden");
  await updRefresh();
}
function closeUpdates() { $("upd-modal").classList.add("hidden"); }
/** Close, from the foot: while picking it goes back to the window instead. */
function updDone() {
  if (updPicking) { updPicking = false; updSel = null; updPaint(); return; }
  closeUpdates();
}

async function updRefresh() {
  updEnginesPaint().catch(() => {});
  const [r] = await Promise.all([post("/api/update/status", {}), updRepoRefresh()]);
  updState = r.ok ? r.data : null;
  updPaint(r.ok ? "" : (r.data.error || "PROMPIT could not say what is installed."));
}

function updPaint(err) {
  const s = updState || {};
  $("upd-installed").textContent = s.version || "?";
  const sub = $("upd-sub");
  if (err) sub.textContent = err;
  else if (s.desktop || !s.available) sub.textContent = s.why || "";
  else sub.textContent = "Checked against this install's key, applied at the next start.";
  // What happened at the last start, then what waits now.
  const st = $("upd-state");
  const lines = [];
  let bad = false;
  // The desktop app's own update: what it came to, read at this start.
  const self = updRepo && updRepo.self;
  if (self) {
    if (self.outcome === "updated") lines.push("Updated from " + self.from + " to " + self.to + ".");
    else { bad = true; lines.push("The update to " + self.to + " was not installed."); }
  }
  const last = s.last;
  if (last) {
    if (last.outcome === "applied") lines.push("Updated from " + last.from + " to " + last.to + " at the last start.");
    else if (last.outcome === "went-back") lines.push("Went back from " + last.from + " to " + last.to + " at the last start.");
    else { bad = true; lines.push((last.outcome === "rolled-back" ? "The update was put back at the last start: " : "The waiting update was not applied: ") + (last.why || "")); }
  }
  if (s.pending) lines.push((s.pending.kind === "back" ? "Going back to PROMPIT " : "PROMPIT ") + s.pending.version
    + " is ready. It is applied the next time PROMPIT starts: close PROMPIT, then start it again.");
  // The desktop app: the checked installer is in Downloads, and the operator runs it (PROMPIT never does). Where its own
  // update could not put it there, the line names where it is.
  const sv = updRepo && (updRepo.saved || updRepo.manual);
  if (sv) lines.push(sv.os === "windows" ? (sv.moved === false ? "Close PROMPIT, then run " + sv.name + " from " + sv.folder + "." : "Close PROMPIT, then run " + sv.name + " from Downloads.")
    : "Close PROMPIT, then run in " + sv.folder + ": sudo apt install ./" + sv.name);
  st.textContent = lines.join("\n");
  st.classList.toggle("err", bad);
  st.classList.toggle("hidden", !lines.length);
  const ok = !!s.available && !err;
  $("upd-pick").classList.toggle("hidden", !updPicking);
  // While an update waits, no new file is picked over it (Cancel first; the server refuses too).
  $("upd-file").classList.toggle("hidden", !ok || updPicking || !!s.pending);
  $("upd-back").classList.toggle("hidden", !ok || updPicking || !s.previous || !!s.pending);
  $("upd-back").textContent = "Go back to " + (s.previous || "the previous version");
  $("upd-cancel").classList.toggle("hidden", !s.pending || updPicking);
  $("upd-close").classList.toggle("hidden", !s.pending || updPicking);
  $("upd-check").classList.toggle("hidden", !updPicking);
  $("upd-check").disabled = !updSel;
  $("upd-done").textContent = updPicking ? "Back" : "Close";
  $("upd-hint").textContent = updPicking ? "Click a folder to open it. Click the .tar.gz to choose it."
    : updRepoBusy === "download" ? "Downloading from GitHub, then checking it…" : updRepoBusy === "check" ? "Asking GitHub…" : "";
  updRepoPaint(!!err);
}

/* ------------------------------ Check for updates (updates step 2) ------------------------------
 * The server's fetch child asks github.com which full release is the latest, and on Download fetches its update package,
 * which then goes through exactly what Update from a file does. Nothing connects before the operator's Allow; the daily
 * check is off until ticked, and is a check only. Everything from the server goes in by textContent. */
async function updRepoRefresh() {
  const r = await post("/api/update/repo/status", {});
  updRepo = r.ok ? r.data : null;
  updDot();
  return updRepo;
}
/** The rail's green dot: only while a newer full release has been found. */
function updDot() { $("upd-dot").classList.toggle("hidden", !(updRepo && updRepo.found)); }

/** The AVAILABLE cell, the Check for updates button, and the daily check's row. */
function updRepoPaint(failed) {
  const g = updRepo;
  const when = g && g.checked ? new Date(g.checked).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  $("upd-avail-v").textContent = !g || !g.checked ? "—" : (g.found ? g.found : "up to date");
  $("upd-avail-when").textContent = when ? " · " + when : "";
  const btn = $("upd-repo");
  btn.classList.toggle("hidden", updPicking || failed || !g);
  // Drawn wherever Update from a file is; disabled, with the same reason, where it is refused.
  const can = !!g && !!g.available && !(updState && updState.pending) && !updRepoBusy && !g.busy;
  btn.disabled = !can;
  btn.title = g && !g.available ? (g.why || "") : (updState && updState.pending) ? "An update is already waiting for the next start." : "";
  btn.textContent = updRepoBusy === "install" ? "Installing…" : updRepoBusy === "download" ? "Downloading…" : updRepoBusy === "check" ? "Checking…"
    // The desktop app's own update (--shell-update): one press and one confirm, until a fallback put it in Downloads.
    : g && g.found && g.installer && g.shell && !g.saved ? "Update to " + g.found
    : g && g.found && g.installer ? (g.saved ? "Show the installer" : "Download installer " + g.found)
    : g && g.found ? "Download " + g.found : "Check for updates";
  // The daily row sits left of the buttons; it steps aside while a check or download runs, for the hint's words.
  $("upd-net").classList.toggle("hidden", updPicking || failed || !g || !!updRepoBusy);
  // Where updates are refused the daily row is hidden: the top line already says why.
  if (g && !g.available) $("upd-net").classList.add("hidden");
  $("upd-net-line").classList.toggle("hidden", updPicking || failed || !g || !g.available);
  if (!g) return;
  const daily = $("upd-daily"), at = $("upd-at");
  daily.checked = !!g.daily;
  if (document.activeElement !== at) at.value = g.at || "00:00";
  daily.disabled = at.disabled = !g.available;
  $("upd-net-line").textContent = g.available
    ? "Connects only to " + (g.hosts || []).join(" and ") + ", when you press it or at the daily check. Nothing else is sent."
    : "";
}

/** The consent notice, before the first connection. Allow is remembered by the server; Cancel connects to nothing. */
async function updRepoConsent() {
  if (updRepo && updRepo.consent) return true;
  const h = (updRepo && updRepo.hosts) || [];
  const yes = await prompitConfirm("CHECK FOR UPDATES?", "Checking for updates connects to " + (h[0] || "") + " and GitHub's download host, "
    + (h[1] || "") + ". GitHub sees this computer's internet address and that PROMPIT asked for its latest release. "
    + "Nothing else is sent: no files, chats, settings or keys.", "ALLOW", false);
  if (!yes) return false;
  const r = await post("/api/update/repo/consent", { allow: true });
  if (!r.ok) { await prompitAlert(r.data.error || "the allow was not saved", "UPDATES"); return false; }
  if (updRepo) updRepo.consent = true;
  return true;
}

/** Check for updates, or Download vX.Y.Z once one was found. A download ends in the same one question as a picked file.
 *  In the desktop app: Download installer vX.Y.Z, then Show the installer, which opens Downloads (DEPLOY's own open). */
async function updRepoPress() {
  if (updRepoBusy || !updRepo) return;
  const found = updRepo.found;
  if (found && updRepo.saved) {
    const o = await post("/api/deploy/open", { what: "downloads" });
    if (!o.ok) await prompitAlert(o.data.error || "Downloads could not be opened", "UPDATES");
    return;
  }
  if (!found && !await updRepoConsent()) return;
  updRepoBusy = found ? "download" : "check";
  updPaint();
  let r;
  try { r = found ? await post("/api/update/repo/download", { version: found }) : await post("/api/update/repo/check", {}); }
  finally { updRepoBusy = ""; }
  if (found) {
    if (!r.ok) { await updRefresh(); await prompitAlert("Not taken: " + (r.data.error || "the download was refused") + "\n\nNothing was changed.", "NOT AN UPDATE"); return; }
    await updRefresh();
    if (r.data.installer && r.data.installer.kept) { await updInstallAsk(found); return; }
    if (r.data.installer) return;
    await updAsk(r.data.staged);
    return;
  }
  await updRefresh();
  if (!r.ok) await prompitAlert((r.data.error || "could not check") + "\n\nNothing was changed.", "COULD NOT CHECK");
}

/** The daily check's box or time changed. Turning it on shows the consent notice first; Cancel leaves it off. */
async function updDailySet() {
  const on = $("upd-daily").checked, at = $("upd-at").value || "00:00";
  if (on && !await updRepoConsent()) { $("upd-daily").checked = false; return; }
  const r = await post("/api/update/repo/daily", { on, at });
  await updRefresh();
  if (!r.ok) await prompitAlert(r.data.error || "the daily check was not saved", "UPDATES");
}

/** At every app open: while a newer full release has been found, the dot and one notice. Got it closes it for this open
 *  only; both stop once the installed version is that one or newer (the server no longer says it). */
async function updFoundAtStart() {
  const g = await updRepoRefresh();
  if (!g || !g.found) return;
  await prompitConfirm("UPDATE AVAILABLE", "PROMPIT " + g.found + " is available. Open UPDATES to get it.", "GOT IT", false, true);
}
/** The server found a newer release (a press, or the daily check while this page is open): the dot, and the window's row. */
function updFoundNow() {
  updRepoRefresh().then(() => { if (!$("upd-modal").classList.contains("hidden")) updPaint(); }).catch(() => {});
}

async function updPick() {
  updPicking = true; updSel = null;
  updPaint();
  await updLoad(updDir || "");
}
async function updUp() {
  if (updParent === null && !updDir) return;
  await updLoad(updParent !== null ? updParent : "");
}
async function updLoad(path) {
  const seq = ++updSeq;
  $("upd-list").textContent = "";
  const r = await api("/api/fs/list?path=" + encodeURIComponent(path || ""));
  if (seq !== updSeq) return;
  if (!r.ok || r.data.error) {
    $("upd-hint").textContent = String(r.data.error || "that folder cannot be listed");
    if (path) await updLoad("");
    return;
  }
  updDir = r.data.path || ""; updParent = r.data.parent; updEntries = r.data.entries || []; updSel = null;
  updRenderList();
}
function updRenderList() {
  $("upd-path").value = updDir || "(drives)";
  $("upd-up").disabled = updParent === null && !updDir;
  const host = $("upd-list"); host.textContent = "";
  let shown = 0;
  for (const e of updEntries) {
    const pkg = !e.isDir && /\.tar\.gz$/i.test(e.name);
    if (!e.isDir && !pkg) continue;
    shown++;
    const row = document.createElement("div");
    row.className = "dirrow " + (e.isDir ? "dir" : "file") + (updSel === e.path ? " sel" : "");
    if (pkg) row.style.cursor = "pointer";
    const ic = document.createElement("span"); ic.textContent = e.isDir ? "▸" : "·";
    const nm = document.createElement("span"); nm.textContent = e.name;
    row.append(ic, nm);
    row.onclick = () => {
      if (e.isDir) { updLoad(e.path).catch(oops); return; }
      updSel = e.path; updRenderList(); $("upd-check").disabled = false;
    };
    host.appendChild(row);
  }
  if (!shown) {
    const none = document.createElement("div");
    none.className = "dirrow"; none.textContent = "No folders or .tar.gz files here.";
    host.appendChild(none);
  }
  $("upd-check").disabled = !updSel;
}

async function updCheckFile() {
  if (!updSel) return;
  const path = updSel;
  $("upd-check").disabled = true;
  $("upd-hint").textContent = "checking " + path + "…";
  const r = await post("/api/update/check", { path });
  updPicking = false; updSel = null;
  if (!r.ok) { await updRefresh(); await prompitAlert("Not taken: " + (r.data.error || "the package was refused") + "\n\nNothing was changed.", "NOT AN UPDATE"); return; }
  await updAsk(r.data.staged);
}

async function updBack() {
  const r = await post("/api/update/back", {});
  if (!r.ok) { await updRefresh(); await prompitAlert("Not taken: " + (r.data.error || "the kept version was refused") + "\n\nNothing was changed.", "CANNOT GO BACK"); return; }
  await updAsk(r.data.staged);
}

/** The one question: what the checked release is, and whether to apply it at the next start. */
async function updAsk(st) {
  const back = st.kind === "back";
  const docs = (st.docs || []).length
    ? "\n\nIts documents (" + st.docs.join(", ") + ") travel with it and are not covered by the signature."
    : "";
  const body = (back
    ? "Go back to PROMPIT " + st.version + ", the version kept before the last update."
    : "PROMPIT " + st.version + " (you have " + ((updState && updState.version) || "?") + ").")
    + "\nSigned by key " + st.fingerprint + ": matches this install's key."
    + "\n" + st.files + " files checked against the signature." + docs
    + (back ? "\n\nGoing back keeps your settings, except ones the newer version added, which return to their defaults if you update again." : "")
    + "\n\nIt is applied the next time PROMPIT starts. " + (back ? "The version you have now is kept in its place." : "The version you have now is kept, so you can go back.");
  // Going back is red: it installs an older version over this one. Applying a checked, newer update is green, like
  // UPDATE: it only waits for the next start, the version now is kept, and Go back or Cancel undoes it.
  const yes = back
    ? await prompitConfirm("GO BACK?", body, "GO BACK", true)
    : await prompitConfirm("APPLY THIS UPDATE?", body, "APPLY AT NEXT START", false);
  const r = yes ? await post("/api/update/confirm", { id: st.id }) : await post("/api/update/cancel", {});
  await updRefresh();
  if (yes && !r.ok) await prompitAlert("Not taken: " + (r.data.error || "it could not be made ready") + "\n\nNothing was changed.", "NOT AN UPDATE");
}

/** The desktop app's own update: one question, in the window Close PROMPIT now asks in, its two buttons' colours swapped
 *  (the operator, 8 December 2026): UPDATE NOW plain with the green focus ring, CANCEL red. Refused while a run or a task is going (the server says which). On yes PROMPIT closes, the installer runs, and PROMPIT opens again. */
async function updInstallAsk(version) {
  const r = await post("/api/update/repo/install", { version });
  if (!r.ok) { await updRefresh(); await prompitAlert(r.data.error || "PROMPIT was not updated", "NOT CLOSED"); return; }
  if (!r.data.needs_yes) return;
  const ends = (r.data.ends || []).map((x) => "• " + x).join("\n");
  const yes = await prompitConfirm("UPDATE TO " + version, "PROMPIT closes, installs " + version + " and opens again."
    + (r.data.os === "linux" ? " Your system asks for the administrator password." : "")
    + (ends ? "\n\nThis ends:\n" + ends : ""), "UPDATE NOW", "cancel");
  if (!yes) return;
  updRepoBusy = "install";
  updPaint();
  let done;
  try { done = await post("/api/update/repo/install", { version, yes: true }); }
  catch (e) { updRepoBusy = ""; updPaint(); throw e; }
  // Closing: the button keeps saying so until the page's connection ends.
  if (done.ok && done.data.closing) return;
  updRepoBusy = "";
  await updRefresh();
  if (!done.ok) { await prompitAlert(done.data.error || "PROMPIT was not updated", "NOT INSTALLED"); return; }
  if (done.data.message) await prompitAlert(done.data.message, "UPDATES");
}

async function updCancel() {
  const r = await post("/api/update/cancel", {});
  await updRefresh();
  if (!r.ok) await prompitAlert(r.data.error || "the waiting update could not be cancelled", "UPDATES");
}

/** Close PROMPIT now, so the next start applies the waiting update: what ends is named, asked once, refused while a run
 *  or a task is going (the server says which). */
async function updCloseNow() {
  const r = await post("/api/update/close", {});
  if (!r.ok) { await prompitAlert(r.data.error || "PROMPIT was not closed", "NOT CLOSED"); return; }
  if (!r.data.needs_yes) return;
  const ends = (r.data.ends || []).map((x) => "• " + x).join("\n");
  const yes = await prompitConfirm("CLOSE PROMPIT NOW?", "This ends:\n" + ends + "\n\nStart PROMPIT again (prompit.bat or prompit.sh) and the update is applied before it opens.", "CLOSE PROMPIT", true);
  if (!yes) return;
  const done = await post("/api/update/close", { yes: true });
  if (!done.ok) { await prompitAlert(done.data.error || "PROMPIT was not closed", "NOT CLOSED"); return; }
  $("upd-sub").textContent = "PROMPIT is closing. Start it again to apply the update.";
}

/* ------------------------------ ENGINE DOWNLOAD (next version) ------------------------------
 * llama.cpp's vetted builds (prompit_engines.ts, prompit_enginecatalog.ts). Download sits inside the llama.cpp item of the
 * PROVIDER menu while llama-server is not installed; pressing it never picks or changes the provider. One window says
 * what will be fetched, from where, how large it is, and which build type; one confirm starts it; the page then follows
 * the download. Installed builds are rows in UPDATES (Use, Remove). Everything from the server goes in by textContent. */
let engDl = null, engDlPick = null, engDlTimer = 0;

/** What the server says about downloads now; kept for the PROVIDER menu, which is drawn without waiting. */
async function refreshEngDl() {
  const r = await post("/api/engines/status", {});
  engDl = r.ok ? r.data : null;
  return engDl;
}
function engMb(n) { return n >= 1e9 ? (n / 1e9).toFixed(2) + " GB" : Math.round(n / 1e6) + " MB"; }
/** The build PROMPIT proposes for this machine, or null when it cannot tell (the operator picks). */
function engDlProposed(s) { return s && s.proposal ? (s.builds || []).find((b) => b.type === s.proposal) || null : null; }

/** The llama.cpp item's line while it is not installed and a download is offered here, or null (the item reads as ever). */
function engDlMenuLine() {
  const s = engDl;
  if (!s || s.refusal || s.folder_error || s.llama_found || llama.available || !(s.builds || []).length) return null;
  const b = engDlProposed(s) || s.builds[0];
  return "Not installed · build " + b.tag + " · " + (s.proposal ? b.words.replace(/ \(.*\)$/, "") + " · " + engMb(b.bytes) : "pick a type") + " · from GitHub";
}

async function openEngineDownload() {
  await refreshEngDl();
  const s = engDl;
  if (!s) { await prompitAlert("PROMPIT could not say which llama.cpp builds it offers.", "DOWNLOAD LLAMA.CPP"); return; }
  const p = engDlProposed(s);
  // A build that is already being fetched keeps its pick.
  engDlPick = s.job && (s.job.phase !== "done" && s.job.phase !== "failed") ? s.job.id : p ? p.id : null;
  $("edl-set").checked = !llama.binary;
  $("edl-modal").classList.remove("hidden");
  engDlPaint();
  engDlFollow();
}
function closeEngDl() {
  $("edl-modal").classList.add("hidden");
  clearTimeout(engDlTimer); engDlTimer = 0;
}

function engDlPaint() {
  const s = engDl || {};
  const running = !!(s.job && s.job.phase !== "done" && s.job.phase !== "failed");
  const builds = s.builds || [];
  const pick = builds.find((b) => b.id === engDlPick) || null;
  const blocked = s.refusal || s.folder_error || "";
  $("edl-sub").textContent = blocked ? blocked
    : "PROMPIT fetches the llama.cpp build it vetted for this release, checks every file against the fingerprints in its signed code, and keeps it in " + (s.folder || "its engines folder") + ". The engine is not started."
      + (s.proposal ? "\nProposed for this machine: " + (engDlProposed(s) || {}).words + " (" + s.proposal_why + ")."
        : "\nPick a type: " + (s.proposal_why || "PROMPIT cannot tell this machine's graphics") + ".");
  const host = $("edl-types");
  host.textContent = "";
  host.classList.toggle("hidden", !!blocked);
  for (const b of builds) {
    const row = document.createElement("div");
    const off = running || !!(b.driver && b.driver.refuse);
    row.className = "pickopt" + (b.id === engDlPick ? " on" : "") + (off && b.id !== engDlPick ? " off" : "");
    const top = document.createElement("span"); top.className = "pk-top";
    const tt = document.createElement("span"); tt.className = "pk-t"; tt.textContent = b.words + " · " + b.tag;
    const sz = document.createElement("span"); sz.className = "mono"; sz.textContent = engMb(b.bytes);
    const tick = document.createElement("b"); tick.className = "pk-tick"; tick.textContent = b.id === engDlPick ? "✓" : "";
    top.append(tt, sz, tick);
    const sub = document.createElement("span"); sub.className = "pk-s";
    sub.textContent = (b.driver && b.driver.refuse ? b.driver.refuse + " " : "") + (b.ran_on ? "Run by us on " + b.ran_on + "." : "Not run by us.")
      + " " + b.files.map((f) => f.name + " (" + engMb(f.size) + ")").join(", ");
    row.append(top, sub);
    if (!off) focusRow(row).onclick = () => { engDlPick = b.id; engDlPaint(); };
    host.appendChild(row);
  }
  const w = pick && pick.driver ? pick.driver.refuse || pick.driver.warn : null;
  $("edl-warn").textContent = w || "";
  $("edl-warn").classList.toggle("hidden", !w);
  $("edl-warn").classList.toggle("err", !!(pick && pick.driver && pick.driver.refuse));
  // The NVIDIA runtime's licence: shown before an NVIDIA build is fetched, in the words of the signed constant.
  $("edl-licence").textContent = pick && pick.type === "nvidia" ? String(s.licence_notice || "") : "";
  $("edl-licence").classList.toggle("hidden", !(pick && pick.type === "nvidia"));
  $("edl-set-row").classList.toggle("hidden", !!blocked || running);
  $("edl-set-words").textContent = llama.binary ? "Make it the engine path (now " + llama.binary + ")" : "Make it the engine path";
  $("edl-consent").textContent = blocked ? "" : "Connects to " + (s.hosts || []).join(" and ") + " for this download only, when you press DOWNLOAD. Nothing else is sent or fetched.";
  // The download's state.
  const j = s.job;
  let line = "";
  if (j && j.id === engDlPick) {
    if (running) line = (j.phase === "fetch" ? "Downloading" : j.phase === "check" ? "Checking" : j.phase === "unpack" ? "Unpacking" : "Installing")
      + (j.archives > 1 ? " part " + (j.archive + 1) + " of " + j.archives : "") + " · " + engMb(j.bytes) + " of " + engMb(j.total);
    else if (j.phase === "done") line = "Installed in " + (j.path || "the engines folder") + "." + (j.error ? " " + j.error : j.path_set ? " It is the engine path now." : "");
    else if (j.phase === "failed") line = "Not installed: " + String(j.error || "the download failed").replace(/[.\s]*$/, ".") + " Nothing of it was kept.";
  }
  $("edl-progress").textContent = line;
  $("edl-progress").classList.toggle("err", !!(j && j.id === engDlPick && j.phase === "failed"));
  $("edl-progress").classList.toggle("hidden", !line);
  $("edl-go").classList.toggle("hidden", !!blocked || running);
  $("edl-go").disabled = !pick || !!(pick.driver && pick.driver.refuse);
  $("edl-go").textContent = pick ? "DOWNLOAD " + engMb(pick.bytes) : "DOWNLOAD";
  $("edl-cancel-dl").classList.toggle("hidden", !running);
}

/** While a download runs, ask the server every second how far it is. */
function engDlFollow() {
  clearTimeout(engDlTimer); engDlTimer = 0;
  const s = engDl;
  if (!s || !s.job || s.job.phase === "done" || s.job.phase === "failed") return;
  engDlTimer = setTimeout(async () => {
    engDlTimer = 0;
    if ($("edl-modal").classList.contains("hidden")) return;
    await refreshEngDl();
    engDlPaint();
    if (engDl && engDl.job && (engDl.job.phase === "done" || engDl.job.phase === "failed")) { refreshLlamaAfterEngDl(); return; }
    engDlFollow();
  }, 1000);
}
/** The engine status again after a download, Use or Remove, so PROVIDER and Engine paths show the new path. */
function refreshLlamaAfterEngDl() {
  api("/api/llama/status").then((r) => { if (r.ok) applyLlamaStatus(r.data); }).catch(() => {});
}

async function engDlGo() {
  const s = engDl || {};
  const pick = (s.builds || []).find((b) => b.id === engDlPick);
  if (!pick) return;
  $("edl-go").disabled = true;
  const r = await post("/api/engines/download", { id: pick.id, set_path: $("edl-set").checked });
  if (!r.ok) { await refreshEngDl(); engDlPaint(); await prompitAlert("Not downloaded: " + (r.data.error || "the download was refused"), "DOWNLOAD LLAMA.CPP"); return; }
  await refreshEngDl();
  engDlPaint();
  engDlFollow();
}
async function engDlCancel() {
  const r = await post("/api/engines/cancel", {});
  if (!r.ok) await prompitAlert(r.data.error || "the download could not be cancelled", "DOWNLOAD LLAMA.CPP");
  await refreshEngDl();
  engDlPaint();
  engDlFollow();
}

/** UPDATES: one row per installed llama.cpp build, with the tag this PROMPIT pins, Use and Remove; and the card note. */
async function updEnginesPaint() {
  const s = await refreshEngDl();
  const host = $("upd-engines");
  host.textContent = "";
  const rows = (s && s.installed) || [];
  host.classList.toggle("hidden", !rows.length && !(s && s.mismatch));
  if (!s) return;
  if (rows.length) {
    for (const t of ["LLAMA.CPP", "INSTALLED", "THIS PROMPIT PINS", ""]) { const h = document.createElement("span"); h.className = "upd-hd"; h.textContent = t; host.appendChild(h); }
  }
  for (const x of rows) {
    const nm = document.createElement("span"); nm.className = "upd-nm"; nm.textContent = x.in_use ? "In use" : "Kept";
    const inst = document.createElement("span"); inst.className = "mono"; inst.textContent = x.tag + " · " + x.words.replace(/ \(.*\)$/, "");
    const pin = (s.builds || []).find((b) => b.type === x.type);
    const pinned = document.createElement("span"); pinned.className = "mono"; pinned.textContent = pin ? pin.tag : "not offered";
    const acts = document.createElement("span"); acts.className = "upd-acts";
    if (!x.in_use) { const u = document.createElement("button"); u.className = "btn sm"; u.textContent = "Use"; u.onclick = () => engUse(x).catch(oops); acts.appendChild(u); }
    const rm = document.createElement("button"); rm.className = "btn sm"; rm.textContent = "Remove"; rm.onclick = () => engRemove(x).catch(oops); acts.appendChild(rm);
    host.append(nm, inst, pinned, acts);
  }
  if (s.mismatch) {
    const m = document.createElement("p"); m.className = "hint upd-wide";
    m.textContent = "The graphics here now read as " + s.mismatch.want_words + ", but the llama.cpp build in use is for " + s.mismatch.now_words + ".";
    const go = document.createElement("button"); go.className = "btn sm";
    const want = (s.installed || []).find((x) => x.type === s.mismatch.want);
    go.textContent = want ? "Use that build" : "Download that build";
    go.onclick = () => (want ? engUse(want) : openEngineDownload()).catch(oops);
    m.append(" ", go);
    host.appendChild(m);
  }
}
async function engUse(x) {
  const r = await post("/api/engines/use", { id: x.id });
  if (!r.ok) await prompitAlert("Not used: " + (r.data.error || "the build was refused"), "LLAMA.CPP");
  refreshLlamaAfterEngDl();
  await updEnginesPaint();
}
async function engRemove(x) {
  const yes = await prompitConfirm("REMOVE THIS BUILD?", "llama.cpp " + x.tag + " (" + x.words + ") in " + x.dir + " is deleted."
    + (x.in_use ? "\n\nIt is the engine path now; the path is cleared, and llama.cpp needs another build or a path before it starts." : ""), "REMOVE", true);
  if (!yes) return;
  const r = await post("/api/engines/remove", { id: x.id });
  if (!r.ok) await prompitAlert("Not removed: " + (r.data.error || "the build was refused"), "LLAMA.CPP");
  refreshLlamaAfterEngDl();
  await updEnginesPaint();
}

/** At start (brief 7): if the card read locally no longer matches the build in use, say so once and offer the fix.
 *  Never switches or downloads by itself. */
async function engMismatchAtStart() {
  const s = await refreshEngDl();
  if (!s || !s.mismatch || s.mismatch.told) return;
  await post("/api/engines/mismatch-seen", {});
  const want = (s.installed || []).find((x) => x.type === s.mismatch.want);
  const yes = await prompitConfirm("GRAPHICS CHANGED?", "The graphics here now read as " + s.mismatch.want_words + ", but the llama.cpp build in use is for "
    + s.mismatch.now_words + ".\n\n" + (want ? "The matching build is already installed; using it changes the engine path (it takes effect at the next START)." : "The matching build is not installed. Download shows its size and asks again before anything is fetched."),
    want ? "USE THAT BUILD" : "DOWNLOAD…", false);
  if (!yes) return;
  if (want) await engUse(want); else await openEngineDownload();
}
