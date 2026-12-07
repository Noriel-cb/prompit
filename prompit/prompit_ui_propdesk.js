"use strict";
/** The strip's state word for a Prop, shared by the strip and its Prop menu so the two never say different things. */
function propStateWord(b) {
  return b.halted ? "held by .prompit_halt"
    : propIsWorking(b.project) ? "working"
    : b.engine_wait ? "waits on the engine"
    : b.queued ? (propRunningAll.length ? "waiting for the engine" : "next up") : "asleep";
}

/* ---- the Prop menu under CHAT (2026-11-29) ----
 * The face or the name on the strip opens it; it is PROVIDER's menu (.pickmenu, .pickopt, closePicks), one row per Prop in
 * ROSTER's order: its face, name and state, its folder under them. The Prop in the open folder is the picked row (.on:
 * the selected-row gray, its name and tick as PROVIDER's). Picking a row does what its ROSTER card does, reopenProject:
 * the folder opens as the active tab and the desk follows it. Nothing is started, stopped or held. Every name and path
 * goes in by textContent. */
function btlPickClose(focusBack) {
  const menu = $("btl-pmenu"), btn = $("btl-who");
  if (!menu || menu.classList.contains("hidden")) return;
  menu.classList.add("hidden");
  btn.setAttribute("aria-expanded", "false");
  if (focusBack) btn.focus();
}
function toggleBtlPick(e) {
  e.stopPropagation();
  const menu = $("btl-pmenu"), btn = $("btl-who");
  if (!menu || !btn || btn.disabled || !propList.length) return;
  const wasOpen = !menu.classList.contains("hidden");
  closePicks();
  if (wasOpen) return;
  menu.textContent = "";
  const cur = propCurrent();
  for (const b of propOrdered(propList)) {
    const on = !!cur && cur.project === b.project;
    const row = document.createElement("div");
    row.className = "pickopt" + (on ? " on" : "");
    const top = document.createElement("span"); top.className = "pk-top btl-pk-top";
    const face = propFace(b, 20); face.classList.add("btl-pk-face");
    const tt = document.createElement("span"); tt.className = "pk-t"; tt.textContent = b.name;
    const st = document.createElement("span");
    st.className = "loopphase " + (propIsWorking(b.project) ? "on" : "off"); st.textContent = propStateWord(b);
    const tick = document.createElement("b"); tick.className = "pk-tick"; tick.textContent = on ? "✓" : "";
    top.appendChild(face); top.appendChild(tt); top.appendChild(st); top.appendChild(tick);
    const s = document.createElement("span"); s.className = "pk-s btl-pk-path"; s.textContent = b.path;
    row.appendChild(top); row.appendChild(s);
    row.title = b.name + " owns " + b.path;
    focusRow(row).onclick = (ev) => {
      ev.stopPropagation();
      closePicks();
      if (on) return;
      reopenProject(b.project).catch(oops);
    };
    menu.appendChild(row);
  }
  menu.classList.remove("hidden");
  btn.setAttribute("aria-expanded", "true");
  // Under the name, from the face's left edge, as wide as the drawn menu.
  placePick(menu, $("btl-deskface"), 340);
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.defaultPrevented && !$("btl-pmenu").classList.contains("hidden")) { e.preventDefault(); btlPickClose(true); }
});

function renderPropDesk() {
  const b = propCurrent();
  const runKey = b ? b.project + "#" + (b.current ? b.current.id : "idle") : "";
  if (runKey !== btlStepsFor) {
    // An idle gap between two tasks must not wipe the trail of the one that
    // has just finished: it is the only place its steps are shown until a
    // record exists. Only the arrival of a NEW task clears it.
    // v12.69 (B14): drawn from THIS Prop's own lines. Selecting another Prop kept the first one's trail on screen
    // under the second one's name.
    const st = $("btl-steps");
    if (st) {
      st.innerHTML = "";
      if (b) for (const line of propStepsOf(b.project).lines) st.appendChild(propStepRow(line));
    }
    if (b && b.current) btlStepsOpen = false;
    btlStepsFor = runKey;
    paintStepsFold();
  }
  const on = $("mode").value === "butler";
  $("butler-desk").classList.toggle("hidden", !on);
  // The Prop menu belongs to the desk: it closes with it, and it is offered only while a Prop exists to pick.
  if (!on) { btlPickClose(false); return; }
  $("btl-who").disabled = !propList.length;
  $("btl-deskface").classList.toggle("btl-nopick", !propList.length);
  if (!propList.length) btlPickClose(false);
  // No Prop owns the open folder: say so, rather than leaving the previous
  // Prop's identity, queue and current task standing as if they were this
  // folder's. The body is hidden because every view in it is about a Prop, except SETUP's ALL PROPS (v12.75).
  btlViewsReach();
  if (!b) {
    const t = AT();
    $("btl-conn").textContent = "";
    $("butler-state").textContent = "no Prop";
    $("butler-state").className = "loopphase off";
    $("butler-state").title = "";
    $("butler-name").textContent = t ? t.name : "—";
    $("butler-folder").textContent = t
      ? "no Prop works in this folder. Make one in the roster, or open a folder that has one."
      : "no folder open.";
    // Paired with the un-hide beside the spend figure below: a chip hidden
    // here that nothing shows again would stay hidden for the rest of the
    // session, which is the §4.2 #17 trap in miniature.
    $("btl-chip-spend").classList.add("hidden");
    $("btl-stop").classList.add("hidden");
    return;
  }
  $("butler-name").textContent = b.name;
  $("butler-folder").textContent = b.path;
  btlConnLine(b.project);
  // Rebuilt rather than patched: a sprite is a dozen nodes and the desk is
  // painted on a status frame, not per token.
  const paintFace = (id, size) => {
    const host = $(id);
    if (!host) return;
    host.textContent = "";
    host.appendChild(propFace(b, size));
  };
  paintFace("btl-deskface", 30);
  paintFace("btl-trailface", 18);
  const working = propIsWorking(b.project);
  $("butler-state").textContent = propStateWord(b);
  $("butler-state").className = "loopphase " + (working ? "on" : "off");
  // Next version: the reason in full (the roster row says it too).
  $("butler-state").title = !b.halted && !working && b.engine_wait ? b.engine_wait : "";

  // The running task, from the server's own report rather than guessed from
  // the queue, which cannot contain it: it is taken off when it starts.
  const cur = working ? b.current : null;
  $("btl-now").classList.toggle("hidden", !cur);
  $("btl-idle").classList.toggle("hidden", !!cur);
  $("btl-stop").classList.toggle("hidden", !cur);
  if (cur) {
    $("btl-now-goal").textContent = cur.goal;
    foldGoal($("btl-now-goal"), "now:" + b.project + "#" + cur.id);
    const why = cur.src === "watch" ? "Started by a file change in the project"
      : cur.src === "sched" ? "Started by a schedule"
      // v12.30: a support turn, queued by PROMPIT when questions wait.
      : cur.src === "support" ? "Started by questions in the support channel"
      // The issue desk's sorting turn, queued by PROMPIT when tickets wait to be sorted.
      : cur.src === "issues" ? "Started by tickets on the issue desk waiting to be sorted"
      // v12.34: queued by PROMPIT when new messages arrive in a channel this Prop reads.
      : cur.src === "discord" ? "Started by new messages in a Discord channel"
      // v12.50: and in Telegram.
      : cur.src === "telegram" ? "Started by new messages in Telegram"
      : cur.src === "slack" ? "Started by new messages in Slack"
      : cur.src === "email" ? "Started by your email"
      // v12.74: /image in a Discord hall or in Telegram; the picture goes back there.
      : cur.src === "image" ? "Started by /image in a chat; the picture goes back there"
      // v12.85: and /video; the video goes back there once it is approved.
      : cur.src === "video" ? "Started by /video in a chat; the video goes back there once you approve it"
      : "Queued by you";
    $("btl-now-why").textContent = why;
  }

  // Spend, on the strip, so it is legible from every view rather than only
  // from the one that owns the slider.
  const ceil = (b.ceilingM || 0) * 1000000;
  const spent = Math.max(0, ceil - (b.remaining ?? ceil));
  $("btl-chip-spend").textContent = (spent >= 1e9 ? propTokWords(spent) : kfmt(spent)) + " / " + ceilWords(b.ceilingM || 0);
  $("btl-chip-spend").classList.remove("hidden");   // the empty state above hides it

  const q = $("butler-queue");
  q.innerHTML = "";
  if (!b.queue || !b.queue.length) {
    const e = document.createElement("div");
    e.className = "empty"; e.textContent = "The queue is empty.";
    q.appendChild(e);
  }
  for (const t of (b.queue || [])) {
    const row = document.createElement("div");
    row.className = "btl-task";
    const src = document.createElement("span");
    src.className = "btl-src"; src.textContent = String(t.src || "typed").toUpperCase();
    const g = document.createElement("span");
    g.className = "btl-goal"; g.textContent = t.goal;
    foldGoal(g, "q:" + b.project + "#" + t.id);
    if (t.profile) {
      // The profile it will run under, on the row itself: a queue holding
      // tasks for two models should say so before the engine reloads.
      const pf = document.createElement("span");
      pf.className = "btl-src prof-badge"; pf.textContent = "⚙ " + t.profile; pf.title = "engine profile";
      g.appendChild(document.createTextNode(" ")); g.appendChild(pf);
    }
    const x = document.createElement("button");
    x.className = "btl-x"; x.textContent = "×"; x.title = "Take this off the queue";
    x.onclick = () => {
      post("/api/butler/task/drop", { project: b.project, id: t.id })
        .then(refreshProps).catch(oops);
    };
    row.appendChild(src); row.appendChild(g); row.appendChild(x);
    q.appendChild(row);
  }
  $("butler-qcount").textContent = (b.queued || 0) + " waiting";
  paintPropCounts();
  renderPropSettings();
  renderPropActive();
  renderPropDone();
  // v12.30: the support queue follows the desk's status frames while its view is open.
  if (propViewNow === "support") loadPropSupport(false).catch(() => {});
  if (propViewNow === "issues") loadPropIssues(false).catch(() => {});
  // Last: it decides whether to tick from the state everything above has just
  // painted, and it paints once itself so the figure is right immediately
  // rather than a second late.
  syncPropTimer();
}

/** The counts on the switch, so a queue filling up or a task finishing is
 *  visible from whichever view you are in. A zero is hidden rather than shown:
 *  a row of noughts is a row of nothing. */
function paintPropCounts() {
  const b = propCurrent();
  const set = (id, n, live) => {
    const el = $(id);
    if (!el) return;
    el.textContent = String(n);
    el.classList.toggle("hidden", !n);
    el.classList.toggle("live", !!live);
  };
  const running = b && propIsWorking(b.project) ? 1 : 0;
  set("btl-n-now", running, true);
  // v12.55: the TASKS button counts what runs plus what waits, green while one runs. QUEUED's own
  // header says "N waiting" in words; ACTIVE's keeps its count of standing triggers below.
  set("btl-n-tasks", running + ((b && b.queued) || 0), !!running);
  set("btl-n-done", propDone.length, false);
  // Standing triggers that are ON. A schedule switched off by the failure
  // backoff still exists and still shows in the list, but it is not what
  // "active" means, and counting it would say this Prop works on its own
  // when it no longer does.
  const scheds = (b && b.schedules) || [];
  // Prop: Set a reminder when asked: ON reminders count too.
  const live = scheds.filter((s) => s && s.on).length + (b && b.watch && b.watch.on ? 1 : 0)
    + ((b && b.reminders) || []).filter((r) => r && r.on).length;
  set("btl-n-active", live, false);
}

/** The step trail of the task in flight, in the NOW view. It is the same
 *  SHELL_OUTPUT the loop already emits; before this it went only to the shell
 *  pane, which Prop mode does not show. */
/** Whether the trail is open. Sticky for the length of a task, so a reader
 *  who opened it is not shut again by the next line arriving. */
let btlStepsOpen = false;

function toggleSteps() {
  btlStepsOpen = !btlStepsOpen;
  paintStepsFold();
}

/* The live timer on CURRENT TASK.
 *
 * Its own ticker, because the app's existing one is driven by `AT().running` —
 * a tab's run — and a Prop has no tab at all. Started only while a task is
 * actually running AND the desk is on screen, and cleared the moment either
 * stops being true, so an idle PROMPIT ticks nothing.
 *
 * setInterval, not requestAnimationFrame: rAF does not fire in a background
 * tab, and a Prop run is precisely the thing you leave in one (§4.2h). */
let btlTimer = null;
/** Whether the clock is wanted now: Prop mode, and the selected Prop has a task running. One owner of the condition. */
function propTimerLive() {
  const b = propCurrent();
  return $("mode").value === "butler" && b && propIsWorking(b.project) &&
    b.current && b.current.started;
}
function syncPropTimer() {
  const live = propTimerLive();
  if (live && !btlTimer) btlTimer = setInterval(paintPropTimer, 1000);
  if (!live && btlTimer) { clearInterval(btlTimer); btlTimer = null; }
  paintPropTimer();
}
function paintPropTimer() {
  // v12.75 (review g7 H10): syncPropTimer is called when the desk is drawn, and switching to another mode draws no desk,
  // so the interval it started outlived Prop mode and ticked every second in Pump, Pep and CLI for the rest of the session
  // (the comment above promises an idle PROMPIT ticks nothing). A tick that finds the clock no longer wanted ends it.
  if (btlTimer && !propTimerLive()) { clearInterval(btlTimer); btlTimer = null; }
  const wrap = $("btl-trailtimewrap"), el = $("btl-trailtime");
  if (!wrap || !el) return;
  const b = propCurrent();
  // Read at paint time, never captured: the task can end between two ticks,
  // and a captured start would go on counting for one that is over.
  const started = b && propIsWorking(b.project) && b.current ? b.current.started : 0;
  wrap.classList.toggle("hidden", !started);
  el.textContent = started ? fmtDur(Date.now() - started) : "";
}

function paintStepsFold() {
  const host = $("btl-steps"), wrap = $("btl-trailwrap");
  if (!host || !wrap) return;
  const n = host.children.length;
  wrap.classList.toggle("hidden", n === 0);
  host.classList.toggle("hidden", !btlStepsOpen);
  $("btl-trailcar").textContent = btlStepsOpen ? "▾" : "▸";
  $("btl-trailn").textContent = n + (n === 1 ? " step" : " steps");
  // The newest line, not the first: what it is doing NOW is the thing worth
  // seeing without opening anything.
  const last = host.lastChild;
  propStepText($("btl-trailnow"), btlStepsOpen || !last ? "" : (last.__line ?? last.textContent));
  if (btlStepsOpen) host.scrollTop = host.scrollHeight;
}

/** A line of a Prop's trail into `el`: a string as plain text (it can carry a file's name, an error or a finish line's
 *  label), or an array of PROMPIT's own parts with green dot separators (sepText). */
