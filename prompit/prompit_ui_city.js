"use strict";
/* ============================== PROMPORT (v11.41) ==============================
 * The city view. Everything below is an ADAPTER: it turns the state the desk
 * already holds (the project list, the roster, the tabs, the terminals) into
 * the model prompit_promport.js draws, and turns a click on a building into
 * the same calls the panels make (reopenProject, propView). Nothing here
 * writes a file, sends a run or touches a wall. The scene script is loaded
 * the first time the view is switched, like the highlighter is loaded beside
 * the page, and is served ungated and signed for the same reason. */
let ppLoaded = null;          // the script's load promise, once started
let ppProjects = [];          // /api/projects rows, refreshed on entry and on roster change
let ppChatsHome = null;       // the chats home's project name, from the same listing (v11.70)
const ppAttention = new Set(); // cloud folders whose terminal went quiet after output while you were elsewhere
const ppQuiet = new Map();    // folder -> timer that decides "quiet after output"
let ppIn = null;              // the open inside's handle
let ppPicked = null;          // the entity whose inside is open
let ppRaf = 0;
let ppVersion = "";           // the running version, from /api/config (init), for City Hall's certificate
let ppIntegrity = "";         // the signature check's result from /api/config ("ok" when signed and matching), for its seal
/** A cloud folder stands on its COMPANY's tower. The terminal provider is one
 *  shell that runs any CLI, so the company comes from the CLI the folder last
 *  launched (v11.48). A folder PROMPIT has seen no choice for (a plain shell, a
 *  custom command) stands on the neutral CLI tower (v12.96): it used to default
 *  to Anthropic's, which named a company the operator had not chosen. */
// `agy` (Antigravity) is Google's entry since 23 November 2026. A folder that remembers `gemini`, the shortcut it
// replaced, still stands on Google's tower. `agy` comes first, so ppCompanyCli("google") books Antigravity.
const PP_CLI_COMPANY = { claude: "anthropic", codex: "openai", agy: "google", grok: "xai", gemini: "google" };
// PROVIDER -> company, for the terminal folders only. `claude` and `gemini`
// are LEGACY provider values that predate the three-value whitelist: the state
// loader keeps project_prefs raw, so an old state file can still carry one.
const PP_COMPANY = { claudecode: "anthropic", claude: "anthropic", gemini: "google" };
// The last two are provider values from before the list narrowed to three.
// A state file keeps project prefs raw, so an old one can still carry them.
const PP_COMPANY_NAME = { anthropic: "Anthropic", openai: "OpenAI", google: "Google", xai: "xAI", cli: "Pipe" };
const PP_COMPANY_INK = { anthropic: "amber", openai: "teal", google: "sky", xai: "slate", cli: "indigo" };
/** The tower a CLI folder stands on: the company of the CLI it remembers, else
 *  of a LEGACY API provider, else the neutral CLI tower ("cli", v12.96). The
 *  old Terminal provider (`claudecode`) was a plain shell, so it names no one. */
function ppFolderCompany(name) {
  const p = PREFS.project_prefs[name] || {}, prov = p.provider || "";
  return PP_CLI_COMPANY[p.cli] || (prov !== "claudecode" && PP_COMPANY[prov]) || "cli";
}
const PP_INKS = ["teal", "sky", "indigo", "orchid", "amber", "slate"];
// v12.85: the civic quarter. Every rail panel but PROJECTS, HISTORY and LIBRARY has a building of its own, and each opens
// its panel beside its inside, the same panel the rail opens: selectPanel is the one way in. City Hall keeps SETTINGS.
const PP_CIVIC = {
  cityhall: { panel: "set", cap: "city hall" },
  museum: { panel: "credits", cap: "the museum" },
  university: { panel: "skills", cap: "the university" },
  police: { panel: "deploy", cap: "promport pd" },
  court: { panel: "rules", cap: "the court" },
  helpstand: { panel: "guide", cap: "the help stand" },
};
// What each station inside opens: the part of the panel it stands for. Deploy's and Settings' are the section headings
// the panel itself draws (ppFocusLabel finds them); Project Rules' are its boxes; the Guide's are its sections. The
// museum's exhibits are named by the credit documents' own ids, which renderCredits checks against the documents.
const PP_DEPLOY_GROUP = { install: "THIS INSTALL", alerts: "PHONE ALERTS", extra: "EXTRA PROTECTION", connectors: "CONNECTORS" };
const PP_SET_LABEL = { version: "VERSION", theme: "THEME", paths: "ENGINE PATHS", subagents: "SUBAGENTS", panels: "PANELS" };
const PP_RULES_PART = { guidance: { id: "rules", label: "GUIDANCE" }, done: { id: "dw-kind", label: "DONE WHEN" }, enforce: { id: "rulescond", label: "CONDITIONS" } };
const PP_GUIDE_SECTION = { start: "START HERE", faq: "FAQ", issues: "ISSUES AND FIXES", map: "START HERE" };
/** The part of a civic building's panel the caption names (the last station clicked), so a repaint can say it again. */
let ppCivicPart = "";
/** Bumped by every station click and every enter or leave: a DEPLOY mark still waiting for its rows (ppDeployLanded)
 *  is made only if nothing has happened since, so a late one never scrolls away from a newer click or a building left. */
let ppDeployWant = 0;

