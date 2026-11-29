"use strict";
/* ---------------------------- Props ----------------------------
 *
 * A Prop is a PROJECT with a queue. The rail panel is the roster — which
 * ones exist, what folder each owns, how deep its queue is — and MODE=butler
 * turns the middle column into the selected one's desk.
 *
 * Both are needed and they do different jobs: the roster answers "what is
 * going on across all of them" from any mode, and the desk is where you give
 * one of them work.
 *
 * Everything here is driven by BUTLER_STATUS, which the server broadcasts on
 * every change. A Prop run has no tab and no socket of its own, so this
 * panel is a VIEW of server state and never a copy of it.
 */
let propList = [];              // the roster, as the server last reported it
let propOwnedKey = null;     // the roster's project set, as last drawn into RECENT
let profiles = [];             // engine profiles, from the same frame (v11.19)
// Next version: every project whose Prop is working (several at once while vLLM is the engine), as the server last said.
let propRunningAll = [];
/** Is THIS Prop working? */
function propIsWorking(project) { return !!project && propRunningAll.includes(project); }
let propDone = [];           // finished task summaries for the selected one
let propEngineIdle = "keep"; // what happens to the engine once every queue is empty
let propParallel = 2;        // next version: how many Props may work at once while vLLM is the engine (1 to 4)
let propEngineUp = false;    // as the server last reported it
let propWakeMs = 0;          // measured, not estimated
const PROP_OPEN = {};        // which finished tasks the READER has expanded, by propOpenKey (v12.69, B14)
/** v12.69 (B14): task numbers are each Prop's own, so #3 is a task in every Prop; a row opened under one Prop opened
 *  under every other. */
function propOpenKey(project, id) { return project + "#" + id; }
/** v12.69 (B14): each Prop's step trail, by project: the lines of the task in flight, or of the one just finished. The
 *  desk draws the selected Prop's; another Prop's lines are kept rather than dropped, and never drawn under the wrong
 *  name. The task number comes from the roster, and a new one starts the trail again. */
const PROP_STEPS = new Map();
function propStepsOf(project) {
  let e = PROP_STEPS.get(project);
  if (!e) { e = { task: null, lines: [] }; PROP_STEPS.set(project, e); }
  const p = propList.find((x) => x.project === project);
  const id = p && p.current ? p.current.id : null;
  if (id !== null && id !== e.task) { e.task = id; e.lines = []; }
  return e;
}

const IC_PENCIL = '<path d="M4 20h4L19 9a2 2 0 0 0-3-3L5 17z"/><path d="M14 5l3 3"/>';
const IC_PARTNER = '<circle cx="8" cy="9" r="3"/><circle cx="16" cy="9" r="3"/><path d="M3 20a5 5 0 0 1 10 0"/><path d="M11 20a5 5 0 0 1 10 0"/>';
const IC_TRASH = '<path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/>';
const IC_GRIP = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>';

/** One icon button, drawn in currentColor like the rail. The click must not
 *  also select the row it sits on. */
function propIcon(path, title, fn, danger) {
  const b = document.createElement("button");
  b.className = "btl-icon" + (danger ? " danger" : "");
  b.title = title;
  b.setAttribute("aria-label", title);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.innerHTML = path;
  b.appendChild(svg);
  b.onclick = (e) => { e.stopPropagation(); fn(); };
  return b;
}

function propFor(project) { return propList.find((b) => b.project === project) || null; }
/**
 * The Prop on the desk is the one that OWNS THE OPEN FOLDER. There is no
 * second "selected butler" (v11.50).
 *
 * There used to be: `butlerSel`, written by three of the many ways you can
 * change which Prop you are looking at, and read by the whole desk. So
 * opening a folder from HISTORY, RECENT or Promport left the desk — name,
 * folder, queue, CURRENT TASK, TRANSCRIPTS — showing the PREVIOUS Prop,
 * with nothing on screen saying so, while every other panel had moved on.
 * The old `|| butlers[0]` fallback made it worse: with nothing selected the
 * desk painted an arbitrary Prop as though it were this folder's.
 *
 * Deriving it means no caller has to keep two things in step, which is the
 * §4.2 #17 rule applied to the one place that had escaped it.
 */
function propCurrent() { const t = AT(); return (t && propFor(t.name)) || null; }

/**
 * Repaint every Prop surface. ONE owner, reached from onMode, which
 * `activate` -> `applyProjectPrefs` already calls on every folder change —
 * so opening a folder is the single act and the repaint is its consequence,
 * never a second thing a click handler has to remember.
 *
 * The roster and folders rows are in here because their HIGHLIGHT is the
 * thing that used to disagree with the tree sitting right under it, and
 * TRANSCRIPTS is here because it used to reload only on an explicit view
 * switch, never on a folder switch that left the sub-view alone.
 */
function refreshPropViews() {
  renderPropDesk();
  refreshPropDone().catch(() => {});   // v12.75 (review g7 G1b): async, and nothing waits on it here
  if (btlPanelView === "roster") renderPropPanel();
  if (btlPanelView === "folders") renderPropFolders();
  if ($("butler-desk") && propViewNow === "chat") loadPropChat().catch(() => {});
  placeTree();
}

/* ------------------------- Prop avatars -------------------------
 *
 * Ten 1-bit sprites on a 10x10 grid, drawn as SVG rects. No image file, no
 * font, no network: geometry, so it is sharp at any size and adds nothing to
 * ship. '#' is ink, '.' is empty; `eyes` are [x,y,w,h] holes punched in the
 * ink, so a blink is one opacity flip rather than a second drawing.
 *
 * The ids here MUST match AVATARS in prompit_server.ts, which owns the closed
 * set and the default names. A test asserts the two lists agree; without it a
 * face could be storable and undrawable.
 *
 * COLOUR IS IDENTITY, MOTION IS STATUS. Neither the accent green nor the
 * danger red is an ink (§0.7), so a sleeping Prop can never look like a
 * working one; an idle sprite carries no animation at all, and only a working
 * Prop moves. */
