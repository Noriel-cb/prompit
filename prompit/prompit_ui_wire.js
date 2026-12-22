"use strict";
/* ---------------------------- confirm modal ---------------------------- */
/* ---------------------------- websocket ---------------------------- */
/** v12.94: the machine-wide notices this page has already said, by the name the server gave them (`once`). */
const noticesSaid = new Set();
/** 25 November 2026: the named machine-wide notices that came while no folder was open (a fresh launch connects before it
 *  has reopened one), or while the open folder's saved chat was still being read (a line added then stops it loading),
 *  said in the order they came once it is read. A few at most; each name once. */
const noticesHeld = [];
const NOTICES_HELD_MAX = 8;
function holdNotice(m) {
  if (noticesSaid.has(m.once) || noticesHeld.some((h) => h.once === m.once) || noticesHeld.length >= NOTICES_HELD_MAX) return;
  noticesHeld.push({ text: String(m.payload || ""), err: m.error === true, once: m.once });
}
function sayHeldNotices() {
  const t = AT();
  if (!t || t.chatPending) return;
  while (noticesHeld.length) {
    const h = noticesHeld.shift();
    if (noticesSaid.has(h.once)) continue;
    sysLine(t, h.text, h.err);
    noticesSaid.add(h.once);
  }
}
function setNet(on) {
  // The dot that used to sit beside the wordmark is gone with it. Connection
  // state is NOT lost: the status pill in the header still carries its own dot
  // and the word ONLINE/OFFLINE, which is the same signal, spelled out.
  $("net-text").textContent = on ? "ONLINE" : "OFFLINE";
  $("net-dot2").className = "dot" + (on ? "" : " off");
  // v12.32 (draft A): the pill is the dot while connected and says OFFLINE in red when not.
  const pill = $("net-pill");
  if (pill) { pill.classList.toggle("off", !on); pill.title = on ? "Connected to PROMPIT's server" : "OFFLINE: the page lost its connection to PROMPIT's server"; }
}
/* SEND and HALT are one button in one place. `running` decides which job it is
   doing, so the control never moves and there is never a moment with two
   buttons to choose between. */
const GO_SEND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>';
const GO_STOP = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>';
// v12.75 (review g7 G1b): send() is async and this is a click. A send that threw was an unhandled rejection that said
// nothing; oops writes it where every other page failure goes.
function goPressed() { const t = AT(); if (t && t.running) halt(); else send().catch(oops); }
function syncButtons() {
  const t = AT();
  const running = !!(t && t.running);
  const go = $("go");
  if (!go) return;
  if (go.dataset.mode !== (running ? "stop" : "send")) {
    go.innerHTML = running ? GO_STOP : GO_SEND;
    go.dataset.mode = running ? "stop" : "send";
  }
  go.classList.toggle("stop", running);
  // v12.85 (UI review #2): off with nothing to run text with (chatNoEngine), as it was off with no engine chosen; a run
  // already going keeps its STOP.
  go.disabled = chatNoEngine() && !running;
  go.title = running ? "Stop this run" : "Send";
  go.setAttribute("aria-label", go.title);
}

/* ---------------------------- THINKING pill ----------------------------
   The pill is presentation only: the value lives in the same <select> that
   used to sit in the ENGINE popover, so nothing can drift out of step with it
   and every existing reader of `#think` keeps working. */
/** Next version (the operator's "remove the subtexts for the thinking levels"): each step is its name only. What HIGH
 *  is on a given model (from the server's own numbers in `llama.highThink`) is said once, in the pill's hover; the ?
 *  explainer that said it is gone. The five stored values and what each sends are unchanged. */
