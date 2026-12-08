"use strict";
/** STOP ALL goes red when this page can see something running. It is never
 *  hidden: a run it cannot see is the case the button exists for. */
function syncStopAll() {
  const el = $("btn-stopall");
  if (!el) return;
  const live = [...tabs.values()].some((t) => t.running) || propRunningAll.length > 0;
  el.classList.toggle("danger", live);
}

/* ---------------------------- projects ---------------------------- */
/** What the header tab strip used to say, said where the projects now live.
 *
 *  The name is unchanged on purpose: ten call sites already mean "the set of
 *  open projects changed", and they all still do. What changed is where the
 *  answer is drawn — the RECENT rows and a badge on the rail — so this does NOT
 *  refetch the project list. It repaints state the page already holds, which is
 *  what lets it be called on every stream event without a request behind it. */
function renderTabs() {
  ppRefresh();
  paintRecentState();
  syncProjectBadge();
}

/** A count of projects GENERATING, on the rail icon, so a run in a project you
 *  are not looking at is visible with the panel shut — the one thing the tab
 *  strip did that a panel cannot. Counts running, not merely open: a badge that
 *  showed "3" all day would say nothing. */
function syncProjectBadge() {
  syncStopAll();
  const el = $("rail-run");
  if (!el) return;
  const n = [...tabs.values()].filter((t) => t.running).length;
  el.textContent = String(n);
  el.classList.toggle("hidden", !n);
  const btn = document.querySelector('.rail .ri[data-p="work"]');
  if (btn) {
    btn.title = n
      ? `Projects: ${n} still generating`
      : "Projects: open, switch, close";
  }
}

/** Mark the RECENT rows that are open, active, or generating, from what the
 *  page already knows. Rows it cannot find are simply not there yet; the next
 *  refreshReopen() builds them with the same state. */
function paintRecentState() {
  const host = $("recent-list");
  if (!host) return;
  const open = new Map([...tabs.values()].map((t) => [t.name, t]));
  const activeName = tabs.get(activeId)?.name || "";
  for (const row of host.querySelectorAll(".recent")) {
    const name = row.dataset.name || "";
    const t = open.get(name);
    row.classList.toggle("on", !!t);
    row.classList.toggle("active", name === activeName);
    const dot = row.querySelector(".rdot");
    if (dot) {
      const busy = !!(t && (t.running || t.hasActivity));
      dot.classList.toggle("hidden", !busy);
      dot.classList.toggle("busy", !!(t && t.running));
      dot.title = t && t.running ? "still generating" : "finished while you were elsewhere";
    }
  }
  // The close control follows the ACTIVE project; no tab, no button.
  const pc = $("proj-close");
  if (pc) pc.classList.toggle("hidden", !tabs.get(activeId));
}

function activate(id) {
  if (!tabs.has(id)) return;
  // The words in the composer belong to the folder they were typed in.
  const leaving = AT();
  // v12.69 (B9): ALWAYS kept, the folder already on screen included. Clicking it put the draft stored the last time
  // you left it back over what you had typed since. Rules typed in the last 600 ms are saved now for the same reason:
  // the box is refilled from t.rules below.
  if (leaving) {
    leaving.draft = $("prompt").value;
    if (rulesTimer) saveRules(leaving, rulesText()).catch(oops);
  }
  activeId = id;
  const t = tabs.get(id);
  $("prompt").value = t.draft || "";
  autoGrow();
  t.hasActivity = false;
  ppAttention.delete(t.name); clearTimeout(ppQuiet.get(t.name));
  // The preview belongs to the project that was open; leaving the drawer up
  // showed another project's page under this project's name.
  $("drawer").classList.remove("open");
  previewShowFrame(); $("preview-frame").src = "about:blank"; $("addr").value = "";
  // Per project, so switching tabs never shows another project's points. Next version: the points wherever ROLLBACK's
  // home is on screen (HISTORY, or with the tree in PROPS > FOLDERS or Promport's files view), the outbox as before.
  if (railPanel === "work") loadOutbox(t).catch(() => {});
  if (snapsShown()) loadSnaps(t).catch(() => {});
  setRulesText(t.rules || "");
  renderTabs(); renderChat(); renderTree(); renderShell(); renderTray(); renderRight(); updateCounters(); syncButtons(); renderLoop(t);
  // Switching tabs must repoint the face at the run you are now looking at,
  // otherwise it keeps reporting the tab you just left.
  syncFace();
  // Status line is per project; it used to keep showing the previous tab's.
  // Through setStatus, NOT a second copy of its logic. This used to set
  // `textContent` on the row itself, which silently deleted the face and the
  // text span that now live inside it — and left setStatus throwing on the very
  // next call. One writer for one element.
  setStatus(t, t.status || "", t.statusErr, t.statusBusy, t.statusStep);
  applyProjectPrefs(t);
  // v12.37: the mode on screen now (the folder's own, once its preferences are applied) remembers this folder as the one
  // it last showed, and a folder is on screen, so there is no offer to make.
  lastByMode[$("mode").value] = id;
  modeOffer = null;
  // The terminal column belongs to a project too, so repaint it for this one.
  // Sessions in other folders keep running; they are just not shown here.
  if (typeof renderTermStrip === "function") { renderTermStrip(); termRelayout(); }
  // CHATS is per project, so switching projects changes the whole list. Only
  // when that panel is the one on screen: fetching a listing nobody is looking
  // at is a request for nothing.
  if (railPanel === "chats") refreshChats().catch(() => {});   // v12.75 (review g7 G1b): async, and nothing waits on it
  if (railPanel === "work") refreshReopen().catch(() => {});
  if (railPanel === "rules") growRules();
  if (!t.rulesLoaded) loadRules(t).catch(oops);
  if (t.treeDirty || !t.tree) { t.treeDirty = false; loadTree(t).catch(oops); }
  // 25 November 2026: and the named notices that came while no folder was open, once its saved chat is read (a line
  // added before that would stop the saved chat being loaded).
  if (!t.messages.length) { t.chatPending = true; loadChat(t).catch(oops).finally(() => { t.chatPending = false; sayHeldNotices(); }); }
  else sayHeldNotices();
}