const PROP_AVATARS = {
  robot: { mo: "bob", eyes: [[2,4,2,1],[6,4,2,1]], m: [
    "....##....","....##....",".########.","##########","##########",
    "##########",".########.","..######..",".#......#.",".##....##."] },
  ninja: { mo: "sway", eyes: [[2,4,6,1]], m: [
    "..######..",".########.","##########","##########","##########",
    ".########.",".########.","..######..","..#....#..",".##....##."] },
  bob: { mo: "bob", eyes: [[2,4,2,3],[6,4,2,3]], m: [
    "..######..",".########.","##########","##########","##########",
    "##########","##########",".########.","..######..","...#..#..."] },
  cat: { mo: "sway", eyes: [[3,4,1,1],[6,4,1,1]], m: [
    ".#......#.",".##....##.",".########.","##########","##########",
    "##########","##########",".########.","..######..","...#..#..."] },
  bunny: { mo: "bob", eyes: [[3,6,1,1],[6,6,1,1]], m: [
    "...#..#...","...#..#...","...#..#...","..######..",".########.",
    "##########","##########","##########",".########.","..######.."] },
  hamster: { mo: "squash", eyes: [[3,3,1,1],[6,3,1,1]], m: [
    "..#....#..",".########.","##########","##########","##########",
    "##########","##########",".########.","..######..",".........."] },
  fox: { mo: "sway", eyes: [[2,3,1,1],[7,3,1,1]], m: [
    "#........#","##......##","##########","##########","##########",
    ".########.",".########.","..######..","...####...","....##...."] },
  ghost: { mo: "bob", eyes: [[3,3,1,2],[6,3,1,2]], m: [
    "..######..",".########.",".########.",".########.",".########.",
    ".########.",".########.",".########.",".########.",".#.##.##.#"] },
  slime: { mo: "squash", eyes: [[3,5,1,1],[6,5,1,1]], m: [
    "..........","..........","...####...","..######..",".########.",
    ".########.","##########","##########","##########","##########"] },
  alien: { mo: "scan", eyes: [[2,3,2,1],[6,3,2,1]], m: [
    "..######..",".########.","##########","##########","##########",
    "##########",".########.","..######..",".#......#.","#........#"] },
};
const PROP_AVATAR_DEFAULT = "bob";
const PROP_INKS = ["teal", "sky", "indigo", "orchid", "amber", "slate"];

/** One sprite. createElementNS throughout: this sits on a row beside a Prop's
 *  name and a project path, and nothing on that path may become markup (§3). */
function propAvatar(id, ink, size, animate) {
  const av = PROP_AVATARS[id] || PROP_AVATARS[PROP_AVATAR_DEFAULT];
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 10 10");
  svg.setAttribute("width", String(size)); svg.setAttribute("height", String(size));
  svg.setAttribute("class", "av av-" + (PROP_INKS.includes(ink) ? ink : "slate") + (animate ? " on" : ""));
  svg.setAttribute("aria-hidden", "true");
  const g = document.createElementNS(NS, "g");
  g.setAttribute("class", av.mo);
  const rows = av.m.join("");
  // One rect per RUN of ink on a row, not one per pixel: a tenth of the nodes
  // for the same drawing, which matters on a roster that repaints per status.
  for (let y = 0; y < 10; y++) {
    let x = 0;
    while (x < 10) {
      if (rows[y * 10 + x] !== "#") { x++; continue; }
      let w = 0;
      while (x + w < 10 && rows[y * 10 + x + w] === "#") w++;
      const r = document.createElementNS(NS, "rect");
      r.setAttribute("x", String(x)); r.setAttribute("y", String(y));
      r.setAttribute("width", String(w)); r.setAttribute("height", "1");
      g.appendChild(r);
      x += w;
    }
  }
  const eyes = document.createElementNS(NS, "g");
  eyes.setAttribute("class", "eye");
  for (const e of av.eyes) {
    const r = document.createElementNS(NS, "rect");
    r.setAttribute("x", String(e[0])); r.setAttribute("y", String(e[1]));
    r.setAttribute("width", String(e[2])); r.setAttribute("height", String(e[3]));
    eyes.appendChild(r);
  }
  g.appendChild(eyes);
  svg.appendChild(g);
  return svg;
}

/** The sprite for a Prop, animated only while it is actually working. */
function propFace(b, size) {
  return propAvatar(b && b.avatar, b && b.ink, size, !!b && propIsWorking(b.project));
}

/* Which Prop's face is being chosen, or "" for none. Kept as the PROJECT
 * rather than an index: the roster is rebuilt on every status frame, so an
 * index would point at whichever Prop took that slot. */
let facePickerFor = "";
function openFacePicker(project) {
  facePickerFor = facePickerFor === project ? "" : project;
  renderPropPanel();
}

/** The ten faces and the six inks, under the Prop being changed. Every tile
 *  is FROZEN: this is a choice, not a status display, and ten sprites all
 *  moving at once would be a fairground. */