const EFFORT_NAMES = { none: "OFF", low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH" };
function effortName(key) {
  return Object.prototype.hasOwnProperty.call(EFFORT_NAMES, key) ? EFFORT_NAMES[key] : EFFORT_NAMES.medium;
}
/** The hover's figure for HIGH on a model with nothing between medium and xhigh, in the server's own numbers, or words
 *  that invent none when the server sent none. */
function effortHighCap() {
  const h = typeof llama !== "undefined" && llama ? llama.highThink : null;
  return h && h.share > 0 && h.tokens > 0
    ? Math.round(h.share * 100) + "% of XHigh's, at most " + Number(h.tokens).toLocaleString("en-US") + " tokens"
    : "less than XHigh's";
}
/** What the engine's last status says about THINKING on this model (effortSays), or null before the first status. */
let effortSaid = null;
/** What the THINKING pill says about the model loaded, from an engine status, in the words its ? explainer used: whether
 *  the model reads the setting, and on vLLM whether the thinking budget is enforced. `warn` is only the warnings, for the
 *  menu's foot line; "" in the ordinary state. Pure. */
function effortSays(st) {
  const reads = !!st.hasReasoningEffort;
  const note = reads ? "This model reads this setting. It applies to your next message."
    : st.caps && st.caps.thinkingSeen
    ? "This model thinks, but it does not seem to read this setting, so it may have no effect. It is still sent; if ignored, it costs nothing."
    : "This model has not shown any thinking yet, so this is dimmed. You can still set it.";
  // Next version, vLLM: the budget goes only with a reasoning parser that lets vLLM end the thinking (vllmBudgetSent).
  const budget = st.running && st.engine === "vllm" && !(st.vllm && st.vllm.budget) ? "The thinking budget is not enforced on this model." : "";
  return {
    tag: reads ? "" : "This model may ignore this.",
    note: budget ? note + " " + budget : note,
    warn: [reads ? "" : note, budget].filter(Boolean).join(" "),
  };
}
/** The pill's hover: its name, what the last status says about this model, and HIGH's cap. Text only (a title). */
function effortHint(said) {
  return ["Thinking.", said ? said.tag : "", said ? said.note : "",
    "On a model with no level of its own between medium and xhigh, High is sent as xhigh with its thinking held to " + effortHighCap() + ", enforced by the engine."]
    .filter(Boolean).join(" ");
}
/** Next version: the words for what a step is sent as, the select's own labels plus llama.cpp's two levels that are no
 *  step of their own. Only these words are ever shown from the server's list. */
const EFFORT_WORDS = { none: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" };
function effortWordName(w) { return Object.prototype.hasOwnProperty.call(EFFORT_WORDS, w) ? EFFORT_WORDS[w] : ""; }
/** The loaded model's steps (next version, the server's effortSteps): what each is sent as and whether the menu offers
 *  it. Null with no list from the engine, or when SEND does not go to the engine: then the menu is as before. */
function effortStepsNow() {
  const s = typeof llama !== "undefined" && llama ? llama.effortSteps : null;
  const p = $("provider");
  return s && typeof s === "object" && llama.running && p && isEngineProv(p.value) && engineIsProv(p.value) ? s : null;
}
/** "Medium → sent as High: this model has no Medium." for a stored step the loaded model lacks, else "". Text only. */
function effortSentNote(key) {
  const s = effortStepsNow(), st = s && Object.prototype.hasOwnProperty.call(s, key) ? s[key] : null;
  if (!st || st.shown !== false) return "";
  const from = effortWordName(key), to = effortWordName(st.word);
  return from && to ? from + " → sent as " + to + ": this model has no " + from + "." : "";
}
function syncEffortPill() {
  const sel = $("think"), lv = $("eff-lv");
  if (!sel || !lv) return;
  lv.textContent = effortName(sel.value);
  const btn = $("eff-btn");
  if (btn) btn.title = effortHint(effortSaid);
  // Next version: what a stored step the loaded model lacks is sent as, first in the hover.
  const sent = effortSentNote(sel.value);
  if (btn && sent) btn.title = "Thinking. " + sent + btn.title.slice("Thinking.".length);
  // Dimmed, never disabled: the same rule the popover followed. Sending the
  // setting to a model that ignores it costs nothing; being unable to set it on
  // a model that needs it costs a whole run.
  if (btn) btn.classList.toggle("dim", $("g-think") ? $("g-think").classList.contains("dim") : false);
}
function toggleEffort(e) {
  e.stopPropagation();
  const menu = $("eff-menu"), sel = $("think");
  if (!menu || !sel) return;
  if (!menu.classList.contains("hidden")) { menu.classList.add("hidden"); return; }
  menu.innerHTML = "";
  // Next version: only the steps the loaded model has, where llama.cpp lists its levels; the stored step is kept either way.
  const steps = effortStepsNow();
  for (const key of ["none", "low", "medium", "high", "xhigh"]) {
    if (steps && steps[key] && steps[key].shown === false) continue;
    const opt = document.createElement("div");
    opt.className = "effopt" + (sel.value === key ? " on" : "");
    const b = document.createElement("b"); b.textContent = effortName(key);
    opt.appendChild(b);
    opt.onclick = (ev) => {
      ev.stopPropagation();
      sel.value = key;
      // The select's own handler is what actually applies it — one path, not two.
      sel.dispatchEvent(new Event("change"));
      syncEffortPill();
      menu.classList.add("hidden");
    };
    menu.appendChild(opt);
  }
  // A hover is never seen on a touch screen (the Deck), so a warning about this model is also the menu's last line; in the
  // ordinary state there is none.
  // Next version: and so is what a stored step the model lacks is sent as, a line of its own.
  const sentNote = effortSentNote(sel.value);
  if (sentNote) {
    const sentFoot = document.createElement("div"); sentFoot.className = "eff-foot";
    sentFoot.textContent = sentNote;
    menu.appendChild(sentFoot);
  }
  if (effortSaid && effortSaid.warn) {
    const foot = document.createElement("div"); foot.className = "eff-foot";
    foot.textContent = effortSaid.warn;
    menu.appendChild(foot);
  }
  menu.classList.remove("hidden");
}
document.addEventListener("click", () => { const m = $("eff-menu"); if (m) m.classList.add("hidden"); });

function connect() {
  try {
    const proto = location.protocol === "https:" ? "wss" : "ws";
        // With no token in hand the handshake carries the SameSite=Strict cookie,
    // which a page on another site can never send — so a drive-by cannot open
    // this socket even though WebSockets are exempt from CORS.
    ws = new WebSocket(proto + "://" + location.host + "/ws" + (AUTH ? "?t=" + encodeURIComponent(AUTH) : ""));
    // v12.69 (B13): a page that already shows terminals asks for the list again. The server sends it unasked only while
    // it has sessions, so after a restart nothing told the page its tabs were gone.
    ws.onopen = () => { setNet(true); wsBackoff = 1000; if (typeof TERMS !== "undefined" && TERMS.size) wsSendTerm({ action: "TERM_LIST" }); };
    // v12.75 (review g7 P6): a page restored in CLI mode asks for the terminal list (applyModeColumns) before this socket is
    // open, and wsSendTerm drops what it cannot send; the handler above asks again only when terminals are already shown.
    // With none yet, the slot count and the reason a terminal is unavailable never arrived. CLI mode asks here too.
    const onopenBase = ws.onopen;
    ws.onopen = (ev) => {
      onopenBase.call(ws, ev);
      const cliMode = typeof $ === "function" && $("mode") && $("mode").value === "cli";
      if (cliMode && !(typeof TERMS !== "undefined" && TERMS.size)) wsSendTerm({ action: "TERM_LIST" });
    };
    ws.onclose = () => {
      setNet(false);
      for (const [, t] of tabs) {
        // v12.69 (B3): a Pump outlives its socket on the server (releaseSessionRuns), so it is not called aborted;
        // the server's RUNS_ACTIVE on reconnect says whether it is still going (applyRunsActive). Calling it aborted
        // let the next Send supersede a run that was still working.
        if (t.running && t.runMode === "loop") {
          if (!t.awaitingRuns) sysLine(t, "connection lost. The Pump keeps running on the server; reconnecting", false);
          t.awaitingRuns = true;
          continue;
        }
        if (t.running) {
          t.running = false;
          const a = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
          if (a) a.streaming = false;
          t.streamIdx = -1;
          sysLine(t, "connection lost. The run was aborted", true);
        }
      }
      renderTabs(); syncButtons();
      if (wsTimer) clearTimeout(wsTimer);
      wsTimer = setTimeout(connect, wsBackoff);
      wsBackoff = Math.min(wsBackoff * 2, 30000);
    };
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
    // v12.38: every push may mean the server's state moved (an OUTBOX row, a Prop, a project), so it
    // starts a new request epoch: a refresh it triggers never joins a GET sent before it (api), and the
    // project list is never reused across it (projectsList).
    ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch (e) { return; } if (api.live) api.live.epoch++; route(m); };
  } catch (e) { setNet(false); }
}

/** v12.69 (B3): on every (re)connect the server names the operator's loops still running. A tab left running across a
 *  dropped socket carries on, or is ended here with the reason: its DONE was lost with the socket.
 *  3 November 2026: the server also answers a HALT that found no run to stop, naming the tab (`haltTab`). That tab alone is
 *  judged, if it still shows a Pump: it is ended, its DONE having been lost, unless its folder's Pump is still running. */
function applyRunsActive(p, haltTab) {
  const live = new Set(Array.isArray(p.loops) ? p.loops : []);
  const halt = typeof haltTab === "string";
  for (const [, t] of tabs) {
    if (halt) {
      if (t.id !== haltTab || !t.running || t.runMode !== "loop") continue;
    } else if (!t.awaitingRuns) continue;
    t.awaitingRuns = false;
    if (!t.running) continue;
    if (live.has(t.name)) {
      sysLine(t, halt ? "HALT did not reach the Pump, which is still running" : "reconnected. The Pump is still running", false);
      continue;
    }
    t.running = false;
    const a = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
    if (a) a.streaming = false;
    t.streamIdx = -1;
    // 3 November 2026: what the lost DONE would have put right on screen. The loop card kept "working" with its cycle
    // and step frozen, the face and the clock kept running, and the files the Pump wrote were not shown.
    t.runEndedAt = Date.now();
    t.faceEnded = true; t.faceHandoff = false;
    if (t.loop && t.loop.phase !== "stopped") t.loop.phase = "stopped";
    t.loopPhase = "stopped";
    setStatus(t, "", false, false);
    if (t === AT()) { renderLoop(t); syncFace(); syncTimeTicker(); }
    loadTree(t).catch(oops);
    sysLine(t, halt ? "HALT: the Pump had already ended, so its last message did not arrive"
      : "reconnected. The Pump ended while the connection was down, so its last message did not arrive", true);
  }
  renderTabs(); syncButtons();
}

/** Which open folder tab(s) receive a LLAMA_LOG line.
 *  - Lines tagged with `m.project` (per-request Strata/vLLM speed, image/video steps) go strictly to that folder's tab.
 *  - Untagged engine lines during startup/loading (`llama.starting`) go to the active tab so START shows load progress.
 *  - Untagged shared-engine output goes to every open tab currently running on the local engine (Pep/Pump tabs and
 *    working Props, both solo and in parallel), keeping idle folders clean.
 *  - When a background Prop is running on the local engine without an open tab, idle folders stay clean.
 *  - When nothing is running on the local engine anywhere, untagged engine lines (e.g. LLAMA SERVER ONLINE, stop/error)
 *    go to the active tab so they are never dropped. */
function llamaLogTargets(m) {
  if (m && typeof m.project === "string" && m.project) {
    for (const [, tab] of tabs) if (tab.name === m.project) return [tab];
    return [];
  }
  const active = AT();
  if (llama && llama.starting) return active ? [active] : [];
  const propOnLocal = (name, tab) => {
    const b = typeof propFor === "function" ? propFor(name) : null;
    if (b && (b.profile || (b.current && b.current.profile))) return true;
    const p = tab
      ? providerFor(tab)
      : (typeof PREFS !== "undefined" && PREFS && PREFS.project_prefs && PREFS.project_prefs[name] && PREFS.project_prefs[name].provider) || "";
    return !p || isEngineProv(p);
  };
  const runningProps = [];
  if (typeof propRunningAll !== "undefined" && Array.isArray(propRunningAll)) {
    for (const name of propRunningAll) if (name && !runningProps.includes(name)) runningProps.push(name);
  }
  if (typeof BTL_LIVE !== "undefined" && BTL_LIVE) {
    for (const name of Object.keys(BTL_LIVE)) {
      if (BTL_LIVE[name] && BTL_LIVE[name].streaming && !runningProps.includes(name)) runningProps.push(name);
    }
  }
  const activeEng = [];
  for (const [, tab] of tabs) {
    if ((tab.running && isEngineProv(providerFor(tab))) || (runningProps.includes(tab.name) && propOnLocal(tab.name, tab))) {
      activeEng.push(tab);
    }
  }
  if (activeEng.length > 0) return activeEng;
  if (runningProps.some((name) => propOnLocal(name, null))) return [];
  return active ? [active] : [];
}

function route(m) {
  // Terminal events are not tied to a tab, so they are handled before the
  // tab-scoped switch below and never fall through to it.
  if (typeof m.event === "string" && m.event.startsWith("TERM_") && routeTerm(m)) return;
  if (m.event === "LLAMA_STATUS") { llamaPushed = m.payload || {}; applyLlamaStatus(llamaPushed); return; }
  if (m.event === "RUNS_ACTIVE") { applyRunsActive(m.payload || {}, m.tab_id); return; }
  if (m.event === "LLAMA_LOG") {
    const targets = typeof llamaLogTargets === "function" ? llamaLogTargets(m) : (AT() ? [AT()] : []);
    // Severity comes from llama.cpp's own level letter. Everything used to be
    // painted red purely because llama.cpp logs to stderr.
    // v12.75: sd-cli's step lines come the same way, marked as the image's. v12.85: or the video's. Next version: vLLM's as vLLM's.
    const line = (m.src === "image" ? "[image] " : m.src === "video" ? "[video] " : m.src === "strata" ? "[strata] " : m.src === "vllm" ? "[vllm] " : "[llama] ") + m.payload;
    for (const t of targets) pushShell(t, line, m.severity === "error", false, m.severity || "info");
    return;
  }
  if (m.event === "LLAMA_CRASH") {
    const p = m.payload || {};
    // Every tab whose run is still going is affected, not just the one being
    // looked at — the PROMPIT line below goes to all of them, and a face that
    // reported trouble only on the active tab disagreed with its own transcript
    // the moment you switched.
    for (const [, t] of tabs) if (t.running) t.faceTrouble = true;
    syncFace();
    // Which of the three things just happened is the SERVER's to say. The
    // browser used to re-derive it from the restart count with its own copy of
    // the back-off formula and its own copy of the cap — and got the one case
    // that matters wrong, announcing "restart 1 in 3s" for a fatal crash PROMPIT
    // had already given up on.
    const n = p.restarts || 0;
    const note = p.fatal
      ? "the engine stopped and will NOT restart: " + p.fatal
      : p.will_restart === false
        ? "crashed " + n + " times in a row, automatic restart is OFF. Check the model and press Start."
        // "in 0s" would be the fallback if the wait ever arrived missing, which
        // reads as a number rather than as an absence. Say the honest thing.
        : "model crashed (exit " + p.code + "), restart " + n
          + (p.delay_ms > 0 ? " in " + Math.round(p.delay_ms / 1000) + "s" : " shortly")
          + ", conversation kept";
    for (const [, t] of tabs) sysLine(t, note, true);
    return;
  }
  // An engine-level notice carries no tab — it is about the MACHINE (AUTO FIT
  // falling back, a feature un-verifying itself), not about one project. It
  // lands in the conversation being looked at; with no project open there is
  // nowhere to say it, and it is dropped rather than queued to surprise later.
  // 25 November 2026: a named one with no folder open, or before the open folder's saved chat is read, is kept for it
  // (sayHeldNotices), not dropped or put ahead of that chat.
  if (m.event === "NOTICE" && !m.tab_id && m.once && (!AT() || AT().chatPending)) { holdNotice(m); return; }
  if (m.event === "NOTICE" && !m.tab_id) {
    const t = AT();
    // v12.94: a notice sent to every page that connects is said once a page, however often its socket reconnects; dropped
    // with no project open, it is not counted as said.
    if (t && !(m.once && noticesSaid.has(m.once))) {
      // 25 November 2026: `error` makes it red (the courier's update at start-up, when it failed).
      sysLine(t, m.payload || "", m.error === true);
      if (m.once) noticesSaid.add(m.once);
    }
    return;
  }
  if (m.event === "BUTLER_STATUS") { applyPropStatus(m); return; }
  // Updates step 2: Check for updates found a newer full release (a press, or the daily check): the rail's dot.
  if (m.event === "UPDATE_FOUND") { updFoundNow(); return; }
  // v12.64: the check before leaving, as each of its legs moves (drawn only while its window is open).
  if (m.event === "READY_CHECK") { readyRender(m.payload || null, !(m.payload && m.payload.finished)); return; }
  // v12.72: the image being made (anyone's). v12.73: shown under IMAGE in the engine settings; IMAGE_DONE went with
  // the IMAGE window.
  if (m.event === "IMAGE_STATUS") { imgOnStatus(m.payload || null); return; }
  // AUD: the transcript being made (anyone's), shown under AUD in the engine settings.
  if (m.event === "AUDIO_STATUS") { audOnStatus(m.payload || null, m.loaded); return; }
  // v12.76: the decision engine's stage (DCN in the engine settings).
  if (m.event === "DECISION_STATUS") { dcnOnStatus(m.payload || null); return; }
  if (m.event === "EMBED_STATUS") { embOnStatus(m.payload || null); return; }
  // A Prop's own progress. It carries `butler` and no tab_id, so without
  // this it is discarded two lines below and NOW shows nothing while a task
  // runs. Only the selected Prop's steps are drawn: another one cannot be
  // working (one at a time), but a frame can still arrive from the run that
  // has just handed over.
  if (m.butler && m.event === "SHELL_OUTPUT") {
    notePropStep(String(m.butler), String(m.payload || ""));
    return;
  }
  // The outbox list follows the disk: a decision (OUTBOX_CHANGED) or a Prop
  // writing a request (FILE_WRITTEN under outbox/) refreshes it when the
  // project is the one on screen. FILE_WRITTEN falls through to its tab.
  if (m.event === "OUTBOX_CHANGED" || (m.event === "FILE_WRITTEN" && /^outbox\//i.test(String(m.rel || "")))) {
    const t0 = AT();
    const proj = m.event === "OUTBOX_CHANGED" ? m.project : (m.butler || (t0 && t0.name));
    if (t0 && proj === t0.name && railPanel === "work") loadOutbox(t0).catch(() => {});
    if (m.event === "OUTBOX_CHANGED") return;
  }
  // A Prop's own stream (v11.38): kept per project and drawn as the live
  // row at the top of TRANSCRIPTS through the chat's own renderer, so the
  // THINKING card, the prose and the action cards arrive as they happen. On
  // DONE the stored transcript takes over and the buffer is dropped once the
  // reload shows the turn. Everything else a Prop run emits is desk-only.
  if (m.butler && m.event === "RUN_STARTED") {
    BTL_LIVE[m.butler] = { content: "", think: "", streaming: true, at: Date.now() };
    delete PROP_SPEED[m.butler];
    if (propViewNow === "chat") renderPropChat();
    return;
  }
  if (m.butler && m.event === "TOKEN") {
    const live = BTL_LIVE[m.butler] || (BTL_LIVE[m.butler] = { content: "", think: "", streaming: true, at: Date.now() });
    if (m.kind === "think") live.think += (m.payload || ""); else { live.content += (m.payload || ""); live.liveTool = null; }
    live.streaming = true;
    renderPropLiveSoon(m.butler);
    return;
  }
  // v12.100: a native tool call still arriving, on the Prop's live row as one action line (liveToolText); null clears it.
  if (m.butler && m.event === "TOOL_DRAFT") {
    if (!m.payload && !BTL_LIVE[m.butler]) return;   // nothing on the row to clear: never open an empty one
    const live = BTL_LIVE[m.butler] || (BTL_LIVE[m.butler] = { content: "", think: "", streaming: true, at: Date.now() });
    live.liveTool = m.payload || null;
    if (m.payload) live.streaming = true;
    renderPropLiveSoon(m.butler);
    return;
  }
  // Next version: a Prop's live speed on vLLM (timed by PROMPIT), kept per Prop and shown in its own PROPS row
  // (notePropSpeed). Pro-Strata's carries no `by` and is not shown there: a Prop on it stays as before.
  if (m.butler && m.event === "SPEED_LIVE") {
    if (notePropSpeed(String(m.butler), m.payload || null)) paintPropSpeeds();
    return;
  }
  if (m.butler && m.event === "DONE") {
    const live = BTL_LIVE[m.butler];
    if (live) { live.streaming = false; live.liveTool = null; renderPropLiveSoon(m.butler); }
    // The turn is stored by now; the reload replaces the live row with it.
    const sel = propCurrent();
    if (sel && sel.project === m.butler) loadPropChat().catch(() => {});
    else delete BTL_LIVE[m.butler];
    return;
  }
  // The live row reads each reply on its own too (v11.99): a new request is a
  // new reply, and a retried step drops only its own fragment.
  // Next version: what became of each block of the reply just run, on its card in the live row (noteActOutcomes).
  if (m.butler && m.event === "ACTION_OUTCOMES") {
    const live = BTL_LIVE[m.butler];
    if (live && noteActOutcomes(live, m.payload)) renderPropLiveSoon(m.butler);
    return;
  }
  if (m.butler && (m.event === "THINK_BUDGET" || m.event === "STREAM_RESET")) {
    const live = BTL_LIVE[m.butler];
    if (live) {
      if (m.event === "THINK_BUDGET") markReplyStart(live);
      else { dropReplyFragment(live); live.liveTool = null; renderPropLiveSoon(m.butler); }
    }
    return;
  }
  // v12.75 (review g7 H4): a Prop run's frames carry tab_id "__butler__" AND `project`, so every kind this list did not name
  // (NOTICE, ERROR, DIGEST, LOOP_HANDOFF, LOOP_DONE...) found no tab by id, was routed by project below to the tab of the
  // same name, and was written into that folder's transcript. An ERROR there set faceTrouble, which nothing in Prop mode
  // clears (no TOKEN, no RUN_STARTED reaches the tab), so the face stayed on trouble for ever. The comment above said
  // "desk-only" and the code did not hold to it: now every frame that names a Prop stays on the desk. What a person should
  // still read goes to the Prop's step trail, where the desk shows its other lines: an error, a notice, a digest that failed,
  // and how a task ended with any finish-line check that failed. (The task record and the audit log hold the rest.)
  if (m.butler && (m.event === "ERROR" || m.event === "NOTICE")) {
    notePropStep(String(m.butler), (m.event === "ERROR" ? "error: " : "notice: ") + String(m.payload || ""));
    return;
  }
  if (m.butler && m.event === "DIGEST") {
    const pl = m.payload || {};
    if (pl.phase === "failed") notePropStep(String(m.butler), "digest of " + (String(pl.name || "").split(/[\\/]/).pop() || "attachment") + " failed, the outline/truncation was used instead");
    return;
  }
  if (m.butler && m.event === "LOOP_DONE") {
    const p = m.payload || {};
    notePropStep(String(m.butler), ["task " + btlStopWords(p.stop_reason), ...(p.cycles ? [p.cycles + " cycle(s), " + (p.iterations || 0) + " step(s)"] : [])]);
    for (const r of (p.done_results || [])) if (!r.pass) notePropStep(String(m.butler), "finish line FAIL: " + r.label + (r.detail ? ", " + r.detail : ""));
    return;
  }
  if (m.butler) return;
  if (!m.tab_id) return;
  let t = tabs.get(m.tab_id);
  if (!t && m.project) {
    // A loop that survived a reload (§4.5l): this page's tabs carry fresh ids,
    // so the run's tab_id matches nothing — route by the PROJECT it names.
    // Explicit identity, not the banned "fall back to the active tab".
    for (const x of tabs.values()) if (x.name === m.project) { t = x; break; }
    // v12.100: and TOOL_DRAFT, which may be the only frame for many minutes while a call streams its file.
    if (t && !t.running && (m.event === "TOKEN" || m.event === "TOOL_DRAFT" || m.event === "LOOP_STATUS" || m.event === "USAGE")) {
      // The page never saw RUN_STARTED — it happened before the reload.
      t.running = true;
      // Only a loop survives its page (v12.69, B3: so a dropped socket keeps it live).
      t.runMode = "loop";
      renderTabs(); syncButtons(); syncTimeTicker();
    }
  }
  if (!t) return;
  const active = t === AT();
  switch (m.event) {
    case "DIGEST": {
      // A sub-call is running material through the model so it fits. The words
      // track the phases honestly: started, produced N tokens, or failed and
      // fell back to the old clipping — never a claim of work that didn't run.
      const pl = m.payload || {};
      const short = String(pl.name || "").split(/[\\/]/).pop() || "attachment";
      if (pl.phase === "start") {
        if (active && t.running) setStatus(t, "digesting " + short + "…", false, true);
      } else if (pl.phase === "done") {
        sysLine(t, "⚯ digested " + short + ", ~" + kfmt(Math.round((pl.chars || 0) / 3)) + " tok → ~" +
          kfmt(Math.round((pl.digest_chars || 0) / 3)) + " tok" + (pl.chunks > 1 ? " (" + pl.chunks + " parts)" : ""));
      } else if (pl.phase === "failed") {
        sysLine(t, "digest of " + short + " failed, the outline/truncation was used instead", true);
      }
      break;
    }
    case "RUN_STARTED":
      t.running = true;
      // What was run here is what this folder is (v11.86).
      fileFolderMode(t.name, m.mode).catch(() => {});
      if (m.mode) t.runMode = m.mode;   // v12.69 (B3)
      // Timed from the moment the request goes out, which is what the operator
      // is actually waiting through — not from the first token.
      t.runStartedAt = Date.now();
      t.runEndedAt = 0;
      t.liveOutTok = 0;
      t.liveDraftChars = 0;
      // v12.100: Unbiased Strata's speed, shown from its first figure in this run (SPEED_LIVE) until the next run.
      t.liveSpeed = null;
      // Every per-run face field, cleared together. A stale `faceTrouble` from
      // the previous run would pin the new one to red for ever.
      t.faceKind = ""; t.faceHandoff = false; t.faceTrouble = false; t.faceEnded = false;
      t.thinkChars = 0; t.thinkCap = 0; t.loopPhase = ""; t.loopIdle = 0; t.loopBarren = 0;
      if (active) syncFace();
      setStatus(t, "sent, waiting for the model…", false, true);
      if (!active) t.hasActivity = true;
      renderTabs(); syncButtons();
      syncTimeTicker(); updateCounters();
      break;
    case "THINK_BUDGET":
      // The server's own figure, per request, because the cap shrinks as the
      // prompt grows. Never re-derived here: one formula, one place.
      t.thinkCap = Number(m.payload && m.payload.think) || 0;
      // A NEW REQUEST STARTS HERE, so the reasoning counter starts here too.
      //
      // This is the bug the operator caught: `thinkChars` used to be read off
      // the streaming message, which in loop mode holds every step of the
      // whole run. That total was then compared against ONE request's
      // allowance, so by the third step the face stuck on "nearly out of room"
      // for the rest of the run while every request still had plenty of space.
      // Comparing a run against a step is meaningless; both sides are now the
      // request in flight.
      t.thinkChars = 0;
      // And nothing has arrived for this request yet, which is what `waiting`
      // reports rather than guessing that files are being read.
      t.faceKind = "";
      // And a new REPLY starts here (v11.99): the chat reads each reply on its
      // own, as the server parsed it, instead of one run-long text.
      {
        const a = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
        if (a && a.role === "assistant") markReplyStart(a);
      }
      if (active) syncFace();
      break;
    case "TOKEN": {
      let a = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
      if (!a || a.role !== "assistant") {
        // No live assistant turn (a reconnect, or a stray token): open one
        // rather than dropping the reply on the floor.
        t.messages.push({ role: "assistant", content: "", think: "", streaming: true, ts: Date.now() });
        t.streamIdx = t.messages.length - 1;
        trimChat(t);   // next version: the page keeps what the server keeps
        a = t.messages[t.streamIdx];
        if (active) chatChanged(t);   // next version: the new turn is added, nothing else is drawn again
      }
      a.streaming = true;
      // The engine is answering, so whatever went wrong is over.
      //
      // `faceTrouble` used to be sticky for the whole run: `faceStateFor` reads
      // it above every other state, so one crash pinned the face — and, because
      // the phrase is only rewritten when the state CHANGES, pinned the words
      // too. They froze on whatever the last step line said ("the engine is
      // answering again, retrying the step") and stayed there for the rest of
      // the run, describing a moment that had long passed.
      //
      // A token arriving is the only honest evidence the engine is back.
      // STREAM_RESET deliberately does not clear it: that fires BEFORE PROMPIT
      // waits for the engine, when it is still gone.
      t.faceTrouble = false;
      t.faceKind = m.kind === "think" ? "think" : "text";
      if (m.kind === "think") {
        a.think = (a.think || "") + (m.payload || "");
        // Characters, not tokens: this only ever feeds the face, which needs to
        // know "roughly how much of the allowance is gone". Every number the
        // operator READS still comes from the engine's own count.
        //
        // ACCUMULATED, not read off the message. The message holds every step of
        // the run in loop mode; the allowance it is compared against
        // is for one request. THINK_BUDGET zeroes this at the start of each.
        t.thinkChars += (m.payload || "").length;
      } else {
        a.content += m.payload || "";
        // v12.100: text means no tool call is arriving now; the call's own action line comes as text (TOOL_DRAFT).
        if (a.liveTool) { a.liveTool = null; t.liveDraftChars = 0; }
      }
      // No setStatus here any more: faceApply writes the words, from the same
      // state that chooses the picture. Two writers meant two vocabularies for
      // one activity, which is the drift this was built to avoid.
      if (active) syncFaceSoon();
      // The AUTHORITATIVE figures still come from the engine in a USAGE event
      // when the request completes. This is a LIVE estimate for the counter
      // only, so OUT does not sit frozen on the previous turn's number for the
      // whole length of a long answer. It is shown with a ~ and replaced by the
      // real figure the moment USAGE arrives.
      t.liveOutTok = approxTok((a.content || "") + (a.think || "")) + Math.ceil((t.liveDraftChars || 0) / 4);
      if (active) renderChatSoon(); else t.hasActivity = true;
      break;
    }
    case "TOOL_DRAFT": {
      // v12.100: a native tool call still arriving. Nothing of it is TEXT (the call is run whole when the reply ends,
      // and its action line arrives then as text), so it is kept apart, on the message, and drawn as one action line at
      // the live end (liveToolText). Never added to the content: that is what the transcript and the parser read.
      // null: the request ended; the line goes.
      let a = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
      if (!m.payload) {
        if (a && a.liveTool) { a.liveTool = null; if (active) renderChatSoon(); }
        t.liveDraftChars = 0;
        break;
      }
      if (!a || a.role !== "assistant") {
        // A call with no text before it: open the reply, as TOKEN does, so the line has somewhere to be.
        t.messages.push({ role: "assistant", content: "", think: "", streaming: true, ts: Date.now() });
        t.streamIdx = t.messages.length - 1;
        trimChat(t);   // next version: the page keeps what the server keeps
        a = t.messages[t.streamIdx];
        if (active) chatChanged(t);   // next version: the new turn is added, nothing else is drawn again
      }
      a.streaming = true;
      a.liveTool = m.payload;
      // The engine is answering: the same evidence a token is.
      t.faceTrouble = false;
      t.faceKind = "text";
      t.liveDraftChars = Math.max(0, Number(m.payload.chars) || 0);
      t.liveOutTok = approxTok((a.content || "") + (a.think || "")) + Math.ceil(t.liveDraftChars / 4);
      if (active) { syncFaceSoon(); renderChatSoon(); } else t.hasActivity = true;
      break;
    }
    case "SPEED_LIVE": {
      // v12.100: Unbiased Strata's own speed (the server sends it for Strata only); shown in the counter strip.
      // A reply's final figures carry the prompt half; a live one only generation (Strata counts the prompt at the end).
      // A final without a generation figure keeps the live one it ends.
      // Next version: or a vLLM run's (`by`: "prompit", timed by PROMPIT, or "vllm", vLLM's own final figures), so the pill
      // can say whose figure it is.
      const p = m.payload || null;
      t.liveSpeed = p ? {
        gen: Number.isFinite(Number(p.gen)) ? Number(p.gen) : (t.liveSpeed ? t.liveSpeed.gen : undefined),
        prompt: p.final && Number.isFinite(Number(p.prompt)) ? Number(p.prompt) : undefined,
        final: !!p.final,
        by: p.by === "prompit" || p.by === "vllm" ? p.by : undefined,
      } : null;
      if (active) updateCounters();
      break;
    }
    case "USAGE": {
      // The engine's own accounting for this turn, replacing every estimate.
      const u = m.payload || {};
      // `in`/`out` are the project's RUNNING TOTALS, kept by the server and
      // stored with the transcript, so "how much have I used" survives a
      // reload. `ctx` is the fill level of the last prompt, never a sum.
      t.tokIn = u.in || 0;
      t.tokOut = u.out || 0;
      t.tokThink = u.total_think || 0;
      t.tokCtx = u.ctx || 0;
      t.tokEst = u.measured === false;
      t.thinkEst = u.think_measured !== true;
      // THIS request is over, so its reasoning spend can no longer be scored
      // against its cap. Left alone, the face kept saying "nearly out of
      // room" through everything that happens BETWEEN requests — the step's
      // actions, the test script, a handoff, the next cycle's opening — until
      // the next THINK_BUDGET zeroed it, describing a request that had already
      // finished with room to spare.
      t.thinkChars = 0;
      if (active) { updateCounters(); syncFace(); }
      break;
    }
    case "SHELL_OUTPUT": {
      pushShell(t, m.payload || "", !!m.is_error);
      // Step markers are the only live proof a loop run is advancing.
      // They go to the shell pane, which is hidden the moment the operator
      // opens a file — so mirror the progress into the always-visible status
      // line, and flag the shell tab as having something new.
      const step = /^●\s*(.*)$/.exec(String(m.payload || ""));
      if (step) setStatus(t, step[1], false, true, true);
      // Unread only while the shell is not on screen: not its own tab and not a row of the split view.
      const view = rightViewOf(t.rightTab);
      if (view !== "shell" && view !== "split") { t.shellUnread = true; if (active) paintRightTabs(); }
      if (!active) t.hasActivity = true;
      break;
    }
    case "NOTICE":
      sysLine(t, m.payload || "", false);
      break;
    case "PEP_COMPACTED": {
      // Next version, PEP COMPACT AT: the note of a compaction, put where the saved chat has it: right before the
      // operator's message `back` messages from the newest (1 is the one being answered). Not found on screen (older
      // messages left): nothing is drawn now, and a reload draws it from the saved chat.
      const p = m.payload || {};
      const note = { role: "note", content: String((p.note && p.note.content) || ""), ts: Number(p.note && p.note.ts) || Date.now(), compact: p.note && p.note.compact };
      const back = Number(p.back);
      if (!pepCompactOf(note) || !note.content || !Number.isSafeInteger(back) || back < 1) break;
      let at = -1;
      for (let i = t.messages.length - 1, n = 0; i >= 0; i--) if (t.messages[i].role === "user" && ++n === back) { at = i; break; }
      if (at < 0) break;
      const seq = msgSeq(t, at);
      t.messages.splice(at, 0, note);
      if (t.streamIdx >= at) t.streamIdx++;
      // Every remembered key of a message from there on moves with it.
      moveKeys(t, (k) => k >= seq ? k + 1 : k);
      trimChat(t);
      if (active) renderChat(); else t.hasActivity = true;
      break;
    }
    case "THINK_RETAG": {
      // The engine streamed reasoning with no OPENING tag — the chat template
      // had opened the block in the prompt — so it reached the screen as the
      // answer, in white, outside the thinking card. The server has now seen
      // the closing tag and says how many characters of THIS request were
      // reasoning. Move exactly that many: in loop mode one turn holds every
      // step of the run, and taking more would swallow work already written.
      const n = Math.max(0, Number((m.payload && m.payload.chars) || 0));
      const a = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
      // Never past the start of THIS reply (v11.99): the characters are this
      // request's, and an earlier step's text is not reasoning.
      if (a && a.role === "assistant" && n > 0 && a.content.length - n >= ((a.replyAt && a.replyAt.content) || 0)) {
        a.think = (a.think || "") + a.content.slice(a.content.length - n);
        a.content = a.content.slice(0, a.content.length - n);
        // renderChatSoon, NOT renderChat. renderChat clears the host and
        // rebuilds every turn — the expensive path the streaming render was
        // reconciled to avoid — and this fires once per LOOP STEP, mid-run, on
        // a transcript that only grows. Only the streaming turn changed here.
        if (active) renderChatSoon(); else t.hasActivity = true;
      }
      break;
    }
    case "ACTION_OUTCOMES": {
      // Next version: what became of each block of the reply just run, drawn on its card in place (noteActOutcomes).
      const a = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
      if (a && a.role === "assistant" && noteActOutcomes(a, m.payload)) { if (active) renderChatSoon(); }
      break;
    }
    case "STREAM_RESET": {
      // The engine went away part-way through and the step is being started
      // over. Drop the abandoned fragment: leaving it above the real reply
      // reads as the model repeating itself, which is exactly the confusion
      // this whole area has caused before.
      // Only THIS reply's fragment (v11.99). In a loop run the message holds
      // every step since the run began, and emptying it threw all of them
      // off the screen for one retried step.
      const a = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
      if (a && a.role === "assistant") { dropReplyFragment(a); a.liveTool = null; }
      t.liveDraftChars = 0;
      // The fragment's reasoning goes with it: the retry gets its own budget
      // and starts its count from nothing, so the face must too.
      t.thinkChars = 0;
      if (active) { chatChanged(t); syncFace(); } else t.hasActivity = true;   // next version: the streaming turn only
      break;
    }
    case "LOOP_STATUS":
      t.loop = m.payload || null;
      // The wall clock at the moment this snapshot arrived. Everything between
      // now and the next event is measured from here, and the server's number
      // stays authoritative — it simply replaces the estimate when it lands.
      t.loopAt = Date.now();
      if (!t.loop) t.loopLastMs = 0;
      t.loopPhase = (m.payload && m.payload.phase) || "";
      if (t.loopPhase !== "handoff") t.faceHandoff = false;
      t.loopIdle = Number(m.payload && m.payload.idleSteps) || 0;
      t.loopBarren = Number(m.payload && m.payload.barrenCycles) || 0;
      if (active) { renderLoop(t); syncFace(); } else t.hasActivity = true;
      break;
    case "LOOP_HANDOFF": {
      const h = m.payload || {};
      t.loopHandoff = h;
      // Cleared by the next LOOP_STATUS, which arrives as the new cycle starts.
      t.faceHandoff = true;
      if (active) syncFace();
      // In the transcript too, not only in the strip: the strip shows the LAST
      // handoff, and after a twelve-hour run the operator wants the sequence.
      // Step 3 (the operator's pick): DONE is the run's, and past 12 lines its first line counts the items it no longer
      // lists (carryDone, DONE_EARLIER_RE), so the count is the lines listed plus that number: the run's done so far.
      const listed = h.done || [], more = /^\(and (\d+) earlier item\(s\) done, not listed\)$/.exec(listed[0] || "");
      const done = more ? listed.length - 1 + Number(more[1]) : listed.length, next = (h.next || []).length;
      const tally = done + " done so far, " + next + " next" + ((h.blocked || []).length ? ", " + h.blocked.length + " blocked" : "");
      // Next version: a note PROMPIT wrote itself is drawn as a folded HANDOFF NOTE card in place of this line, with these
      // words as its summary and the event's own lists inside (sysTurnEl). The line's text is the same either way.
      const lists = (k) => (Array.isArray(h[k]) ? h[k] : []).map(String);
      sysLine(t, "handoff from cycle " + h.cycle + (h.mechanical ? " (written by PROMPIT, the model did not produce one)" : "") +
        " · " + tally, !!h.mechanical, h.mechanical ? {
          sum: "written by PROMPIT, the model did not produce one · cycle " + h.cycle + " · " + tally,
          done: lists("done"), next: lists("next"), learned: lists("learned"), blocked: lists("blocked"),
        } : undefined);
      if (active) renderLoop(t);
      break;
    }
    case "LOOP_DONE": {
      const p = m.payload || {};
      // The work-share clause left this line for the metrics note below:
      // "% of context traffic" read as if it divided the TOKENS meter, which
      // it never did, and the note names its denominator properly.
      const head = "Pump stopped: " + p.cycles + " cycle(s), " + p.iterations + " step(s), " +
        p.files_written + " file write(s), " + p.handoffs + " handoff(s)" +
        (typeof p.took_ms === "number" && p.took_ms > 0 ? ", took " + fmtDur(p.took_ms) : "");
      const why = {
        done_verified: "the finish line passed",
        done_unverified: "the model said it was finished (no finish line was defined to check it)",
        budget_time: "the time budget ran out",
        budget_cycles: "the cycle budget ran out",
        budget_tokens: "the token budget ran out",
        no_progress: "several cycles in a row changed nothing",
        halted: "you stopped it",
        contained: "PROMPIT stopped it after repeated boundary refusals and placed .prompit_halt in the project. See the notice above",
        error: "an error stopped it. See the message above",
      }[p.stop_reason] || p.stop_reason;
      sysLine(t, head + ", " + why, p.stop_reason === "error" || p.stop_reason === "no_progress" || p.stop_reason === "contained");
      const results = p.done_results || [];
      if (results.length) {
        // Say WHEN the verdict was taken. A check from cycle 3 shown beside a
        // stop that happened at cycle 40 reads as current when it is not.
        const when = p.done_cycle && p.done_cycle !== p.cycles ? " (as checked in cycle " + p.done_cycle + ")" : "";
        sysLine(t, "finish line" + when + ":", false);
        for (const r of results) {
          sysLine(t, (r.pass ? "PASS  " : "FAIL  ") + r.label + (r.detail ? ", " + r.detail : ""), !r.pass);
        }
      }
      if (p.audit) sysLine(t, "full audit log: " + p.audit, false);
      // The reasoning trace, when the run produced one. Never in the chat and
      // never sent back to the model; this is where to read WHY it went a way.
      if (p.thinking) sysLine(t, "thinking log: " + p.thinking, false);
      // The metrics record. The SERVER stores the same line in the
      // transcript (role "note"), so this local push only covers the live
      // view until the next chat load; after a reload the stored copy shows.
      if (p.metrics_note) {
        t.messages.push({ role: "note", content: p.metrics_note, ts: Date.now() });
      }
      // v12.81: the run figures (field run_card), their own note under it, stored by the server the same way.
      const card = typeof p.run_card === "string" && p.run_card ? p.run_card : "";
      if (card) t.messages.push({ role: "note", content: card, ts: Date.now() });
      if (p.metrics_note || card) trimChat(t);   // next version: the page keeps what the server keeps
      // One draw for both. Next version: the notes are added at the end, nothing else is drawn again; they join PROMPIT's
      // card the lines above them are in (pgSync).
      if (active && (p.metrics_note || card)) chatChanged(t);
      break;
    }
    case "FILE_WRITTEN":
      // The tree is the record of what is on disk. A separate written-files
      // panel existed briefly in v11.3 and was removed: the transcript
      // already names every file as it lands, and the tree shows the result.
      if (active) scheduleTreeLoad(t); else { t.treeDirty = true; t.hasActivity = true; }
      // v12.69 (B6): the file the editor has open was just written.
      if (t.editorRel && sameRel(m.rel, t.editorRel)) openFileChanged(t).catch(oops);
      // Promport: a Prop writing its partner's inbox IS the handoff, and the
      // mailman walks it from one house to the other. Only when the writing
      // folder is open as a tab, since that is the only way the event arrives.
      if (ppShown() && /^collab\/to-[^/]+\.md$/i.test(String(m.rel || ""))) {
        const pb = propFor(t.name);
        if (pb && pb.partner) Promport.mail("f:" + t.name, "f:" + pb.partner);
      }
      break;
    case "ERROR":
      sysLine(t, m.payload || "error", true);
      pushShell(t, "[error] " + (m.payload || ""), true);
      t.faceTrouble = true;
      if (active) syncFace();
      break;
    case "DONE": {
      t.running = false;
      t.runEndedAt = Date.now();
      t.liveOutTok = 0;
      t.faceEnded = true; t.faceHandoff = false;
      if (active) syncFace();
      syncTimeTicker();
      {
        const d = m.payload || {};
        if (d.reply_cap) {
          lastReply = {
            cap: d.reply_cap,
            limitedBy: d.reply_limited_by || "setting",
            requested: d.reply_requested || d.reply_cap,
          };
          syncEffNotes();
        }
      }
      const lastIdx = t.streamIdx;
      const last = lastIdx >= 0 ? t.messages[lastIdx] : null;
      // Next version: the reply's key is its sequence number, which a trim below does not change.
      const lastKey = activeId + "#" + msgSeq(t, lastIdx);
      t.streamIdx = -1;
      t.liveDraftChars = 0;
      if (last && last.role === "assistant") {
        last.streaming = false;
        last.liveTool = null;   // v12.100: nothing is arriving any more
        if (!last.content.trim()) last.content = "(no output)";
        // The scan that used to happen here — collect every closed file block
        // and queue it for approval — is gone. The SERVER writes those files
        // as the reply completes and announces each one with FILE_WRITTEN, so
        // parsing the same blocks again in the browser would be a second,
        // disagreeing opinion about what landed on disk.
      }
      const p = m.payload || {};
      if (p.mode === "loop") loadTree(t).catch(oops);
      setStatus(t, "", false, false);
      // Next version: the page keeps what the server keeps, now that the reply's own length is known (the server saves it
      // by the same rule). The reply itself is never cut.
      trimChat(t);
      // Next version: the finished reply is drawn again and the turns that left the top are taken off; nothing else is.
      if (active) { chatChanged(t); renderRight(); updateCounters(); }
      // AUD: Read replies aloud, for a chat reply in the tab in view that finished without an error (a loop's steps are
      // work, not a conversation).
      if (active && last && last.role === "assistant" && !p.errored && p.mode !== "loop") sayAuto(lastKey, last.content);
      renderTabs(); syncButtons();
      break;
    }
  }
}

/* ---------------------------- misc ---------------------------- */
function oops(e) {
  const t = AT(); const msg = e && e.message ? e.message : String(e);
  if (t) { pushShell(t, "[ui] " + msg, true); setStatus(t, "⚠ " + msg, true); } else console.error(e);
}
/* The terminal is CLI mode since v11.94, not a provider, so picking an engine
   can no longer take terminals off the screen, and there is nothing to ask. */
async function onProviderPicked(sel) {
  const next = sel.value;
  // Next version: in Prop mode the pick is the Prop's engine, saved by itself and starting nothing (propPickProvider).
  if (forcingProvider) { await propPickProvider(next); return; }
  onProvider();

  // A pick starts nothing: START loads the model. It used to start the engine here, on the model this engine ran last,
  // which the operator then had to stop to load the one they meant. The status line says what to press instead.
  if (isEngineProv(next) && !llama.running && !llama.starting) engineChosenLine(next);
  // The other engine running: PROMPIT never swaps it on its own, it says what to press (the server refuses a run too).
  else if (isEngineProv(next) && !engineIsProv(next)) {
    const t = AT();
    if (t) setStatus(t, ENGINE_WORD[llama.engine || "llama"] + " is the engine running. Stop it on the ENGINE panel, then press START to run "
      + ENGINE_WORD[provKind(next)] + " here.", true);
  }
}

/** What a pick of engine provider `p` says when nothing is running or loading: what to press, or why it cannot start. */
function engineChosenLine(p) {
  const t = AT();
  // v12.75 (review g7 H8): with no folder open there is no tab, and setStatus(null, ...) threw a TypeError. The status
  // line belongs to a tab, so it is written only when there is one.
  if (!t) return;
  const kind = provKind(p);
  if (!engineAvailableFor(p)) {
    setStatus(t, kind === "strata" ? (llama.strata.problem || "Pro-Strata is not set up. Set its paths under Engine paths.")
      : kind === "vllm" ? (llama.vllm.problem || "vLLM is not set up. Set its paths under Engine paths.")
      : "llama-server was not found. Set its path in ENGINE.", true);
    return;
  }
  setStatus(t, ENGINE_WORD[kind] + " chosen. Pick a model on the ENGINE panel and press START.", false);
}

function onProvider() {
  const p = $("provider").value;
  $("model-bar").classList.toggle("hidden", !isEngineProv(p));
  // Which column is on screen is the MODE's to say since v11.94; the provider
  // only decides whether SEND has an engine behind it.
  applyModeColumns();
  renderTray();
  syncChip();
  syncEffortPill();   // v12.55: XHIGH is llama.cpp's label; another engine's top step reads HIGH
  paintDecoding();    // v12.103: DECODING's words, and GPU LAYERS and FLASH-ATTN dimmed, follow the engine this folder runs
  fillModelList();    // next version: a vLLM folder lists model folders, never a GGUF; the others list GGUF files
  // Remembered against the PROJECT only. It used to be written app-wide as
  // well, and every folder without its own setting then read that back — so one
  // folder's choice quietly became every folder's.
  // The forcing guard lives in saveProjectPrefs, so there is one of it.
  saveProjectPrefs();
}
/** The segmented switch writes the ONE select and lets onMode do the rest, so
 *  a keyboard change, a restored preference and a click all take one path. */
function setMode(m) {
  const sel = $("mode");
  if (!sel || sel.value === m) return;
  sel.value = m;
  onMode();
}

/** The switch as the operator presses it (v12.37): the change setMode makes, and then the folder on screen must
 *  belong to the mode. setMode itself stays as it was, for the code that views a folder in another mode on purpose
 *  (a tower floor shows its terminals in CLI, filing nothing). */
function pickMode(m) {
  const sel = $("mode");
  if (!sel || sel.value === m) return;
  setMode(m);
  scopeToMode(m);
}

/** Whether a folder is listed under a mode (v12.37): the one rule the view follows. A Prop's folder is in Prop
 *  only and the PROMPIT Chats folder in Pep only (folderModes); any other folder is in each list it has been used in. */
function inMode(name, mode) {
  return folderModes(name).includes(mode);
}

/** Which open folder a mode shows (v12.37), as a tab id or null. The one on screen if it belongs to the mode; else
 *  the one the mode last showed, if it is still open and belongs; else the first open one that belongs; else none.
 *  Pure: the open tabs ({id, name}), the tab on screen, the tab the mode last showed, and the membership test. */
function modeTabFor(mode, open, onScreen, lastShown, belongs) {
  const find = (id) => (id === null || id === undefined ? null : open.find((t) => t.id === id) || null);
  const fits = (t) => !!t && belongs(t.name, mode);
  const here = find(onScreen);
  if (fits(here)) return here.id;
  const last = find(lastShown);
  if (fits(last)) return last.id;
  const any = open.find(fits);
  return any ? any.id : null;
}

/** The neighbour a closed tab hands the screen to, among the tabs that belong to the mode (v12.37): the nearest one on
 *  its left, else the first; null when none does. `order` is the tab ids as they were, `was` the closed one's index and
 *  `rest` the ids still open. Pure. */
function neighbourInMode(order, was, rest, belongs) {
  const fit = rest.filter(belongs);
  if (!fit.length) return null;
  const left = fit.filter((x) => order.indexOf(x) < was);
  return left.length ? left[left.length - 1] : fit[0];
}

/** After the switch is pressed (v12.37): a mode shows only its own folders. The folder on screen stays if the mode lists
 *  it; otherwise the mode's own last folder takes the screen, or, with none, an empty page that says so. The folder you
 *  left stays open in its own mode and is there when you switch back. */
function scopeToMode(m) {
  const open = [...tabs.values()].map((t) => ({ id: t.id, name: t.name }));
  const cur = AT();
  const pick = modeTabFor(m, open, activeId, lastByMode[m], inMode);
  if (pick !== null) {
    modeOffer = null;
    if (cur && pick === cur.id) lastByMode[m] = pick; else activate(pick);
    return;
  }
  if (!cur) { renderChat(); return; }
  // None of this mode's own is open. The folder you came from is offered when the mode may list it: never a Prop's
  // folder outside Prop, never the PROMPIT Chats folder outside Pep, and nothing is brought INTO Prop this way (a Prop
  // is made under PROPS, not by opening a folder).
  const mayBring = m !== "butler" && !inMode(cur.name, "butler")
    && !(m !== "oneshot" && typeof ppChatsHome !== "undefined" && ppChatsHome === cur.name);
  showNoTab(mayBring ? cur.name : null);
}

/** The empty page's button (v12.37): list the folder the operator came from under the mode on screen
 *  (fileFolderMode, the one writer of a folder's lists) and put it on screen. */
async function useHere() {
  const offer = modeOffer, m = $("mode").value;
  if (!offer || !offer.name) return;
  const t = byName(offer.name);
  if (!t) { modeOffer = null; renderChat(); return; }
  await fileFolderMode(offer.name, m);
  if (!inMode(offer.name, m)) { prompitAlert(offer.name + " cannot be used in " + MODE_NAME[m] + "."); return; }
  modeOffer = null;
  activate(t.id);
}
function paintModeSeg() {
  const m = $("mode").value;
  for (const b of document.querySelectorAll("#mseg button")) b.classList.toggle("on", b.dataset.m === m);
}
function onMode() {
  const m = $("mode").value;
  const propMode = m === "butler", cli = m === "cli";
  paintModeSeg();
  // A Prop runs on llama.cpp (next version: or vLLM, for a vLLM folder),
  // so the provider is locked to that while the switch is on Prop and restored on
  // the way out. Chosen by the operator now (v11.40), not forced by a panel.
  lockProviderToLocal(propMode);
  // CLI mode (v11.94) is the terminals: the subscription CLI brings its own
  // model and its own loop, so the column is theirs and the engine chip only
  // reports them. Their sessions keep running in every other mode.
  applyModeColumns();
  syncChip();
  // The rules strip follows the mode.
  refreshRuleStrip();
  // The PROJECTS panel follows the mode: PROPS while on Prop, the folder
  // list otherwise, and each list holds only that mode's folders.
  if (railPanel === "work") selectPanel("work");
  else refreshReopen().catch(() => {});
  $("loop-bar").classList.toggle("hidden", m !== "loop");
  if (cli) return;
  // v12.101: a folder listed in more than one mode stays on screen across the switch, and its replies are drawn as
  // work only in Pump and Prop (workView), so the transcript is drawn again when that changes.
  if (renderedWork !== workView()) renderChat();
  // The desk replaces the transcript, not the whole column: the composer stays
  // where it is and becomes ADD TASK.
  $("butler-desk").classList.toggle("hidden", !propMode);
  $("streamwrap").classList.toggle("hidden", propMode);
  $("go").classList.toggle("hidden", propMode);
  $("btn-addtask").classList.toggle("hidden", !propMode);
  $("when-wrap").classList.toggle("hidden", !propMode);
  fillProfilePicker();
  if (propMode) onWhen();
  if (propMode) refreshPropViews();
  // The per-mode hint line is gone at the operator's instruction: the row
  // holds controls, the placeholder does the talking, and what each mode's
  // Enter does is in the mode explainer.
  // The conditions only do anything in loop mode, so that is where they get
  // their own box.
  applyRulesLayout();
}
/* ---------------------------- loop mode ---------------------------- */

/** Read the budget boxes, clamped here as well as on the server. The server's
 *  clamp is the one that counts; this one keeps the display honest. */
function loopSettings() {
  const num = (id, dflt, lo, hi) => {
    // UI review 2026-11-09 (F3): the boxes show 10,485,760; the separators (and stray spaces) are dropped before reading.
    const v = parseInt(String($(id).value).replace(/[,\s_]/g, ""), 10);
    return Math.max(lo, Math.min(Number.isFinite(v) && v > 0 ? v : dflt, hi));
  };
  return {
    handoff_auto: handoffAuto,
    loop_minutes: num("loop-minutes", 360, 1, 1440),
    loop_cycles: num("loop-cycles", 50, 1, 500),
    loop_tokens: num("loop-tokens", 10485760, 1000, 20971520),
    // v12.69 (B18): the server's own default (LOOP_HANDOFF_TOKENS) and floor (LOOP_HANDOFF_FLOOR), and the field's max.
    handoff_tokens: num("loop-handoff", 40960, 4096, 1048576),
  };
}

/** UI review 2026-11-09 (F3): a whole number in groups of three, 10485760 -> 10,485,760. */
function groupDigits(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }

/** UI review 2026-11-09 (F3): show the budget boxes grouped, at the values loopSettings will actually use. They are text
 *  boxes (inputmode numeric) because a number box cannot show a separator. Under AUTO, applyHandoffAuto then writes
 *  HANDOFF AT's chosen value, grouped the same way. */
function fmtBudgets() {
  const s = loopSettings();
  $("loop-minutes").value = groupDigits(s.loop_minutes);
  $("loop-cycles").value = groupDigits(s.loop_cycles);
  $("loop-tokens").value = groupDigits(s.loop_tokens);
  $("loop-handoff").value = groupDigits(s.handoff_tokens);
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h) return h + "h " + String(m).padStart(2, "0") + "m";
  return m + "m " + String(s % 60).padStart(2, "0") + "s";
}

/**
 * How long the run has been going, in milliseconds.
 *
 * LOOP_STATUS carries the server's own `elapsedMs`, but it only arrives on a
 * step or a phase change — which on a long cycle can be minutes apart. Taken
 * literally it makes the mission ring look frozen, and then jump. So between
 * events the wall clock since the snapshot arrived is added to it. The server's
 * figure stays the authority: the next event replaces the estimate outright.
 *
 * `loopLastMs` is the largest value already shown. Without it, the moment the
 * run stops and the clock stops being added, the reading would drop back to the
 * last snapshot and count BACKWARDS by however long the final step took.
 */
function loopElapsed(t) {
  const s = t && t.loop;
  if (!s) return 0;
  const base = Math.max(0, Number(s.elapsedMs) || 0);
  // Frozen once the run ends, and once the loop reports itself stopped — after
  // that there is no more elapsed time to count.
  const live = t.running && s.phase !== "stopped" && t.loopAt
    ? base + Math.max(0, Date.now() - t.loopAt)
    : 0;
  const ms = Math.max(base, live, t.loopLastMs || 0);
  t.loopLastMs = ms;
  return ms;
}

/** The TIME bar, ring and label. Split out of renderLoop because these three
 *  are the only parts of the strip that change without an event to drive them:
 *  cycles and tokens genuinely cannot move until the server says so. */
function paintLoopTime(t) {
  const s = t && t.loop;
  if (!s) return;
  const maxMs = (s.budget && s.budget.maxMs) || 1;
  const ms = loopElapsed(t);
  const bar = $("loop-bar-time");
  if (bar) {
    bar.style.width = Math.max(0, Math.min(100, Math.round((ms / maxMs) * 100))) + "%";
    if (bar.parentNode) bar.parentNode.title = fmtDuration(ms) + " of " + fmtDuration(maxMs);
  }
  setRing("ring-time", ms / maxMs);
  // Ten times a second against a label that changes once a second: write only
  // when the text actually differs, so this costs no layout in between.
  const lab = $("ring-time-t");
  const next = fmtDuration(ms);
  if (lab && lab.textContent !== next) lab.textContent = next;
}

function fmtTokens(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1) + "M";
  if (n >= 1000) return Math.round(n / 1000) + "k";
  return String(n || 0);
}