function ppShown() { return $("view").value === "promport" && typeof Promport !== "undefined" && !!Promport && !$("promport").classList.contains("hidden"); }
function paintViewSeg() { const v = $("view").value; for (const b of document.querySelectorAll("#vseg button")) b.classList.toggle("on", b.dataset.v === v); }
function setView(v) { const sel = $("view"); if (!sel || sel.value === v) return; sel.value = v; onView(); }

function loadPromport() {
  if (typeof Promport !== "undefined" && Promport) return Promise.resolve();
  if (ppLoaded) return ppLoaded;
  ppLoaded = new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "/prompit_promport.js";
    s.onload = () => res();
    s.onerror = () => { ppLoaded = null; rej(new Error("prompit_promport.js did not load")); };
    document.head.appendChild(s);
  });
  return ppLoaded;
}

function onView() {
  const v = $("view").value === "promport" ? "promport" : "desktop";
  paintViewSeg();
  const main = document.querySelector("main");
  // MODE steps aside in Promport (v11.70): a building IS its mode, so the
  // switch there would change nothing you could see.
  $("mode-group").classList.toggle("hidden", v === "promport");
  // v12.75 (review g6 P2): this entry's number. Entering Promport waits twice (the script, then the projects), and the
  // operator can leave, or leave and come back, meanwhile. The continuation asked nothing again afterwards, so a quick
  // Promport, Desktop mounted the city and its music under Desktop, and setView then returned early (the view already
  // read "desktop"), so there was no way to leave it. Every wait below asks: still the newest entry, still Promport?
  const seq = (onView.seq = (onView.seq || 0) + 1);
  const wanted = () => seq === onView.seq && $("view").value === "promport";
  if (v === "promport") {
    loadPromport().then(async () => {
      if (!wanted()) return;
      main.classList.add("promport");
      $("promport").classList.remove("hidden");
      ppLeave();
      await ppFetchProjects();
      if (!wanted()) return;
      Promport.mount($("pp-scene"), {
        grid: { w: 48, h: 32 },
        onPick: (e) => { ppPick(e).catch(oops); },
        onLayout: (l) => saveUiPrefs({ promport_layout: l }),
        onMenu: ppMenu,
        onZoom: ppZoomLabel,
      });
      Promport.setLayout(PREFS.ui.promport_layout || {});
      // The hour and the volume before the first frame, so the city opens in
      // the right light rather than flashing the default.
      const pt = ["clock", "dawn", "day", "sunset", "night"].includes(PREFS.ui.promport_time) ? PREFS.ui.promport_time : "clock";
      $("pp-time").value = pt; Promport.setTime(pt); ppClockLabel();
      clearInterval(ppClockTimer); ppClockTimer = setInterval(ppClockLabel, 20000);
      const pv = Number.isFinite(PREFS.ui.promport_volume) ? PREFS.ui.promport_volume : 70;
      ppApplySplit(Number.isFinite(PREFS.ui.promport_split) ? PREFS.ui.promport_split : 50);
      $("pp-vol").value = pv; $("pp-vol-pct").textContent = pv + "%"; Promport.volume(pv);
      Promport.setModel(promportModel());
      loadLibrary().catch(() => {});
      // Music follows the stored choice; entering the view is the gesture
      // that lets it sound. Chill upbeat until one is chosen.
      const mm = ["upbeat", "melancholic", "off"].includes(PREFS.ui.promport_music) ? PREFS.ui.promport_music : "upbeat";
      $("pp-music").value = mm;
      Promport.music(mm);
    }).catch((e) => {
      // A newer entry (or a leave) owns the view now; its own load says what failed for it.
      if (seq !== onView.seq) return;
      prompitAlert("Promport could not open: " + (e && e.message ? e.message : e));
      $("view").value = "desktop"; paintViewSeg();
      main.classList.remove("promport"); $("promport").classList.add("hidden");
      $("mode-group").classList.remove("hidden");
    });
  } else {
    ppLeave();
    clearInterval(ppClockTimer); ppClockTimer = 0;
    if (typeof Promport !== "undefined" && Promport) Promport.unmount();
    main.classList.remove("promport");
    $("promport").classList.add("hidden");
    if (typeof termRelayout === "function") termRelayout();
  }
  if (!applyingPrefs) saveUiPrefs({ view: v });
}

/** The divider between an inside and its panel (v11.87). The inside keeps
 *  25% to 75% of the width; the panel beside it takes the rest. Stored as a
 *  whole percent when the drag ends. The terminal refits as it goes, since a
 *  drag is not a window resize and xterm would otherwise keep its old columns. */
const PP_SPLIT_MIN = 25, PP_SPLIT_MAX = 75;
function ppApplySplit(pct) {
  const v = Math.min(PP_SPLIT_MAX, Math.max(PP_SPLIT_MIN, Math.round(Number(pct) || 50)));
  document.querySelector("main").style.setProperty("--pp-split", String(v / 100));
  return v;
}
function ppGripDown(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const main = document.querySelector("main"), grip = e.currentTarget;
  const box = main.getBoundingClientRect();
  let pct = 50, raf = 0;
  try { grip.setPointerCapture(e.pointerId); } catch (err) { /* capture is a nicety */ }
  document.body.classList.add("pp-dragging");
  const move = (ev) => {
    pct = ppApplySplit((ev.clientX - box.left) / box.width * 100);
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (typeof termRelayout === "function") termRelayout(); });
  };
  const up = () => {
    grip.removeEventListener("pointermove", move);
    grip.removeEventListener("pointerup", up);
    grip.removeEventListener("pointercancel", up);
    document.body.classList.remove("pp-dragging");
    if (typeof termRelayout === "function") termRelayout();
    saveUiPrefs({ promport_split: pct });
  };
  grip.addEventListener("pointermove", move);
  grip.addEventListener("pointerup", up);
  grip.addEventListener("pointercancel", up);
}