function buildFacePicker(b) {
  const wrap = document.createElement("div");
  wrap.className = "btl-picker";
  const faces = document.createElement("div");
  faces.className = "btl-faces";
  for (const id of Object.keys(PROP_AVATARS)) {
    const t = document.createElement("button");
    t.className = "btl-facetile" + (id === b.avatar ? " on" : "");
    t.title = id;
    t.appendChild(propAvatar(id, b.ink, 24, false));
    t.onclick = (e) => {
      e.stopPropagation();
      // The ink is NOT sent: the server gives a new face its own ink, because
      // a new face keeping the old one's colour is the surprising outcome.
      post("/api/butler/rename", { project: b.project, avatar: id })
        .then(refreshProps).catch(oops);
    };
    faces.appendChild(t);
  }
  const inks = document.createElement("div");
  inks.className = "btl-inks";
  for (const ink of PROP_INKS) {
    const t = document.createElement("button");
    t.className = "btl-ink av-" + ink + (ink === b.ink ? " on" : "");
    t.title = ink;
    t.onclick = (e) => {
      e.stopPropagation();
      post("/api/butler/rename", { project: b.project, ink }).then(refreshProps).catch(oops);
    };
    inks.appendChild(t);
  }
  wrap.appendChild(faces); wrap.appendChild(inks);
  wrap.onclick = (e) => e.stopPropagation();
  return wrap;
}

async function refreshProps() {
  const r = await api("/api/butler").catch(() => null);
  if (!r || !r.ok || !r.data.butlers) return;
  applyPropStatus(r.data);
}

function setPropEngineIdle(v) {
  propEngineIdle = v;
  paintPropEngine();
  saveUiPrefs({ butler_engine_idle: v });
}

/** Next version: AT ONCE ON vLLM, 1 to 4. The server clamps it too (sanitizeUiPrefs). */
function setPropParallel(n) {
  const v = Math.min(4, Math.max(1, Math.round(Number(n)) || 2));
  propParallel = v;
  paintPropEngine();
  saveUiPrefs({ prop_parallel: v });
}

/* ---- v12.64: the morning report's time, and the check before leaving ---- */

/** The report's time and when it goes next, from the server (it owns the day it last went). */
async function reportLoad() {
  const r = await api("/api/report").catch(() => null);
  if (r && r.ok) paintReport(r.data);
}
async function reportSet(at) {
  const r = await post("/api/report", { at: at || "" });
  if (!r.ok) { $("report-note").textContent = (r.data && r.data.error) || "The time was not saved."; return; }
  paintReport(r.data);
}
function paintReport(d) {
  const at = (d && d.at) || "";
  $("report-at").value = at;
  $("report-off").classList.toggle("on", !at);
  const when = (ms) => new Date(ms).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
  sepText($("report-note"), !at ? "Off. The courier sends its own daily summary."
    : "Next: " + (d.next ? when(d.next) : at) + (d.last ? " · last sent " + when(d.last) : ""));
}

let readyPolling = false;
/** CHECK BEFORE LEAVING: the window, on the running check or a new one. */
async function readyOpen() {
  $("ready-modal").classList.remove("hidden");
  const r = await api("/api/ready").catch(() => null);
  if (r && r.ok && r.data.running) { readyRender(r.data.job, true); readyPoll(); return; }
  await readyStart();
}
async function readyStart() {
  const r = await post("/api/ready", {});
  if (!r.ok) {
    $("ready-verdict").textContent = (r.data && r.data.error) || "The check could not start.";
    $("ready-verdict").className = "rdy-verdict bad";
    return;
  }
  readyRender(r.data.job, true);
  readyPoll();
}
/** A second look every second while it runs and its window is open; the server's READY_CHECK frames draw it too. */
function readyPoll() {
  if (readyPolling) return;
  readyPolling = true;
  const tick = async () => {
    if ($("ready-modal").classList.contains("hidden")) { readyPolling = false; return; }
    const r = await api("/api/ready").catch(() => null);
    if (r && r.ok) readyRender(r.data.job, r.data.running);
    if (r && r.ok && !r.data.running) { readyPolling = false; return; }
    setTimeout(() => { tick().catch(() => { readyPolling = false; }); }, 1000);
  };
  tick().catch(() => { readyPolling = false; });
}
async function readyStopNow() { await post("/api/ready/stop", {}); }
function readyClose() { $("ready-modal").classList.add("hidden"); }
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.defaultPrevented && !$("ready-modal").classList.contains("hidden")) { e.preventDefault(); readyClose(); }
});
/** One row per leg: a mark, its name, its state, and what it found, line by line. textContent throughout. */
function readyRender(job, running) {
  if (!job || $("ready-modal").classList.contains("hidden")) return;
  const host = $("ready-list");
  host.replaceChildren();
  const MARK = { ok: "✓", warn: "!", fail: "✕", run: "…", wait: "", skip: "–" };
  const WORD = { ok: "OK", warn: "NOTE", fail: "NEEDS YOU", run: "CHECKING", wait: "WAITING", skip: "SKIPPED" };
  for (const l of job.legs || []) {
    const row = document.createElement("div");
    row.className = "rdy-leg " + l.state;
    const head = document.createElement("div");
    head.className = "rdy-head";
    const mk = document.createElement("span");
    mk.className = "rdy-mk"; mk.textContent = MARK[l.state] || "";
    const name = document.createElement("span");
    name.className = "rdy-name"; name.textContent = l.name;
    const st = document.createElement("span");
    st.className = "rdy-state"; st.textContent = WORD[l.state] || "";
    head.append(mk, name, st);
    row.appendChild(head);
    if (l.lines && l.lines.length) {
      const lines = document.createElement("div");
      lines.className = "rdy-lines";
      for (const t of l.lines) { const d = document.createElement("div"); d.textContent = t; lines.appendChild(d); }
      row.appendChild(lines);
    }
    host.appendChild(row);
  }
  const v = $("ready-verdict");
  const fails = (job.legs || []).filter((l) => l.state === "fail").length;
  v.textContent = running ? "Checking. Nothing starts until it ends."
    : job.verdict === "ready" ? "Ready to leave." + ((job.legs || []).some((l) => l.state === "warn") ? " Read the notes." : "")
    : job.verdict === "stopped" ? "Stopped before the end."
    : fails + (fails === 1 ? " thing needs" : " things need") + " you before you leave.";
  v.className = "rdy-verdict" + (running ? "" : job.verdict === "ready" ? " ok" : " bad");
  $("ready-stop").classList.toggle("hidden", !running);
  $("ready-again").disabled = !!running;
}