const LOOP_PHASE_TEXT = {
  starting: "starting a fresh cycle",
  working: "working",
  handoff: "writing the handoff",
  verifying: "checking the finish line",
  stopped: "stopped",
};

/** Paint the live strip. Only the ACTIVE tab's loop is shown — a background
 *  tab's numbers on screen would be worse than none. */
/** The budget is CAPTURED when a run starts (the server clamps it out of the
 *  START message), so editing these mid-run changes only the NEXT run. The row
 *  says so by being locked while a loop is live, instead of accepting input it
 *  cannot honour. Disabled, not hidden: the numbers stay readable — they are
 *  the budget the run is actually on. */
function lockBudgetRow(on) {
  const row = $("budget-row");
  if (!row || row.__locked === on) return;
  row.__locked = on;
  row.classList.toggle("locked", on);
  for (const id of ["loop-minutes", "loop-cycles", "loop-tokens", "loop-handoff"]) $(id).disabled = on;
  $("handoff-auto").disabled = on;
  row.title = on
    ? "Locked while a Pump run is going: the budget was captured at start. Changes here apply from the next run."
    : "";
}

/** The PUMP EFFICIENCY strip, fed by LOOP_STATUS's `spend` (characters,
 *  banked cycles plus the one in progress). Dashes until a run has tallied
 *  something; the last run's figures stay up after it stops. */