function propStepText(el, line) {
  if (Array.isArray(line)) sepText(el, line);
  else el.textContent = line;
}
/** One row of a Prop's trail, remembering its line for the folded trail's newest-line preview. */
function propStepRow(line) {
  const row = document.createElement("div");
  propStepText(row, line);
  row.__line = line;
  return row;
}
/** One line of a Prop's progress (v12.69, B14): kept in that Prop's trail, drawn only when it is the one selected.
 *  `line` as propStepText takes it. */
function notePropStep(project, line) {
  const e = propStepsOf(project);
  e.lines.push(line);
  if (e.lines.length > 200) e.lines.splice(0, e.lines.length - 200);
  const sel = propCurrent();
  if (sel && sel.project === project) pushPropStep(line);
}

function pushPropStep(line) {
  const host = $("btl-steps");
  if (!host) return;
  const at = host.scrollTop + host.clientHeight >= host.scrollHeight - 4;
  host.appendChild(propStepRow(line));
  while (host.children.length > 200) host.removeChild(host.firstChild);
  if (at) host.scrollTop = host.scrollHeight;
  paintStepsFold();
}

/* ---------------------------- B: what it SAID ----------------------------
 *
 * A Prop's reply has ALWAYS been stored. runGeneration saves the transcript
 * to the project's chat whether or not a socket is attached, which is exactly
 * why it used to turn up in the other modes (it no longer does, v12.37). I said earlier that it could not be shown
 * here; that was wrong, and it conflated the reply with the REASONING, which
 * genuinely is stored nowhere and cannot be shown anywhere.
 *
 * One collapsed row per turn. Nothing is rendered open, so a Prop with a
 * hundred tasks behind it costs a hundred rows rather than a hundred screens.
 * The pairing is the point: a user turn is the task, the assistant turn under
 * it is the answer, so they are folded together. */
let propChat = [];
const BTL_CHAT_OPEN = {};

async function loadPropChat() {
  const b = propCurrent();
  if (!b) { propChat = []; renderPropChat(); return; }
  let msgs;
  try {
    const r = await api("/api/chat?project=" + encodeURIComponent(b.project));
    msgs = (r.ok && r.data.messages) || [];
  } catch (e) { msgs = []; }
  // v12.75 (review g7 H6): the Prop is asked again after the wait. A quick switch from one Prop to another left the first
  // one's transcript, arriving late, drawn under the second's name.
  const now = propCurrent();
  if (!now || now.project !== b.project) return;
  propChat = msgs;
  renderPropChat();
}

/** Which finished task a transcript turn belongs to: the one whose record
 *  brackets the turn's timestamp (a Prop runs one task at a time), else
 *  the one whose goal is the turn's text. null when neither fits, and then
 *  the turn simply has no trail and no reasoning to show. */
function propTaskForTurn(ts, ask) {
  const slack = 15000;
  const byTime = propDone.find((t) => ts && t.started && ts >= t.started - slack && ts <= (t.finished || Date.now()) + slack);
  if (byTime) return byTime;
  return propDone.find((t) => t.goal === ask) || null;
}

/** v12.64: the task a transcript pair is. Turns a Prop task stored since v12.64 carry its stamp (`task`: its id and
 *  start), which names one record exactly: from the list when it is there, else from BTL_TASK_REC once fetched, else
 *  a stub with the id, so its trail and reasoning still load by id. An older, unstamped pair is placed by the clock,
 *  as before (propTaskForTurn), and shows no figures: a guess is not a measurement. */
const BTL_TASK_REC = {};
function btlTaskOfPair(project, pair) {
  const s = pair.stamp;
  if (!s) return propTaskForTurn(pair.ts, pair.ask);
  return propDone.find((t) => t.id === s.id && t.started === s.started) || BTL_TASK_REC[project + "#" + s.id + "#" + s.started]
    || { id: s.id, started: s.started, stub: true };
}

/** How a task ended, in words (v12.64), for TRANSCRIPTS' figures. */
function btlStopWords(stop) {
  return {
    done_verified: "done, finish line passed", done_unverified: "done, not checked (no finish line)", done: "done",
    budget_time: "stopped: time budget", budget_cycles: "stopped: cycle budget", budget_tokens: "stopped: token budget",
    no_progress: "stopped: no progress", halted: "stopped by you", contained: "stopped by PROMPIT (boundary)",
    error: "failed: an error", "rules-unsealed": "not run: rules not sealed", "profile-refused": "not run: engine profile refused",
    refused: "not run",
  }[stop] || String(stop || "");
}

/** The figures under a stamped pair's title (v12.64): how long, the tokens charged against the daily limit, the files
 *  it changed, what became of the replies it held, and how it ended. From the task record only. */
function btlTaskFigures(t) {
  const p = t.provenance;
  const files = p && Array.isArray(p.touched) ? p.touched.length + (Number(p.touched_over) || 0) : null;
  const ob = t.outbox;
  return [
    "task #" + t.id,
    t.finished && t.started ? fmtDur(t.finished - t.started) : null,
    t.tokens ? fmtTok(t.tokens) + " tokens charged" : null,
    files === null ? null : files + (files === 1 ? " file changed" : " files changed"),
    ob && ob.held ? ob.released + " of " + ob.held + " held " + (ob.held === 1 ? "reply" : "replies") + " released" : null,
    btlStopWords(t.stop),
  ];
}

/** The figures line for one pair. A record not in the list yet is either one the task has not saved yet (it is
 *  written after the task's last DONE, and the next list brings it: btlFillFigures) or one older than the 40 the list
 *  holds, fetched once by id. Never fetched while the list is short: then a missing record is a new one, not a gone one. */
function btlTaskFigLine(project, pair, task) {
  if (!pair.stamp || !task) return null;
  const line = document.createElement("div");
  line.className = "btl-taskfig";
  if (!task.stub) { line.appendChild(metaStrip(btlTaskFigures(task))); return line; }
  line.appendChild(metaStrip(["task #" + task.id]));
  line.dataset.stub = task.id + "#" + task.started;
  const key = project + "#" + task.id + "#" + task.started;
  const older = propDone.length >= 40 && propDone.every((t) => (t.started || 0) > task.started);
  if (older && !(key in BTL_TASK_REC)) {
    BTL_TASK_REC[key] = null;
    api("/api/butler/task?project=" + encodeURIComponent(project) + "&id=" + task.id).then((r) => {
      const rec = r && r.ok && r.data && r.data.task;
      // The same id after a Prop was removed and made again is a different task: only its own start matches.
      BTL_TASK_REC[key] = rec && rec.started === task.started ? rec : false;
      btlFillFigures();
    }).catch(() => {});
  }
  return line;
}
/** Every figures line still waiting for its record gets it, in place, from the list or a fetched record: no redraw of
 *  the transcript, which would lose a selection. */
function btlFillFigures() {
  const b = propCurrent();
  for (const line of document.querySelectorAll("#butler-chat .btl-taskfig[data-stub]")) {
    const [id, started] = String(line.dataset.stub).split("#").map(Number);
    const fetched = b ? BTL_TASK_REC[b.project + "#" + id + "#" + started] : null;
    const t = propDone.find((x) => x.id === id && x.started === started) || fetched;
    if (t === false) { delete line.dataset.stub; line.replaceChildren(metaStrip(["task #" + id, "its record is no longer kept"])); continue; }
    if (!t) continue;
    delete line.dataset.stub;
    line.replaceChildren(metaStrip(btlTaskFigures(t)));
  }
}
const BTL_CHAT_LOADED = {};
/** Next version: when a task ends with its TRANSCRIPTS row open, the stored row that replaces it opens too and fills its
 *  THINKING card from the log at once (fill), so the card stays on screen. The task record that read is timed by is
 *  written a moment after the reply is stored, so until the log answers, that row (the newest, its user turn stamped
 *  `ts`) draws the reasoning the live row held. Page memory only. */
let btlEndedThink = null;
/** The run in flight, per Prop project: what has streamed so far. */
// v12.75 (review g7 H14): keyed by the Prop's project, a folder name off disk. With no prototype, a folder called
// `__proto__` is a key like another instead of Object.prototype (whose fields a streamed reply was then appended to).
const BTL_LIVE = Object.create(null);
// Paced like the chat's streaming redraw (v11.92, pacedRedraw), and for the
// project that streamed LAST: one Prop runs at a time.
let btlLiveProject = "";
const btlLivePace = pacedRedraw(() => {
  const project = btlLiveProject;
  const sel = propCurrent();
  if (!sel || sel.project !== project || propViewNow !== "chat") return;
  const body = document.querySelector("#butler-chat .btl-fold[data-live] .mbody");
  const live = BTL_LIVE[project];
  if (!body || !live) { renderPropChat(); return; }
  renderBody(body, live.content || "", live.streaming, live.think || "", live.parts, live.liveTool, true, live.acts);
  const tag = document.querySelector("#butler-chat .btl-fold[data-live] .btl-tag");
  if (tag) sepText(tag, live.streaming ? "live · " + blockCount(live.content || "") : blockCount(live.content || ""));
});
function renderPropLiveSoon(project) {
  btlLiveProject = project;
  btlLivePace.soon();
}
function renderPropChat() {
  btlLivePace.cancel();   // this draws the live row too, from BTL_LIVE
  const host = $("butler-chat");
  if (!host) return;
  host.innerHTML = "";
  // Turns are paired: the task, then the reply to it. normalizeTranscript
  // guarantees they alternate and never start on an assistant turn, so this
  // walk cannot drift out of step.
  const pairs = [];
  for (let i = 0; i < propChat.length; i++) {
    const m = propChat[i];
    if (!m || m.role !== "user") continue;
    const next = propChat[i + 1];
    pairs.push({ ask: String(m.content || ""), ts: Number(m.ts) || 0, say: next && next.role === "assistant" ? String(next.content || "") : "",
                 parts: next && next.role === "assistant" ? next.parts : undefined,
                 acts: next && next.role === "assistant" ? next.acts : undefined,
                 // The reply's stamp first: a task that ended with no reply leaves its turn to be merged with the next
                 // task's (normalizeTranscript), and that merged turn keeps the FIRST stamp; the reply names its own.
                 stamp: (next && next.role === "assistant" ? next.task : null) || m.task || null });
  }
  const b = propCurrent();
  // The live row (v11.38): the run in flight, first, drawn by the same
  // renderer. Dropped once the stored transcript carries the turn.
  const live = b ? BTL_LIVE[b.project] : null;
  if (live && !live.streaming && pairs.length && pairs[pairs.length - 1].say && pairs[pairs.length - 1].say.length >= (live.content || "").length) {
    delete BTL_LIVE[b.project];
    // Next version: the stored row opens or folds as the live row was (btlEndedThink).
    BTL_CHAT_OPEN.p0 = BTL_CHAT_OPEN.live !== false;
    btlEndedThink = BTL_CHAT_OPEN.p0 && live.think ? { project: b.project, ts: pairs[pairs.length - 1].ts, think: live.think } : null;
  }
  const liveNow = b ? BTL_LIVE[b.project] : null;
  if (liveNow) {
    const wrap = document.createElement("div");
    wrap.className = "btl-fold" + (BTL_CHAT_OPEN.live === false ? "" : " open");
    wrap.dataset.live = "1";
    const head = document.createElement("div");
    head.className = "btl-foldhd";
    const car = document.createElement("span");
    car.className = "btl-car"; car.textContent = "▸";
    const txt = document.createElement("span");
    txt.className = "btl-foldtxt";
    txt.textContent = (b.current && b.current.goal ? String(b.current.goal).split("\n")[0] : "the task in flight") || "the task in flight";
    const tag = document.createElement("span");
    tag.className = "btl-tag";
    sepText(tag, liveNow.streaming ? "live · " + blockCount(liveNow.content || "") : blockCount(liveNow.content || ""));
    head.appendChild(car); head.appendChild(txt); head.appendChild(tag);
    const foldbody = document.createElement("div");
    foldbody.className = "btl-foldbody";
    const body = document.createElement("div");
    body.className = "mbody btl-mbody";
    body.dataset.foldkey = "btl:live:" + b.project;
    renderBody(body, liveNow.content || "", liveNow.streaming, liveNow.think || "", liveNow.parts, liveNow.liveTool, true, liveNow.acts);
    foldbody.appendChild(body);
    wrap.appendChild(head); wrap.appendChild(foldbody);
    focusRow(head).onclick = () => {
      BTL_CHAT_OPEN.live = !wrap.classList.contains("open");
      wrap.classList.toggle("open", BTL_CHAT_OPEN.live);
    };
    host.appendChild(wrap);
  }
  if (!pairs.length) {
    if (liveNow) return;
    const e = document.createElement("div");
    e.className = "empty"; e.textContent = "Nothing said yet.";
    host.appendChild(e);
    return;
  }
  pairs.reverse();
  pairs.forEach((pair, idx) => {
    const key = "p" + idx;
    const wrap = document.createElement("div");
    wrap.className = "btl-fold" + (BTL_CHAT_OPEN[key] ? " open" : "");
    const head = document.createElement("div");
    head.className = "btl-foldhd";
    const car = document.createElement("span");
    car.className = "btl-car"; car.textContent = "▸";
    const txt = document.createElement("span");
    // textContent throughout: this is model output and a filename can carry
    // anything (§3). There is no innerHTML anywhere on this path.
    txt.className = "btl-foldtxt"; txt.textContent = pair.ask.split("\n")[0] || "(no task text)";
    const tag = document.createElement("span");
    tag.className = "btl-tag";
    tag.textContent = pair.say ? blockCount(pair.say) : "no reply";
    head.appendChild(car); head.appendChild(txt); head.appendChild(tag);
    wrap.appendChild(head);
    const task = b ? btlTaskOfPair(b.project, pair) : null;
    const fig = b ? btlTaskFigLine(b.project, pair, task) : null;
    if (fig) wrap.appendChild(fig);
    const foldbody = document.createElement("div");
    foldbody.className = "btl-foldbody";
    // The same renderer the project chat uses (v11.37): the THINKING card,
    // prose, and the folded action groups, in the order they happened. The
    // fold key is per Prop and per turn so the accordion state survives a
    // status-frame repaint.
    const body = document.createElement("div");
    body.className = "mbody btl-mbody";
    body.dataset.foldkey = "btl:" + (b ? b.project : "") + "#" + idx;
    const carried = idx === 0 && b && btlEndedThink && btlEndedThink.project === b.project && btlEndedThink.ts === pair.ts ? btlEndedThink.think : "";
    renderBody(body, pair.say || "(this turn produced no reply)", false, carried, pair.parts, undefined, true, pair.acts);
    foldbody.appendChild(body);
    // What it DID, from the task record, under what it said.
    const trail = document.createElement("div");
    trail.className = "btl-trailunder";
    foldbody.appendChild(trail);
    wrap.appendChild(foldbody);
    const loadKey = (b ? b.project : "") + "#" + (task ? task.id : "-") + "#" + idx;
    const fill = async () => {
      if (!task || BTL_CHAT_LOADED[loadKey]) return;
      BTL_CHAT_LOADED[loadKey] = true;
      const r = await api("/api/butler/thinking?project=" + encodeURIComponent(b.project) + "&id=" + task.id).catch(() => null);
      if (r && r.ok && r.data && Array.isArray(r.data.steps)) {
        const d = r.data;
        const think = d.steps.map((s) => "[cycle " + s.cycle + " · step " + s.step + "]\n" + s.text).join("\n\n")
          + (d.truncated ? "\n\n[… the rest of this task's reasoning is over the display cap]" : "");
        if (think) renderBody(body, pair.say || "(this turn produced no reply)", false, think, pair.parts, undefined, true, pair.acts);
        else if (d.rotated) {
          const n = document.createElement("div");
          n.className = "hint"; n.textContent = "Reasoning no longer on disk: thinking.log keeps one rotated generation and this task is older than it.";
          foldbody.insertBefore(n, body);
        }
      }
      await loadTrail(task.id, trail).catch(() => {});
    };
    focusRow(head).onclick = () => {
      BTL_CHAT_OPEN[key] = !BTL_CHAT_OPEN[key];
      wrap.classList.toggle("open", !!BTL_CHAT_OPEN[key]);
      if (BTL_CHAT_OPEN[key]) fill().catch(oops);
    };
    if (BTL_CHAT_OPEN[key]) fill().catch(oops);
    host.appendChild(wrap);
  });
}