async function ppFetchProjects() {
  const r = await api("/api/projects").catch(() => null);
  ppProjects = (r && r.ok && r.data.projects) || [];
  ppChatsHome = (r && r.ok && r.data.chats_home) || null;
}

/** The city, from the desk's own state. One entity per folder: a house for a
 *  Prop's, a level of its provider's tower for a cloud folder, a factory for
 *  a Pump folder, a walker for a Pep folder. Keyed on the folder, so a
 *  building keeps its place when its mode changes. */
function promportModel() {
  const ents = [];
  const towers = new Map();
  // The neutral CLI tower stands whether or not a folder is on it yet, so an empty city still has a lobby to
  // BOOK A FLOOR in. A company's tower stands only while a folder runs that company's CLI (v12.96): the city
  // used to raise Anthropic's always, which read as PROMPIT recommending one company.
  towers.set("cli", { key: "p:cli", kind: "tower", label: "Pipe", ink: "indigo", levels: [], state: "idle", provider: "cli" });
  let wi = 0;
  for (const p of ppProjects) {
    const name = p.name, t = byName(name), b = propFor(name);
    const running = !!(t && t.running);
    if (b) {
      const q = b.queue && b.queue[0];
      const next = (q && q.goal) || (b.watch && b.watch.on && b.watch.goal ? "watching: " + b.watch.goal : "") || "queue empty";
      // v12.55: a house is labelled with its PROP's name. It carried the folder's, which a rename never
      // touches, so "Butler Discord" stayed over a Prop renamed "Discord Primo" (the operator's report).
      // The key is still the folder's, so where the house stands and how it is turned are kept; the
      // folder's name is in the hover text, and the note no longer repeats the name the label now shows.
      ents.push({
        key: "f:" + name, kind: "house", label: b.name || name, folder: name, ink: b.ink || "teal",
        state: b.halted ? "halted" : propIsWorking(name) ? "working" : "asleep",
        note: next, partner: b.partner ? "f:" + b.partner : null, butler: b.name,
        face: ppFace(b.avatar, b.ink),
      });
      continue;
    }
    // A TOWER is where a CLI subscription works: one per company (v11.48).
    // It used to be every provider that was not "local", so a folder on a
    // custom endpoint stood on a "Custom" tower while the rail listed it under
    // RECENT - PUMP and its inside offered a terminal panel it has none
    // of. Everything that is not a terminal folder now classifies through
    // `listModeFor` - the SAME function the rail lists by - so the city and
    // the panel cannot disagree about what a folder is (v11.50).
    //
    // A CLI folder is a tower floor (v11.94: listed under CLI, the list a
    // terminal files a folder in), also when it is a Pump folder too: one
    // building per folder, and one skyscraper per company is what the operator
    // asked for. The provider values are LEGACY here; a folder on the old
    // Terminal provider is a CLI folder through folderModes.
    const prov = (PREFS.project_prefs[name] || {}).provider || "";
    if (folderModes(name).includes("cli") || PP_COMPANY[prov]) {
      const terms = [...TERMS.values()].filter((r) => r.meta.project === name && !r.meta.exited).length;
      const lit = ppAttention.has(name);
      const co = ppFolderCompany(name);
      const lv = { key: "f:" + name, label: name, folder: name, state: lit ? "lit" : (running || terms) ? "working" : "idle", face: ppFolderFace(name, PP_COMPANY_INK[co] || "slate") };
      if (!towers.has(co)) towers.set(co, { key: "p:" + co, kind: "tower", label: PP_COMPANY_NAME[co] || prov, ink: PP_COMPANY_INK[co] || "slate", levels: [], state: "idle", provider: co });
      const tw = towers.get(co);
      tw.levels.push(lv);
      if (lit) tw.state = "lit";
      continue;
    }
    if (listModeFor(name) === "loop") {
      ents.push({ key: "f:" + name, kind: "factory", label: name, folder: name, ink: "amber", face: ppFolderFace(name, "amber"), state: running ? "working" : "idle", note: running ? "a Pump run is going" : "idle" });
    } else {
      { const ink = PP_INKS[wi++ % PP_INKS.length]; ents.push({ key: "f:" + name, kind: "walker", label: name, folder: name, ink, face: ppFolderFace(name, ink), state: running ? "working" : "idle" }); }
    }
  }
  for (const tw of towers.values()) { tw.note = tw.levels.map((l) => l.label).join(", "); ents.push(tw); }
  // City Hall (v11.70): permanent, not a folder. Its offices are the rail's
  // panels, titled from PANEL_TITLE, the one list the rail and the panel
  // header already read, so a plaque cannot disagree with the panel it opens.
  // City Hall (v11.70): permanent, not a folder. Since v12.85 it is the SETTINGS office. It shows the version this server
  // runs, the theme in use and the signature check's result (its seal). They are fields, not a `note` (the city's hover
  // prints a note), and the inside's still key holds all three, so it is painted again when any changes.
  { const version = typeof ppVersion === "string" ? ppVersion : "", theme = typeof themeNow === "function" ? themeNow() : "void";
    const integrity = typeof ppIntegrity === "string" ? ppIntegrity : "";
    ents.push({ key: "s:cityhall", kind: "cityhall", label: "CITY HALL", ink: "amber", state: "idle", version, theme, integrity }); }
  // The Library (v11.88): permanent, like City Hall. Its books are the sealed
  // files; `note` carries them so the inside redraws when the shelf changes.
  { const sh = typeof SHELF_NOW !== "undefined" ? SHELF_NOW : null, books = sh ? sh.served.slice() : [], waiting = sh ? sh.unsealed.length + sh.changed.length : 0;
    ents.push({ key: "s:library", kind: "library", label: "LIBRARY", ink: "teal", state: "idle", books, waiting, note: books.join(",") + "|" + waiting }); }
  // v12.85: the civic quarter. The university's books are the skills (by name: a filename, drawn as text on a canvas),
  // and the court holds the open folder's rules, so each carries what it shows in `note` and its inside redraws on change.
  ents.push({ key: "s:museum", kind: "museum", label: "MUSEUM", ink: "amber", state: "idle" });
  { const names = (typeof skillList !== "undefined" ? skillList : []).map((x) => x.name);
    ents.push({ key: "s:university", kind: "university", label: "UNIVERSITY", ink: "indigo", state: "idle", skills: names, note: names.join(",") }); }
  ents.push({ key: "s:police", kind: "police", label: "PROMPORT PD", ink: "sky", state: "idle" });
  { const t = AT(), folder = t ? t.name : "";
    ents.push({ key: "s:court", kind: "court", label: "COURT", ink: "amber", state: "idle", folder, note: folder }); }
  ents.push({ key: "s:help", kind: "helpstand", label: "HELP", ink: "teal", state: "idle" });
  return { entities: ents };
}