function paintLoopEff(spend) {
  const tok = (chars) => {
    const n = Math.round(chars / 3);
    return n >= 1000 ? "~" + (n / 1000).toFixed(1) + "k" : "~" + n;
  };
  const total = spend ? spend.opening + spend.reads + spend.obs + spend.replies : 0;
  const dash = !spend || total <= 0;
  $("eff-share").textContent = dash ? "–" : Math.round((spend.replies / total) * 100) + "%";
  $("eff-opening").textContent = dash ? "–" : tok(spend.opening);
  $("eff-reads").textContent = dash ? "–" : tok(spend.reads);
  $("eff-results").textContent = dash ? "–" : tok(spend.obs);
  $("eff-replies").textContent = dash ? "–" : tok(spend.replies);
  $("eff-window").textContent = dash ? "–" : tok(total);
}

function renderLoop(t) {
  const live = $("loop-live");
  const s = t && t.loop;
  lockBudgetRow(!!(s && s.phase && s.phase !== "stopped"));
  paintLoopEff(s && s.spend);
  if (!s) {
    live.hidden = true; $("loop-handoff-row").hidden = true;
    $("loop-phase").textContent = "idle";
    $("loop-phase").className = "loopphase off";
    $("loop-cycle").textContent = "not started";
    $("loop-files").textContent = "0 files written";
    if (t) t.loopLastMs = 0;
    setRing("ring-time", 0); setRing("ring-cycles", 0); setRing("ring-tokens", 0);
    paintFoldSummary();
    $("ring-time-t").textContent = "0m";
    $("ring-cycles-t").textContent = "0";
    $("ring-tokens-t").textContent = "0";
    $("loop-hint").hidden = false;
    return;
  }
  $("loop-hint").hidden = true;
  live.hidden = false;
  $("loop-phase").textContent = LOOP_PHASE_TEXT[s.phase] || s.phase || "";
  $("loop-phase").className = "loopphase " + (s.phase === "stopped" ? "off" : "on");
  sepText($("loop-cycle"), "cycle " + (s.cycle || 0) + "/" + (s.budget ? s.budget.maxCycles : "?") +
    (s.iteration ? " · step " + s.iteration : ""));
  const bud = s.budget || { maxMs: 1, maxCycles: 1, maxTokens: 1 };
  const pct = (a, b) => Math.max(0, Math.min(100, Math.round((a / (b || 1)) * 100)));
  paintLoopTime(t);
  $("loop-bar-cycles").style.width = pct(s.cycle, bud.maxCycles) + "%";
  $("loop-bar-cycles").parentNode.title = (s.cycle || 0) + " of " + bud.maxCycles + " cycles";
  $("loop-bar-tokens").style.width = pct(s.tokens, bud.maxTokens) + "%";
  $("loop-bar-tokens").parentNode.title = fmtTokens(s.tokens) + " of " + fmtTokens(bud.maxTokens) + " tokens";
  $("loop-files").textContent = (s.filesWritten || 0) + " file" + (s.filesWritten === 1 ? "" : "s") + " written";
  // The rings are the same three numbers as the bars above, drawn once. TIME is
  // painted by paintLoopTime above, because it also has to move between events.
  setRing("ring-cycles", (s.cycle || 0) / (bud.maxCycles || 1));
  setRing("ring-tokens", (s.tokens || 0) / (bud.maxTokens || 1));
  $("ring-cycles-t").textContent = String(s.cycle || 0);
  $("ring-tokens-t").textContent = fmtTokens(s.tokens || 0);
  paintFoldSummary();

  const h = t.loopHandoff;
  $("loop-handoff-row").hidden = !h;
  if (h) {
    const next = (h.next || [])[0] || "(no next step recorded)";
    // Parts (sepText): the next step and the blocker are the model's words, so only PROMPIT's separators are green.
    sepText($("loop-handoff-text"), ["cycle " + h.cycle + (h.mechanical ? " (written by PROMPIT)" : ""), "next: " + next,
      ...((h.blocked || []).length ? ["blocked: " + h.blocked[0]] : [])]);
  }
}