/** How much is in a reply, said in a unit that cannot be mistaken for a token
 *  count. §4.2g: a token figure on a fold summary reads as a rival counter to
 *  the ones in the header, which is what made four numbers unreadable. */
function blockCount(text) {
  const fences = (text.match(/```/g) || []).length;
  const blocks = Math.floor(fences / 2);
  const lines = text.split("\n").length;
  return blocks ? blocks + " block" + (blocks === 1 ? "" : "s") : lines + " lines";
}

/** The Prop whose finished tasks `propDone` holds (v12.75, review g7 H6): "" for none. The list is replaced when an
 *  answer arrives, so for a moment after a switch it is still the PREVIOUS Prop's; forgetTask and clearPropTasks send ids. */
let propDoneFor = "";
async function refreshPropDone() {
  const b = propCurrent();
  if (!b) { propDone = []; propDoneFor = ""; renderPropDone(); return; }
  const r = await api("/api/butler/tasks?project=" + encodeURIComponent(b.project) + "&limit=40").catch(() => null);
  // v12.75 (review g7 H6): the Prop is asked again after the wait. An answer for one that is no longer the selected one is
  // dropped: it replaced the new Prop's list, and the delete buttons then sent the old Prop's ids for the new Prop.
  const now = propCurrent();
  if (!now || now.project !== b.project) return;
  propDone = (r && r.ok && r.data.tasks) || [];
  propDoneFor = b.project;
  renderPropDone();
  btlFillFigures();
}

/** What renderPropDone last drew (v12.69, P8). */
let propDoneDrawn = "";
function renderPropDone() {
  const host = $("butler-done");
  if (!host) return;
  // v12.69 (P8): drawn again only when something in it changed. Every status frame (every few seconds) rebuilt the list
  // and fetched each open trail again, so a trail being read jumped back to its top.
  const pb0 = propCurrent(), pk0 = (id) => propOpenKey(pb0 ? pb0.project : "", id);
  const drawn = (pb0 ? pb0.project : "") + "\n" + JSON.stringify(propDone) + "\n" + propDone.map((t) => PROP_OPEN[pk0(t.id)] ? 1 : 0).join("");
  if (drawn === propDoneDrawn && host.childElementCount) return;
  propDoneDrawn = drawn;
  host.innerHTML = "";
  if (!propDone.length) {
    const e = document.createElement("div");
    e.className = "empty"; e.textContent = "Nothing finished yet.";
    host.appendChild(e);
  }
  const pb = propCurrent(), pk = (id) => propOpenKey(pb ? pb.project : "", id);
  for (const t of propDone) {
    const row = document.createElement("div");
    row.className = "btl-task";
    row.style.flexDirection = "column";
    row.style.cursor = "pointer";
    const head = document.createElement("div");
    // Narrow windows: wrapping, so in a narrow panel the goal moves under its caret instead of shrinking to a sliver.
    head.style.cssText = "display:flex;flex-wrap:wrap;align-items:flex-start;gap:9px;width:100%";
    const caret = document.createElement("span");
    caret.className = "btl-src"; caret.textContent = PROP_OPEN[pk(t.id)] ? "▾" : "▸";
    const g = document.createElement("span");
    g.className = "btl-goal"; g.textContent = t.goal;
    // Folded with the row (v11.39): a closed row shows two lines of the goal,
    // an open one the whole of it. No separate toggle, so the row has one.
    foldGoal(g, "d:" + pk(t.id), !!PROP_OPEN[pk(t.id)]);
    // How it ended, how many steps, how long, what it cost. A record written
    // before tokens were kept has no figure, and shows nothing rather than a
    // zero that would read as "it was free".
    const meta = metaStrip([
      t.stop,
      t.steps + (t.steps === 1 ? " step" : " steps") + (t.steps_over ? " (+" + t.steps_over + " not recorded)" : ""),
      fmtDur((t.finished || 0) - (t.started || 0)),
      t.tokens ? fmtTok(t.tokens) : null,
      // Share of the run's context traffic that was the model's own writing.
      // Absent on records from before it was measured: absent means "not
      // measured", never 0%.
      typeof t.workShare === "number" ? t.workShare + "% work" : null,
      // The profile it ran under and the engine swap it cost (v11.19).
      t.profile ? "⚙ " + t.profile + (t.switchMs ? " (+" + fmtDur(t.switchMs) + " swap)" : "") : null,
    ]);
    const x = document.createElement("button");
    x.className = "btl-x"; x.textContent = "×"; x.title = "Delete this task from the history";
    // stopPropagation, or deleting a row also toggles the one that takes its
    // place: the click would fall through to the row handler below.
    x.onclick = (e) => { e.stopPropagation(); forgetTask(t).catch(oops); };
    head.appendChild(caret); head.appendChild(g); head.appendChild(x);
    row.appendChild(head);
    // The figures on their own line, wrapping: on one row with the goal they
    // pushed × off the end and the goal into a sliver (v11.39).
    meta.classList.add("btl-donemeta");
    row.appendChild(meta);
    if (PROP_OPEN[pk(t.id)]) {
      const body = document.createElement("div");
      body.className = "btl-trail";
      body.textContent = "loading…";
      row.appendChild(body);
      loadTrail(t.id, body).catch(oops);
    }
    focusRow(row).onclick = (e) => {
      if (e.target && e.target.closest(".btl-trail")) return;   // scrolling the trail is not a toggle
      PROP_OPEN[pk(t.id)] = !PROP_OPEN[pk(t.id)];
      renderPropDone();
    };
    host.appendChild(row);
  }
  $("butler-dcount").textContent = propDone.length;
  // Offered only when there is more than one, for the same reason Save all is:
  // a "clear" beside a single row is a slower way to press the × next to it.
  const clr = $("butler-clear");
  if (clr) {
    clr.classList.toggle("hidden", propDone.length < 2);
    clr.textContent = "Clear done (" + propDone.length + ")";
  }
}

/**
 * Delete one finished task.
 *
 * The confirmation says what deletion does NOT undo. Backups were removed in
 * v4, so the files a task wrote stay written, and a dialog that said only
 * "delete this task?" would invite reading it as an undo.
 */
async function forgetTask(t) {
  const b = propCurrent();
  if (!b) return;
  // v12.75 (review g7 H6): the row belongs to the list on screen, and for a moment after a switch that list is still the
  // previous Prop's: its ids are not this Prop's. Nothing is sent for it; the list redraws when this Prop's answer arrives.
  if (propDoneFor !== b.project) return;
  const ok = await prompitConfirm(
    "Delete this task?",
    (t.goal.length > 160 ? t.goal.slice(0, 160) + "…" : t.goal) + "\n\n"
    + "Its record goes from the history and from disk. Anything it wrote to the project "
    + "stays written: this deletes the task, not its work.",
    "Delete", true);
  if (!ok) return;
  const still = propCurrent();
  if (!still || still.project !== b.project) return;   // the Prop changed while the question was open
  const r = await post("/api/butler/task/forget", { project: b.project, id: t.id }).catch(oops);
  if (r && r.data && r.data.error) { prompitAlert(r.data.error); return; }
  delete PROP_OPEN[propOpenKey(b.project, t.id)];
  await refreshPropDone().catch(() => {});
}

/** Delete the whole history for this Prop. */
async function clearPropTasks() {
  const b = propCurrent();
  if (!b || !propDone.length) return;
  if (propDoneFor !== b.project) return;   // v12.75 (review g7 H6): the list on screen is another Prop's, as in forgetTask
  const ok = await prompitConfirm(
    "Clear the finished tasks?",
    "Deletes all " + propDone.length + " record(s) for " + b.name + ", from the panel and from disk. "
    + "Anything those tasks wrote to the project stays written.\n\n"
    + "The audit log is not touched. It is the record of what was done to your files, "
    + "and there is a separate control for it under Prop.",
    "Delete them", true);
  if (!ok) return;
  const still = propCurrent();
  if (!still || still.project !== b.project) return;   // the Prop changed while the question was open
  // v12.69 (B10): the records shown, which is the number the button and this dialog give.
  const r = await post("/api/butler/tasks/clear", { project: b.project, ids: propDone.map((x) => x.id) }).catch(oops);
  if (r && r.data && r.data.error) { prompitAlert(r.data.error); return; }
  for (const k of Object.keys(PROP_OPEN)) if (k.startsWith(b.project + "#")) delete PROP_OPEN[k];
  await refreshPropDone().catch(() => {});
}

/**
 * Empty the audit log, as its own deliberate act.
 *
 * Kept separate from deleting tasks on purpose. This is the file that answers
 * "what did the model actually do to my project", so it is not something a
 * tidy-up of the task list should quietly take with it.
 */
async function clearPropAudit() {
  const b = propCurrent();
  if (!b) return;
  const ok = await prompitConfirm(
    "Clear the audit log?",
    "The audit log records every cycle, file write, refusal and stop, for this project. "
    + "It is what tells you what a Prop did while you were not watching, and it cannot be recovered.\n\n"
    + "Deleting tasks does not clear it. This does.",
    "Clear the log", true);
  if (!ok) return;
  const r = await post("/api/loop/audit/clear", { project: b.project }).catch(oops);
  if (r && r.data && r.data.error) { prompitAlert(r.data.error); return; }
  toast("Audit log cleared");
}

/** The trail is fetched only when a row is OPENED. Every record at once would
 *  be megabytes, and the panel shows one at a time. */
async function loadTrail(id, host) {
  const b = propCurrent();
  if (!b) return;
  const r = await api("/api/butler/task?project=" + encodeURIComponent(b.project) + "&id=" + id).catch(() => null);
  // v12.69 (B14): the row it was asked for is gone (another Prop selected, the list redrawn).
  if (!host.isConnected) return;
  host.innerHTML = "";
  const task = (r && r.ok && r.data.task) || null;
  const steps = (task && task.steps) || [];
  if (!steps.length) { host.textContent = "(no trail was recorded for this task)"; return; }
  for (const line of steps) {
    const d = document.createElement("div");
    d.textContent = line;                       // textContent: this came off disk
    host.appendChild(d);
  }
  // The record's own count of what its cap refused (steps_over, touched_over).
  const over = [];
  if (task.steps_over) over.push(task.steps_over + " more step" + (task.steps_over === 1 ? "" : "s"));
  if (task.provenance && task.provenance.touched_over) over.push(task.provenance.touched_over + " more touched path" + (task.provenance.touched_over === 1 ? "" : "s"));
  if (over.length) {
    const d = document.createElement("div");
    d.className = "hint";
    d.textContent = "(+" + over.join(", ") + ", not recorded: the record's cap was reached)";
    host.appendChild(d);
  }
  const note = document.createElement("div");
  note.className = "hint";
  note.style.marginTop = "7px";
  note.textContent = "What it DID. What it said, and its reasoning, are under TRANSCRIPTS.";
  host.appendChild(note);
}

/* ---- a Prop's own settings: its ceiling and its schedules ---- */
/* ---------------------------- the desk view ----------------------------
 *
 * One view at a time. The switch is in the PROPS panel, so this is the only
 * thing that decides what the middle column shows.
 *
 * Remembered per project, like the mode: a Prop you watch for its queue and
 * one you watch for its output are different habits, and re-picking on every
 * switch is the kind of small friction that adds up over a day. */
let propViewNow = "tasks";
/* v12.55: ACTIVE TASKS, CURRENT TASK and QUEUED TASKS are one view, TASKS, with a section each. A folder
   that remembered one of the three old ids ("active", "now", "queue") opens on it: propView sends any
   view this list does not hold to TASKS, and the server maps a stored one the same way. */
const BTL_VIEW_NOTE = {
  roster: "Every Prop you have. Click one to put it on the desk.",
  // v12.75: FOLDERS reads FILES, DONE reads LOGS; the keys are the stored view names and stay.
  folders: "The folders Props own, and the open one's files, rollback points and outbox. They show here and in no other mode.",
  tasks: "What it is doing now, what waits its turn, and what makes it work without you.",
  done: "Finished tasks and what each one did.",
  chat: "What it said, one line per task.",
  support: "The support channel's questions: what waits, what is for you, what was answered.",
  issues: "The issue desk: issues by priority (URGENT, HIGH, then the rest), tickets held for you, wishes, and every ticket, newest first.",
  setup: "What applies to every Prop (the engine when the queues run out, the check before leaving, the morning report), then this Prop's own: ceiling, quick answers, profiles.",
};

/** v12.75: what of the desk can show. Every view is about the Prop on the desk except SETUP's ALL PROPS group, so with no
 *  Prop in the open folder the views show only while SETUP is chosen, and then only that group. ONE owner, called by
 *  renderPropDesk and propView. */
function btlViewsReach() {
  const has = !!propCurrent();
  const views = $("btl-views");
  if (views) views.classList.toggle("hidden", !has && propViewNow !== "setup");
  const own = $("btl-setup-prop");
  if (own) own.classList.toggle("hidden", !has);
}
/* ROSTER and FOLDERS are PANEL views (v11.40): choosing one shows its list
   under the switch and leaves the desk on its last view; choosing a desk view
   hides both again. So the roster is on screen only while asked for, and the
   desk never goes blank. Neither is stored as butler_view. */
const BTL_PANEL_VIEWS = new Set(["roster", "folders"]);
let btlPanelView = "roster";     // what the panel shows under the switch, or ""

/** keepPanel: restore a project's desk view without closing ROSTER or
 *  FOLDERS (v11.45). Opening a folder FROM the folders list restores that
 *  folder's desk view, and used to throw the list away as it did. */
function propView(which, keepPanel) {
  if (!BTL_VIEW_NOTE[which]) which = "tasks";
  if (BTL_PANEL_VIEWS.has(which)) btlPanelView = which;
  else { propViewNow = which; if (!keepPanel) btlPanelView = ""; }
  const lit = btlPanelView || propViewNow;
  for (const b of document.querySelectorAll(".btl-sw")) { b.classList.toggle("on", b.dataset.w === lit); b.title = BTL_VIEW_NOTE[b.dataset.w] || ""; }
  for (const v of document.querySelectorAll(".btl-view")) v.classList.toggle("on", v.dataset.w === propViewNow);
  btlViewsReach();
  $("btl-rosterpad").classList.toggle("hidden", btlPanelView !== "roster");
  $("btl-folderspad").classList.toggle("hidden", btlPanelView !== "folders");
  if (btlPanelView === "folders") renderPropFolders();
  placeTree();
  if (btlPanelView === "folders" && AT()) loadOutbox(AT()).catch(() => {});
  if (BTL_PANEL_VIEWS.has(which)) return;
  // Measured AFTER the swap: a box inside display:none has scrollHeight 0, so
  // anything that sizes itself has to be told once it is actually visible.
  // Same reason selectPanel calls growRules (4.1t).
  if (which === "setup") { onPropCeilingInput(); renderPropSettings(); renderProfiles(); }
  if (which === "tasks") renderActiveTasks();
  if (which === "chat") loadPropChat().catch(() => {});
  if (which === "support") loadPropSupport(true).catch(() => {});
  if (which === "issues") loadPropIssues(true).catch(() => {});
  updatePropJump();
  saveProjectPrefs();
}

/* The daily ceiling's slider is STEPPED: its value is an index into these, in millions (1M to 10B). A stored
 * ceiling between two steps (30M) is held as `dataset.exact`, shown as it is, and the slider parks on the nearest
 * step; the delegated input listener (prompit_ui_rail.js) drops it the moment the slider is moved, and only then
 * does a change save a step. The server still clamps. */
const PROP_CEIL_STEPS_M = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];

/** A ceiling in millions, in words: "M" up to 999, "B" from 1,000 (10000 is "10B"). */
function ceilWords(m) { return m >= 1000 ? m / 1000 + "B" : m + "M"; }

/** A token count from a billion on, in the meter's own style: "1.5B", "10B". */
function propTokWords(n) { return (n / 1e9).toFixed(n < 1e10 ? 1 : 0) + "B"; }

/** The ceiling the slider stands for, in millions. */
function propCeilM() {
  const el = $("butler-ceil");
  if (el.dataset.exact) return Number(el.dataset.exact);
  const i = Math.min(PROP_CEIL_STEPS_M.length - 1, Math.max(0, parseInt(el.value, 10) || 0));
  return PROP_CEIL_STEPS_M[i];
}

/** Put a stored ceiling on the slider: the nearest step by ratio, and the exact value kept when it is not one. */
function setPropCeilM(m) {
  const el = $("butler-ceil");
  let best = 0;
  for (let i = 1; i < PROP_CEIL_STEPS_M.length; i++) {
    if (Math.abs(Math.log(PROP_CEIL_STEPS_M[i] / m)) < Math.abs(Math.log(PROP_CEIL_STEPS_M[best] / m))) best = i;
  }
  el.value = String(best);
  if (PROP_CEIL_STEPS_M[best] === m) delete el.dataset.exact; else el.dataset.exact = String(m);
}

function onPropCeilingInput() {
  $("butler-ceil-val").textContent = ceilWords(propCeilM());
  sliderFill("butler-ceil");
  paintPropSpend();
}

/** Saved on CHANGE, not on input: dragging a slider fires input for every
 *  pixel, and each one would be a disk write and a broadcast. */
async function savePropCeiling() {
  const b = propCurrent();
  if (!b) return;
  await post("/api/butler/ceiling", { project: b.project, ceilingM: propCeilM() })
    .catch(() => {});
  await refreshProps();
}

/** The meter reads GREEN while there is room and neutral once it is spent:
 *  "used up", not "danger". A warning in its own hue would be a third colour. */
function paintPropSpend() {
  const b = propCurrent();
  if (!b) return;
  const ceiling = propCeilM() * 1e6;
  const spent = Number(b.spentToday) || 0;
  const pct = ceiling > 0 ? Math.min(100, spent / ceiling * 100) : 0;
  const m = $("butler-meter");
  m.className = "btl-meter" + (pct >= 100 ? " spent" : "");
  m.firstChild.style.width = pct.toFixed(0) + "%";
  const M = (n) => n >= 1e9 ? propTokWords(n) : (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + "M";
  $("butler-spend").textContent = M(spent) + " of " + M(ceiling) + " spent today"
    + (pct >= 100 ? " — this Prop is held until tomorrow" : "");
}

function renderPropSettings() {
  const b = propCurrent();
  if (!b || propViewNow !== "setup") return;
  if (b.ceilingM) {
    setPropCeilM(b.ceilingM);
    $("butler-ceil-val").textContent = ceilWords(b.ceilingM);
  }
  // Assigning .value fires no input event, so the delegated listener never
  // sees a restored ceiling. Paint it here or it shows the previous Prop's.
  sliderFill("butler-ceil");
  paintPropSpend();
  // v12.70: QUICK ANSWERS, from the server's word for this Prop.
  $("butler-quick").checked = !!b.quick;
  $("butler-quick-note").textContent = b.quick
    ? "On: a Discord or Telegram message that needs no work is answered from one call with no tools, under your reply rule, and not held for a TASK_COMPLETE."
    : "Off: every message goes to the task.";
  $("butler-selfsched").checked = !!b.selfsched;
}

/** SELF-SCHEDULING on or off (Prop: Set a reminder when asked), saved on change; the desk then shows what the server kept. */
async function savePropSelfSched() {
  const b = propCurrent();
  if (!b) return;
  await post("/api/butler/selfsched", { project: b.project, on: $("butler-selfsched").checked })
    .catch(() => {});
  await refreshProps();
}

/** QUICK ANSWERS on or off (v12.70), saved on change; the desk then shows what the server kept. */
async function savePropQuick() {
  const b = propCurrent();
  if (!b) return;
  await post("/api/butler/quick", { project: b.project, on: $("butler-quick").checked })
    .catch(() => {});
  await refreshProps();
}

/** A Prop's Discord grants on its desk (v12.6), from the Connectors
 *  settings: fetched once when the desk first needs them, and refreshed
 *  whenever DEPLOY loads (depConnectorsRow keeps DEP_CONN). */
let btlConnAsked = false;
function btlConnLine(project) {
  const el = $("btl-conn");
  if (!el) return;
  if (!DEP_CONN) {
    el.textContent = "";
    if (!btlConnAsked) {
      btlConnAsked = true;
      api("/api/deploy/connectors").then((r) => { if (r && r.ok) { DEP_CONN = r.data; renderPropDesk(); } }).catch(() => {});
    }
    return;
  }
  const p = DEP_CONN.projects.find((x) => x.name === project);
  const names = DEP_CONN.connectors.discord.enabled && p ? p.allowed : [];
  el.textContent = names.length ? "Discord: " + names.join(", ") : "";
  btlIssuesReach(project);
}

/* ---- ISSUES ----
 * An issue desk's tickets and grouped bugs for the folder on the desk. Read from /api/issues when the view opens, after each
 * press, and with the desk's status frames at most every few seconds. A person's words, names and file names are set as text,
 * never as markup or links. */
let btlIssues = null;
let btlIssuesAt = 0;
let btlIssuesFor = "";
let btlIssuesNote = null;
let btlIssuesTab = "bugs";
let btlIssuesDetailsOpen = false;
let btlIssuesFilter = "all";
let btlIssuesQuery = "";
let btlIssuesCopied = "";

/** Explainer behind the ? on ISSUE DESK's header. */
const BTL_ISS_HELP = {
  desk: {
    title: "HOW THE ISSUE DESK WORKS",
    tip: "How PROMPIT sorts tickets and builds the coding-agent digest",
    paras: [
      "Your local Prop automatically reads incoming Discord bug reports, merges duplicates, backfills missing steps or errors from repeat reports, and ranks the most recurring bugs at the top.",
      "Once enough different people report the same bug within your recurrence window — or you press Promote — PROMPIT writes it into a compact local digest folder for your coding agent (Antigravity, Claude Code, Codex, Pipe, or any local agent).",
      "The Prop reads one person's tickets at a time with no tools and never sees attached pictures. Security reports stay in manual review and never enter the digest.",
      "Everything stays local on your machine. Nothing leaves your computer except fixed-word receipts and status notes to your Discord channel.",
    ],
  },
};

/** ISSUES shows only for a folder a Discord channel is read into as an issue desk (from the Connectors settings). */
function btlIssuesReach(project) {
  const sw = $("btl-sw-issues");
  if (!sw) return;
  const desk = !!(DEP_CONN && DEP_CONN.connectors.discord.destinations.some((x) => x.kind === "bot" && x.read && x.read.mode === "issues" && x.read.project === project));
  sw.classList.toggle("hidden", !desk);
  if (!desk && propViewNow === "issues") propView("tasks", true);
}

/** Whether an explainer popover inside ISSUES is open (pauses background refreshes while reading). */
function btlIssuesHelpOpen() {
  const host = $("butler-issues");
  return !!(host && host.querySelector(".hw.open"));
}

async function loadPropIssues(force) {
  const b = propCurrent();
  if (!b) return;
  const now = Date.now();
  if (!force && btlIssuesFor === b.project && now - btlIssuesAt < 5000) return;
  const active = document.activeElement;
  if (!force && btlIssuesFor === b.project && active && active.classList && active.classList.contains("iss-search")) return;
  if (!force && btlIssuesFor === b.project && btlIssuesHelpOpen()) return;
  if (btlIssuesFor !== b.project) {
    btlIssuesNote = null;
    btlIssues = null;
    btlIssuesTab = "bugs";
    btlIssuesDetailsOpen = false;
    btlIssuesFilter = "all";
    btlIssuesQuery = "";
    btlIssuesCopied = "";
    btlIssuesOpen.clear();
  }
  btlIssuesAt = now;
  btlIssuesFor = b.project;
  const r = await api("/api/issues?project=" + encodeURIComponent(b.project)).catch(() => null);
  const cur = propCurrent();
  if (!cur || cur.project !== b.project) return;
  btlIssues = r && r.ok ? r.data : { error: (r && r.data && r.data.error) || "PROMPIT did not answer" };
  renderPropIssues();
}

/** Set a ticket aside or restore it, say what came of it, and read the tickets again. */
async function btlIssuesAside(n, aside) {
  const b = propCurrent();
  if (!b) return;
  const r = await post("/api/issues/aside", { project: b.project, n, aside });
  btlIssuesNote = r.ok
    ? { bad: false, text: aside ? "T-" + n + " set aside. It is deleted in 7 days unless you restore it." : "T-" + n + " restored." }
    : { bad: true, text: (r.data && r.data.error) || "That did not work." };
  await loadPropIssues(true);
}

/** One screenshot, fetched behind the token only when view is pressed, and shown in PROMPIT's own window from a blob
 *  address that is released when the window closes (as OUTBOX's picture is). */
async function btlIssuesShotView(n, shot, label) {
  const b = propCurrent();
  if (!b) return;
  const headers = new Headers();
  if (AUTH) headers.set("X-PROMPIT-Token", AUTH);
  const r = await fetch("/api/issues/shot?project=" + encodeURIComponent(b.project) + "&n=" + encodeURIComponent(n) + "&sha=" + encodeURIComponent(shot.sha), { headers }).catch(() => null);
  if (!r || !r.ok) {
    let e = null;
    if (r) { try { e = await r.json(); } catch (x) { e = null; } }
    await prompitAlert((e && e.error) || "The picture could not be shown.");
    return;
  }
  const blob = await r.blob().catch(() => null);
  if (!blob) { await prompitAlert("The picture could not be shown."); return; }
  const url = URL.createObjectURL(blob);
  const img = $("ask-pic");
  img.src = url;
  img.classList.remove("hidden");
  try { await prompitConfirm("T-" + n + ": " + label, "A picture someone posted with this ticket, as it came. PROMPIT checked what kind of file it is, not what it shows.", "CLOSE", false, true); }
  finally {
    img.classList.add("hidden");
    img.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

/** Delete one screenshot from this desk, after one question; it cannot be undone. */
async function btlIssuesShotDelete(n, shot, label) {
  const b = propCurrent();
  if (!b) return;
  const ok = await prompitConfirm("Delete this picture?", "T-" + n + ", " + label + ". It is deleted from this desk's tickets and from this computer. This cannot be undone.", "DELETE", true);
  if (!ok) return;
  const r = await post("/api/issues/shot/delete", { project: b.project, sha: shot.sha });
  btlIssuesNote = r.ok ? { bad: false, text: "T-" + n + ": " + label + " deleted." } : { bad: true, text: (r.data && r.data.error) || "That did not work." };
  await loadPropIssues(true);
}

/** A ticket's or an added reply's pictures, one line each (its number, type and size) with view and delete, then the notes
 *  on pictures not kept, as text. No picture is fetched here. */
function btlIssuesShots(parent, n, x, el) {
  (x.shots || []).forEach((s, i) => {
    const label = "picture " + (i + 1) + " (" + String(s.ext).toUpperCase() + ", " + Math.max(1, Math.round(s.bytes / 1024)) + " KB)";
    const line = el("div", "sup-acts");
    line.appendChild(el("span", "note", label));
    const v = uiIconButton("btn sm icb", "eye", "View " + label);
    v.onclick = () => btlIssuesShotView(n, s, label).catch(oops);
    const d = uiIconButton("btn sm icb del", "bin", "Delete " + label);
    d.onclick = () => btlIssuesShotDelete(n, s, label).catch(oops);
    line.appendChild(v);
    line.appendChild(d);
    parent.appendChild(line);
  });
  for (const t of x.image_notes || []) parent.appendChild(el("div", "note", t));
}

/** Which issues are open to their tickets in ISSUES (by number), kept while the view is drawn again. */
const btlIssuesOpen = new Set();

/** Write issues/rules.md's starter (never over it). */
async function btlIssuesStarter() {
  const b = propCurrent();
  if (!b) return;
  const r = await post("/api/issues/starter", { project: b.project });
  btlIssuesNote = r.ok
    ? { bad: false, text: r.data && r.data.made ? "issues/rules.md written. It holds only comments: list your product's parts in it, one per line starting with \"- \"." : "issues/rules.md is there already." }
    : { bad: true, text: (r.data && r.data.error) || "That did not work." };
  await loadPropIssues(true);
}

/** Trigger an immediate sorting pass (and optionally re-queue held tickets). */
async function btlIssuesSortNow(retryHeld) {
  const b = propCurrent();
  if (!b) return;
  const r = await post("/api/issues/sort-now", { project: b.project, retry_held: !!retryHeld });
  if (!r.ok) {
    btlIssuesNote = { bad: true, text: (r.data && r.data.error) || "That did not work." };
  } else {
    const d = r.data || {};
    const parts = [];
    if (d.retried) parts.push("Re-queued " + d.retried + " held ticket" + (d.retried === 1 ? "" : "s"));
    if (d.queued) parts.push("Immediate sorting turn queued for this Prop");
    else if (d.waiting > 0) parts.push(d.waiting + " ticket" + (d.waiting === 1 ? "" : "s") + " waiting — a sorting turn is already queued or running, Discord is off, or this folder has no Prop");
    else if (!d.retried) parts.push("Nothing waiting to sort right now");
    btlIssuesNote = { bad: false, text: parts.join(". ") + "." };
  }
  await loadPropIssues(true);
}

/** Copy the agent prompt or digest folder path to clipboard with short confirmation. */
function btlIssuesCopy(text, key, note) {
  if (!navigator.clipboard || !navigator.clipboard.writeText) {
    btlIssuesNote = { bad: true, text: "Clipboard unavailable — open Desk details to copy the path." };
    renderPropIssues();
    return;
  }
  navigator.clipboard.writeText(text).then(() => {
    btlIssuesCopied = key;
    btlIssuesNote = { bad: false, text: note };
    renderPropIssues();
    setTimeout(() => {
      if (btlIssuesCopied === key) {
        btlIssuesCopied = "";
        const cur = document.activeElement;
        if (!(cur && cur.classList && cur.classList.contains("iss-search")) && !btlIssuesHelpOpen()) renderPropIssues();
      }
    }, 2000);
  }).catch(() => {
    btlIssuesNote = { bad: true, text: "Could not copy automatically — open Desk details to copy the path." };
    renderPropIssues();
  });
}

/** One of the operator's actions on ISSUES (POST /api/issues/act); say what came of it and read the tickets again. `done`
 *  words the note from the answer. A press that deletes later asks first, with its own fixed label, before calling this. */
async function btlIssuesAct(body, done) {
  const b = propCurrent();
  if (!b) return;
  const r = await post("/api/issues/act", { project: b.project, ...body });
  btlIssuesNote = r.ok ? { bad: false, text: done(r.data || {}) } : { bad: true, text: (r.data && r.data.error) || "That did not work." };
  await loadPropIssues(true);
}

/** "Not a security report": clear one ticket's flag for good (POST /api/issues/not-security), after one question in red. */
async function btlIssuesNotSecurity(tk) {
  const b = propCurrent();
  if (!b) return;
  if (!(await prompitConfirm("T-" + tk.n + " is not a security report?", "Its flag is cleared and it leaves URGENT; its issue stays URGENT only while another of its tickets is flagged. Nothing flags T-" + tk.n + " again, and this cannot be undone. No reply is posted.", "CLEAR THE FLAG"))) return;
  const r = await post("/api/issues/not-security", { project: b.project, n: tk.n });
  btlIssuesNote = r.ok ? { bad: false, text: "T-" + tk.n + ": not a security report; its flag is cleared." } : { bad: true, text: (r.data && r.data.error) || "That did not work." };
  await loadPropIssues(true);
}

/** Mark an issue fixed in a version the operator types; the first time, one post on the desk says so. It posts and deletes
 *  later, so it asks in red; so does a merge, which cannot be undone. */
async function btlIssuesFixed(is) {
  const ch = btlIssues && btlIssues.channel ? "#" + btlIssues.channel : "the desk";
  const v = await prompitPrompt("Mark I-" + is.n + " fixed?", "Type the version it is fixed in (as 1.2 or v12.108). " + (is.post ? "A post went before, so nothing is posted this time." : "PROMPIT posts once in " + ch + ": \"issue I-" + is.n + " is fixed in version ...\".") + " The issue and its tickets are deleted 30 days from now unless you reopen it.", "", "MARK FIXED", true);
  if (v === null) return;
  await btlIssuesAct({ act: "fixed", n: is.n, version: v.trim() }, (d) => "I-" + is.n + " marked fixed in " + v.trim() + (d.post ? "; the post goes to the desk shortly." : "."));
}

/** Merge an issue into another the operator names; asks which, once. */
async function btlIssuesMerge(is) {
  const v = await prompitPrompt("Merge I-" + is.n + " into which issue?", "Type the other issue's number. Every ticket of I-" + is.n + " joins it, its card stays as it is, and I-" + is.n + " is gone. This cannot be undone.", "", "MERGE", true);
  if (v === null) return;
  const into = Number(String(v).trim().replace(/^I-/i, ""));
  await btlIssuesAct({ act: "merge", n: is.n, into }, () => "I-" + is.n + " merged into I-" + into + ".");
}

/** Merge a suggested duplicate pair directly after a red confirmation. */
async function btlIssuesMergeDirect(fromN, intoN) {
  const ok = await prompitConfirm("Merge I-" + fromN + " into I-" + intoN + "?", "Every ticket of I-" + fromN + " joins I-" + intoN + ", any blank steps or errors carry over, and I-" + fromN + " is gone. This cannot be undone.", "MERGE", true);
  if (!ok) return;
  await btlIssuesAct({ act: "merge", n: fromN, into: intoN }, () => "I-" + fromN + " merged into I-" + intoN + ".");
}

/** One ticket, as every section of ISSUES shows it: its labels, its words, its follow-ups and pictures, set aside. */
function btlIssuesTicket(tk, el, nested) {
  const card = el("div", "tk-card");
  const head = el("div", "tk-head");
  head.appendChild(el("span", "btl-src", "T-" + tk.n));
  if (tk.state === "aside") head.appendChild(el("span", "btl-src", "SET ASIDE"));
  if (tk.security) head.appendChild(el("span", "btl-src iss-urgent", "SECURITY"));
  const label = tk.sort === "detail" ? "NEEDS DETAIL" : tk.sort === "held" ? "HELD" : tk.kind ? tk.kind.toUpperCase() : tk.state === "new" ? "UNSORTED" : "";
  if (label) head.appendChild(el("span", "btl-src" + (tk.sort === "held" || tk.sort === "detail" ? " iss-emph" : ""), label));
  if (!nested && tk.issue) head.appendChild(el("span", "btl-src", "I-" + tk.issue));
  // Parts (sepText): the name is the person's own, so only PROMPIT's separator is green.
  head.appendChild(sepText(el("span", "tk-who"), [tk.author_name || "?", btlSupportWhen(Date.parse(tk.at))]));
  card.appendChild(head);
  card.appendChild(el("div", "tk-text", tk.text));
  if (tk.attachments && tk.attachments.length) card.appendChild(el("div", "tk-meta", "Attached: " + tk.attachments.join(", ")));
  btlIssuesShots(card, tk.n, tk, el);
  for (const f of tk.follow_ups || []) {
    const a = el("div", "tk-fu");
    a.appendChild(el("div", "tk-fu-lbl", "Added " + btlSupportWhen(Date.parse(f.at))));
    a.appendChild(el("div", "tk-text", f.text));
    if (f.attachments && f.attachments.length) a.appendChild(el("div", "tk-meta", "Attached: " + f.attachments.join(", ")));
    btlIssuesShots(a, tk.n, f, el);
    card.appendChild(a);
  }
  const facts = [tk.platform && tk.platform !== "unknown" ? "on " + tk.platform : "", tk.version ? "version " + tk.version : ""].filter(Boolean);
  if (facts.length) card.appendChild(el("div", "tk-meta", "States: " + facts.join(", ") + "."));
  if (tk.held_why) card.appendChild(el("div", "tk-meta", "Held for you: " + tk.held_why + "."));
  if (tk.security && tk.urgent === "unpaged") card.appendChild(el("div", "tk-meta", "Not sent to your phone: the day's 5 alerts had gone."));
  if (tk.receipt === "failed") card.appendChild(el("div", "tk-meta", "The receipt could not be posted."));
  if (tk.note) card.appendChild(el("div", "tk-meta", "Note to them: " + ({ detail: "needs more detail", known: "matches a known issue", fixed: "matches an issue already fixed", question: "reads as a question" }[tk.note.kind] || tk.note.kind) + " (" + ({ due: "waiting", filed: "with the courier", sent: "posted", failed: "could not be posted" }[tk.note.state] || tk.note.state) + ")."));
  if (tk.by_operator && tk.kind === "other") card.appendChild(el("div", "tk-meta", "You marked it other: it is deleted 7 days after."));
  if (tk.cleared_at) card.appendChild(el("div", "tk-meta", "Not a security report: you cleared its flag " + btlSupportWhen(tk.cleared_at) + "."));
  if (tk.state === "aside" && tk.aside_at) card.appendChild(el("div", "tk-meta", "Set aside " + btlSupportWhen(tk.aside_at) + "; deleted 7 days after."));
  const acts = el("div", "tk-acts");
  const press = (text, cls, tip, f) => {
    const p = el("button", cls, text);
    p.type = "button";
    p.title = tip;
    p.onclick = () => f().catch(oops);
    acts.appendChild(p);
  };
  if (tk.state === "new" && !tk.issue) {
    press("Make issue", "btn sm", "Promote T-" + tk.n + " into its own open bug issue", () => btlIssuesAct({ act: "make-issue", t: tk.n }, (d) => "T-" + tk.n + " is I-" + d.issue + " now."));
    if (!(tk.kind === "other" && tk.by_operator)) press("Mark other", "btn sm iss-quiet", "Mark T-" + tk.n + " as off-topic or noise without replying (deleted in 7 days)", async () => {
      if (!(await prompitConfirm("Mark T-" + tk.n + " other?", "It is deleted 7 days from now." + (tk.security ? " It stays marked as a possible security report, and leaves URGENT." : "") + " No reply is posted.", "MARK OTHER"))) return;
      await btlIssuesAct({ act: "other", t: tk.n }, () => "T-" + tk.n + " marked other; it is deleted in 7 days.");
    });
  } else if (tk.state === "new" && tk.issue) {
    press("Split out", "btn sm iss-quiet", "Detach T-" + tk.n + " from I-" + tk.issue + " into its own separate bug issue", () => btlIssuesAct({ act: "split", t: tk.n }, (d) => "T-" + tk.n + " split out into I-" + d.issue + "."));
  }
  if (tk.security) press("Not a security report", "btn sm", "Permanently clear the security flag on T-" + tk.n + " so it leaves manual security review", () => btlIssuesNotSecurity(tk));
  press(tk.state === "aside" ? "Restore" : "Set aside", "btn sm iss-quiet",
    tk.state === "aside" ? "Restore T-" + tk.n + " back to active triage" : "Hide T-" + tk.n + " from triage; deleted in 7 days unless restored",
    () => btlIssuesAside(tk.n, tk.state !== "aside"));
  card.appendChild(acts);
  return card;
}

/** One issue: its card as the first report's labels made it (enriched from repeats), its reporters, and, opened, its tickets. */
function btlIssuesIssue(is, byN, days, el, threshold, hasComponents) {
  const norm = (v) => String(v || "").trim().toLowerCase().replace(/[.!?]+$/, "");
  const isUrgent = is.priority === "urgent";
  const isHigh = !isUrgent && (is.priority === "high" || !!is.pinned);
  const card = el("div", "iss-card");
  const top = el("div", "iss-card-top");
  top.appendChild(el("span", "btl-src", "I-" + is.n));
  if (isUrgent) top.appendChild(el("span", "btl-src iss-urgent", "SECURITY"));
  else if (isHigh && is.state === "open") top.appendChild(el("span", "btl-src iss-live", is.pinned ? "IN DIGEST · PINNED" : "IN DIGEST"));
  if (is.reopened_at) top.appendChild(el("span", "btl-src iss-emph", "REOPENED"));
  if (is.state === "fixed") top.appendChild(el("span", "btl-src iss-emph", "FIXED IN " + is.fixed_in));
  if (is.state === "aside") top.appendChild(el("span", "btl-src", "SET ASIDE"));
  if (is.component && (is.component !== "other" || hasComponents)) top.appendChild(el("span", "btl-src", is.component));
  const right = el("div", "iss-card-right");
  const tkCount = (is.tickets || []).length;
  const repCount = is.reporters_recent;
  const repLabel = isHigh || isUrgent || is.state !== "open"
    ? repCount + " " + (repCount === 1 ? "person" : "people")
    : repCount + " of " + threshold + " people";
  const repSpan = el("span", "iss-rep");
  sepText(repSpan, tkCount ? [repLabel, tkCount + " ticket" + (tkCount === 1 ? "" : "s")] : [repLabel]);
  repSpan.title = is.reporters + " total " + (is.reporters === 1 ? "person" : "people") + ", " + repCount + " in the last " + days + " day(s)";
  right.appendChild(repSpan);
  const when = btlSupportWhen(is.last);
  if (when) right.appendChild(el("span", "", when));
  top.appendChild(right);
  card.appendChild(top);

  card.appendChild(el("div", "iss-title", is.title));
  if (is.what && norm(is.what) !== norm(is.title)) card.appendChild(el("div", "iss-what", is.what));
  if (is.steps || is.error) {
    const facts = el("div", "iss-facts");
    if (is.steps) facts.appendChild(el("div", "note", "Steps: " + is.steps));
    if (is.error) facts.appendChild(el("div", "iss-err", is.error));
    card.appendChild(facts);
  }
  const env = [
    is.platforms && is.platforms.length ? "on " + is.platforms.join(", ") : "",
    is.versions && is.versions.length ? "versions " + is.versions.join(", ") : "",
  ].filter(Boolean);
  if (env.length) card.appendChild(sepText(el("div", "iss-tags-meta"), env));
  if (is.state === "fixed") card.appendChild(el("div", "note", "Fixed in " + is.fixed_in + (is.closed_at ? ", marked " + btlSupportWhen(is.closed_at) : "") + "; deleted with its tickets 30 days after." + (is.post ? " Discord post: " + ({ due: "waiting", filed: "with the courier", sent: "posted", failed: "could not be posted" }[is.post] || is.post) + "." : "")));
  if (is.state === "aside") card.appendChild(el("div", "note", "Set aside" + (is.closed_at ? " " + btlSupportWhen(is.closed_at) : "") + "; deleted with its tickets 30 days after."));

  const acts = el("div", "iss-acts");
  if (tkCount) {
    const open = btlIssuesOpen.has(is.n);
    const t = el("button", "btn sm", (open ? "▾ Hide " : "▸ ") + tkCount + " ticket" + (tkCount === 1 ? "" : "s"));
    t.type = "button";
    t.title = open ? "Hide the Discord tickets grouped under I-" + is.n : "Show the " + tkCount + " original Discord ticket" + (tkCount === 1 ? "" : "s") + " grouped under I-" + is.n;
    t.setAttribute("aria-expanded", open ? "true" : "false");
    t.onclick = () => { if (btlIssuesOpen.has(is.n)) btlIssuesOpen.delete(is.n); else btlIssuesOpen.add(is.n); renderPropIssues(); };
    acts.appendChild(t);
  }
  const press = (parent, text, cls, tip, f) => {
    const p = el("button", cls, text);
    p.type = "button";
    p.title = tip;
    p.onclick = () => f().catch(oops);
    parent.appendChild(p);
  };
  if (is.state === "open") {
    if (!isUrgent && !isHigh) {
      press(acts, "Promote", "btn sm", "Pin I-" + is.n + " so it enters Ready for agent (DIGEST.md) immediately, even before reaching " + threshold + " reporters",
        () => btlIssuesAct({ act: "pin", n: is.n }, () => "I-" + is.n + " promoted into Ready for agent (DIGEST.md)."));
    } else if (!isUrgent && is.pinned) {
      press(acts, "Unpin", "btn sm", "Remove your manual pin; I-" + is.n + " stays in DIGEST.md only if it still meets " + threshold + " reporters",
        () => btlIssuesAct({ act: "unpin", n: is.n }, () => "I-" + is.n + " unpinned."));
    } else if (!isUrgent && !is.pinned) {
      press(acts, "Pin", "btn sm iss-quiet", "Pin I-" + is.n + " to the top of Ready for agent (DIGEST.md)",
        () => btlIssuesAct({ act: "pin", n: is.n }, () => "I-" + is.n + " pinned to the top of Ready for agent (DIGEST.md)."));
    }
    press(acts, "Mark fixed", "btn sm", "Mark I-" + is.n + " fixed in a version you enter, post one notice in Discord, and auto-delete after 30 days",
      () => btlIssuesFixed(is));
    const rightActs = el("div", "iss-acts-right");
    press(rightActs, "Merge", "btn sm iss-quiet", "Merge I-" + is.n + " and all its tickets into another issue number (asks first; cannot be undone)",
      () => btlIssuesMerge(is));
    press(rightActs, "Set aside", "btn sm iss-quiet", "Close I-" + is.n + " without posting to Discord; deleted with its tickets in 30 days unless restored", async () => {
      if (!(await prompitConfirm("Set I-" + is.n + " aside?", "It and its tickets are deleted 30 days from now unless you restore it. No reply is posted.", "SET ASIDE"))) return;
      await btlIssuesAct({ act: "aside", n: is.n }, () => "I-" + is.n + " set aside; deleted with its tickets in 30 days unless restored.");
    });
    acts.appendChild(rightActs);
  } else if (is.state === "fixed") {
    press(acts, "Reopen", "btn sm", "Move I-" + is.n + " back to open bugs",
      () => btlIssuesAct({ act: "reopen", n: is.n }, () => "I-" + is.n + " reopened."));
    const rightActs = el("div", "iss-acts-right");
    press(rightActs, "Set aside", "btn sm iss-quiet", "Move I-" + is.n + " to set aside (deleted in 30 days unless restored)", async () => {
      if (!(await prompitConfirm("Set I-" + is.n + " aside?", "It and its tickets are deleted 30 days from now unless you restore it. No reply is posted.", "SET ASIDE"))) return;
      await btlIssuesAct({ act: "aside", n: is.n }, () => "I-" + is.n + " set aside; deleted with its tickets in 30 days unless restored.");
    });
    acts.appendChild(rightActs);
  } else if (is.state === "aside") {
    press(acts, "Restore", "btn sm", "Restore I-" + is.n + " back to open bugs",
      () => btlIssuesAct({ act: "restore", n: is.n }, () => "I-" + is.n + " restored."));
  }
  card.appendChild(acts);

  if (tkCount && btlIssuesOpen.has(is.n)) {
    const nest = el("div", "iss-nested");
    for (const n of is.tickets) { const tk = byN.get(n); if (tk) nest.appendChild(btlIssuesTicket(tk, el, true)); }
    card.appendChild(nest);
  }
  return card;
}

function renderPropIssues() {
  const host = $("butler-issues");
  if (!host) return;
  const b = propCurrent();
  const s = btlIssues;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const count = $("btl-n-issues");
  host.textContent = "";
  if (!b || !s || btlIssuesFor !== b.project) { host.appendChild(el("div", "empty", "Reading the tickets…")); return; }
  if (s.error) { host.appendChild(el("div", "empty", "ISSUES could not be read: " + s.error)); return; }
  const c = s.counts || { new: 0, aside: 0 };
  if (count) { count.textContent = String(c.new); count.classList.toggle("hidden", !c.new); }
  if (btlIssuesNote) {
    const note = el("div", "cw-note iss-flash" + (btlIssuesNote.bad ? " bad" : ""));
    note.appendChild(el("span", "", btlIssuesNote.text));
    const dis = el("button", "iss-dismiss", "dismiss");
    dis.type = "button";
    dis.title = "Hide this message";
    dis.onclick = () => { btlIssuesNote = null; renderPropIssues(); };
    note.appendChild(dis);
    host.appendChild(note);
  }

  const g = s.settings;
  const threshold = g && g.high_reporters ? g.high_reporters : 3;
  const days = g && g.high_days ? g.high_days : 30;
  const issues = s.issues || [];
  const closed = s.closed || [];
  const tickets = s.tickets || [];
  const byN = new Map(tickets.map((tk) => [tk.n, tk]));
  const inIssue = new Set(issues.flatMap((is) => is.tickets || []));
  const hasComponents = !!(s.components && s.components.count > 0);
  const dg = s.digest || null;

  const sortRecurrence = (list) => [...list].sort((a, z) =>
    Number(!!z.pinned) - Number(!!a.pinned) ||
    (z.reporters_recent || 0) - (a.reporters_recent || 0) ||
    ((z.tickets || []).length) - ((a.tickets || []).length) ||
    (z.last || 0) - (a.last || 0) ||
    z.n - a.n);
  const securityIssues = issues.filter((is) => is.priority === "urgent");
  const ungroupedUrgent = (s.urgent || []).filter((n) => !inIssue.has(n)).map((n) => byN.get(n)).filter(Boolean);
  const readyIssues = sortRecurrence(issues.filter((is) => is.priority === "high" || (is.pinned && is.priority !== "urgent")));
  const trackingIssues = sortRecurrence(issues.filter((is) => is.priority === "normal" && !is.pinned));
  const heldSet = new Set(s.held || []);
  const reviewTickets = tickets.filter((tk) => tk.state === "new" && (tk.sort === "held" || tk.sort === "detail" || !tk.sort || heldSet.has(tk.n)));
  const heldCount = reviewTickets.filter((tk) => tk.sort === "held" || heldSet.has(tk.n)).length;
  const requestTickets = s.wishes
    ? s.wishes.map((n) => byN.get(n)).filter(Boolean)
    : tickets.filter((tk) => tk.state === "new" && tk.kind === "request" && !tk.security);

  // 1. Calm top card
  const box = el("div", "btl-sec");
  const hd = el("div", "btl-sechd");
  hd.appendChild(sepText(el("span"), s.channel ? ["ISSUE DESK", "#" + s.channel] : ["ISSUE DESK"]));
  if (typeof btlHelp === "function") hd.appendChild(btlHelp(BTL_ISS_HELP.desk));
  box.appendChild(hd);
  const ch = el("div", "btl-secb");
  box.appendChild(ch);
  host.appendChild(box);

  if (!s.channel) {
    ch.appendChild(el("div", "note", "No issue desk's tickets come to this folder. In DEPLOY, open Discord: make a destination a bot channel, choose Issue reports, and choose this project."));
  } else {
    const hero = el("div", "iss-hero");
    const copy = el("div", "iss-hero-copy");
    if (readyIssues.length) {
      copy.appendChild(el("div", "iss-hero-title", readyIssues.length + " recurring " + (readyIssues.length === 1 ? "bug" : "bugs") + " ready for your coding agent"));
      copy.appendChild(el("div", "iss-hero-sub", "Sorted from " + c.new + " Discord " + (c.new === 1 ? "ticket" : "tickets") + " into a compact digest. Paste the prompt into Antigravity, Claude Code, Codex, or Pipe to investigate and patch."));
    } else if (trackingIssues.length) {
      copy.appendChild(el("div", "iss-hero-title", "Tracking " + trackingIssues.length + " open " + (trackingIssues.length === 1 ? "bug" : "bugs") + " — none in the agent digest yet"));
      copy.appendChild(el("div", "iss-hero-sub", "Bugs enter the digest automatically at " + threshold + " different people in " + days + " days, or press Promote on any bug below."));
    } else {
      copy.appendChild(el("div", "iss-hero-title", "Ready for Discord bug reports"));
      copy.appendChild(el("div", "iss-hero-sub", "When members post in #" + s.channel + ", this Prop sorts them automatically and highlights recurring bugs here for your coding agent."));
    }
    hero.appendChild(copy);

    if (dg && dg.path) {
      const heroActs = el("div", "iss-hero-acts");
      const promptText = "Follow PICKUP.md in " + dg.path + " — inspect DIGEST.md and propose patches for the priority issues against this workspace.";
      const bPrompt = el("button", "btn sm" + (readyIssues.length ? " iss-on" : ""), btlIssuesCopied === "prompt" ? "✓ copied prompt" : "Copy prompt for agent");
      bPrompt.type = "button";
      bPrompt.title = "Copy a ready-to-paste prompt pointing your coding agent (Antigravity, Claude Code, Codex, Pipe, etc.) to PICKUP.md and DIGEST.md in this desk's digest folder";
      bPrompt.onclick = () => btlIssuesCopy(promptText, "prompt", "Copied prompt — paste it into Antigravity, Claude Code, Codex, or Pipe.");
      const bPath = el("button", "btn sm iss-quiet", btlIssuesCopied === "path" ? "✓ copied" : "copy folder path");
      bPath.type = "button";
      bPath.title = "Copy the local digest folder path (" + dg.path + "). Give an agent only this folder, never the parent courier folder.";
      bPath.onclick = () => btlIssuesCopy(dg.path, "path", "Copied digest folder path. Give an agent only this folder, never the parent courier folder.");
      heroActs.appendChild(bPrompt);
      heroActs.appendChild(bPath);
      hero.appendChild(heroActs);
    }
    ch.appendChild(hero);

    if (g && g.per_author_day === 0) {
      const lb = el("div", "iss-notice");
      lb.appendChild(el("span", "btl-src iss-emph", "TESTING"));
      lb.appendChild(el("span", "", "Per-person daily ticket limit is off. Channel cap (" + g.daily_files + "/day) still applies — re-enable in DEPLOY > Discord when done."));
      ch.appendChild(lb);
    }
    if (dg && dg.why) {
      const de = el("div", "iss-notice");
      de.appendChild(el("span", "btl-src iss-urgent", "DIGEST"));
      de.appendChild(el("span", "", "The digest for an assistant was not written: " + dg.why + ". Folder: " + dg.path + "."));
      ch.appendChild(de);
    }
    if (c.urgent_unpaged_today) {
      const up = el("div", "iss-notice");
      up.appendChild(el("span", "btl-src iss-urgent", "SECURITY"));
      up.appendChild(el("span", "", c.urgent_unpaged_today + " possible security report(s) today were not sent to your phone: the day's 5 alerts had gone."));
      ch.appendChild(up);
    }

    const t = s.today;
    const lt = s.last_turn;
    const cp = s.components;
    const foot = el("div", "iss-foot");
    const footParts = ["Auto-priority at " + threshold + " people / " + days + "d"];
    if (lt) footParts.push("Last sorted " + btlSupportWhen(lt.at));
    if (t && t.taken) footParts.push(t.taken + " ticket" + (t.taken === 1 ? "" : "s") + " today");
    if (c.unsorted) footParts.push(c.unsorted + " waiting to sort");
    foot.appendChild(sepText(el("span"), footParts));

    const dtBtn = el("button", "iss-foot-toggle", (btlIssuesDetailsOpen ? "▾ " : "▸ ") + "Desk details");
    dtBtn.type = "button";
    dtBtn.title = btlIssuesDetailsOpen ? "Hide digest path, active limits, local activity counts, and Sort now" : "Show digest path, active limits, local activity today, and manual Sort now";
    dtBtn.setAttribute("aria-expanded", btlIssuesDetailsOpen ? "true" : "false");
    dtBtn.onclick = () => { btlIssuesDetailsOpen = !btlIssuesDetailsOpen; renderPropIssues(); };
    foot.appendChild(dtBtn);
    ch.appendChild(foot);

    if (btlIssuesDetailsOpen) {
      const det = el("div", "iss-details");
      if (dg) {
        const pr = el("div", "iss-path-row");
        pr.appendChild(el("span", "note", "Digest folder:"));
        const pb = el("div", "iss-path-box", dg.path);
        pb.title = dg.path;
        pr.appendChild(pb);
        det.appendChild(pr);
        const dgSum = dg.why
          ? "Not written: " + dg.why + "."
          : (dg.shown === null ? "Not written yet." : dg.shown + " priority issue(s)" + (dg.left_out ? ", " + dg.left_out + " left out" : "") + (dg.made ? ", updated " + btlSupportWhen(Date.parse(dg.made)) : "") + ".")
            + " Give an agent only this folder, never the courier's folder above it, which holds courier.json.";
        det.appendChild(el("div", "note", dgSum));
      }
      const grid = el("div", "iss-details-grid");
      const addBlock = (title, rows) => {
        const blk = el("div");
        blk.appendChild(el("div", "iss-detail-hd", title));
        const dl = el("dl", "iss-detail-dl");
        for (const [k, v] of rows) { dl.appendChild(el("dt", "", k)); dl.appendChild(el("dd", "", v)); }
        blk.appendChild(dl);
        grid.appendChild(blk);
      };
      if (g) {
        addBlock("Limits (DEPLOY > Discord)", [
          ["Per person / day", (g.per_author_day === 0 ? "off (testing)" : g.per_author_day + " ticket" + (g.per_author_day === 1 ? "" : "s")) + ", " + g.follow_ups + " replies"],
          ["Channel cap", g.daily_files + "/day, " + g.queue_max + " max kept"],
          ["Account age", g.min_account_days ? ">= " + g.min_account_days + " days" : "any"],
          ["Screenshots", g.screenshots ? "on (" + g.shots_per_ticket + "/ticket)" : "off"],
          ["Questions channel", g.questions_to ? g.questions_to : "none"],
          ["Components", cp && cp.file ? cp.count + " in issues/rules.md" + (cp.why ? " (" + cp.why + ")" : "") : "none (issues/rules.md)"],
        ]);
      }
      addBlock("Local activity today", [
        ["Accepted", t ? t.taken + " tickets, " + t.follow_ups + " follow-ups" : "0"],
        ["Refused", t ? t.limited + " rate-limited, " + t.too_new + " new, " + t.over_cap + " over cap" : "0"],
        ["Receipts posted", t ? String(t.receipts) : "0"],
        ["Sorting queue", (c.unsorted || 0) + " waiting, " + (c.detail || 0) + " need detail, " + (c.questions || 0) + " questions, " + (c.other || 0) + " other"],
        ["Last sort", lt ? btlSupportWhen(lt.at) + " (" + lt.sorted + " sorted, " + lt.held + " held)" : "none yet"],
        ["Local prompt cache", lt && lt.prompt != null ? lt.prompt + " tok" + (lt.cached != null ? " (" + lt.cached + " reused)" : "") : "-"],
      ]);
      det.appendChild(grid);

      const da = el("div", "iss-details-acts");
      const bSort = el("button", "btn sm", "Sort now");
      bSort.type = "button";
      bSort.title = "Wake this Prop immediately to sort any waiting tickets instead of waiting for the next background cycle";
      bSort.onclick = () => btlIssuesSortNow(false).catch(oops);
      da.appendChild(bSort);
      if (cp && !cp.file) {
        const bComp = el("button", "btn sm", "Create issues/rules.md starter");
        bComp.type = "button";
        bComp.title = "Write issues/rules.md with comments so you can list your product's parts for automatic bug grouping (never overwrites an existing file)";
        bComp.onclick = () => btlIssuesStarter().catch(oops);
        da.appendChild(bComp);
      }
      det.appendChild(da);
      ch.appendChild(det);
    }
  }
  if (!s.butler) ch.appendChild(el("div", "note sup-warn", "This folder has no Prop. The tickets are kept, but ISSUES lives on a Prop's desk: make one in the roster."));

  // 2. Clean Tabs — zero extra toolbar buttons
  const tbar = el("div", "iss-tabs-bar");
  const addTab = (id, label, n, tip) => {
    const tab = el("button", "iss-tab" + (btlIssuesTab === id ? " on" : ""));
    tab.type = "button";
    tab.title = tip;
    tab.setAttribute("aria-pressed", btlIssuesTab === id ? "true" : "false");
    tab.appendChild(document.createTextNode(label));
    if (n > 0) tab.appendChild(el("span", "iss-tab-n", String(n)));
    tab.onclick = () => { btlIssuesTab = id; renderPropIssues(); };
    tbar.appendChild(tab);
  };
  addTab("bugs", "Bugs", securityIssues.length + ungroupedUrgent.length + readyIssues.length + trackingIssues.length, "Grouped open bug issues ranked by recurrence, plus any security reports needing manual review");
  addTab("review", "Needs review", reviewTickets.length, "Tickets held for your attention, waiting for more detail from the reporter, or waiting to be sorted");
  addTab("requests", "Requests", requestTickets.length, "Feature requests and wishes, kept separate from bug reports");
  addTab("tickets", "All tickets", tickets.length, "Raw Discord ticket submissions, newest first, with status filters and search");
  addTab("closed", "Closed", closed.length, "Issues marked fixed or set aside — kept 30 days to catch regressions, then deleted");
  host.appendChild(tbar);

  // 3. Active Tab Content
  const byIss = new Map(issues.map((is) => [is.n, is]));
  if (btlIssuesTab === "bugs") {
    for (const d of s.duplicates || []) {
      const fromIss = byIss.get(d.from), intoIss = byIss.get(d.into);
      if (!fromIss || !intoIss) continue;
      const dup = el("div", "iss-dup-banner");
      dup.appendChild(el("span", "btl-src", "DUPLICATE?"));
      const txt = el("div", "iss-dup-body");
      txt.appendChild(el("b", "", "I-" + fromIss.n));
      txt.appendChild(document.createTextNode(" looks like "));
      txt.appendChild(el("b", "", "I-" + intoIss.n));
      const shortTitle = intoIss.title.length > 60 ? intoIss.title.slice(0, 57) + "…" : intoIss.title;
      txt.appendChild(document.createTextNode(" (\"" + shortTitle + "\") — " + d.why + "."));
      dup.appendChild(txt);
      const da = el("div", "iss-dup-acts");
      const bm = el("button", "btn sm", "Merge");
      bm.type = "button";
      bm.title = "Merge I-" + fromIss.n + " into I-" + intoIss.n + " (asks for confirmation first; combines reporters and carries over any blank steps or errors)";
      bm.onclick = () => btlIssuesMergeDirect(fromIss.n, intoIss.n).catch(oops);
      const bd = el("button", "btn sm iss-quiet", "Dismiss");
      bd.type = "button";
      bd.title = "Hide this duplicate suggestion so PROMPIT stops asking about I-" + fromIss.n + " and I-" + intoIss.n;
      bd.onclick = () => btlIssuesAct({ act: "dismiss-dup", n: fromIss.n, into: intoIss.n }, () => "Dismissed duplicate suggestion for I-" + fromIss.n + " and I-" + intoIss.n + ".").catch(oops);
      da.appendChild(bm);
      da.appendChild(bd);
      dup.appendChild(da);
      host.appendChild(dup);
    }

    if (securityIssues.length || ungroupedUrgent.length) {
      const sec = el("div", "btl-sec");
      const sh = el("div", "btl-sechd");
      sh.appendChild(sepText(el("span"), ["SECURITY", "MANUAL REVIEW"]));
      sh.appendChild(el("span", "iss-sec-sub", "Never included in the agent digest"));
      sec.appendChild(sh);
      const sb = el("div", "btl-secb iss-sec-raw");
      for (const is of securityIssues) sb.appendChild(btlIssuesIssue(is, byN, days, el, threshold, hasComponents));
      for (const tk of ungroupedUrgent) sb.appendChild(btlIssuesTicket(tk, el, false));
      sec.appendChild(sb);
      host.appendChild(sec);
    }

    if (readyIssues.length) {
      const hiSec = el("div", "btl-sec");
      const hh = el("div", "btl-sechd");
      hh.appendChild(sepText(el("span"), ["READY FOR AGENT", String(readyIssues.length)]));
      hh.appendChild(sepText(el("span", "iss-sec-sub"), ["Most recurring first", "saved in DIGEST.md"]));
      hiSec.appendChild(hh);
      const hb = el("div", "btl-secb");
      for (const is of readyIssues) hb.appendChild(btlIssuesIssue(is, byN, days, el, threshold, hasComponents));
      hiSec.appendChild(hb);
      host.appendChild(hiSec);
    }

    const trSec = el("div", "btl-sec");
    const th = el("div", "btl-sechd");
    th.appendChild(sepText(el("span"), ["TRACKING", String(trackingIssues.length)]));
    th.appendChild(el("span", "iss-sec-sub", "Promotes automatically at " + threshold + " different people"));
    trSec.appendChild(th);
    const tb = el("div", "btl-secb");
    if (!trackingIssues.length) {
      tb.appendChild(el("div", "note", readyIssues.length ? "Every open bug is already in Ready for agent above." : "No open bugs yet. Bugs are grouped here once the Prop has sorted them."));
    } else {
      for (const is of trackingIssues) tb.appendChild(btlIssuesIssue(is, byN, days, el, threshold, hasComponents));
    }
    trSec.appendChild(tb);
    host.appendChild(trSec);
  } else if (btlIssuesTab === "review") {
    const sec = el("div", "btl-sec iss-sec-raw");
    const sh = el("div", "btl-sechd");
    sh.appendChild(sepText(el("span"), ["NEEDS REVIEW", String(reviewTickets.length)]));
    if (heldCount) {
      const rBtn = el("button", "btn sm iss-hd-btn", "Retry " + heldCount + " held");
      rBtn.type = "button";
      rBtn.title = "Clear the held state on " + heldCount + " ticket" + (heldCount === 1 ? "" : "s") + " and wake this Prop to re-sort them now";
      rBtn.onclick = () => btlIssuesSortNow(true).catch(oops);
      sh.appendChild(rBtn);
    } else {
      sh.appendChild(el("span", "iss-sec-sub", "Tickets waiting for detail or manual triage"));
    }
    sec.appendChild(sh);
    const sb = el("div", "btl-secb");
    if (!reviewTickets.length) sb.appendChild(el("div", "note", "Nothing waiting for review."));
    else for (const tk of reviewTickets) sb.appendChild(btlIssuesTicket(tk, el, false));
    sec.appendChild(sb);
    host.appendChild(sec);
  } else if (btlIssuesTab === "requests") {
    const sec = el("div", "btl-sec iss-sec-raw");
    const sh = el("div", "btl-sechd");
    sh.appendChild(sepText(el("span"), ["REQUESTS", String(requestTickets.length)]));
    sh.appendChild(el("span", "iss-sec-sub", "Feature ideas, kept separate from bugs"));
    sec.appendChild(sh);
    const sb = el("div", "btl-secb");
    if (!requestTickets.length) sb.appendChild(el("div", "note", "No feature requests yet."));
    else for (const tk of requestTickets) sb.appendChild(btlIssuesTicket(tk, el, false));
    sec.appendChild(sb);
    host.appendChild(sec);
  } else if (btlIssuesTab === "tickets") {
    const sec = el("div", "btl-sec iss-sec-raw");
    const sh = el("div", "btl-sechd");
    sh.appendChild(sepText(el("span"), ["ALL TICKETS", String(tickets.length)]));
    sh.appendChild(el("span", "iss-sec-sub", "Raw Discord submissions, newest first"));
    sec.appendChild(sh);
    const sb = el("div", "btl-secb");
    const frow = el("div", "iss-filter-row");
    const filters = [
      ["all", "All", "Show every ticket stored for this desk"],
      ["bug", "Bugs", "Show only tickets classified as bug reports"],
      ["review", "Needs review", "Show held, unsorted, or needs-detail tickets"],
      ["question", "Questions", "Show tickets classified as general questions"],
      ["request", "Requests", "Show tickets classified as feature requests"],
      ["aside", "Other / Aside", "Show tickets marked other or set aside"],
    ];
    for (const [k, lbl, tip] of filters) {
      const p = el("button", "iss-pill" + (btlIssuesFilter === k ? " on" : ""), lbl);
      p.type = "button";
      p.title = tip;
      p.setAttribute("aria-pressed", btlIssuesFilter === k ? "true" : "false");
      p.onclick = () => { btlIssuesFilter = k; renderPropIssues(); };
      frow.appendChild(p);
    }
    const inp = el("input", "iss-search");
    inp.type = "search";
    inp.placeholder = "Search tickets…";
    inp.title = "Filter tickets by ticket number (e.g. T-12), author name, or text";
    inp.setAttribute("aria-label", "Search tickets");
    inp.value = btlIssuesQuery;
    inp.oninput = () => {
      const pos = inp.selectionStart;
      btlIssuesQuery = inp.value;
      renderPropIssues();
      const back = host.querySelector ? host.querySelector(".iss-search") : null;
      if (back && back.focus) {
        back.focus();
        if (typeof pos === "number" && back.setSelectionRange) back.setSelectionRange(pos, pos);
      }
    };
    frow.appendChild(inp);
    sb.appendChild(frow);

    const q = btlIssuesQuery.trim().toLowerCase();
    const list = tickets.filter((tk) => {
      if (btlIssuesFilter === "bug" && tk.kind !== "bug") return false;
      if (btlIssuesFilter === "review" && !(tk.state === "new" && (tk.sort === "held" || tk.sort === "detail" || !tk.sort || heldSet.has(tk.n)))) return false;
      if (btlIssuesFilter === "question" && tk.kind !== "question") return false;
      if (btlIssuesFilter === "request" && tk.kind !== "request") return false;
      if (btlIssuesFilter === "aside" && !(tk.state === "aside" || tk.kind === "other")) return false;
      if (q && !(("t-" + tk.n).includes(q) || String(tk.author_name || "").toLowerCase().includes(q) || String(tk.text || "").toLowerCase().includes(q))) return false;
      return true;
    });
    if (!list.length) sb.appendChild(el("div", "note", tickets.length ? "No matching tickets." : "No tickets yet."));
    else for (const tk of list) sb.appendChild(btlIssuesTicket(tk, el, false));
    sec.appendChild(sb);
    host.appendChild(sec);
  } else if (btlIssuesTab === "closed") {
    const sec = el("div", "btl-sec");
    const sh = el("div", "btl-sechd");
    sh.appendChild(sepText(el("span"), ["CLOSED", String(closed.length)]));
    sh.appendChild(el("span", "iss-sec-sub", "Kept 30 days to catch regressions, then deleted"));
    sec.appendChild(sh);
    const sb = el("div", "btl-secb");
    if (!closed.length) sb.appendChild(el("div", "note", "No closed issues."));
    else for (const is of closed) sb.appendChild(btlIssuesIssue(is, byN, days, el, threshold, hasComponents));
    sec.appendChild(sb);
    host.appendChild(sec);
  }
}

/* ---- SUPPORT (v12.30) ----
 * The support channel's queue for the Prop on the desk: what waits, what was handed to you, what
 * was answered, and the knowledge folder against what fits. Read from /api/support when the view
 * opens, after each press, and with the desk's status frames at most every few seconds. A customer's
 * words, a name and every answer are set as text, never as markup. */
let btlSupport = null;
let btlSupportAt = 0;
let btlSupportFor = "";
/** What the last press said, shown at the top of the view. { bad, text } or null. */
let btlSupportNote = null;
/** The questions whose answer box is open, by id, and what was typed in each. */
const BTL_SUP_DRAFT = new Map();

async function loadPropSupport(force) {
  const b = propCurrent();
  if (!b) return;
  const now = Date.now();
  if (!force && btlSupportFor === b.project && now - btlSupportAt < 5000) return;
  // v12.33: not while the operator is typing an answer: drawing the view again recreated the box, and the
  // caret and every key after it were lost about every 30 seconds. The next frame after it reads again.
  const typing = document.activeElement;
  if (!force && btlSupportFor === b.project && typing && typing.classList && typing.classList.contains("sup-ta")) return;
  // v12.55: nor while one of the view's explainers is open: the view is drawn again from nothing, and the
  // explainer being read went with it every few seconds. It reads again on the first frame after it is closed.
  if (!force && btlSupportFor === b.project && btlSupportHelpOpen()) return;
  if (btlSupportFor !== b.project) { BTL_SUP_DRAFT.clear(); btlSupportNote = null; btlSupport = null; }
  btlSupportAt = now;
  btlSupportFor = b.project;
  const r = await api("/api/support?project=" + encodeURIComponent(b.project)).catch(() => null);
  const cur = propCurrent();
  if (!cur || cur.project !== b.project) return;
  btlSupport = r && r.ok ? r.data : { error: (r && r.data && r.data.error) || "PROMPIT did not answer" };
  renderPropSupport();
}

/** Press one of SUPPORT's buttons, say what came of it, and read the queue again. */
async function btlSupportAct(path, body, done) {
  const b = propCurrent();
  if (!b) return;
  const r = await post(path, Object.assign({ project: b.project }, body));
  btlSupportNote = r.ok
    ? { bad: false, text: done + (r.data && r.data.faq_error ? " Not added to the FAQ: " + r.data.faq_error : "") }
    : { bad: true, text: (r.data && r.data.error) || "That did not work." };
  await loadPropSupport(true);
}

function btlSupportWhen(ms) {
  const d = new Date(ms);
  if (isNaN(d.getTime()) || !ms) return "";
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { day: "numeric", month: "short" }) + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

const BTL_SUP_BADGE = { waiting: "WAITING", escalated: "FOR YOU", held: "HELD", dropped: "SET ASIDE" };

/* v12.55 (the operator, 13 October 2026: "Add explainers for Support in Prop"): a ? on each of the view's four
   headers. The first paragraph is the one plain sentence an explainer opens on (v12.41); the rest waits behind
   "more". Every word is PROMPIT's own and is set as text. What is a WARNING stays a line in the view. */
const BTL_SUP_HELP = {
  channel: { title: "SUPPORT CHANNEL", tip: "What a support channel is", paras: [
    "Shows your connected support channel and today's question activity.",
    "This is the Discord bot channel (or Email mailbox) you set to Support questions for this folder in DEPLOY. Incoming messages become questions for this Prop, answered strictly from the files in its support/ folder and nothing else.",
    "An answer is sent automatically only if it is non-empty, fits within your character limit, and every web link in it appears word for word in support/. Anything else is held for your review under FOR YOU.",
    "Each support reply runs as a regular Prop task, so STOP ALL, daily token limits, and rollback points all apply. Full activity is recorded under LOGS.",
    "Change the channel or its daily limits in DEPLOY under that connector's settings.",
  ] },
  you: { title: "FOR YOU", tip: "What waits for you, and what each button does", paras: [
    "Questions that need a human response from you.",
    "FOR YOU means the Prop could not answer from support/, or its draft did not pass safety checks. Each item explains why, notes whether the customer was told a person will follow up, and shows any draft the model suggested.",
    "HELD means nothing was sent automatically and the customer has not been notified. Common reasons include hitting the daily auto-reply cap, a sending error, or a message PROMPIT never auto-replies to (such as an attachment with no text, or an unverified email sender).",
    "Press send as written to send the suggested reply, answer… to write your own reply (with an option to save it to the FAQ), or set aside to close the question without replying.",
    "Any reply you send is handed to the courier and delivered on its next check.",
  ] },
  knowledge: { title: "KNOWLEDGE", tip: "What support answers from", paras: [
    "The reference files this Prop uses to answer support questions.",
    "Includes every .md and .txt file in this folder's support/ directory, loading rules.md, product.md, versions.md, and faq.md first. Any file blocked by your PROJECT RULES is skipped and listed here.",
    "These files must fit within half of the model's context window. If they are too large, support pauses and the line below the meter tells you how much text to trim.",
    "Only you can edit these files: a Prop cannot change, move, or delete anything in support/ unless your rules explicitly allow it.",
  ] },
  recent: { title: "RECENT", tip: "What the badges mean", paras: [
    "Recent support questions and how each one was handled.",
    "WAITING: not processed yet. ANSWERED: the Prop sent an automatic reply. FROM CACHE: an identical question was answered before, so the saved reply was reused without running the model. APPROVED: you approved the Prop's draft. BY YOU: you wrote the reply yourself. SET ASIDE: closed without sending a reply.",
    "Press add to FAQ to append a question and its answer to support/faq.md so future questions like it can be answered automatically.",
    "Completed questions are kept here for seven days and then cleared.",
  ] },
};
/** An explainer built by a script: the same ? and pop the page's own markup carries. A click inside it stays
 *  inside: the page's own pops are given that once at load, and one made later has to be given it here, or the
 *  document's handler closes it under the reader's pointer. */
function btlHelp(h) {
  const hw = document.createElement("span");
  hw.className = "hw";
  const q = document.createElement("button");
  q.type = "button"; q.className = "q"; q.textContent = "?"; q.title = h.tip; q.onclick = toggleHelp;
  const pop = document.createElement("span");
  pop.className = "pop";
  const h4 = document.createElement("h4");
  h4.textContent = h.title;
  pop.appendChild(h4);
  for (const t of h.paras) { const p = document.createElement("p"); p.textContent = t; pop.appendChild(p); }
  pop.addEventListener("click", (e) => e.stopPropagation());
  hw.appendChild(q); hw.appendChild(pop);
  return hw;
}
/** Whether one of SUPPORT's explainers is open (see loadPropSupport). */
function btlSupportHelpOpen() {
  const host = $("butler-support");
  return !!(host && host.querySelector(".hw.open"));
}

/** One question as a row: who and when, the question, why it is where it is, the answer, and what
 *  can be done with it. */
function btlSupportItem(it, el) {
  const row = el("div", "btl-task sup-item");
  const body = el("div", "sup-body");
  const head = el("div", "sup-head");
  const badge = it.state === "answered"
    ? (it.how === "cache" ? "FROM CACHE" : it.how === "hand" ? "BY YOU" : it.how === "approved" ? "APPROVED" : "ANSWERED")
    : BTL_SUP_BADGE[it.state] || String(it.state).toUpperCase();
  head.appendChild(el("span", "btl-src" + (it.state === "escalated" || it.state === "held" ? " sup-you" : ""), badge));
  // v12.34: asked in a channel answered in private: the answer goes to the person's direct messages.
  if (it.private) { const p = el("span", "btl-src", "PRIVATE"); p.title = "Answered in the person's direct messages"; head.appendChild(p); }
  head.appendChild(sepText(el("span", "sup-who"), [it.author_name || "?", btlSupportWhen(it.got)]));
  body.appendChild(head);
  body.appendChild(el("div", "sup-q", it.text));
  if (it.why) {
    const told = it.state === "escalated" ? (it.told ? " The customer was told a person will follow up." : "")
      : it.state === "held" ? " The customer has not been told." : "";
    body.appendChild(el("div", "note", it.why.charAt(0).toUpperCase() + it.why.slice(1) + "." + told));
  }
  if (it.answer) {
    const a = el("div", "sup-a");
    a.appendChild(el("div", "sup-al", it.state === "answered" ? "Answer" : "Proposed answer"));
    a.appendChild(el("div", "sup-at", it.answer));
    body.appendChild(a);
  }
  if (it.sent === "failed") body.appendChild(el("div", "note", "The courier could not send it: " + (it.sent_detail || "no reason given") + "."));
  const acts = el("div", "sup-acts");
  const btn = (text, fn, cls) => { const x = el("button", "btn sm" + (cls ? " " + cls : ""), text); x.type = "button"; x.onclick = () => fn().catch(oops); acts.appendChild(x); return x; };
  if (it.state === "escalated" || it.state === "held" || it.state === "waiting") {
    if (it.answer && it.state !== "waiting") btn("send as written", () => btlSupportAct("/api/support/answer", { id: it.id, approve: true }, "Sent to the courier, as written."), "primary");
    btn(BTL_SUP_DRAFT.has(it.id) ? "close" : "answer…", async () => { if (BTL_SUP_DRAFT.has(it.id)) BTL_SUP_DRAFT.delete(it.id); else BTL_SUP_DRAFT.set(it.id, { text: it.answer || "", faq: false }); renderPropSupport(); });
    btn("set aside", () => btlSupportAct("/api/support/drop", { id: it.id }, "Set aside; nothing was sent."));
  } else if (it.state === "answered" && it.answer) {
    btn("add to FAQ", () => btlSupportAct("/api/support/faq", { id: it.id }, "Added to support/faq.md. Cached answers made before it no longer match."));
  }
  if (acts.children.length) body.appendChild(acts);
  const dr = BTL_SUP_DRAFT.get(it.id);
  if (dr) {
    const box = el("div", "sup-box");
    const ta = el("textarea", "inp sup-ta");
    ta.value = dr.text;
    ta.maxLength = 1900;
    ta.setAttribute("aria-label", "Your answer to " + (it.author_name || "this question"));
    ta.oninput = () => { dr.text = ta.value; };
    box.appendChild(ta);
    const lab = el("label", "sup-faq");
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = !!dr.faq;
    cb.onchange = () => { dr.faq = cb.checked; };
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode("Also add it to the FAQ"));
    box.appendChild(lab);
    const send = el("button", "btn sm primary", "send");
    send.type = "button";
    send.onclick = () => btlSupportAct("/api/support/answer", { id: it.id, text: dr.text, faq: !!dr.faq }, "Sent to the courier; it goes out at its next check.")
      .then(() => { if (btlSupportNote && !btlSupportNote.bad) { BTL_SUP_DRAFT.delete(it.id); renderPropSupport(); } }).catch(oops);
    box.appendChild(send);
    body.appendChild(box);
  }
  row.appendChild(body);
  return row;
}

function renderPropSupport() {
  const host = $("butler-support");
  if (!host) return;
  const b = propCurrent();
  const s = btlSupport;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const count = $("btl-n-support");
  host.textContent = "";
  if (!b || !s || btlSupportFor !== b.project) { host.appendChild(el("div", "empty", "Reading the support queue…")); return; }
  if (s.error) { host.appendChild(el("div", "empty", "SUPPORT could not be read: " + s.error)); return; }
  const forYou = s.items.filter((i) => i.state === "escalated" || i.state === "held");
  if (count) { count.textContent = String(forYou.length); count.classList.toggle("hidden", !forYou.length); }
  const sec = (title, help) => {
    const box = el("div", "btl-sec");
    const hd = sepText(el("div", "btl-sechd"), title);
    hd.appendChild(btlHelp(help));
    box.appendChild(hd);
    const inner = el("div", "btl-secb");
    box.appendChild(inner);
    host.appendChild(box);
    return inner;
  };
  if (btlSupportNote) host.appendChild(el("div", "cw-note" + (btlSupportNote.bad ? " bad" : ""), btlSupportNote.text));
  const ch = sec("SUPPORT CHANNEL", BTL_SUP_HELP.channel);
  if (!s.channel) {
    ch.appendChild(el("div", "note", "No support channel's messages come to this folder. In DEPLOY, open Discord: make a destination a bot channel, choose Support questions, and choose this project."));
  } else {
    const c = s.counts, t = s.today;
    ch.appendChild(sepText(el("div", "sup-line"), ["#" + s.channel, c.waiting + " waiting", forYou.length + " for you", c.answered_today + " answered today"]));
    ch.appendChild(el("div", "note", t.auto + " of " + t.cap + " automatic replies sent today" + (t.hits ? ", " + t.hits + " of them from the cache, with no model" : "") + ". Questions are answered in turns of up to " + (s.settings ? s.settings.batch : 5) + ", as this Prop's tasks."));
    if (!s.butler) ch.appendChild(el("div", "note sup-warn", "This folder has no Prop, so nothing is answered. Make one in the roster."));
    if (s.halted) ch.appendChild(el("div", "note sup-warn", ".prompit_halt holds this folder: nothing is answered or sent until it is removed."));
    // v12.69: STOP ALL pauses the cache's automatic answers until they are resumed here.
    if (s.auto_paused) {
      ch.appendChild(el("div", "note sup-warn", "Answers from the cache are paused since STOP ALL, " + btlSupportWhen(s.auto_paused) + ". Questions still wait for a turn."));
      const acts = el("div", "sup-acts");
      const go = el("button", "btn sm", "resume answers from the cache");
      go.type = "button";
      go.onclick = () => btlSupportAct("/api/support/resume-auto", {}, "Answers from the cache are on again.").catch(oops);
      acts.appendChild(go);
      ch.appendChild(acts);
    }
    if (s.back_off_until) ch.appendChild(el("div", "note sup-warn", "The last turn did not run or failed, so the next waits until " + btlSupportWhen(s.back_off_until) + ". Its record is under LOGS."));
    const lt = s.last_turn;
    if (lt) {
      let line = "Last turn, " + btlSupportWhen(lt.at) + ": " + lt.answered + " answered, " + lt.escalated + " for you, " + lt.held + " held, in " + Math.round(lt.ms / 1000) + " s.";
      if (lt.prompt !== null && lt.prompt !== undefined) {
        line += " The prompt was " + lt.prompt + " tokens";
        if (lt.cached !== null && lt.cached !== undefined) line += ", " + lt.cached + " of them reused from the engine's cache (" + (lt.prompt ? Math.round(lt.cached / lt.prompt * 100) : 0) + "%)";
        line += ".";
      }
      ch.appendChild(el("div", "note", line));
    }
  }
  const fy = sec("FOR YOU" + (forYou.length ? " · " + forYou.length : ""), BTL_SUP_HELP.you);
  if (!forYou.length) fy.appendChild(el("div", "note", "Nothing waits for you."));
  for (const it of forYou) fy.appendChild(btlSupportItem(it, el));
  const kn = sec("KNOWLEDGE · support/", BTL_SUP_HELP.knowledge);
  const k = s.knowledge;
  kn.appendChild(el("div", "note", "What support answers from: every .md and .txt file in the project's support/ folder, rules.md, product.md, versions.md and faq.md first. Text inside <!-- --> is never sent. Anything else in it may be quoted to a customer, so keep only public material there."));
  if (!k.files.length) kn.appendChild(el("div", "note sup-warn", "No knowledge yet, so support does not run. Write it in support/ first."));
  for (const f of k.files) kn.appendChild(sepText(el("div", "sup-file"), [f.name, f.chars.toLocaleString() + " characters"]));
  for (const f of k.skipped) kn.appendChild(sepText(el("div", "sup-file sup-skip"), [f.name, "left out: " + f.why]));
  if (k.files.length) {
    if (k.budget) {
      const pct = Math.min(100, Math.round(k.tokens / k.budget * 100));
      const m = el("div", "btl-meter" + (k.tokens > k.budget ? " spent" : ""));
      const bar = el("i");
      bar.style.width = pct + "%";
      m.appendChild(bar);
      kn.appendChild(m);
      kn.appendChild(el("div", "note" + (k.ok ? "" : " sup-warn"), "About " + k.tokens.toLocaleString() + " tokens with PROMPIT's instructions; at most " + k.budget.toLocaleString() + " fit, half of the model's " + k.ctx.toLocaleString() + "-token context." + (k.ok ? "" : " Cut about " + (k.tokens - k.budget).toLocaleString() + " tokens, or support refuses to run.")));
    } else kn.appendChild(el("div", "note", "About " + k.tokens.toLocaleString() + " tokens. The model is not running, so whether it fits is checked when it is."));
  }
  if (k.starter_missing && k.starter_missing.length) {
    const acts = el("div", "sup-acts");
    const mk = el("button", "btn sm", "create starter files");
    mk.type = "button";
    mk.title = "Writes " + k.starter_missing.join(", ") + " in support/, with comments only. Never over a file that is there.";
    mk.onclick = () => btlSupportAct("/api/support/starter", {}, "Starter files written in support/. They hold only comments: write the real text in them.").catch(oops);
    acts.appendChild(mk);
    kn.appendChild(acts);
  }
  const rest = s.items.filter((i) => i.state !== "escalated" && i.state !== "held").slice(0, 60);
  const rc = sec("RECENT", BTL_SUP_HELP.recent);
  if (!rest.length) rc.appendChild(el("div", "note", "No questions yet."));
  for (const it of rest) rc.appendChild(btlSupportItem(it, el));
}