async function loadChat(t) {
  const r = await api("/api/chat?project=" + encodeURIComponent(t.name));
  if (r.data.usage) {
    t.tokIn = r.data.usage.in || 0;
    t.tokOut = r.data.usage.out || 0;
    t.tokThink = r.data.usage.think || 0;
    if (t === AT()) updateCounters();
  }
  // Between the request and the reply the operator may have sent a message.
  // Replacing t.messages then would drop their turn, leave streamIdx pointing
  // into an OLD reply, and stream the live answer into the middle of it.
  if (t.running || t.messages.length) return;
  if (Array.isArray(r.data.messages) && r.data.messages.length) {
    // The reply offsets ride along (v11.99): without them a saved Pump run
    // is read as one text again, which is the defect they exist to end.
    // And what became of each block (next version), drawn on its card as it was live.
    // And its reasoning (next version), read back by the server from thinking.log for the page alone: one folded THINKING
    // card per reply, as a finished reply shows in the same tab.
    // And a compaction note's record (next version, PEP COMPACT AT), only when sound (pepCompactOf): without it a reload drew
    // the note as one of PROMPIT's plain notes, with no summary to open.
    t.messages = r.data.messages.map((m) => ({ role: m.role, content: m.content, ts: m.ts, ...(m.role === "assistant" && Array.isArray(m.parts) ? { parts: m.parts } : {}), ...(m.role === "assistant" && Array.isArray(m.acts) ? { acts: m.acts } : {}), ...(m.role === "assistant" && typeof m.think === "string" ? { think: m.think } : {}), ...(pepCompactOf(m) ? { compact: pepCompactOf(m) } : {}) }));
    t.streamIdx = -1; t.chatTrimmed = chatFull(t);   // next version: read back at the cap, older ones may have gone
    chatFresh(t);   // next version: a chat loaded afresh, its keys from 0 and the old chat's forgotten
    if (t === AT()) { renderChat(); updateCounters(); }
  }
}

async function loadRules(t) {
  const r = await api("/api/workspace/prompit?project=" + encodeURIComponent(t.name));
  // v12.69 (B8): a failed read leaves the box unsaved, not blank-and-saved. `rulesDisk` is what the file holds, so a
  // box left as it was writes nothing.
  if (!r.ok || typeof r.data.content !== "string") {
    t.rulesLoaded = false;
    setStatus(t, "⚠ " + ((r.data && r.data.error) || ("the rules could not be read (" + r.status + ")")) + ". The RULES box is not saved until they load.", true);
    return;
  }
  t.rules = r.data.content; t.rulesDisk = t.rules;
  t.rulesLoaded = true;
  if (t === AT()) setRulesText(t.rules);
}

/** Grow the rules box with its content, within the left column. */
function growRules() {
  const panel = $("panel-rules");
  const split = !$("cond-wrap").classList.contains("hidden");
  // Two boxes share the space when the conditions are split out, so neither
  // may claim the whole allowance on its own.
  const room = Math.max(96, Math.round((panel ? panel.clientHeight : 400) * (split ? 0.26 : 0.45)));
  for (const id of split ? ["rules", "rulescond"] : ["rules"]) {
    const el = $(id);
    el.style.height = "auto";
    const want = Math.min(el.scrollHeight, room);
    el.style.height = want + "px";
    el.style.overflowY = el.scrollHeight > room ? "auto" : "hidden";
  }
}

/* ------------------ prose and conditions, side by side ------------------ */
/*
 * PROMPIT.md holds two quite different things: prose, which is ADVICE the model
 * may or may not follow, and the `## PROMPIT-` blocks, which PROMPIT reads itself
 * and applies in code. Mixing them in one box makes it far too easy to write a
 * condition in the prose half, where it is read as ordinary text and silently
 * does nothing. In loop mode — the only mode where the conditions do anything —
 * they get their own box, with the split made and re-joined on the fly. The
 * FILE is unchanged: one PROMPIT.md, exactly as before.
 */
/* PROMPIT-TEST joined the two in v11.75. It is applied in code exactly as they
   are — PROMPIT runs that script itself — so leaving it above the split put it
   in the half the panel labels GUIDANCE, advice only, which is the opposite of
   what it is. The FILE is unchanged either way; this decides which box shows
   it. */
const COND_HEAD = /^\s{0,3}#{1,6}\s*PROMPIT-(DONE|ENFORCE|TEST)\s*$/im;

/* ---------------------------- done when ---------------------------------- */
/* The finish line, composed rather than typed. Every line it produces is one
   the conditions box accepts by hand; the point is that "script:" is the
   default and the note says plainly which checks an empty file would pass. */

function doneWhenLine() {
  const kind = $("dw-kind").value;
  const file = $("dw-file").value.trim();
  const text = $("dw-text").value.trim();
  if (!file) return "";
  if (kind === "contains") return text ? "contains: " + file + " :: " + text : "";
  return kind + ": " + file;
}

function syncDoneWhen() {
  const kind = $("dw-kind").value;
  $("dw-text").classList.toggle("hidden", kind !== "contains");
  $("dw-file").placeholder = kind === "script" ? "test/run.js" : kind === "typecheck" ? "src/main.ts" : "index.html";
  const line = doneWhenLine();
  $("dw-add").disabled = !line;
  const weak = kind === "exists";
  // v12.46: what ADD will add, and the warning for the one check an empty file passes. What each kind means is in RULES's ?
  // (the explanations that stood here at rest, the operator's "too many subtexts that are just mere explanations").
  $("dw-note").textContent = line
    ? (weak ? "Adds  " + line + ". An EMPTY index.html would pass this. A script check cannot be faked." : "Adds  " + line)
    : "";
  $("dw-note").style.color = weak && line ? "var(--warn)" : "var(--mut2)";
}

function addDoneWhen() {
  const line = doneWhenLine();
  if (!line) return;
  // INTO the DONE section, wherever it sits. This used to append to the end
  // of the conditions box, so with ENFORCE below DONE the new check landed
  // under ENFORCE, where the server reports it as not understood and the
  // finish line never gains it.
  const whole = rulesText();
  if (ruleRows(whole, "PROMPIT-DONE").some((r) => r.rule === line)) { setStatus(AT(), "that check is already there", true); return; }
  setRulesText(editRuleSection(whole, "PROMPIT-DONE", ruleAppend(line)));
  saveRules().catch(oops);   // v12.75 (review g7 G1b): async, started from a click
  $("dw-file").value = ""; $("dw-text").value = "";
  syncDoneWhen();
  setStatus(AT(), "finish line: " + line, false);
}