/* ==========================================================================
   v5 shell — the rail, the engine popover, the seams, and the settings that
   survive a restart.

   Everything here is layout and memory. None of it changes what is sent to a
   model; the run path below is untouched.
   ========================================================================== */

/* ------------------------------ remembered settings ------------------------
 * Three scopes, deliberately:
 *   PREFS.ui            layout + provider, one set for the whole app
 *   PREFS.project_prefs mode, iterations, loop budget — PER project
 *   PREFS.ui_opts       the engine sliders as last dialled in, started or not
 *
 * The custom provider's bearer token is in none of them. It is a live
 * credential and the settings file is copied by every backup of this folder.
 */
/** A map from a folder's name to its settings (v12.75, review g7 H14). Folder names come off disk, and a plain object
 *  treats one of them specially: for a folder called `__proto__`, `map[name]` is Object.prototype, so reading its settings
 *  gave every object in the page a mode and a list of modes, and writing them (Object.assign onto what was read) did it
 *  for good. A map with no prototype has no such name: `__proto__` is an ordinary key in it, and the folder works. */
function prefMap(src) {
  const m = Object.create(null);
  if (src && typeof src === "object") for (const k of Object.keys(src)) m[k] = src[k];
  return m;
}
/** The remembered settings. `project_prefs` is read and assigned like a plain field (init.js hands it the server's answer
 *  as it came); the assignment is copied into a prototype-less map, so every reader and writer of it, in any file, is safe. */
