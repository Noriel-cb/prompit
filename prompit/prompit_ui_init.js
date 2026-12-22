"use strict";
function refreshSetPanel() {
  $("set-summary").innerHTML = "";
  const b = document.createElement("b");
  b.textContent = llama.binary || "not found";
  const d = document.createElement("div");
  d.style.marginTop = "4px";
  d.textContent = "models: " + (llama.modelsDir || "-");
  $("set-summary").appendChild(b);
  $("set-summary").appendChild(d);
}

/* The REVIEW QUEUE panel and its renderQueue() lived here. Both are gone: the
   proposal queue it served was retired with the review gate (v11.3), and the
   written-files list that briefly replaced it was removed as redundant — the
   transcript names every file as it lands and the tree shows the result, so a
   third place saying the same thing was upkeep without a reader. */

/* ------------------------------ the inspector ---------------------------- */
let inspCollapsed = false;
/** Split view: Shell and Resources drawn as two rows, the folder's own tab on top (rightViewOf, renderRight). One flag for
 *  the page, kept as `right_split`. Review is never split: it shows alone, and this stays on behind it. */
let inspSplit = false;
/** v12.85 (UI review #4): folded only because it started empty, the operator never having folded or unfolded it
 *  themselves. The first thing for it to show (inspShowContent) unfolds it; any other fold or unfold ends this. */
let inspAutoFolded = false;

/** Fold or unfold the Shell and Review pane. `byOperator` (its own buttons, and Reset) saves the choice, which every later
 *  start keeps. v12.85 (UI review #4): an unfold PROMPIT makes by itself (the engine starting, a file opened, the first
 *  shell line) shows what is there without being kept as the operator's choice. */
function collapseInspector(on, byOperator) {
  inspAutoFolded = false;
  inspCollapsed = !!on;
  $("insp").classList.toggle("collapsed", inspCollapsed);
  for (const el of $("insphead").children) el.classList.toggle("hidden", inspCollapsed);
  $("pane-shell").style.display = inspCollapsed ? "none" : "";
  $("pane-res").style.display = inspCollapsed ? "none" : "";
  $("pane-files").style.display = inspCollapsed ? "none" : "";
  // No leftover rail: .c3.collapsed is zero width, so a button parked inside it
  // would be invisible. The way back is the chevron on the counts row instead.
  $("seam-r").style.display = inspCollapsed ? "none" : "";
  $("chat-open-r").classList.toggle("hidden", !inspCollapsed);
  $("term-open-r").classList.toggle("hidden", !inspCollapsed);
  if (!inspCollapsed) renderRight();
  if (typeof termRelayout === "function") termRelayout();
  if (byOperator) saveUiPrefs({ insp_collapsed: inspCollapsed });
}

/** v12.85 (UI review #4): something for the pane to show (a shell line, a file, Preview): unfold it if it is folded only
 *  because it started empty. A fold the operator chose stays. Not in Promport, which has no right panel of its own. */
function inspShowContent() {
  if (!inspAutoFolded || document.querySelector("main.promport")) return;
  collapseInspector(false);
}

/** Stream-privacy blur per panel ("left" | "mid" | "right"): blurs everything below that panel's header while keeping
 *  the header sharp and the panel interactive. Driven by data-blur-{l,m,r} on <html> so serveIndex can write saved
 *  state from the first byte (zero flash on reload), with an identical eye/slashed-eye button on all three headers. */