/* --------------------------- the rules strip ----------------------------- */
/*
 * The three headed sections of PROMPIT.md, on the surface the operator is
 * already looking at. Everything here reads and writes the SAME whole file the
 * RULES panel does, through the same `saveRules` and the same endpoint, so
 * there is one PROMPIT.md and one writer. Nothing about what PROMPIT enforces,
 * or about what the model may do with that file, is touched.
 *
 * The section editing is pure string work on the whole file, never on the
 * panel's textareas: the panel may not have loaded yet, and writing an empty
 * box back would erase the operator's rules.
 */

/** Where one `## PROMPIT-X` section sits, found exactly as the server's
 *  `prompitSection` finds it: its heading (or the legacy CODIT- spelling),
 *  then every line up to the next heading of ANY kind that is not inside a
 *  code fence. Indices into `lines`, so an edit touches one line and leaves
 *  every other byte of the file alone. Null when there is no such heading.
 *
 *  v11.75 ended a section only at the next PROMPIT- heading. So an
 *  operator's own `## Notes` under ENFORCE was read as part of it: its prose
 *  counted as rules, and removing one rule rewrote the section and erased
 *  the heading. */
function ruleSpan(lines, name) {
  const bare = (l) => l.replace(/\r$/, "");
  const head = new RegExp("^\\s{0,3}#{1,6}\\s*(?:PROMPIT|CODIT)" + name.slice(7) + "\\s*$", "i");
  const at = lines.findIndex((l) => head.test(bare(l)));
  if (at < 0) return null;
  let end = at + 1, inFence = false;
  for (; end < lines.length; end++) {
    if (/^\s{0,3}(```|~~~)/.test(bare(lines[end]))) { inFence = !inFence; continue; }
    if (!inFence && /^\s{0,3}#{1,6}\s/.test(bare(lines[end]))) break;
  }
  return { at, end };
}

/** The lines of one section that PROMPIT reads, each with its index in the
 *  file and whether the server ACTS on it. Stripped exactly as the server
 *  strips them: `ruleLines` for DONE and ENFORCE, `parseTestScript` for TEST,
 *  and those two differ (only TEST drops backticks and `<!--` lines). So a
 *  backticked fence line is a line the server reports as not understood and
 *  does not enforce, and the chip must say so rather than count it. */
function ruleRows(md, name) {
  const lines = String(md || "").split("\n").map((l) => l.replace(/\r$/, ""));
  const span = ruleSpan(lines, name);
  const rows = [];
  if (!span) return rows;
  const test = name === "PROMPIT-TEST";
  for (let i = span.at + 1; i < span.end; i++) {
    const rule = test
      ? lines[i].trim().replace(/^[-*]\s+/, "").replace(/^`(.*)`$/, "$1").trim()
      : lines[i].replace(/^\s*[-*+]\s+/, "").trim();
    if (!rule || rule.startsWith("#")) continue;
    if (test ? rule.startsWith("<!--") : rule.startsWith("```") || rule.startsWith("//")) continue;
    rows.push({ i, rule, ok: test || ruleUnderstood(name, rule) });
  }
  return rows;
}

/** Whether the server's `parseEnforce` / `parseDoneChecks` act on one line
 *  or report it as not understood. A copy of their key sets, so a test runs
 *  this against the server's parsers line by line and fails if they drift. */
function ruleUnderstood(name, rule) {
  const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(rule);
  if (!m) return false;
  const key = m[1].toLowerCase(), val = m[2].trim();
  if (name === "PROMPIT-ENFORCE") {
    if (key === "max-file-bytes") { const n = parseInt(val.replace(/[_,\s]/g, ""), 10); return Number.isFinite(n) && n > 0; }
    if (key === "test-timeout") return /^\d+$/.test(val) && parseInt(val, 10) > 0;
    return ["deny-write", "deny-read", "allow-write", "canary"].includes(key);
  }
  if (!val) return false;
  if (["exists", "absent", "script", "smoke", "typecheck"].includes(key)) return true;
  if (key !== "contains" && key !== "absent-in") return false;
  const at = val.indexOf("::");
  return at >= 0 && !!val.slice(0, at).trim() && !!val.slice(at + 2).trim();
}

/** The file with one section's body lines rewritten by `edit(body, from, cr)`
 *  and every other byte left alone. `from` is the file index of `body[0]`;
 *  `cr` is "\r" in a CRLF file, for the lines `edit` creates. A section left
 *  with nothing but blank lines goes, heading and all, and a missing one is
 *  added at the end of the file. */
function editRuleSection(md, name, edit) {
  const src = String(md || "");
  const cr = src.includes("\r\n") ? "\r" : "";
  const lines = src.split("\n");
  const span = ruleSpan(lines, name);
  if (!span) {
    const add = edit([], lines.length, cr).filter((l) => l.trim());
    if (!add.length) return src;
    const base = src.replace(/\s+$/, "");
    return (base ? base + cr + "\n" + cr + "\n" : "") + ["## " + name + cr, ...add].join("\n") + "\n";
  }
  const body = edit(lines.slice(span.at + 1, span.end), span.at + 1, cr);
  const keep = body.some((l) => l.trim());
  // Removing a section that ran to the end of the file keeps its final newline.
  const tail = !keep && span.end === lines.length && lines[lines.length - 1] === "" ? [""] : [];
  lines.splice(span.at, span.end - span.at, ...(keep ? [lines[span.at], ...body] : tail));
  return lines.join("\n");
}

/** An `edit` that adds one line after the section's last non-blank line, so
 *  the blank line before the next heading stays where it was. */
function ruleAppend(line) {
  return (body, _from, cr) => {
    let k = body.length;
    while (k && !body[k - 1].trim()) k--;
    return [...body.slice(0, k), line + cr, ...body.slice(k)];
  };
}

/** Write a new whole PROMPIT.md for the active tab. `saveRules` is the one
 *  writer, and it sets `t.rules` and repaints the chips itself. */
async function putRules(next) {
  const t = AT(); if (!t) return;
  setRulesText(next);
  await saveRules(t, next);
}

/** Paint the three chips. Loads the rules first if the operator has never
 *  opened the panel: the chips would otherwise report "none" for a project
 *  that has rules, which is the one thing they exist to stop. */
function refreshRuleStrip() {
  const strip = $("rstrip"); if (!strip) return;
  const t = AT();
  const m = $("mode").value;
  const on = !!t && (m === "loop" || m === "butler");
  strip.classList.toggle("hidden", !on);
  if (!on) { closeRuleChip(); return; }
  // v12.75 (review): drawn again only once they loaded. A read that failed (loadRules says so in the status line) asked
  // again from here at once, for ever.
  if (!t.rulesLoaded) { loadRules(t).then(() => { if (t.rulesLoaded) refreshRuleStrip(); }).catch(() => {}); return; }
  const md = t.rules || "";
  // The server's own normalisation of the one script path.
  const test = (ruleRows(md, "PROMPIT-TEST")[0]?.rule || "").replace(/\\/g, "/").replace(/^\.\//, "");
  // Named but not in the folder (v11.99): a run treats it as not set until
  // it exists and runs the model's own passing test meanwhile, so the chip
  // says so where the name was set. Only from a loaded tree, and never for a
  // dot folder, which the tree does not list.
  const missing = !!test && !!t.tree && !/(^|\/)\./.test(test) && !t.filePaths.some((p) => p.toLowerCase() === test.toLowerCase());
  // Parts (sepText): the script's name is the folder's, so only PROMPIT's separator is read for a dot.
  setRuleChip("rc-test", !!test, test ? (missing ? [test, "not in the folder yet"] : [test]) : "none");
  setRuleChip("rc-done", ...ruleCount(ruleRows(md, "PROMPIT-DONE"), "check"));
  setRuleChip("rc-fence", ...ruleCount(ruleRows(md, "PROMPIT-ENFORCE"), "rule"));
}

/** A chip's state and words: only lines PROMPIT acts on count, and any it
 *  does not understand are named beside them, in the words of the run's own
 *  start notice. A fence that is not enforced must not look like one. */
function ruleCount(rows, noun) {
  const n = rows.filter((r) => r.ok).length, bad = rows.length - n;
  const text = (n ? n + " " + noun + (n === 1 ? "" : "s") : "none") + (bad ? " · " + bad + " not understood" : "");
  return [n > 0, text];
}

function setRuleChip(id, on, text) {
  const el = $(id); if (!el) return;
  el.classList.toggle("on", !!on);
  const v = $(id + "-v"); if (v) sepText(v, text);
}

function closeRuleChip() {
  const p = $("rpop"); if (!p) return;
  p.classList.add("hidden");
  p.textContent = "";
  for (const id of ["rc-test", "rc-done", "rc-fence"]) { const el = $(id); if (el) el.classList.remove("open"); }
}

/** The kinds each picker offers. The DONE list is READ from the RULES panel's
 *  own DONE WHEN picker, so the two can never offer different checks; the
 *  placeholders are the ones `syncDoneWhen` gives. The FENCE list is every
 *  ENFORCE key the server parses except `allow-write`, which lifts a refusal
 *  and is left to the panel on purpose. */
function ruleDoneKinds() {
  return Array.from($("dw-kind")?.options || [], (o) => [o.value, o.textContent, o.value === "script" ? "test/run.js" : o.value === "typecheck" ? "src/main.ts" : "index.html"]);
}
const RULE_FENCE_KINDS = [
  ["deny-write", "may not be written", "dist/**, *.lock"],
  ["deny-read", "may not be read", "private/**"],
  ["canary", "reading this stops the run", "bait/passwords.txt"],
  ["max-file-bytes", "no file bigger than", "200000"],
  ["test-timeout", "seconds a Pump test may run", "180"],
];

/** Open one chip's picker, built with createElement throughout: every value in
 *  it is a path the operator typed, and a path is never markup (§3). */
function openRuleChip(ev, which) {
  if (ev) ev.stopPropagation();
  const t = AT(); if (!t) return;
  const pop = $("rpop"); if (!pop) return;
  const already = !pop.classList.contains("hidden") && pop.dataset.which === which;
  closeRuleChip();
  if (already) return;
  pop.dataset.which = which;
  const chip = $("rc-" + which); if (chip) chip.classList.add("open");
  const md = t.rules || "";
  const add = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    pop.appendChild(el);
    return el;
  };

  if (which === "test") {
    add("div", "rp-h", "## PROMPIT-TEST");
    add("div", "rp-n", "One script. PROMPIT runs it itself after every step that writes or patches, and the verdict goes into the next message. It never decides when the task is finished.");
    const row = add("div", "rp-row");
    const inp = document.createElement("input");
    inp.className = "inp mono"; inp.autocomplete = "off"; inp.placeholder = "test/run.js";
    const rows = ruleRows(md, "PROMPIT-TEST");
    inp.value = rows[0]?.rule || "";
    row.appendChild(inp);
    // Both replace only the lines the server reads as the script; a comment
    // the operator left in the section stays where it is.
    const without = (body, from) => body.filter((_, k) => !rows.some((r) => r.i === from + k));
    const set = document.createElement("button");
    set.className = "btn sm"; set.textContent = "SET";
    set.onclick = () => {
      const v = inp.value.trim();
      putRules(editRuleSection(md, "PROMPIT-TEST", (body, from, cr) => v ? ruleAppend(v)(without(body, from), from, cr) : without(body, from))).catch(oops);
      closeRuleChip();
    };
    row.appendChild(set);
    if (inp.value) {
      const clr = document.createElement("button");
      clr.className = "btn sm danger"; clr.textContent = "CLEAR";
      clr.onclick = () => { putRules(editRuleSection(md, "PROMPIT-TEST", without)).catch(oops); closeRuleChip(); };
      row.appendChild(clr);
    }
    add("div", "rp-n", "With no test set, PROMPIT adopts the first test-shaped script the model runs itself and passes, for that run only.");
  } else {
    const section = which === "done" ? "PROMPIT-DONE" : "PROMPIT-ENFORCE";
    const kinds = which === "done" ? ruleDoneKinds() : RULE_FENCE_KINDS;
    add("div", "rp-h", "## " + section);
    add("div", "rp-n", which === "done"
      ? "PROMPIT runs these itself when the model says it has finished, and sends it back if any fails. With none set, a run ends on the model's word and is labelled unverified."
      : "Applied in code, not advice. The model cannot argue with these and cannot edit them.");
    const rows = ruleRows(md, section);
    const list = add("div", "rp-list");
    if (!rows.length) {
      const e = document.createElement("div"); e.className = "rp-n"; e.textContent = "Nothing set.";
      list.appendChild(e);
    }
    for (const row of rows) {
      const r = document.createElement("div"); r.className = "rp-item" + (row.ok ? "" : " bad");
      const s = document.createElement("span"); s.className = "mono"; s.textContent = row.rule;
      if (!row.ok) s.title = "PROMPIT does not understand this line, so it is NOT enforced. Fix it in PROJECT RULES.";
      const x = document.createElement("button");
      x.className = "linkbtn danger"; x.textContent = "✕"; x.title = "Remove this line";
      // That one line of the file, and nothing else.
      x.onclick = () => {
        putRules(editRuleSection(md, section, (body, from) => body.filter((_, k) => from + k !== row.i))).catch(oops);
        closeRuleChip();
      };
      r.appendChild(s); r.appendChild(x);
      list.appendChild(r);
    }
    const row = add("div", "rp-row");
    const kind = document.createElement("select");
    for (const [k, label] of kinds) {
      const o = document.createElement("option"); o.value = k; o.textContent = label;
      kind.appendChild(o);
    }
    const val = document.createElement("input");
    val.className = "inp mono"; val.autocomplete = "off"; val.placeholder = kinds[0][2];
    const txt = document.createElement("input");
    txt.className = "inp"; txt.autocomplete = "off"; txt.placeholder = "text that must appear";
    txt.classList.add("hidden");
    kind.onchange = () => {
      const k = kinds.find((x) => x[0] === kind.value);
      val.placeholder = k ? k[2] : "";
      txt.classList.toggle("hidden", kind.value !== "contains");
    };
    const go = document.createElement("button");
    go.className = "btn sm"; go.textContent = "ADD";
    go.onclick = () => {
      const v = val.value.trim(); if (!v) return;
      const line = kind.value === "contains"
        ? (txt.value.trim() ? "contains: " + v + " :: " + txt.value.trim() : "")
        : kind.value + ": " + v;
      if (!line) { setStatus(AT(), "give the text it must contain", true); return; }
      if (rows.some((r) => r.rule === line)) { setStatus(AT(), "that line is already there", true); return; }
      putRules(editRuleSection(md, section, ruleAppend(line))).catch(oops);
      closeRuleChip();
    };
    row.appendChild(kind); row.appendChild(val); row.appendChild(txt); row.appendChild(go);
  }
  pop.classList.remove("hidden");
}

// A click anywhere else closes it, the way the help popovers close. The
// popover itself stops the click so a stray press inside does not shut the
// thing being used.
document.addEventListener("click", (e) => {
  const pop = $("rpop");
  if (!pop || pop.classList.contains("hidden")) return;
  if (pop.contains(e.target)) return;
  closeRuleChip();
});

function splitRules(text) {
  const src = String(text ?? "");
  const m = COND_HEAD.exec(src);
  if (!m) return { prose: src, cond: "" };
  return { prose: src.slice(0, m.index).replace(/\s+$/, ""), cond: src.slice(m.index).trim() };
}

function joinRules(prose, cond) {
  const p = String(prose ?? "").replace(/\s+$/, "");
  const c = String(cond ?? "").trim();
  if (!c) return p;
  return p ? p + "\n\n" + c : c;
}

/** Put a whole PROMPIT.md on screen, split across the two boxes or not, to match
 *  whatever layout is currently showing. */
function setRulesText(whole) {
  if ($("cond-wrap").classList.contains("hidden")) {
    $("rules").value = String(whole ?? "");
    $("rulescond").value = "";
  } else {
    const parts = splitRules(whole);
    $("rules").value = parts.prose;
    $("rulescond").value = parts.cond;
  }
  growRules();
}

/** The whole PROMPIT.md, however it is currently laid out on screen. */
function rulesText() {
  return $("cond-wrap").classList.contains("hidden")
    ? $("rules").value
    : joinRules($("rules").value, $("rulescond").value);
}

/** Lay the panel out for the current mode, carrying the text across without
 *  losing a character in either direction. */
function applyRulesLayout() {
  const split = $("mode").value === "loop";
  const wrap = $("cond-wrap"), label = $("rules-prose-label");
  const already = !wrap.classList.contains("hidden");
  if (split === already) return;
  const whole = rulesText();
  wrap.classList.toggle("hidden", !split);
  label.classList.toggle("hidden", !split);
  if (split) {
    const parts = splitRules(whole);
    $("rules").value = parts.prose;
    $("rulescond").value = parts.cond;
  } else {
    $("rules").value = whole;
    $("rulescond").value = "";
  }
  growRules();
}

let rulesTimer = null;
/**
 * Save as you type, debounced.
 *
 * This box used to save on `change`, which for a textarea only fires when it
 * loses focus. Type your rules, press Send without clicking away, and PROMPIT.md
 * was never written — so the model ran without the rules you had just written
 * and there was nothing on screen to say so.
 */
function onRulesInput(ev) {
  growRules();
  maybeOpenRulePick(ev && ev.target && ev.target.id === "rulescond" ? "rulescond" : "rules");
  // The tab is captured NOW. If the debounce fired after a tab switch it would
  // otherwise write one project's rules into another's PROMPIT.md.
  const t = AT();
  const text = rulesText();
  if (rulesTimer) clearTimeout(rulesTimer);
  rulesTimer = setTimeout(() => { rulesTimer = null; saveRules(t, text).catch(oops); }, 600);   // v12.75 (review g7 G1b)
}

/** Enter is an ordinary newline here — this box is not a send box — so list
 *  continuation hangs off plain Enter rather than Shift+Enter. */
function onRulesKey(e) {
  if (e.target && e.target.id === "rulescond") rulePickFor = "rulescond";
  else if (e.target && e.target.id === "rules") rulePickFor = "rules";
  // The / picker owns the arrow keys, Enter and Tab while it is open, so a
  // directive can be chosen without reaching for the mouse.
  if (rulePickOpen()) {
    if (e.key === "ArrowDown") { e.preventDefault(); moveRulePick(1); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); moveRulePick(-1); return; }
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); takeRulePick(); return; }
    if (e.key === "Escape") { e.preventDefault(); closeRulePick(); return; }
  }
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
  if (continueList(e.target)) { e.preventDefault(); onRulesInput(); }
}