/** The note reports FACTS where it has them: whether the engine is up now, and
 *  how long the last wake actually took. A measured number beats the estimate
 *  nobody can check — the cost of letting it sleep depends on the model and
 *  the disk, so PROMPIT does not guess at it. */
function paintPropEngine() {
  const stop = propEngineIdle === "stop";
  $("bei-stop").classList.toggle("on", stop);
  $("bei-keep").classList.toggle("on", !stop);
  const woke = propWakeMs > 0
    ? " The last wake took " + (propWakeMs / 1000).toFixed(1) + "s."
    : "";
  // The note under the row is gone (v11.39, space): the state rides the
  // buttons' titles instead.
  $("bei-keep").title = "Keep llama-server loaded when every queue is empty." + (propEngineUp ? " It is running now." : " It is not running.") + woke;
  $("bei-stop").title = "Three minutes after the last queue empties, stop the engine and free its VRAM; the next task starts it again." + woke;
  for (let n = 1; n <= 4; n++) { const b = $("bpar-" + n); if (b) b.classList.toggle("on", propParallel === n); }
}

/** Next version: each working Prop's live speed on vLLM, by its project (SPEED_LIVE with `by`), for its own PROPS row.
 *  Several Props run at once on one vLLM, and each frame names its Prop, so a row never shows another's. */
const PROP_SPEED = Object.create(null);
/** Keep one Prop's frame; false (nothing to draw) for one without `by` (Pro-Strata's) or without a figure. `by` is
 *  "prompit" (timed by PROMPIT) or "vllm" (vLLM's own final figures). */
function notePropSpeed(project, p) {
  if (!p || (p.by !== "prompit" && p.by !== "vllm") || !Number.isFinite(Number(p.gen))) return false;
  PROP_SPEED[project] = {
    gen: Number(p.gen), final: !!p.final, by: p.by,
    prompt: p.final && Number.isFinite(Number(p.prompt)) ? Number(p.prompt) : undefined,
  };
  return true;
}
function propSpeedText(s) { return Number(s.gen).toFixed(1) + " tokens/s"; }
/** Every row's figure, in place: only while its Prop is working, and only its own. Text only. */
function paintPropSpeeds() {
  const host = $("butler-list");
  if (!host) return;
  for (const sp of host.querySelectorAll(".btl-speed")) {
    const s = propIsWorking(sp.__proj) ? PROP_SPEED[sp.__proj] : null;
    sepText(sp, s ? " · " + propSpeedText(s) : "");
    sp.title = !s ? "" : (s.by === "vllm" ? "vLLM's own figures: generation" : s.final ? "Timed by PROMPIT: generation" : "Timed by PROMPIT from vLLM's running count: generation") + " " + propSpeedText(s)
      + (s.prompt !== undefined ? ", prompt reading " + s.prompt.toFixed(1) + " tokens/s" : "")
      + (s.final ? " (the last reply)" : " (so far, this reply)");
    sp.hidden = !s;
  }
}

function applyPropStatus(p) {
  if (p.engine_idle) propEngineIdle = p.engine_idle;
  if (Number.isInteger(p.parallel) && p.parallel >= 1 && p.parallel <= 4) propParallel = p.parallel;
  // v12.75: every status frame says which picture is being made, so the engine chip cannot stay on one that ended.
  if ("image" in p) imgOnStatus(p.image || null);
  propEngineUp = !!p.engine_up;
  propWakeMs = Number(p.last_wake_ms) || propWakeMs;
  if (propPanelShown()) paintPropEngine();
  propList = Array.isArray(p.butlers) ? p.butlers : [];
  if (Array.isArray(p.profiles)) { profiles = p.profiles; fillProfilePicker(); renderProfiles(); }
  // A task FINISHING is the only moment a new record exists, and the roster is
  // the only thing that says so. Without this the DONE list stayed on whatever
  // was there when the panel was opened: the record was written, the server
  // had it, and the operator could not see it until they reloaded.
  const wasRunning = propRunningAll;
  propRunningAll = Array.isArray(p.running_all) ? p.running_all.filter((x) => typeof x === "string") : p.running ? [p.running] : [];
  syncStopAll();   // next version: after the set is read (it read the last frame's, so STOP ALL lit one frame late)
  // Next version: a Prop that WAS working and is not now has finished a task (several may run at once).
  if (wasRunning.some((x) => !propRunningAll.includes(x))) refreshPropDone().catch(() => {});
  if (wasRunning.join("\n") !== propRunningAll.join("\n")) paintPropProviderLock();   // next version: PROVIDER is free only while the Prop is not working
  ppRefresh();
  if (propPanelShown()) { renderPropPanel(); if (btlPanelView === "folders") renderPropFolders(); }
  if ($("mode").value === "butler") renderPropDesk();
  // The per-mode lists exclude what a Prop owns, and this frame is where
  // that set arrives. Redrawn only when the SET changes: status frames come
  // every few seconds, and a listing request per frame would be a request
  // for nothing.
  const owned = propList.map((b) => b.project).sort().join("\n");
  if (owned !== propOwnedKey) {
    propOwnedKey = owned;
    if (railPanel === "work" && !propPanelShown()) refreshReopen().catch(() => {});
    if (ppShown()) ppFetchProjects().then(ppRefresh).catch(() => {});
  }
}