function newPrefs() {
  let projectPrefs = prefMap(null);
  return {
    ui: {},
    get project_prefs() { return projectPrefs; },
    set project_prefs(v) { projectPrefs = prefMap(v); },
    ui_opts: null,
  };
}
let PREFS = newPrefs();
/* True while preferences are being APPLIED to the controls. Without it, every
   restore would look like an edit and immediately be saved back — and worse,
   would mark the engine sliders dirty and demand a restart on page load. */
let applyingPrefs = false;
let prefsTimer = null, prefsPending = null;

function queuePrefs(patch) {
  if (applyingPrefs) return;
  // Next version: a folder's own settings while they are unknown are held, and saved once they are in. saveProjectPrefs
  // sends every field, so a field is held only when it changed in this call from the folder's last seen value (`last`: what
  // it was painted with, then each call's). Set back to a default whose saved value differs, it is held too, as that value.
  if (patch.prefs && projectEarly) {
    const e = heldFor(patch.project), last = e.last || (e.last = {});
    for (const k of Object.keys(patch.prefs)) {
      if (!(k in last) || JSON.stringify(patch.prefs[k]) !== JSON.stringify(last[k])) e.prefs[k] = patch.prefs[k];
      last[k] = patch.prefs[k];
    }
    heldWrite(patch.project);
    if (!patch.ui && !patch.opts) return;
    patch = { ui: patch.ui, opts: patch.opts };
  }
  // One pending body carries one project. A second project inside the same
  // debounce window would have filed the first one's settings under its own
  // name, so the first is sent now instead (v11.45, found when a tower floor's
  // face could be set while another folder was on screen).
  if (patch.prefs && prefsPending && prefsPending.project && prefsPending.project !== patch.project) {
    const early = prefsPending; prefsPending = null;
    if (prefsTimer) { clearTimeout(prefsTimer); prefsTimer = null; }
    post("/api/prefs", early).catch(() => { /* a lost preference is not worth an alert */ });
  }
  prefsPending = prefsPending || {};
  if (patch.ui) prefsPending.ui = Object.assign(prefsPending.ui || {}, patch.ui);
  if (patch.opts) prefsPending.opts = patch.opts;
  if (patch.prefs) { prefsPending.project = patch.project; prefsPending.prefs = Object.assign(prefsPending.prefs || {}, patch.prefs); }
  if (prefsTimer) clearTimeout(prefsTimer);
  // Debounced: dragging a slider fires on every pixel, and a write per pixel
  // would rewrite the state file hundreds of times for one adjustment.
  prefsTimer = setTimeout(() => {
    prefsTimer = null;
    const body = prefsPending; prefsPending = null;
    if (body) post("/api/prefs", body).catch(() => { /* a lost preference is not worth an alert */ });
  }, 400);
}
/* What the operator changed before /api/prefs answered (next version): init lays it over the saved values, so its restore never
   undoes a press made while the page was starting (a PROJECTS click put back to HISTORY). null once that answer is in. */