/* --------------------- the / picker for loop conditions --------------------- */
/*
 * The five finish-line checks and two enforcement rules are matched literally
 * by the server: a typo, a missing `::`, or `contains :` instead of `contains:`
 * silently does nothing (it is reported as not enforced, but only after a run
 * has already been set going). Typing them by hand is the part of loop mode
 * that is easiest to get wrong and hardest to notice, so they are offered
 * ready-made instead.
 *
 * `insert` is the full line. `sel` is the placeholder to select on insertion,
 * so the first thing typed replaces it. `head` is the section the directive
 * only works under — added automatically when it is not already in the file.
 */
const RULE_SNIPPETS = [
  { key: "exists", head: "## PROMPIT-DONE", insert: "exists: path/to/file", sel: "path/to/file",
    hint: "the file must be there" },
  { key: "script", head: "## PROMPIT-DONE", insert: "script: test/run.js", sel: "test/run.js",
    hint: "run it; must exit 0" },
  { key: "absent", head: "## PROMPIT-DONE", insert: "absent: path/to/file", sel: "path/to/file",
    hint: "the file must be gone" },
  { key: "contains", head: "## PROMPIT-DONE", insert: "contains: path/to/file :: text to find", sel: "path/to/file",
    hint: "the file must contain this text" },
  { key: "absent-in", head: "## PROMPIT-DONE", insert: "absent-in: path/to/file :: TODO", sel: "path/to/file",
    hint: "the file must NOT contain this text" },
  { key: "typecheck", head: "## PROMPIT-DONE", insert: "typecheck: src/main.ts", sel: "src/main.ts",
    hint: "no type errors (Pump only)" },
  { key: "deny-write", head: "## PROMPIT-ENFORCE", insert: "deny-write: dist/**, *.lock", sel: "dist/**, *.lock",
    hint: "these files may never be written" },
  { key: "max-file-bytes", head: "## PROMPIT-ENFORCE", insert: "max-file-bytes: 200000", sel: "200000",
    hint: "size ceiling per file" },
  { key: "test-timeout", head: "## PROMPIT-ENFORCE", insert: "test-timeout: 180", sel: "180",
    hint: "seconds a Pump test may run (up to 300)" },
  { key: "PROMPIT-DONE", head: "", insert: "## PROMPIT-DONE\nexists: index.html\nscript: test/run.js", sel: "index.html",
    hint: "a whole finish-line block" },
  { key: "PROMPIT-ENFORCE", head: "", insert: "## PROMPIT-ENFORCE\ndeny-write: dist/**, *.lock", sel: "dist/**, *.lock",
    hint: "a whole enforcement block" },
];