const PANEL_BLUR = {
  left:  { attr: "data-blur-l", pref: "blur_left",  label: "left panel",   ids: ["blur-l"] },
  mid:   { attr: "data-blur-m", pref: "blur_mid",   label: "middle panel", ids: ["blur-m", "blur-m-term"] },
  right: { attr: "data-blur-r", pref: "blur_right", label: "right panel",  ids: ["blur-r"] },
};
function paintPanelBlur(side) {
  const cfg = PANEL_BLUR[side];
  if (!cfg) return;
  const on = document.documentElement.hasAttribute(cfg.attr);
  const ic = on ? IC_BLUR_ON : IC_BLUR_OFF;
  const tip = on ? "Unblur " + cfg.label : "Blur " + cfg.label + " (stream privacy)";
  for (const id of cfg.ids) {
    const b = $(id);
    if (!b) continue;
    b.innerHTML = ic;
    b.setAttribute("aria-pressed", on ? "true" : "false");
    b.setAttribute("aria-label", tip);
    b.title = tip;
  }
}
function applyPanelBlur(side, on) {
  const cfg = PANEL_BLUR[side];
  if (!cfg) return;
  if (on) document.documentElement.setAttribute(cfg.attr, "1");
  else document.documentElement.removeAttribute(cfg.attr);
  paintPanelBlur(side);
}
function togglePanelBlur(side) {
  const cfg = PANEL_BLUR[side];
  if (!cfg) return;
  const next = !document.documentElement.hasAttribute(cfg.attr);
  applyPanelBlur(side, next);
  const patch = {}; patch[cfg.pref] = next;
  saveUiPrefs(patch);
}

/* ------------------------------ resizable seams -------------------------- */
/* The left panel stops at 420px (v11.40): wider than that it only squeezed
   the chat column and reflowed the composer, and nothing in it needs more. */