/* ---- FOLDERS: every folder a Prop owns (v11.40) ---- */
/** The folder glyph every folder row wears (RECENT in Pep and Pump,
 *  FOLDERS in Prop, the HISTORY picker), so a row reads as a folder and not
 *  as a title. Static markup, never model text (§3). */
const IC_FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
function folderIcon() {
  const s = document.createElement("span");
  s.className = "ric"; s.innerHTML = IC_FOLDER;
  return s;
}

/** The same row RECENT draws, one per Prop, in the roster's order. Picking a
 *  row selects that Prop for the desk, exactly as its roster card does: a
 *  folder here IS a Prop, so there is nothing else a click could mean. */
function renderPropFolders() {
  const host = $("butler-folders");
  if (!host) return;
  host.innerHTML = "";
  if (!propList.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = "No Prop owns a folder yet. ROSTER is where one is made.";
    host.appendChild(e);
    return;
  }
  for (const b of propOrdered(propList)) {
    const row = document.createElement("div");
    row.className = "recent" + (b.project === (AT() && AT().name) ? " active" : "");
    const rn = document.createElement("div");
    rn.className = "rn";
    const nm = document.createElement("div");
    nm.className = "rname"; nm.textContent = b.project;
    const pa = document.createElement("div");
    pa.className = "rpath"; pa.textContent = b.path;
    rn.appendChild(nm); rn.appendChild(pa);
    const who = document.createElement("span");
    who.className = "rwhen rwho"; who.textContent = b.name;   // v12.69 (U7): gives way to the folder name
    row.appendChild(folderIcon()); row.appendChild(rn); row.appendChild(who);
    row.title = b.name + " owns " + b.path;
    focusRow(row);
    // The folder opens too (v11.45), so its files show in the tree below.
    // Opening the folder IS selecting the Prop (v11.50): the repaint
    // follows from activate -> applyProjectPrefs -> onMode, so there is
    // nothing to keep in step here.
    row.onclick = () => { reopenProject(b.project).catch(oops); };
    host.appendChild(row);
  }
}

/* ---- the roster ---- */

/* v12.75: the roster in the operator's order (27 October 2026: "Make the roster cards/boxes be rearrangeable by
   dragging"). Display only: the order is a UI preference (prop_order) and nothing that schedules work reads it. It is
   stored by the server, so the browser and the desktop app draw the same one. ROSTER and FILES both follow it. A Prop
   it does not name (a new one) goes below the named ones, in the server's order. */
function propOrdered(list) {
  const order = Array.isArray(PREFS.ui.prop_order) ? PREFS.ui.prop_order : [];
  const at = new Map(order.map((n, i) => [n, i]));
  const key = (b, i) => at.has(b.project) ? at.get(b.project) : order.length + i;
  return list.map((b, i) => ({ b, k: key(b, i) })).sort((x, y) => x.k - y.k).map((x) => x.b);
}

/** The unit being dragged. A roster repaint in the middle of a drag would take it from under the pointer, so repaints
 *  wait for the drop, which repaints anyway. */
let rosterDrag = null;

/** One unit of the roster (a card, or a pair's box) can be dragged up or down the list. A press on a control inside it
 *  (rename, remove, the face, ADD A PARTNER, an explainer) is that control's; a press that moves less than 6 px is a click,
 *  and opens the folder as before. The order is saved on the drop, and the click that ends a drag opens nothing. */
function rosterDraggable(el, names) {
  el.dataset.order = names.join("\n");
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || rosterDrag || e.target.closest("button, input, select, a, .hw, .btl-picker")) return;
    const host = $("butler-list");
    const x0 = e.clientX, y0 = e.clientY;
    let moved = false;
    const move = (ev) => {
      if (!moved) {
        if (Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) < 6) return;
        moved = true;
        rosterDrag = el;
        // An open face picker is a separate row under its card: it would be left behind, so it closes.
        if (facePickerFor) { facePickerFor = ""; for (const p of host.querySelectorAll(".btl-picker")) p.remove(); }
        host.classList.add("btl-sorting");
        el.classList.add("btl-dragging");
        const sel = window.getSelection();
        if (sel) sel.removeAllRanges();
      }
      ev.preventDefault();
      // Before the first unit whose middle is below the pointer, else after the last unit.
      const units = [...host.children].filter((c) => c !== el && c.dataset.order);
      const before = units.find((u) => { const r = u.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; });
      if (before) { if (el.nextElementSibling !== before) host.insertBefore(el, before); }
      else { const last = units[units.length - 1]; if (last && last.nextElementSibling !== el) last.after(el); }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!moved) return;
      host.classList.remove("btl-sorting");
      el.classList.remove("btl-dragging");
      // The click that ends the drag is the drop, not "open this folder". It arrives after pointerup in the same
      // task, so the swallow and the repaint both wait one turn: a repaint first would put a fresh card under it.
      const swallow = (ce) => { ce.stopPropagation(); ce.preventDefault(); };
      el.addEventListener("click", swallow, true);
      const order = [...host.children].flatMap((c) => c.dataset.order ? c.dataset.order.split("\n") : []);
      saveUiPrefs({ prop_order: order });
      setTimeout(() => {
        el.removeEventListener("click", swallow, true);
        rosterDrag = null;
        renderPropPanel();
        renderPropFolders();
      }, 0);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
}