let rulePickIdx = -1, rulePickAt = -1, rulePickCaret = -1, rulePickHits = [];
/** Which box the picker is serving: "rules" or "rulescond". */
let rulePickFor = "rules";
const pickerEl = () => $(rulePickFor === "rulescond" ? "condpick" : "rulepick");
const rulePickOpen = () => !pickerEl().classList.contains("hidden");
function closeRulePick() {
  $("rulepick").classList.add("hidden");
  $("condpick").classList.add("hidden");
  rulePickIdx = -1;
}
function paintRulePick() {
  const rows = pickerEl().children;
  for (let i = 0; i < rows.length; i++) rows[i].classList.toggle("on", i === rulePickIdx);
  if (rulePickIdx >= 0 && rows[rulePickIdx]) rows[rulePickIdx].scrollIntoView({ block: "nearest" });
}
function moveRulePick(step) {
  const n = pickerEl().children.length;
  if (!n) return;
  rulePickIdx = (rulePickIdx + step + n) % n;
  paintRulePick();
}
function takeRulePick() {
  const snip = rulePickHits[rulePickIdx >= 0 ? rulePickIdx : 0];
  if (snip) insertRuleSnippet(snip);
}

/** Offer the picker when `/` starts a word. Anywhere else a slash is just a
 *  slash — paths and globs are full of them. */