/** Repaint the city from state, at most once a frame. Called from every
 *  place the desk itself repaints for a state change. */
function ppRefresh() {
  if (!ppShown() || ppRaf) return;
  ppRaf = requestAnimationFrame(() => {
    ppRaf = 0;
    if (!ppShown()) return;
    const m = promportModel();
    Promport.setModel(m);
    if (ppPicked && ppIn) {
      const e = m.entities.find((x) => x.key === ppPicked);
      if (e) ppIn.update(e); else ppLeave();
      // The court's caption names the open folder: a switch of folder while inside must not leave the old name there.
      if (e && e.kind === "court") sepText($("pp-cap-text"), ppCivicCaption(e, ppCivicPart));
    }
  });
}

/** A face for the scene (v11.45). The pixel map rides the model, so the city
 *  draws exactly what the desk draws: PROP_AVATARS stays the one set. */
function ppFace(id, ink) {
  const k = PROP_AVATARS[id] ? id : PROP_AVATAR_DEFAULT, av = PROP_AVATARS[k];
  return { id: k, m: av.m, eyes: av.eyes, mo: av.mo, ink: PROP_INKS.includes(ink) ? ink : "slate" };
}
/** A cloud folder's worker face: the one chosen in the tower, else one picked
 *  from the folder's name in its company's ink, so two floors rarely match. */
function ppFolderFace(name, dflInk) {
  const p = PREFS.project_prefs[name] || {}, ids = Object.keys(PROP_AVATARS);
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (Math.imul(h, 31) + name.charCodeAt(i)) >>> 0;
  return ppFace(p.avatar || ids[h % ids.length], p.ink || dflInk);
}

/** A click on a building: open its folder in the real panels and go inside,
 *  half and half: the inside on the left, the stream on the right, under a
 *  caption saying whose computer this is. */