function renderPropPanel() {
  const host = $("butler-list");
  if (!host) return;
  if (rosterDrag) return;
  host.innerHTML = "";
  if (!propList.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = "No Props yet. Open a project, then make one for it.";
    host.appendChild(e);
  }
  // A card is three rows (v11.36): name, folder and status; then the face
  // with rename and remove; then ADD A PARTNER on its own row. The folder
  // used to share a flex row with the action icons and wrapped a few
  // characters per line in the narrow panel; it has the width now.
  const card = (b) => {
    const row = document.createElement("div");
    row.className = "btl-row" + (b.project === (AT() && AT().name) ? " sel" : "");
    // The same act as the FOLDERS row beside it. It used to change the desk
    // and NOT the folder, so the tree, the terminal, RULES, ROLLBACK and the
    // @ picker all stayed on the folder you had before — and the comment
    // above renderPropFolders already claimed the two behaved alike.
    focusRow(row).onclick = () => { reopenProject(b.project).catch(oops); };
    const top = document.createElement("div");
    top.className = "btl-top";
    const meta = document.createElement("div");
    meta.className = "btl-meta";
    const nm = document.createElement("div");
    nm.className = "btl-name"; nm.textContent = b.name;
    const fo = document.createElement("div");
    fo.className = "btl-folder"; fo.textContent = b.path;
    const st = document.createElement("div");
    st.className = "btl-stat";
    // "waiting for the engine" is only true while something HOLDS it. A held
    // Prop says so BEFORE anything else: it is the one state where "asleep"
    // would be a lie about why nothing is happening.
    st.textContent = b.halted ? "held by .prompit_halt"
      : propIsWorking(b.project) ? "working"
      // Next version: its next task waits on the engine (vLLM one side): why, and what to press, as the audit says it.
      : b.engine_wait ? "waits: " + b.engine_wait
      : b.queued ? (propRunningAll.length ? "waiting for the engine" : "next up")
      : "asleep";
    // Next version: a working Prop's live speed on vLLM, beside its status (paintPropSpeeds fills it).
    const sp = document.createElement("span");
    sp.className = "btl-speed"; sp.__proj = b.project; sp.hidden = true;
    st.appendChild(sp);
    meta.appendChild(nm); meta.appendChild(fo); meta.appendChild(st);
    const q = document.createElement("span");
    q.className = "btl-count"; q.textContent = b.queued;
    top.appendChild(meta); top.appendChild(q);
    // The face replaces the status dot: it says who this is AND, by moving or
    // not, whether it is working — which is what the dot alone was for.
    const acts = document.createElement("div");
    acts.className = "btl-actrow";
    const dot = document.createElement("button");
    dot.title = "Change this Prop's face";
    dot.appendChild(propFace(b, 26));
    dot.onclick = (e) => { e.stopPropagation(); openFacePicker(b.project); };
    const grow = document.createElement("span");
    grow.className = "grow";
    acts.appendChild(dot); acts.appendChild(grow);
    // v12.75 (review g7 G1b): both are async and propIcon calls them from a click without waiting; a failure is caught here.
    acts.appendChild(propIcon(IC_PENCIL, "Rename", () => renameProp(b.project).catch(oops)));
    acts.appendChild(propIcon(IC_TRASH, "Remove", () => removeProp(b.project).catch(oops), true));
    // v12.75: the sign that the card can be dragged (the whole card can; this only says so).
    const grip = document.createElement("span");
    grip.className = "btl-grip"; grip.title = "Drag to change the order";
    grip.innerHTML = IC_GRIP;   // static markup, never model text (§3)
    acts.appendChild(grip);
    row.appendChild(top); row.appendChild(acts);
    if (!b.partner) {
      const pr = document.createElement("div");
      pr.className = "btl-partnerrow";
      const btn = document.createElement("button");
      btn.className = "btl-partner";
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + IC_PARTNER + "</svg>";   // static markup, never model text (§3)
      btn.appendChild(document.createTextNode("ADD A PARTNER"));
      btn.onclick = (e) => { e.stopPropagation(); partnerProp(b.project).catch(oops); };
      const hw = document.createElement("span");
      hw.className = "hw";
      const qb = document.createElement("button");
      qb.className = "q"; qb.textContent = "?"; qb.onclick = toggleHelp;
      const pop = document.createElement("span");
      pop.className = "pop";
      const h4 = document.createElement("h4"); h4.textContent = "ADD A PARTNER";
      const p1 = document.createElement("p"); p1.textContent = "Creates a second Prop on the same folder using another engine profile. The two Props take turns through inbox files in collab/: each reads its inbox, does its work, writes back to the other's inbox, and stops. The exchange ends when either side writes DONE.";
      const p2 = document.createElement("p"); p2.textContent = "PROMPIT sets up the folders automatically and starts the first turn. Only one Prop runs at a time.";
      // v12.41: the plain lead the operator approved; the paragraphs below it sit behind "more".
      const p0 = document.createElement("p"); p0.textContent = "A second Prop that takes turns working with this one on the same folder.";
      pop.appendChild(h4); pop.appendChild(p0); pop.appendChild(p1); pop.appendChild(p2);
      hw.appendChild(qb); hw.appendChild(pop);
      pr.appendChild(btn); pr.appendChild(hw);
      row.appendChild(pr);
    }
    return row;
  };
  // Paired Props sit together in one box, so a pair reads as a pair and
  // not as two strangers who happen to share a folder.
  const seen = new Set();
  for (const b of propOrdered(propList)) {
    if (seen.has(b.project)) continue;
    const mate = b.partner ? propList.find((x) => x.project === b.partner) : null;
    if (mate) {
      const box = document.createElement("div");
      box.className = "btl-pair";
      const lbl = document.createElement("div");
      lbl.className = "btl-pairlbl"; lbl.textContent = "PARTNERS";
      box.appendChild(lbl);
      for (const m of [b, mate]) {
        box.appendChild(card(m));
        if (facePickerFor === m.project) box.appendChild(buildFacePicker(m));
        seen.add(m.project);
      }
      // A pair moves as one box (v12.75).
      rosterDraggable(box, [b.project, mate.project]);
      host.appendChild(box);
      continue;
    }
    const one = card(b);
    rosterDraggable(one, [b.project]);
    host.appendChild(one);
    seen.add(b.project);
    // Under the row it belongs to, so there is no doubt which Prop is being
    // changed — the reason the rename and remove controls moved onto the card
    // in the first place.
    if (facePickerFor === b.project) host.appendChild(buildFacePicker(b));
  }
  paintPropSpeeds();
}