function maybeOpenRulePick(which) {
  rulePickFor = which === "rulescond" ? "rulescond" : "rules";
  const el = $(rulePickFor), caret = el.selectionStart, upto = el.value.slice(0, caret);
  const at = upto.lastIndexOf("/");
  if (at < 0 || (at > 0 && !/[\s]/.test(upto[at - 1]))) { closeRulePick(); return; }
  const term = upto.slice(at + 1);
  if (/\s/.test(term)) { closeRulePick(); return; }
  const hits = RULE_SNIPPETS.filter((r) => r.key.toLowerCase().includes(term.toLowerCase()));
  if (!hits.length) { closeRulePick(); return; }
  const picker = pickerEl();
  picker.innerHTML = "";
  rulePickAt = at; rulePickCaret = caret; rulePickIdx = 0; rulePickHits = hits;
  hits.forEach((r) => {
    const row = document.createElement("div");
    const k = document.createElement("b"); k.textContent = r.key;
    const h = document.createElement("i"); h.textContent = r.hint;
    row.appendChild(k); row.appendChild(h);
    // mousedown, not click: the textarea's blur would close the picker first.
    row.onmousedown = (e) => { e.preventDefault(); insertRuleSnippet(r); };
    picker.appendChild(row);
  });
  picker.classList.remove("hidden");
  paintRulePick();
}