async function ppPick(e) {
  if (PP_CIVIC[e.kind]) { ppCivic(e); return; }
  if (e.kind === "library") { ppLibrary(e); return; }
  if (e.kind === "tower") {
    const lv = e.levels || [], n = lv.length;
    ppEnter(e, ppTowerCaption(e));
    // The stream beside the X-ray: the folder already on screen if it lives
    // in this tower, else the top floor's.
    const cur = AT(), here = cur && lv.some((l) => l.folder === cur.name) ? cur.name : n ? lv[n - 1].folder : "";
    if (here) await ppOpenFloor(here);
    // A tower with no folder on it (the CLI tower always stands), or a
    // floor whose folder failed to open, has NOTHING to stream. The right half
    // used to keep the previous folder's chat there, under a caption naming
    // this tower, so a Prop's desk sat beside "THE ANTHROPIC TOWER". The
    // stream half is shown only when it really is this tower's (v11.50).
    const now = AT();
    document.querySelector("main").classList.toggle("pp-vacant", !(here && now && now.name === here));
    return;
  }
  // Nothing is entered unless the folder actually opened: a switch that did
  // not happen used to leave the inside and its caption on the NEW folder
  // while the stream, the tree and the terminal stayed on the old.
  if (!await reopenProject(e.folder)) return;
  // Captions as parts (sepText): a folder's or a Prop's name stays plain; only PROMPIT's separators are green.
  if (e.kind === "house") ppEnter(e, [e.butler + "’s house", "what " + e.butler + "’s computer is showing"]);
  else if (e.kind === "factory") ppEnter(e, ["the " + e.label + " factory", "what it is streaming"]);
  else ppEnter(e, [e.label, "chat here"]);
}
function ppTowerCaption(e) {
  const n = (e.levels || []).length;
  // Parts (sepText): the tower's label stays plain.
  return ["the " + e.label + " tower", n + " floor" + (n === 1 ? "" : "s"),
    n ? "click a floor for its stream, its cabinet for its files, its worker for a face" : "BOOK A FLOOR in the lobby to open a folder here"];
}
function ppEnter(e, cap) {
  document.querySelector("main").classList.add("pp-open");
  document.querySelector("main").classList.remove("pp-vacant", "pp-hall");   // the tower and hall branches set theirs after
  $("pp-inside").classList.remove("hidden");
  sepText($("pp-cap-text"), cap);
  ppStream();
  ppClosePicker();
  if (ppIn) ppIn.destroy();
  ppDeployWant++;
  ppPicked = e.key;
  $("pp-in-scroll").scrollTop = 0;
  ppIn = Promport.enter($("pp-in-canvas"), $("pp-in-scroll"), $("pp-in-spacer"), e, {
    onHit: (kind, data, at) => {
      if (kind === "cabinet") { ppFiles(data && data.folder).catch(oops); return; }
      if (kind === "worker" && data && data.folder) { ppFacePicker(data.folder, at); return; }
      if (kind === "level" && data && data.folder) { ppOpenFloor(data.folder).catch(oops); return; }
      if (kind === "book" && e.kind === "tower") { ppBookFloor(e.provider); return; }
      if (kind === "room" && PP_CIVIC[e.kind] && data) { ppCivicRoom(e, String(data.room || "")); return; }
      if (kind === "room" && e.kind === "library") { selectPanel("library"); return; }
      ppStream();
      if (kind === "computer" && e.kind === "house") propView("chat");
      if (kind === "board" && e.kind === "house") propView("tasks");
      // v12.55: a house's paperwork is DONE, and its Prop is SETUP (the name, the face, the profile).
      // A walker in the street still takes you to the prompt.
      if (kind === "papers" && e.kind === "house") propView("done");
      if (kind === "person") { if (e.kind === "house") propView("setup"); else $("prompt").focus(); }
    },
  });
  if (typeof termRelayout === "function") termRelayout();
}
/** A tower floor: its folder's stream beside the X-ray, the floor marked. */
async function ppOpenFloor(folder) {
  if (!await reopenProject(folder)) return;
  // A tower floor shows its terminals, which are CLI mode's (v11.94), also for
  // a folder last used in Pump. Viewing does not file anything.
  setMode("cli");
  document.querySelector("main").classList.remove("pp-vacant");
  ppStream();
  if (ppIn) ppIn.select(folder);
}
function ppLeave() {
  ppStream();
  ppClosePicker();
  document.querySelector("main").classList.remove("pp-open", "pp-vacant", "pp-hall");
  $("pp-inside").classList.add("hidden");
  if (ppIn) { ppIn.destroy(); ppIn = null; }
  ppDeployWant++;
  ppPicked = null;
  if (typeof Promport !== "undefined" && Promport && ppShown()) Promport.relayout();
}

/* The civic quarter (v12.85; City Hall since v11.70): a building, and its panel beside the inside, the same panel the
   rail opens on the desktop. The hall's layout (pp-hall) puts the panel column, or the GUIDE and CREDITS views, beside
   an inside. A click on a station opens the panel at what that station stands for. */
function ppCivicCaption(e, part) {
  const c = PP_CIVIC[e.kind], t = AT();
  // Parts (sepText): the folder's name and the part (a document's title, a skill) stay plain.
  return [c.cap, PANEL_TITLE[c.panel], ...(c.panel === "rules" ? [t ? t.name : "no folder open"] : []), ...(part ? [part] : [])];
}
function ppCivic(e) {
  const c = PP_CIVIC[e.kind];
  ppCivicPart = "";
  ppEnter(e, ppCivicCaption(e, ""));
  document.querySelector("main").classList.add("pp-hall");
  // SKILLS re-reads the skills as it opens, and refreshSkills repaints the city, so the university's case is current.
  selectPanel(c.panel);
  if (typeof termRelayout === "function") termRelayout();
}
function ppCivicRoom(e, room) {
  const c = PP_CIVIC[e.kind], ticket = ++ppDeployWant;
  let part = "";
  if (e.kind === "museum") {
    creditOpen = room;
    // As a click on the CREDITS nav does: the new document from its top, its section marked.
    if (railPanel === "credits") renderCredits(); else selectPanel("credits");
    $("cv-main").scrollTop = 0; markCreditSection();
    const d = creditDocs.find((x) => x.id === creditOpen); part = d ? d.title : "";
  } else if (e.kind === "helpstand" && PP_GUIDE_SECTION[room]) {
    const i = GUIDE_ENTRIES.findIndex((g) => g.section === PP_GUIDE_SECTION[room]);
    if (i >= 0) guideSel = i;
    if (railPanel === "guide") renderGuideView(); else selectPanel("guide");
    $("gv-main").scrollTop = 0;   // as a click on the GUIDE's contents does: the entry from its top
    part = PP_GUIDE_SECTION[room];
  } else if (e.kind === "university" && room.startsWith("skill:")) {
    if (railPanel !== "skills") selectPanel("skills");
    openSkill(room.slice(6)); part = room.slice(6);
  } else if (e.kind === "university" && room === "new") {
    if (railPanel !== "skills") selectPanel("skills");
    newSkill().catch(oops); part = "new skill";
  } else {
    if (railPanel !== c.panel) selectPanel(c.panel);
    if (e.kind === "police" && PP_DEPLOY_GROUP[room]) { const g = PP_DEPLOY_GROUP[room]; ppDeployLanded(() => { if (ticket === ppDeployWant) ppFocusLabel("deploy", g); }); part = g; }
    if (e.kind === "cityhall" && PP_SET_LABEL[room]) { ppFocusLabel("set", PP_SET_LABEL[room]); part = PP_SET_LABEL[room]; }
    // A part that is hidden (DONE WHEN and CONDITIONS outside Pump mode) is not named: the caption says only what is shown.
    if (e.kind === "court" && PP_RULES_PART[room]) { const p = PP_RULES_PART[room]; if (ppFocusEl($(p.id))) part = p.label; }
  }
  ppCivicPart = part;
  sepText($("pp-cap-text"), ppCivicCaption(e, part));
  if (ppIn) ppIn.select(room);
  if (typeof termRelayout === "function") termRelayout();
}
/** Scroll a panel's part into view and mark it for a moment. A part that is hidden (CONDITIONS outside Pump mode) or
 *  not there is left alone: the panel is open either way. True when the part was shown and marked. */