let uiEarly = {};
/* Next version: the engine status the socket brought last, so startup, which asks for the status early and applies it
   later, never puts an older answer over a newer push (init). */
/** @type {Record<string, any>|null} */
let llamaPushed = null;
/* Next version: until /api/prefs answers, every folder's saved settings are UNKNOWN, not empty. Nothing is written for a
   folder then: what the operator changes for it is held here by folder (the fields changed, and the modes a run or a door
   filed it in), and init saves it over the saved settings once they are in. null once they are. If that answer fails it
   stays held, and nothing is written for any folder, for the page's life. */
/** @type {Record<string, { prefs: Record<string, any>, modes: string[], last: Record<string, any>|null }>|null} */
let projectEarly = Object.create(null);
function heldFor(name) {
  return projectEarly[name] || (projectEarly[name] = { prefs: {}, modes: [], last: null });
}
/* Next version: the folders already told, once the saved settings could not be read (init); null until then. Each folder is
   told once: the one on screen when that answer fails, then, the first one shown after the folders are listed, and any other
   the first time a change to its settings is held. */
/** @type {Set<string>|null} */
let heldTold = null;
function prefsUnreadNote(why) {
  return "The saved settings could not be read" + (why ? " (" + why + ")" : "") + ", so changes to folder settings are not being saved. Reload PROMPIT.";
}
function heldWrite(name) {
  if (!heldTold || heldTold.has(name)) return;
  heldTold.add(name);
  // Said once the action that held the change has finished, so its own status line (an engine pick's "chosen. Pick a
  // model") does not replace it at once.
  setTimeout(() => oops(new Error(prefsUnreadNote(""))), 0);
}
function saveUiPrefs(patch) {
  if (uiEarly && !applyingPrefs) Object.assign(uiEarly, patch);
  Object.assign(PREFS.ui, patch); queuePrefs({ ui: patch });
}