/** A Prop picks its OWN folder, so PROJECTS is never a detour on the way to
 *  making one. The folder still becomes an ordinary project: that is what
 *  scopes the sandbox, the rules and the chat, and it keeps the same
 *  validation as everywhere else rather than inventing a second one. */
async function newProp() {
  dirTarget = "butler";
  await browseFolder();
}

/** Called by the picker once a folder is chosen, or (`create`) once "Make and open" named a new one: that folder is
 *  made by the server's own create for a project folder, and nothing already registered is looked up for it. */
async function propFromFolder(chosen, create = false) {
  const base = chosen.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "butler";
  // Registered only if it is not already one. addProject refuses a drive root,
  // PROMPIT's own folder and a path that cannot be sandboxed, so nothing here
  // has to know those rules.
  const same = (a, b) => String(a).replace(/[\\/]+$/, "").toLowerCase() === String(b).replace(/[\\/]+$/, "").toLowerCase();
  const listed = await api("/api/projects").catch(() => null);
  const rows = (listed && listed.ok && listed.data.projects) || [];
  let project = create ? null : (rows.find((r) => same(r.path, chosen)) || {}).name || null;
  if (!project) {
    // A name that is already taken would be a 409, so it is made unique here
    // rather than handed to the operator as an error they cannot act on.
    let name = base, n = 2;
    while (rows.some((r) => r.name === name)) name = base + "-" + n++;
    const add = await post("/api/projects", { name, path: chosen, open_existing: !create }).catch(() => null);
    if (!add || !add.ok) { prompitAlert((add && add.data.error) || "could not use that folder"); return; }
    project = name;
  }
  if (propFor(project)) { prompitAlert("That folder already has a Prop."); return; }
  const name = await prompitPrompt("Name this Prop",
    "It owns " + chosen + " and works only inside that folder.", base);
  if (name === null) return;
  const r = await post("/api/butler/create", { project, name: String(name).trim() || base }).catch(() => null);
  if (!r || !r.ok) { prompitAlert((r && r.data.error) || "could not make that Prop"); return; }
  // The roster first, so propFor(project) resolves the moment the folder
  // becomes the open one; then OPEN it, which is what paints the desk. It
  // used to paint a desk for a folder nothing else on screen had opened.
  await refreshProps();
  await reopenProject(project);
}

/** The ADD A PARTNER sheet (v11.36): profile chosen from a list, a name, a
 *  face, and the shared task in an expandable box. One POST to the endpoint
 *  that does the wiring. */