function ppFocusEl(el) {
  if (!el || el.closest(".hidden")) return false;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.add("pp-flash");
  // A second click within the moment restarts it: the first click's timer must not take the second's mark away early.
  clearTimeout(el._ppFlash);
  el._ppFlash = setTimeout(() => el.classList.remove("pp-flash"), 1400);
  return true;
}
/** The section heading (`.lbl`) of `panel` whose own words start with `word`, marked. */
function ppFocusLabel(panel, word) {
  const host = $("panel-" + panel);
  const hit = host && [...host.querySelectorAll(".lbl")].find((l) => (l.firstChild && l.firstChild.textContent || "").trim().toUpperCase().startsWith(word));
  if (hit) ppFocusEl(hit.closest(".cpad, .dep-grp") || hit);
}
/** DEPLOY draws its rows once it has read the install. Marking a heading while a refresh is on its way marked rows that
 *  refresh then replaced, so the mark vanished: `then` runs once the newest refresh has landed (depLanded), or after ten
 *  seconds if one never does (a refresh that threw). */
function ppDeployLanded(then, tries = 100) {
  if (depLanded >= depLoadSeq || tries <= 0) { then(); return; }
  setTimeout(() => ppDeployLanded(then, tries - 1), 100);
}

/* The Library (v11.88): the shelf as a building. Inside, the sealed files are
   the books; beside it, the LIBRARY panel, the same one the rail opens (the
   hall's layout, pp-hall, puts the rail's panel column beside an inside). */
function ppLibrary(e) {
  ppEnter(e, "the library · every sealed file is a book · the shelves or the desk open the panel");
  document.querySelector("main").classList.add("pp-hall");
  selectPanel("library");
  if (typeof termRelayout === "function") termRelayout();
}

/* BOOK A FLOOR (v11.70): the lobby's plaque. The folder picker, then the same
   open PROJECTS does (addProject: its refusals of a drive, PROMPIT's own folder
   and an unsandboxable path all still apply), then the folder is put on this
   tower and the company's CLI is started in it. What it refuses, it refuses
   BEFORE anything is opened or changed. */
function ppCompanyCli(company) {
  for (const [cli, co] of Object.entries(PP_CLI_COMPANY)) if (co === company) return cli;
  return "";
}
function ppBookFloor(company) {
  if (!ppCompanyCli(company) && company !== "cli") return;
  dirTarget = "book:" + company;
  browseFolder().catch(oops);
}
async function ppBookFolder(chosen, base, company) {
  // The neutral CLI tower (v12.96) has no CLI of its own: its booking opens the terminal dialog instead, where
  // the operator chooses what runs, and that choice is what moves a folder onto a company's tower.
  const cli = ppCompanyCli(company), coName = PP_COMPANY_NAME[company] || company, neutral = company === "cli";
  if (!cli && !neutral) return;
  await ppFetchProjects();
  const refuse = (name) => {
    if (propFor(name)) return "“" + name + "” belongs to a Prop. Its house is in the city, and a Prop's folder cannot be a tower floor.";
    if (ppChatsHome && name === ppChatsHome) return "“" + name + "” is the chats home, where every chat with no folder opens. It cannot be a tower floor, or those chats would open onto a terminal.";
    return "";
  };
  const was = ppProjects.find((p) => sameRoot(p.path, chosen));
  if (was) {
    const why = refuse(was.name);
    if (why) { prompitAlert(why); return; }
    const onCo = folderModes(was.name).includes("cli") ? ppFolderCompany(was.name) : "";
    // A folder that remembers a company's CLI stands on that company's tower: booking it on the CLI tower could
    // not move it, so it is said and nothing is opened or changed.
    if (neutral && onCo && onCo !== company) {
      prompitAlert("“" + was.name + "” is a floor of the " + (PP_COMPANY_NAME[onCo] || onCo) + " tower, because it remembers that company's CLI. It stays there; open it from that tower.");
      return;
    }
    if (onCo !== company) {
      const what = onCo ? "a floor of the " + (PP_COMPANY_NAME[onCo] || onCo) + " tower" : listModeFor(was.name) === "loop" ? "a Pump folder" : "a Pep folder";
      if (!await prompitConfirm("BOOK “" + was.name + "” HERE",
        "“" + was.name + "” is " + what + ".\n\nBooking it puts it on the " + coName + " tower and " + (neutral ? "opens the terminal dialog, where you choose what runs in it" : "starts " + cli + " in it") + ". It stays in any list it is already in, and its files and its chat history stay where they are.",
        "BOOK IT", false)) return;
    }
  }
  await addProject(true, chosen, base);
  const t = AT();
  if (!t || !sameRoot(t.root, chosen)) return;   // declined or refused: addProject has already said why
  const why = refuse(t.name);
  if (why) { prompitAlert(why); return; }
  if (cli) {
    PREFS.project_prefs[t.name] = Object.assign(PREFS.project_prefs[t.name] || {}, { cli });
    queuePrefs({ project: t.name, prefs: { cli } });
  }
  // Booked means a CLI folder (v11.94): listed under CLI, opened in CLI mode.
  // Its engine is left as it was, for any Pep or Pump use of the folder.
  await fileFolderMode(t.name, "cli");
  setMode("cli");
  await ppFetchProjects();
  const tw = promportModel().entities.find((x) => x.key === ppPicked);
  if (ppIn && tw && tw.kind === "tower") { ppIn.update(tw); sepText($("pp-cap-text"), ppTowerCaption(tw)); }
  ppRefresh();
  await ppOpenFloor(t.name);
  // One CLI per booking. A floor that already has a live terminal keeps it.
  if ([...TERMS.values()].some((r) => r.meta.project === t.name && !r.meta.exited)) return;
  if (!cli) { openTerm(); return; }   // the CLI tower: the operator picks the CLI, or a plain shell
  if (termMax - TERMS.size <= 0) { termNotice("All " + termMax + " terminal slots are in use. Close one, then start " + cli + " from the terminal panel.", true); return; }
  wsSendTerm({ action: "TERM_OPEN", project: t.name, launch: cli, cols: 100, rows: 30 });
}