function saveEngineOpts() { queuePrefs({ opts: currentOpts() }); }

/** Mode, iterations and the loop budget, for the project on screen. */
function saveProjectPrefs() {
  const t = AT();
  // applyingPrefs: these values were just READ from storage, so writing them
  // back is a no-op at best and a race at worst.
  //
  // forcingProvider: Prop mode sets the provider to a value the operator
  // did not choose. Persisting it would make the lock permanent — switching
  // modes would silently change what the project runs on, and on the way out
  // there would be nothing true left to restore. The locked control writes
  // the project's OWN stored value instead of what is on screen, which is the
  // same value applyProjectPrefs will read back. The MODE is not saved here
  // (v11.86): a folder takes the mode of what is RUN in it (fileFolderMode),
  // never of where the switch stood when some other setting was saved.
  if (!t || applyingPrefs) return;
  const prefs = projectPrefsNow(t);
  PREFS.project_prefs[t.name] = Object.assign(PREFS.project_prefs[t.name] || {}, prefs);
  queuePrefs({ project: t.name, prefs });
}
/** What saveProjectPrefs saves for a folder: its engine, its Prop view and its loop settings, as the screen holds them. */
function projectPrefsNow(t) {
  return Object.assign({
    provider: forcingProvider ? providerFor(t) : $("provider").value,
    butler_view: propViewNow,
  }, loopSettings());
}

/** The engine a project uses. Its own, or llama.cpp.
 *
 *  Deliberately NOT falling back to an app-wide default: that default was
 *  rewritten every time the dropdown changed, so choosing Claude Code in one
 *  folder made it the answer for every folder that had not chosen yet — which
 *  is precisely how "all my folders became Claude" happened. A folder either
 *  has an engine you picked for it, or it is on local. Nothing a different
 *  folder does can change it. */
/** A project's remembered mode: Pep (oneshot), Pump (loop) or Prop (butler).
 *  Prop restores like the others since v11.40, because the switch can leave
 *  it again; a value the closed set does not know reads as Pep. */
/** The mode a folder is in, by NAME: the one reader of the stored value, for
 *  the switch (modeFor) and the per-mode lists (refreshReopen) alike. A folder
 *  is in Prop mode only while a Prop OWNS it; a stored "butler" left behind
 *  by a removed Prop reads as Pep, so the folder is still listed somewhere
 *  and opening it does not land on a roster it is not in. */
/**
 * File a folder in a mode (v11.86). The ONE writer of a folder's stored mode:
 * called when a run starts in it and on a folder's first open, and never when
 * the MODE switch is flipped. Flipping the switch to look at another list used
 * to re-file whatever folder was open into that list, which is how Pump
 * folders ended up under Pep. The chats home is never filed as Pump: a
 * loop there is refused (v11.50), and it must stay in the Pep list.
 */
async function fileFolderMode(name, mode) {
  if (!name || (mode !== "loop" && mode !== "oneshot" && mode !== "cli")) return;
  // Next version: a first open files the folder from inside applyProjectPrefs (applyingPrefs, see below). While the folder's
  // saved settings are unknown it is not filed as new: once they are in, the folder is applied again and filed then if new.
  if (applyingPrefs && projectEarly) return;
  // One tick first: a first open files the folder from inside applyProjectPrefs,
  // where queuePrefs drops every write (applyingPrefs) because it is reading
  // settings back, not changing them. Measured: without this the filing was
  // made on the page and never reached the server.
  await null;
  const early = !!projectEarly;
  const prev = PREFS.project_prefs[name] || {};
  // The mode it opens in, and the lists it appears in: one more, never one fewer
  // (v11.94), so a folder used for a CLI and for Pump is listed under both.
  // A folder filed for the FIRST time starts from nothing (v12.17): folderModes lists a
  // never-filed folder under Pep only as a placeholder, and counting that placeholder filed
  // every folder first opened from Pump or CLI under Pep as well (the operator's report).
  const filedBefore = Array.isArray(prev.lists) || prev.mode === "loop" || prev.mode === "oneshot" || prev.mode === "cli";
  const lists = (filedBefore ? folderModes(name) : []).filter((m) => m !== "butler");
  if (!lists.includes(mode)) lists.push(mode);
  const had = Array.isArray(prev.lists) ? prev.lists : [];
  if (prev.mode === mode && lists.every((m) => had.includes(m))) return;
  // The chats home is the Pep list's alone: a loop there is refused (v11.50),
  // and a terminal there would make every "just type" chat open onto it.
  if (mode !== "oneshot") {
    const r = await api("/api/projects").catch(() => null);
    if (r && r.ok && r.data.chats_home === name) return;
    // Next version: the saved settings came in meanwhile, so `prev` is not the folder's: filed again from them.
    if (early && !projectEarly) return fileFolderMode(name, mode);
  }
  PREFS.project_prefs[name] = Object.assign(prev, { mode, lists });
  // Next version: while the saved lists are unknown this filing is the page's only, and the mode is filed again, over
  // them, once they are in (init). Sent now it would replace them with this one list.
  if (projectEarly) { heldFor(name).modes.push(mode); heldWrite(name); }
  else queuePrefs({ project: name, prefs: { mode, lists } });
  refreshReopen().catch(() => {});
}

/** The mode a folder OPENS in: a Prop's folder in Prop, else the one it was
 *  last used in. A folder on the Terminal provider from before v11.94 opens in
 *  CLI, which is where its terminals now live. */
function listModeFor(name) {
  if (propFor(name)) return "butler";
  const p = PREFS.project_prefs[name] || null;
  // The old Terminal provider decides for a folder that still carries it: the
  // terminal was what that folder was for, and its stored mode was only ever
  // set by the list it happened to be opened from (measured on the scratch copy:
  // a Terminal folder stored as Pep opened in Pep, with no terminals).
  // Only until it has been filed (it has `lists` from then on).
  if (p && p.provider === "claudecode" && !Array.isArray(p.lists)) return "cli";
  if (p && (p.mode === "loop" || p.mode === "cli" || p.mode === "oneshot")) return p.mode;
  return "oneshot";
}

/** Every list a folder appears in (v11.94). A folder can be used for a
 *  subscription CLI and a local model at once, so it is listed under each mode
 *  it has been used in; a Prop's folder only under Prop. A folder never
 *  used yet is a Pep folder, as before. */
function folderModes(name) {
  if (propFor(name)) return ["butler"];
  const p = PREFS.project_prefs[name] || {};
  const set = new Set((Array.isArray(p.lists) ? p.lists : []).filter((m) => m === "oneshot" || m === "loop" || m === "cli"));
  set.add(listModeFor(name));
  return [...set];
}

function modeFor(t) {
  return t ? listModeFor(t.name) : "oneshot";
}

function providerFor(t) {
  const p = (t && PREFS.project_prefs[t.name]) || null;
  return (p && p.provider) || "";
}

/** The ENGINE a folder uses in Pep and Pump (v11.94). The Terminal
 *  provider became CLI mode, so a folder that stored it has no engine chosen
 *  yet: its terminals are in CLI mode, not behind a provider. */
function engineProviderFor(t) {
  const p = providerFor(t);
  return p === "claudecode" ? "" : p;
}

/** Put a project's remembered mode and budget back on screen. */
function applyProjectPrefs(t) {
  const p = (t && PREFS.project_prefs[t.name]) || null;
  applyingPrefs = true;
  try {
    // Provider first: it decides which column is on screen, and the rest of
    // these settings belong to whichever one that is.
    //
    // ALWAYS set, never "only if this project has one". Setting it conditionally
    // meant a folder with nothing stored kept whatever the folder before it was
    // using, so the pill described the last folder you touched rather than the
    // one you are in — and the moment anything saved, that folder inherited the
    // wrong engine for good.
    $("provider").value = engineProviderFor(t);
    // EVERY one of these is set unconditionally, for the reason written above
    // about the provider — which was fixed there and left broken here.
    //
    // "if (p.mode)" meant a folder with nothing stored kept whatever the LAST
    // folder was using. Open a project in loop mode, click a project that has
    // never been configured, and it showed loop mode with a loop card, because
    // the control was simply never written. The budget leaked the same way,
    // which is not cosmetic: an unattended run inherited another project's
    // minutes and cycles.
    //
    // Through modeFor, the one reader of the stored value. A folder with no mode
    // yet (its first open) keeps the switch and is filed in that list (v11.86):
    // opening a folder from the Pump list makes it a Pump folder.
    const filed = !!(t && propFor(t.name)) || !!(p && (p.mode === "loop" || p.mode === "oneshot" || p.mode === "cli" || p.provider === "claudecode"));
    // A folder in the list the switch is on stays in that mode (v11.94): one
    // listed under CLI and Pump opens in Pump from the Pump list
    // and in CLI from the CLI list. Otherwise it opens in the mode used last.
    const cur = $("mode").value;
    if (t && filed && cur !== "butler" && folderModes(t.name).includes(cur)) { /* stays */ }
    else if (!t || filed || cur === "butler") $("mode").value = modeFor(t);
    else fileFolderMode(t.name, cur);
    // A folder on the old Terminal provider is filed as a CLI folder the first
    // time it is opened (v11.94), so it stays in the CLI list after an engine
    // is picked for it and the provider no longer says "terminal".
    if (t && p && p.provider === "claudecode" && !(Array.isArray(p.lists) && p.lists.includes("cli"))) fileFolderMode(t.name, "cli");
    $("loop-minutes").value = (p && p.loop_minutes) || 360;
    $("loop-cycles").value = (p && p.loop_cycles) || 50;
    $("loop-tokens").value = (p && p.loop_tokens) || 10485760;
    $("loop-handoff").value = (p && p.handoff_tokens) || 40960;
    handoffAuto = (p && typeof p.handoff_auto === "boolean") ? p.handoff_auto : true;
    fmtBudgets();
    // Restored through propView so the buttons, the views and the note stay
    // in step; setting the variable alone would leave the panel painted for
    // whichever view the previous project was on.
    propView((p && p.butler_view) || "tasks", true);
    applyHandoffAuto();
    onMode();
    // Repaint the chip and swap the column for THIS project. Without it the
    // pill went on describing whichever folder was touched last.
    onProvider();
  } finally { applyingPrefs = false; }
  // Next version: what a folder whose settings are unknown is painted with, each time, so that queuePrefs holds only what the
  // operator changed from what is on screen; a repaint is not a change.
  if (projectEarly && t) heldFor(t.name).last = projectPrefsNow(t);
  // Nothing is pinned here any more. A folder with no engine keeps having no
  // engine until you choose one, which is the whole point of the None default.
}