let ptFace = { avatar: "bob", ink: "teal" };
function ptPaintFaces() {
  const faces = $("pt-faces"), inks = $("pt-inks");
  faces.textContent = ""; inks.textContent = "";
  for (const id of Object.keys(PROP_AVATARS)) {
    const t = document.createElement("button");
    t.type = "button";
    t.className = "btl-facetile" + (id === ptFace.avatar ? " on" : "");
    t.title = id;
    t.appendChild(propAvatar(id, ptFace.ink, 24, false));
    t.onclick = () => { ptFace.avatar = id; ptPaintFaces(); };
    faces.appendChild(t);
  }
  for (const ink of PROP_INKS) {
    const t = document.createElement("button");
    t.type = "button";
    t.className = "btl-ink av-" + ink + (ink === ptFace.ink ? " on" : "");
    t.title = ink;
    t.onclick = () => { ptFace.ink = ink; ptPaintFaces(); };
    inks.appendChild(t);
  }
}
async function partnerProp(project) {
  const b = propFor(project);
  if (!b) return;
  if (b.partner) { prompitAlert("That Prop already has a partner."); return; }
  // v12.72: as the server refuses it, said before the window opens. v12.73: a Prop on Pictures has no partner.
  if (profiles.some((p) => p.name === b.profile && p.kind === "image")) { prompitAlert(b.name + " makes pictures, so it has no partner."); return; }
  // v12.85: nor a Prop on Videos.
  if (profiles.some((p) => p.name === b.profile && p.kind === "video")) { prompitAlert(b.name + " makes videos, so it has no partner."); return; }
  const wrap = $("partner-modal"), sel = $("pt-profile"), name = $("pt-name"), task = $("pt-task"), yes = $("pt-yes"), no = $("pt-no"), note = $("pt-note"), expand = $("pt-expand");
  // Chosen, not typed: a misspelt profile is a refusal the operator can do
  // nothing with (the point of the list).
  sel.textContent = "";
  const none = document.createElement("option");
  none.value = ""; none.textContent = "(whatever engine is loaded)";
  sel.appendChild(none);
  // v12.73: no image partner (a Prop makes its own pictures with the image tool), so the image model is not offered.
  // v12.85: nor the video model.
  for (const p of profiles.filter((x) => x.kind !== "image" && x.kind !== "video")) {
    const o = document.createElement("option");
    o.value = p.name; o.textContent = p.name + " · " + p.model + (p.loaded ? " (loaded)" : "");
    sel.appendChild(o);
  }
  // A different profile from this Prop's own by default, when there is one.
  const other = profiles.find((p) => p.name !== b.profile && p.kind !== "image" && p.kind !== "video");
  sel.value = other ? other.name : "";
  name.value = b.name + " partner";
  ptFace = { avatar: b.avatar === "bob" ? "fox" : "bob", ink: b.ink === "teal" ? "amber" : "teal" };
  ptPaintFaces();
  task.value = "";
  task.dataset.big = "";
  expand.textContent = "expand";
  const paintNote = () => { note.textContent = "with " + b.name + " on " + b.path; };
  sel.onchange = paintNote;
  paintNote();
  wrap.classList.remove("hidden");
  // Measured AFTER the sheet is shown: a box inside display:none has
  // scrollHeight 0 (the propView lesson).
  ptGrow();
  task.focus();
  const done = () => {
    wrap.classList.add("hidden");
    yes.onclick = null; no.onclick = null; expand.onclick = null; sel.onchange = null;
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); done(); } };
  document.addEventListener("keydown", onKey, true);
  expand.onclick = () => { task.dataset.big = task.dataset.big === "1" ? "" : "1"; expand.textContent = task.dataset.big ? "shrink" : "expand"; ptGrow(); };
  no.onclick = done;
  // v12.75 (review g7 G1b): the click used to be an async arrow with no catch; a failure inside it left the button disabled
  // and said nothing. It is caught now, the button comes back, and oops says why.
  const submit = async () => {
    const t = task.value.trim();
    if (!t) { note.textContent = "the shared task is empty"; task.focus(); return; }
    yes.disabled = true;
    const r = await post("/api/butler/partner", { project, profile: sel.value, name: name.value.trim(), avatar: ptFace.avatar, ink: ptFace.ink, task: t, turn_cycles: Number($("pt-turn").value) || 3 }).catch(() => null);
    yes.disabled = false;
    if (!r || !r.ok) { note.textContent = (r && r.data && r.data.error) || "could not add a partner"; return; }
    done();
    prompitAlert("Paired. " + b.name + " starts now from " + r.data.inbox_a + "; the partner wakes when " + r.data.inbox_b + " changes.");
  };
  yes.onclick = () => { submit().catch((e) => { yes.disabled = false; oops(e); }); };
}

/** The shared-task box sizes itself to its text like the composer does
 *  (autoGrow), capped at half the window; EXPAND lifts the cap to most of it.
 *  The sheet body scrolls past that, so the footer never leaves the screen. */
function ptGrow() {
  const el = $("pt-task");
  if (!el) return;
  const cap = Math.round(window.innerHeight * (el.dataset.big === "1" ? 0.8 : 0.45));
  el.style.height = "auto";
  const want = Math.max(96, Math.min(el.scrollHeight + 2, cap));
  el.style.height = want + "px";
  el.style.overflowY = el.scrollHeight + 2 > cap ? "auto" : "hidden";
}

async function removeProp(project) {
  const b = project ? propFor(project) : propCurrent();
  if (!b) return;
  // v12.53: PROMPIT's own window. This was the page's last browser dialog ("127.0.0.1:8700 says").
  if (!await prompitConfirm("Remove " + b.name + "?", "Its queue goes. What it already did — the task records and the audit log — stays.", "REMOVE", true)) return;
  const r = await post("/api/butler/remove", { project: b.project }).catch(() => null);
  if (!r || !r.ok) { prompitAlert((r && r.data.error) || "could not remove that Prop"); return; }
  await refreshProps();
}

async function renameProp(project) {
  const b = project ? propFor(project) : propCurrent();
  if (!b) return;
  const name = await prompitPrompt("Rename this Prop", "Cosmetic: it changes what this Prop is called, nothing about what it does.", b.name);
  if (name === null) return;
  await post("/api/butler/rename", { project: b.project, name: String(name).trim() }).catch(() => null);
  await refreshProps();
}

/* ---- the desk ---- */
let btlStepsFor = "";
/* Long task text folds to two lines (v11.39). CURRENT TASK, ACTIVE, QUEUE and
   DONE rows all carry the whole goal, and a paired Prop's goal is a
   paragraph that took the panel. Click the text to open it; the state is kept
   per key so a status-frame repaint does not fold it again. The controls on a
   row are never inside the folded element, so ON and × stay where they are. */
const BTL_TEXT_OPEN = {};
function foldGoal(el, key, open) {
  const isOpen = open === undefined ? !!BTL_TEXT_OPEN[key] : !!open;
  el.classList.add("btl-clip");
  el.classList.toggle("open", isOpen);
  el.title = isOpen ? "Click to fold" : "Click to read the whole task";
  if (open !== undefined) { el.onclick = null; return; }
  el.onclick = (e) => {
    e.stopPropagation();
    BTL_TEXT_OPEN[key] = !BTL_TEXT_OPEN[key];
    el.classList.toggle("open", !!BTL_TEXT_OPEN[key]);
    el.title = BTL_TEXT_OPEN[key] ? "Click to fold" : "Click to read the whole task";
  };
}