/* The file cabinet (v11.45): the folder's tree beside the inside, and a
   clicked file in the inspector's REVIEW, the same two panels the desktop
   uses. STREAM, a click on the computer, a floor or the resident, and
   leaving the inside all go back to the stream. */
let ppFilesOn = false;
async function ppFiles(folder) {
  if (folder && (!AT() || AT().name !== folder)) await reopenProject(folder);
  const t = AT();
  if (!t) return;
  if (ppIn && ppPicked && ppPicked.startsWith("p:")) ppIn.select(t.name);
  ppFilesOn = true;
  document.querySelector("main").classList.add("pp-showfiles");
  $("pp-files").classList.remove("hidden");
  sepText($("pp-files-name"), [t.name, "files"]);   // parts: the folder's name stays plain
  // v12.33: the whole name on hover, since the refresh beside it leaves less room.
  $("pp-files-name").title = t.name;
  placeTree();
  loadTree(t).catch(oops);
  loadOutbox(t).catch(() => {});
  if (inspCollapsed) collapseInspector(false);
  if (t.rightTab !== "files") rtab("files");
  if (typeof termRelayout === "function") termRelayout();
}
function ppStream() {
  if (!ppFilesOn) return;
  ppFilesOn = false;
  document.querySelector("main").classList.remove("pp-showfiles");
  $("pp-files").classList.add("hidden");
  placeTree();
  if (typeof termRelayout === "function") termRelayout();
}
/** The file tree has one home at a time (v11.45): Promport's files view while
 *  that is open, PROPS > FOLDERS while that is on screen, PROJECTS
 *  otherwise. One tree moved between them, never a second renderer; the tree
 *  code finds its elements by id, so where it sits does not matter to it.
 *  ROLLBACK (#snap-wrap) is never placed with it: it lives in HISTORY only. */
function placeTree() {
  const sec = $("tree-sec");
  if (!sec) return;
  const inFolders = !ppFilesOn && propPanelShown() && btlPanelView === "folders";
  const host = ppFilesOn ? $("pp-files-tree") : inFolders ? $("btl-tree-slot") : $("tree-home");
  $("btl-tree-slot").classList.toggle("hidden", !inFolders);
  if (sec.parentElement !== host) host.appendChild(sec);
  // ROLLBACK: under HISTORY's chat list, in every mode and view.
  const snaps = $("snap-wrap"), hist = $("panel-chats");
  if (!snaps || !hist) return;
  if (snaps.parentElement !== hist) hist.appendChild(snaps);
}
/** Whether ROLLBACK's home (HISTORY) is on screen, so the open folder's points are worth reading. */
function snapsShown() {
  return railPanel === "chats";
}

/* A tower worker's face (v11.45): the Props' ten faces and six inks, chosen
   per cloud folder and stored with that folder's settings. */