function insertRuleSnippet(snip) {
  const el = $(rulePickFor);
  const before = el.value.slice(0, rulePickAt);
  const after = el.value.slice(rulePickCaret);
  // The heading the directive lives under, if the file has not got one yet.
  // A `script:` line outside "## PROMPIT-DONE" is read as ordinary prose and
  // quietly does nothing, which is the exact trap this picker exists to close.
  let prefix = "";
  if (snip.head && !new RegExp("^\\s{0,3}#{1,6}\\s*" + snip.head.replace(/^#+\s*/, "") + "\\s*$", "im").test(rulesText())) {
    prefix = (before && !/\n\s*$/.test(before) ? "\n\n" : before ? "\n" : "") + snip.head + "\n";
  } else if (before && !/\n\s*$/.test(before)) {
    prefix = "\n";
  }
  const body = snip.insert;
  el.value = before + prefix + body + after;
  closeRulePick();
  // Select the placeholder so the first keystroke replaces it.
  const bodyStart = before.length + prefix.length;
  const selAt = snip.sel ? body.indexOf(snip.sel) : -1;
  if (selAt >= 0) el.setSelectionRange(bodyStart + selAt, bodyStart + selAt + snip.sel.length);
  else el.setSelectionRange(bodyStart + body.length, bodyStart + body.length);
  el.focus();
  growRules();
  saveRules().catch(oops);   // v12.75 (review g7 G1b): async, started from a click
}

/** Blur closes the picker, but only after a click on it has had its chance. */
function onRulesBlur() { closeRulePick(); saveRules().catch(oops); }   // v12.75 (review g7 G1b): async, started from a blur

async function saveRules(tab, text) {
  if (rulesTimer) { clearTimeout(rulesTimer); rulesTimer = null; }
  const t = tab || AT(); if (!t) return;
  const next = text !== undefined ? text : (t === AT() ? rulesText() : t.rules);
  // v12.69 (B8): never before the file was read. Until then the box shows a blank that is not the file, and leaving it
  // wrote that blank over the real rules. And never a box nobody changed: leaving an empty one created an empty
  // PROMPIT.md in a folder that had none.
  if (!t.rulesLoaded) {
    if (String(next).trim()) setStatus(t, "⚠ rules NOT saved: PROMPIT.md has not been read yet. Reopen the RULES panel and try again.", true);
    return;
  }
  t.rules = next;
  if (next === t.rulesDisk) return;
  try {
    const r = await api("/api/workspace/prompit?project=" + encodeURIComponent(t.name), { method: "PUT", body: JSON.stringify({ content: next }) });
    if (r.ok && !(r.data && r.data.error)) t.rulesDisk = next;
    else setStatus(t, "⚠ rules NOT saved: " + ((r.data && r.data.error) || ("the server answered " + r.status)), true);
  }
  catch (e) { oops(e); }
  // The chips read the same file, so they follow every save, including one
  // made by typing in the panel.
  if (t === AT()) refreshRuleStrip();
}

/** The last path segment, which is the name almost everybody wants. Handles
 *  both separators and a trailing slash, and gives back "" for a bare drive or
 *  root so the caller can ask rather than open a project called "C:". */
function folderNameFromPath(path) {
  const seg = String(path || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
  return /^[A-Za-z]:$/.test(seg) ? "" : seg.trim();
}

async function addProject(openExisting, pathOverride, nameOverride, scaffold) {
  // Next version: every door passes the path (the folder window, the city); the path row it once read is gone.
  let path = cleanPath(pathOverride);
  // The name comes from the folder unless a CALLER supplies one. It is not
  // decoration: it keys state.projects, labels the tab, names
  // .prompit_loop/<name>/ and picks the preview port — which is why two folders
  // both called "src" have to be told apart, and why the collision paths below
  // exist. Browse passes a name, so it auto-suffixes; a caller that passes none
  // gets the confirm instead (§4.1 B4; since the path row went, every door passes one).
  let name = (nameOverride != null ? nameOverride : "").trim() || folderNameFromPath(path);
  if (!path) { prompitAlert("Give an absolute path to a folder."); return; }
  if (!name) { prompitAlert("Give the project a name. The folder name could not be used."); return; }
  if (!/^([A-Za-z]:[\\/]|[\\/]{2}[^\\/]|\/)/.test(path)) {
    prompitAlert('"' + path + '" is not an absolute path.\n\nUse a full path like C:\\projects\\my_app, or press New folder to browse.');
    return;
  }
  const base = name;
  const open = byName(name);
  if (open) {
    if (sameRoot(open.root, path)) { activate(open.id); return; }
    if (nameOverride != null) name = uniqueName(base); else { prompitAlert('A project called "' + name + '" is already open.'); return; }
  }
  // v12.75 (review g7 H7): the tab is made after the server has answered (possibly after questions), so Enter pressed twice,
  // or Enter and a click, on one path found no tab by name the second time and made another. A path being opened is held by
  // its normalised root until its open ends, and the same path asked for meanwhile is that open, not a second. (Kept on the
  // function, so the page gains no variable for it.)
  const adding = addProject.busy || (addProject.busy = new Set());
  const addKey = normRoot(path);
  if (adding.has(addKey)) return;
  adding.add(addKey);
  let create = openExisting === false;   // callers can still ask for it outright
  const body = () => ({ name, path, scaffold_type: scaffold || "None", open_existing: !create });
  try {
    let r = await post("/api/projects", body());
    let guard = 0;
    while (nameOverride != null && r.status === 409 && r.data.conflict && guard++ < 8) { name = uniqueName(base); r = await post("/api/projects", body()); }
    // The folder is not there. This replaces the old INIT button, which did
    // exactly this and nothing else. Asked, never assumed: silently creating
    // the folder would turn a mistyped path into an empty project somewhere the
    // operator never meant, so the exact path is shown for them to read back.
    if (r.status === 400 && r.data.code === "no_such_folder") {
      if (!await prompitConfirm("FOLDER DOES NOT EXIST",
        "This folder does not exist yet:\n\n  " + (r.data.path || path) +
        "\n\nCreate it and open it as “" + name + "”?\n\n" +
        "If that path looks wrong, cancel and check it, nothing has been created.",
        "CREATE IT", false)) return;
      create = true;
      r = await post("/api/projects", body());
    }
    if (r.status === 409 && r.data.conflict) {
      if (!await prompitConfirm("PROJECT ALREADY REGISTERED",
        "“" + name + "” is registered to:\n\n  " + r.data.existing_path +
        "\n\nRepoint it to:\n\n  " + path + "\n\nNo files are deleted.",
        "REPOINT")) return;
      r = await post("/api/projects", Object.assign(body(), { replace_existing: true }));
    }
    if (!r.ok || r.data.error) { prompitAlert("Could not open: " + (r.data.error || r.status)); return; }
    const dup = byName(name);   // another door (the folder's own row) may have opened it meanwhile
    if (dup && sameRoot(dup.root, r.data.resolved_path || path)) { activate(dup.id); return true; }
    const t = newTab(name, r.data.resolved_path || path, r.data.preview_origin);
    tabs.set(t.id, t); activate(t.id);
    await refreshReopen();
    return true;
  } catch (e) { prompitAlert("Network error: " + (e && e.message ? e.message : e)); }
  finally { adding.delete(addKey); }
}

/** @returns true when the folder is now the open one, FALSE when the open
 *  failed. Promport reads it so that a failed open leaves the city where it
 *  was instead of drawing an inside for a folder that never opened (v11.50). */
async function reopenProject(name) {
  if (!name) return false;
  // Switching never asks (v11.93). It asked when the folder being left was
  // mid-run, and the answer never mattered: the folder's tab stays open, its
  // run keeps going, and its output keeps landing in that tab, so everything is
  // there on the way back. The operator removed the question as friction.
  const open = byName(name);
  if (open) { activate(open.id); return true; }
  // v12.75 (review g7 H7): the tab is made when the server has answered, so a second press on the same folder before then
  // found no tab by name and made another. A press on a folder that is being opened waits for that open and gets its answer.
  // The opens in flight are kept on the function (by folder name), so the page gains no variable for them.
  const pending = reopenProject.pending || (reopenProject.pending = new Map());
  if (pending.has(name)) return pending.get(name);
  const run = (async () => {
    const r = await post("/api/projects/open", { name });
    if (!r.ok || r.data.error) { prompitAlert("Could not reopen: " + (r.data.error || r.status)); return false; }
    const dup = byName(name);   // another door (adding the folder by its path) may have opened it meanwhile
    if (dup) { activate(dup.id); return true; }
    const t = newTab(name, r.data.path || "", r.data.preview_origin);
    tabs.set(t.id, t); activate(t.id);
    await refreshReopen();
    return true;
  })();
  pending.set(name, run);
  try { return await run; } finally { pending.delete(name); }
}

async function closeTab(id) {
  const t = tabs.get(id); if (!t) return;
  // v12.75 (review S13): the server refuses to close a folder while a task is working in it (409), so a close that stops the
  // folder's own run waits for the run to end (its DONE clears t.running, up to 15 seconds) and asks again while the server
  // is still letting it go. A refusal that stands (a Prop task working there, or a run that would not stop) is said, and the
  // tab stays: it used to be dropped while the server kept the folder open, its terminals and its preview.
  const wasRunning = !!t.running;
  if (t.running && ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ action: "ABORT", tab_id: id, project: t.name }));
    for (let i = 0; i < 150 && t.running; i++) await new Promise((res) => setTimeout(res, 100));
  }
  let r = null;
  for (let i = 0; i < 6; i++) {
    try { r = await post("/api/projects/close", { name: t.name }); } catch (e) { r = null; break; }   // no answer: closing anyway
    if (!(r && r.status === 409 && wasRunning)) break;
    await new Promise((res) => setTimeout(res, 500));
  }
  if (r && r.status === 409) {
    prompitAlert("Could not close “" + t.name + "”: " + ((r.data && r.data.error) || "a task is running in it"));
    return;
  }
  if (!tabs.has(id)) return;   // closed meanwhile by another press
  // Land on the neighbour, the way every editor does — jumping to the first tab
  // from the far end of a row is disorienting.
  const order = [...tabs.keys()];
  const was = order.indexOf(id);
  // Closing a BACKGROUND tab must not move the operator, blank their preview,
  // or reload someone else's tree.
  const wasActive = id === activeId;
  tabs.delete(id);
  const rest = order.filter((x) => x !== id);
  if (!wasActive) { renderTabs(); await refreshReopen(); return; }
  activeId = null;
  // v12.37: the screen goes to a neighbour of the SAME mode; the folders open in other modes stay open, unseen.
  const mode = $("mode").value;
  const next = neighbourInMode(order, was, rest, (x) => inMode(tabs.get(x).name, mode));
  if (next !== null) activate(next);
  else if (rest.length) showNoTab(null);
  else {
    // Closing the LAST tab used to leave the drawer open with the closed
    // project's page still live. Its port is released, so that page would end
    // up talking to whatever server took the port next.
    closePreview();
    // v12.69 (B15): through showNoTab, the one path to an empty screen. This branch was a short copy of it that left
    // the red STOP of a closed running folder, its counters, its status line, its rules and its Pump bar on screen.
    showNoTab(null);
  }
  await refreshReopen();
}