const CTX_MAX_W = 420;
function setPanelWidth(varName, px) { document.documentElement.style.setProperty(varName, px + "px"); }
function dragSeam(seam, varName, min, max, invert, key) {
  seam.addEventListener("mousedown", (e) => {
    e.preventDefault();
    seam.classList.add("drag");
    const startX = e.clientX;
    const start = parseInt(getComputedStyle(document.documentElement).getPropertyValue(varName), 10) || min;
    let last = start;
    const move = (ev) => {
      last = Math.max(min, Math.min(max, start + (invert ? startX - ev.clientX : ev.clientX - startX)));
      setPanelWidth(varName, last);
    };
    const up = () => {
      seam.classList.remove("drag");
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      // Saved on release, not on every pixel of the drag.
      const patch = {}; patch[key] = last;
      saveUiPrefs(patch);
      autoGrow(); growRules(); updateJump();
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
}
function resetPanels() {
  setPanelWidth("--w-ctx", 320);
  setPanelWidth("--w-insp", 470);
  collapseInspector(false, true);
  // Split view is a panel choice too: Reset puts the panel back to one view.
  if (inspSplit) toggleInspSplit();
  // Reset means every panel, not just the one on screen: a panel hidden and
  // then forgotten about is exactly what this button is for.
  panelShown.clear();
  setLeftPanel(true, false);
  saveUiPrefs({ ctx_width: 320, insp_width: 470 });
  autoGrow(); growRules();
}

/* --------------------------- the handoff threshold ------------------------
 * AUTO derives it from the engine's REAL context and MAX REPLY, so the end of
 * a cycle still has room to write. The old fixed default sat 1,536 tokens below
 * the window: by then every reply was capped near the 1,024-token floor and
 * nothing substantial could be written for the last quarter of the cycle.
 *
 * The number is computed on the SERVER and simply displayed here. Two
 * implementations of one formula would eventually disagree, and the operator
 * would have no way to tell which one the run actually used.
 */
let handoffAuto = true;

function toggleHandoffAuto() {
  handoffAuto = !handoffAuto;
  applyHandoffAuto();
  saveProjectPrefs();
}

function applyHandoffAuto() {
  const btn = $("handoff-auto"), box = $("loop-handoff");
  btn.classList.toggle("on", handoffAuto);
  box.readOnly = handoffAuto;
  box.style.opacity = handoffAuto ? "0.7" : "";
  if (handoffAuto && llama.loopHandoffAuto > 0) box.value = groupDigits(llama.loopHandoffAuto);   // F3: grouped like the others
  btn.title = handoffAuto
    ? "PROMPIT is choosing this from the model's real context. Click to set it yourself."
    : "You are setting this yourself. Click to let PROMPIT choose.";
}

/* ------------------------------ the loop budget row ---------------------- */
function toggleBudgets() {
  const hidden = $("budget-row").classList.toggle("hidden");
  saveUiPrefs({ budgets_hidden: hidden });
}

/**
 * Fold the mission card up to a single line.
 *
 * It sits above the conversation, so an unfolded card with a long handoff note
 * was taking ~185px of the chat for the whole run. Folded it keeps the numbers
 * that matter — phase, cycle, time, files — on one row.
 */
let missionFolded = false;
function foldMission(force) {
  missionFolded = force === undefined ? !missionFolded : !!force;
  const bar = $("loop-bar");
  bar.classList.toggle("folded", missionFolded);
  bar.title = missionFolded ? "Click to expand this card" : "Click to collapse this card";
  const tog = $("mission-fold");
  if (tog) {
    tog.replaceChildren(uiIcon(missionFolded ? "chevronDown" : "chevronUp", 12));
    tog.title = missionFolded ? "Expand this card" : "Collapse this card";
    tog.setAttribute("aria-label", tog.title);
  }
  if (force === undefined) saveUiPrefs({ mission_folded: missionFolded });
  paintFoldSummary();
}

/** The card is the toggle, but it CONTAINS controls.
 *
 *  Without this guard, typing a cycle budget, opening the AUTO toggle or
 *  dragging to select the handoff text would all collapse the card underneath
 *  the operator — the click reaches the card whatever it landed on. So anything
 *  that is itself interactive keeps its own click, and only the inert parts of
 *  the card fold it.
 *
 *  A drag that happens to end inside the card is not a click either: selecting
 *  a path out of the handoff note is exactly the case, and it would otherwise
 *  fold the card the moment the mouse came up. */
function missionClick(ev) {
  if (ev.target.closest("input,select,button,label,a,textarea,.hw,.pop")) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed && $("loop-bar").contains(sel.anchorNode)) return;
  foldMission();
}

/** The one line shown when the card is folded. Built from the same numbers the
 *  rings are drawn from, so the two can never disagree. */
function paintFoldSummary() {
  const t = AT(), s = t && t.loop;
  const host = $("loop-foldsum");
  if (!host) return;
  if (!s) { host.textContent = "Pump idle, SEND starts it"; return; }
  const bud = s.budget || { maxMs: 1, maxCycles: 1, maxTokens: 1 };
  host.innerHTML = "";
  const add = (label, value) => {
    const w = document.createElement("span");
    w.textContent = label + " ";
    const b = document.createElement("b");
    b.textContent = value;
    w.appendChild(b);
    host.appendChild(w);
  };
  const phase = document.createElement("span");
  phase.className = "loopphase " + (s.phase === "stopped" ? "off" : "on");
  phase.textContent = LOOP_PHASE_TEXT[s.phase] || s.phase || "";
  host.appendChild(phase);
  add("cycle", (s.cycle || 0) + "/" + bud.maxCycles);
  add("time", fmtDuration(s.elapsedMs) + " / " + fmtDuration(bud.maxMs));
  add("tokens", fmtTokens(s.tokens) + " / " + fmtTokens(bud.maxTokens));
  add("files", String(s.filesWritten || 0));
}

/** The three rings on the mission card. Same numbers as the bars below them —
 *  drawn from one source, so they cannot disagree. */
const RING_C = 106.8;   // 2πr for r = 17
function setRing(id, frac) {
  const el = $(id); if (!el) return;
  const f = Math.max(0, Math.min(1, Number(frac) || 0));
  el.setAttribute("stroke-dashoffset", (RING_C * (1 - f)).toFixed(1));
}

/* SETTINGS' VERSION line (v12.22), from /api/config: the version, the build (the signed file
   list's hash as it was at start), whether the files were checked, Deno and the OS. */
function versionLine(c, asParts) {
  if (!c || !c.version) return "unknown: this server does not report a version";
  const parts = ["PROMPIT " + c.version];
  if (c.build) parts.push("build " + c.build);
  // v12.85 (UI review #9): files that differ from the signature are said on a line of their own (set-signwarn), not here.
  const sig = c.integrity === "ok" ? "signed" + (c.key ? ", key " + String(c.key).slice(0, 9) : "")
    : c.integrity === "bad" ? ""
    : c.integrity === "unsigned" ? "unsigned: nothing checked these files"
    : "not checked";
  if (sig) parts.push(sig);
  if (c.deno) parts.push("Deno " + c.deno);
  if (c.os) parts.push(c.os);
  // With asParts, the items for sepText, so a dot inside the server's words (the OS) stays plain.
  return asParts ? parts : parts.join(" · ");
}

async function init() {
  dragSeam($("seam-l"), "--w-ctx", 220, CTX_MAX_W, false, "ctx_width");
  dragSeam($("seam-r"), "--w-insp", 300, 900, true, "insp_width");
  applyingPrefs = true;
  // Draw the resting face immediately, so the pill is never an empty gap.
  faceApply("idle");
  try { renderTabs(); renderChat(); renderTree(); renderShell(); renderRight(); syncButtons(); onProvider(); onMode(); }
  finally { applyingPrefs = false; }
  // SAMPLING as first drawn (next version): what differs from this when the saved values arrive was changed by the operator.
  const drawn = samplingNow();
  // MODE as first drawn (next version). Until the folders are listed only the operator changes it (the switch, or a Promport
  // floor): no folder is open yet to apply its own. So a different mode then was pressed, and it decides the first folder.
  const modeDrawn = $("mode").value;
  // No token in the URL is NOT an error any more — the cookie from a previous
  // load usually authenticates us. Let the first real request decide.
  let cfg = null;
  try { cfg = await api("/api/config"); }
  catch (e) {
    setNet(false);
    const m = e && e.message ? e.message : String(e);
    prompitAlert(/unauthorized/i.test(m)
      ? "PROMPIT could not authenticate this tab.\n\nOpen the http://127.0.0.1:8000/?t=… URL printed in the server window, or restart prompit.bat."
      : "Could not reach PROMPIT: " + m);
    return;
  }
  // SETTINGS' VERSION line (v12.22): what this window's server runs. Text only.
  { const v = $("set-version"); if (v) sepText(v, versionLine(cfg && cfg.data, true)); }
  // Next version: how much of a chat is kept, the server's own numbers (trimChat). Absent or not numbers: nothing trimmed.
  // A chat read back before this came in is marked now (keepChatAs).
  keepChatAs(cfg && cfg.data && cfg.data.chat_keep);
  { const w = $("set-signwarn"); if (w) w.classList.toggle("hidden", !(cfg && cfg.data && cfg.data.integrity === "bad")); }
  // City Hall's certificate shows the same version, and its seal the same check: kept for the city, which is painted again now.
  if (typeof ppVersion !== "undefined" && cfg && cfg.data) {
    if (typeof cfg.data.version === "string") ppVersion = cfg.data.version;
    ppIntegrity = typeof cfg.data.integrity === "string" ? cfg.data.integrity : "";
    if (typeof ppRefresh === "function") ppRefresh();
  }
  // The / picker lists saved skills by name (v11.39), so they are fetched
  // once here rather than only when the SKILLS panel is opened.
  refreshSkills().catch(() => {});
  // AUD: whether the audio model is set up, which the microphone and TRANSCRIBE are shown by.
  audLoadSettings().catch(() => {});
  // The engine Download (next version): what PROVIDER's llama.cpp item says while it is not installed, and, once, a
  // graphics change since the build in use was set.
  engMismatchAtStart().catch(() => {});
  // Updates step 2: while Check for updates has found a newer full release, the rail's dot and, at every open, one notice.
  updFoundAtStart().catch(() => {});
  // AUD: MIC KEY (Alt+S unless set), held, records from anywhere in the page; letting go, or leaving the window, stops.
  document.addEventListener("keydown", micKeyListener);
  document.addEventListener("keyup", micKeyUpListener);
  addEventListener("blur", micBlurListener);
  connect();

  // Next version: the four answers below do not depend on one another, so all four are asked for now, together, and each is
  // still applied where it was, in the same order, once the one before it is applied. A failure is met where its answer is
  // applied, as before (the catch here only stops it being reported early, or twice).
  const asked = (p) => { p.catch(() => {}); return p; };
  llamaPushed = null;   // an engine status the socket brings from here on is newer than the one asked for below
  const prefsAsked = asked(api("/api/prefs")), statusAsked = asked(api("/api/llama/status"));
  const modelsAsked = asked(api("/api/llama/models"));
  asked(projectsList());   // the open folders: read through projectsList where they are applied, which serves this reading

  /* Everything the operator calibrated last time, before anything is painted
     with a default. This is the whole point of the endpoint: PROMPIT used to
     reset temperature, THINKING and MAX REPLY on every launch. */
  let pr = null, layoutUnsaid = null;
  try {
    pr = await prefsAsked;
    // Next version: an answer that is an HTTP error (api() throws only for 401 and the network) is a failed read too. Taken
    // as "no saved settings" it would save what was held over nothing.
    if (!pr.ok) throw new Error((pr.data && pr.data.error) || "HTTP " + pr.status);
    // next version: anything the operator changed while this was on its way wins over the saved value, and is saved as usual.
    PREFS.ui = Object.assign(pr.data.ui || {}, uiEarly);
    uiEarly = null;
    PREFS.project_prefs = pr.data.project_prefs || {};
    // Next version: what the operator changed for a folder before its saved settings were known goes over them now and is
    // saved, only those fields; a mode a run or a door filed it in is filed again over its saved lists.
    const held = projectEarly;
    projectEarly = null;
    for (const name of Object.keys(held)) {
      const e = held[name];
      if (Object.keys(e.prefs).length) {
        PREFS.project_prefs[name] = Object.assign(PREFS.project_prefs[name] || {}, e.prefs);
        queuePrefs({ project: name, prefs: e.prefs });
      }
      if (e.modes.length) (async () => { for (const m of e.modes) await fileFolderMode(name, m); })().catch(oops);
    }
    PREFS.ui_opts = pr.data.ui_opts || null;
  } catch (e) {
    pr = null;
    uiEarly = null;
    // Next version: the folders' saved settings stay unknown, so nothing is written for a folder until a reload; said plainly.
    heldTold = new Set();
    const shown = AT();
    if (shown) heldTold.add(shown.name);   // told now; a folder shown later is told when it is
    oops(new Error(prefsUnreadNote(e && e.message ? e.message : String(e))));
  }
  // Next version: putting the saved layout back is not reading it. The settings were read and folder settings are saved, so
  // a step that fails here is reported as itself.
  if (pr) {
    applyingPrefs = true;
    try {
      const u = PREFS.ui;
      if (u.ctx_width) setPanelWidth("--w-ctx", Math.min(u.ctx_width, CTX_MAX_W));
      if (u.insp_width) setPanelWidth("--w-insp", u.insp_width);
      // Not restored from the app-wide pref any more: the engine belongs to the
      // project, and applyProjectPrefs sets it the moment one is open. Painting
      // a stale app-wide value here only flashed the wrong pill first.
      onProvider();
      if (u.preview_wide) { $("drawer").classList.add("wide"); const b = $("drawer-wide"); if (b) b.title = "Back to the normal width"; }
      if (u.butler_engine_idle === "stop" || u.butler_engine_idle === "keep") propEngineIdle = u.butler_engine_idle;
      // v12.64: the morning report's time is the server's own setting (it owns the day it last went), read beside the prefs.
      reportLoad().catch(() => {});
      // v12.45: the server already wrote the saved theme into the page; this marks its button and agrees with it.
      applyTheme(u.theme === "neutral" ? "neutral" : "void");
      if (u.right_tab === "files" || u.right_tab === "shell" || u.right_tab === "resources") lastRightTab = u.right_tab;
      if (typeof u.right_split === "boolean") inspSplit = u.right_split;
      applyPanelBlur("left", u.blur_left === true);
      applyPanelBlur("mid", u.blur_mid === true);
      applyPanelBlur("right", u.blur_right === true);
      selectPanel(u.rail || "files");
      if (u.view === "promport") { $("view").value = "promport"; onView(); }
      // v12.85 (UI review #4): the operator's own fold or unfold, kept; with none yet, the pane starts folded while it is
      // empty, and the chat takes the room until there is something for it to show (inspShowContent).
      if (typeof u.insp_collapsed === "boolean") { if (u.insp_collapsed) collapseInspector(true); }
      else {
        const t = AT();
        if (!t || (!t.shell.length && !t.editorRel)) { collapseInspector(true); inspAutoFolded = true; }
      }
      // With no folder open the panel had only Shell to show and nothing here repainted it. Resources needs no folder,
      // and neither does the split view.
      if (!AT() && (lastRightTab === "resources" || inspSplit)) renderRight();
      if (u.budgets_hidden) $("budget-row").classList.add("hidden");
      foldMission(!!u.mission_folded);
      // Next version: the Engine settings group HOW PROMPIT WORKS WITH IT, folded unless the operator opened it.
      foldEngineHow(u.engine_how_open === true);
    } catch (e) {
      // Said on the folder on screen; with none open yet (the usual case at start), on the first folder shown, once.
      const told = new Error("Restoring the saved layout failed: " + (e && e.message ? e.message : String(e)));
      if (AT()) oops(told); else layoutUnsaid = told;
    } finally { applyingPrefs = false; }
  }

  try {
    const st = await statusAsked;
    // The engine as the socket last told it, when it did after the status was asked for: an engine started, stopped or
    // restarted meanwhile is not undone by the older answer. The rest of the answer (SAMPLING) is as asked for.
    applyLlamaStatus(llamaPushed ? { ...st.data, ...llamaPushed } : st.data);
    // next version: a control the operator changed while this was on its way keeps their value; the rest are restored.
    const moved = samplingMoved(drawn, samplingNow());
    const put = (id, v) => { if (!moved.includes(id)) $(id).value = v; };
    if (st.data.sampling) {
      put("temp", st.data.sampling.temperature);
      put("topp", st.data.sampling.top_p);
      put("topk", st.data.sampling.top_k);
      // Absent from a state file written before v11.25: off, like the server.
      put("presence", st.data.sampling.presence_penalty ?? 0);
      put("dry", st.data.sampling.dry_multiplier ?? 0);
      put("think", String(st.data.sampling.reasoning_effort));
      syncEffortPill();
      put("reserve", String(st.data.sampling.write_reserve ?? 0));
      // Absent from a state file written before v11.75: the shipped defaults,
      // which are exactly the behaviour PROMPIT had before they existed.
      put("plancap", String(st.data.sampling.plan_think_cap ?? 0));
      put("renderview", st.data.sampling.auto_view_render ? "1" : "0");
      // CRITICAL PASSES, absent from a state file written before it: 0, like the server (opt-in since 8 December 2026).
      put("critpass", String(st.data.sampling.critical_passes ?? 0));
      // Next version: PEP COMPACT AT, absent from a state file written before it: Auto (0), like the server. `??`, never `||`.
      put("pepcompact", String(st.data.sampling.pep_compact_at ?? 0));
      // Step 5: absent from a state file written before SAMPLING AUTO: on, like the server.
      if (!moved.includes("auto")) samplingAuto = st.data.sampling.sampling_auto !== false;
      applySamplingAuto();
      if (st.data.sampling.max_tokens && !moved.includes("maxreply")) {
        setSliderTokens("maxreply", st.data.sampling.max_tokens);
        $("maxreply-val").textContent = st.data.sampling.max_tokens;
      }
    }
    // From here SAMPLING is sent as it changes; what the operator changed before now is sent once, with the rest restored.
    samplingRestored = true;
    if (moved.length) onSampling().catch(oops);
    await loadModels(modelsAsked);
    /* The sliders as last dialled in, whether or not that configuration was
       ever started. Applied AFTER loadModels so the model select exists, and
       never over a running engine's real settings. */
    if (PREFS.ui_opts && !llama.running && !optsDirty) {
      const o = PREFS.ui_opts;
      applyingPrefs = true; syncingOpts = true;
      try {
        if (o.model) { $("mdl").value = o.model; onModelPick(); }
        if (o.ctx) setSliderTokens("ctx", o.ctx);
        if (o.ngl !== undefined) $("ngl").value = o.ngl;
        if (o.threads) $("thr").value = o.threads;
        $("flash").value = o.flashAttn ? "on" : "off";
        $("mmap").value = o.load || (o.mmap ? "mmap" : "auto");
        $("decoding").value = o.decoding || "plain";
        if (o.mmproj) $("vision").value = o.mmproj;
        // v12.66: and the draft or MTP head file, from the list that decoding offers.
        fillDraft();
        if (o.draft) $("draft").value = o.draft;
        onOptsChanged();
      } finally { syncingOpts = false; applyingPrefs = false; }
    }
    syncSliders(); syncChip();
  } catch (e) {
    // Not left held for good when the status could not be read: what the operator changed is sent as it stands.
    if (!samplingRestored) { samplingRestored = true; if (samplingMoved(drawn, samplingNow()).length) onSampling().catch(oops); }
    oops(e);
  }
  // The open folders through projectsList, as before: it serves the reading asked for above unless something changed
  // since (a folder opened meanwhile) or it failed, and then reads them again.
  // Next version: a folder the operator opened while the page was starting (a RECENT row, New folder) already has its
  // tab and is the one shown. The list makes no second tab for it, and does not take the view from it.
  const r = await projectsList();
  for (const name of r.data.open_projects || []) {
    const meta = (r.data.projects || []).find((p) => p.name === name);
    const had = byName(name);
    if (had && meta && sameRoot(had.root, meta.path)) continue;
    const t = newTab(name, meta ? meta.path : "", meta ? meta.preview_origin : "");
    t.treeDirty = true;
    tabs.set(t.id, t);
  }
  // Only a door the operator used shows a folder before this point; the loop above shows none. That folder is shown again,
  // not another: its own settings (engine, mode, budgets) are applied now that they are in, as the closing activate did.
  const opened = AT();
  const picked = $("mode").value;
  if (opened) activate(opened.id);
  else if (tabs.size) {
    let want = tabs.keys().next().value;
    if (r.data.last_active) for (const [id, t] of tabs) if (t.name === r.data.last_active) want = id;
    // next version: a mode pressed meanwhile is kept. Its folder is shown as a press of the switch shows it now: the one
    // used last if that mode lists it, else the first open one it lists, else the mode's empty page. Otherwise as before.
    if (picked !== modeDrawn) {
      lastByMode[picked] = want;
      scopeToMode(picked);
      if (!AT()) renderTabs();
    } else activate(want);
  } else renderTabs();
  // Next version: saved settings that could not be read are said on the first folder shown, when none was open to say it on.
  const first = AT();
  if (first) heldWrite(first.name);
  // A failure while the saved layout was put back, kept while no folder was open: said now (with no folder, in the console).
  if (layoutUnsaid) oops(layoutUnsaid);
  await refreshReopen();
}
/* --------------------------- the mark watches you ---------------------
   Move the pointer near the mark and its face follows: the eyes track the
   cursor, the brow lifts as you approach, and the head leans a degree or two
   toward it. Past NEAR it settles back and the handler does nothing but one
   distance test.

   Two rules kept this a decoration rather than a liability:
     · it can never move the LAYOUT. Everything is a transform inside the face's
       own box, bounded by the three constants below, so the mark's size, the
       rail's width and the logo's proportions are exactly as they were;
     · it can never cost anything on a busy frame. Pointer moves are coalesced
       to one animation frame, the work is three style writes, and the whole
       thing is skipped for anyone who has asked for reduced motion. */
const MARK_NEAR = 160;      // px: inside this, it notices you
const MARK_EYE = 2.6;       // units the eyes may travel
const MARK_BROW = 2.2;      // units the brow may lift
const MARK_TILT = 2.6;      // degrees the head may lean
let markRaf = 0, markWant = null;
function markLook(e) {
  const svg = document.getElementById("brandmark");
  if (!svg) return;
  const r = svg.getBoundingClientRect();
  if (!r.width) return;
  // The face sits in the middle of the mark, between its brackets (v12.54; in the header it was the right-hand third):
  // the mark's own centre is what watches. Measured on the svg, which no look moves, never on the face that does.
  const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
  const d = Math.hypot(dx, dy);
  const next = d > MARK_NEAR ? null : { dx, dy, d };
  if (!next && !markWant) return;      // already settled: nothing to do
  markWant = next;
  if (!markRaf) markRaf = requestAnimationFrame(markApply);
}
function markApply() {
  markRaf = 0;
  // The look is written to the two EYE groups, not to the group around them.
  // That group carries the blink, and a running CSS animation beats an inline
  // style on the same property — the eyes would simply never move.
  const eyes = document.querySelectorAll("#brandmark .bm-eyeL,#brandmark .bm-eyeR");
  const brow = document.querySelector("#brandmark .bm-brow");
  const face = document.querySelector("#brandmark .bm-face");
  if (!eyes.length || !brow || !face) return;
  if (!markWant) {
    for (const e of eyes) e.style.transform = "";
    brow.style.transform = ""; face.style.transform = ""; return;
  }
  const k = 1 - markWant.d / MARK_NEAR;                  // 0 at the edge, 1 on top of it
  const n = Math.hypot(markWant.dx, markWant.dy) || 1;
  const look = `translate(${(markWant.dx / n * MARK_EYE * k).toFixed(2)}px,${(markWant.dy / n * MARK_EYE * k).toFixed(2)}px)`;
  for (const e of eyes) e.style.transform = look;
  // Curiosity: the brow lifts as you approach, and lifts more from above.
  const up = Math.max(0, -markWant.dy / n);
  brow.style.transform = `translateY(${(-MARK_BROW * k * (0.45 + 0.55 * up)).toFixed(2)}px)`;
  face.style.transform = `rotate(${(markWant.dx / n * MARK_TILT * k).toFixed(2)}deg)`;
}
if (!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) {
  addEventListener("pointermove", markLook, { passive: true });
  addEventListener("pointerleave", () => { markWant = null; if (!markRaf) markRaf = requestAnimationFrame(markApply); });
}



/* ==================== Claude Code terminals ====================
 *
 * A terminal is a real `claude` process on a Windows pseudo console, run by the
 * server through prompit_pty.ts. The bytes on the wire are raw terminal output,
 * so they are handed to xterm.js rather than printed: they carry cursor moves,
 * colour and full-screen redraws that plain text cannot represent.
 *
 * One xterm instance per session, created once. Its element is MOVED between
 * the single view and its tile — xterm cannot be re-opened into a second
 * container, and moving the element keeps scrollback and cursor state intact.
 */