let ppPickerEl = null;
function ppClosePicker() { if (ppPickerEl) { ppPickerEl.remove(); ppPickerEl = null; } }
function ppFacePicker(folder, at) {
  ppClosePicker();
  const cur = ppFolderFace(folder, "amber");
  const wrap = document.createElement("div");
  wrap.className = "btl-picker pp-picker";
  const head = document.createElement("div");
  head.className = "pp-picker-head";
  const nm = document.createElement("span");
  sepText(nm, [folder, "worker"]);   // parts: the folder's name stays plain
  const x = document.createElement("button");
  x.className = "linkbtn"; x.textContent = "✕"; x.title = "Close";
  x.onclick = (ev) => { ev.stopPropagation(); ppClosePicker(); };
  head.appendChild(nm); head.appendChild(x);
  const faces = document.createElement("div");
  faces.className = "btl-faces";
  for (const id of Object.keys(PROP_AVATARS)) {
    const tile = document.createElement("button");
    tile.className = "btl-facetile" + (id === cur.id ? " on" : "");
    tile.title = id;
    tile.appendChild(propAvatar(id, cur.ink, 24, false));
    tile.onclick = (ev) => { ev.stopPropagation(); ppSetFolderFace(folder, { avatar: id }); };
    faces.appendChild(tile);
  }
  const inks = document.createElement("div");
  inks.className = "btl-inks";
  for (const ink of PROP_INKS) {
    const tile = document.createElement("button");
    tile.className = "btl-ink av-" + ink + (ink === cur.ink ? " on" : "");
    tile.title = ink;
    tile.onclick = (ev) => { ev.stopPropagation(); ppSetFolderFace(folder, { ink }); };
    inks.appendChild(tile);
  }
  wrap.appendChild(head); wrap.appendChild(faces); wrap.appendChild(inks);
  wrap.onclick = (ev) => ev.stopPropagation();
  document.body.appendChild(wrap);
  const r = wrap.getBoundingClientRect(), cx = at ? at.clientX : innerWidth / 2, cy = at ? at.clientY : innerHeight / 2;
  wrap.style.left = Math.round(Math.min(innerWidth - r.width - 12, Math.max(12, cx - r.width / 2))) + "px";
  wrap.style.top = Math.round(Math.min(innerHeight - r.height - 12, Math.max(12, cy + 16))) + "px";
  ppPickerEl = wrap;
  setTimeout(() => document.addEventListener("click", ppClosePicker, { once: true }), 0);
}
function ppSetFolderFace(folder, patch) {
  PREFS.project_prefs[folder] = Object.assign(PREFS.project_prefs[folder] || {}, patch);
  queuePrefs({ project: folder, prefs: patch });
  ppRefresh();
  // Rebuilt in place so the tile marked as chosen follows the choice.
  const el = ppPickerEl;
  if (el) ppFacePicker(folder, { clientX: el.offsetLeft + el.offsetWidth / 2, clientY: el.offsetTop - 16 });
}

/** The footer: zoom, shown as a percentage of the home view, the music and
 *  its volume, and the hour the city is lit for. */
function ppZoom(f) { if (typeof Promport !== "undefined") Promport.zoomBy(f); }
function ppZoomReset() { if (typeof Promport !== "undefined") Promport.zoomReset(); }
function ppZoomLabel(pct) { $("pp-zoom").textContent = pct + "%"; }
/** The turn-around arrow for Rotate (v12.40): an arrow round an upright axis, built as elements (no markup strings). */
function ppTurnIcon() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of [["class", "pk-ic"], ["viewBox", "0 0 24 24"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "2"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
  for (const d of ["M4 11c0-2.8 3.6-5 8-5s8 2.2 8 5-3.6 5-8 5H5.5", "M8.5 13.5L5.5 16l3 2.5", "M12 3v3"]) {
    const p = document.createElementNS(NS, "path"); p.setAttribute("d", d); svg.appendChild(p);
  }
  return svg;
}
/** Right-click on a building (v11.95): a menu at the pointer with one act,
 *  turning it to face the other way. Built with createElement: the name at its
 *  head is a folder's, and a folder name is never markup. */
function ppMenu(e, x, y) {
  const menu = $("pp-menu"); if (!menu) return;
  closePicks();
  menu.textContent = "";
  const head = document.createElement("div"); head.className = "pk-s pp-menu-head"; head.textContent = e.label || "";
  menu.appendChild(head);
  const row = document.createElement("div"); row.className = "pickopt";
  const top = document.createElement("span"); top.className = "pk-top";
  // v12.40 (the operator's pick, B): a turn-around arrow, a building turning on the spot, and the word; no subtext.
  top.appendChild(ppTurnIcon());
  const t = document.createElement("span"); t.className = "pk-t"; t.textContent = "Rotate";
  top.appendChild(t); row.appendChild(top);
  row.onclick = (ev) => { ev.stopPropagation(); closePicks(); Promport.rotate(e.key); };
  menu.appendChild(row);
  menu.classList.remove("hidden");
  // At the pointer, kept inside the window.
  const M = 10, w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = Math.max(M, Math.min(x, window.innerWidth - w - M)) + "px";
  menu.style.top = Math.max(M, Math.min(y, window.innerHeight - h - M)) + "px";
  menu.style.bottom = "";
}
function ppMusic(v) {
  const m = ["upbeat", "melancholic", "off"].includes(v) ? v : "off";
  $("pp-music").value = m;
  if (typeof Promport !== "undefined" && Promport) Promport.music(m);
  saveUiPrefs({ promport_music: m });
}
function ppVolume(v) {
  const n = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  $("pp-vol").value = n; $("pp-vol-pct").textContent = n + "%";
  if (typeof Promport !== "undefined" && Promport) Promport.volume(n);
  saveUiPrefs({ promport_volume: n });
}
function ppTime(v) {
  const m = ["clock", "dawn", "day", "sunset", "night"].includes(v) ? v : "clock";
  $("pp-time").value = m;
  if (typeof Promport !== "undefined" && Promport) Promport.setTime(m);
  ppClockLabel();
  saveUiPrefs({ promport_time: m });
}
/** The linked option names the time it follows, so it is plain that the city
 *  runs on this computer's clock, and which time that is. */
let ppClockTimer = 0;
function ppClockLabel() {
  const d = new Date();
  $("pp-time-clock").textContent = "clock " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

/** "Needs you": a cloud folder's terminal produced output and then went quiet
 *  while you were looking elsewhere, which is what a prompt waiting for an
 *  answer looks like from outside. Cleared the moment that folder is opened. */
function ppTermActivity(project) {
  if (!project) return;
  const t = AT();
  if (t && t.name === project) return;
  clearTimeout(ppQuiet.get(project));
  ppQuiet.set(project, setTimeout(() => { ppAttention.add(project); ppRefresh(); }, 2500));
}