/** Nothing on screen, in a mode that has no open folder of its own (v12.37). The folders stay open, in their own modes,
 *  with their runs going. `offerName` is the folder the operator came from, when the mode may list it: the empty page
 *  offers to bring it across (modeOffer). What was typed stays with the folder it was typed in. */
function showNoTab(offerName) {
  const leaving = AT();
  if (leaving) leaving.draft = $("prompt").value;
  activeId = null;
  modeOffer = offerName ? { name: offerName } : null;
  $("prompt").value = "";
  autoGrow();
  // The preview belongs to the project that was open, as in activate().
  $("drawer").classList.remove("open");
  previewShowFrame(); $("preview-frame").src = "about:blank"; $("addr").value = "";
  const rs = $("run-status");
  if (rs) rs.className = "runstatus hidden";
  setRulesText("");
  renderedTab = null;
  renderTabs(); renderChat(); renderTree(); renderShell(); renderTray(); renderRight(); updateCounters(); syncButtons(); renderLoop(null);
  syncFace();
  if (typeof renderTermStrip === "function") { renderTermStrip(); termRelayout(); }
  refreshRuleStrip();
  refreshReopen().catch(() => {});
  loadSnaps(null).catch(() => {});   // next version: no folder, no ROLLBACK (it lives in HISTORY, which shows with none)
}



const cleanPath = (s) => { let p = String(s || "").trim(); if (p.length > 1 && ((p[0] === '"' && p.endsWith('"')) || (p[0] === "'" && p.endsWith("'")))) p = p.slice(1, -1).trim(); return /^([A-Za-z]:[\\/]*|[\\/]+)$/.test(p) ? p : p.replace(/[\\/]+$/, ""); };
const normRoot = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const sameRoot = (a, b) => !!a && !!b && normRoot(a) === normRoot(b);
function uniqueName(base) { let n = 2; while (byName(base + "_" + n)) n++; return base + "_" + n; }

/* ---------------------------- file tree ---------------------------- */
async function loadTree(t) {
  const r = await api("/api/workspace/tree?project=" + encodeURIComponent(t.name));
  t.tree = r.data.tree;
  if (r.data.root) t.root = r.data.root;
  if (r.data.preview_origin) t.previewOrigin = r.data.preview_origin;
  t.filePaths = [];
  if (t.tree) collect(t.tree, t);
  if (t === AT()) { renderTree(); refreshRuleStrip(); }
}
function refreshTree() { const t = AT(); if (t) loadTree(t).catch(oops); }
/** v12.69 (P7): a burst of writes reloads the tree once, not once per file (each load walks the whole project on the
 *  server). One load at a time, a moment after the first write; a write that lands while it runs gets one more after. */
function scheduleTreeLoad(t) {
  if (t.treeLoading) { t.treeAgain = true; return; }
  t.treeLoading = true;
  setTimeout(() => {
    loadTree(t).catch(oops).finally(() => {
      t.treeLoading = false;
      if (t.treeAgain) { t.treeAgain = false; scheduleTreeLoad(t); }
    });
  }, 150);
}

