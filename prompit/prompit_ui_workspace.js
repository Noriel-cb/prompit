"use strict";
/* ------------------------- rollback points ------------------------------
   Written by the server before every Prop task; listed here because this
   is the panel you are in when you are thinking about the project's files.
   Hidden until one exists, so nothing appears for a project with no Prop. */
// --- DEPLOY (v11.17): the status ladder, built from /api/deploy/status ---
let depBusy = false;
/** The projects folder chosen for the Prop user, remembered across
 *  re-renders of the panel (the picker fills it). */
let depProjectsDir = "";

/** The key moves through the folder PICKER, never a typed path: a mistyped
 *  path would send the private key somewhere nobody meant. */
/** A service just started takes a moment to listen or write its state
 *  file; one delayed re-check turns the row green without a manual press. */
function depRecheckSoon() { setTimeout(() => { loadDeploy().catch(() => {}); }, 4000); }

/** One DEPLOY press at a time (v11.17), but never one that does not answer (v12.23): past the
 *  ceiling the panel is released and read again, whatever became of the request. A launch that
 *  never answered left every other DEPLOY button doing nothing (the Windows VM, desktop 0.2.3).
 *  The ceiling sits above the longest server step, Gotify's unzip at 120 s. */
const DEP_PRESS_CEILING_MS = 180000;
function depPress(fn, ceilingMs) {
  const limit = ceilingMs || DEP_PRESS_CEILING_MS;
  let timer = null;
  const ceiling = new Promise((res) => { timer = setTimeout(() => res("ceiling"), limit); });
  const work = Promise.resolve().then(fn).then(() => "done", (e) => { oops(e); return "done"; });
  return Promise.race([work, ceiling]).then((how) => {
    clearTimeout(timer);
    if (how === "ceiling") prompitAlert("That press has not answered in " + Math.round(limit / 60000) + " minutes, so DEPLOY is usable again. It may still finish; the panel is read again now.");
    return how;
  });
}

async function depKeyFolder(dir) {
  const r = await post("/api/deploy/dirs", { key_dir: dir });
  if (!r.ok) { prompitAlert(r.data && r.data.error || "that folder was not accepted"); return; }
  await loadDeploy();
}

async function depMoveKey(to) {
  const r = await post("/api/deploy/move-key", { to });
  if (!r.ok) { prompitAlert(r.data && r.data.error || "the key was not moved"); return; }
  prompitAlert("Moved to " + r.data.to + "\n\nKeep that folder safe. You need the key only to sign again after a change; PROMPIT keeps just the fingerprint.");
  await loadDeploy();
}

/** v12.69 (B16): the refresh that may still draw. loadDeploy waits twice, and the rows are drawn between the two, so
 *  two refreshes close together (a press and the recheck after it) each added their connector tiles to the one panel. */
let depLoadSeq = 0;
/** v12.85: the newest refresh that has finished drawing the rows. While it trails depLoadSeq a refresh is on its way and
 *  will replace them, so the city waits for it before marking a group (ppDeployLanded). */
let depLanded = 0;
/** Next version: what a sealing key change says afterwards. Every seal made with the old key is listed with how to seal
 *  it again, one by one; PROMPIT never re-seals them itself. Set as text (prompitAlert), never as HTML. */
function sealKeyChangedText(head, reseal) {
  const list = Array.isArray(reseal) ? reseal : [];
  if (!list.length) return head + "\n\nNothing this install uses was sealed with the old key.";
  const lines = list.map((x) => x.kind === "shelf" ? "- The library shelf: look at its files, then press SEAL in LIBRARY."
    : (x.kind === "tool" ? "- Tool " : "- The rules of project ") + x.name + ": look at it, then run this in PROMPIT's folder:\n  " + x.command);
  return head + "\n\nThese were sealed with the old key and are refused until you seal them again:\n" + lines.join("\n");
}
async function loadDeploy() {
  const seq = ++depLoadSeq;
  const host = $("dep-rows");
  $("dep-summary").textContent = "checking…";
  const r = await api("/api/deploy/status").catch(() => null);
  if (seq !== depLoadSeq) return;
  if (!r || !r.ok) { $("dep-summary").textContent = "could not read the status"; depLanded = seq; return; }
  const s = r.data;
  // Off Windows (v12.12) the services are systemd user units and the
  // launchers sh scripts: every row below words itself by this.
  const lin = s.os === "linux";
  const L = s.launchers || { gotify: "start-gotify.bat", courier: "courier.bat" };
  host.textContent = "";
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  // The same explainer every panel wears: a ? that opens a popover. Built
  // here rather than in markup because the rows are.
  const help = (title, paras) => {
    const hw = mk("span", "hw");
    const q = mk("button", "q", "?"); q.title = "What this row means"; q.onclick = toggleHelp;
    const pop = mk("span", "pop");
    pop.appendChild(mk("h4", "", title));
    for (const p of paras) {
      const el = mk("p");
      // A leading "*" marks a bold opening phrase, ending at the first ". " (v12.34: or the whole
      // paragraph when it has none; the asterisk showed and nothing was bold).
      if (p.startsWith("*")) { const cut = p.indexOf(". "); const end = cut === -1 ? p.length : cut + 1; const b = mk("b", "", p.slice(1, end)); el.appendChild(b); el.appendChild(document.createTextNode(p.slice(end))); }
      else el.textContent = p;
      pop.appendChild(el);
    }
    hw.appendChild(q); hw.appendChild(pop);
    return hw;
  };
  const btn = (label, fn) => {
    const b = mk("button", "btn sm", label);
    b.onclick = () => { if (depBusy) return; depBusy = true; b.disabled = true; depPress(fn).finally(() => { depBusy = false; loadDeploy().catch(() => {}); }); };
    return b;
  };
  const act = async (path, body, okText) => {
    const res = await post(path, body || {});
    if (!res.ok) { prompitAlert(res.data && res.data.error || "that did not work"); return null; }
    if (okText) prompitAlert(okText);
    return res.data;
  };
  // Three groups (v11.96): what every copy needs, then the two optional sets.
  // A group's heading carries its own count, so what is optional reads as
  // optional instead of as steps left undone.
  let groupCount = null;
  const group = (title) => {
    const g = mk("div", "dep-grp");
    g.appendChild(sepText(mk("span", "lbl"), title));
    const n = mk("span", "dep-grp-n");
    g.appendChild(n);
    host.appendChild(g);
    groupCount = { el: n, ok: 0, total: 0 };
    return groupCount;
  };
  // One row: a dot, the name and its ?, ONE short status line, and at most
  // the buttons that line's state needs. `counted` false leaves a row out of
  // its group's count (the sealing key, which only matters once you seal).
  // v12.27: `opts.guide` is the row's steps (depGuides): a row that is not done says what to press
  // next, and "steps" opens the whole list. `opts.list` false keeps the list out (Discord's editor
  // carries its own).
  // v12.85 (UI review #10): the first row's "Next:" words, which the panel opens with (dep-summary).
  let firstNext = null;
  const row = (state, name, helpParas, sub, actions, counted = true, logo = null, opts = {}) => {
    const d = mk("div", "dep-row");
    d.appendChild(mk("span", "dot" + (state === "ok" ? "" : state === "warn" ? " warn" : " off")));
    const body = mk("div", "dep-body");
    const nm = mk("div", "dep-name", name);
    if (logo) nm.insertBefore(depLogo(logo), nm.firstChild);
    nm.appendChild(help(name, helpParas));
    body.appendChild(nm);
    if (sub) body.appendChild(sepText(mk("div", "dep-sub"), sub));
    const guide = opts.guide && opts.guide.length ? opts.guide : null;
    if (guide && state !== "ok") {
      const n = depGuideNext(guide);
      if (n !== -1) {
        const words = (opts.nextPrefix || "") + guide[n].text;
        if (firstNext === null) firstNext = words;
        const nx = mk("div", "dep-next"); nx.appendChild(mk("b", "", "Next: ")); depGuideText(nx, words); body.appendChild(nx);
      }
    }
    const acts = (actions || []).slice();
    // v12.34: "steps" opens the row's own window (depGuideShow), in the Discord window's design; the list is
    // no longer drawn inside the row.
    let tg = null;
    if (guide && opts.list !== false) {
      tg = mk("button", "linkbtn", "steps");
      tg.onclick = () => depGuideOpen(name);
      acts.push(tg);
    }
    let actsHost = null;
    if (acts.length) { actsHost = mk("div", "dep-acts"); for (const x of acts) actsHost.appendChild(x); body.appendChild(actsHost); }
    d.appendChild(body);
    host.appendChild(d);
    if (tg) {
      DEP_ROWS[name] = { name, state, sub, help: helpParas, acts: (actions || []).slice(), guide, logo, actsHost, toggle: tg };
      if (depGuideOpenName === name) depGuideShow();
    }
    if (counted && groupCount) { groupCount.total++; if (state === "ok") groupCount.ok++; }
  };
  const tally = (g) => { g.el.textContent = g.ok + " of " + g.total; return g; };
  // v12.62 (the operator, 19 October 2026: "Is there a way to do the same to the other sections in Deploy? ... Only to
  // those that it can be applied to"): PHONE ALERTS and EXTRA PROTECTION as buttons, CONNECTORS' design. A row goes to
  // its group's `add` instead of `row`: a button (depGuideTile) opening the row's own window, which carries the row's
  // status, every one of its buttons, its explainer and its steps; the explainers ride one ? on the heading. What a
  // tooltip would hide is said under the buttons: an amber row's line, and a line the row marks as needing a press
  // (opts.attention: the courier's update code and restart, a Task Scheduler that could not be read). v12.63: nothing
  // else under them (the operator, 20 October 2026: "don't include the open Gotify web page since I can already open it
  // via the Gotify popup, so everything is in order and uniform"): every button a row has is in its window.
  // THIS INSTALL stays rows: its line is the install's integrity, read without pointing at it.
  const tileGroup = (gc) => {
    const tiles = mk("div", "dep-tiles"), notes = mk("div", "dep-tile-notes"), helps = [];
    const add = (state, name, helpParas, sub, actions, counted = true, logo = null, opts = {}) => {
      tiles.appendChild(depGuideTile(mk, state, name, sub, opts.label));
      helpParas.forEach((p, i) => helps.push(i === 0 ? "*" + name + ". " + p : p));
      if (state === "warn" || opts.attention) {
        const n = mk("div", "dep-tile-note");
        n.appendChild(mk("b", "", name + ": "));
        n.append(...sepNodes(sub || ""));
        notes.appendChild(n);
      }
      DEP_ROWS[name] = { name, state, sub, help: helpParas, acts: (actions || []).slice(), guide: opts.guide || [], logo, actsHost: null, toggle: null };
      if (depGuideOpenName === name) depGuideShow();
      if (counted) { gc.total++; if (state === "ok") gc.ok++; }
    };
    const done = (title) => {
      for (const x of [tiles, notes]) if (x.firstChild) host.appendChild(x);
      if (helps.length) gc.el.parentNode.insertBefore(help(title, helps), gc.el);
      return tally(gc);
    };
    return { add, done };
  };

  // Every row's steps (v12.27), from the same status the rows are drawn from.
  const GUIDES = depGuides(s, lin, depProjectsDir);

  // ---- THIS INSTALL ----
  const gInstall = group("THIS INSTALL");
  const sg = s.signed;
  const sgActs = [];
  let sgState, sgSub;
  if (sg.status === "ok" && sg.key_beside) {
    sgState = "warn"; sgSub = "Signed, but the private key is still beside PROMPIT.";
    sgActs.push(btn("move key to…", async () => { dirTarget = "deploy-key"; await browseFolder(); }));
  } else if (sg.status === "ok" && sg.release) {
    sgState = "ok"; sgSub = ["Verified release", sg.fingerprint];
  } else if (sg.status === "ok") {
    sgState = "ok"; sgSub = ["Signed", sg.fingerprint, sg.key_found ? "key in " + sg.key_dir : "key folder not reachable, needed only to re-sign"];
    if (!sg.key_found) sgActs.push(btn("key folder…", async () => { dirTarget = "deploy-keyfolder"; await browseFolder(); }));
  } else if (sg.status === "bad") {
    sgState = "off"; sgSub = ["Changed since it was signed: " + (sg.problems || []).slice(0, 1).join("")];
    if (sg.key_found || !sg.pinned) sgActs.push(btn("re-sign", () => depSign(sg)));
    else sgActs.push(btn("key folder…", async () => { dirTarget = "deploy-keyfolder"; await browseFolder(); }));
  } else {
    sgState = "off"; sgSub = "Not signed. Nothing checks these files when PROMPIT starts.";
    sgActs.push(btn("sign this install", () => depSign(sg)));
  }
  row(sgState, "Signed install", [
    "A tamper check for PROMPIT's own program files. Each time PROMPIT starts, it verifies every file against a signed list and refuses to launch if anything has been altered.",
    "The fingerprint is a public digital signature summary (checksum), not your private key, so it is safe to write down.",
    "Verified release: this copy arrived pre-signed by its publisher, and its updates arrive signed too, so you do not need a local signing key.",
    "*If you sign your own builds, keep the private key off this computer. Use \"move key to\" to store it on a USB drive or separate folder; re-signing after an update reads it from there.",
  ], sgSub, sgActs, true, null, { guide: GUIDES["Signed install"] });

  const se = s.seal;
  let seState, seSub;
  const seActs = [];
  if (se.own) {
    // Next version: the row says what is really in the folder, and the key can be changed. It read green while the
    // key file was gone, and a pinned key could never be replaced.
    const where = se.dir || (lin ? "your home folder" : "your Windows profile");
    if (se.present && se.folder_fp === se.pin) { seState = "ok"; seSub = ["Your own key", se.pin]; }
    else if (!se.present) { seState = "warn"; seSub = ["Your key (" + se.pin + ") is not in " + where + ". Put it back to seal, or replace it."]; }
    else if (se.folder_fp) {
      seState = "warn"; seSub = ["The key in " + where + " (" + se.folder_fp + ") is not the one this install trusts (" + se.pin + "). Another install may have replaced it."];
      const fp = se.folder_fp;
      seActs.push(btn("trust this key", async () => {
        if (!await prompitConfirm("Trust this sealing key?", "The key in " + where + " is:\n\n" + fp + "\n\nTrust it only if you replaced the key in another install of yours and it showed this same fingerprint. Every seal made with the old key (" + se.pin + ") is then refused until you seal it again.", "TRUST KEY", true)) return;
        const d = await act("/api/deploy/seal-key/trust", { fingerprint: fp });
        if (d) prompitAlert(sealKeyChangedText("This install now trusts the key " + d.fingerprint + ".", d.reseal));
      }));
    } else { seState = "warn"; seSub = ["The file in " + where + " is not a key PROMPIT can read. Replace it to seal again."]; }
    seActs.push(btn("replace key", async () => {
      if (!await prompitConfirm("Replace your sealing key?", "Do this if your sealing key is lost or someone else may have a copy.\n\nPROMPIT makes a new key in " + where + " and trusts only that from now on. The old key file is moved aside there, not deleted.\n\nEvery seal made with the old key is then refused until you seal it again. PROMPIT lists them; look at each one before you seal it, since whoever had the old key could have sealed something.\n\nAnother install that shares this folder will ask you to trust the new key.", "REPLACE KEY", true)) return;
      const d = await act("/api/deploy/seal-key/replace", {});
      if (d) prompitAlert(sealKeyChangedText("Made a new sealing key in " + d.dir + ".\n\nFingerprint: " + d.fingerprint + (d.retired ? "\n\nThe old key file is now " + d.retired + ". Delete it yourself once you are sure you do not need it." : ""), d.reseal));
    }));
  }
  else if (!sg.pinned) { seState = "off"; seSub = "Sign this install first."; }
  else if (sg.key_found) { seState = "ok"; seSub = "Seals use this install's signing key."; }
  else if (sg.key_dir) { seState = "warn"; seSub = "Seals use your signing key, and its folder is not reachable."; }
  else {
    seState = "off"; seSub = "None yet. It is made the first time you seal.";
    seActs.push(btn("make it now", async () => {
      if (!await prompitConfirm("Make your sealing key?", "PROMPIT makes a key of your own in " + (se.dir || (lin ? "your home folder" : "your Windows profile")) + " and uses it for every seal from now on. The key never leaves that folder; PROMPIT keeps only its fingerprint.", "MAKE KEY", false)) return;
      const d = await act("/api/deploy/seal-key", {});
      if (d) prompitAlert((d.made ? "Made" : "Found") + " your sealing key in " + d.dir + ".\n\nFingerprint: " + d.fingerprint + "\n\nSeals are checked against this key from now on.");
    }));
  }
  row(seState, "Sealing key", [
    "Your personal signing key for locking project rules, operator tools, and the library shelf. PROMPIT only loads sealed files that match their signature, so an AI model cannot tamper with them.",
    lin ? "Stored in your home folder (~/.config/prompit/seal), separate from PROMPIT and your projects. PROMPIT stores only its public fingerprint."
      : "Stored in your Windows user profile, separate from PROMPIT and your projects. PROMPIT stores only its public fingerprint.",
    "If you signed this install yourself, sealing automatically reuses that same key instead of creating a second one.",
    "*Created once, either when you first press SEAL in LIBRARY or using the button here. From then on, all seals are verified against this key.",
    "If the key is ever lost or exposed, press \"replace key\" to create a new one. Anything sealed with the old key will need to be sealed again.",
  ], seSub, seActs, false, null, { guide: GUIDES["Sealing key"] });
  tally(gInstall);

  // ---- PHONE ALERTS ----
  const gAlerts = group("PHONE ALERTS · OPTIONAL");
  const alerts = tileGroup(gAlerts);
  const g = s.gotify;
  const gActs = [];
  // Gotify's web pages, in its window (v12.63: there only; the operator: "I can already open it via the Gotify popup").
  const gWeb = () => !g.exe ? btn("open download page", () => act("/api/deploy/open", { what: "url:gotify" }))
    // v12.75 (review g6 G10): noopener, so the page opened there has no window.opener back to PROMPIT's own window.
    : g.listening ? btn("open web page", () => { window.open("http://localhost:" + g.port, "_blank", "noopener,noreferrer"); }) : null;
  if (!g.exe) {
    gActs.push(gWeb());
    if (g.zip) {
      const sha = mk("input", "inp"); sha.placeholder = "SHA-256 from the release page (optional)"; sha.setAttribute("autocomplete", "off");
      gActs.push(sha);
      gActs.push(btn("install " + g.zip.path.split(/[\\/]/).pop(), async () => {
        if (!await prompitConfirm("Install Gotify?", "Extracts " + g.zip.path + " into " + g.dir + " and writes " + L.gotify + "." + (sha.value.trim() ? "\n\nThe zip's SHA-256 is checked against what you pasted first." : "\n\nNo checksum given: the file is installed as downloaded."), "INSTALL", false)) return;
        await act("/api/deploy/gotify-install", { zip: g.zip.path, sha256: sha.value.trim() }, "Gotify installed in " + g.dir + ".\n\nStart it, then open its web page, log in admin / admin, and change the password.");
      }));
    }
  } else {
    // One press writes the launcher and starts (v11.23); start runs the
    // scheduled task when this install has one, else the launcher itself.
    const startGotify = () => s.autostart.gotify ? act("/api/deploy/run-task", { task: "gotify" }) : act("/api/deploy/start", { what: "gotify" });
    if (!g.launcher) gActs.push(btn("start", async () => { if (await act("/api/deploy/gotify-launcher", {})) { await startGotify(); depRecheckSoon(); } }));
    else if (!g.listening) gActs.push(btn("start", async () => { await startGotify(); depRecheckSoon(); }));
    if (g.listening) gActs.push(gWeb());
  }
  alerts.add(g.listening ? "ok" : g.exe ? "warn" : "off", "Gotify", [
    "A self-hosted notification server you run on this computer to send alerts to your phone. PROMPIT never connects to Gotify directly; the courier delivers alerts for it.",
    "*You download it yourself. PROMPIT does not download third-party programs automatically: open the download page, save the " + (lin ? "Linux zip for this computer (gotify-linux-amd64.zip on most PCs)" : "Windows zip") + ", and PROMPIT will install it for you. You can paste the file's SHA-256 checksum from the download page to verify it first.",
    "*First-time setup. Open Gotify's web page, sign in with admin / admin, change the password right away, and create an app under Apps. Then enter that app's token in the courier.",
  ], g.listening ? "Running on port " + g.port
      : g.exe ? "Installed, not running"
      : g.zip ? ["Not installed", g.zip.path.split(/[\\/]/).pop() + " is in Downloads"] : "Not installed", gActs, true, "gotify", { guide: GUIDES["Gotify"] });

  const c = s.courier;
  const cActs = [];
  if (!c.code || !c.config) cActs.push(btn("set up", () => act("/api/deploy/courier-install", {}, "Courier folder ready at " + c.dir + ".\n\nNow enter the Gotify application token: \"enter the Gotify token\" opens a window of the courier's own to type it in.")));
  // v12.50: the token typed into the courier's own window, never through this page; courier.json stays the fallback.
  if (c.config) cActs.push(btn("enter the Gotify token", () => depSecret("gotify_token")));
  if (c.config) cActs.push(btn("open courier.json", () => act("/api/deploy/open", { what: "courier-config" })));
  if (c.config && !c.alive) cActs.push(btn("start", async () => { await (s.autostart.courier ? act("/api/deploy/run-task", { task: "courier" }) : act("/api/deploy/start", { what: "courier" })); depRecheckSoon(); }));
  // v12.29 (the bug sweep): an installed courier kept the code it was installed with, because "set up"
  // showed only while courier.ts was missing. Now the code on disk older than PROMPIT's offers the same
  // copy, which keeps courier.json and the courier's state exactly as they are.
  // v12.34: and PROMPIT restarts the courier itself afterwards (the operator, 3 October 2026: an update
  // must never need the computer restarted). "restart" does it again when that did not finish.
  // 25 November 2026: on a signed install PROMPIT updates the code itself at start-up, except when the update would let
  // the courier reach an address it may not reach now, or replace a run line edited by hand: then it waits for this press,
  // and says why (the server's words, which follow "it").
  const cWaits = typeof c.update_waits === "string" ? c.update_waits : "";
  if (c.code && c.config && c.source && c.code_current === false) cActs.push(btn("update code", async () => {
    if (!await prompitConfirm("Update the courier's code?", "PROMPIT copies its own courier code into " + c.dir + " and restarts the courier, so it runs the new code at once. courier.json and the courier's state are kept exactly as they are." + (cWaits ? " This update " + cWaits + "." : ""), "UPDATE", false)) return;
    if (!await act("/api/deploy/courier-install", {})) return;
    const r = await depCourierRestart();
    prompitAlert("Updated. " + r.text);
  }));
  if (c.alive && c.code_current !== false && (c.running_current === false || c.restart_needed === true)) {
    cActs.push(btn("restart", async () => { const r = await depCourierRestart(); prompitAlert(r.text); }));
  }
  const cOld = c.code && c.code_current === false && cWaits ? "an update waits for you because it " + cWaits + ": press update code"
    : c.code && c.code_current === false ? "its code is older than this PROMPIT's: press update code"
    : c.alive && c.code_current && c.running_current === false ? "running older code: press restart"
    : c.alive && c.restart_needed ? "its permission line changed: press restart" : "";
  alerts.add(c.alive ? "ok" : c.config ? "warn" : "off", "Courier", [
    "A separate background helper that delivers PROMPIT's alerts to Gotify (and handles any enabled connectors). Alerts include only status details such as what happened and how urgent it is, never your file contents. It also notifies you if PROMPIT stops responding.",
    "*You enter secrets directly into the courier. Its Gotify token is typed into the courier's own window (or courier.json) and never passes through PROMPIT, so even a compromised PROMPIT cannot send arbitrary phone alerts.",
    "If the courier stops immediately after starting, the token in courier.json is usually still the default placeholder.",
    "*Only the courier reads courier.json. If it finds a formatting mistake, DEPLOY shows the error type and line number without revealing any contents of the file.",
  ], [c.alive ? "Running" : c.config ? "Set up, not running" : "Not set up", ...(c.problem ? [c.problem] : []), ...(cOld ? [cOld] : [])], cActs, true, null, { guide: GUIDES["Courier"], attention: !!(c.problem || cOld) });

  const a = s.autostart;
  const aActs = [];
  if (g.launcher && c.config) aActs.push(btn(a.gotify && a.courier ? "turn off" : "turn on", async () => {
    const on = !(a.gotify && a.courier);
    if (on && !await prompitConfirm(lin ? "Start at login?" : "Start with Windows?", lin
      ? "Gotify and the courier become systemd user services under your own account: they start now, at every login, and again a minute after they stop. No admin is needed.\n\nIf Gotify itself stops, alerts stop quietly; the courier's morning digest is how you notice."
      : "Gotify and the courier start hidden when you log in, and start again if they stop. It uses Task Scheduler under your own account; no admin is needed.\n\nIf Gotify itself stops, alerts stop quietly; the courier's morning digest is how you notice.", "TURN ON", false)) return;
    await act("/api/deploy/autostart", { gotify: on, courier: on }, on ? (lin ? "On. Both are running now and start again at every login." : "On. Both start at your next logon; use their start buttons for today.") : "Off.");
  }));
  alerts.add(a.gotify && a.courier ? "ok" : a.gotify || a.courier ? "warn" : "off", lin ? "Start at login" : "Start with Windows", [
    lin ? "Automatically starts Gotify and the courier as background services whenever you sign in, and restarts them within a minute if they stop. Runs under your own user account with no administrator password needed."
      : "Automatically starts Gotify and the courier in the background when you sign in to Windows, and restarts them within a minute if they stop. Uses Windows Task Scheduler under your own account with no administrator access needed.",
    lin ? "Tracks only background services linked to this specific PROMPIT install; services registered by other installs are left untouched."
      : "Tracks only scheduled tasks linked to this specific PROMPIT install; tasks registered by other installs are left untouched.",
    "Because background services run silently, the courier sends a daily check-in summary at 8:00 AM so you know alerts are working. If that summary stops arriving, something in the chain is down.",
  ], [a.listed === false ? (lin ? "Could not read your systemd user services; press re-check" : "Could not read Task Scheduler; press re-check")
      : a.gotify && a.courier ? "On" : a.gotify || a.courier ? "Only " + (a.gotify ? "Gotify" : "the courier") + (lin ? " starts at login" : " starts with Windows")
      : g.launcher && c.config ? "Off" : "Available once Gotify and the courier are set up",
      // A task named for a service but running another install's launcher is
      // not this install's (v11.91), and is never started or removed from here.
      ...(a.others && a.others.length ? ["another install's task, not counted: " + a.others.join(", ")] : [])], aActs, true, null,
    { guide: GUIDES[lin ? "Start at login" : "Start with Windows"], label: "Autostart", attention: a.listed === false || !!(a.others && a.others.length) });

  const t = s.tailscale;
  alerts.add(t.ip ? "ok" : t.installed ? "warn" : "off", "Tailscale", [
    "A private, encrypted virtual network (VPN) linking only your own devices. When both this computer and your phone are connected, phone alerts reach you from anywhere without exposing ports to the public internet.",
    "*You install it yourself on both this computer and your phone, signing in with the same account. PROMPIT never downloads external programs for you.",
  ], t.ip ? "Connected · point the phone's Gotify app at http://" + t.ip + ":" + g.port
      : t.installed ? "Installed, not signed in" : "Not installed",
    t.installed ? [] : [btn("open download page", () => act("/api/deploy/open", { what: "url:tailscale" }))], true, null, { guide: GUIDES["Tailscale"] });
  alerts.done("Phone alerts");

  // ---- EXTRA PROTECTION ----
  const gExtra = group("EXTRA PROTECTION · OPTIONAL");
  const extra = tileGroup(gExtra);
  const u = s.butler_user;
  const uActs = [];
  if (!u.exists) {
    uActs.push(btn(depProjectsDir ? "projects folder: " + depProjectsDir : "choose projects folder…", async () => { dirTarget = "deploy-projects"; await browseFolder(); }));
    uActs.push(btn(lin ? "show the command" : "create (asks for admin)", async () => {
      if (!depProjectsDir) { prompitAlert("Choose the projects folder first: the folder the Props are allowed to write."); return; }
      if (lin) {
        // PROMPIT runs nothing with sudo (v12.12): it shows the command, and you run it.
        const d = await act("/api/deploy/elevated", { script: "butler-user", projects: depProjectsDir });
        if (!d || !d.command) return;
        let copied = false;
        try { await navigator.clipboard.writeText(d.command); copied = true; } catch (e) { /* the clipboard refused: the command is shown below */ }
        prompitAlert("Run this in a terminal. sudo asks for your own password; PROMPIT never runs sudo." + (copied ? " It is on your clipboard." : "") + "\n\n" + d.command + "\n\nThen start PROMPIT as that user with prompit-run-as-butler, the root-owned copy of deploy/run-as-butler.sh the command's last lines tell you to make. The Prop user can change any file in PROMPIT's folder, so nothing in it is run as you.");
        return;
      }
      await act("/api/deploy/elevated", { script: "butler-user", projects: depProjectsDir }, "An admin window opened. Choose the new user's password there; PROMPIT never sees it. Afterwards start PROMPIT with deploy\\run-as-butler.bat to run as that user.");
    }));
  }
  extra.add(u.exists ? "ok" : "off", "Prop user", lin ? [
    "A restricted Linux user account dedicated to running unattended Props. It can access only PROMPIT, your AI models, and the projects folder you pick, keeping your personal home folder, documents, and browser completely out of reach.",
    "The sandbox restricts the AI model; this account restricts PROMPIT itself.",
    "*Requires running one command with sudo. PROMPIT displays the command for you to review and never runs sudo itself. The new account has no login password; start PROMPIT under it with prompit-run-as-butler (created by the command), which prompts for your own password.",
  ] : [
    "A restricted Windows account dedicated to running unattended Props. It can access only PROMPIT, your AI models, and the projects folder you pick, keeping your personal documents, browser sessions, and saved passwords completely out of reach.",
    "The sandbox restricts the AI model; this account restricts PROMPIT itself.",
    "*Requires administrator approval. Windows will ask for permission and open a window where you choose the new account's password. Afterwards, launch PROMPIT using deploy\\run-as-butler.bat.",
  ], u.exists ? ["Created (" + u.name + ")", "start PROMPIT with " + (lin ? "prompit-run-as-butler" : "deploy\\run-as-butler.bat")] : "Not created", uActs, true, null, { guide: GUIDES["Prop user"] });

  const w = s.watchdog;
  extra.add(w.registered ? "ok" : "off", "Watchdog", [
    "An independent health monitor that checks every 5 minutes whether PROMPIT is still responsive. If PROMPIT freezes or crashes while you are away, the watchdog terminates and restarts it automatically.",
    "Because it only reads a heartbeat timestamp file from outside the app, a frozen PROMPIT cannot block or interfere with it.",
    lin ? "*No administrator access needed. It runs as a background timer under your own Linux account." : "*Requires administrator approval to register in Windows Task Scheduler.",
  ], w.registered ? "On · checks every 5 minutes" : "Off",
    w.registered ? [] : [lin
      ? btn("turn on", () => act("/api/deploy/elevated", { script: "watchdog", restart: true }, "On. The watchdog checks every 5 minutes."))
      : btn("turn on (asks for admin)", () => act("/api/deploy/elevated", { script: "watchdog", restart: true }, "An admin window opened; approve it and the watchdog is on."))], true, null, { guide: GUIDES["Watchdog"] });
  extra.done("Extra protection");

  // ---- CONNECTORS (v12.6) ----
  // v12.61 (the operator, 19 October 2026: "I want to see only the icon buttons and will show the popup as it is"):
  // each connector is a button (depConnTile), not a row. The row functions are unchanged and hand their row to
  // `tile`, which keeps the state, the status line, the explainer, the first action (edit, which opens the window)
  // and whether it counts. The status line is the button's tooltip; the three explainers ride one ? on the heading.
  const gConn = group("CONNECTORS · OPTIONAL");
  const cr = await api("/api/deploy/connectors").catch(() => null);
  if (seq !== depLoadSeq) return;
  const tiles = mk("div", "dep-tiles");
  const conHelp = [];
  const tile = (state, name, helpParas, sub, actions, counted = true) => {
    tiles.appendChild(depConnTile(mk, state, name, sub, actions));
    helpParas.forEach((p, i) => conHelp.push(i === 0 ? "*" + name + ". " + p : p));
    if (counted && groupCount) { groupCount.total++; if (state === "ok") groupCount.ok++; }
  };
  const tctx = { host, mk, row: tile, btn, act };
  if (cr && cr.ok) depConnectorsRow(cr.data, tctx);
  // v12.50: Telegram, from the same answer.
  if (cr && cr.ok) depTelegramRow(cr.data, tctx);
  if (cr && cr.ok) depSlackRow(cr.data, tctx);
  if (cr && cr.ok) depEmailRow(cr.data, tctx);
  if (tiles.firstChild) host.appendChild(tiles);
  if (conHelp.length) gConn.el.parentNode.insertBefore(help("Connectors", conHelp), gConn.el);
  tally(gConn);

  const ready = sgState === "ok";
  // v12.85 (UI review #10): the panel opens with its next step, the first row's own "Next:" line, drawn the way the row
  // draws it (depGuideText: its link buttons work here too); the counts are on each group's heading. With no step left
  // it says how the install stands.
  const sum = $("dep-summary");
  sum.textContent = "";
  if (firstNext !== null) {
    const nx = mk("div", "dep-next");
    nx.appendChild(mk("b", "", "Next: "));
    depGuideText(nx, firstNext);
    sum.appendChild(nx);
  } else sum.textContent = "This install: " + (ready ? "ready" : "needs attention");
  sum.title = "Install: " + s.install_dir;
  depLanded = seq;
}

/** Restart the courier (v12.34) and say what came of it, in words: { ok, text }. The server finds
 *  only this install's courier, stops it, starts it again and waits for its own report. */
/** v12.50: the courier's own window for one secret. PROMPIT asks for it by the field's NAME only; what is typed
 *  there goes from that window into courier.json and never passes through this page. Where no window can be
 *  opened (a Linux desktop with no terminal PROMPIT knows), the server says the command to run instead. */
async function depSecret(field) {
  const res = await post("/api/deploy/open", { what: "secret:" + field });
  if (res.ok) return true;
  const d = res.data || {};
  prompitAlert((d.error || "that did not work") + (d.command ? "\n\n" + d.command : ""));
  return false;
}

async function depCourierRestart() {
  let res;
  try { res = await post("/api/deploy/courier-restart", {}); }
  catch (e) { return { ok: false, text: "The courier was not restarted: " + (e && e.message ? e.message : "PROMPIT did not answer") + ". Press Courier in DEPLOY, then restart, to try again." }; }
  const d = res.data || {};
  if (!res.ok) return { ok: false, text: "The courier was not restarted: " + (d.error || "that did not work") + ". Press Courier in DEPLOY, then restart, to try again." };
  if (!d.restarted) return { ok: true, text: "The courier is not running, so there was nothing to restart. Press Courier in DEPLOY, then start; it starts with what is in its folder now." };
  if (d.running_current === false) return { ok: false, text: "The courier restarted, but it runs other code than this PROMPIT's: press Courier in DEPLOY, then update code." };
  if (d.restart_needed) return { ok: false, text: "The courier restarted, but still says its permission line grants less than its settings need. Press Save & apply in the Discord window again." };
  return { ok: true, text: "The courier restarted and runs this PROMPIT's code" + (typeof d.waited_ms === "number" ? " (it reported back after " + Math.max(1, Math.round(d.waited_ms / 1000)) + " s)." : ".") };
}

/** Sign, or re-sign, this install. */
async function depSign(sg) {
  if (!await prompitConfirm("Sign this install?", "Every file that runs is hashed and signed with your private key" + (sg.key_dir ? ", read from " + sg.key_dir : "") + ". If this install has never been signed and no key exists, one is made beside PROMPIT; move it away afterwards. From the next start, a changed file refuses to start.", "SIGN", false)) return;
  const res = await post("/api/deploy/sign", {});
  if (!res.ok) { prompitAlert(res.data && res.data.error || "that did not work"); return; }
  const d = res.data;
  prompitAlert("Signed: " + d.checked + " file(s).\n\nFingerprint: " + d.fingerprint + "\n\nThat is a public checksum, not the key. Write it down somewhere that is not this machine; compare it if PROMPIT ever reports a different key." + (d.warning ? "\n\n" + d.warning : ""));
}

// --- LIBRARY (v11.88): the shelf, in its own panel (it was a DEPLOY row) ---
/** The last shelf status: the panel draws from it, and so does the Library in
 *  Promport, whose books are the sealed files. */
let SHELF_NOW = null;
/** The signed catalog's libraries (v12.96), from /api/library/catalog: each with the files of it already on the shelf. */
let LIB_CATALOG = null;
/** Library files downloaded in this tab that may still wait for a seal (v12.96): leaving LIBRARY asks to seal them. */
const LIB_FRESH = new Set();
/** The catalog id downloading now, so its button says so and no second one starts. */
let libGetting = null;
async function loadLibrary() {
  const [r, c] = await Promise.all([api("/api/shelf").catch(() => null), api("/api/library/catalog").catch(() => null)]);
  SHELF_NOW = (r && r.ok && r.data && r.data.shelf) || null;
  LIB_CATALOG = (c && c.ok && c.data && Array.isArray(c.data.libraries)) ? c.data : null;
  renderLibrary();
  if (typeof ppRefresh === "function") ppRefresh();
}
function libSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : n >= 1024 ? Math.round(n / 1024) + " KB" : n + " B"; }
function renderLibrary() {
  const sh = SHELF_NOW, list = $("lib-list"), status = $("lib-status");
  if (!list || !status) return;
  list.textContent = "";
  if (!sh) { status.textContent = "could not read the shelf"; $("lib-seal").classList.add("hidden"); return; }
  const pending = sh.unsealed.length + sh.changed.length;
  sepText(status, sh.problem ? [sh.problem]   // the server's words, one part: no dot in them is read as a separator
    : !sh.exists ? "No shelf yet. Download a library below, or press the folder icon to add your own."
    : sh.served.length ? sh.served.length + " sealed and served" + (pending ? " · " + pending + " waiting for a seal" : "")
    : pending ? pending + " waiting for a seal" : "Empty. Put library files in the folder.");
  $("lib-seal").classList.toggle("hidden", !(sh.exists && (pending || sh.problem)));
  const rows = [
    ...sh.served.map((n) => [n, "sealed", "on"]),
    ...sh.changed.map((n) => [n, "changed since sealed", "warn"]),
    ...sh.unsealed.map((n) => [n, "waiting for a seal", "warn"]),
  ];
  for (const [name, state, cls] of rows) {
    const row = document.createElement("div"); row.className = "lib-row";
    const nm = document.createElement("span"); nm.className = "lib-name"; nm.textContent = name;
    const sz = document.createElement("span"); sz.className = "lib-size"; sz.textContent = sh.sizes && sh.sizes[name] !== undefined ? libSize(sh.sizes[name]) : "";
    const st = document.createElement("span"); st.className = "lib-state " + cls; st.textContent = state;
    row.append(nm, sz, st);
    list.appendChild(row);
  }
  renderLibraryRecommended();
}
/** RECOMMENDED (v12.96): below the shelf's own files, each catalog library not yet wholly on the shelf, with a download
 *  icon. A library leaves this list once all its files are in the folder, sealed or not. The row says only the name,
 *  what it is for and its licence; the pinned version, files, sizes and source are in the window the icon opens.
 *  Text and elements only. */
function renderLibraryRecommended() {
  const wrap = $("lib-rec-wrap"), rec = $("lib-rec");
  if (!wrap || !rec) return;
  rec.textContent = "";
  const todo = LIB_CATALOG ? LIB_CATALOG.libraries.filter((l) => l.have.length < l.files.length) : [];
  wrap.classList.toggle("hidden", !todo.length);
  for (const l of todo) {
    const row = document.createElement("div"); row.className = "lib-row lib-rec";
    const head = document.createElement("div"); head.className = "lib-rec-head";
    const nm = document.createElement("span"); nm.className = "lib-name"; nm.textContent = l.label;
    const b = document.createElement("button"); b.className = "btn sm lib-get"; b.type = "button";
    const busy = libGetting === l.id;
    b.classList.toggle("on", busy);
    b.disabled = !!libGetting;
    b.title = busy ? "Downloading " + l.label + "…" : "Download " + l.label + " (asks first)";
    b.setAttribute("aria-label", b.title);
    if (busy) b.setAttribute("aria-busy", "true");
    b.appendChild(libDownloadIcon());
    b.onclick = () => libDownload(l.id).catch(oops);
    head.append(nm, b);
    const what = document.createElement("div"); what.className = "lib-rec-what"; what.textContent = l.purpose;
    const meta = document.createElement("div"); meta.className = "lib-rec-meta"; meta.textContent = l.licence;
    row.append(head, what, meta);
    // v12.97: a file of this library's name with other bytes is on the shelf (an older version, or the operator's own).
    if (l.other && l.other.length) {
      const note = document.createElement("div"); note.className = "lib-rec-meta";
      note.textContent = "Another copy of " + l.other.join(", ") + " is on your shelf.";
      row.append(note);
    }
    rec.appendChild(row);
  }
}
/** The usual download glyph, an arrow down onto a line, drawn with createElementNS: no icon font, no fetch. */
function libDownloadIcon() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of [["viewBox", "0 0 24 24"], ["width", "15"], ["height", "15"], ["fill", "none"], ["stroke", "currentColor"],
    ["stroke-width", "1.8"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
  for (const d of ["M12 4v11", "M7 10.5l5 5 5-5", "M5 19.5h14"]) {
    const p = document.createElementNS(NS, "path"); p.setAttribute("d", d); svg.appendChild(p);
  }
  return svg;
}
/** DOWNLOAD (v12.96): say exactly what will happen, fetch only after OK, then show the result. */
async function libDownload(id) {
  const l = LIB_CATALOG && LIB_CATALOG.libraries.find((x) => x.id === id);
  if (!l || libGetting) return;
  // v12.97: PROMPIT never replaces a file, so a download that could only be refused is not offered as one.
  if (l.other && l.other.length) {
    prompitAlert(l.other.join(", ") + " is on your shelf with other bytes: another version, or a file of your own. PROMPIT never replaces a file, so nothing was downloaded.\n\nTo take " + l.label + " " + l.version + ", remove it from the shelf folder, press the arrow again, then press SEAL.", "NOT DOWNLOADED");
    return;
  }
  const missing = l.files.filter((f) => !l.have.includes(f.name));
  // v12.96: the library and version, the one host, the files kept and SEAL are drawn green ({ em }); the rest is plain.
  const body = ["PROMPIT will download ", { em: l.label + " " + l.version }, " (" + l.pkg + ") from ", { em: LIB_CATALOG.host },
    ", the official npm registry, where its makers (" + l.repo.replace(/^https:\/\//, "") + ") publish it.\n\n" +
    "From that package it takes only ",
    ...missing.flatMap((f, i) => [i ? ", " : "", { em: f.name }, " (" + libSize(f.size) + ")"]),
    ", checks the package and each file against the fingerprints fixed in PROMPIT's signed code, and saves " +
    (missing.length > 1 ? "them" : "it") + " in the shelf folder:\n" + (SHELF_NOW ? SHELF_NOW.dir : "the shelf folder") + "\n\n" +
    "Nothing is run. A file that does not match is thrown away, and nothing already there is replaced. Pages cannot use it until you press ",
    { em: "SEAL" }, ".\n\nLicence: " + l.licence + "." + (l.licence_note ? " " + l.licence_note : "")];
  if (!await prompitConfirm("Download " + l.label + "?", body, "DOWNLOAD", false)) return;
  libGetting = id;
  renderLibraryRecommended();
  let r = null;
  // A failed request comes back as null and is said once, below.
  try { r = await post("/api/library/get", { id }).catch(() => null); }
  finally { libGetting = null; }
  if (r && r.data && r.data.ok) {
    for (const n of r.data.added || []) LIB_FRESH.add(n);
    await loadLibrary();
    toast((r.data.added && r.data.added.length ? "Downloaded " + r.data.added.join(", ") : l.label + " was already on the shelf") + ". Press SEAL to let pages use it.");
  } else {
    await loadLibrary();
    prompitAlert((r && r.data && r.data.error) || "The download did not finish.", "NOT DOWNLOADED");
  }
}
/** Leaving LIBRARY (v12.96): a library downloaded in this tab that still waits for a seal is named, with SEAL NOW. */
async function libLeaving() {
  const sh = SHELF_NOW;
  if (!sh || !LIB_FRESH.size) return;
  const waiting = [...sh.unsealed, ...sh.changed].filter((n) => LIB_FRESH.has(n));
  for (const n of [...LIB_FRESH]) if (!waiting.includes(n)) LIB_FRESH.delete(n);
  if (!waiting.length) return;
  // v12.96: the downloaded files are drawn green ({ em }), as in the download window.
  if (!await prompitConfirm("Seal first?", ["You downloaded ", ...waiting.flatMap((n, i) => [i ? ", " : "", { em: n }]), ", and " + (waiting.length > 1 ? "they are" : "it is") +
    " not sealed yet. Pages cannot use a library until you seal the shelf.\n\nSealing lists every library file in the shelf folder with its fingerprint and signs the list with your key."], "SEAL NOW", false)) {
    // v12.97: asked once. Declined, it stays listed as waiting for a seal and is not asked about again on each later leave.
    LIB_FRESH.clear();
    return;
  }
  // Back to LIBRARY, so the seal's answer is seen beside the list it changed.
  selectPanel("library");
  libSealAsked = true;
  await libSeal();
}
async function libOpenFolder() {
  const r = await post("/api/deploy/open", { what: "shelf-dir" }).catch(oops);
  if (r && r.data && r.data.error) prompitAlert(r.data.error);
  await loadLibrary();
}
/** v12.96: set by SEAL NOW when leaving LIBRARY, whose window already asked; SEAL then does not ask again. One use. */
let libSealAsked = false;
async function libSeal() {
  const sh = SHELF_NOW, asked = libSealAsked;
  libSealAsked = false;
  if (!sh || (!asked && !await prompitConfirm("Seal the shelf?", "Every library file in " + sh.dir + " is listed with its fingerprint and signed with your key. Only what is sealed is served to pages; a file changed later is not served until you seal again.", "SEAL", false))) return;
  let r = await post("/api/deploy/shelf-seal", {}).catch(oops);
  // The first seal on an install you did not sign yourself (v11.96): it needs
  // a sealing key of your own, made once, after you say so.
  if (r && r.data && r.data.needs_seal_key) {
    if (!await prompitConfirm("Make your sealing key?", "Sealing needs a key of your own. PROMPIT makes one in " + r.data.seal_dir + ", in your own Windows profile, and uses it for every seal from now on. The key never leaves that folder; PROMPIT keeps only its fingerprint.", "MAKE KEY AND SEAL", false)) { await loadLibrary(); return; }
    r = await post("/api/deploy/shelf-seal", { make_seal_key: true }).catch(oops);
  }
  if (r && r.data && r.data.error) prompitAlert(r.data.error);
  else if (r && r.data) {
    const d = r.data;
    prompitAlert("Sealed: " + (d.sealed && d.sealed.length ? d.sealed.join(", ") : "nothing") + (d.skipped && d.skipped.length ? "\n\nLeft out:\n" + d.skipped.map((x) => x.name + ": " + x.why).join("\n") : "") + (d.problem ? "\n\n" + d.problem : ""));
  }
  await loadLibrary();
}

/* ---- DEPLOY, CONNECTORS (v12.6) ----
 * The Discord connector: on or off, destinations by nickname (one marked as
 * yours), which projects may use which, the daily cap for notes to you, and
 * what the courier itself reports. No secret passes through here: each
 * webhook address is pasted into courier.json, which PROMPIT never reads. */
let depConnOpen = false;
/** The editor's unsaved choices while its window is open (v12.28). The panel behind it is drawn
 *  again after every press and re-check, and that must not throw away what was typed. */
let depConnDraft = null;
/** What the window's last save or test said (v12.29), shown IN the window: a save no longer
 *  raises a dialog or closes anything, so the operator sees it land. { bad, notes }. */
let depConnResult = null;
/** When the window last saved, for the footer's "Saved at" (v12.29). */
let depConnSavedAt = 0;
/** True while a save is in flight (v12.29): the button says so, and a second press does nothing. */
let depConnSaving = false;
/** True while the window restarts the courier (v12.34): it says so, and its button waits. */
let depConnRestarting = false;
/** Which steps' explainers are open in the window (v12.29), by step number. */
const DEP_CONN_HELP = new Set();
/** The answer and the helpers the window was last drawn from (v12.29), so it can redraw itself. */
let depConnCtx = null;
/** How many times the window has been drawn (v12.29); a save checks the reload redrew it. */
let depConnDrawn = 0;
/** Set when a result is drawn (v12.29), so the window scrolls up to where it is said. */
let depConnScrollTop = false;
/** Each destination row's own number while the window is open (v12.29). A project's ticks name
 *  rows, not nicknames, until Save turns them into nicknames: typing a new nickname through an
 *  existing one ("dev", then "dev-alerts") once carried that destination's grants over. */
let depConnRowId = 0;
/** The last /api/deploy/connectors answer; the Prop desk reads its grants. */
let DEP_CONN = null;

/** The Discord setup in its own window, not in the rail (v12.28; the operator, 1 October 2026:
 *  "Make it a popup window rather than cram it on the side panel"). Drawn again with the panel, from
 *  the same answer, keeping the draft and where it was scrolled to. Text and elements only. */
function depConnShow(d, mk, act) {
  depConnCtx = { d, mk, act };
  depConnDrawn++;
  const body = $("conn-modal-body");
  const keep = body.scrollTop || 0;
  // v12.29: a redraw behind the operator's back (a reload, a timer) puts the caret back where it was.
  const a = /** @type {HTMLInputElement|null} */ (typeof document !== "undefined" ? document.activeElement : null);
  const key = a && a.getAttribute && body.contains && body.contains(a) ? a.getAttribute("data-cw") : null;
  const sel = key && typeof a.selectionStart === "number" ? [a.selectionStart, a.selectionEnd] : null;
  body.textContent = "";
  body.appendChild(depConnEditor(d, mk, act));
  body.scrollTop = depConnScrollTop ? 0 : keep;
  depConnScrollTop = false;
  if (key && body.querySelector) {
    const back = body.querySelector("[data-cw=\"" + key + "\"]");
    if (back) { back.focus(); if (sel && back.setSelectionRange) back.setSelectionRange(sel[0], sel[1]); }
  }
  $("conn-modal").classList.remove("hidden");
}

/** Draw the window again from the answer it last had (v12.29), when only the draft or a result moved. */
function depConnRedraw() {
  if (depConnOpen && depConnCtx) depConnShow(depConnCtx.d, depConnCtx.mk, depConnCtx.act);
}

/** Close the window; what was not saved is dropped, as closing the editor always did. */
function depConnClose() {
  depConnOpen = false;
  depConnDraft = null;
  depConnResult = null;
  depConnCtx = null;
  depConnInviteCopied = "";
  DEP_CONN_HELP.clear();
  $("conn-modal").classList.add("hidden");
  $("conn-modal-body").textContent = "";
  $("conn-modal-foot").textContent = "";
}

/** ✕ and Esc (v12.29): with changes not saved, ask first, so a stray key never throws them away. */
async function depConnRequestClose() {
  // A save in flight finishes first (it takes a moment); closing under it would ask about changes
  // that are being saved, and its result would land in the next window.
  if (depConnSaving) return;
  const n = depConnCtx && depConnDraft ? depConnChanges(depConnCtx.d, depConnDraft) : 0;
  if (n && !await prompitConfirm("Close without saving?", n + (n === 1 ? " change is" : " changes are") + " not saved. Closing the window drops " + (n === 1 ? "it." : "them."), "CLOSE", true)) return;
  depConnClose();
}

/** ↻ re-check in the window's own header (v12.34; the operator, 3 October 2026: "I don't like that users
 *  need to press x just to press the recheck button"). DEPLOY is read again and the window drawn from
 *  it, keeping what was typed and where it was scrolled to, as any redraw does. v12.38: one for both
 *  windows (the guide window's was a copy of this one); each button keeps its own busy mark. */
const depRechecking = new Set();
async function depRecheck(btnId) {
  if (depRechecking.has(btnId)) return;
  depRechecking.add(btnId);
  const b = $(btnId);
  if (b) { b.disabled = true; b.textContent = "checking…"; }
  try { await loadDeploy(); }
  finally {
    depRechecking.delete(btnId);
    if (b) { b.disabled = false; b.textContent = "↻ re-check"; }
  }
}
function depConnRecheck() { return depRecheck("conn-recheck"); }

// Esc closes it, unless a dialog above it took the key first (prompitConfirm and the terminal
// dialog mark the key handled, and they listen in the capture phase, so they hear it first).
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.defaultPrevented && depConnOpen) { e.preventDefault(); depConnRequestClose().catch(oops); }
});
function depConnectorsRow(d, ctx) {
  DEP_CONN = d;
  const { mk, row, act } = ctx;
  const conn = d.connectors, st = d.courier.status && d.courier.status.discord;
  const dests = conn.discord.destinations;
  let state = "off", sub = "Off";
  if (conn.discord.enabled) {
    const reported = st && Array.isArray(st.destinations) ? st.destinations : [];
    // v12.28: an address pasted and refused is not "no address": it is said apart, with why.
    // v12.30: a bot channel has no webhook address; its token and its reading are said below.
    const refused = dests.filter((x) => x.kind !== "bot").map((x) => reported.find((y) => y.name === x.name)).filter((r) => r && r.webhook !== "pasted" && r.webhook !== "missing");
    // v12.29 (the bug sweep): when the courier could not use connectors.json it reports no
    // destinations at all, which read as "no webhook address pasted" for each; its own words say why.
    const connSays = st && typeof st.connectors === "string" && st.connectors !== "(withheld)" ? st.connectors : "";
    const missing = connSays ? [] : dests.filter((x) => x.kind !== "bot").filter((x) => { const r = reported.find((y) => y.name === x.name); return !r || r.webhook === "missing"; }).map((x) => x.name);
    const problems = [];
    if (!d.courier.installed) problems.push("set up the courier first (PHONE ALERTS)");
    else if (!st) problems.push("the courier has not reported yet: start or restart it");
    // A report stays on disk after the courier stops: without this, a dead courier read as fine.
    else if (d.courier.alive === false) problems.push("the courier is not running, so nothing goes to Discord: press Courier in DEPLOY, then start");
    if (connSays) problems.push("the courier says: " + connSays);
    if (missing.length) problems.push("no webhook address pasted for " + missing.join(", "));
    for (const r of refused) problems.push("what is pasted as the webhook address for " + r.name + " is not a Discord webhook address" + depConnWhy(r));
    // v12.33: "older" only when the courier's own code says so; a current courier simply has not reported
    // the bot channel yet (it reads the new settings on its next check).
    if (!connSays && st && dests.some((x) => x.kind === "bot") && typeof st.bot_token !== "string") problems.push(d.courier.running_current === false
      ? "the courier runs older code, which cannot use a bot: press Courier in DEPLOY, then update code if it shows, otherwise restart"
      : "the courier has not reported the bot channel yet: wait for its next check (about 15 seconds), then press ↻ re-check");
    else if (!connSays && st && dests.some((x) => x.kind === "bot")) {
      if (st.bot_token === "missing") problems.push("no bot token pasted in courier.json");
      else if (st.bot_token === "not a bot token") problems.push("the bot token in courier.json is not usable" + (typeof st.bot_token_why === "string" && st.bot_token_why !== "(withheld)" ? ": " + st.bot_token_why : ""));
      for (const x of dests.filter((y) => y.kind === "bot" && y.read)) {
        const r = reported.find((y) => y.name === x.name);
        if (r && r.read && r.read.reason && r.read.reason !== "(withheld)") problems.push("cannot read " + x.name + ": " + r.read.reason);
        // v12.70: with Show progress on, why the courier cannot give the receipt there (the bot lacks Add Reactions).
        if (conn.discord.progress && r && r.read && typeof r.read.receipt_problem === "string" && r.read.receipt_problem && r.read.receipt_problem !== "(withheld)") problems.push("no receipt in " + x.name + ": " + r.read.receipt_problem);
      }
      // v12.70: Show progress is on and the courier's report does not say it shows it: not picked up yet, or older code.
      if (conn.discord.progress && st.progress !== true) problems.push("the courier has not picked up Show progress yet: wait for its next check, then press ↻ re-check; if it stays, press Courier in DEPLOY, then update code");
      if (st.audit && Number(st.audit.extra_guilds) > 0) problems.push("your Discord bot is in " + st.audit.extra_guilds + " unexpected server(s): turn Public Bot OFF in the Developer Portal and rotate the token if you did not add it");
    }
    if (st && st.restart_needed) problems.push("the courier's permission line changed: press Courier in DEPLOY, then restart, so it may reach Discord and the new folders");
    // An issue desk needs this PROMPIT's courier code: an older courier cannot read connectors.json with one in it, and then
    // stops sending to Discord altogether.
    if (dests.some((x) => x.kind === "bot" && x.read && x.read.mode === "issues") && d.courier.running_current === false) problems.push("an issue desk needs this PROMPIT's courier code, and the courier runs older code, which stops all of Discord while a desk is saved: press Courier in DEPLOY, then update code, or restart if it does not show");
    if (d.courier.line === "hand-edited") problems.push((d.courier.launcher || "courier.bat") + " was edited by hand, so PROMPIT left it alone");
    // v12.27: what the courier says of courier.json, by line, never its text.
    const rep = d.courier.status || {};
    if (rep.startup_error) problems.push("the courier cannot start: " + rep.startup_error);
    else if (rep.courier_json) problems.push(rep.courier_json);
    if (!dests.some((x) => x.mine)) problems.push("no destination is marked as yours, so notes wait for you");
    const granted = d.projects.filter((p) => p.allowed.length).length;
    state = problems.length ? "warn" : "ok";
    // v12.36: said in the row itself when approval is off for the destination marked as yours.
    const autoDest = dests.find((x) => x.mine && x.auto_send);
    sub = "On · " + dests.length + " destination(s) · " + granted + " project(s) granted" +
      (autoDest ? " · messages to " + autoDest.name + " go out without approval" : "") +
      // v12.85: and when a message may carry a video (8 December 2026: it goes the way the message goes).
      (d.connectors.discord.videos ? " · videos on" : "") +
      // v12.70: and when receipts and status lines go.
      (d.connectors.discord.progress ? " · progress shown" : "") +
      (st && st.today ? " · today " + st.today.sent + " sent, " + st.today.failed + " not sent" : "") +
      (problems.length ? " · " + problems.join("; ") : "") + (st && st.last_error ? " · last problem: " + st.last_error : "");
  }
  // v12.28: edit opens the window; nothing is pressed on the server, so it is a plain button.
  const edit = mk("button", "btn sm", "edit");
  edit.onclick = () => { depConnOpen = true; depConnShow(d, mk, act); };
  // v12.61: edit only. DEPLOY draws this as a button that presses edit; open courier.json is in the window.
  const acts = [edit];
  row(state, "Discord", [
    "Lets Props post updates to your Discord channels or receive tasks and support questions from Discord. Props never access the internet directly: they place outgoing requests in OUTBOX, and the courier sends them.",
    "*Messages wait for your approval by default. Every outgoing message stays in OUTBOX until you approve it, except short notes sent to your personal channel (marked Mine) within your daily limit. Messages containing web links always wait for approval. For your personal channel only, you can also turn off approval for regular messages.",
    "*Credentials stay private in courier.json. A Discord webhook URL or bot token works like a password, so it is stored only in courier.json (which PROMPIT never reads). Props refer to channels only by the nickname you assign.",
    "Each project can post only to the destinations you explicitly allow. Switching Discord off stops all Discord traffic on the courier's next check.",
  ], sub, acts, conn.discord.enabled, "discord", { guide: depConnSteps(d), list: false, nextPrefix: "Press [[edit]], then: " });
  if (depConnOpen) depConnShow(d, mk, act);
}

/** A service's logo for its DEPLOY row (v12.8). Discord's white symbol is an <img> of the file as
 *  Discord ships it (its rules forbid recolouring); Gotify's one-colour logo is a CSS mask in the
 *  page's own grey (CC BY 4.0). Tailscale has none: no permission was found. */
function depLogo(kind) {
  if (kind === "discord") {
    const i = document.createElement("img");
    i.src = "/prompit_logo_discord.svg"; i.alt = ""; i.className = "dep-logo";
    return i;
  }
  const s = document.createElement("span");
  s.className = "dep-logo dep-logo-gotify";
  s.setAttribute("aria-hidden", "true");
  return s;
}

/** A connector's button in DEPLOY's CONNECTORS group (v12.61): its icon, a dot for how it stands (the row's
 *  state: green working, amber needs attention, grey off) and its name. The row's status line is the tooltip and
 *  the name a screen reader says, so nothing the row said is lost; a press runs the row's first action, edit,
 *  which opens the connector's window as it was. Text and elements only. */
function depConnTile(mk, state, name, sub, actions) {
  const b = mk("button", "dep-tile");
  b.type = "button";
  const ic = mk("span", "dep-tile-ic");
  ic.appendChild(depTileIcon(name));
  b.appendChild(ic);
  const nm = mk("span", "dep-tile-name");
  nm.appendChild(mk("span", "dot" + (state === "ok" ? "" : state === "warn" ? " warn" : " off")));
  nm.appendChild(document.createTextNode(name));
  b.appendChild(nm);
  const says = name + ": " + (sub || "Off");
  b.title = says + "\n\nPress to open " + name + "'s settings.";
  b.setAttribute("aria-label", says + ". Press to open " + name + "'s settings.");
  const edit = (actions || [])[0];
  b.onclick = () => { if (edit && typeof edit.onclick === "function") edit.onclick(); };
  return b;
}

/** A DEPLOY row's button in PHONE ALERTS and EXTRA PROTECTION (v12.62; the operator, 19 October 2026: "Is there a way
 *  to do the same to the other sections in Deploy? ... Only to those that it can be applied to"). The connector's
 *  button, drawn the same way; a press opens the row's own window (depGuideOpen), which holds the row's status, every
 *  one of its buttons, its explainer and its steps. `label` is the shorter name drawn on it where the row's does not
 *  fit (Start with Windows); the tooltip and the spoken name keep the whole name. Text and elements only. */
function depGuideTile(mk, state, name, sub, label) {
  const b = mk("button", "dep-tile");
  b.type = "button";
  const ic = mk("span", "dep-tile-ic");
  ic.appendChild(depTileIcon(name));
  b.appendChild(ic);
  const nm = mk("span", "dep-tile-name");
  nm.appendChild(mk("span", "dot" + (state === "ok" ? "" : state === "warn" ? " warn" : " off")));
  nm.appendChild(document.createTextNode(label || name));
  b.appendChild(nm);
  const says = name + ": " + ((Array.isArray(sub) ? sub.join(" · ") : sub) || "Off");   // a line may be parts (sepText)
  b.title = says + "\n\nPress to open " + name + ": its buttons, its steps and what it is for.";
  b.setAttribute("aria-label", says + ". Press to open " + name + ".");
  b.onclick = () => depGuideOpen(name);
  return b;
}

/** A connector's icon (v12.61). Discord's white symbol as Discord ships it (its rules forbid recolouring, §0.7);
 *  Telegram and Email are PROMPIT's own line drawings, a paper plane and an envelope, in the text colour, never a
 *  company's logo. v12.62: the other DEPLOY buttons too, PROMPIT's own drawings: a parcel (Courier), the power mark
 *  (Start with Windows, Start at login), three linked points (Tailscale: no permission was found for its logo), a
 *  person (Prop user) and an eye (Watchdog). v12.63: a bell for Gotify, whose own logo (CC BY 4.0) read as a blob
 *  at a button's size; the logo stays in its window (depLogo). Slack's is PROMPIT's own drawing, two speech bubbles,
 *  never the company's logo. */
function depTileIcon(name) {
  if (name === "Discord") {
    const i = document.createElement("img");
    i.src = "/prompit_logo_discord.svg"; i.alt = ""; i.className = "dep-tile-logo";
    return i;
  }
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of [["viewBox", "0 0 24 24"], ["width", "21"], ["height", "21"], ["fill", "none"], ["stroke", "currentColor"],
    ["stroke-width", "1.7"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
  const power = [{ tag: "path", attrs: { d: "M12 3.5v8" } }, { tag: "path", attrs: { d: "M6.6 7.1a7.5 7.5 0 1 0 10.8 0" } }];
  /** @type {Record<string, { tag: string, attrs: Record<string, string> }[]>} */
  const drawn = {
    Telegram: [{ tag: "path", attrs: { d: "M21 3.5 2.8 10.8l6.9 2.6 2.6 7.1L21 3.5z" } }, { tag: "path", attrs: { d: "M9.7 13.4 21 3.5" } }],
    Slack: [{ tag: "path", attrs: { d: "M3.5 4.5h11a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H8l-3 2.8v-2.8H3.5A1.5 1.5 0 0 1 2 12V6a1.5 1.5 0 0 1 1.5-1.5z" } },
      { tag: "path", attrs: { d: "M19 9.5h1.5A1.5 1.5 0 0 1 22 11v6a1.5 1.5 0 0 1-1.5 1.5H19v2.8l-3-2.8h-4.5A1.5 1.5 0 0 1 10 17v-.5" } }],
    Email: [{ tag: "rect", attrs: { x: "3", y: "5.5", width: "18", height: "13", rx: "2" } }, { tag: "path", attrs: { d: "M3.6 7.2 12 13l8.4-5.8" } }],
    Gotify: [{ tag: "path", attrs: { d: "M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5l1.5 2h-14l1.5-2z" } }, { tag: "path", attrs: { d: "M10 18.5a2 2 0 0 0 4 0" } }, { tag: "path", attrs: { d: "M12 3.5v2" } }],
    Courier: [{ tag: "path", attrs: { d: "M12 3 4 7v10l8 4 8-4V7l-8-4z" } }, { tag: "path", attrs: { d: "M4 7l8 4 8-4" } }, { tag: "path", attrs: { d: "M12 11v10" } }],
    "Start with Windows": power,
    "Start at login": power,
    Tailscale: [{ tag: "circle", attrs: { cx: "6", cy: "17", r: "2.5" } }, { tag: "circle", attrs: { cx: "18", cy: "17", r: "2.5" } }, { tag: "circle", attrs: { cx: "12", cy: "6", r: "2.5" } },
      { tag: "path", attrs: { d: "M10.8 8.2 7.2 14.8M13.2 8.2l3.6 6.6M8.5 17h7" } }],
    "Prop user": [{ tag: "circle", attrs: { cx: "12", cy: "8", r: "3.6" } }, { tag: "path", attrs: { d: "M5 20.5c0-3.9 3.1-7 7-7s7 3.1 7 7" } }],
    Watchdog: [{ tag: "path", attrs: { d: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" } }, { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } }],
  };
  const shapes = drawn[name] || drawn.Email;
  for (const s of shapes) {
    const e = document.createElementNS(NS, s.tag);
    for (const k of Object.keys(s.attrs)) e.setAttribute(k, s.attrs[k]);
    svg.appendChild(e);
  }
  return svg;
}

/** The Discord setup as steps (v12.8). Each is ticked from what is SAVED and what the courier
 *  REPORTS; the first one not done (optional ones aside) is the one lit. v12.27: every step names
 *  what to click, as it is written on screen ([[...]], see depGuideParts); Discord's own names
 *  checked against its help ("Intro to Webhooks"). v12.29: given the window's draft, the five steps
 *  the form itself settles tick from it, and Save & apply only once nothing is left unsaved; each
 *  step also has a short title, its group and an explainer for the window. Pure. */
function depConnSteps(d, draft) {
  const conn = d.connectors, st = d.courier.status && d.courier.status.discord;
  const dests = conn.discord.destinations;
  const rep = st && Array.isArray(st.destinations) ? st.destinations : [];
  // v12.30: a webhook's address is pasted per destination; a bot channel has none (it uses the one
  // bot token), so only the webhooks count here.
  const hooks = dests.filter((x) => x.kind !== "bot");
  const pasted = hooks.length > 0 && hooks.every((x) => rep.some((y) => y.name === x.name && y.webhook === "pasted"));
  const test = st && st.test;
  // v12.29: in the Discord window the form's own choices tick their steps as they are made, before
  // any save (the operator: "detect and check even if no save yet"); Save & apply stays lit until
  // what the form holds is what is saved. Without a draft (the rail's Next line), only what is saved.
  const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  const formDests = draft ? draft.dests.filter((x) => NAME.test(x.name)) : dests;
  const on = draft ? !!draft.enabled : !!conn.discord.enabled;
  // The draft's ticks name rows (depConnRowId), not nicknames.
  const granted = draft
    ? d.projects.some((p) => (draft.grants[p.name] || []).some((id) => formDests.some((x) => x.id === id)))
    : d.projects.some((p) => p.allowed.length > 0);
  // The step is setting Discord up: done once Discord is on, nothing is left unsaved, and the
  // courier (if installed) runs the line these settings make.
  const saved = draft
    ? depConnChanges(d, draft) === 0 && !!conn.discord.enabled && (!d.courier.installed || d.courier.line === "generated")
    : d.courier.line === "generated";
  // v12.30: a bot channel brings its own steps; a setup with only webhooks (or none yet) reads as
  // it always did.
  const bots = formDests.filter((x) => x.kind === "bot");
  const hasBot = bots.length > 0;
  const hasHook = formDests.some((x) => x.kind !== "bot") || !hasBot;
  const readOf = (x) => draft ? (x.read && x.read.mode ? x.read : null) : (x.read || null);
  const reads = bots.filter((x) => readOf(x));
  // v12.44: a hall is read as a Prop channel is (Who may write), so it shares that step.
  const propReads = reads.filter((x) => readOf(x).mode === "butler" || readOf(x).mode === "hall");
  // The issue desks, whose Discord-side walls get steps of their own.
  const deskReads = reads.filter((x) => readOf(x).mode === "issues");
  // v12.33: a report belongs to a bot row only while it names the same channel: a channel ID changed in
  // the form keeps none of the old channel's proofs.
  const repOf = (x) => rep.find((y) => y.name === x.name && (x.kind !== "bot" || !y.channel || y.channel === x.channel)) || null;
  const reasonOf = (x) => { const r = repOf(x); return r && r.read && typeof r.read.reason === "string" ? r.read.reason : ""; };
  // v12.33: a token Discord refuses NOW is not a pasted token, whatever its shape.
  const tokenRefused = bots.some((x) => reasonOf(x).indexOf("Discord refused the bot token") !== -1) ||
    !!(test && test.via === "bot" && test.outcome === "failed" && String(test.detail || "").indexOf("Discord refused the bot token") !== -1);
  const tokenOk = st && st.bot_token === "pasted" && !tokenRefused;
  const readsOk = reads.length > 0 && reads.every((x) => { const r = repOf(x); return !!(r && r.read && r.read.ok); });
  const intentOff = reads.some((x) => { const r = repOf(x); return !!(r && r.read && typeof r.read.reason === "string" && r.read.reason.indexOf("Message Content Intent") !== -1); });
  // v12.31: what proves each Discord step. A read that works proves the bot is in the channel; so does
  // the courier saying messages arrive with no text (it can see them). Only a message read WITH its
  // text proves the intent. Anything not proven is not done, and is lit in its turn.
  const textSeen = reads.length > 0 && reads.every((x) => { const r = repOf(x); return !!(r && r.read && r.read.text_seen); });
  // v12.33: the intent belongs to the bot application, so one channel's text proves it on for all of
  // them; "Reading works" still needs every channel.
  const textSeenAny = reads.some((x) => { const r = repOf(x); return !!(r && r.read && r.read.text_seen); });
  // A courier from before v12.30 does not know a bot: it reports the channel as a webhook. Said, and
  // made a step, since nothing about the bot can work until the courier's code is updated.
  // A courier from v12.30 reads, but never reports text_seen, so the intent could never tick for it:
  // it counts as not updated once it reports a read (v12.31).
  // v12.33: the proof is the courier running THIS PROMPIT's courier code (its report's code_sha, the Courier
  // row's own test). Asking for a field the courier sends only after a bot channel is saved lit this step,
  // with "update code" advice, for a courier that was current.
  const courierKnowsBots = d.courier.running_current === true;
  // v12.31: a test counts for the bot only when it went THROUGH the bot (the courier says so in `via`).
  // The operator, 3 October 2026: a test sent earlier through the webhook of the same nickname ticked
  // "Invite the bot", and the guide skipped two steps that were not done.
  // v12.33: per channel. A channel is proven when it reads, when its messages arrive without text (the
  // bot can see them), or when a test went through the bot to THAT channel; and none counts while Discord
  // says now that the bot cannot see or read it.
  const cannotSee = (why) => /the bot cannot see this channel|the bot may not read this channel|no channel with this ID, or the bot is not in its server/.test(why);
  const provenIn = (x) => {
    const r = repOf(x);
    if (r && r.read && (r.read.ok || reasonOf(x).indexOf("Message Content Intent") !== -1)) return true;
    return !!(test && test.outcome === "sent" && test.via === "bot" && test.to === x.name && (!test.channel || test.channel === x.channel));
  };
  // v12.34: a support channel answered in private takes questions down, so the bot needs Manage Messages there;
  // the courier saying it may not is not invited enough. So does an issue desk taking tickets in private.
  const privateReads = reads.filter((x) => (readOf(x).mode === "support" || readOf(x).mode === "issues") && !!readOf(x).private);
  const privSupport = privateReads.some((x) => readOf(x).mode === "support"), privDesk = privateReads.some((x) => readOf(x).mode === "issues");
  const takesDown = privSupport && privDesk ? "answered questions and tickets down from those channels" : privDesk ? "tickets down from the issue desk" : "answered questions down from the support channel";
  const cannotTakeDown = (x) => { const r = repOf(x); return !!(r && r.read && typeof r.read.delete_problem === "string" && r.read.delete_problem && r.read.delete_problem !== "(withheld)"); };
  const invited = bots.length > 0 && bots.every((x) => provenIn(x) && !cannotSee(reasonOf(x))) && !privateReads.some(cannotTakeDown);
  const invitePerms = privateReads.length
    ? "[[View Channels]], [[Send Messages]], [[Read Message History]] and [[Manage Messages]] ticked and press [[Authorize]]. Manage Messages takes " + takesDown + ": if the bot is in your server already, open the link again to give it this"
    : "[[View Channels]], [[Send Messages]] and [[Read Message History]] ticked and press [[Authorize]]";
  // 26 November 2026 (the operator's own setup): a private channel (a lock beside its name) is closed to a bot that is in
  // the server until the channel's own permissions add it; Discord answers 50001 Missing Access until then. As "Who may post".
  const lockPerms = "[[View Channel]], [[Send Messages]] and [[Read Message History]]" + (privateReads.length ? ", and [[Manage Messages]] too," : "");
  const idsOk = (v) => { const ids = String(v || "").split(/[\s,]+/).filter(Boolean); return ids.length > 0 && ids.every((i) => /^\d{17,20}$/.test(i)); };
  const formSteps = hasBot ? [
    { ok: courierKnowsBots, group: 0, title: "Courier updated", tag: "bot", text: "The courier has to run this PROMPIT's own courier code. In DEPLOY, press [[Courier]], then [[update code]] if it shows: PROMPIT copies the code and restarts the courier by itself. If the courier still runs older code, press [[restart courier]] in this window. This ticks once the courier runs the new code: press [[↻ re-check]] at the top of this window to see it",
      help: "The courier keeps its own copy of its program files, so updating PROMPIT does not update it automatically. Bot channels require the courier code from this version of PROMPIT." },
    // v12.31: the way to Developer Mode as Discord's own help gives it (support article 206346498). 26 November 2026: today's
    // Discord app has it under its own Developer entry (the operator's screenshot); the help still says Advanced, kept for older apps.
    { ok: bots.every((x) => /^\d{17,20}$/.test(String(x.channel || ""))), group: 0, title: "Channel ID", tag: "bot", text: "In the Discord app, click the gear beside your name at the bottom left ([[User Settings]]). In the list on the left, open [[Developer]] and switch on [[Developer Mode]] (older Discord: [[Advanced]]). Then right-click the channel, choose [[Copy Channel ID]] and paste it beside the destination here. On a phone: tap your avatar at the bottom right, the gear at the top right, then [[Advanced]]; long-press the channel to copy its ID. Discord's own help: {{discord-ids}}",
      help: "Identifies which specific Discord channel the bot should read and post to. This ID is not a secret." },
    ...(propReads.length ? [{ ok: propReads.every((x) => idsOk(draft ? readOf(x).allow : (readOf(x).allow_from || []).join(" "))), group: 0, title: "Who may write", tag: "butler", text: "In Discord, right-click your own name (in the member list, or on one of your messages) and choose [[Copy User ID]], then paste it under [[Who may write]]. On a phone: tap your name, then the three dots at the top right, then [[Copy User ID]]. Discord's own help: {{discord-ids}}",
      help: "Limits who can give tasks to your Prop in this channel. Messages from anyone not listed here are completely ignored." }] : []),
  ] : [];
  const botSteps = hasBot ? [
    // v12.31: a step PROMPIT cannot see is NOT done until the courier proves it (a pasted token, a
    // channel that reads). "Unknown" used to count as done once a later step was, which lit step 12
    // (paste the token) for an operator who had not made the bot yet.
    { ok: !!tokenOk, go: true, group: 1, title: "Create the bot", tag: "bot", text: "Open the Discord Developer Portal, {{discord-portal}}, and press [[New Application]]. Type a name and press [[Create]]. On [[General Information]], copy the [[Application ID]] and paste it under [[Application ID]] here. In the sidebar on the left open [[Bot]]; switch [[Public Bot]] OFF so only you can invite it, then under [[Token]] press [[Reset Token]] and copy the token. Discord shows it only once",
      help: "Creates your own Discord bot account. Keeping Public Bot OFF prevents strangers from adding your bot to other servers. Its token acts like a password, is shown only once, and is stored privately in courier.json." },
    { ok: !!tokenOk, group: 1, title: "Paste the bot token", tag: "bot", text: "Here, under [[Secrets in courier.json]], press [[enter]] beside the bot token. In the window that opens, paste the token and press [[Enter]]; it shows as stars (or press [[open courier.json]] and paste it over PASTE-THE-DISCORD-BOT-TOKEN, keeping the quotes). The courier reads it within 15 seconds; then press [[↻ re-check]] at the top of this window to see it tick",
      help: "Saves your bot token directly through the courier's own window into courier.json, which PROMPIT never reads. Avoid saving tokens in Notepad or cloud-synced notes, and clear your clipboard (and Windows Clipboard History, Win+V) after pasting." },
    { ok: invited, group: 1, title: "Invite the bot", tag: "bot", text: "Under [[Application ID]] here, press [[copy]] under the link and open the link in your browser. Pick your server (for private Props, use a dedicated private server with only you) and press [[Continue]]. Leave " + invitePerms + ". If the channel shows a lock beside its name, hover over it in Discord and click its gear ([[Edit Channel]]). Open [[Permissions]], press the [[+]] beside [[Roles/Members]] and add the bot. Set " + lockPerms + " to the green tick. If Discord shows [[Save Changes]], press it. It ticks once the bot reads the channel or a test goes through it: press [[↻ re-check]] at the top of this window to see it tick",
      help: "Adds your bot to your Discord server with only the minimum permissions needed. Use a dedicated private 1-person server for private Props rather than sharing one bot between private Props and public Support/Issues servers. The courier accesses only the channels you configure here." },
    ...(reads.length ? [{ ok: textSeenAny && !intentOff, group: 1, title: "Message Content Intent", tag: "reading", text: "Back in the Developer Portal ({{discord-portal}}), open [[Bot]] again. Under [[Privileged Gateway Intents]] switch on [[Message Content Intent]] and save the change. Then write a plain message in the channel (not a reply, no @mention): this ticks once the courier reads it with its text. Wait 15 seconds, then press [[↻ re-check]] at the top of this window to see it tick. If it never ticks, check the bot has [[Read Message History]] in that channel: without it Discord sends the bot no messages at all",
      help: "Allows your bot to read the actual text of messages in the channel. Without this Discord setting, incoming messages arrive blank." }] : []),
    // An issue desk: Discord's own walls, set in Discord, which PROMPIT cannot see. Menu names from a 2026 third-party guide.
    ...(deskReads.length ? [
      { ok: null, optional: true, group: 1, title: "Slowmode", tag: "issue desk", text: "In Discord, hover over the issue desk's channel and click its gear ([[Edit Channel]]). On [[Overview]], drag [[Slowmode]] to [[6h]]. If Discord shows [[Save Changes]], press it",
        help: "Adds a built-in Discord cooldown so each member can post at most once every 6 hours, providing a first layer of spam protection before the courier's limits." },
      { ok: null, optional: true, group: 1, title: "Who may post", tag: "issue desk", text: "In the same [[Edit Channel]] window, open [[Permissions]]. Choose [[@everyone]] and set [[Send Messages]] to the red cross. Press the [[+]] beside [[Roles/Members]] and add the one role that may file tickets. Set [[Send Messages]] to the green tick for that role. Add the bot the same way and give it the green tick too, or it cannot post receipts. Press [[Save Changes]]",
        help: "Restricts ticket submissions to members with a specific role while still letting your bot post ticket receipts and status notes." },
      { ok: null, optional: true, group: 1, title: "Verification level", tag: "issue desk", text: "Open [[Server Settings]], then [[Safety Setup]]. Under [[Verification Level]] choose [[Medium]] or higher",
        help: "Uses Discord's own safety check to block brand-new accounts from posting, adding an extra layer on top of the issue desk's minimum account age." },
    ] : []),
  ] : [];
  const checkSteps = reads.length ? [
    { ok: readsOk && textSeen && d.courier.alive !== false, group: 2, title: "Reading works", tag: "reading", text: "Write a message in the channel and wait 15 seconds, then press [[↻ re-check]] at the top of this window. The destination then says reading; if not, it says exactly why",
      help: "Confirms the courier can read messages in the channel. If anything is misconfigured (token, server invite, permissions, or Message Content Intent), the status reports the exact issue." },
  ] : [];
  // An issue desk's digest, picked up by any local coding agent (on demand or on a schedule). PROMPIT cannot see any of it,
  // so the whole section stays optional.
  const pickupSteps = deskReads.length ? [
    { ok: null, optional: true, group: 3, title: "Choose a coding agent", tag: "issue desk", text: "Use any coding agent that can read local folders — such as Antigravity, Claude Code, Codex, or PROMPIT's Pipe mode. Run it on demand when recurring bugs reach the digest, or on a schedule if your agent supports recurring tasks",
      help: "PROMPIT writes plain Markdown and JSON files into the digest folder, so you are not locked to any single app or vendor." },
    { ok: null, optional: true, group: 3, title: "Turn off model training", tag: "issue desk", text: "Before pointing a cloud coding agent at the digest, switch off AI model training / data improvement in that provider's privacy settings",
      help: "Not legal advice: Discord's Developer Policy prohibits training AI models on Discord message content, and issue digests are compiled from Discord reports." },
    { ok: null, optional: true, group: 3, title: "Share only the digest folder", tag: "issue desk", text: "Open [[ISSUES]] on the Prop desk and press [[Copy prompt for agent]] or [[copy folder path]]. Give your agent access only to that issues-digest folder and your codebase — never the parent PROMPIT-courier folder",
      help: "Keep the agent strictly out of the parent courier folder, which contains courier.json with your private bot tokens and passwords." },
    { ok: null, optional: true, group: 3, title: "Point it at PICKUP.md", tag: "issue desk", text: "Start your coding agent with: Follow PICKUP.md in <digest folder>.",
      help: "PICKUP.md is a fixed brief PROMPIT places in the digest folder. It reminds the agent to treat public reports and screenshots as untrusted data, check digest.json so issues are not planned twice, and verify bugs against code first." },
    { ok: null, optional: true, group: 3, title: "Require approval before edits", tag: "issue desk", text: "Keep your coding agent in plan-first / ask-before-editing mode so it proposes patches for your review instead of editing code or running commands directly. For scheduled agents, a typical schedule is every 3 days (0 9 */3 * *) while the computer is awake",
      help: "Because bug reports come from outside users, requiring confirmation before file edits or commands ensures prompt injection cannot alter your project." },
  ] : [];
  const steps = [
    { ok: !!d.courier.installed, group: 0, title: "Courier set up", text: "Set up the courier first, under [[PHONE ALERTS]] in DEPLOY",
      help: "The courier is the only component allowed to connect to external services, so all Discord traffic passes through it." },
    { ok: on, group: 0, title: "Discord on", text: "Tick [[Discord on]]",
      help: "Master switch for Discord. Turning it off pauses all Discord sending and reading on the courier's next check." },
    { ok: formDests.length > 0, group: 0, title: "Destination added", text: "Press [[add destination]] and type a nickname for the channel, in lower case (for example me)",
      help: "Creates a short nickname for a Discord channel. Props only ever see this nickname, keeping the actual webhook URL hidden in courier.json." },
    ...formSteps,
    { ok: formDests.some((x) => x.mine), group: 0, title: "Yours marked", tag: "optional", text: "Choose [[Mine]] beside the one that is yours, for notes", optional: true,
      help: "Marks one channel as your personal channel so short Prop notes can be delivered automatically within your daily limit." },
    { ok: granted, group: 0, title: "Projects ticked", text: "Under [[Projects]], tick the projects that may use each destination",
      help: "Controls which projects are allowed to post to each channel. Unchecked projects cannot send messages there." },
    { ok: saved, group: 0, title: "Save & apply", text: "Press [[Save & apply]]. The courier then adds a line for each destination to courier.json by itself",
      help: "Saves your settings, updates the courier's network permissions, and keeps this window open so you can confirm the save succeeded." },
    // v12.33: right after the save, since nothing after it can tick until it is done. Done when the
    // courier's own report says it runs with Discord on, its grant, and no restart pending (as before).
    { ok: !!(st && st.enabled && st.permitted_net && !st.restart_needed), group: 1, title: "Restart the courier", tag: "automatic", text: "PROMPIT restarts the courier by itself when Save & apply changes what it may reach, and says how it went above the form. If this step stays lit, press [[restart courier]] in this window",
      help: "The courier loads its network permissions only at startup, so a restart is needed whenever you grant access to a new service or feature." },
    ...botSteps,
    ...(hasHook ? [{ ok: pasted, go: true, group: 1, title: "Copy the webhook address", text: "In Discord, click your server's name, then [[Server Settings]], [[Integrations]], [[Create Webhook]] (or [[Webhooks]] then [[New Webhook]]). Pick its channel, then [[Copy Webhook URL]]. Discord's own guide: {{discord-webhooks}}",
      help: "A webhook URL is a private link for posting to one Discord channel. Anyone who has it can post there, so treat it like a password." },
    { ok: pasted, group: 1, title: "Paste it in courier.json", text: "Here, under [[Secrets in courier.json]], press [[enter]] beside that destination's webhook address. In the window that opens, paste the address and press [[Enter]]; it shows as stars (or press [[open courier.json]] and paste it over the PASTE-… text, keeping the quotes). The courier reads it within 15 seconds; then press [[↻ re-check]] at the top of this window to see it tick",
      help: "Saves your webhook URL through the courier's own window into courier.json, which PROMPIT never reads. You can also edit the file manually via open courier.json." }] : []),
    { ok: !!(test && test.outcome === "sent"), group: 2, title: "Send a test", tag: "optional", text: "Press [[send test]] beside the destination", optional: true,
      help: "Sends a short fixed test message to the channel to verify the connection works end to end." },
    ...checkSteps,
    ...pickupSteps,
  ];
  const next = depGuideNext(steps);
  return steps.map((s, i) => ({ ...s, next: i === next }));
}

/* ---- DEPLOY, every row's steps (v12.27) ----
 * The operator, 1 October 2026: "The Discord setup's step by step is good but it needs more
 * grounding as to the settings and pages' names. So do the same to the other Deploy items, and
 * highlight what users should be clicking next." Each row gets its steps, ticked where PROMPIT
 * can tell, and a "Next:" line naming the one thing to press now. [[...]] marks a name exactly as
 * it is written on screen, in PROMPIT or in the other program; outside programs' names are checked
 * against their own sources (Gotify 3.1.1's web pages and its Android app, Discord's and
 * Tailscale's help). Text only, built node by node: never innerHTML. */

/** The pages a step may name (v12.34; the operator: "make the URLs in the guides be hyperlinked ... as long as
 *  it's safe"): {{key}} in PROMPIT's own step texts, shown with this label. The server opens the page from its
 *  own list (DEPLOY_URLS in prompit_deploy.ts) by key: no address ever travels from the page, and nothing a
 *  model, Discord or a file says becomes a link, since only these step texts are read for {{key}}. */
const DEP_LINKS = {
  "discord-portal": "discord.com/developers/applications",
  "discord-ids": "Where can I find my User/Server/Message ID?",
  "claude-tasks": "Schedule recurring tasks in Claude Code Desktop",
  "claude-privacy": "claude.ai/settings/data-privacy-controls",
  "discord-webhooks": "Intro to Webhooks",
  // v12.51: Telegram's BotFather, and Google's three pages for PROMPIT's Gmail account.
  "telegram-botfather": "t.me/BotFather",
  "slack-apps": "api.slack.com/apps",
  "google-signup": "Google's sign-up page",
  "google-2sv": "Google's 2-Step Verification page",
  "google-app-passwords": "Google's App passwords page",
};

/** A step's text as plain runs, [[names]] and (v12.34) {{links}}, in order. A {{key}} the page does not know
 *  stays text. Pure. */
function depGuideParts(text) {
  const out = [];
  String(text).split(/\[\[|\]\]/).forEach((t, i) => {
    if (!t) return;
    if (i % 2 === 1) { out.push({ ui: true, text: t }); return; }
    t.split(/\{\{([a-z0-9-]{1,40})\}\}/).forEach((u, j) => {
      if (!u) return;
      if (j % 2 === 1 && Object.prototype.hasOwnProperty.call(DEP_LINKS, u)) out.push({ ui: false, link: u, text: DEP_LINKS[u] });
      else out.push({ ui: false, text: j % 2 === 1 ? "{{" + u + "}}" : u });
    });
  });
  return out;
}

/** Which step to light, optional ones aside, or -1. A step PROMPIT KNOWS is not done (ok false) and
 *  that comes before a done one is lit first (Discord switched off after it was applied). Otherwise
 *  the first step not done after the last done one: a step PROMPIT cannot see (ok null, e.g. a
 *  password typed in another program) counts as done once a later step is. Pure. */
function depGuideNext(steps) {
  let last = -1, firstFalse = -1;
  steps.forEach((s, i) => {
    if (s.ok === true) last = i;
    if (s.ok === false && !s.optional && firstFalse === -1) firstFalse = i;
  });
  if (firstFalse !== -1 && firstFalse < last) return firstFalse;
  for (let i = last + 1; i < steps.length; i++) if (steps[i].ok !== true && !steps[i].optional) return i;
  return -1;
}

/** Step i's instructions as its window shows them (26 November 2026; the operator: "If the step ends with an action that is
 *  not auto detected by the app, at least say 'When done, proceed to step 2'"). A step PROMPIT cannot see (ok null, or `go`:
 *  its own action is unseen and it ticks only through a later step) ends with the way to the next step, by its number as the
 *  window draws it; the last step has no next one and keeps its words. Words only: what ticks a step is not changed. Pure. */
function depGuideEnding(steps, i) {
  const s = steps[i], text = String(s.text);
  if (!(s.ok === null || s.go === true) || i >= steps.length - 1) return text;
  return text.replace(/\.$/, "") + ". When done, go to step " + (i + 2) + ".";
}

/** The steps for each DEPLOY row, from the panel's own status. Pure: the panel and the suite read
 *  the same thing. `lin` is Linux; `projectsDir` the Prop user's chosen folder, if any. */
function depGuides(s, lin, projectsDir) {
  const g = s.gotify, c = s.courier, a = s.autostart, t = s.tailscale, sg = s.signed, se = s.seal;
  const zip = lin ? "gotify-linux-amd64.zip" : "gotify-windows-amd64.zip";
  const save = lin ? "save" : "save ([[Ctrl+S]])";
  // v12.34: each step also has a short title and an explainer, for the row's window (the operator: every
  // DEPLOY "steps" a popup like Discord's, with the same design and format).
  const out = {};
  out["Signed install"] = sg.release
    ? [{ ok: true, title: "Nothing to do", text: "Nothing to do: this copy came signed by its publisher, and its updates arrive signed",
      help: "Pre-signed releases are verified automatically against the publisher's key on every startup, so no local signing key is needed." }]
    : [
      { ok: sg.status === "ok", title: "Sign this install", text: "Press [[sign this install]], then [[SIGN]]",
        help: "Records a signed digital fingerprint of every PROMPIT program file. On future launches, PROMPIT refuses to start if any file was altered." },
      { ok: null, title: "Write the fingerprint down", text: "Write the fingerprint down somewhere that is not this machine",
        help: "The fingerprint is a public checksum of your signing key, safe to store elsewhere so you can confirm later that a signature is yours." },
      { ok: sg.status === "ok" && !sg.key_beside, title: "Move the key away", text: "If the private key is beside PROMPIT, press [[move key to…]] and choose a USB stick or another folder",
        help: "Anyone with access to this key could sign modified files as you. Moving it off-machine keeps it safe; you only need it when re-signing after an update." },
    ];
  out["Sealing key"] = [
    { ok: !!(se.own || sg.key_found), title: "Make your sealing key", text: "Press [[make it now]], then [[MAKE KEY]]. Or leave it: it is made the first time you press [[SEAL]] in [[LIBRARY]]", optional: true,
      help: "Locks your project rules, tools, and library shelf with a personal signature stored in your user profile so AI models cannot modify them." },
  ];
  out["Gotify"] = [
    { ok: !!(g.exe || g.zip), title: "Download Gotify", text: "Press [[open download page]]. On the release page, under [[Assets]], click [[" + zip + "]] to save it in your Downloads folder",
      help: "PROMPIT does not download third-party software automatically. Save the official release from Gotify's page, and PROMPIT will install it from your Downloads folder." },
    { ok: !!g.exe, title: "Install it", text: "Press [[install …]], then [[INSTALL]]. If the release page shows a SHA-256 for the zip, paste it in the box first so the download is checked",
      help: "Extracts Gotify into its folder and creates its launcher. If you provide a SHA-256 checksum, PROMPIT verifies the download before unpacking." },
    { ok: !!g.listening, title: "Start it", text: "Press [[start]]",
      help: "Starts Gotify locally on port 8090. The courier sends alerts to this local server, and your phone retrieves them from it." },
    { ok: null, title: "Log in", text: "Press [[open web page]]. Type admin in [[Username]] and admin in [[Password]], then press [[Login]]",
      help: "Opens Gotify's web dashboard in your browser. Every fresh Gotify install starts with the default login admin / admin." },
    { ok: null, title: "Change the password", text: "Change that password now, because anyone on your network can open this page: click [[admin]] at the top right, then [[Settings]]. Type the current password, press [[Elevate with Password]], type a new one in [[New Password]], press [[Change]]",
      help: "Devices on your local network can reach Gotify's dashboard, and the default admin / admin password is easy to guess." },
    { ok: !!c.alive, go: true, title: "Make an application token", text: "Click [[apps]], then [[Create Application]]. Type a [[Name]] such as PROMPIT and press [[Create]]. The token is shown only once: press [[Copy to clipboard]], then [[Finish]]. Lost it? The key icon on that app's row makes a new one",
      help: "Creates the private token the courier uses to post alerts to Gotify. It is stored in courier.json, which PROMPIT never reads." },
    { ok: null, title: "Your phone", text: "On your phone: install [[Gotify]] from your app store. In [[Gotify URL]] type this PC's address and :8090 (with Tailscale, the address in the Tailscale window), press [[Check URL]], log in with the same [[Username]] and [[Password]], press [[Login]], and allow notifications", optional: true,
      help: "Connects the Gotify mobile app so alerts appear on your phone. Using Tailscale lets it reach your PC away from home without opening internet ports." },
  ];
  out["Courier"] = [
    { ok: !!(c.code && c.config), title: "Set it up", text: "Press [[set up]]",
      help: "Copies the courier into its own folder and creates courier.json with default settings ready for your token." },
    { ok: !!c.alive, title: "Paste the Gotify token", text: "Press [[enter the Gotify token]]. In the window that opens, paste the token you copied in Gotify and press [[Enter]]; it shows as stars. (Or press [[open courier.json]], replace only PASTE-THE-APPLICATION-TOKEN-HERE on the line \"gotify_token\", keep the quotes, then " + save + ".)",
      help: "Saves your Gotify token directly through the courier's own window into courier.json, so PROMPIT never handles or sees the token." },
    { ok: !!c.alive, title: "Start it", text: "Press [[start]]. \"Courier started\" appears in Gotify under your app, and on your phone",
      help: "Seeing \"Courier started\" confirms that the courier, token, Gotify server, and phone notifications are all working together." },
  ];
  out[lin ? "Start at login" : "Start with Windows"] = [
    { ok: !!(g.launcher && c.config), title: "Gotify and the courier first", text: "Set up [[Gotify]] and the [[Courier]] first, above",
      help: "Both Gotify and the courier must be installed and configured before they can launch automatically." },
    { ok: !!(a.gotify && a.courier), title: "Turn it on", text: "Press [[turn on]], then [[TURN ON]]",
      help: lin ? "Registers Gotify and the courier as systemd user services under your own account with no admin password required." : "Registers a startup task in Windows Task Scheduler under your own account with no admin permissions required." },
    { ok: null, title: lin ? "Running" : "Today", text: lin ? "Both run now, and again at every login" : "Today, press [[start]] on Gotify and on the courier. From your next logon they start by themselves, hidden",
      help: "Once enabled, both start automatically at sign-in and restart within a minute if they stop unexpectedly." },
  ];
  out["Tailscale"] = lin ? [
    { ok: !!t.installed, title: "Install Tailscale", text: "Press [[open download page]] and run the install command it shows in a terminal",
      help: "Tailscale creates a private encrypted network between your own devices so your phone can reach Gotify safely from anywhere." },
    { ok: !!t.ip, title: "Sign in", text: "In a terminal, run sudo tailscale up and open the sign-in link it prints. Then press [[↻ re-check]] at the top",
      help: "Signing in assigns this computer a private Tailscale IP address that your phone's Gotify app will connect to." },
    { ok: null, title: "Your phone", text: "On your phone: install [[Tailscale]] from your app store and sign in to the same account",
      help: "Signing in to the same Tailscale account on both devices links them into one private network." },
    { ok: null, title: "Point Gotify at this machine", text: "In the phone's Gotify app, use " + (t.ip ? "http://" + t.ip + ":" + g.port : "http://<this machine's Tailscale address>:8090") + " as the [[Gotify URL]]. Never open Gotify's port to the internet",
      help: "This private address is reachable only from devices logged into your Tailscale network, keeping Gotify off the public internet." },
  ] : [
    { ok: !!t.installed, title: "Download Tailscale", text: "Press [[open download page]] and download Tailscale for Windows. Downloading is not installing: open the file you saved in Downloads and follow its steps",
      help: "Tailscale creates a private encrypted network between your own devices so your phone can reach Gotify safely from anywhere." },
    { ok: !!t.installed, title: "Open PROMPIT again", text: "Close PROMPIT and open it again, then press [[↻ re-check]] at the top. PROMPIT finds Tailscale through the PATH it had when it started",
      help: "Windows only updates the program search path (PATH) for apps started after installation, so restarting PROMPIT lets it detect Tailscale." },
    { ok: !!t.ip, title: "Sign in", text: "Click the Tailscale icon beside the clock (it may hide under the [[^]] arrow), choose [[Log in]], and sign in in the browser window that opens",
      help: "Signing in assigns this PC a private Tailscale IP address that your phone's Gotify app will connect to." },
    { ok: null, title: "Your phone", text: "On your phone: install [[Tailscale]] from your app store and sign in to the same account",
      help: "Signing in to the same Tailscale account on both devices links them into one private network." },
    { ok: null, title: "Point Gotify at this PC", text: "In the phone's Gotify app, use " + (t.ip ? "http://" + t.ip + ":" + g.port : "http://<this PC's Tailscale address>:8090") + " as the [[Gotify URL]]. Never open Gotify's port to the internet",
      help: "This private address is reachable only from devices logged into your Tailscale network, keeping Gotify off the public internet." },
  ];
  const u = s.butler_user;
  out["Prop user"] = lin ? [
    { ok: !!(u.exists || projectsDir), title: "Choose the projects folder", text: "Press [[choose projects folder…]] and pick the folder Props may write in",
      help: "The only folder this restricted user will be allowed to write to, keeping your personal home folder, documents, and browser separate." },
    { ok: !!u.exists, title: "Create the user", text: "Press [[show the command]]. It is copied for you: paste it in a terminal and press Enter. sudo asks for your own password; PROMPIT never runs sudo",
      help: "Creates a standard Linux user without a login password so no one can sign into the desktop as that account." },
    { ok: null, title: "Start PROMPIT as it", text: "From then on start PROMPIT as that user with prompit-run-as-butler, the root-owned copy of deploy/run-as-butler.sh the command tells you to make. It asks for your password",
      help: "Launches PROMPIT under the restricted account using a root-owned script so nothing inside PROMPIT's folder is ever run with your personal permissions." },
  ] : [
    { ok: !!(u.exists || projectsDir), title: "Choose the projects folder", text: "Press [[choose projects folder…]] and pick the folder Props may write in",
      help: "The only folder this restricted account will be allowed to write to, keeping your personal documents, browser, and saved passwords separate." },
    { ok: !!u.exists, title: "Create the user", text: "Press [[create (asks for admin)]]. When Windows asks whether to allow changes to your device, press [[Yes]]",
      help: "Creating a new Windows user account requires administrator approval, which Windows requests directly from you." },
    { ok: !!u.exists, title: "Its password", text: "In the admin window that opens, type a password for the new user. PROMPIT never sees it",
      help: "Entered directly in Windows' own console window so PROMPIT never reads or stores the password." },
    { ok: null, title: "Start PROMPIT as it", text: "From then on start PROMPIT by double-clicking [[run-as-butler.bat]] in PROMPIT's deploy folder",
      help: "The sandbox restricts the AI model; running under this separate account restricts PROMPIT itself." },
  ];
  out["Watchdog"] = lin
    ? [{ ok: !!s.watchdog.registered, title: "Turn it on", text: "Press [[turn on]]",
      help: "Sets up a background systemd timer under your own account to check every 5 minutes and restart PROMPIT if it stops responding." }]
    : [{ ok: !!s.watchdog.registered, title: "Turn it on", text: "Press [[turn on (asks for admin)]]. When Windows asks whether to allow changes to your device, press [[Yes]]",
      help: "Registers a background task that checks every 5 minutes and restarts PROMPIT if it stops responding. Windows requires admin approval to register it." }];
  return out;
}

/** One step's text, its [[names]] drawn as keys and (v12.34) its {{links}} as links. */
function depGuideText(el, text) {
  for (const p of depGuideParts(text)) {
    if (p.ui) { const k = document.createElement("span"); k.className = "dep-ui"; k.textContent = p.text; el.appendChild(k); }
    else if (p.link) {
      // Opened by the server, from its own list, in the operator's browser: the page sends only the key.
      const a = document.createElement("button");
      a.type = "button";
      a.className = "linkbtn dep-link";
      a.textContent = p.text;
      a.title = "Opens in your browser";
      // v12.51: when no browser could be opened, the alert shows the page's address (the server's own, from its list),
      // so it can be opened by hand.
      a.onclick = () => { post("/api/deploy/open", { what: "url:" + p.link }).then((r) => { if (!r.ok) prompitAlert((r.data && r.data.error || "could not open a browser") + (r.data && typeof r.data.url === "string" ? ":\n\n" + r.data.url : "")); }).catch(oops); };
      el.appendChild(a);
    }
    else el.appendChild(document.createTextNode(p.text));
  }
  return el;
}

/** A step's instructions as its actions, one per sentence (the operator, 3 November 2026: easier to follow, no more words).
 *  Split at ". " before a capital, [[ or {{, never inside a [[name]] or {{link}}; the words are kept as they are. Pure. */
function depGuideActs(text) {
  const open = (t) => t.split("[[").length !== t.split("]]").length || t.split("{{").length !== t.split("}}").length;
  const out = [];
  for (const p of String(text).split(/\. (?=[A-Z[{])/)) {
    if (out.length && open(out[out.length - 1])) out[out.length - 1] += ". " + p;
    else out.push(p);
  }
  return out.map((t, i) => i < out.length - 1 ? t + "." : t);
}

/** A step's instructions for its window: one action per line when it has several, else as one line. */
function depGuideDo(text) {
  const el = document.createElement("div");
  el.className = "cw-do";
  const acts = depGuideActs(text);
  if (acts.length < 2) return depGuideText(el, text);
  const ul = document.createElement("ul");
  ul.className = "cw-do-list";
  for (const a of acts) ul.appendChild(depGuideText(document.createElement("li"), a));
  el.appendChild(ul);
  return el;
}

/* ---- DEPLOY, every row's steps in a window (v12.34) ----
 * The operator, 3 October 2026: "All other Guide setups/steps that show step-by-steps should be a popup just
 * like Discord with the same design and format." The row's steps, each with its title and ?, the lit one's
 * instructions open; beside them the row's own status, its buttons and its explainer; ↻ re-check in the
 * header. Drawn again with the panel from the same status, so a press in it shows its effect where it was
 * pressed. Text and elements only. */
/** The row whose window is open, by name, or null. */
let depGuideOpenName = null;
/** Which steps' explainers are open in it, by title. */
const DEP_GUIDE_HELP = new Set();
/** The rows whose windows end an unseen step with the way to the next one (depGuideEnding): PHONE ALERTS'. */
const DEP_GUIDE_ENDS = ["Gotify", "Courier", "Start at login", "Start with Windows", "Tailscale"];
/** Each row with steps as it was last drawn, by name: what its window is drawn from. Its buttons move into
 *  the window while it is open (the row behind it cannot be pressed) and back when it closes. */
const DEP_ROWS = {};

function depGuideOpen(name) {
  depGuideOpenName = name;
  DEP_GUIDE_HELP.clear();
  depGuideShow();
}

/** The steps, in the Discord window's design: a count and a bar, each step's mark, title and ?, the lit
 *  one's instructions, and an explainer for each one opened. */
function depGuidePaint(left, steps, mk, ends) {
  left.textContent = "";
  const next = depGuideNext(steps);
  const done = steps.filter((x) => x.ok === true).length;
  const head = mk("div", "cw-steps-head");
  head.appendChild(mk("span", "lbl", "Steps"));
  head.appendChild(mk("span", "cw-count", done + "/" + steps.length));
  left.appendChild(head);
  const bar = mk("div", "cw-bar"), fill = mk("div", "cw-bar-fill");
  fill.style.width = Math.round(done / Math.max(1, steps.length) * 100) + "%";
  bar.appendChild(fill);
  left.appendChild(bar);
  const list = mk("ol", "cw-list");
  const qs = {}, names = {};
  steps.forEach((x, i) => {
    const key = x.title || "Step " + (i + 1);
    const open = DEP_GUIDE_HELP.has(key);
    const li = mk("li", "cw-step" + (x.ok === true ? " ok" : i === next ? " next" : ""));
    const line = mk("div", "cw-line");
    line.appendChild(mk("span", "cw-mk", x.ok === true ? "✓" : String(i + 1)));
    const name = mk("span", "cw-name", key);
    name.setAttribute("role", "button");
    name.setAttribute("tabindex", "0");
    name.setAttribute("aria-expanded", open ? "true" : "false");
    name.title = "Show how to do this step";
    // Where the step is done, when outside PROMPIT (telegram, google, email), as Discord's tags (3 November 2026).
    if (x.tag) { name.appendChild(document.createTextNode(" ")); name.appendChild(mk("span", "cw-tag", x.tag)); }
    if (x.optional) { name.appendChild(document.createTextNode(" ")); name.appendChild(mk("span", "cw-tag", "optional")); }
    line.appendChild(name);
    const q = mk("button", "cw-q" + (open ? " on" : ""), "?");
    q.type = "button";
    q.title = "How to do this step, and what it is for";
    q.setAttribute("aria-label", "How to do \"" + key + "\", and what it is for");
    q.setAttribute("aria-expanded", open ? "true" : "false");
    const toggle = (onName) => {
      if (DEP_GUIDE_HELP.has(key)) DEP_GUIDE_HELP.delete(key); else DEP_GUIDE_HELP.add(key);
      const back = depGuidePaint(left, steps, mk, ends);
      const el = onName ? back.names[key] : back.qs[key];
      if (el && el.focus) el.focus();
    };
    q.onclick = () => toggle(false);
    name.onclick = () => toggle(true);
    name.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!e.repeat) toggle(true); } };
    qs[key] = q;
    names[key] = name;
    line.appendChild(q);
    li.appendChild(line);
    if (i === next || open) li.appendChild(depGuideDo(ends ? depGuideEnding(steps, i) : x.text));
    if (open && x.help) li.appendChild(mk("div", "cw-help", x.help));
    list.appendChild(li);
  });
  left.appendChild(list);
  return { qs, names };
}

/** Draw the open row's window from what the row last showed. */
function depGuideShow() {
  const r = depGuideOpenName ? DEP_ROWS[depGuideOpenName] : null;
  if (!r) { depGuideClose(); return; }
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const para = (p) => {
    const el = mk("p", "cw-sub");
    // A leading "*" marks a bold opening phrase, ending at the first ". ", as the row's ? draws it.
    if (p.startsWith("*")) { const cut = p.indexOf(". "); const end = cut === -1 ? p.length : cut + 1; el.appendChild(mk("b", "", p.slice(1, end))); el.appendChild(document.createTextNode(p.slice(end))); }
    else el.textContent = p;
    return el;
  };
  $("guide-title").textContent = r.name;
  $("guide-intro").textContent = String(r.help[0] || "").replace(/^\*/, "");
  const logo = $("guide-logo");
  logo.textContent = "";
  if (r.logo) logo.appendChild(depLogo(r.logo));
  logo.classList.toggle("hidden", !r.logo);
  const body = $("guide-modal-body");
  const keep = body.scrollTop || 0;
  body.textContent = "";
  const box = mk("div", "cw");
  const left = mk("div", "cw-steps"), right = mk("div", "cw-form");
  box.appendChild(left);
  box.appendChild(right);
  depGuidePaint(left, r.guide, mk, DEP_GUIDE_ENDS.includes(r.name));
  const now = mk("div", "cw-field");
  now.appendChild(mk("div", "cw-label", "Now"));
  const line = mk("div", "dep-gstatus");
  line.appendChild(mk("span", "dot" + (r.state === "ok" ? "" : r.state === "warn" ? " warn" : " off")));
  line.appendChild(sepText(mk("span", ""), r.sub || ""));
  now.appendChild(line);
  if (r.acts.length) { const a = mk("div", "cw-acts"); for (const x of r.acts) a.appendChild(x); now.appendChild(a); }
  right.appendChild(now);
  if (r.help.length > 1) {
    const about = mk("div", "cw-field cw-sep");
    about.appendChild(mk("div", "cw-label", "About"));
    for (const p of r.help.slice(1)) about.appendChild(para(p));
    right.appendChild(about);
  }
  body.appendChild(box);
  body.scrollTop = keep;
  $("guide-modal").classList.remove("hidden");
}

/** Close the window; the row's buttons go back to the row. */
function depGuideClose() {
  const r = depGuideOpenName ? DEP_ROWS[depGuideOpenName] : null;
  depGuideOpenName = null;
  DEP_GUIDE_HELP.clear();
  $("guide-modal").classList.add("hidden");
  $("guide-modal-body").textContent = "";
  if (r && r.actsHost) for (const x of r.acts) r.actsHost.insertBefore(x, r.toggle || null);
}

/** ↻ re-check in the window's header: DEPLOY is read again, and the window drawn from it (depRecheck). */
function depGuideRecheck() { return depRecheck("guide-recheck"); }

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.defaultPrevented && depGuideOpenName) { e.preventDefault(); depGuideClose(); }
});


/** What the courier says of one destination (v12.8): its address, from its own report. */
function depConnChip(d, name) {
  const st = d.courier.status && d.courier.status.discord;
  if (!d.connectors.discord.destinations.some((x) => x.name === name)) return { text: "not saved yet", cls: "" };
  const r = st && Array.isArray(st.destinations) ? st.destinations.find((y) => y.name === name) : null;
  if (!r) return { text: st ? "not in the courier's report yet" : "the courier has not reported", cls: "" };
  // v12.31: a bot channel the courier reports as a webhook: its code is from before v12.30.
  const savedKind = (d.connectors.discord.destinations.find((x) => x.name === name) || {}).kind;
  if (savedKind === "bot" && r.kind !== "bot") return d.courier.running_current === false
    ? { text: "the courier runs older code, which cannot use a bot: press Courier in DEPLOY, then update code if it shows, otherwise restart courier above", cls: "bad" }
    : { text: "not reported as a bot yet: wait for the courier's next check, then press ↻ re-check", cls: "" };
  // v12.30: a bot channel: its token, then its reading. Fixed words from the courier, never the token.
  if (r.kind === "bot") {
    if (r.token === "missing") return { text: "no bot token yet: paste it over PASTE-THE-DISCORD-BOT-TOKEN in courier.json", cls: "bad" };
    if (r.token !== "pasted") return { text: "not a bot token" + (st && typeof st.bot_token_why === "string" && st.bot_token_why !== "(withheld)" ? ": " + st.bot_token_why : ""), cls: "bad" };
    if (!r.read) return { text: "bot token pasted", cls: "ok" };
    // v12.33: a Prop channel that reads fine but drops everyone: the IDs under Who may write are wrong.
    const notAllowed = r.read.today && Number(r.read.today.not_allowed) > 0 ? Number(r.read.today.not_allowed) : 0;
    if (r.read.ok && notAllowed) return { text: "reading, but " + notAllowed + " message(s) today came from people not under Who may write, and were dropped", cls: "" };
    // v12.34: a support channel answered in private.
    // An issue desk taking tickets in private, in its own words.
    const desk = r.read.mode === "issues";
    if (r.read.ok && r.read.private && r.read.delete_problem && r.read.delete_problem !== "(withheld)") return { text: "reading, but " + (desk ? "tickets" : "questions") + " stay visible in the channel: " + r.read.delete_problem, cls: "bad" };
    if (r.read.ok && r.read.private) {
      // `parts` (sepText): the one chip whose separators are PROMPIT's; every other chip is drawn as one plain part.
      const parts = ["reading", desk ? "tickets taken in private" : "answered in private", ...(Number(r.read.conversations) > 0 ? [Number(r.read.conversations) + " conversation(s) open"] : [])];
      return { text: parts.join(" · "), parts, cls: "ok" };
    }
    if (r.read.ok) return { text: "reading", cls: "ok" };
    if (r.read.reason && r.read.reason !== "(withheld)") return { text: "cannot read: " + r.read.reason, cls: "bad" };
    return { text: "bot token pasted; reading starts at the courier's next check", cls: "" };
  }
  if (r.webhook === "pasted") return { text: "webhook address pasted", cls: "ok" };
  // v12.27: read on every check, so this is the file as it is now, not as it was at start.
  if (r.webhook === "missing") return { text: "no webhook address yet: paste it over PASTE-… in courier.json", cls: "bad" };
  // v12.28: and which part is wrong, as the courier words it (never the address itself).
  return { text: "not a Discord webhook address" + depConnWhy(r), cls: "bad" };
}

/** The courier's reason a pasted address is refused (v12.28), as ": reason", or "". A report string
 *  holding "://" arrives as "(withheld)" and is left out. */
function depConnWhy(r) {
  return r && typeof r.why === "string" && r.why && r.why !== "(withheld)" ? ": " + r.why : "";
}

/** The last test the courier ran for this destination, as one line, or "". */
function depConnTestLine(d, name) {
  const t = d.courier.status && d.courier.status.discord && d.courier.status.discord.test;
  if (!t || t.to !== name) return "";
  const when = new Date(t.at);
  const hhmm = isNaN(when.getTime()) ? "" : " " + when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return t.outcome === "sent" ? "test sent" + hhmm : "test not sent" + hhmm + ": " + t.detail;
}

/** Ask the courier to post its fixed test line to one saved destination (v12.8). */
async function depConnTest(name) {
  const res = await post("/api/deploy/connectors/test", { name });
  // v12.29: said in the window, not in a dialog over it; and only in the window that asked.
  if (depConnOpen) {
    depConnResult = res.ok
      ? { bad: false, notes: ["Test asked for. At its next check, in about 15 seconds, the courier posts one fixed line to \"" + name + "\". The result shows under that destination."] }
      : { bad: true, notes: [res.data && res.data.error || "The test could not be asked for."] };
    depConnScrollTop = true;
    depConnRedraw();
  }
  if (res.ok) setTimeout(() => { loadDeploy().catch(() => {}); }, 20000);
}

/** A row's nickname from its number, in the draft (v12.29), or "" if the row is gone. */
function depConnRowName(draft, id) {
  const x = draft.dests.find((y) => y.id === id);
  return x ? x.name : "";
}

/** The draft's ticks as the server takes them (v12.29): project -> the nicknames ticked for it. */
function depConnGrantNames(draft) {
  return Object.fromEntries(Object.entries(draft.grants).map(([p, ids]) => [p, [...new Set(ids.map((id) => depConnRowName(draft, id)).filter((n) => n))]]));
}

/** How many of the window's choices differ from what is saved (v12.29): the switch, each
 *  destination added, removed or with "mine" moved, the daily cap, each project's ticks. A row left
 *  without a nickname is no change (Save drops it), and a tick for a destination the form no longer
 *  names is dropped by the server, so neither counts. Pure. */
function depConnChanges(d, draft) {
  const saved = d.connectors.discord;
  let n = !!draft.enabled === !!saved.enabled ? 0 : 1;
  // v12.30: a destination also changes with its kind, its channel and what is read from it.
  // v12.36: approval switched off for the destination marked as yours is a change too.
  const was = new Map(saved.destinations.map((x) => [x.name, (x.mine ? "1|" : "0|") + (x.mine && x.auto_send ? "auto|" : "") + depConnSig(x, false)]));
  const now = new Map(draft.dests.filter((x) => x.name).map((x) => [x.name, (x.mine ? "1|" : "0|") + (x.mine && x.auto ? "auto|" : "") + depConnSig(x, true)]));
  for (const k of new Set([...was.keys(), ...now.keys()])) if (!was.has(k) || !now.has(k) || was.get(k) !== now.get(k)) n++;
  if (Number(draft.cap) !== Number(saved.mine_daily_cap)) n++;
  // 26 November 2026: and the Application ID.
  if (String(draft.app_id || "").trim() !== String(saved.app_id || "")) n++;
  // v12.53: the images switch is a change too.
  if (!!draft.images !== !!saved.images) n++;
  // v12.70: and the progress switch.
  if (!!draft.progress !== !!saved.progress) n++;
  // v12.85: and the videos switch.
  if (!!draft.videos !== !!saved.videos) n++;
  // Files out (txt md csv json, locked pages): and the files switch.
  if (!!draft.files !== !!saved.files) n++;
  const names = depConnGrantNames(draft);
  for (const p of d.projects) {
    const a = (p.allowed || []).slice().sort().join("\n");
    const b = (names[p.name] || []).filter((x) => now.has(x)).sort().join("\n");
    if (a !== b) n++;
  }
  return n;
}

/** Defaults for a read, as the server keeps them (CONNECTOR_READ_LIMITS in prompit_state.ts), and the
 *  bounds the window holds each number in (v12.30). */
const DEP_CONN_READ = {
  per_author_hour: { butler: 30, support: 5, hall: 30, issues: 5, min: 1, max: 120 }, reply_daily_cap: { dflt: 200, min: 1, max: 1000 },
  queue_max: { dflt: 500, min: 1, max: 2000 }, answer_max: { dflt: 1500, min: 200, max: 1900 },
  // An issue desk's: tickets a channel takes a day, tickets a person a rolling day (0 = off for testing), follow-ups a ticket (0 = none), and the
  // least age of the person's Discord account in days (0 = none).
  daily_files: { issues: 50, min: 1, max: 2000 }, per_author_day: { dflt: 1, min: 0, max: 5 },
  follow_ups: { dflt: 3, min: 0, max: 10 }, min_account_days: { dflt: 7, min: 0, max: 365 },
  // The pictures one ticket takes with its follow-ups, when the desk's Screenshots switch is on.
  shots_per_ticket: { dflt: 2, min: 1, max: 4 },
  // An issue is HIGH once this many different people filed on it within the last high_days days.
  high_reporters: { dflt: 3, min: 2, max: 20 }, high_days: { dflt: 30, min: 1, max: 365 },
};

/** A destination's read settings as the window edits them (v12.30): the mode ("" = not read), the
 *  project by name, the user IDs as typed, and the limits. */
function depConnReadDraft(r) {
  const R = DEP_CONN_READ;
  // An issue desk's own four numbers ride along in every draft, so choosing the mode starts from its defaults.
  const desk = (x) => ({
    daily_files: x && x.mode === "issues" && Number.isFinite(x.daily_files) ? x.daily_files : R.daily_files.issues,
    per_author_day: x && Number.isFinite(x.per_author_day) ? x.per_author_day : R.per_author_day.dflt,
    follow_ups: x && Number.isFinite(x.follow_ups) ? x.follow_ups : R.follow_ups.dflt,
    min_account_days: x && Number.isFinite(x.min_account_days) ? x.min_account_days : R.min_account_days.dflt,
    screenshots: !!(x && x.screenshots === true),
    shots_per_ticket: x && Number.isFinite(x.shots_per_ticket) ? x.shots_per_ticket : R.shots_per_ticket.dflt,
    high_reporters: x && Number.isFinite(x.high_reporters) ? x.high_reporters : R.high_reporters.dflt,
    high_days: x && Number.isFinite(x.high_days) ? x.high_days : R.high_days.dflt,
    questions_to: x && typeof x.questions_to === "string" ? x.questions_to : "",
  });
  if (!r || !r.mode) return { mode: "", project: "", allow: "", per_author_hour: 0, reply_daily_cap: R.reply_daily_cap.dflt, queue_max: R.queue_max.dflt, answer_max: R.answer_max.dflt, private: false, members: [], may: "", answers_auto: false, ...desk(null) };
  // v12.34: and whether a support channel is answered in private. v12.44: a hall's Props, who may command it, and whether
  // PROMPIT's answers go without approval.
  return {
    mode: r.mode, project: r.project || "", allow: (r.allow_from || []).join(" "), per_author_hour: r.per_author_hour, reply_daily_cap: r.reply_daily_cap, queue_max: r.queue_max, answer_max: r.answer_max, private: !!r.private,
    members: (r.members || []).map((m) => ({ project: m.project || "", address: m.address || "", role: m.role || "" })),
    may: (r.may_command || []).join(" "), answers_auto: !!r.answers_auto, ...desk(r),
  };
}

/** v12.44: an address for a Prop new in a hall, from its folder's name: lower case, letters, digits, - and _, up to 32, and
 *  not one the hall already uses. The operator may change it. */
function depHallAddress(name, members) {
  const base = String(name || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 28).replace(/[-_]+$/, "") || "prop";
  const used = new Set(members.map((m) => m.address));
  let a = base, n = 2;
  while (used.has(a)) a = base + "-" + n++;
  return a;
}

/** v12.44: a hall's settings as a string to compare: its Props (project, address, role), the default, who may command it,
 *  and the answers rule. Pure. */
function depHallSig(r, draft) {
  const ms = (r.members || []).map((m) => [m.project || "", m.address || "", m.role || ""].join(":")).join(",");
  const may = (draft ? depConnIds(r.may) : (r.may_command || [])).slice().sort().join(",");
  return [ms, may, (draft ? r.answers_auto : !!r.answers_auto) ? "auto" : "ask"].join(";");
}

/** The Discord user IDs typed in Who may write, in order, without repeats. */
function depConnIds(text) {
  return [...new Set(String(text || "").split(/[\s,]+/).filter(Boolean))];
}

/** One destination as a string to compare (v12.30): its kind, its channel, its read. `draft` says
 *  which shape it is in. Pure. */
function depConnSig(x, draft) {
  const bot = x.kind === "bot";
  if (!bot) return "webhook";
  const r = draft ? (x.read && x.read.mode ? x.read : null) : x.read;
  if (!r) return "bot|" + String(x.channel || "").trim();
  const ids = draft ? depConnIds(r.allow) : (r.allow_from || []);
  const R = DEP_CONN_READ;
  const pah = Number(r.per_author_hour) || R.per_author_hour[r.mode] || 0;
  // v12.34: answered in private is part of a support channel's settings.
  const lim = r.mode === "support" ? [pah, Number(r.reply_daily_cap) || R.reply_daily_cap.dflt, Number(r.queue_max) || R.queue_max.dflt, Number(r.answer_max) || R.answer_max.dflt, r.private ? "private" : "public"].join(",")
    // An issue desk's limits are part of its settings.
    : r.mode === "issues" ? [r.daily_files, r.per_author_day, r.follow_ups, r.min_account_days, Number(r.reply_daily_cap) || R.reply_daily_cap.dflt, r.screenshots ? "shots" : "names", r.shots_per_ticket, r.high_reporters, r.high_days, String(r.questions_to || "").trim(), r.private ? "private" : "public"].join(",")
    : String(pah);
  // v12.44: a hall's Props and its command settings are part of it too.
  return ["bot", String(x.channel || "").trim(), r.mode, r.project || "", r.mode === "butler" || r.mode === "hall" ? ids.slice().sort().join(",") : "", lim, r.mode === "hall" ? depHallSig(r, draft) : ""].join("|");
}

/** Whether saved settings still wait to reach an installed courier (v12.29): its run line is still
 *  the one it shipped with, while what is saved needs PROMPIT's (Discord on with a destination; with
 *  none, the shipped line is already right). A line edited by hand, or none at all, is not something
 *  Save & apply can change, so it is not offered as pending for ever; the window says so instead. */
function depConnNeedsApply(d, enabled) {
  return !!d.courier.installed && d.courier.line === "shipped" && !!enabled && d.connectors.discord.destinations.length > 0;
}

/** v12.75: RESET, in each connector's own window (the operator, 27 October 2026: "a way for me to cleanly and properly undo
 *  or reset connectors so I can properly start the setup from scratch"). Asked first, in red. PROMPIT switches it off,
 *  clears its settings and moves what was waiting aside; the courier forgets its side on its next pass. `done` puts the
 *  window's notes up and draws it again; it is told whether the courier must be restarted. Text and elements only. */
let depResetting = "";
function depResetButton(c, label, d, mk, busy, done) {
  const b = mk("button", "cw-reset", depResetting === c ? "Resetting…" : "Reset");
  b.type = "button";
  b.title = "Start " + label + " again from the first step: switched off, its settings cleared, its secret back to the PASTE- text";
  b.disabled = !!depResetting || busy;
  b.onclick = () => depConnReset(c, label, done).catch(oops);
  const waiting = d && d.courier && Array.isArray(d.courier.resets_waiting) && d.courier.resets_waiting.includes(c);
  if (waiting) b.title = "A reset is waiting for the courier, which takes it on its next pass. " + b.title;
  return b;
}
async function depConnReset(c, label, done) {
  if (depResetting) return;
  const ok = await prompitConfirm("Reset " + label + "?",
    label + " is switched off and its settings here are cleared, so this window opens as on the first day. Messages still waiting, and PROMPIT's record of what it handled for " + label +
    ", are moved into a dated folder beside PROMPIT, never deleted; messages already handled stay in each Prop's inbox, under settled. The courier forgets what it kept for " + label + " and puts its " +
    (c === "email" ? "app password" : c === "telegram" || c === "slack" ? "bot token" : "bot token and webhook addresses") + " in courier.json back to the PASTE- text, so you enter " + (c === "discord" ? "them" : "it") + " again." +
    (c === "telegram" ? " Do this before you change to another bot." : c === "slack" ? " Do this before you change to another workspace or app." : c === "email" ? " Do this before you change to another Gmail account." : ""),
    "Reset " + label);
  if (!ok) return;
  depResetting = c;
  await done([], false, false);
  let res = null, err = "";
  try { res = await post("/api/deploy/connectors/reset", { connector: c }); } catch (e) { err = e && e.message ? e.message : "PROMPIT did not answer."; }
  depResetting = "";
  if (!res || !res.ok) { await done(["Not reset: " + (err || (res && res.data && res.data.error) || "the reset was refused.")], true, false); return; }
  const r = res.data, notes = [];
  notes.push(label + " is reset and switched off." + (r.moved ? " " + r.moved + " waiting file" + (r.moved === 1 ? " was" : "s were") + " moved to " + r.dest + "." : " Nothing was waiting.") +
    (r.left ? " " + r.left + " could not be moved and stay where they were." : ""));
  if (!r.installed) notes.push("The courier is not set up, so it had nothing of its own to forget.");
  else if (!r.asked) notes.push("The courier could not be asked to forget its side: its folder could not be written. Press Reset again once it can.");
  else if (r.courier_current === false) notes.push("The courier running now is older than this PROMPIT and does not know the request yet: press Courier in DEPLOY, then update code, then restart it. It forgets its side then.");
  else notes.push("The courier forgets its side and puts the PASTE- text back on its next pass, within a minute. Then set " + label + " up again from the first step.");
  if (r.line_refused) notes.push((r.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT left it alone, and " + label + "'s host may still be on it. It reads: " + r.line_refused.current);
  await done(notes, false, !!r.restart_needed);
}

/** After a reset, in the window it was pressed in (no notes: it has just been pressed, and says Resetting…): the unsaved
 *  draft dropped (the settings it was made from are gone), the notes shown, DEPLOY read again, and the courier restarted
 *  when its permission line changed, as a save does. */
async function depAfterReset(c, notes, bad, restart) {
  const W = c === "discord" ? { open: () => depConnOpen, set: (x) => { depConnDraft = null; depConnSavedAt = 0; depConnResult = x; depConnScrollTop = true; }, redraw: depConnRedraw }
    : c === "telegram" ? { open: () => depTgOpen, set: (x) => { depTgDraft = null; depTgSavedAt = 0; depTgResult = x; depTgScrollTop = true; }, redraw: depTgRedraw }
    : c === "slack" ? { open: () => depSlOpen, set: (x) => { depSlDraft = null; depSlSavedAt = 0; depSlResult = x; depSlScrollTop = true; }, redraw: depSlRedraw }
    : { open: () => depEmOpen, set: (x) => { depEmDraft = null; depEmSavedAt = 0; depEmResult = x; depEmScrollTop = true; }, redraw: depEmRedraw };
  if (!notes.length) { W.redraw(); return; }
  if (W.open()) W.set({ bad, notes });
  await loadDeploy().catch(() => {});
  W.redraw();
  if (!restart) return;
  const rr = await depCourierRestart();
  if (W.open()) W.set({ bad: bad || !rr.ok, notes: notes.concat(["The courier's permission line changed. " + rr.text]) });
  await loadDeploy().catch(() => {});
  W.redraw();
}

/** The window's footer (v12.29): where the form stands, Discard, and the one Save & apply, which
 *  shows how many changes it will save, then Saving…, then Saved. */
function depConnFoot(d, draft, NAME, mk) {
  const foot = $("conn-modal-foot");
  if (!foot) return;
  foot.textContent = "";
  const n = depConnChanges(d, draft);
  // Saved but never applied to an installed courier (saved before it was set up, say) still needs
  // the press (depConnNeedsApply).
  const pending = n > 0 || depConnNeedsApply(d, draft.enabled);
  const state = mk("span", "cw-state");
  if (pending && !depConnSaving) state.appendChild(mk("span", "cw-dot"));
  const at = depConnSavedAt ? new Date(depConnSavedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  state.appendChild(document.createTextNode(depConnSaving ? "Saving…" : n ? n + (n === 1 ? " change" : " changes") + " not saved"
    : pending ? "Saved, not yet applied to the courier" : at ? "Saved at " + at : "Nothing to save"));
  foot.appendChild(state);
  foot.appendChild(depResetButton("discord", "Discord", d, mk, depConnSaving, (notes, bad, restart) => depAfterReset("discord", notes, bad, restart)));
  foot.appendChild(mk("span", "grow"));
  const discard = mk("button", "cw-discard", "Discard");
  discard.type = "button";
  discard.title = "Undo unsaved edits in this window and restore the last saved settings";
  discard.disabled = !n || depConnSaving;
  discard.onclick = () => { depConnDraft = null; depConnResult = null; depConnRedraw(); };
  foot.appendChild(discard);
  const save = mk("button", "cw-save" + (depConnSaving ? " saving" : pending ? (n ? " has-n" : "") : " saved"));
  save.type = "button";
  save.title = "Save these Discord settings and update the courier configuration";
  if (depConnSaving) save.appendChild(document.createTextNode("Saving…"));
  else if (pending) { save.appendChild(document.createTextNode("Save & apply")); if (n) save.appendChild(mk("span", "cw-n", String(n))); }
  // "✓ Saved" only once something was saved: on a first visit nothing has been, so it says what it
  // would do, greyed.
  else save.appendChild(document.createTextNode(depConnSavedAt || d.courier.line === "generated" ? "✓ Saved" : "Save & apply"));
  save.disabled = depConnSaving || !pending;
  save.onclick = () => depConnSave(draft, NAME).catch(oops);
  foot.appendChild(save);
}

/** A destination's own fields in the window (v12.30): webhook or bot, the channel ID, whether the
 *  courier reads the channel, and for a read where its messages go and who may write, or the support
 *  limits. v12.34: each on a row of its own with its label, and where a value is copied from in Discord
 *  said under it (the operator, 3 October 2026: "IDs, tokens, etc are confusing. No label which is
 *  which"). Text and elements only. `repaint` draws the form again (a field comes or goes), `refresh`
 *  the steps and the footer, `projects` the grid (the project a channel is read into is held ticked). */
function depConnDestExtra(x, i, mk, draft, d, repaint, refresh, projects) {
  const outer = mk("div", "cw-destx");
  const label = x.name || "destination " + (i + 1);
  // A control drawn again keeps the keyboard, as the window's own redraw does (data-cw).
  const again = (key) => {
    repaint();
    const back = typeof document !== "undefined" && document.querySelector ? document.querySelector("[data-cw=\"" + key + "\"]") : null;
    if (back && back.focus) back.focus();
  };
  const sel = (cls, opts, value, aria, key) => {
    const el = mk("select", "inp " + cls);
    for (const [v, t] of opts) { const o = mk("option", "", t); o.value = v; el.appendChild(o); }
    el.value = value;
    el.setAttribute("aria-label", aria);
    el.setAttribute("data-cw", key);
    return el;
  };
  const row = (text, el, hint) => {
    const l = mk("label", "cw-rl");
    const lab = mk("span", "cw-rlab", text);
    if (hint) lab.appendChild(cwHelp(mk, Array.isArray(hint) ? hint : [hint], text));
    l.appendChild(lab);
    l.appendChild(el);
    return l;
  };
  const kind = sel("cw-kind", [["webhook", "Webhook: posts only"], ["bot", "Bot: posts and reads"]], x.kind, "How " + label + " reaches its channel", "kind-" + x.id);
  kind.title = "Choose Webhook for one-way posting, or Bot for two-way reading and posting";
  kind.onchange = () => { x.kind = kind.value === "bot" ? "bot" : "webhook"; again("kind-" + x.id); };
  outer.appendChild(row("Connects with", kind, [
    "Webhook: one-way posting only. Good for status notes and alerts to a channel.",
    "Bot: two-way reading and posting. Required for Issue reports, Support questions, or instructing Props from Discord.",
  ]));
  if (x.kind !== "bot") return outer;
  const ch = mk("input", "inp cw-chan");
  ch.value = x.channel || "";
  ch.placeholder = "17 to 20 digits";
  ch.inputMode = "numeric";
  ch.title = "Discord channel ID (right-click the channel in Discord and choose Copy Channel ID)";
  ch.setAttribute("aria-label", "Channel ID of " + label);
  ch.setAttribute("data-cw", "chan-" + x.id);
  ch.oninput = () => { x.channel = ch.value.trim(); refresh(); };
  outer.appendChild(row("Channel ID", ch, "In Discord, right-click the channel and choose Copy Channel ID. This ID is not a secret."));
  const rd = sel("cw-read", [["", "Posting only"], ["butler", "One Prop's tasks"], ["hall", "Several Props (a hall)"], ["support", "Support questions"], ["issues", "Issue reports"]], x.read.mode, "What happens to messages in " + label, "read-" + x.id);
  rd.title = "Choose what incoming messages in this Discord channel should do";
  rd.onchange = () => {
    const was = x.read.mode, R = DEP_CONN_READ.per_author_hour;
    x.read.mode = rd.value;
    // "Answer in private" and "Take tickets in private" are each off until ticked in their own mode: a tick never follows a
    // change of mode.
    if (x.read.mode !== was) x.read.private = false;
    // A limit left at the old mode's default follows the new mode's.
    if (!x.read.per_author_hour || x.read.per_author_hour === R[was]) x.read.per_author_hour = R[x.read.mode] || 0;
    again("read-" + x.id);
  };
  const modeOverview = [
    "Posting only: bot posts approved Prop replies here and never reads incoming messages.",
    "One Prop's tasks: only listed Discord users can message and instruct one Prop here.",
    "Several Props (a hall): one shared channel where listed users address multiple Props using @name.",
    "Support questions: anyone in the channel can ask questions; the Prop answers strictly from support/.",
    "Issue reports: anyone in the channel can file bug tickets (no user ID list needed); the Prop sorts and compiles recurring bugs into a digest folder for your coding agent.",
  ];
  const rdRow = row("This channel is for", rd);
  outer.appendChild(rdRow);
  // v12.46: what each mode does rides a ? beside "This channel is for", leading with the selected mode when one is picked.
  const modeHelp = (t) => rdRow.children[0].appendChild(cwHelp(mk, t ? [t, ...modeOverview] : modeOverview, "What each channel mode does"));
  if (!x.read.mode) { modeHelp(""); return outer; }
  // v12.44: a hall reaches several Props, each by its @address; one of them gets the messages that name nobody.
  if (x.read.mode === "hall") { outer.appendChild(depHallBox(x, label, mk, draft, d, again, refresh, projects, sel, row, modeHelp)); return outer; }
  const box = mk("div", "cw-readbox");
  const proj = sel("cw-rproj", [["", "choose a project"], ...d.projects.map((pr) => [pr.name, pr.name])], x.read.project, "The project " + label + "'s messages go to", "rproj-" + x.id);
  proj.onchange = () => {
    x.read.project = proj.value;
    if (proj.value) { const g = draft.grants[proj.value] || (draft.grants[proj.value] = []); if (!g.includes(x.id)) g.push(x.id); }
    projects();
    refresh();
  };
  const projLabel = x.read.mode === "issues" || x.read.mode === "support" ? "Handled by project" : "Messages go to";
  const projHint = x.read.mode === "issues"
    ? ["Chooses which project's Prop sorts incoming tickets and displays the ISSUES tab.", "Nothing from Discord is saved inside this project folder: ticket text stays beside PROMPIT (.prompit_loop/), and screenshots/digests stay beside the courier."]
    : x.read.mode === "support"
      ? ["Chooses which project's Prop answers support questions using its support/ folder and displays the SUPPORT tab."]
      : ["Messages from allowed users land in this project's inbox/discord/ folder and automatically queue a Prop task."];
  box.appendChild(row(projLabel, proj, projHint));
  if (x.read.mode === "butler") {
    const ids = mk("input", "inp cw-ids");
    ids.value = x.read.allow;
    ids.placeholder = "user IDs, separated by spaces";
    ids.setAttribute("aria-label", "Who may write in " + label);
    ids.setAttribute("data-cw", "ids-" + x.id);
    ids.oninput = () => { x.read.allow = ids.value; refresh(); };
    box.appendChild(row("Who may write", ids, "Discord user IDs of people allowed to message this Prop. In Discord, right-click a name and choose Copy User ID. Not a secret."));
    modeHelp("Only messages from the listed users reach your Prop (saved into the project's inbox/discord/ folder). PROMPIT automatically queues a task whenever new messages arrive, with no file watcher needed. The Prop treats these messages as instructions, and replies wait in OUTBOX unless you turned approval off for a channel marked Mine. Messages from everyone else are ignored.");
  } else if (x.read.mode === "issues") {
    // An issue desk: anyone files, the courier enforces the limits, PROMPIT keeps the tickets beside its server.
    modeHelp("Lets anyone in the channel file a bug report or issue ticket within the daily limits below (no user ID list needed), and add details by replying to their ticket. PROMPIT stores tickets beside its server (never inside the project) and lists them under ISSUES on the Prop desk. The Prop reads one person's tickets at a time with no tools to label them, while PROMPIT's code groups and ranks them into issues. No model ever sees attached pictures.");
    // Crisp 2-sentence public intake warning stays visible; auto-reply details ride a ?.
    const warn = mk("div", "cw-warnline");
    warn.appendChild(document.createTextNode("Anyone in this channel can file tickets (no user ID list needed). Fixed receipts, status notes, and marked-fixed posts go out without your approval (none repeats user text); turning this on is recorded and alerts your phone. "));
    warn.appendChild(cwHelp(mk, [
      "PROMPIT only posts fixed-word templates containing ticket or issue numbers — never model-generated prose or what a user wrote:",
      "Receipt: \"PROMPIT: ticket T-12 received.\"",
      "Status notes: needs more detail, matches known issue I-4, matches issue I-4 fixed in version X, or redirects a question to your questions channel.",
      "Fixed post: posted once when you press Mark fixed in ISSUES.",
    ], "What PROMPIT posts automatically"));
    box.appendChild(warn);
    // Take tickets in private: off until ticked, drawn as a support channel's "Answer in private".
    const pl = mk("label", "cw-rl cw-private");
    const pc = mk("input");
    pc.type = "checkbox";
    pc.checked = !!x.read.private;
    pc.setAttribute("aria-label", "Take tickets in " + label + " in private");
    pc.setAttribute("data-cw", "private-" + x.id);
    pc.onchange = () => { x.read.private = pc.checked; refresh(); };
    pl.appendChild(pc);
    const plab = mk("span", "cw-plab", "Take tickets in private (direct messages)");
    plab.appendChild(cwHelp(mk, ["Each ticket is taken down from the channel and continued in a private conversation with the person who filed it; what they add there is read too. The bot needs Manage Messages in this channel. Someone who does not accept direct messages is told so in the channel, once a day, without their ticket."], "What this does"));
    pl.appendChild(plab);
    box.appendChild(pl);

    const R = DEP_CONN_READ;
    // Screenshots: off until ticked. Concise warning and max count show cleanly when checked (and full explainer rides ?).
    const sl = mk("label", "cw-rl cw-private");
    const sc = mk("input");
    sc.type = "checkbox";
    sc.checked = !!x.read.screenshots;
    sc.title = "Download PNG, JPEG, GIF, or WebP screenshots attached to accepted tickets (stored beside the courier, never inside your project)";
    sc.setAttribute("aria-label", "Screenshots from " + label);
    sc.setAttribute("data-cw", "screenshots-" + x.id);
    sc.onchange = () => { x.read.screenshots = sc.checked; again("screenshots-" + x.id); };
    sl.appendChild(sc);
    const spl = mk("span", "cw-plab", "Allow ticket screenshots");
    spl.appendChild(cwHelp(mk, [
      "Downloads PNG, JPEG, GIF, and WebP images attached to accepted tickets into the courier's issues-evidence/ folder (never inside your project).",
      "PROMPIT verifies file type bytes, 4 MB max size, and pixel dimensions. Your local Prop never sees images; up to 4 per priority issue are copied into issues-digest/<desk>/evidence/ for your coding agent.",
      "Turning this on for the first time alerts your phone and restarts the courier once to allow cdn.discordapp.com.",
    ], "About ticket screenshots"));
    sl.appendChild(spl);
    box.appendChild(sl);
    if (x.read.screenshots) {
      box.appendChild(mk("div", "cw-warnline", "Anyone in this channel can attach images. PROMPIT checks what kind of file a picture is, not what it shows, so a public channel can receive abusive pictures; they stay beside the courier until deleted in ISSUES. Turning this on is recorded and alerts your phone."));
      const sg = mk("div", "cw-limits");
      const sb = R.shots_per_ticket;
      const sv = mk("input", "inp cw-num");
      sv.type = "number";
      sv.min = String(sb.min);
      sv.max = String(sb.max);
      sv.value = String(Number.isFinite(x.read.shots_per_ticket) ? x.read.shots_per_ticket : sb.dflt);
      sv.setAttribute("aria-label", "Pictures per ticket (" + label + ")");
      sv.setAttribute("data-cw", "shots_per_ticket-" + x.id);
      sv.oninput = () => { const n = Math.floor(Number(sv.value)); x.read.shots_per_ticket = sv.value.trim() === "" || !Number.isFinite(n) ? sb.dflt : Math.min(sb.max, Math.max(sb.min, n)); refresh(); };
      sg.appendChild(row("Max screenshots per ticket", sv, "Total images kept across a ticket and all of its follow-up replies combined (1 to 4)."));
      box.appendChild(sg);
    }

    // Collapsible Limits & anti-spam (safe defaults folded; names non-default testing override on its header).
    const fold = mk("div", "cw-fold");
    const open = !!x.read._limitsOpen;
    const perVal = Number.isFinite(x.read.per_author_day) ? x.read.per_author_day : R.per_author_day.dflt;
    const dayVal = Number.isFinite(x.read.daily_files) ? x.read.daily_files : R.daily_files.issues;
    const hiVal = Number.isFinite(x.read.high_reporters) ? x.read.high_reporters : R.high_reporters.dflt;
    const hiDays = Number.isFinite(x.read.high_days) ? x.read.high_days : R.high_days.dflt;
    const ageVal = Number.isFinite(x.read.min_account_days) ? x.read.min_account_days : R.min_account_days.dflt;
    const fh = mk("button", "cw-fold-hd");
    fh.type = "button";
    fh.title = open ? "Hide ticket limits and anti-spam settings" : "Show ticket limits, testing override (0 = no per-person limit), and anti-spam settings";
    fh.setAttribute("aria-expanded", open ? "true" : "false");
    fh.setAttribute("data-cw", "limits-fold-" + x.id);
    fh.appendChild(mk("span", "", (open ? "▾ " : "▸ ") + "Limits & anti-spam"));
    fh.appendChild(sepText(mk("span", "cw-fold-sum"), [
      perVal === 0 ? "per-person: OFF (testing)" : perVal + "/person/day",
      dayVal + "/day cap",
      "priority: " + hiVal + " people / " + hiDays + "d",
      ageVal === 0 ? "any account age" : "age >= " + ageVal + "d",
    ]));
    fh.onclick = () => { x.read._limitsOpen = !open; again("limits-fold-" + x.id); };
    fold.appendChild(fh);

    const fb = mk("div", "cw-fold-body" + (open ? "" : " hidden"));
    const grid = mk("div", "cw-limits");
    // 0 is a real value for per_author_day (off for testing), follow_ups (none), and min_account_days (no floor).
    const num = (key, text, b, dflt, hint) => {
      const v = mk("input", "inp cw-num");
      v.type = "number";
      v.min = String(b.min);
      v.max = String(b.max);
      v.value = String(Number.isFinite(x.read[key]) ? x.read[key] : dflt);
      v.setAttribute("aria-label", text + " (" + label + ")");
      v.setAttribute("data-cw", key + "-" + x.id);
      v.oninput = () => { const n = Math.floor(Number(v.value)); x.read[key] = v.value.trim() === "" || !Number.isFinite(n) ? dflt : Math.min(b.max, Math.max(b.min, n)); refresh(); };
      grid.appendChild(row(text, v, hint));
    };
    num("per_author_day", "Max tickets per person / day", R.per_author_day, R.per_author_day.dflt, [
      "How many new tickets one Discord user can file in a rolling 24-hour window (default: 1, max: 5).",
      "Set to 0 to turn off the per-person limit while testing. The channel daily cap and queue limit still apply, turning it off alerts your phone, and ISSUES shows a TESTING notice until you set it back to 1–5.",
    ]);
    num("follow_ups", "Follow-up replies per ticket", R.follow_ups, R.follow_ups.dflt, "How many times the author can reply to their own ticket within 24 hours to add details or screenshots (0 = disabled).");
    num("min_account_days", "Min Discord account age (days)", R.min_account_days, R.min_account_days.dflt, "Blocks brand-new throwaway accounts from filing tickets (0 = allow any account age).");
    num("daily_files", "Channel daily ticket cap", R.daily_files, R.daily_files.issues, "Maximum total tickets accepted from everyone in this channel per day. Extra messages wait until tomorrow.");
    num("reply_daily_cap", "Auto-replies cap / day", R.reply_daily_cap, R.reply_daily_cap.dflt, "Maximum automatic receipts and status notes the bot can post in this channel per day.");
    num("high_reporters", "Reporters needed for priority", R.high_reporters, R.high_reporters.dflt, "How many different Discord users must report the same bug within the recurrence window before it automatically enters Ready for agent (DIGEST.md).");
    num("high_days", "Recurrence window (days)", R.high_days, R.high_days.dflt, "Only distinct reporters within this many days count toward promoting a bug into the priority digest.");
    fb.appendChild(grid);
    // Where a question ticket's fixed note points (a channel ID; empty = it points nowhere). Checked by the server and the
    // courier: a note naming any other channel is not posted.
    const qv = mk("input", "inp cw-chan");
    qv.type = "text";
    qv.inputMode = "numeric";
    qv.maxLength = 20;
    qv.placeholder = "a channel ID, or empty";
    qv.value = x.read.questions_to || "";
    qv.setAttribute("aria-label", "Channel for questions (" + label + ")");
    qv.setAttribute("data-cw", "questions_to-" + x.id);
    qv.oninput = () => { x.read.questions_to = qv.value; refresh(); };
    fb.appendChild(row("Redirect questions to channel", qv, "When a ticket looks like a general question rather than a bug, PROMPIT posts a fixed note pointing the user to this channel. In Discord, right-click the channel and choose Copy Channel ID. Leave blank to skip."));
    fold.appendChild(fb);
    box.appendChild(fold);
  } else {
    modeHelp("Anyone in the channel can ask a question. Answers grounded in the project's support/ files are sent automatically within these limits; anything else is sent to you under PROPS > SUPPORT, and the user is told a person will follow up.");
    // v12.46: a WARNING stays a visible line; only what the mode does moved into its ?.
    box.appendChild(mk("div", "cw-sub", "Anything in support/ may be quoted to a customer: put only public material there."));
    // v12.34: answered in private (the operator's choice A, 3 October 2026).
    const pl = mk("label", "cw-rl cw-private");
    const pc = mk("input");
    pc.type = "checkbox";
    pc.checked = !!x.read.private;
    pc.setAttribute("aria-label", "Answer " + label + " in private");
    pc.setAttribute("data-cw", "private-" + x.id);
    pc.onchange = () => { x.read.private = pc.checked; refresh(); };
    pl.appendChild(pc);
    const plab = mk("span", "cw-plab", "Answer in private (direct messages)");
    plab.appendChild(cwHelp(mk, ["Removes each question from the public channel and answers the person in a direct message, where follow-up messages are read too. Requires the Manage Messages permission for the bot in this channel. Users with direct messages disabled are notified once a day in the channel without repeating their question."], "What this does"));
    pl.appendChild(plab);
    box.appendChild(pl);
    const R = DEP_CONN_READ;
    const fold = mk("div", "cw-fold");
    const open = !!x.read._limitsOpen;
    const fh = mk("button", "cw-fold-hd");
    fh.type = "button";
    fh.title = open ? "Hide support limits and answer size" : "Show support rate limits, queue size, and answer length";
    fh.setAttribute("aria-expanded", open ? "true" : "false");
    fh.setAttribute("data-cw", "limits-fold-" + x.id);
    fh.appendChild(mk("span", "", (open ? "▾ " : "▸ ") + "Limits & answer size"));
    fh.appendChild(sepText(mk("span", "cw-fold-sum"), [
      (x.read.per_author_hour || R.per_author_hour.support) + "/person/hr",
      (x.read.reply_daily_cap || R.reply_daily_cap.dflt) + " replies/day",
      (x.read.queue_max || R.queue_max.dflt) + " queue",
      (x.read.answer_max || R.answer_max.dflt) + " chars",
    ]));
    fh.onclick = () => { x.read._limitsOpen = !open; again("limits-fold-" + x.id); };
    fold.appendChild(fh);

    const fb = mk("div", "cw-fold-body" + (open ? "" : " hidden"));
    const grid = mk("div", "cw-limits");
    const num = (key, text, b, dflt, hint) => {
      const v = mk("input", "inp cw-num");
      v.type = "number";
      v.min = String(b.min);
      v.max = String(b.max);
      v.value = String(x.read[key] || dflt);
      v.setAttribute("aria-label", text + " (" + label + ")");
      v.setAttribute("data-cw", key + "-" + x.id);
      // The server keeps a whole number in these bounds; the count of changes reads the same number.
      v.oninput = () => { x.read[key] = Math.min(b.max, Math.max(b.min, Math.floor(Number(v.value)) || b.min)); refresh(); };
      grid.appendChild(row(text, v, hint));
    };
    num("per_author_hour", "Questions per person / hour", R.per_author_hour, R.per_author_hour.support, "Maximum questions one Discord user can ask per hour.");
    num("reply_daily_cap", "Auto-replies cap / day", R.reply_daily_cap, R.reply_daily_cap.dflt, "Maximum automatic answers posted per day across the channel.");
    num("queue_max", "Max queued questions", R.queue_max, R.queue_max.dflt, "Maximum unanswered questions kept in the queue at once.");
    num("answer_max", "Max answer length (chars)", R.answer_max, R.answer_max.dflt, "Longer drafts wait for your review under SUPPORT > FOR YOU.");
    fb.appendChild(grid);
    fold.appendChild(fb);
    box.appendChild(fold);
  }
  outer.appendChild(box);
  return outer;
}

/** A hall's settings in the DISCORD window (v12.44): its Props, one row each (the project, its @address, a Discord role if
 *  the operator made one, which gets the messages that name nobody), Who may write, May command, and the operator's rule for
 *  PROMPIT's answers. Text and elements only. */
function depHallBox(x, label, mk, draft, d, again, refresh, projects, sel, row, modeHelp) {
  const box = mk("div", "cw-readbox");
  const ms = x.read.members;
  if (!ms.length) ms.push({ project: "", address: "", role: "" });
  const grant = (name) => { if (!name) return; const g = draft.grants[name] || (draft.grants[name] = []); if (!g.includes(x.id)) g.push(x.id); };
  ms.forEach((m, k) => {
    const line = mk("div", "cw-member");
    const mp = sel("cw-mproj", [["", "choose a project"], ...d.projects.map((pr) => [pr.name, pr.name])], m.project, "The project of Prop " + (k + 1) + " in " + label, "mproj-" + x.id + "-" + k);
    mp.onchange = () => {
      m.project = mp.value;
      if (!m.address && mp.value) m.address = depHallAddress(mp.value, ms);
      grant(mp.value);
      if (!ms.some((y) => y.project && y.project === x.read.project)) x.read.project = mp.value;
      projects();
      again("mproj-" + x.id + "-" + k);
    };
    const ad = mk("input", "inp cw-addr");
    ad.value = m.address || "";
    ad.placeholder = "address";
    ad.setAttribute("aria-label", "Address of Prop " + (k + 1) + " in " + label + ", typed after @");
    ad.setAttribute("data-cw", "maddr-" + x.id + "-" + k);
    ad.oninput = () => { m.address = ad.value.trim().toLowerCase(); refresh(); };
    const rl = mk("input", "inp cw-role");
    rl.value = m.role || "";
    rl.placeholder = "role ID (optional)";
    rl.inputMode = "numeric";
    rl.setAttribute("aria-label", "Discord role of Prop " + (k + 1) + " in " + label + " (optional)");
    rl.setAttribute("data-cw", "mrole-" + x.id + "-" + k);
    rl.oninput = () => { m.role = rl.value.trim(); refresh(); };
    const dl = mk("label", "cw-dflt");
    const df = mk("input");
    df.type = "radio";
    df.name = "hall-default-" + x.id;
    df.checked = !!m.project && x.read.project === m.project;
    df.disabled = !m.project;
    df.setAttribute("aria-label", "Prop " + (k + 1) + " gets the messages that name nobody");
    df.onchange = () => { x.read.project = m.project; refresh(); };
    dl.appendChild(df);
    dl.appendChild(mk("span", "", "default"));
    const rm = depIconBtn(mk, "btl-icon icb", "cross", "Remove Prop " + (k + 1) + " from " + label);
    rm.onclick = () => {
      ms.splice(k, 1);
      if (!ms.some((y) => y.project === x.read.project)) x.read.project = ms.length ? ms[0].project : "";
      projects();
      again("hall-add-" + x.id);
    };
    line.appendChild(mp);
    line.appendChild(mk("span", "cw-at", "@"));
    line.appendChild(ad);
    line.appendChild(rl);
    line.appendChild(dl);
    line.appendChild(rm);
    box.appendChild(line);
  });
  if (ms.length < 12) {
    const add = mk("button", "btn sm", "Add a Prop");
    add.type = "button";
    add.setAttribute("data-cw", "hall-add-" + x.id);
    add.onclick = () => { ms.push({ project: "", address: "", role: "" }); again("mproj-" + x.id + "-" + (ms.length - 1)); };
    box.appendChild(add);
  }
  modeHelp("Start your message with @address to direct it to a specific Prop (for example, \"@pip fix the counter\"). Messages without an address go to the Prop you replied to, the one you messaged within the last 30 minutes, or otherwise the default Prop. Unknown addresses prompt a clarification instead of queuing a task. Each Prop prefixes its replies with its address. Role ID is optional: if you create an unassigned mentionable Discord role for a Prop, typing @ in Discord will autocomplete it.");
  const idsIn = (key, value, aria, set) => {
    const el = mk("input", "inp cw-ids");
    el.value = value;
    el.placeholder = "user IDs, separated by spaces";
    el.setAttribute("aria-label", aria);
    el.setAttribute("data-cw", key + "-" + x.id);
    el.oninput = () => { set(el.value); refresh(); };
    return el;
  };
  box.appendChild(row("Who may write", idsIn("ids", x.read.allow, "Who may write in " + label, (v) => { x.read.allow = v; }), "Discord user IDs of people allowed to message Props here. In Discord, right-click a name and choose Copy User ID. Not a secret."));
  box.appendChild(row("May command", idsIn("may", x.read.may, "Who may give commands in " + label, (v) => { x.read.may = v; }), "Which of the listed users may run control commands: /props, /status, /profile <name>, /load <name>, /stop, and /help (or with ! instead of /). Usually only you."));
  const al = mk("label", "cw-rl cw-private");
  const ac = mk("input");
  ac.type = "checkbox";
  ac.checked = !!x.read.answers_auto;
  ac.setAttribute("aria-label", "PROMPIT's answers to commands in " + label + " go without approval");
  ac.setAttribute("data-cw", "answers-" + x.id);
  ac.onchange = () => { x.read.answers_auto = ac.checked; refresh(); };
  al.appendChild(ac);
  const alab = mk("span", "cw-plab", "Answers to commands go without approval");
  alab.appendChild(cwHelp(mk, ["Applies only to PROMPIT's own fixed status replies (never model-generated text, never web links). When off, command replies wait in the default Prop's OUTBOX for your approval."], "What this does"));
  al.appendChild(alab);
  box.appendChild(al);
  return box;
}

/** v12.46: what a field, row or mode of the DISCORD window means rides a ? beside its label, in the app's .hw/.q/.pop
 *  shape, instead of a line under it (the operator: "too many subtexts that are just mere explanations"). Text only, built
 *  with the window's own `mk`. What is STATUS or a WARNING stays a visible line (the approval-OFF text, the secrets paste
 *  instruction, the courier notes); only what a thing is moved here. */
function cwHelp(mk, paras, title) {
  const hw = mk("span", "hw");
  const q = mk("button", "q", "?");
  q.type = "button";
  q.title = title || "What this is";
  q.onclick = (ev) => toggleHelp(ev);
  const pop = mk("span", "pop");
  for (const t of paras) pop.appendChild(mk("p", "", t));
  hw.appendChild(q);
  hw.appendChild(pop);
  return hw;
}

/** The permissions the bot's invite link asks for (26 November 2026), as Discord's permission bits (docs.discord.com,
 *  topics/permissions): View Channels 1024 + Send Messages 2048 + Read Message History 65536, and with Manage Messages 8192
 *  where a support channel answers in private or an issue desk takes tickets in private: the ones "Invite the bot" names,
 *  never more. */
const DEP_CONN_INVITE_PERMS = { base: 68608, manage: 76800 };

/** The link that adds the bot to a server (26 November 2026; Discord's bot authorization flow, docs.discord.com topics/oauth2:
 *  scope=bot overrides the portal's install settings, so the Installation page is not needed), or "" while the Application
 *  ID is not 17 to 20 digits. Built only from those digits and the two fixed numbers above; shown as text for the operator to
 *  copy: PROMPIT opens nothing and contacts nothing. Pure. */
function depConnInviteLink(appId, manage) {
  const id = typeof appId === "string" ? appId.trim() : "";
  if (!/^\d{17,20}$/.test(id)) return "";
  return "https://discord.com/oauth2/authorize?client_id=" + id + "&scope=bot&permissions=" + (manage ? DEP_CONN_INVITE_PERMS.manage : DEP_CONN_INVITE_PERMS.base);
}

/** Whether the copied invite link says "✓ copied" or that the clipboard refused, while the window is open. */
let depConnInviteCopied = "";

/** The four things the window asks for that look alike (v12.34): which is which, and which are secrets. */
const DEP_CONN_WHICH = [
  ["Channel ID", "identifies which Discord channel a bot uses. Not a secret: right-click the channel in Discord and choose Copy Channel ID."],
  ["User ID", "identifies a person allowed to message your Prop. Not a secret: right-click their name in Discord and choose Copy User ID."],
  ["Bot token", "your Discord bot's private password. A secret: stored only in courier.json."],
  ["Webhook address", "a private link that allows posting to one channel. A secret: stored only in courier.json."],
];

/** What the window says under "Messages to this channel wait for my approval" (v12.36), for the
 *  destination `x` of the form. Ticked: what approval means. Unticked: what then happens, and whether the
 *  saved settings and THIS courier agree (its own report, not the form), since a courier on older code
 *  would keep asking. Pure. */
function depConnAutoText(d, x, cap) {
  if (!x.auto) return "Each message the Prop writes to this channel waits in OUTBOX until you approve it. A note to you goes without a tap, up to the daily cap, as always.";
  const lead = "Approval is OFF for this channel. A message the Prop writes to it goes out without you seeing it first: up to " + cap + " a day, 1,900 characters each, and never with a link (that waits for you). Anything already waiting goes out at the courier's next check.";
  const sv = ((d.connectors && d.connectors.discord && d.connectors.discord.destinations) || []).find((y) => y.name === x.name);
  const cs = ((((d.courier || {}).status || {}).discord || {}).destinations || []).find((y) => y.name === x.name);
  let say;
  if (!sv || !sv.auto_send) say = "Not saved yet: press Save & apply.";
  else if (cs && cs.auto_send === true) say = "The courier confirms it: it sends these without asking.";
  else if (!(d.courier && d.courier.installed)) say = "The courier is not set up yet, so nothing is sent.";
  else say = "The courier has not confirmed it yet. If it runs older code it still waits for approval: press Courier in DEPLOY, then update code.";
  return lead + " " + say;
}

function depConnEditor(d, mk, act) {
  const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
  // v12.28: one draft while the window is open, so a redraw behind it keeps what was typed. v12.29:
  // each row has its own number, and a project's ticks name rows, not nicknames (depConnRowId).
  const draft = depConnDraft || (depConnDraft = (() => {
    // v12.30: each row also has its kind, its channel ID and what is read from it.
    // v12.36: and `auto`, approval switched off for the destination marked as the operator's.
    const dests = d.connectors.discord.destinations.map((x) => ({ id: ++depConnRowId, name: x.name, mine: x.mine, auto: !!(x.mine && x.auto_send), kind: x.kind === "bot" ? "bot" : "webhook", channel: x.channel || "", read: depConnReadDraft(x.read) }));
    const idOf = (n) => { const x = dests.find((y) => y.name === n); return x ? x.id : 0; };
    return {
      enabled: d.connectors.discord.enabled,
      dests,
      cap: d.connectors.discord.mine_daily_cap,
      // 26 November 2026: the app's Application ID, for the invite link. Not a secret.
      app_id: d.connectors.discord.app_id || "",
      // v12.53: images in and out, off until ticked.
      images: !!d.connectors.discord.images,
      // v12.70: receipts and status lines, off until ticked.
      progress: !!d.connectors.discord.progress,
      // v12.85: one video out with a message, which goes the way the message goes; off until ticked.
      videos: !!d.connectors.discord.videos,
      // Files out: one text file or locked page with a message; off until ticked.
      files: !!d.connectors.discord.files,
      grants: Object.fromEntries(d.projects.map((p) => [p.name, p.allowed.map(idOf).filter((id) => id)])),
    };
  })());
  // v12.29 (the operator, 2 October 2026): one form and one Save & apply, the steps ticking as the
  // form is filled in, an explainer for each, grey with green only for what is done, on or saved.
  // Two columns: the steps and the form. A change repaints the steps and the footer only, so the
  // field being typed in keeps its focus and no button is replaced under a click.
  const box = mk("div", "cw");
  const left = mk("div", "cw-steps"), right = mk("div", "cw-form");
  box.appendChild(left);
  box.appendChild(right);
  const GROUPS = [
    { title: "In PROMPIT" },
    { title: "In Discord and courier.json" },
    { title: "Check" },
    { title: "Pick up the issue digest", tag: "optional" },
  ];
  // v12.33: by step name.
  let qButtons = {}, nameEls = {};
  const paintSteps = () => {
    left.textContent = "";
    qButtons = {}; nameEls = {};
    const steps = depConnSteps(d, draft);
    const done = steps.filter((s) => s.ok === true).length;
    const head = mk("div", "cw-steps-head");
    head.appendChild(mk("span", "lbl", "Setup"));
    head.appendChild(mk("span", "cw-count", done + "/" + steps.length));
    left.appendChild(head);
    const bar = mk("div", "cw-bar"), fill = mk("div", "cw-bar-fill");
    fill.style.width = Math.round(done / steps.length * 100) + "%";
    bar.appendChild(fill);
    left.appendChild(bar);
    let list = null, group = -1;
    steps.forEach((s, i) => {
      if (s.group !== group) {
        group = s.group;
        const g = GROUPS[group];
        const gh = mk("div", "cw-grp", g.title);
        if (g.tag) { gh.appendChild(document.createTextNode(" ")); gh.appendChild(mk("span", "cw-grp-tag", g.tag)); }
        left.appendChild(gh);
        list = mk("ol", "cw-list");
        left.appendChild(list);
      }
      const li = mk("li", "cw-step" + (s.ok === true ? " ok" : s.next ? " next" : ""));
      const line = mk("div", "cw-line");
      line.appendChild(mk("span", "cw-mk", s.ok === true ? "✓" : String(i + 1)));
      const name = mk("span", "cw-name", s.title);
      // v12.31: a step's name opens it too, like its ?, so any step can be read again, not only the lit one.
      name.setAttribute("role", "button");
      name.setAttribute("tabindex", "0");
      name.title = "Show how to do this step";
      // A space before the tag, so a screen reader says "Yours marked, optional", not one word.
      if (s.tag) { name.appendChild(document.createTextNode(" ")); name.appendChild(mk("span", "cw-tag", s.tag)); }
      line.appendChild(name);
      // v12.33: by the step's name, not its place: adding a bot row inserts steps, and an opened panel
      // used to jump to another step.
      const key = s.title;
      const open = DEP_CONN_HELP.has(key);
      const q = mk("button", "cw-q" + (open ? " on" : ""), "?");
      q.type = "button";
      q.title = "How to do this step, and what it is for";
      q.setAttribute("aria-label", "How to do \"" + s.title + "\", and what it is for");
      q.setAttribute("aria-expanded", open ? "true" : "false");
      const toggle = (onName) => {
        if (DEP_CONN_HELP.has(key)) DEP_CONN_HELP.delete(key); else DEP_CONN_HELP.add(key);
        paintSteps();
        // Drawn again: the keyboard stays on what was pressed, the name or the ?.
        const again = onName ? nameEls[key] : qButtons[key];
        if (again && again.focus) again.focus();
      };
      q.onclick = () => toggle(false);
      qButtons[key] = q;
      nameEls[key] = name;
      name.setAttribute("aria-expanded", open ? "true" : "false");
      name.onclick = () => toggle(true);
      name.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!e.repeat) toggle(true); } };
      line.appendChild(q);
      li.appendChild(line);
      if (s.next || open) li.appendChild(depGuideDo(depGuideEnding(steps, i)));
      if (open) li.appendChild(mk("div", "cw-help", s.help));
      list.appendChild(li);
    });
  };
  // 26 November 2026: the invite link follows the form too (a support channel answered in private asks for Manage Messages).
  let paintInvite = null;
  const refresh = () => { paintSteps(); depConnFoot(d, draft, NAME, mk); if (paintInvite) paintInvite(); };
  // v12.46: `sub` (one text or several) is what the field means, on a ? beside its label; `keep` is an instruction that stays
  // a visible line under it.
  const field = (label, sub, cls, keep) => {
    const f = mk("div", "cw-field" + (cls ? " " + cls : ""));
    const lab = mk("div", "cw-label", label);
    const subs = Array.isArray(sub) ? sub : sub ? [sub] : [];
    if (subs.length) lab.appendChild(cwHelp(mk, subs, label));
    f.appendChild(lab);
    if (keep) f.appendChild(mk("div", "cw-sub", keep));
    return f;
  };
  // The projects grid, drawn on its own: its columns follow the nicknames while they are typed.
  let projBox = null;
  let heads = [];
  // Parts (sepText): the nickname is the operator's, so only PROMPIT's separator before "mine" is green.
  const headText = (x) => (x.mine ? [x.name, "mine"] : [x.name]);
  const paintProjects = () => {
    if (!projBox) return;
    projBox.textContent = "";
    heads = [];
    const named = draft.dests.filter((x) => NAME.test(x.name));
    if (!d.projects.length) { projBox.appendChild(mk("div", "cw-sub", "No projects in PROMPIT yet.")); return; }
    if (!named.length) { projBox.appendChild(mk("div", "cw-sub", "Add a destination first; its column appears here.")); return; }
    const grid = mk("div", "cw-grid");
    grid.style.gridTemplateColumns = "minmax(120px, 1fr) " + named.map(() => "auto").join(" ");
    grid.appendChild(mk("span", "hd", "project"));
    for (const x of named) { const h = sepText(mk("span", "hd"), headText(x)); heads.push({ x, h, boxes: [] }); grid.appendChild(h); }
    for (const p of d.projects) {
      const n = mk("span", "cw-proj", p.name);
      if (p.refused) { n.title = "Cannot be routed: " + p.refused; n.textContent = p.name + " (cannot be routed)"; }
      grid.appendChild(n);
      for (const hd of heads) {
        const x = hd.x;
        const c = mk("input");
        c.type = "checkbox";
        c.setAttribute("aria-label", p.name + " may use " + x.name);
        hd.boxes.push({ c, p });
        const g = draft.grants[p.name] || (draft.grants[p.name] = []);
        // v12.30: the project a channel's messages go to may answer there; the server grants it, so
        // the box is ticked and held, and says why.
        // v12.44: and every Prop of a hall answers in it.
        const reads = x.kind === "bot" && x.read && x.read.mode && (x.read.project === p.name || (x.read.mode === "hall" && (x.read.members || []).some((m) => m.project === p.name)));
        if (reads && !g.includes(x.id)) g.push(x.id);
        c.checked = g.includes(x.id);
        if (reads) { c.disabled = true; c.title = "Its messages go to this project, so the project may answer there"; }
        c.onchange = () => { const k = g.indexOf(x.id); if (c.checked && k === -1) g.push(x.id); if (!c.checked && k !== -1) g.splice(k, 1); refresh(); };
        grid.appendChild(c);
      }
    }
    projBox.appendChild(grid);
  };
  // A nickname or "mine" changed: the headers and the labels follow, in place.
  const relabel = () => {
    for (const hd of heads) {
      sepText(hd.h, headText(hd.x));
      for (const b of hd.boxes) b.c.setAttribute("aria-label", b.p.name + " may use " + hd.x.name);
    }
  };
  const paintForm = () => {
    right.textContent = "";
    // What the last save or test said, in the window: nothing pops up over it any more.
    if (depConnResult && depConnResult.notes.length) {
      const note = mk("div", "cw-note" + (depConnResult.bad ? " bad" : ""));
      for (const l of depConnResult.notes) note.appendChild(mk("p", "", l));
      right.appendChild(note);
    }
    // v12.34: a courier that needs a restart to be current gets one from here, without leaving the window.
    if (depConnRestarting) right.appendChild(mk("div", "cw-note", "Restarting the courier… It takes up to a minute: PROMPIT waits for the courier to report back."));
    else if (depConnNeedsRestart(d)) {
      const rn = mk("div", "cw-note");
      rn.appendChild(mk("p", "", d.courier.running_current === false ? "The courier still runs older code than the code in its folder." : "The courier says its permission line grants less than these settings need."));
      const rb = mk("button", "btn sm", "restart courier");
      rb.type = "button";
      rb.onclick = () => depConnRestartPress().catch(oops);
      rn.appendChild(rb);
      right.appendChild(rn);
    }
    // A run line Save & apply cannot change, said where the press is.
    if (d.courier.installed && d.courier.line === "hand-edited") {
      right.appendChild(mk("div", "cw-note", (d.courier.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT leaves it alone: Save & apply stores your settings but cannot change what the courier may reach."));
    }
    const dcSt = d.courier.status && d.courier.status.discord;
    if (dcSt && dcSt.audit && Number(dcSt.audit.extra_guilds) > 0) {
      const who = typeof dcSt.audit.username === "string" && dcSt.audit.username && dcSt.audit.username !== "(withheld)" ? " (" + dcSt.audit.username + ")" : "";
      right.appendChild(mk("div", "cw-note bad", "Security warning: your Discord bot" + who + " is in " + dcSt.audit.extra_guilds + " unexpected server(s) (" + dcSt.audit.guild_count + " total). Turn Public Bot OFF in the Discord Developer Portal, remove it from unknown servers, and rotate its token if you did not invite it there."));
    } else if (dcSt && dcSt.audit && typeof dcSt.audit.username === "string" && dcSt.audit.username && dcSt.audit.username !== "(withheld)") {
      right.appendChild(mk("div", "cw-sub", "Verified Discord bot: " + dcSt.audit.username + " · in " + Number(dcSt.audit.guild_count || 0) + " server(s), no unexpected servers."));
    }
    const onF = mk("label", "cw-field cw-row");
    const onT = mk("span", "cw-grow");
    const onLab = mk("span", "cw-label", "Discord on");
    onT.appendChild(onLab);
    const sw = mk("input", "cw-switch");
    sw.type = "checkbox";
    sw.checked = !!draft.enabled;
    sw.setAttribute("role", "switch");
    sw.setAttribute("data-cw", "switch");
    sw.onchange = () => { draft.enabled = sw.checked; refresh(); };
    onF.appendChild(onT);
    onF.appendChild(sw);
    right.appendChild(onF);

    // v12.34: the four look-alikes, said once where they are typed; v12.46: in the ? beside Destinations, after what a
    // destination is.
    const dF = field("Destinations", ["Add one card per Discord channel you want to connect. Props only ever see the short nickname you give it.", ...DEP_CONN_WHICH.map(([term, what]) => term + ": " + what)]);
    const mineBoxes = [];
    // v12.36: the approval row of each destination; only the one marked Mine shows it.
    const autoRows = [];
    const paintAuto = () => {
      for (const a of autoRows) {
        a.row.classList.toggle("hidden", !a.x.mine);
        a.box.checked = !a.x.auto;
        a.hint.textContent = depConnAutoText(d, a.x, draft.cap);
      }
    };
    const dl = mk("div", "cw-dests");
    draft.dests.forEach((x, i) => {
      // v12.34: a card per destination, every field labelled.
      const card = mk("div", "cw-card");
      const r = mk("div", "cw-dest");
      const nm = mk("input", "inp cw-nick");
      nm.value = x.name;
      nm.placeholder = "nickname, e.g. team";
      nm.setAttribute("aria-label", "Nickname of destination " + (i + 1));
      nm.setAttribute("data-cw", "nick-" + x.id);
      nm.oninput = () => {
        const was = x.name;
        x.name = nm.value.trim().toLowerCase();
        // A column comes or goes only when a nickname becomes usable or stops being so; then only
        // the grid is drawn again. Otherwise the headers follow in place.
        if (NAME.test(was) !== NAME.test(x.name)) paintProjects(); else relabel();
        refresh();
      };
      // v12.29 (the bug sweep): a checkbox, at most one ticked, so "mine" can also be taken away; a
      // radio button could only move it, never clear it short of removing the destination.
      const mineL = mk("label", "cw-mine");
      const mine = mk("input");
      mine.type = "checkbox";
      mine.checked = !!x.mine;
      mine.setAttribute("aria-label", "Mine: " + (x.name || "destination " + (i + 1)));
      mineBoxes.push({ x, el: mine });
      mine.onchange = () => {
        const on = mine.checked;
        // v12.36: approval switched off belongs to the destination marked as yours: it goes when that moves.
        draft.dests.forEach((y) => { y.mine = on && y === x; if (!y.mine) y.auto = false; });
        for (const b of mineBoxes) b.el.checked = !!b.x.mine;
        paintAuto();
        relabel();
        refresh();
      };
      mineL.appendChild(mine);
      mineL.appendChild(document.createTextNode("Mine"));
      mineL.appendChild(mk("span", "cw-mine-sub", "notes to you go here"));
      const nl = mk("label", "cw-rl cw-nickrow");
      nl.appendChild(mk("span", "cw-rlab", "Nickname"));
      nl.appendChild(nm);
      r.appendChild(nl);
      r.appendChild(mineL);
      const rm = mk("button", "cw-x", "×");
      rm.type = "button";
      rm.title = "Remove this destination";
      rm.setAttribute("aria-label", "Remove " + (x.name || "destination " + (i + 1)));
      rm.onclick = () => {
        draft.dests.splice(draft.dests.indexOf(x), 1);
        for (const g of Object.values(draft.grants)) { const k = g.indexOf(x.id); if (k !== -1) g.splice(k, 1); }
        paintForm();
        refresh();
      };
      r.appendChild(rm);
      card.appendChild(r);
      // v12.36: whether a message to this channel waits for the operator. Ticked (the default) = it does;
      // unticked = it goes out like a note. Shown only on the destination marked Mine.
      const apRow = mk("label", "cw-rl cw-approval" + (x.mine ? "" : " hidden"));
      const ap = mk("input");
      ap.type = "checkbox";
      ap.checked = !x.auto;
      ap.setAttribute("aria-label", "Messages to " + (x.name || "destination " + (i + 1)) + " wait for my approval");
      ap.setAttribute("data-cw", "approval-" + x.id);
      const apHint = mk("span", "cw-hint", depConnAutoText(d, x, draft.cap));
      ap.onchange = () => { x.auto = !ap.checked; apHint.textContent = depConnAutoText(d, x, draft.cap); refresh(); };
      apRow.appendChild(ap);
      apRow.appendChild(mk("span", "cw-aplab", "Messages to this channel wait for my approval"));
      apRow.appendChild(apHint);
      autoRows.push({ x, row: apRow, box: ap, hint: apHint });
      card.appendChild(apRow);
      card.appendChild(depConnDestExtra(x, i, mk, draft, d, () => { paintForm(); refresh(); }, refresh, paintProjects));
      if (x.name) {
        const chip = depConnChip(d, x.name);
        const sr = mk("div", "cw-rl cw-status");
        sr.appendChild(mk("span", "cw-rlab", "Status"));
        // Parts: a chip that quotes the courier's reason is one part, so a dot inside it stays plain.
        sr.appendChild(sepText(mk("span", "dep-chip" + (chip.cls ? " " + chip.cls : "")), chip.parts || [chip.text]));
        // A test only for a destination the courier already holds an address for.
        if (chip.cls === "ok" && d.connectors.discord.enabled) {
          const test = mk("button", "linkbtn", "send test");
          test.type = "button";
          test.onclick = () => depConnTest(x.name).catch(oops);
          sr.appendChild(test);
        }
        card.appendChild(sr);
      }
      const tl = x.name ? depConnTestLine(d, x.name) : "";
      if (tl) card.appendChild(mk("div", "cw-sub cw-testline", tl));
      dl.appendChild(card);
    });
    if (draft.dests.length < 16) {
      const add = mk("button", "cw-add");
      add.appendChild(uiIcon("plus", 12));
      add.appendChild(document.createTextNode("add destination"));
      add.type = "button";
      add.onclick = () => {
        draft.dests.push({ id: ++depConnRowId, name: "", mine: false, auto: false, kind: "webhook", channel: "", read: depConnReadDraft(null) });
        paintForm();
        refresh();
        const boxes = right.querySelectorAll ? right.querySelectorAll(".cw-nick") : [];
        if (boxes.length) boxes[boxes.length - 1].focus();
      };
      dl.appendChild(add);
    }
    dF.appendChild(dl);
    right.appendChild(dF);

    const pF = field("Projects", "Choose which projects are allowed to post to each destination.");
    projBox = mk("div", "cw-projbox");
    pF.appendChild(projBox);
    paintProjects();
    right.appendChild(pF);

    const cF = mk("div", "cw-field cw-row");
    const cT = mk("div", "cw-grow");
    const cLab = mk("div", "cw-label", "Notes to you");
    cLab.appendChild(cwHelp(mk, ["Short updates sent to your personal channel (Mine) without waiting for approval, up to this daily limit. Regular messages to Mine also use this limit if you turn approval off above. Any message containing a web link always waits for approval."], "Notes to you"));
    cT.appendChild(cLab);
    const cap = mk("input", "inp cw-num");
    cap.type = "number";
    cap.min = "1";
    cap.max = "200";
    cap.value = String(draft.cap);
    cap.setAttribute("aria-label", "Notes a day without a tap");
    cap.setAttribute("data-cw", "cap");
    // The server keeps a whole number from 1 to 200; the count of changes reads the same number.
    cap.oninput = () => { draft.cap = Math.min(200, Math.max(1, Math.floor(Number(cap.value)) || 1)); paintAuto(); refresh(); };
    const cv = mk("span", "cw-capbox");
    cv.appendChild(cap);
    cv.appendChild(mk("span", "cw-unit", "a day"));
    cF.appendChild(cT);
    cF.appendChild(cv);
    right.appendChild(cF);

    // v12.53: images, off until ticked. In only where the bot reads a channel into a Prop (a Prop channel or a hall).
    right.appendChild(depImagesField(field, mk, draft, "Discord", "images", refresh, " In Discord, incoming images work only in Prop channels and halls (never support channels). Enabling this allows the courier to fetch attachments from cdn.discordapp.com and requires a courier restart."));
    // v12.85: one video out with a message, off until ticked; each goes the way its reply goes (8 December 2026).
    right.appendChild(depVideosField(field, mk, draft, "Discord", "videos", refresh, " In Discord: up to 20 MB per video (Discord's file size limit). It is sent to the chosen destination alongside the message text."));
    // Files out: one text file or locked page, off until ticked. Label only, no sentence under it.
    right.appendChild(depFilesField(field, mk, draft, "Discord", "files", refresh));
    // v12.70: receipts and status lines, off until ticked.
    right.appendChild(depProgressField(field, mk, draft, "Discord", "progress", refresh, " In Discord, this works only in Prop channels and halls (never support channels). The bot needs the Add Reactions permission for the receipt reaction; without it, status updates still post and the courier reports why the reaction could not be added."));

    // 26 November 2026: the app's Application ID, and from it the link that adds the bot, shown as text with copy, like
    // Slack's manifest. Only while a destination is a bot channel (or an ID is already typed).
    if (draft.dests.some((x) => x.kind === "bot") || draft.app_id) {
      const iF = field("Application ID");
      const ai = mk("input", "inp cw-ids");
      ai.value = draft.app_id || "";
      ai.placeholder = "17 to 20 digits";
      ai.inputMode = "numeric";
      ai.setAttribute("aria-label", "Your Discord app's Application ID");
      ai.setAttribute("data-cw", "dc-app-id");
      const linkBox = mk("div");
      const manage = () => draft.dests.some((x) => x.kind === "bot" && NAME.test(x.name) && x.read && (x.read.mode === "support" || x.read.mode === "issues") && !!x.read.private);
      const paintLink = () => {
        linkBox.textContent = "";
        const link = depConnInviteLink(draft.app_id, manage());
        if (!link) return;
        linkBox.appendChild(mk("div", "cw-code", link));
        const ia = mk("div", "cw-acts");
        const cp = mk("button", "btn sm", depConnInviteCopied === "copied" ? "✓ copied" : "copy");
        cp.type = "button";
        cp.setAttribute("data-cw", "dc-invite-copy");
        cp.onclick = () => {
          Promise.resolve().then(() => navigator.clipboard.writeText(link))
            .then(() => { depConnInviteCopied = "copied"; }, () => { depConnInviteCopied = "failed"; })
            .then(() => depConnRedraw()).catch(oops);
        };
        ia.appendChild(cp);
        if (depConnInviteCopied === "failed") ia.appendChild(mk("span", "cw-hint", "The clipboard refused: select the text above and copy it."));
        linkBox.appendChild(ia);
      };
      ai.oninput = () => { draft.app_id = ai.value.trim(); depConnInviteCopied = ""; refresh(); };
      iF.appendChild(ai);
      iF.appendChild(linkBox);
      paintInvite = paintLink;
      paintLink();
      right.appendChild(iF);
    } else paintInvite = null;

    // v12.27: courier.json carries these lines already (DEPLOY writes them into a new file, and the
    // courier adds any that are missing), so nothing is pasted as a block: only each address, over
    // its PASTE-… text. A block pasted beside the courier's own would have been a second
    // "discord_webhooks", and JSON keeps only the last.
    // v12.34: "Secrets in courier.json", each secret on its own labelled line.
    const wF = field("Secrets in courier.json", "Tokens and webhook URLs work like passwords, so they are stored only in courier.json, which PROMPIT never reads. Press enter beside a secret to type it directly into the courier's own window. Avoid saving tokens in Notepad or cloud-synced notes, and clear your clipboard (and Windows Clipboard History, Win+V) after pasting.", "cw-sep", "In the file, replace only the underlined text, keep the quotes, then save it.");
    // v12.30: a webhook line per webhook destination; a bot channel has the one bot token instead.
    const saved = d.connectors.discord.destinations.filter((x) => x.kind !== "bot");
    const savedBots = d.connectors.discord.destinations.filter((x) => x.kind === "bot");
    const secret = (title, key, ph, fieldName) => {
      const sc = mk("div", "cw-secret");
      sc.appendChild(mk("div", "cw-seclab", title));
      const code = mk("div", "cw-code");
      code.appendChild(document.createTextNode("\"" + key + "\": \""));
      code.appendChild(mk("span", "cw-ph", ph));
      code.appendChild(document.createTextNode("\""));
      sc.appendChild(code);
      // v12.50: the courier's own window for this one secret, beside the line it sets.
      if (d.courier.installed) {
        const en = mk("button", "btn sm cw-secenter", "enter");
        en.type = "button";
        en.onclick = () => depSecret(fieldName).catch(oops);
        sc.appendChild(en);
      }
      wF.appendChild(sc);
    };
    if (savedBots.length) secret("Bot token: one for every bot channel (" + savedBots.map((x) => x.name).join(", ") + ")", "discord_bot_token", "PASTE-THE-DISCORD-BOT-TOKEN", "discord_bot_token");
    for (const x of saved) secret("Webhook address for " + x.name, x.name, "PASTE-THE-DISCORD-WEBHOOK-ADDRESS-FOR-" + x.name.toUpperCase(), "webhook:" + x.name);
    if (!saved.length && !savedBots.length) wF.appendChild(mk("div", "cw-sub", "Each destination gets its line in courier.json after Save & apply."));
    const wa = mk("div", "cw-acts");
    if (d.courier.installed) {
      const o = mk("button", "btn sm", "open courier.json");
      o.type = "button";
      o.onclick = () => act("/api/deploy/open", { what: "courier-config" }).catch(oops);
      wa.appendChild(o);
    }
    const guide = mk("button", "linkbtn", "Discord's guide");
    guide.type = "button";
    guide.onclick = () => act("/api/deploy/open", { what: "url:discord-webhooks" }).catch(oops);
    wa.appendChild(guide);
    wF.appendChild(wa);
    right.appendChild(wF);
  };
  paintForm();
  refresh();
  return box;
}

async function depConnSave(draft, NAME) {
  if (depConnSaving) return;
  // v12.30: a bot channel carries its channel ID and, when it is read, how.
  const dests = draft.dests.filter((x) => x.name).map((x) => {
    // v12.36: approval switched off, said only for the destination marked as yours.
    if (x.kind !== "bot") {
      const w = { name: x.name, mine: !!x.mine };
      if (x.mine && x.auto) w.auto_send = true;
      return w;
    }
    const out = { name: x.name, mine: !!x.mine, kind: "bot", channel: String(x.channel || "").trim() };
    if (x.mine && x.auto) out.auto_send = true;
    const r = x.read;
    if (r && r.mode) {
      out.read = { mode: r.mode, project: r.project, allow_from: r.mode === "butler" || r.mode === "hall" ? depConnIds(r.allow) : [], per_author_hour: Number(r.per_author_hour) || DEP_CONN_READ.per_author_hour[r.mode] || DEP_CONN_READ.per_author_hour.butler };
      if (r.mode === "support") Object.assign(out.read, { reply_daily_cap: Number(r.reply_daily_cap), queue_max: Number(r.queue_max), answer_max: Number(r.answer_max), ...(r.private ? { private: true } : {}) });
      // An issue desk's limits (the server clamps each again).
      if (r.mode === "issues") Object.assign(out.read, { daily_files: Number(r.daily_files), per_author_day: Number(r.per_author_day), follow_ups: Number(r.follow_ups), min_account_days: Number(r.min_account_days), reply_daily_cap: Number(r.reply_daily_cap), shots_per_ticket: Number(r.shots_per_ticket), high_reporters: Number(r.high_reporters), high_days: Number(r.high_days), ...(r.screenshots ? { screenshots: true } : {}), ...(r.private ? { private: true } : {}), ...(/^\d{17,20}$/.test(String(r.questions_to || "").trim()) ? { questions_to: String(r.questions_to).trim() } : {}) });
      // v12.44: a hall's Props, who may command it, and the operator's rule for PROMPIT's answers.
      if (r.mode === "hall") Object.assign(out.read, {
        members: (r.members || []).filter((m) => m.project || m.address).map((m) => ({ project: m.project, address: String(m.address || "").trim().toLowerCase(), ...(m.role ? { role: String(m.role).trim() } : {}) })),
        may_command: depConnIds(r.may),
        ...(r.answers_auto ? { answers_auto: true } : {}),
      });
    }
    return out;
  });
  // v12.29: every outcome is said in the window, which stays open; nothing pops up over it.
  const fail = (msg) => { if (!depConnOpen) return; depConnResult = { bad: true, notes: [msg] }; depConnScrollTop = true; depConnRedraw(); };
  const bad = dests.find((x) => !NAME.test(x.name));
  if (bad) { fail("Not saved: \"" + bad.name + "\" cannot be a nickname. Use lower-case letters, digits, - and _, up to 32."); return; }
  if (new Set(dests.map((x) => x.name)).size !== dests.length) { fail("Not saved: two destinations have the same nickname."); return; }
  const noChan = dests.find((x) => x.kind === "bot" && !/^\d{17,20}$/.test(x.channel));
  if (noChan) { fail("Not saved: \"" + noChan.name + "\" is a bot channel and needs its channel ID (17 to 20 digits)."); return; }
  const appId = String(draft.app_id || "").trim();
  if (appId && !/^\d{17,20}$/.test(appId)) { fail("Not saved: the Application ID is 17 to 20 digits."); return; }
  const noProj = dests.find((x) => x.read && !x.read.project);
  if (noProj) { fail("Not saved: choose the project \"" + noProj.name + "\"'s messages go to."); return; }
  const noIds = dests.find((x) => x.read && (x.read.mode === "butler" || x.read.mode === "hall") && (!x.read.allow_from.length || x.read.allow_from.some((v) => !/^\d{17,20}$/.test(v))));
  if (noIds) { fail("Not saved: under Who may write for \"" + noIds.name + "\", list at least one Discord user ID (17 to 20 digits each)."); return; }
  // v12.44: a hall needs its Props, each with a project and an address of its own, and May command inside Who may write.
  for (const x of dests.filter((y) => y.read && y.read.mode === "hall")) {
    const ms = x.read.members;
    if (!ms.length || ms.some((m) => !m.project)) { fail("Not saved: choose the project of each Prop in the hall \"" + x.name + "\"."); return; }
    const badAddr = ms.find((m) => !NAME.test(m.address));
    if (badAddr) { fail("Not saved: \"@" + badAddr.address + "\" cannot be an address in \"" + x.name + "\". Use lower-case letters, digits, - and _, up to 32."); return; }
    if (new Set(ms.map((m) => m.address)).size !== ms.length) { fail("Not saved: two Props in \"" + x.name + "\" share an address."); return; }
    if (new Set(ms.map((m) => m.project)).size !== ms.length) { fail("Not saved: a project is in the hall \"" + x.name + "\" twice."); return; }
    if (ms.some((m) => m.role && !/^\d{17,20}$/.test(m.role))) { fail("Not saved: a Discord role ID in \"" + x.name + "\" is 17 to 20 digits."); return; }
    if (x.read.may_command.some((v) => !x.read.allow_from.includes(v))) { fail("Not saved: everyone under May command in \"" + x.name + "\" must also be under Who may write."); return; }
  }
  const sent = JSON.stringify(draft);
  depConnSaving = true;
  depConnRedraw();
  let res;
  try {
    res = await post("/api/deploy/connectors", {
      discord: { ...(appId ? { app_id: appId } : {}), enabled: draft.enabled, destinations: dests, mine_daily_cap: draft.cap, images: !!draft.images, progress: !!draft.progress, videos: !!draft.videos, files: !!draft.files },
      grants: depConnGrantNames(draft),
    });
  } catch (e) {
    depConnSaving = false;
    fail("Not saved: " + (e && e.message ? e.message : "PROMPIT did not answer."));
    return;
  }
  depConnSaving = false;
  if (!res.ok) { fail("Not saved: " + (res.data && res.data.error || "the settings were refused.")); return; }
  // v12.28: saved, so the window shows what is saved from now on. v12.29: anything typed while the
  // save was in flight stays as a change still to save.
  const keep = depConnDraft;
  if (depConnDraft === draft && JSON.stringify(draft) === sent) depConnDraft = null;
  depConnSavedAt = Date.now();
  const r = res.data, notes = [];
  if (!r.installed) notes.push("Saved in PROMPIT only: the courier is not set up yet, so nothing was written to its folder. Set it up under PHONE ALERTS, then press Save & apply again.");
  // v12.34: PROMPIT restarts the courier itself, below, once the window shows what was saved; the
  // window says "Restarting the courier…" meanwhile, and then how it went.
  if (r.line_refused) notes.push((r.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT left it alone. It reads: " + r.line_refused.current);
  if (r.refused && r.refused.length) notes.push("Not routed, because their folder path cannot go in the permission line: " + r.refused.map((x) => x.project + " (" + x.why + ")").join(", ") + ".");
  if (depConnOpen) { depConnResult = { bad: false, notes }; if (notes.length) depConnScrollTop = true; }
  const before = depConnDrawn;
  let reloaded = false;
  try { await loadDeploy(); reloaded = depConnDrawn !== before; } catch { /* said below */ }
  // The reload redraws the window from what is now saved. If DEPLOY could not be read again, the
  // window keeps the form as it was sent, never the values from before the save, and says so.
  if (!reloaded && depConnOpen) {
    if (depConnDraft === null) depConnDraft = keep;
    depConnResult = { bad: false, notes: notes.concat(["Saved. DEPLOY could not be read again just now, so the count below may be out of date: press ↻ re-check."]) };
    depConnScrollTop = true;
    depConnRedraw();
  }
  // v12.34: the new permission line is read only when the courier starts, so it is restarted here
  // (only this install's courier), and the window says how that went.
  if (r.restart_needed) {
    depConnRestarting = true;
    depConnRedraw();
    const rr = await depCourierRestart();
    depConnRestarting = false;
    if (depConnOpen) {
      const was = depConnResult || { bad: false, notes: [] };
      depConnResult = { bad: was.bad || !rr.ok, notes: was.notes.concat(["The courier's permission line changed. " + rr.text]) };
      depConnScrollTop = true;
    }
    await loadDeploy().catch(() => {});
    depConnRedraw();
  }
}

/** Whether the courier the window shows needs a restart to be current (v12.34): it runs older code
 *  than what is in its folder (and that is this PROMPIT's), or its report asks for one. Pure. */
function depConnNeedsRestart(d) {
  const st = d.courier.status && d.courier.status.discord;
  return !!d.courier.installed && d.courier.alive !== false && d.courier.code_current !== false &&
    (d.courier.running_current === false || !!(st && st.restart_needed));
}

/** The window's own restart (v12.34): the same press as the Courier window's (v12.62: was its row's), said in the window. */
async function depConnRestartPress() {
  if (depConnRestarting) return;
  depConnRestarting = true;
  depConnRedraw();
  const rr = await depCourierRestart();
  depConnRestarting = false;
  if (depConnOpen) { depConnResult = { bad: !rr.ok, notes: [rr.text] }; depConnScrollTop = true; }
  await loadDeploy().catch(() => {});
  depConnRedraw();
}

/* ---- DEPLOY, TELEGRAM (v12.50) ----
 * A private chat between the operator and their Props through a bot of their own, on a Discord hall's rules: @address
 * routing, the six commands PROMPIT answers itself, the conversation rule, a default Prop. Only the people on the list
 * are read; anyone else who writes to the bot is listed by first name and ID, never what they wrote, for the pairing
 * step. The bot's token goes into courier.json from the courier's own window (depSecret), never through this page. Its
 * own window, in the Discord window's design: the steps (depGuidePaint), the form, one Save & apply. Text and elements
 * only. */
let depTgOpen = false;
/** The window's unsaved choices while it is open: Props by project NAME, the IDs, the rule and its cap. */
let depTgDraft = null;
/** What the window's last save or restart said, shown in it: { bad, notes }. */
let depTgResult = null;
let depTgSavedAt = 0;
let depTgSaving = false;
let depTgRestarting = false;
/** The answer and the helpers the window was last drawn from, so it can draw itself again. */
let depTgCtx = null;
/** How many times the window has been drawn; a save checks that the reload drew it again. */
let depTgDrawn = 0;
/** Set when a result is drawn, so the window scrolls up to where it is said. */
let depTgScrollTop = false;
/** An @address: the server's rule (CONNECTOR_NAME_RE). */
const DEP_TG_ADDR = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** At most this many people may write: it is a private channel (TELEGRAM_ALLOW_MAX). */
const DEP_TG_IDS_MAX = 10;

/** The saved settings in the window's shape. Pure. */
function depTgSaved(d) {
  const t = (d.connectors && d.connectors.telegram) || {};
  return {
    enabled: !!t.enabled,
    members: (t.members || []).map((m) => ({ project: m.project || "", address: m.address || "" })),
    project: t.project || "",
    ids: (t.allow_ids || []).map(String),
    // v12.50 hardening (B3): who may give commands; nobody until ticked.
    may: (t.may_command || []).map(String),
    auto: !!t.auto_send,
    cap: Number(t.daily_cap) || 20,
    // v12.53: images in and out, off until ticked.
    images: !!t.images,
    // v12.70: receipts and status lines, off until ticked.
    progress: !!t.progress,
    // v12.85: one video out with a reply, which goes the way the reply goes; off until ticked.
    videos: !!t.videos,
    // Files out: one text file or locked page with a reply; off until ticked.
    files: !!t.files,
    // B4: the pairing code PROMPIT made when pairing opened, shown in the window; not a setting.
    code: /^\d{6}$/.test(String(t.pair_code || "")) ? String(t.pair_code) : "",
    pair_until: typeof t.pair_until === "string" ? t.pair_until : "",
  };
}

/** Settings as a string to compare: what Save & apply would send. A Prop row left empty is not a setting. Pure. */
function depTgSig(x) {
  return JSON.stringify({
    e: !!x.enabled, p: x.project || "", a: !!x.auto, c: Number(x.cap) || 20, g: !!x.images,
    m: x.members.filter((m) => m.project || m.address).map((m) => [m.project, String(m.address || "").trim().toLowerCase()]),
    i: depConnIds(x.ids.join(" ")).sort(),
    y: depTgMay(x),
    pr: !!x.progress,
    v: !!x.videos,
    f: !!x.files,
  });
}

/** Who may give commands, as Save & apply sends it: only people on the list, each once, sorted. Pure. */
function depTgMay(x) {
  const ids = depConnIds(x.ids.join(" "));
  return depConnIds((x.may || []).join(" ")).filter((v) => ids.includes(v)).sort();
}

/** Whether someone in the pairing list sent the CURRENT code (B4): only they are offered add. Pure. */
function depTgHoldsCode(s, code) { return !!code && !!s && String(s.code || "") === code; }

/** Whether the draft differs from what is saved. Pure. */
function depTgDirty(d, draft) { return !!draft && depTgSig(draft) !== depTgSig(depTgSaved(d)); }

/** Saved on, but never applied to an installed courier (saved before it was set up): the press is still needed. */
function depTgNeedsApply(d) {
  return !!d.courier.installed && d.courier.line === "shipped" && !!(d.connectors.telegram && d.connectors.telegram.enabled);
}

/** How long ago, in words. Pure. */
function depTgAgo(at, now) {
  const ms = (now === undefined ? Date.now() : now) - Date.parse(at);
  if (!Number.isFinite(ms)) return "";
  const m = Math.round(ms / 60000);
  return m < 1 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago";
}

/** Telegram's setup as steps, ticked from what is SAVED and what the courier REPORTS. Given the window's draft, the
 *  step the form settles ticks from it, and the steps that need a save only once nothing is left unsaved. Pure. */
function depTgSteps(d, draft) {
  const st = d.courier.status && d.courier.status.telegram;
  const saved = depTgSaved(d), x = draft || saved, dirty = depTgDirty(d, draft);
  const token = st ? st.token : undefined;
  const seen = st && Array.isArray(st.seen) ? st.seen : [];
  const props = x.members.some((m) => m.project && DEP_TG_ADDR.test(String(m.address || "").trim().toLowerCase())) && x.members.some((m) => m.project && m.project === x.project);
  return [
    { ok: !!d.courier.installed, title: "Set up the courier", text: "Set up the courier under PHONE ALERTS",
      help: "All Telegram traffic passes through the courier, just like Discord. PROMPIT never connects to Telegram directly, and Props have no internet access." },
    { ok: null, optional: true, title: "Lock down Telegram privacy", tag: "telegram", text: "In Telegram, open [[Settings]] → [[Privacy and Security]]: set [[Phone Number]] to [[Nobody]] and [[Who can find me by my number]] to [[My Contacts]], set [[Groups & Channels]] and [[Invites]] to [[My Contacts]] or [[Nobody]], enable [[Two-Step Verification]], and check [[Devices]] for any session you do not recognize",
      help: "Spam and scam bots watch public Telegram handles and new accounts. Tightening these account settings before creating a bot helps keep strangers from messaging or inviting you." },
    { ok: token === "pasted" ? true : null, title: "Make a bot", tag: "telegram", text: "Open {{telegram-botfather}}, Telegram's own bot for making bots, and send it [[/newbot]]. Give it a name and a random, unguessable username ending in bot (for example k7m3p9_prompit_bot). Right after, send BotFather [[/setjoingroups]], choose your bot, and press [[Disable]]. Copy the token from BotFather's answer",
      help: "Creates the Telegram bot your Props will communicate through. Using this link ensures you reach the official BotFather, a random username avoids automated bot scanners, and disabling groups keeps the bot strictly in private chats. The bot token works like a password." },
    { ok: token === "pasted", title: "Enter its token", text: "Press [[enter the token]]. In the window that opens, paste the token from BotFather's answer and press [[Enter]]; it shows as stars",
      help: "Saves your bot token directly through the courier's own window into courier.json, so PROMPIT never reads or handles the token. Avoid saving tokens in Notepad or cloud-synced notes, and clear your clipboard (and Windows Clipboard History, Win+V) after pasting." },
    { ok: props, title: "Add Props", text: "Under Props, choose a project for each Prop, give it an @address, and mark one as the default",
      help: "Start a message with @address to reach a specific Prop (for example, \"@pip fix the counter\"). Messages without an address go to the Prop you replied to, the one you messaged in the last 30 minutes, or the default Prop." },
    { ok: saved.enabled && !dirty, title: "Switch it on and save", text: "Tick [[Telegram on]], then press [[Save & apply]]",
      help: "Starts checking the bot for new messages and opens a 10-minute pairing window while Who may write is empty. Nothing reaches Props until you add yourself." },
    { ok: saved.ids.length > 0 || seen.some((s) => depTgHoldsCode(s, saved.code)), title: "Message the bot", tag: "telegram", text: "In BotFather's reply, tap your bot's direct [[t.me/...]] link to open its chat (avoid global search, which can show look-alike bots). Press [[Start]], send the bot the [[pairing code]] shown under Who may write within 10 minutes, then press [[↻ re-check]] here",
      help: "During the 10-minute pairing window, unlisted users who message the bot appear here by name, username, and ID (never their message text). Requiring the current pairing code ensures a stranger cannot impersonate you." },
    { ok: saved.ids.length > 0 && !dirty, title: "Add yourself", text: "Under Who may write, press [[add]] beside your name, then [[Save & apply]]",
      help: "Controls who can message your Props (up to " + DEP_TG_IDS_MAX + " people for this private channel). The first person added also gets command permissions, and saving closes pairing automatically until you open it again." },
    { ok: null, optional: true, title: "Try it", tag: "telegram", text: "Send the bot [[/help]]. PROMPIT answers with its commands" + (saved.auto ? "" : ", once you approve the answer in the default Prop's OUTBOX"),
      help: "Control commands (/props, /status, /profile <name>, /load <name>, /stop, and /help) are handled directly by PROMPIT's own code, never by an AI model." },
  ];
}

/** The DEPLOY row: on or off, what the courier says, and what is wrong, in words. */
function depTelegramRow(d, ctx) {
  const { mk, row, act } = ctx;
  const t = d.connectors.telegram || null, st = d.courier.status && d.courier.status.telegram;
  let state = "off", sub = "Off";
  if (t && t.enabled) {
    const problems = [];
    const said = (v) => typeof v === "string" && v !== "" && v !== "(withheld)";
    if (!d.courier.installed) problems.push("set up the courier first (PHONE ALERTS)");
    else if (d.courier.alive === false) problems.push("the courier is not running, so nothing comes from Telegram or goes to it: press Courier in DEPLOY, then start");
    else if (!st) problems.push(d.courier.running_current === false
      ? "the courier runs older code, which has no Telegram: press Courier in DEPLOY, then update code if it shows, otherwise restart"
      : "the courier has not reported Telegram yet: wait for its next check (about 15 seconds), then press ↻ re-check");
    else {
      if (st.enabled === false) problems.push("the courier has not picked Telegram up yet: wait for its next check, then press ↻ re-check");
      if (st.token === "missing") problems.push("no bot token entered yet: press enter the token");
      else if (st.token === "not a token") problems.push("the bot token in courier.json is not usable" + (said(st.token_why) ? ": " + st.token_why : ""));
      if (st.restart_needed) problems.push("the courier's permission line changed: press Courier in DEPLOY, then restart, so it may reach Telegram" + (Array.isArray(st.unreadable) && st.unreadable.length ? " and the outbox of " + st.unreadable.join(", ") : ""));
      if (st.reading === false && said(st.last_error)) problems.push("cannot read the bot's messages: " + st.last_error.replace(/^\S+\s/, ""));
      // v12.70: Show progress, once the courier reads the bot: a courier that has not picked the switch up, or why it
      // cannot give the receipt.
      if (t.progress && st.reading === true && st.progress !== true) problems.push("the courier has not picked up Show progress yet: wait for its next check, then press ↻ re-check; if it stays, press Courier in DEPLOY, then update code");
      else if (t.progress && said(st.receipt_problem)) problems.push("no receipt: " + st.receipt_problem);
      if (st.audit && st.audit.webhook_set === true) problems.push("a Telegram webhook is set on this bot, which can intercept messages: revoke the bot token in BotFather (/revoke) and enter the new token");
    }
    if (d.courier.line === "hand-edited") problems.push((d.courier.launcher || "courier.bat") + " was edited by hand, so PROMPIT left it alone");
    if (!(t.allow_ids || []).length) problems.push("nobody is on the list yet: message the bot, then add yourself in the Telegram window");
    state = problems.length ? "warn" : "ok";
    sub = "On · " + t.members.length + " Prop(s) · " + (t.allow_ids || []).length + " person(s) may write, " + (t.may_command || []).length + " may command" +
      (t.auto_send ? " · replies go out without approval" : "") +
      (t.images ? " · images on" : "") +
      (t.videos ? " · videos on" : "") +
      (t.progress ? " · progress shown" : "") +
      (st && st.today ? " · today " + st.today.sent + " sent, " + st.today.failed + " not sent" : "") +
      (problems.length ? " · " + problems.join("; ") : "");
  }
  const edit = mk("button", "btn sm", "edit");
  edit.onclick = () => { depTgOpen = true; DEP_GUIDE_HELP.clear(); depTgShow(d, mk, act); };
  // v12.61: edit only (see depConnectorsRow); enter the token is in the window.
  const acts = [edit];
  row(state, "Telegram", [
    "Sets up a private chat with your Props through your own Telegram bot. Start a message with @address to reach a specific Prop; messages without one go to the Prop you replied to, the one you last messaged, or your default Prop.",
    "*Only approved users are read. Pairing stays open only for 10 minutes while adding someone and closes automatically once saved; outside pairing, unlisted accounts are ignored without being stored, and their messages never reach a Prop.",
    "*Replies wait for your approval by default. Every Prop reply stays in OUTBOX until you approve it and sends when the task ends, unless you turn off approval for Telegram (within your daily limit, and never with web links). Props never access the internet; the courier delivers all messages.",
    "Control commands (/props, /status, /profile, /load, /stop, /help) work only for users checked under May command and are answered directly by PROMPIT's code, never by an AI model.",
  ], sub, acts, !!(t && t.enabled), null, { guide: depTgSteps(d), list: false, nextPrefix: "Press [[edit]], then: " });
  if (depTgOpen) depTgShow(d, mk, act);
}

/** Draw the window from DEPLOY's answer, keeping the draft, where it was scrolled to and the caret. */
function depTgShow(d, mk, act) {
  depTgCtx = { d, mk, act };
  depTgDrawn++;
  const body = $("tg-modal-body");
  const keep = body.scrollTop || 0;
  const a = /** @type {HTMLInputElement|null} */ (typeof document !== "undefined" ? document.activeElement : null);
  const key = a && a.getAttribute && body.contains && body.contains(a) ? a.getAttribute("data-cw") : null;
  const sel = key && typeof a.selectionStart === "number" ? [a.selectionStart, a.selectionEnd] : null;
  body.textContent = "";
  body.appendChild(depTgEditor(d, mk, act));
  body.scrollTop = depTgScrollTop ? 0 : keep;
  depTgScrollTop = false;
  if (key && body.querySelector) {
    const back = body.querySelector("[data-cw=\"" + key + "\"]");
    if (back) { back.focus(); if (sel && back.setSelectionRange) back.setSelectionRange(sel[0], sel[1]); }
  }
  $("tg-modal").classList.remove("hidden");
}

function depTgRedraw() {
  if (depTgOpen && depTgCtx) depTgShow(depTgCtx.d, depTgCtx.mk, depTgCtx.act);
}

/** Close the window; what was not saved is dropped. */
function depTgClose() {
  depTgOpen = false;
  depTgDraft = null;
  depTgResult = null;
  depTgCtx = null;
  DEP_GUIDE_HELP.clear();
  $("tg-modal").classList.add("hidden");
  $("tg-modal-body").textContent = "";
  $("tg-modal-foot").textContent = "";
}

/** ✕ and Esc: with changes not saved, ask first. A save in flight finishes first. */
async function depTgRequestClose() {
  if (depTgSaving) return;
  if (depTgCtx && depTgDirty(depTgCtx.d, depTgDraft) && !await prompitConfirm("Close without saving?", "Your changes are not saved. Closing the window drops them.", "CLOSE", true)) return;
  depTgClose();
}

function depTgRecheck() { return depRecheck("tg-recheck"); }

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.defaultPrevented && depTgOpen) { e.preventDefault(); depTgRequestClose().catch(oops); }
});

/** Whether the courier needs a restart to be current for Telegram: older code running, or its report asks. Pure. */
function depTgNeedsRestart(d) {
  const st = d.courier.status && d.courier.status.telegram;
  return !!d.courier.installed && d.courier.alive !== false && d.courier.code_current !== false &&
    (d.courier.running_current === false || !!(st && st.restart_needed));
}

/** The window's own restart: the Courier window's press (v12.62: was its row's), said in the window. */
async function depTgRestartPress() {
  if (depTgRestarting) return;
  depTgRestarting = true;
  depTgRedraw();
  const rr = await depCourierRestart();
  depTgRestarting = false;
  if (depTgOpen) { depTgResult = { bad: !rr.ok, notes: [rr.text] }; depTgScrollTop = true; }
  await loadDeploy().catch(() => {});
  depTgRedraw();
}

/** The window: the steps on the left, the form on the right. */
function depTgEditor(d, mk, act) {
  const draft = depTgDraft || (depTgDraft = depTgSaved(d));
  if (!draft.members.length) draft.members.push({ project: "", address: "" });
  const st = d.courier.status && d.courier.status.telegram;
  const saved = depTgSaved(d);
  const box = mk("div", "cw");
  const left = mk("div", "cw-steps"), right = mk("div", "cw-form");
  box.appendChild(left);
  box.appendChild(right);
  const refresh = () => { depGuidePaint(left, depTgSteps(d, draft), mk, true); depTgFoot(d, draft, mk); };
  // A control drawn again keeps the keyboard (data-cw).
  const again = (key) => {
    paintForm();
    refresh();
    const back = right.querySelector ? right.querySelector("[data-cw=\"" + key + "\"]") : null;
    if (back && back.focus) back.focus();
  };
  const field = (label, sub) => {
    const f = mk("div", "cw-field");
    const lab = mk("div", "cw-label", label);
    if (sub) lab.appendChild(cwHelp(mk, Array.isArray(sub) ? sub : [sub], label));
    f.appendChild(lab);
    return f;
  };
  const paintForm = () => {
    right.textContent = "";
    if (depTgResult && depTgResult.notes.length) {
      const note = mk("div", "cw-note" + (depTgResult.bad ? " bad" : ""));
      for (const l of depTgResult.notes) note.appendChild(mk("p", "", l));
      right.appendChild(note);
    }
    if (depTgRestarting) right.appendChild(mk("div", "cw-note", "Restarting the courier… It takes up to a minute: PROMPIT waits for the courier to report back."));
    else if (depTgNeedsRestart(d)) {
      const rn = mk("div", "cw-note");
      rn.appendChild(mk("p", "", d.courier.running_current === false ? "The courier still runs older code than the code in its folder." : "The courier says its permission line grants less than these settings need."));
      const rb = mk("button", "btn sm", "restart courier");
      rb.type = "button";
      rb.onclick = () => depTgRestartPress().catch(oops);
      rn.appendChild(rb);
      right.appendChild(rn);
    }
    if (d.courier.installed && d.courier.line === "hand-edited") {
      right.appendChild(mk("div", "cw-note", (d.courier.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT leaves it alone: Save & apply stores your settings but cannot change what the courier may reach."));
    }
    if (st && st.audit && st.audit.webhook_set === true) {
      right.appendChild(mk("div", "cw-note bad", "Security warning: this Telegram bot has an active webhook configured. PROMPIT never uses webhooks — someone else may have your bot token. Open BotFather, run /revoke for this bot, then enter the new token here."));
    } else if (st && st.audit && st.audit.can_join_groups === true) {
      right.appendChild(mk("div", "cw-note", "Reminder: your Telegram bot can still be added to groups. In BotFather, send /setjoingroups, choose your bot, and press Disable so it stays restricted to private chats."));
    }
    if (st && st.audit && typeof st.audit.username === "string" && st.audit.username && st.audit.username !== "(withheld)") {
      right.appendChild(mk("div", "cw-sub", "Verified Telegram bot: @" + st.audit.username + (st.audit.webhook_set === false ? " · no webhook" : "") + (st.audit.can_join_groups === false ? " · groups disabled" : "")));
    }

    const onF = mk("label", "cw-field cw-row");
    const onT = mk("span", "cw-grow");
    const onLab = mk("span", "cw-label", "Telegram on");
    onT.appendChild(onLab);
    const sw = mk("input", "cw-switch");
    sw.type = "checkbox";
    sw.checked = !!draft.enabled;
    sw.setAttribute("role", "switch");
    sw.setAttribute("data-cw", "tg-switch");
    sw.onchange = () => { draft.enabled = sw.checked; refresh(); };
    onF.appendChild(onT);
    onF.appendChild(sw);
    right.appendChild(onF);

    const pF = field("Props", ["Start a message with @address to reach a specific Prop (for example, \"@pip fix the counter\").", "The default Prop receives messages that do not name a Prop, reply to one, or continue a recent conversation.", "Props reply only in this chat and never have direct internet access."]);
    const pb = mk("div", "cw-readbox");
    draft.members.forEach((m, k) => {
      const line = mk("div", "cw-member");
      const mp = mk("select", "inp cw-mproj");
      for (const [v, label] of [["", "choose a project"], ...d.projects.map((p) => [p.name, p.name])]) { const o = mk("option", "", label); o.value = v; mp.appendChild(o); }
      mp.value = m.project;
      mp.setAttribute("aria-label", "The project of Prop " + (k + 1));
      mp.setAttribute("data-cw", "tg-mproj-" + k);
      mp.onchange = () => {
        m.project = mp.value;
        if (!m.address && mp.value) m.address = depHallAddress(mp.value, draft.members);
        if (!draft.members.some((y) => y.project && y.project === draft.project)) draft.project = mp.value;
        again("tg-mproj-" + k);
      };
      const ad = mk("input", "inp cw-addr");
      ad.value = m.address || "";
      ad.placeholder = "address";
      ad.setAttribute("aria-label", "Address of Prop " + (k + 1) + ", typed after @");
      ad.setAttribute("data-cw", "tg-maddr-" + k);
      ad.oninput = () => { m.address = ad.value.trim().toLowerCase(); refresh(); };
      const dl = mk("label", "cw-dflt");
      const df = mk("input");
      df.type = "radio";
      df.name = "tg-default";
      df.checked = !!m.project && draft.project === m.project;
      df.disabled = !m.project;
      df.setAttribute("aria-label", "Prop " + (k + 1) + " gets the messages that name nobody");
      df.onchange = () => { draft.project = m.project; refresh(); };
      dl.appendChild(df);
      dl.appendChild(mk("span", "", "default"));
      const rm = depIconBtn(mk, "btl-icon icb", "cross", "Remove Prop " + (k + 1));
      rm.onclick = () => {
        draft.members.splice(k, 1);
        if (!draft.members.some((y) => y.project && y.project === draft.project)) draft.project = (draft.members.find((y) => y.project) || { project: "" }).project;
        if (!draft.members.length) draft.members.push({ project: "", address: "" });
        again("tg-add");
      };
      line.appendChild(mp);
      line.appendChild(mk("span", "cw-at", "@"));
      line.appendChild(ad);
      line.appendChild(dl);
      line.appendChild(rm);
      pb.appendChild(line);
    });
    if (draft.members.length < 12) {
      const add = mk("button", "btn sm", "Add a Prop");
      add.type = "button";
      add.setAttribute("data-cw", "tg-add");
      add.onclick = () => { draft.members.push({ project: "", address: "" }); again("tg-mproj-" + (draft.members.length - 1)); };
      pb.appendChild(add);
    }
    if (!d.projects.length) pb.appendChild(mk("div", "cw-sub", "No projects in PROMPIT yet."));
    pF.appendChild(pb);
    right.appendChild(pF);

    const wF = field("Who may write", [
      "Telegram user IDs of people allowed to message your Props (up to " + DEP_TG_IDS_MAX + ").",
      "A Telegram user ID is a number (not a secret), though Telegram does not display it in its app. To add yourself easily, turn Telegram on and save, send the bot the pairing code shown below, then press ↻ re-check so your name appears with an add button.",
    ]);
    const ids = mk("input", "inp cw-ids");
    ids.value = draft.ids.join(" ");
    ids.placeholder = "user IDs, separated by spaces";
    ids.setAttribute("aria-label", "Who may write: Telegram user IDs, separated by spaces");
    ids.setAttribute("data-cw", "tg-ids");
    ids.oninput = () => { draft.ids = depConnIds(ids.value); refresh(); };
    wF.appendChild(ids);
    // B4 + time-bounded pairing: open for 10 min only when requested (or while Who may write is empty); closed once saved with IDs.
    const pairUntilMs = saved.pair_until ? Date.parse(saved.pair_until) : NaN;
    const pairOpen = !!(saved.enabled && saved.code && (!saved.pair_until || (Number.isFinite(pairUntilMs) && pairUntilMs > Date.now())));
    const dirtyNow = depTgDirty(d, draft);
    if (saved.enabled && pairOpen) {
      // A code saved before the window existed has no end time: no minutes are named for it.
      const minsLeft = Number.isFinite(pairUntilMs) ? Math.max(1, Math.ceil((pairUntilMs - Date.now()) / 60000)) : 0;
      const pc = mk("div", "cw-sub");
      pc.appendChild(document.createTextNode("Pairing open" + (minsLeft ? " (" + minsLeft + " min left)" : "") + " · code: "));
      pc.appendChild(mk("b", "", saved.code));
      pc.appendChild(document.createTextNode(". Open your bot via BotFather's t.me link, send exactly this code, then press ↻ re-check so add appears beside your name."));
      wF.appendChild(pc);
      const pa = mk("div", "cw-acts");
      const nb = mk("button", "btn sm", "new code (10 min)");
      nb.type = "button";
      nb.disabled = depTgSaving || dirtyNow;
      nb.title = nb.disabled ? "Save or discard your changes first" : "Generate a fresh 10-minute pairing code";
      nb.onclick = () => depTgSave(draft, { open_pairing: true }).catch(oops);
      pa.appendChild(nb);
      const cb = mk("button", "btn sm", "close pairing");
      cb.type = "button";
      cb.disabled = depTgSaving || dirtyNow;
      cb.title = cb.disabled ? "Save or discard your changes first" : "Close pairing now so unlisted accounts are ignored";
      cb.onclick = () => depTgSave(draft, { close_pairing: true }).catch(oops);
      pa.appendChild(cb);
      wF.appendChild(pa);
      // v12.69 (S19): the courier stops taking a code that was guessed at too often (three wrong ones a person, thirty in all).
      if (st && st.pair_closed) {
        const pz = mk("div", "cw-note", "People not on the list sent this bot too many wrong codes, so this one marks nobody now. Press new code (10 min) above to generate a fresh code.");
        wF.appendChild(pz);
      }
    } else if (saved.enabled) {
      const probes = st && Number(st.strangers_today) > 0 ? " " + Number(st.strangers_today) + " unlisted probe(s) ignored today." : "";
      wF.appendChild(mk("div", "cw-sub", "Pairing is closed: unlisted accounts are ignored without being recorded." + probes));
      const pa = mk("div", "cw-acts");
      const ob = mk("button", "btn sm", "open pairing (10 min)");
      ob.type = "button";
      ob.disabled = depTgSaving || dirtyNow;
      ob.title = ob.disabled ? "Save or discard your changes first" : "Open a 10-minute pairing window with a fresh code to add another user";
      ob.onclick = () => depTgSave(draft, { open_pairing: true }).catch(oops);
      pa.appendChild(ob);
      wF.appendChild(pa);
    }
    const seen = (st && Array.isArray(st.seen) ? st.seen : []).filter((s) => s && /^\d{1,15}$/.test(String(s.id)) && !draft.ids.includes(String(s.id)));
    if (seen.length) {
      wF.appendChild(mk("div", "cw-sub", "Wrote to the bot and not on the list, newest first. add shows only beside someone who sent the current pairing code; anyone else you know, type their ID above:"));
      for (const s of seen) {
        const r = mk("div", "cw-rl");
        const holds = depTgHoldsCode(s, saved.code);
        const user = typeof s.username === "string" && /^[A-Za-z0-9_]{5,32}$/.test(s.username) ? "@" + s.username + " · " : "";
        r.appendChild(mk("span", "cw-rlab", String(s.name || "?")));
        // v12.69 (S19): wrong codes they sent for the current one, said so the operator sees who was guessing.
        const tried = !holds && s.guess_code === saved.code && Number(s.guesses) > 0 ? " · sent " + Number(s.guesses) + (Number(s.guesses) === 1 ? " wrong code" : " wrong codes") : "";
        r.appendChild(sepText(mk("span", "cw-hint"), user + "ID " + s.id + (s.at ? " · " + depTgAgo(String(s.at)) : "") + (holds ? " · sent the pairing code" : " · no pairing code") + tried));
        if (holds) {
          const b = mk("button", "btn sm", "add");
          b.type = "button";
          b.disabled = draft.ids.length >= DEP_TG_IDS_MAX;
          b.setAttribute("aria-label", "Add " + String(s.name || "?") + " (ID " + s.id + ") to who may write");
          b.onclick = () => {
            if (draft.ids.length >= DEP_TG_IDS_MAX || draft.ids.includes(String(s.id))) return;
            draft.ids.push(String(s.id));
            // B3: the first person added may command, while nobody on the list may yet.
            if (!depTgMay(draft).length) draft.may = [...(draft.may || []), String(s.id)];
            again("tg-ids");
          };
          r.appendChild(b);
        }
        wF.appendChild(r);
      }
    } else if (!draft.ids.length) {
      wF.appendChild(mk("div", "cw-sub", saved.enabled && st && st.enabled
        ? "Nobody has written to the bot yet. In Telegram, open your bot's chat, press Start, send it the pairing code, then ↻ re-check."
        : "Switch Telegram on and save first: the courier notes who writes to the bot only while it is on, and the pairing code appears here."));
    }
    right.appendChild(wF);

    // B3: May command, a tick per person on the list, as a Discord hall has. Nobody until ticked.
    const cF = field("May command", [
      "Controls who can run management commands: /props, /status, /profile <name>, /load <name>, /stop, and /help. No one has permission until checked (the first person added with add is checked automatically).",
      "Everyone on the list can still message your Props. Commands from unauthorized users are ignored and logged.",
    ]);
    const listed = depConnIds(draft.ids.join(" ")).filter((v) => /^\d{1,15}$/.test(v));
    if (!listed.length) cF.appendChild(mk("div", "cw-sub", "Nobody is on the list yet."));
    listed.forEach((id, k) => {
      const who = (st && Array.isArray(st.seen) ? st.seen : []).find((x) => x && String(x.id) === id);
      const lr = mk("label", "cw-rl");
      const cb = mk("input");
      cb.type = "checkbox";
      cb.checked = depTgMay(draft).includes(id);
      cb.setAttribute("aria-label", "ID " + id + (who ? " (" + String(who.name || "?") + ")" : "") + " may give commands");
      cb.setAttribute("data-cw", "tg-may-" + k);
      cb.onchange = () => {
        const rest = (draft.may || []).filter((v) => v !== id);
        draft.may = cb.checked ? [...rest, id] : rest;
        again("tg-may-" + k);
      };
      lr.appendChild(cb);
      lr.appendChild(mk("span", "cw-rlab", who ? String(who.name || "?") : "ID " + id));
      if (who) lr.appendChild(mk("span", "cw-hint", "ID " + id));
      cF.appendChild(lr);
    });
    right.appendChild(cF);

    const aF = field("Replies", "Controls whether Prop replies and command responses need your approval before sending.");
    const ar = mk("label", "cw-rl cw-approval");
    const ap = mk("input");
    ap.type = "checkbox";
    ap.checked = !draft.auto;
    ap.setAttribute("aria-label", "Replies in Telegram wait for my approval");
    ap.setAttribute("data-cw", "tg-approval");
    ap.onchange = () => { draft.auto = !ap.checked; again("tg-approval"); };
    ar.appendChild(ap);
    ar.appendChild(mk("span", "cw-aplab", "Replies wait for my approval"));
    aF.appendChild(ar);
    const autoText = () => draft.auto
      ? "Approval is OFF for Telegram. A reply, and PROMPIT's answer to a command, go out without you seeing them first: up to " + draft.cap + " a day, a reply up to 3,900 characters, and never with a link (that waits for you)." + (saved.auto && saved.enabled ? "" : " Not saved yet: press Save & apply.")
      : "Each reply waits in OUTBOX until you approve it, and goes when its task ends.";
    const aSub = mk("div", "cw-sub", autoText());
    aF.appendChild(aSub);
    if (draft.auto) {
      const cr = mk("div", "cw-row");
      cr.appendChild(mk("span", "cw-grow cw-rlab", "Without approval, at most"));
      const cap = mk("input", "inp cw-num");
      cap.type = "number";
      cap.min = "1";
      cap.max = "200";
      cap.value = String(draft.cap);
      cap.setAttribute("aria-label", "Telegram replies a day without approval");
      cap.setAttribute("data-cw", "tg-cap");
      cap.oninput = () => { draft.cap = Math.min(200, Math.max(1, Math.floor(Number(cap.value)) || 1)); aSub.textContent = autoText(); refresh(); };
      const cv = mk("span", "cw-capbox");
      cv.appendChild(cap);
      cv.appendChild(mk("span", "cw-unit", "a day"));
      cr.appendChild(cv);
      aF.appendChild(cr);
    }
    right.appendChild(aF);

    // v12.53: images, off until ticked.
    right.appendChild(depImagesField(field, mk, draft, "Telegram", "tg-images", refresh, ""));
    // v12.85: one video out with a reply, off until ticked; each goes the way its reply goes (8 December 2026).
    right.appendChild(depVideosField(field, mk, draft, "Telegram", "tg-videos", refresh, " In Telegram: up to 50 MB per video, and the message text is sent as its caption (950 characters maximum)."));
    // Files out: one text file or locked page, off until ticked. Label only, no sentence under it.
    right.appendChild(depFilesField(field, mk, draft, "Telegram", "tg-files", refresh));
    // v12.70: receipts and status lines, off until ticked.
    right.appendChild(depProgressField(field, mk, draft, "Telegram", "tg-progress", refresh, " In Telegram, this applies only to private chats with users on your allowed list."));

    const sF = field("Secret in courier.json", "Your bot token works like a password, so it is stored only in courier.json, which PROMPIT never reads. Press enter the token to type it directly into the courier's own window. Avoid saving tokens in Notepad or cloud-synced notes, and clear your clipboard (and Windows Clipboard History, Win+V) after pasting.");
    const sc = mk("div", "cw-secret");
    sc.appendChild(mk("div", "cw-seclab", "Bot token" + (st && st.token === "pasted" ? " (entered)" : "")));
    const code = mk("div", "cw-code");
    code.appendChild(document.createTextNode("\"telegram_bot_token\": \""));
    code.appendChild(mk("span", "cw-ph", "PASTE-THE-TELEGRAM-BOT-TOKEN"));
    code.appendChild(document.createTextNode("\""));
    sc.appendChild(code);
    if (d.courier.installed) {
      // v12.51: named as on the row and in the step ("Press enter the token"), so the step is true in the window too.
      const en = mk("button", "btn sm cw-secenter", "enter the token");
      en.type = "button";
      en.onclick = () => depSecret("telegram_bot_token").catch(oops);
      sc.appendChild(en);
    }
    sF.appendChild(sc);
    if (d.courier.installed) {
      const wa = mk("div", "cw-acts");
      const o = mk("button", "btn sm", "open courier.json");
      o.type = "button";
      o.onclick = () => act("/api/deploy/open", { what: "courier-config" }).catch(oops);
      wa.appendChild(o);
      sF.appendChild(wa);
    }
    right.appendChild(sF);
  };
  paintForm();
  refresh();
  return box;
}

/** The window's footer: where the form stands, Discard, and the one Save & apply. */
function depTgFoot(d, draft, mk) {
  const foot = $("tg-modal-foot");
  if (!foot) return;
  foot.textContent = "";
  const dirty = depTgDirty(d, draft);
  const pending = dirty || depTgNeedsApply(d);
  const state = mk("span", "cw-state");
  if (pending && !depTgSaving) state.appendChild(mk("span", "cw-dot"));
  const at = depTgSavedAt ? new Date(depTgSavedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  state.appendChild(document.createTextNode(depTgSaving ? "Saving…" : dirty ? "Changes not saved"
    : pending ? "Saved, not yet applied to the courier" : at ? "Saved at " + at : "Nothing to save"));
  foot.appendChild(state);
  foot.appendChild(depResetButton("telegram", "Telegram", d, mk, depTgSaving, (notes, bad, restart) => depAfterReset("telegram", notes, bad, restart)));
  foot.appendChild(mk("span", "grow"));
  const discard = mk("button", "cw-discard", "Discard");
  discard.type = "button";
  discard.disabled = !dirty || depTgSaving;
  discard.onclick = () => { depTgDraft = null; depTgResult = null; depTgRedraw(); };
  foot.appendChild(discard);
  const save = mk("button", "cw-save" + (depTgSaving ? " saving" : pending ? "" : " saved"));
  save.type = "button";
  save.textContent = depTgSaving ? "Saving…" : pending ? "Save & apply" : depTgSavedAt || d.courier.line === "generated" ? "✓ Saved" : "Save & apply";
  save.disabled = depTgSaving || !pending;
  save.onclick = () => depTgSave(draft).catch(oops);
  foot.appendChild(save);
}

/** Save & apply: checked here first, said in the window, then sent by NAME; the courier restarted when its
 *  permission line changed, as Discord's save does. */
async function depTgSave(draft, opts) {
  if (depTgSaving) return;
  const fail = (msg) => { if (!depTgOpen) return; depTgResult = { bad: true, notes: [msg] }; depTgScrollTop = true; depTgRedraw(); };
  const members = draft.members.filter((m) => m.project || m.address).map((m) => ({ project: m.project, address: String(m.address || "").trim().toLowerCase() }));
  const ids = depConnIds(draft.ids.join(" "));
  const may = depTgMay(draft);
  if (members.some((m) => !m.project)) { fail("Not saved: choose the project of each Prop."); return; }
  const badAddr = members.find((m) => !DEP_TG_ADDR.test(m.address));
  if (badAddr) { fail("Not saved: \"@" + badAddr.address + "\" cannot be an address. Use lower-case letters, digits, - and _, up to 32."); return; }
  if (new Set(members.map((m) => m.address)).size !== members.length) { fail("Not saved: two Props share an address."); return; }
  if (new Set(members.map((m) => m.project)).size !== members.length) { fail("Not saved: a project is listed twice."); return; }
  if (ids.some((v) => !/^\d{1,15}$/.test(v))) { fail("Not saved: a Telegram user ID is digits only (the number shown beside a name here), never a @username."); return; }
  if (ids.length > DEP_TG_IDS_MAX) { fail("Not saved: at most " + DEP_TG_IDS_MAX + " people may write: it is a private channel."); return; }
  if (draft.enabled && !members.length) { fail("Not saved: add a Prop before switching Telegram on."); return; }
  if (draft.enabled && !members.some((m) => m.project === draft.project)) { fail("Not saved: mark which Prop is the default (it gets the messages that name nobody)."); return; }
  const sent = depTgSig(draft);
  depTgSaving = true;
  depTgRedraw();
  let res;
  try {
    res = await post("/api/deploy/telegram", { telegram: { enabled: !!draft.enabled, allow_ids: ids, may_command: may, members, project: draft.project, auto_send: !!draft.auto, daily_cap: draft.cap, images: !!draft.images, progress: !!draft.progress, videos: !!draft.videos, files: !!draft.files, ...(opts && opts.open_pairing ? { open_pairing: true } : {}), ...(opts && opts.close_pairing ? { close_pairing: true } : {}) } });
  } catch (e) {
    depTgSaving = false;
    fail("Not saved: " + (e && e.message ? e.message : "PROMPIT did not answer."));
    return;
  }
  depTgSaving = false;
  if (!res.ok) { fail("Not saved: " + (res.data && res.data.error || "the settings were refused.")); return; }
  // Anything typed while the save was in flight stays as a change still to save.
  const keep = depTgDraft;
  if (depTgDraft === draft && depTgSig(draft) === sent) depTgDraft = null;
  depTgSavedAt = Date.now();
  const r = res.data, notes = [];
  if (!r.installed) notes.push("Saved in PROMPIT only: the courier is not set up yet, so nothing was written to its folder. Set it up under PHONE ALERTS, then press Save & apply again.");
  if (r.line_refused) notes.push((r.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT left it alone. It reads: " + r.line_refused.current);
  if (r.refused && r.refused.length) notes.push("Not reached, because their folder path cannot go in the permission line: " + r.refused.map((x) => x.project + " (" + x.why + ")").join(", ") + ".");
  if (r.installed && draft.enabled && !ids.length) notes.push("Telegram is on and listening for you: in Telegram, open your bot's chat, press Start and send it the pairing code shown under Who may write, then ↻ re-check and add yourself there.");
  if (depTgOpen) { depTgResult = { bad: false, notes }; if (notes.length) depTgScrollTop = true; }
  const before = depTgDrawn;
  let reloaded = false;
  try { await loadDeploy(); reloaded = depTgDrawn !== before; } catch { /* said below */ }
  if (!reloaded && depTgOpen) {
    if (depTgDraft === null) depTgDraft = keep;
    depTgResult = { bad: false, notes: notes.concat(["Saved. DEPLOY could not be read again just now, so what is shown may be out of date: press ↻ re-check."]) };
    depTgScrollTop = true;
    depTgRedraw();
  }
  if (r.restart_needed) {
    depTgRestarting = true;
    depTgRedraw();
    const rr = await depCourierRestart();
    depTgRestarting = false;
    if (depTgOpen) {
      const was = depTgResult || { bad: false, notes: [] };
      depTgResult = { bad: was.bad || !rr.ok, notes: was.notes.concat(["The courier's permission line changed. " + rr.text]) };
      depTgScrollTop = true;
    }
    await loadDeploy().catch(() => {});
    depTgRedraw();
  }
}

/* ---- DEPLOY, SLACK ----
 * A private chat between the operator and their Props through a Slack app of their own, on Telegram's rules: @address
 * routing, the commands PROMPIT answers itself, the conversation rule, a default Prop. Text only for now. The courier
 * opens a direct message with each person on the list and reads only those, so nobody else's messages are ever read.
 * The app is made from PROMPIT's manifest (shown here to copy); its bot token goes into courier.json from the courier's
 * own window (depSecret), never through this page. Its own window, in Telegram's design. Text and elements only. */
let depSlOpen = false;
/** The window's unsaved choices while it is open: Props by project NAME, the member IDs, the rule and its cap. */
let depSlDraft = null;
/** What the window's last save or restart said, shown in it: { bad, notes }. */
let depSlResult = null;
let depSlSavedAt = 0;
let depSlSaving = false;
let depSlRestarting = false;
/** The answer and the helpers the window was last drawn from, so it can draw itself again. */
let depSlCtx = null;
/** How many times the window has been drawn; a save checks that the reload drew it again. */
let depSlDrawn = 0;
/** Set when a result is drawn, so the window scrolls up to where it is said. */
let depSlScrollTop = false;
/** What copy last said beside the manifest: "", "copied" or "failed". */
let depSlCopied = "";
/** A Slack member ID: the server's rule (SLACK_ID_RE in prompit_state.ts). */
const DEP_SL_ID = /^[UW][A-Z0-9]{2,20}$/;
/** At most this many people may write: one direct message each, read every pass (SLACK_ALLOW_MAX). */
const DEP_SL_IDS_MAX = 5;

/** Member IDs as typed: split, upper-cased (Slack shows them in capitals), each once. Pure. */
function depSlIds(text) { return depConnIds(String(text || "").toUpperCase()); }

/** The saved settings in the window's shape. Pure. */
function depSlSaved(d) {
  const t = (d.connectors && d.connectors.slack) || {};
  return {
    enabled: !!t.enabled,
    members: (t.members || []).map((m) => ({ project: m.project || "", address: m.address || "" })),
    project: t.project || "",
    ids: (t.allow_ids || []).map(String),
    may: (t.may_command || []).map(String),
    auto: !!t.auto_send,
    cap: Number(t.daily_cap) || 20,
    progress: !!t.progress,
  };
}

/** Who may give commands, as Save & apply sends it: only people on the list, each once, sorted. Pure. */
function depSlMay(x) {
  const ids = depSlIds(x.ids.join(" "));
  return depSlIds((x.may || []).join(" ")).filter((v) => ids.includes(v)).sort();
}

/** Settings as a string to compare: what Save & apply would send. A Prop row left empty is not a setting. Pure. */
function depSlSig(x) {
  return JSON.stringify({
    e: !!x.enabled, p: x.project || "", a: !!x.auto, c: Number(x.cap) || 20, g: !!x.progress,
    m: x.members.filter((m) => m.project || m.address).map((m) => [m.project, String(m.address || "").trim().toLowerCase()]),
    i: depSlIds(x.ids.join(" ")).sort(),
    y: depSlMay(x),
  });
}

/** Whether the draft differs from what is saved. Pure. */
function depSlDirty(d, draft) { return !!draft && depSlSig(draft) !== depSlSig(depSlSaved(d)); }

/** Saved on, but never applied to an installed courier (saved before it was set up): the press is still needed. */
function depSlNeedsApply(d) {
  return !!d.courier.installed && d.courier.line === "shipped" && !!(d.connectors.slack && d.connectors.slack.enabled);
}

/** Slack's setup as steps, ticked from what is SAVED and what the courier REPORTS. Given the window's draft, the step
 *  the form settles ticks from it, and the steps that need a save only once nothing is left unsaved. Pure. */
function depSlSteps(d, draft) {
  const st = d.courier.status && d.courier.status.slack;
  const saved = depSlSaved(d), x = draft || saved, dirty = depSlDirty(d, draft);
  const token = st ? st.token : undefined;
  const props = x.members.some((m) => m.project && DEP_TG_ADDR.test(String(m.address || "").trim().toLowerCase())) && x.members.some((m) => m.project && m.project === x.project);
  const ids = depSlIds(x.ids.join(" "));
  return [
    { ok: !!d.courier.installed, title: "Set up the courier", text: "Set up the courier under PHONE ALERTS",
      help: "All Slack messages pass through the courier, just like Telegram. PROMPIT never connects to Slack directly, and Props have no internet access." },
    { ok: token === "pasted" ? true : null, title: "Make the app", tag: "slack", text: "Press [[copy]] under App manifest. Open {{slack-apps}}, press [[Create New App]] if Slack shows it, choose [[From a manifest]], pick your workspace (use a dedicated personal workspace rather than a shared or employer workspace), paste the manifest over what is there, then [[Next]] and [[Create]]",
      help: "The manifest requests only four permissions: reading, opening, and replying in direct messages with the app, and adding the 👀 mark there (used only with Show progress). It cannot read workspace channels and needs no public server address. Keep Public Distribution OFF, and avoid employer or shared workspaces where workspace owners can export DMs." },
    { ok: token === "pasted" ? true : null, title: "Install it", tag: "slack", text: "In the app's settings, open [[Install App]], press [[Install to Workspace]] and allow it. Copy the [[Bot User OAuth Token]] it shows (it starts with xoxb-)",
      help: "Installs the app into your workspace (requiring admin approval if your workspace restricts apps). The bot token works like a password." },
    { ok: token === "pasted", title: "Enter its token", text: "Press [[enter the token]]. In the window that opens, paste the token and press [[Enter]]; it shows as stars",
      help: "Saves your Slack bot token directly through the courier's own window into courier.json, so PROMPIT never reads or handles the token. Avoid saving tokens in Notepad or cloud-synced notes, and clear your clipboard (and Windows Clipboard History, Win+V) after pasting." },
    { ok: props, title: "Add Props", text: "Under Props, choose a project for each Prop, give it an @address, and mark one as the default",
      help: "Start a message with @address to reach a specific Prop (for example, \"@pip fix the counter\"). Messages without an address go to the Prop you messaged in the last 30 minutes, or the default Prop." },
    { ok: ids.length > 0 && ids.every((v) => DEP_SL_ID.test(v)), title: "Add yourself", tag: "slack", text: "In Slack, open your profile, press [[⋮]] (More), then [[Copy member ID]]. Paste it under Who may write",
      help: "Slack member IDs start with U or W. The courier opens direct messages only with the people listed here (up to " + DEP_SL_IDS_MAX + ") and reads nothing else." },
    { ok: saved.enabled && !dirty, title: "Switch it on and save", text: "Tick [[Slack on]], then press [[Save & apply]]",
      help: "Starts checking Slack for new direct messages on the courier's next pass. Older messages sent before enabling are ignored." },
    // Only while the courier reports the 👀 mark refused for a missing permission (an app made before Show progress).
    ...(saved.progress && st && st.progress === true && st.receipt_missing_scope === true ? [
      { ok: false, go: true, title: "Update the app", tag: "slack", text: "Press [[copy]] under App manifest. In the app's settings, open [[App Manifest]], paste it over what is there and save, then open [[Install App]], install it again and allow it",
        help: "Show progress adds one permission, reactions:write, for the 👀 mark. Until the app is updated, messages and status lines still go; only the mark is missing. If Slack then shows a new bot token, press enter the token again." },
    ] : []),
    { ok: null, optional: true, title: "Try it", tag: "slack", text: "In Slack, open the app under [[Apps]] and send it [[!help]] in its [[Messages]] tab. PROMPIT answers with its commands" + (saved.auto ? "" : ", once you approve the answer in the default Prop's OUTBOX"),
      help: "Because Slack reserves / for its own slash commands, PROMPIT uses ! here (!props, !status, !profile <name>, !load <name>, !stop, !help). These are answered directly by PROMPIT's code, never an AI model." },
  ];
}

/** The DEPLOY row: on or off, what the courier says, and what is wrong, in words. */
function depSlackRow(d, ctx) {
  const { mk, row, act } = ctx;
  const t = d.connectors.slack || null, st = d.courier.status && d.courier.status.slack;
  let state = "off", sub = "Off";
  if (t && t.enabled) {
    const problems = [];
    const said = (v) => typeof v === "string" && v !== "" && v !== "(withheld)";
    if (!d.courier.installed) problems.push("set up the courier first (PHONE ALERTS)");
    else if (d.courier.alive === false) problems.push("the courier is not running, so nothing comes from Slack or goes to it: press Courier in DEPLOY, then start");
    else if (!st) problems.push(d.courier.running_current === false
      ? "the courier runs older code, which has no Slack: press Courier in DEPLOY, then update code if it shows, otherwise restart"
      : "the courier has not reported Slack yet: wait for its next check (about 15 seconds), then press ↻ re-check");
    else {
      if (st.enabled === false) problems.push("the courier has not picked Slack up yet: wait for its next check, then press ↻ re-check");
      if (st.token === "missing") problems.push("no bot token entered yet: press enter the token");
      else if (st.token === "not a token") problems.push("the bot token in courier.json is not usable" + (said(st.token_why) ? ": " + st.token_why : ""));
      if (st.restart_needed) problems.push("the courier's permission line changed: press Courier in DEPLOY, then restart, so it may reach Slack" + (Array.isArray(st.unreadable) && st.unreadable.length ? " and the outbox of " + st.unreadable.join(", ") : ""));
      if (st.reading === false && said(st.last_error)) problems.push("cannot read the app's messages: " + st.last_error.replace(/^\S+\s/, ""));
      // Show progress, as Telegram's: a courier that has not picked the switch up, or why it cannot give the 👀 mark.
      if (t.progress && st.reading === true && st.progress !== true) problems.push("the courier has not picked up Show progress yet: wait for its next check, then press ↻ re-check; if it stays, press Courier in DEPLOY, then update code");
      else if (t.progress && said(st.receipt_problem)) problems.push("no 👀 mark: " + st.receipt_problem);
    }
    if (d.courier.line === "hand-edited") problems.push((d.courier.launcher || "courier.bat") + " was edited by hand, so PROMPIT left it alone");
    state = problems.length ? "warn" : "ok";
    sub = "On" + (st && said(st.team) ? " · " + st.team : "") + " · " + t.members.length + " Prop(s) · " + (t.allow_ids || []).length + " person(s) may write, " + (t.may_command || []).length + " may command" +
      (t.auto_send ? " · replies go out without approval" : "") +
      (t.progress ? " · progress shown" : "") +
      (st && st.today ? " · today " + st.today.sent + " sent, " + st.today.failed + " not sent" : "") +
      (problems.length ? " · " + problems.join("; ") : "");
  }
  const edit = mk("button", "btn sm", "edit");
  edit.onclick = () => { depSlOpen = true; DEP_GUIDE_HELP.clear(); depSlShow(d, mk, act); };
  row(state, "Slack", [
    "Sets up a private text chat with your Props through your own Slack app (in its Messages tab). Start a message with @address to reach a specific Prop; messages without one go to the Prop you last messaged or your default Prop.",
    "*Only approved members are read. The courier opens a direct message only with the people you list and reads nothing else in your Slack workspace.",
    "*Replies wait for your approval by default. Every Prop reply stays in OUTBOX until you approve it and sends when the task ends, unless you turn off approval for Slack (within your daily limit, and never with web links). Props never access the internet; the courier delivers all messages.",
    "Control commands (!props, !status, !profile, !load, !stop, !help, using ! because Slack reserves /) work only for users checked under May command and are answered directly by PROMPIT's code, never by an AI model.",
  ], sub, [edit], !!(t && t.enabled), null, { guide: depSlSteps(d), list: false, nextPrefix: "Press [[edit]], then: " });
  if (depSlOpen) depSlShow(d, mk, act);
}

/** Draw the window from DEPLOY's answer, keeping the draft, where it was scrolled to and the caret. */
function depSlShow(d, mk, act) {
  depSlCtx = { d, mk, act };
  depSlDrawn++;
  const body = $("sl-modal-body");
  const keep = body.scrollTop || 0;
  const a = /** @type {HTMLInputElement|null} */ (typeof document !== "undefined" ? document.activeElement : null);
  const key = a && a.getAttribute && body.contains && body.contains(a) ? a.getAttribute("data-cw") : null;
  const sel = key && typeof a.selectionStart === "number" ? [a.selectionStart, a.selectionEnd] : null;
  body.textContent = "";
  body.appendChild(depSlEditor(d, mk, act));
  body.scrollTop = depSlScrollTop ? 0 : keep;
  depSlScrollTop = false;
  if (key && body.querySelector) {
    const back = body.querySelector("[data-cw=\"" + key + "\"]");
    if (back) { back.focus(); if (sel && back.setSelectionRange) back.setSelectionRange(sel[0], sel[1]); }
  }
  $("sl-modal").classList.remove("hidden");
}

function depSlRedraw() {
  if (depSlOpen && depSlCtx) depSlShow(depSlCtx.d, depSlCtx.mk, depSlCtx.act);
}

/** Close the window; what was not saved is dropped. */
function depSlClose() {
  depSlOpen = false;
  depSlDraft = null;
  depSlResult = null;
  depSlCtx = null;
  depSlCopied = "";
  DEP_GUIDE_HELP.clear();
  $("sl-modal").classList.add("hidden");
  $("sl-modal-body").textContent = "";
  $("sl-modal-foot").textContent = "";
}

/** ✕ and Esc: with changes not saved, ask first. A save in flight finishes first. */
async function depSlRequestClose() {
  if (depSlSaving) return;
  if (depSlCtx && depSlDirty(depSlCtx.d, depSlDraft) && !await prompitConfirm("Close without saving?", "Your changes are not saved. Closing the window drops them.", "CLOSE", true)) return;
  depSlClose();
}

function depSlRecheck() { return depRecheck("sl-recheck"); }

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.defaultPrevented && depSlOpen) { e.preventDefault(); depSlRequestClose().catch(oops); }
});

/** Whether the courier needs a restart to be current for Slack: older code running, or its report asks. Pure. */
function depSlNeedsRestart(d) {
  const st = d.courier.status && d.courier.status.slack;
  return !!d.courier.installed && d.courier.alive !== false && d.courier.code_current !== false &&
    (d.courier.running_current === false || !!(st && st.restart_needed));
}

/** The window's own restart: the Courier window's press, said in the window. */
async function depSlRestartPress() {
  if (depSlRestarting) return;
  depSlRestarting = true;
  depSlRedraw();
  const rr = await depCourierRestart();
  depSlRestarting = false;
  if (depSlOpen) { depSlResult = { bad: !rr.ok, notes: [rr.text] }; depSlScrollTop = true; }
  await loadDeploy().catch(() => {});
  depSlRedraw();
}

/** The window: the steps on the left, the form on the right. */
function depSlEditor(d, mk, act) {
  const draft = depSlDraft || (depSlDraft = depSlSaved(d));
  if (!draft.members.length) draft.members.push({ project: "", address: "" });
  const st = d.courier.status && d.courier.status.slack;
  const box = mk("div", "cw");
  const left = mk("div", "cw-steps"), right = mk("div", "cw-form");
  box.appendChild(left);
  box.appendChild(right);
  const refresh = () => { depGuidePaint(left, depSlSteps(d, draft), mk, true); depSlFoot(d, draft, mk); };
  // A control drawn again keeps the keyboard (data-cw).
  const again = (key) => {
    paintForm();
    refresh();
    const back = right.querySelector ? right.querySelector("[data-cw=\"" + key + "\"]") : null;
    if (back && back.focus) back.focus();
  };
  const field = (label, sub) => {
    const f = mk("div", "cw-field");
    const lab = mk("div", "cw-label", label);
    if (sub) lab.appendChild(cwHelp(mk, Array.isArray(sub) ? sub : [sub], label));
    f.appendChild(lab);
    return f;
  };
  const paintForm = () => {
    right.textContent = "";
    if (depSlResult && depSlResult.notes.length) {
      const note = mk("div", "cw-note" + (depSlResult.bad ? " bad" : ""));
      for (const l of depSlResult.notes) note.appendChild(mk("p", "", l));
      right.appendChild(note);
    }
    if (depSlRestarting) right.appendChild(mk("div", "cw-note", "Restarting the courier… It takes up to a minute: PROMPIT waits for the courier to report back."));
    else if (depSlNeedsRestart(d)) {
      const rn = mk("div", "cw-note");
      rn.appendChild(mk("p", "", d.courier.running_current === false ? "The courier still runs older code than the code in its folder." : "The courier says its permission line grants less than these settings need."));
      const rb = mk("button", "btn sm", "restart courier");
      rb.type = "button";
      rb.onclick = () => depSlRestartPress().catch(oops);
      rn.appendChild(rb);
      right.appendChild(rn);
    }
    if (d.courier.installed && d.courier.line === "hand-edited") {
      right.appendChild(mk("div", "cw-note", (d.courier.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT leaves it alone: Save & apply stores your settings but cannot change what the courier may reach."));
    }

    const onF = mk("label", "cw-field cw-row");
    const onT = mk("span", "cw-grow");
    const onLab = mk("span", "cw-label", "Slack on");
    onT.appendChild(onLab);
    const sw = mk("input", "cw-switch");
    sw.type = "checkbox";
    sw.checked = !!draft.enabled;
    sw.setAttribute("role", "switch");
    sw.setAttribute("data-cw", "sl-switch");
    sw.onchange = () => { draft.enabled = sw.checked; refresh(); };
    onF.appendChild(onT);
    onF.appendChild(sw);
    right.appendChild(onF);

    // The manifest, to copy into Slack's "From a manifest". PROMPIT's own text (SLACK_MANIFEST), shown as text.
    const mF = field("App manifest", ["A template Slack uses to create your app with its name and exact permissions (opening, reading, and replying in direct messages). Contains no private keys or secrets."]);
    const man = String(d.slack_manifest || "");
    const mc = mk("div", "cw-code", man || "(DEPLOY gave no manifest: press ↻ re-check)");
    mF.appendChild(mc);
    const ma = mk("div", "cw-acts");
    const cp = mk("button", "btn sm", depSlCopied === "copied" ? "✓ copied" : "copy");
    cp.type = "button";
    cp.disabled = !man;
    cp.setAttribute("data-cw", "sl-copy");
    cp.onclick = () => {
      Promise.resolve().then(() => navigator.clipboard.writeText(man))
        .then(() => { depSlCopied = "copied"; }, () => { depSlCopied = "failed"; })
        .then(() => again("sl-copy")).catch(oops);
    };
    ma.appendChild(cp);
    if (depSlCopied === "failed") ma.appendChild(mk("span", "cw-hint", "The clipboard refused: select the text above and copy it."));
    mF.appendChild(ma);
    right.appendChild(mF);

    const pF = field("Props", ["Start a message with @address to reach a specific Prop (for example, \"@pip fix the counter\").", "The default Prop receives messages that do not name a Prop or continue a recent conversation.", "Props reply only in this chat and never have direct internet access."]);
    const pb = mk("div", "cw-readbox");
    draft.members.forEach((m, k) => {
      const line = mk("div", "cw-member");
      const mp = mk("select", "inp cw-mproj");
      for (const [v, label] of [["", "choose a project"], ...d.projects.map((p) => [p.name, p.name])]) { const o = mk("option", "", label); o.value = v; mp.appendChild(o); }
      mp.value = m.project;
      mp.setAttribute("aria-label", "The project of Prop " + (k + 1));
      mp.setAttribute("data-cw", "sl-mproj-" + k);
      mp.onchange = () => {
        m.project = mp.value;
        if (!m.address && mp.value) m.address = depHallAddress(mp.value, draft.members);
        if (!draft.members.some((y) => y.project && y.project === draft.project)) draft.project = mp.value;
        again("sl-mproj-" + k);
      };
      const ad = mk("input", "inp cw-addr");
      ad.value = m.address || "";
      ad.placeholder = "address";
      ad.setAttribute("aria-label", "Address of Prop " + (k + 1) + ", typed after @");
      ad.setAttribute("data-cw", "sl-maddr-" + k);
      ad.oninput = () => { m.address = ad.value.trim().toLowerCase(); refresh(); };
      const dl = mk("label", "cw-dflt");
      const df = mk("input");
      df.type = "radio";
      df.name = "sl-default";
      df.checked = !!m.project && draft.project === m.project;
      df.disabled = !m.project;
      df.setAttribute("aria-label", "Prop " + (k + 1) + " gets the messages that name nobody");
      df.onchange = () => { draft.project = m.project; refresh(); };
      dl.appendChild(df);
      dl.appendChild(mk("span", "", "default"));
      const rm = depIconBtn(mk, "btl-icon icb", "cross", "Remove Prop " + (k + 1));
      rm.onclick = () => {
        draft.members.splice(k, 1);
        if (!draft.members.some((y) => y.project && y.project === draft.project)) draft.project = (draft.members.find((y) => y.project) || { project: "" }).project;
        if (!draft.members.length) draft.members.push({ project: "", address: "" });
        again("sl-add");
      };
      line.appendChild(mp);
      line.appendChild(mk("span", "cw-at", "@"));
      line.appendChild(ad);
      line.appendChild(dl);
      line.appendChild(rm);
      pb.appendChild(line);
    });
    if (draft.members.length < 12) {
      const add = mk("button", "btn sm", "Add a Prop");
      add.type = "button";
      add.setAttribute("data-cw", "sl-add");
      add.onclick = () => { draft.members.push({ project: "", address: "" }); again("sl-mproj-" + (draft.members.length - 1)); };
      pb.appendChild(add);
    }
    if (!d.projects.length) pb.appendChild(mk("div", "cw-sub", "No projects in PROMPIT yet."));
    pF.appendChild(pb);
    right.appendChild(pF);

    const wF = field("Who may write", [
      "Slack member IDs of people allowed to message your Props (up to " + DEP_SL_IDS_MAX + ").",
      "A member ID is not a secret. In Slack, open your profile, click ⋮ (More), and select Copy member ID. It starts with U or W.",
    ]);
    const ids = mk("input", "inp cw-ids");
    ids.value = draft.ids.join(" ");
    ids.placeholder = "member IDs, separated by spaces";
    ids.setAttribute("aria-label", "Who may write: Slack member IDs, separated by spaces");
    ids.setAttribute("data-cw", "sl-ids");
    wF.appendChild(ids);
    // What is wrong with the list, and May command's ticks, drawn again as it is typed; the field itself is never
    // redrawn, so typing is never interrupted.
    const idsSay = mk("div");
    wF.appendChild(idsSay);
    right.appendChild(wF);
    const cF = field("May command", [
      "Controls who can run management commands: !props, !status, !profile <name>, !load <name>, !stop, and !help (uses ! because Slack reserves /). The first person you list is checked automatically.",
      "Everyone on the list can still message your Props. Commands from unauthorized users are ignored and logged.",
    ]);
    const mayBox = mk("div");
    cF.appendChild(mayBox);
    right.appendChild(cF);
    const paintIds = () => {
      idsSay.textContent = "";
      mayBox.textContent = "";
      const typed = depSlIds(draft.ids.join(" "));
      const wrong = typed.filter((v) => !DEP_SL_ID.test(v));
      if (wrong.length) idsSay.appendChild(mk("div", "cw-sub", "Not a member ID: " + wrong.join(", ") + ". A member ID starts with U or W, then capital letters and digits."));
      else if (typed.length > DEP_SL_IDS_MAX) idsSay.appendChild(mk("div", "cw-sub", "At most " + DEP_SL_IDS_MAX + " people: it is a private chat."));
      const listed = typed.filter((v) => DEP_SL_ID.test(v));
      if (!listed.length) mayBox.appendChild(mk("div", "cw-sub", "Nobody is on the list yet."));
      listed.forEach((id, k) => {
        const lr = mk("label", "cw-rl");
        const cb = mk("input");
        cb.type = "checkbox";
        cb.checked = depSlMay(draft).includes(id);
        cb.setAttribute("aria-label", "Member " + id + " may give commands");
        cb.setAttribute("data-cw", "sl-may-" + k);
        cb.onchange = () => {
          const rest = (draft.may || []).filter((v) => v !== id);
          draft.may = cb.checked ? [...rest, id] : rest;
          refresh();
        };
        lr.appendChild(cb);
        lr.appendChild(mk("span", "cw-rlab", id));
        mayBox.appendChild(lr);
      });
    };
    ids.oninput = () => {
      draft.ids = depSlIds(ids.value);
      // While nobody on the list may command, the first member ID on it may (Telegram's rule for the first person, B3).
      const first = draft.ids.find((v) => DEP_SL_ID.test(v));
      if (first && !depSlMay(draft).length) draft.may = [first];
      paintIds();
      refresh();
    };
    paintIds();

    const aF = field("Replies", "Controls whether Prop replies and command responses need your approval before sending.");
    const ar = mk("label", "cw-rl cw-approval");
    const ap = mk("input");
    ap.type = "checkbox";
    ap.checked = !draft.auto;
    ap.setAttribute("aria-label", "Replies in Slack wait for my approval");
    ap.setAttribute("data-cw", "sl-approval");
    ap.onchange = () => { draft.auto = !ap.checked; again("sl-approval"); };
    ar.appendChild(ap);
    ar.appendChild(mk("span", "cw-aplab", "Replies wait for my approval"));
    aF.appendChild(ar);
    const saved = depSlSaved(d);
    const autoText = () => draft.auto
      ? "Approval is OFF for Slack. A reply, and PROMPIT's answer to a command, go out without you seeing them first: up to " + draft.cap + " a day, a reply up to 3,900 characters, and never with a link (that waits for you)." + (saved.auto && saved.enabled ? "" : " Not saved yet: press Save & apply.")
      : "Each reply waits in OUTBOX until you approve it, and goes when its task ends.";
    const aSub = mk("div", "cw-sub", autoText());
    aF.appendChild(aSub);
    if (draft.auto) {
      const cr = mk("div", "cw-row");
      cr.appendChild(mk("span", "cw-grow cw-rlab", "Without approval, at most"));
      const cap = mk("input", "inp cw-num");
      cap.type = "number";
      cap.min = "1";
      cap.max = "200";
      cap.value = String(draft.cap);
      cap.setAttribute("aria-label", "Slack replies a day without approval");
      cap.setAttribute("data-cw", "sl-cap");
      cap.oninput = () => { draft.cap = Math.min(200, Math.max(1, Math.floor(Number(cap.value)) || 1)); aSub.textContent = autoText(); refresh(); };
      const cv = mk("span", "cw-capbox");
      cv.appendChild(cap);
      cv.appendChild(mk("span", "cw-unit", "a day"));
      cr.appendChild(cv);
      aF.appendChild(cr);
    }
    right.appendChild(aF);

    // Receipts and status lines, off until ticked: the same switch as Discord's and Telegram's.
    right.appendChild(depProgressField(field, mk, draft, "Slack", "sl-progress", refresh, " In Slack: only in the direct messages of the people on the list."));

    const sF = field("Secret in courier.json", "Your bot token works like a password, so it is stored only in courier.json, which PROMPIT never reads. Press enter the token to type it directly into the courier's own window. Avoid saving tokens in Notepad or cloud-synced notes, and clear your clipboard (and Windows Clipboard History, Win+V) after pasting.");
    const sc = mk("div", "cw-secret");
    sc.appendChild(mk("div", "cw-seclab", "Bot token" + (st && st.token === "pasted" ? " (entered)" : "")));
    const code = mk("div", "cw-code");
    code.appendChild(document.createTextNode("\"slack_bot_token\": \""));
    code.appendChild(mk("span", "cw-ph", "PASTE-THE-SLACK-BOT-TOKEN"));
    code.appendChild(document.createTextNode("\""));
    sc.appendChild(code);
    if (d.courier.installed) {
      const en = mk("button", "btn sm cw-secenter", "enter the token");
      en.type = "button";
      en.onclick = () => depSecret("slack_bot_token").catch(oops);
      sc.appendChild(en);
    }
    sF.appendChild(sc);
    if (d.courier.installed) {
      const wa = mk("div", "cw-acts");
      const o = mk("button", "btn sm", "open courier.json");
      o.type = "button";
      o.onclick = () => act("/api/deploy/open", { what: "courier-config" }).catch(oops);
      wa.appendChild(o);
      sF.appendChild(wa);
    }
    right.appendChild(sF);
  };
  paintForm();
  refresh();
  return box;
}

/** The window's footer: where the form stands, Reset, Discard, and the one Save & apply. */
function depSlFoot(d, draft, mk) {
  const foot = $("sl-modal-foot");
  if (!foot) return;
  foot.textContent = "";
  const dirty = depSlDirty(d, draft);
  const pending = dirty || depSlNeedsApply(d);
  const state = mk("span", "cw-state");
  if (pending && !depSlSaving) state.appendChild(mk("span", "cw-dot"));
  const at = depSlSavedAt ? new Date(depSlSavedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  state.appendChild(document.createTextNode(depSlSaving ? "Saving…" : dirty ? "Changes not saved"
    : pending ? "Saved, not yet applied to the courier" : at ? "Saved at " + at : "Nothing to save"));
  foot.appendChild(state);
  foot.appendChild(depResetButton("slack", "Slack", d, mk, depSlSaving, (notes, bad, restart) => depAfterReset("slack", notes, bad, restart)));
  foot.appendChild(mk("span", "grow"));
  const discard = mk("button", "cw-discard", "Discard");
  discard.type = "button";
  discard.disabled = !dirty || depSlSaving;
  discard.onclick = () => { depSlDraft = null; depSlResult = null; depSlRedraw(); };
  foot.appendChild(discard);
  const save = mk("button", "cw-save" + (depSlSaving ? " saving" : pending ? "" : " saved"));
  save.type = "button";
  save.textContent = depSlSaving ? "Saving…" : pending ? "Save & apply" : depSlSavedAt || d.courier.line === "generated" ? "✓ Saved" : "Save & apply";
  save.disabled = depSlSaving || !pending;
  save.onclick = () => depSlSave(draft).catch(oops);
  foot.appendChild(save);
}

/** Save & apply: checked here first, said in the window, then sent by NAME; the courier restarted when its permission
 *  line changed, as Telegram's save does. */
async function depSlSave(draft) {
  if (depSlSaving) return;
  const fail = (msg) => { if (!depSlOpen) return; depSlResult = { bad: true, notes: [msg] }; depSlScrollTop = true; depSlRedraw(); };
  const members = draft.members.filter((m) => m.project || m.address).map((m) => ({ project: m.project, address: String(m.address || "").trim().toLowerCase() }));
  const ids = depSlIds(draft.ids.join(" "));
  const may = depSlMay(draft);
  if (members.some((m) => !m.project)) { fail("Not saved: choose the project of each Prop."); return; }
  const badAddr = members.find((m) => !DEP_TG_ADDR.test(m.address));
  if (badAddr) { fail("Not saved: \"@" + badAddr.address + "\" cannot be an address. Use lower-case letters, digits, - and _, up to 32."); return; }
  if (new Set(members.map((m) => m.address)).size !== members.length) { fail("Not saved: two Props share an address."); return; }
  if (new Set(members.map((m) => m.project)).size !== members.length) { fail("Not saved: a project is listed twice."); return; }
  if (ids.some((v) => !DEP_SL_ID.test(v))) { fail("Not saved: a Slack member ID starts with U or W, then capital letters and digits (in Slack: your profile, ⋮, Copy member ID)."); return; }
  if (ids.length > DEP_SL_IDS_MAX) { fail("Not saved: at most " + DEP_SL_IDS_MAX + " people may write: it is a private chat."); return; }
  if (draft.enabled && !members.length) { fail("Not saved: add a Prop before switching Slack on."); return; }
  if (draft.enabled && !members.some((m) => m.project === draft.project)) { fail("Not saved: mark which Prop is the default (it gets the messages that name nobody)."); return; }
  if (draft.enabled && !ids.length) { fail("Not saved: add your member ID under Who may write before switching Slack on."); return; }
  const sent = depSlSig(draft);
  depSlSaving = true;
  depSlRedraw();
  let res;
  try {
    res = await post("/api/deploy/slack", { slack: { enabled: !!draft.enabled, allow_ids: ids, may_command: may, members, project: draft.project, auto_send: !!draft.auto, daily_cap: draft.cap, progress: !!draft.progress } });
  } catch (e) {
    depSlSaving = false;
    fail("Not saved: " + (e && e.message ? e.message : "PROMPIT did not answer."));
    return;
  }
  depSlSaving = false;
  if (!res.ok) { fail("Not saved: " + (res.data && res.data.error || "the settings were refused.")); return; }
  // Anything typed while the save was in flight stays as a change still to save.
  const keep = depSlDraft;
  if (depSlDraft === draft && depSlSig(draft) === sent) depSlDraft = null;
  depSlSavedAt = Date.now();
  const r = res.data, notes = [];
  if (!r.installed) notes.push("Saved in PROMPIT only: the courier is not set up yet, so nothing was written to its folder. Set it up under PHONE ALERTS, then press Save & apply again.");
  if (r.line_refused) notes.push((r.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT left it alone. It reads: " + r.line_refused.current);
  if (r.refused && r.refused.length) notes.push("Not reached, because their folder path cannot go in the permission line: " + r.refused.map((x) => x.project + " (" + x.why + ")").join(", ") + ".");
  if (depSlOpen) { depSlResult = { bad: false, notes }; if (notes.length) depSlScrollTop = true; }
  const before = depSlDrawn;
  let reloaded = false;
  try { await loadDeploy(); reloaded = depSlDrawn !== before; } catch { /* said below */ }
  if (!reloaded && depSlOpen) {
    if (depSlDraft === null) depSlDraft = keep;
    depSlResult = { bad: false, notes: notes.concat(["Saved. DEPLOY could not be read again just now, so what is shown may be out of date: press ↻ re-check."]) };
    depSlScrollTop = true;
    depSlRedraw();
  }
  if (r.restart_needed) {
    depSlRestarting = true;
    depSlRedraw();
    const rr = await depCourierRestart();
    depSlRestarting = false;
    if (depSlOpen) {
      const was = depSlResult || { bad: false, notes: [] };
      depSlResult = { bad: was.bad || !rr.ok, notes: was.notes.concat(["The courier's permission line changed. " + rr.text]) };
      depSlScrollTop = true;
    }
    await loadDeploy().catch(() => {});
    depSlRedraw();
  }
}

/* ---- DEPLOY, EMAIL (v12.50) ----
 * A separate Gmail account for PROMPIT: the operator's own emails, authenticated by Gmail, become a Prop's task (an
 * @address first in the subject, else the default Prop; no commands by email), and anyone else's mail is a support
 * question for ONE project the operator picks. The app password goes into courier.json from the courier's own window
 * (depSecret), never through this page; the account's address is not a secret. Its own window, in the Discord window's
 * design: the steps (depGuidePaint), the form, one Save & apply. Text and elements only. */
let depEmOpen = false;
/** The window's unsaved choices while it is open: Props and the support project by NAME. */
let depEmDraft = null;
/** What the window's last save or restart said, shown in it: { bad, notes }. */
let depEmResult = null;
let depEmSavedAt = 0;
let depEmSaving = false;
let depEmRestarting = false;
let depEmCtx = null;
let depEmDrawn = 0;
let depEmScrollTop = false;
/** An email address as the server takes one (EMAIL_ADDRESS_RE). */
const DEP_EM_RE = /^[^\s@<>,;"'()[\]\\]+@[^\s@<>,;"'()[\]\\]+\.[^\s@<>,;"'()[\]\\]+$/;
const DEP_EM_MINE_MAX = 5;

/** The saved settings in the window's shape. Pure. */
function depEmSaved(d) {
  const e = (d.connectors && d.connectors.email) || {};
  const s = e.support || null;
  return {
    enabled: !!e.enabled,
    address: e.address || "",
    mine: (e.mine || []).slice(),
    members: (e.members || []).map((m) => ({ project: m.project || "", address: m.address || "" })),
    project: e.project || "",
    auto: !!e.auto_send,
    cap: Number(e.daily_cap) || 20,
    // v12.53: images in and out, off until ticked.
    images: !!e.images,
    // v12.85: one video out with an email to you, which goes the way the email goes; off until ticked.
    videos: !!e.videos,
    // Files out: one text file or locked page with an email to you; off until ticked.
    files: !!e.files,
    support: s ? s.project || "" : "",
    // v12.50 hardening (B6): 30 questions and 20 automatic answers a day unless the operator sets more.
    daily_in: s ? Number(s.daily_in) || 30 : 30,
    reply_cap: s ? Number(s.reply_daily_cap) || 20 : 20,
    // Kept as saved: the window does not show them, and a save sends them back unchanged.
    per_author_hour: s ? Number(s.per_author_hour) || 5 : 5,
    queue_max: s ? Number(s.queue_max) || 500 : 500,
    answer_max: s ? Number(s.answer_max) || 1500 : 1500,
  };
}

/** Settings as a string to compare: what Save & apply would send. A Prop row left empty is not a setting. Pure. */
function depEmSig(x) {
  return JSON.stringify({
    e: !!x.enabled, ad: String(x.address || "").trim().toLowerCase(), p: x.project || "", a: !!x.auto, c: Number(x.cap) || 20, g: !!x.images,
    mi: depConnIds(x.mine.join(" ").toLowerCase()).sort(),
    m: x.members.filter((m) => m.project || m.address).map((m) => [m.project, String(m.address || "").trim().toLowerCase()]),
    s: x.support || "", di: x.support ? Number(x.daily_in) || 30 : 0, rc: x.support ? Number(x.reply_cap) || 20 : 0,
    v: !!x.videos,
    f: !!x.files,
  });
}

function depEmDirty(d, draft) { return !!draft && depEmSig(draft) !== depEmSig(depEmSaved(d)); }

function depEmNeedsApply(d) {
  return !!d.courier.installed && d.courier.line === "shipped" && !!(d.connectors.email && d.connectors.email.enabled);
}

/** Email's setup as steps, ticked from what is SAVED and what the courier REPORTS, the form's steps from the draft. Pure. */
function depEmSteps(d, draft) {
  const st = d.courier.status && d.courier.status.email;
  const saved = depEmSaved(d), x = draft || saved, dirty = depEmDirty(d, draft);
  const pw = st ? st.password : undefined;
  const addrs = DEP_EM_RE.test(String(x.address || "").trim()) && (x.mine.length > 0 || !!x.support);
  const props = x.members.some((m) => m.project && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(String(m.address || "").trim().toLowerCase())) && x.members.some((m) => m.project && m.project === x.project);
  return [
    { ok: !!d.courier.installed, title: "Set up the courier", text: "Set up the courier under PHONE ALERTS",
      help: "All email traffic passes through the courier, just like Discord and Telegram. PROMPIT never connects to Gmail directly, and Props have no internet access." },
    // v12.51: each Google page by its link (Google's App passwords page has no place in its menus that its help names), the
    // names as Google's own help writes them, and the check that the page is open as PROMPIT's account, not yours.
    { ok: pw === "pasted" ? true : null, title: "Make a Gmail account for PROMPIT", tag: "google", text: "Sign out of your own Google account in your browser first (Google's own advice), then open {{google-signup}} and follow Google's steps to make a NEW Gmail account for PROMPIT only",
      help: "Gmail app passwords grant access to the entire mailbox. Using a separate Gmail account for PROMPIT keeps your personal email completely out of reach." },
    { ok: pw === "pasted" ? true : null, title: "Turn on 2-Step Verification", tag: "google", text: "Open {{google-2sv}} and turn it on; Google asks for a second step, such as your phone. Check the picture at the top right is PROMPIT's account: if it is yours, sign out and open the link again",
      help: "Google requires 2-Step Verification to be turned on before you can generate an app password. You can also find this under Security & sign-in in the Google Account." },
    { ok: pw === "pasted" ? true : null, title: "Make an app password", tag: "google", text: "Open {{google-app-passwords}}, check the account at the top right is PROMPIT's, type PROMPIT as the app's name and create it. Google shows 16 letters once: keep that page open for the next step",
      help: "Generates a dedicated 16-letter password so the courier never uses the main Gmail password. Google hides this option if 2-Step Verification is off, uses security keys only, or is a work, school, or Advanced Protection account." },
    { ok: pw === "pasted", title: "Enter the app password", text: "Press [[enter the app password]]. In the window that opens, paste the 16 letters and press [[Enter]]; the spaces Google shows between them do not matter",
      help: "Saves the app password directly through the courier's own window into courier.json, so PROMPIT never reads or handles the password." },
    { ok: addrs, title: "Type the addresses", text: "Type PROMPIT's new Gmail address under [[PROMPIT's account]], and under [[Your addresses]] the ones you will write from",
      help: "Only verified emails (passing Gmail's DMARC sender check) from Your addresses become Prop tasks, and Props can reply only to those addresses. Other mail goes to Support if enabled." },
    { ok: props || !!x.support, title: "Add Props or support", text: "Add a Prop with an @address and mark the default, or choose a support project, or both",
      help: "Start the email subject with @address to reach a specific Prop (for example, \"@pip fix the counter\"); otherwise it goes to the default Prop. Email does not support control commands. Support answers other senders from support/." },
    { ok: saved.enabled && !dirty, title: "Switch it on and save", text: "Tick [[Email on]], then press [[Save & apply]]",
      help: "The courier checks for new mail roughly once a minute, starting from the moment you enable it. Existing older emails are never read." },
    { ok: null, optional: true, title: "Try it", tag: "email", text: "From your address, send PROMPIT's account an email with [[@address]] first in the subject",
      help: "Queues a task for that Prop. Its email reply waits in OUTBOX for your approval unless you turned approval off for Email." },
  ];
}

/** The DEPLOY row: on or off, what the courier says, and what is wrong, in words. */
function depEmailRow(d, ctx) {
  const { mk, row, act } = ctx;
  const e = d.connectors.email || null, st = d.courier.status && d.courier.status.email;
  let state = "off", sub = "Off";
  const said = (v) => typeof v === "string" && v !== "" && v !== "(withheld)";
  const notes = [];
  if (st && Array.isArray(st.legacy_routes) && st.legacy_routes.length) notes.push("courier.json's hand-written mail routes keep working as before, for " + st.legacy_routes.join(", "));
  if (e && e.enabled) {
    const problems = [];
    if (!d.courier.installed) problems.push("set up the courier first (PHONE ALERTS)");
    else if (d.courier.alive === false) problems.push("the courier is not running, so no mail is read or sent: press Courier in DEPLOY, then start");
    else if (!st) problems.push(d.courier.running_current === false
      ? "the courier runs older code, which has no Email: press Courier in DEPLOY, then update code if it shows, otherwise restart"
      : "the courier has not reported Email yet: wait for its next check (about 15 seconds), then press ↻ re-check");
    else {
      if (st.enabled === false) problems.push("the courier has not picked Email up yet: wait for its next check, then press ↻ re-check");
      if (st.password === "missing") problems.push("no app password entered yet: press enter the app password");
      else if (st.password === "not 16 letters") problems.push("the password in courier.json is not 16 letters: Gmail needs an app password, never the account's own");
      if (st.restart_needed) problems.push("the courier's permission line changed: press Courier in DEPLOY, then restart, so it may reach Gmail" + (Array.isArray(st.unreadable) && st.unreadable.length ? " and the outbox of " + st.unreadable.join(", ") : ""));
      if (st.legacy_same_mailbox) problems.push("courier.json's own imap section reads this same account, so Email does not read it: remove that section, or give Email another account");
      if (Array.isArray(st.legacy_outboxes) && st.legacy_outboxes.length) problems.push("a hand-written route serves the outbox of " + st.legacy_outboxes.join(", ") + ", so Email leaves it to that route");
      // v12.50 hardening (A4): after a refused sign-in the courier waits 30 minutes, or until the password changes.
      const retry = said(st.signin_retry_at) ? Date.parse(st.signin_retry_at) : NaN;
      if (Number.isFinite(retry) && retry > Date.now()) problems.push("Gmail refused the app password, so the courier tries again at " + new Date(retry).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + ", or as soon as you enter a new one: press enter the app password");
      else if (st.reading === false && said(st.last_error)) problems.push("cannot read the mailbox: " + st.last_error.replace(/^\S+\s/, ""));
      if (st.today && st.today.unauth_mine > 0) problems.push(st.today.unauth_mine + " email(s) from your address today were not authenticated by Gmail (DMARC), so none was taken as an instruction");
      // v12.69 (S10): authenticated, and still no instruction: not written To PROMPIT's address, taken before, too old, or past the day's limit.
      if (st.today && st.today.mine_refused > 0) problems.push(st.today.mine_refused + " email(s) from your address today were not taken as instructions, the last because " + (said(st.today.refused_why) ? st.today.refused_why : "it did not qualify"));
    }
    if (d.courier.line === "hand-edited") problems.push((d.courier.launcher || "courier.bat") + " was edited by hand, so PROMPIT left it alone");
    state = problems.length ? "warn" : "ok";
    const t = st && st.today;
    sub = "On · " + e.members.length + " Prop(s)" + (e.support ? " · support by " + e.support.project : "") +
      (e.auto_send ? " · email to you goes out without approval" : "") +
      (e.images ? " · images on" : "") +
      (e.videos ? " · videos on" : "") +
      (t ? " · today " + t.instructions + " instruction(s), " + t.support + " question(s), " + t.sent + " sent, " + t.failed + " not sent" : "") +
      (problems.length ? " · " + problems.join("; ") : "");
  }
  if (notes.length) sub += " · " + notes.join("; ");
  const edit = mk("button", "btn sm", "edit");
  edit.onclick = () => { depEmOpen = true; DEP_GUIDE_HELP.clear(); depEmShow(d, mk, act); };
  // v12.61: edit only (see depConnectorsRow); enter the app password is in the window.
  const acts = [edit];
  row(state, "Email", [
    "Connects a dedicated Gmail account for PROMPIT. Emails from your own addresses become Prop tasks (start the subject with @address for a specific Prop, or leave it out for the default Prop). Control commands are not used over email.",
    "*Only verified mail from you counts as an instruction. Emails must pass Gmail's DMARC sender check, be addressed directly To PROMPIT's account, be dated within the last 7 days, and stay within 100 emails a day. Mail from anyone else (including spoofed addresses) is treated at most as a support question if you enabled a support project.",
    "*Replies wait for your approval by default. Prop emails stay in OUTBOX until approved and can only be sent to your listed addresses, unless you turn approval off for Email (within your daily limit, and never with web links). Support replies follow their own daily limits.",
    "*Always use a dedicated account. Gmail's app password unlocks the entire mailbox, so never use your personal Gmail. Automated mail (out-of-office replies, mailing lists, bounces) is always ignored.",
  ], sub, acts, !!(e && e.enabled), null, { guide: depEmSteps(d), list: false, nextPrefix: "Press [[edit]], then: " });
  if (depEmOpen) depEmShow(d, mk, act);
}

function depEmShow(d, mk, act) {
  depEmCtx = { d, mk, act };
  depEmDrawn++;
  const body = $("em-modal-body");
  const keep = body.scrollTop || 0;
  const a = /** @type {HTMLInputElement|null} */ (typeof document !== "undefined" ? document.activeElement : null);
  const key = a && a.getAttribute && body.contains && body.contains(a) ? a.getAttribute("data-cw") : null;
  const sel = key && typeof a.selectionStart === "number" ? [a.selectionStart, a.selectionEnd] : null;
  body.textContent = "";
  body.appendChild(depEmEditor(d, mk, act));
  body.scrollTop = depEmScrollTop ? 0 : keep;
  depEmScrollTop = false;
  if (key && body.querySelector) {
    const back = body.querySelector("[data-cw=\"" + key + "\"]");
    if (back) { back.focus(); if (sel && back.setSelectionRange) back.setSelectionRange(sel[0], sel[1]); }
  }
  $("em-modal").classList.remove("hidden");
}

function depEmRedraw() {
  if (depEmOpen && depEmCtx) depEmShow(depEmCtx.d, depEmCtx.mk, depEmCtx.act);
}

function depEmClose() {
  depEmOpen = false;
  depEmDraft = null;
  depEmResult = null;
  depEmCtx = null;
  DEP_GUIDE_HELP.clear();
  $("em-modal").classList.add("hidden");
  $("em-modal-body").textContent = "";
  $("em-modal-foot").textContent = "";
}

async function depEmRequestClose() {
  if (depEmSaving) return;
  if (depEmCtx && depEmDirty(depEmCtx.d, depEmDraft) && !await prompitConfirm("Close without saving?", "Your changes are not saved. Closing the window drops them.", "CLOSE", true)) return;
  depEmClose();
}

function depEmRecheck() { return depRecheck("em-recheck"); }

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !e.defaultPrevented && depEmOpen) { e.preventDefault(); depEmRequestClose().catch(oops); }
});

function depEmNeedsRestart(d) {
  const st = d.courier.status && d.courier.status.email;
  return !!d.courier.installed && d.courier.alive !== false && d.courier.code_current !== false &&
    (d.courier.running_current === false || !!(st && st.restart_needed));
}

async function depEmRestartPress() {
  if (depEmRestarting) return;
  depEmRestarting = true;
  depEmRedraw();
  const rr = await depCourierRestart();
  depEmRestarting = false;
  if (depEmOpen) { depEmResult = { bad: !rr.ok, notes: [rr.text] }; depEmScrollTop = true; }
  await loadDeploy().catch(() => {});
  depEmRedraw();
}

function depEmEditor(d, mk, act) {
  const draft = depEmDraft || (depEmDraft = depEmSaved(d));
  if (!draft.members.length) draft.members.push({ project: "", address: "" });
  const st = d.courier.status && d.courier.status.email;
  const saved = depEmSaved(d);
  const box = mk("div", "cw");
  const left = mk("div", "cw-steps"), right = mk("div", "cw-form");
  box.appendChild(left);
  box.appendChild(right);
  const refresh = () => { depGuidePaint(left, depEmSteps(d, draft), mk, true); depEmFoot(d, draft, mk); };
  const again = (key) => {
    paintForm();
    refresh();
    const back = right.querySelector ? right.querySelector("[data-cw=\"" + key + "\"]") : null;
    if (back && back.focus) back.focus();
  };
  const field = (label, sub) => {
    const f = mk("div", "cw-field");
    const lab = mk("div", "cw-label", label);
    if (sub) lab.appendChild(cwHelp(mk, Array.isArray(sub) ? sub : [sub], label));
    f.appendChild(lab);
    return f;
  };
  const projectSelect = (value, aria, key, none) => {
    const el = mk("select", "inp cw-mproj");
    for (const [v, label] of [["", none], ...d.projects.map((p) => [p.name, p.name])]) { const o = mk("option", "", label); o.value = v; el.appendChild(o); }
    el.value = value;
    el.setAttribute("aria-label", aria);
    el.setAttribute("data-cw", key);
    return el;
  };
  const paintForm = () => {
    right.textContent = "";
    if (depEmResult && depEmResult.notes.length) {
      const note = mk("div", "cw-note" + (depEmResult.bad ? " bad" : ""));
      for (const l of depEmResult.notes) note.appendChild(mk("p", "", l));
      right.appendChild(note);
    }
    if (depEmRestarting) right.appendChild(mk("div", "cw-note", "Restarting the courier… It takes up to a minute: PROMPIT waits for the courier to report back."));
    else if (depEmNeedsRestart(d)) {
      const rn = mk("div", "cw-note");
      rn.appendChild(mk("p", "", d.courier.running_current === false ? "The courier still runs older code than the code in its folder." : "The courier says its permission line grants less than these settings need."));
      const rb = mk("button", "btn sm", "restart courier");
      rb.type = "button";
      rb.onclick = () => depEmRestartPress().catch(oops);
      rn.appendChild(rb);
      right.appendChild(rn);
    }
    if (d.courier.installed && d.courier.line === "hand-edited") {
      right.appendChild(mk("div", "cw-note", (d.courier.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT leaves it alone: Save & apply stores your settings but cannot change what the courier may reach."));
    }
    if (st && Array.isArray(st.legacy_routes) && st.legacy_routes.length) {
      // v12.69 (S11): their inbox half is retired; the outbox half is unchanged.
      const retired = Array.isArray(st.legacy_inbox_retired) && st.legacy_inbox_retired.length
        ? " Their inbox (for " + st.legacy_inbox_retired.join(", ") + ") is no longer read since v12.69: it trusted the From line alone. Mail in comes through Email, which checks Gmail's sender verdict." : "";
      right.appendChild(mk("div", "cw-note", "courier.json still has hand-written mail routes (for " + st.legacy_routes.join(", ") + "). Their outbox keeps working as before." + retired + (st.legacy_same_mailbox ? " Its own imap section reads this same account, so Email does not read it: two readers would each take the other's mail." : "")));
    }

    const onF = mk("label", "cw-field cw-row");
    const onT = mk("span", "cw-grow");
    const onLab = mk("span", "cw-label", "Email on");
    onT.appendChild(onLab);
    const sw = mk("input", "cw-switch");
    sw.type = "checkbox";
    sw.checked = !!draft.enabled;
    sw.setAttribute("role", "switch");
    sw.setAttribute("data-cw", "em-switch");
    sw.onchange = () => { draft.enabled = sw.checked; refresh(); };
    onF.appendChild(onT);
    onF.appendChild(sw);
    right.appendChild(onF);

    const aF = field("PROMPIT's account", ["The dedicated Gmail address PROMPIT checks and sends from. The email address itself is not a secret; its 16-letter app password is, and goes into courier.json via the courier's window."]);
    aF.appendChild(mk("div", "cw-sub", "A NEW Gmail account for PROMPIT only, never your own: its app password opens the whole mailbox, and PROMPIT cannot tell whose account it is."));
    const ad = mk("input", "inp cw-ids");
    ad.value = draft.address;
    ad.placeholder = "prompit.something@gmail.com";
    ad.setAttribute("aria-label", "PROMPIT's own Gmail address");
    ad.setAttribute("data-cw", "em-address");
    ad.oninput = () => { draft.address = ad.value.trim(); refresh(); };
    aF.appendChild(ad);
    right.appendChild(aF);

    const mF = field("Your addresses", ["The email addresses you will send tasks from, separated by spaces (up to " + DEP_EM_MINE_MAX + "). Only emails verified by Gmail's sender check (DMARC) are accepted as instructions; Gmail, Outlook.com, and most major providers pass automatically, while custom domains require a DMARC record.",
      "DMARC verifies the sender's email domain rather than the individual person. On Gmail or Outlook.com no one else can send as your address, whereas some shared custom domains allow anyone on the server to send as any address. Use a Gmail or Outlook.com address for instructions.",
      "Props can only send their replies to addresses on this list."]);
    const mi = mk("input", "inp cw-ids");
    mi.value = draft.mine.join(" ");
    mi.placeholder = "you@example.com";
    mi.setAttribute("aria-label", "Your own addresses, separated by spaces");
    mi.setAttribute("data-cw", "em-mine");
    mi.oninput = () => { draft.mine = depConnIds(mi.value.toLowerCase()); refresh(); };
    mF.appendChild(mi);
    right.appendChild(mF);

    const pF = field("Props", ["Start the email subject with @address to reach a specific Prop (for example, \"@pip fix the counter\"; a leading \"Re:\" is fine).", "The default Prop receives emails with no @address or an unrecognized one (noted in the task file). Control commands are not supported over email."]);
    const pb = mk("div", "cw-readbox");
    draft.members.forEach((m, k) => {
      const line = mk("div", "cw-member");
      const mp = projectSelect(m.project, "The project of Prop " + (k + 1), "em-mproj-" + k, "choose a project");
      mp.onchange = () => {
        m.project = mp.value;
        if (!m.address && mp.value) m.address = depHallAddress(mp.value, draft.members);
        if (!draft.members.some((y) => y.project && y.project === draft.project)) draft.project = mp.value;
        again("em-mproj-" + k);
      };
      const ad2 = mk("input", "inp cw-addr");
      ad2.value = m.address || "";
      ad2.placeholder = "address";
      ad2.setAttribute("aria-label", "Address of Prop " + (k + 1) + ", typed after @");
      ad2.setAttribute("data-cw", "em-maddr-" + k);
      ad2.oninput = () => { m.address = ad2.value.trim().toLowerCase(); refresh(); };
      const dl = mk("label", "cw-dflt");
      const df = mk("input");
      df.type = "radio";
      df.name = "em-default";
      df.checked = !!m.project && draft.project === m.project;
      df.disabled = !m.project;
      df.setAttribute("aria-label", "Prop " + (k + 1) + " gets the emails that name nobody");
      df.onchange = () => { draft.project = m.project; refresh(); };
      dl.appendChild(df);
      dl.appendChild(mk("span", "", "default"));
      const rm = depIconBtn(mk, "btl-icon icb", "cross", "Remove Prop " + (k + 1));
      rm.onclick = () => {
        draft.members.splice(k, 1);
        if (!draft.members.some((y) => y.project && y.project === draft.project)) draft.project = (draft.members.find((y) => y.project) || { project: "" }).project;
        if (!draft.members.length) draft.members.push({ project: "", address: "" });
        again("em-add");
      };
      line.appendChild(mp);
      line.appendChild(mk("span", "cw-at", "@"));
      line.appendChild(ad2);
      line.appendChild(dl);
      line.appendChild(rm);
      pb.appendChild(line);
    });
    if (draft.members.length < 12) {
      const add = mk("button", "btn sm", "Add a Prop");
      add.type = "button";
      add.setAttribute("data-cw", "em-add");
      add.onclick = () => { draft.members.push({ project: "", address: "" }); again("em-mproj-" + (draft.members.length - 1)); };
      pb.appendChild(add);
    }
    if (!d.projects.length) pb.appendChild(mk("div", "cw-sub", "No projects in PROMPIT yet."));
    pF.appendChild(pb);
    right.appendChild(pF);

    const sF = field("Support by email", ["Routes emails from anyone else (or unverified senders) into this project's support queue, answered from its support/ folder using the same cache and limits as Discord support. Each project can handle only one support source.", "Automated emails (out-of-office replies, mailing lists, bounces) are never answered."]);
    const sp = projectSelect(draft.support, "The project whose support queue answers mail", "em-support", "none: anyone else's mail is left unread by PROMPIT");
    sp.onchange = () => { draft.support = sp.value; again("em-support"); };
    sF.appendChild(sp);
    if (draft.support) {
      sF.appendChild(mk("div", "cw-sub", "A question's sender can be forged. One whose domain Gmail could not confirm is held for you and never answered by itself, nor from the cache; the two daily limits below bound the rest."));
      const num = (label, aria, key, value, max, set) => {
        const r = mk("div", "cw-row");
        r.appendChild(mk("span", "cw-grow cw-rlab", label));
        const el = mk("input", "inp cw-num");
        el.type = "number";
        el.min = "1";
        el.max = String(max);
        el.value = String(value);
        el.setAttribute("aria-label", aria);
        el.setAttribute("data-cw", key);
        el.oninput = () => { set(Math.min(max, Math.max(1, Math.floor(Number(el.value)) || 1))); refresh(); };
        const cv = mk("span", "cw-capbox");
        cv.appendChild(el);
        cv.appendChild(mk("span", "cw-unit", "a day"));
        r.appendChild(cv);
        return r;
      };
      sF.appendChild(num("Questions taken, at most", "Support questions by email taken a day", "em-daily-in", draft.daily_in, 1000, (v) => { draft.daily_in = v; }));
      sF.appendChild(num("Answers sent by themselves, at most", "Automatic support answers by email a day", "em-reply-cap", draft.reply_cap, 1000, (v) => { draft.reply_cap = v; }));
    }
    right.appendChild(sF);

    const rF = field("Replies", "Controls whether emails a Prop writes to you wait for your approval first.");
    const ar = mk("label", "cw-rl cw-approval");
    const ap = mk("input");
    ap.type = "checkbox";
    ap.checked = !draft.auto;
    ap.setAttribute("aria-label", "A Prop's email waits for my approval");
    ap.setAttribute("data-cw", "em-approval");
    ap.onchange = () => { draft.auto = !ap.checked; again("em-approval"); };
    ar.appendChild(ap);
    ar.appendChild(mk("span", "cw-aplab", "A Prop's email waits for my approval"));
    rF.appendChild(ar);
    const autoText = () => draft.auto
      ? "Approval is OFF for Email. A Prop's email to your own address goes out without you seeing it first: up to " + draft.cap + " a day, and never with a link (that waits for you)." + (saved.auto && saved.enabled ? "" : " Not saved yet: press Save & apply.")
      : "Each email waits in OUTBOX until you approve it, and goes when its task ends.";
    const aSub = mk("div", "cw-sub", autoText());
    rF.appendChild(aSub);
    if (draft.auto) {
      const cr = mk("div", "cw-row");
      cr.appendChild(mk("span", "cw-grow cw-rlab", "Without approval, at most"));
      const cap = mk("input", "inp cw-num");
      cap.type = "number";
      cap.min = "1";
      cap.max = "200";
      cap.value = String(draft.cap);
      cap.setAttribute("aria-label", "Emails to you a day without approval");
      cap.setAttribute("data-cw", "em-cap");
      cap.oninput = () => { draft.cap = Math.min(200, Math.max(1, Math.floor(Number(cap.value)) || 1)); aSub.textContent = autoText(); refresh(); };
      const cv = mk("span", "cw-capbox");
      cv.appendChild(cap);
      cv.appendChild(mk("span", "cw-unit", "a day"));
      cr.appendChild(cv);
      rF.appendChild(cr);
    }
    right.appendChild(rF);

    // v12.53: images, off until ticked. Only your own mail's, and only to your own addresses.
    right.appendChild(depImagesField(field, mk, draft, "Email", "em-images", refresh, " For email, only images in your own verified emails are accepted (never support emails), and Props can only send images back to your own addresses. Emails with total images over about 3.5 MB are skipped."));
    // v12.85: one video out with an email to you, off until ticked; each goes the way its reply goes (8 December 2026).
    right.appendChild(depVideosField(field, mk, draft, "Email", "em-videos", refresh, " For email: up to 18 MB per video so the full email stays under the 25 MB limit used by most providers, and only sent to your own addresses."));
    // Files out: one text file or locked page, off until ticked. Label only, no sentence under it.
    right.appendChild(depFilesField(field, mk, draft, "Email", "em-files", refresh));

    const xF = field("Secret in courier.json", "Your Gmail app password unlocks the entire mailbox, so it is stored only in courier.json, which PROMPIT never reads. Press enter the app password to type it directly into the courier's own window.");
    const sc = mk("div", "cw-secret");
    sc.appendChild(mk("div", "cw-seclab", "App password" + (st && st.password === "pasted" ? " (entered)" : "")));
    const code = mk("div", "cw-code");
    code.appendChild(document.createTextNode("\"email_password\": \""));
    code.appendChild(mk("span", "cw-ph", "PASTE-THE-GMAIL-APP-PASSWORD"));
    code.appendChild(document.createTextNode("\""));
    sc.appendChild(code);
    if (d.courier.installed) {
      // v12.51: named as on the row and in the step ("Press enter the app password"), so the step is true in the window too.
      const en = mk("button", "btn sm cw-secenter", "enter the app password");
      en.type = "button";
      en.onclick = () => depSecret("email_password").catch(oops);
      sc.appendChild(en);
    }
    xF.appendChild(sc);
    if (d.courier.installed) {
      const wa = mk("div", "cw-acts");
      const o = mk("button", "btn sm", "open courier.json");
      o.type = "button";
      o.onclick = () => act("/api/deploy/open", { what: "courier-config" }).catch(oops);
      wa.appendChild(o);
      xF.appendChild(wa);
    }
    right.appendChild(xF);
  };
  paintForm();
  refresh();
  return box;
}

function depEmFoot(d, draft, mk) {
  const foot = $("em-modal-foot");
  if (!foot) return;
  foot.textContent = "";
  const dirty = depEmDirty(d, draft);
  const pending = dirty || depEmNeedsApply(d);
  const state = mk("span", "cw-state");
  if (pending && !depEmSaving) state.appendChild(mk("span", "cw-dot"));
  const at = depEmSavedAt ? new Date(depEmSavedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  state.appendChild(document.createTextNode(depEmSaving ? "Saving…" : dirty ? "Changes not saved"
    : pending ? "Saved, not yet applied to the courier" : at ? "Saved at " + at : "Nothing to save"));
  foot.appendChild(state);
  foot.appendChild(depResetButton("email", "Email", d, mk, depEmSaving, (notes, bad, restart) => depAfterReset("email", notes, bad, restart)));
  foot.appendChild(mk("span", "grow"));
  const discard = mk("button", "cw-discard", "Discard");
  discard.type = "button";
  discard.disabled = !dirty || depEmSaving;
  discard.onclick = () => { depEmDraft = null; depEmResult = null; depEmRedraw(); };
  foot.appendChild(discard);
  const save = mk("button", "cw-save" + (depEmSaving ? " saving" : pending ? "" : " saved"));
  save.type = "button";
  save.textContent = depEmSaving ? "Saving…" : pending ? "Save & apply" : depEmSavedAt || d.courier.line === "generated" ? "✓ Saved" : "Save & apply";
  save.disabled = depEmSaving || !pending;
  save.onclick = () => depEmSave(draft).catch(oops);
  foot.appendChild(save);
}

async function depEmSave(draft) {
  if (depEmSaving) return;
  const fail = (msg) => { if (!depEmOpen) return; depEmResult = { bad: true, notes: [msg] }; depEmScrollTop = true; depEmRedraw(); };
  const address = String(draft.address || "").trim().toLowerCase();
  const mine = depConnIds(draft.mine.join(" ").toLowerCase());
  const members = draft.members.filter((m) => m.project || m.address).map((m) => ({ project: m.project, address: String(m.address || "").trim().toLowerCase() }));
  if (address && !DEP_EM_RE.test(address)) { fail("Not saved: PROMPIT's account is not an email address."); return; }
  if (mine.some((v) => !DEP_EM_RE.test(v))) { fail("Not saved: each of your addresses must be an email address, separated by spaces."); return; }
  if (mine.length > DEP_EM_MINE_MAX) { fail("Not saved: at most " + DEP_EM_MINE_MAX + " addresses of your own."); return; }
  if (address && mine.includes(address)) { fail("Not saved: PROMPIT's account cannot be one of your own addresses."); return; }
  if (members.some((m) => !m.project)) { fail("Not saved: choose the project of each Prop."); return; }
  const badAddr = members.find((m) => !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(m.address));
  if (badAddr) { fail("Not saved: \"@" + badAddr.address + "\" cannot be an address. Use lower-case letters, digits, - and _, up to 32."); return; }
  if (new Set(members.map((m) => m.address)).size !== members.length) { fail("Not saved: two Props share an address."); return; }
  if (new Set(members.map((m) => m.project)).size !== members.length) { fail("Not saved: a project is listed twice."); return; }
  if (members.length && !members.some((m) => m.project === draft.project)) { fail("Not saved: mark which Prop is the default (it gets the emails that name nobody)."); return; }
  if (draft.enabled && !address) { fail("Not saved: type PROMPIT's own Gmail address before switching Email on."); return; }
  if (draft.enabled && members.length && !mine.length) { fail("Not saved: add your own address: a Prop takes instructions only from it."); return; }
  if (draft.enabled && !members.length && !draft.support) { fail("Not saved: add a Prop, or choose a support project."); return; }
  const sent = depEmSig(draft);
  depEmSaving = true;
  depEmRedraw();
  let res;
  try {
    res = await post("/api/deploy/email", { email: {
      enabled: !!draft.enabled, address, mine, members, project: draft.project, auto_send: !!draft.auto, daily_cap: draft.cap, images: !!draft.images, videos: !!draft.videos, files: !!draft.files,
      support: draft.support ? { project: draft.support, daily_in: draft.daily_in, reply_daily_cap: draft.reply_cap, per_author_hour: draft.per_author_hour, queue_max: draft.queue_max, answer_max: draft.answer_max } : null,
    } });
  } catch (e) {
    depEmSaving = false;
    fail("Not saved: " + (e && e.message ? e.message : "PROMPIT did not answer."));
    return;
  }
  depEmSaving = false;
  if (!res.ok) { fail("Not saved: " + (res.data && res.data.error || "the settings were refused.")); return; }
  const keep = depEmDraft;
  if (depEmDraft === draft && depEmSig(draft) === sent) depEmDraft = null;
  depEmSavedAt = Date.now();
  const r = res.data, notes = [];
  if (!r.installed) notes.push("Saved in PROMPIT only: the courier is not set up yet, so nothing was written to its folder. Set it up under PHONE ALERTS, then press Save & apply again.");
  if (r.line_refused) notes.push((r.launcher || "courier.bat") + "'s run line was edited by hand, so PROMPIT left it alone. It reads: " + r.line_refused.current);
  if (r.refused && r.refused.length) notes.push("Not reached: " + r.refused.map((x) => x.project + " (" + x.why + ")").join(", ") + ".");
  if (depEmOpen) { depEmResult = { bad: false, notes }; if (notes.length) depEmScrollTop = true; }
  const before = depEmDrawn;
  let reloaded = false;
  try { await loadDeploy(); reloaded = depEmDrawn !== before; } catch { /* said below */ }
  if (!reloaded && depEmOpen) {
    if (depEmDraft === null) depEmDraft = keep;
    depEmResult = { bad: false, notes: notes.concat(["Saved. DEPLOY could not be read again just now, so what is shown may be out of date: press ↻ re-check."]) };
    depEmScrollTop = true;
    depEmRedraw();
  }
  if (r.restart_needed) {
    depEmRestarting = true;
    depEmRedraw();
    const rr = await depCourierRestart();
    depEmRestarting = false;
    if (depEmOpen) {
      const was = depEmResult || { bad: false, notes: [] };
      depEmResult = { bad: was.bad || !rr.ok, notes: was.notes.concat(["The courier's permission line changed. " + rr.text]) };
      depEmScrollTop = true;
    }
    await loadDeploy().catch(() => {});
    depEmRedraw();
  }
}

// --- images through a connector (v12.53) ---
/** The Images switch of a connector's window: off until ticked. `field` and `mk` are the window's own; `refresh` repaints
 *  its steps and its foot. What it means is on the ? beside the label; the line under the switch says how it stands.
 *  `extra` is what only this connector adds. A reply's image goes the way the reply goes (8 December 2026: the second
 *  box of v12.54 is gone). What it does is the server's and the courier's to decide; this is only the draft. */
function depImagesField(field, mk, draft, label, key, refresh, extra) {
  const f = field("Images", [
    "Allows PNG, JPEG, GIF, and WebP images up to 4 MB each (verified by actual file contents, never just the file extension).",
    "Incoming: saves up to 4 attached images per message (maximum 40 per day) from approved users so your Prop can view them if a vision model is loaded. Images from strangers are never accepted.",
    "Outgoing: lets a Prop attach one image to a reply. It goes the way the reply goes: where the reply waits in OUTBOX, you see the picture first; where approval is off (no web links, within the daily limit), it goes without you seeing it. PROMPIT checks read rules and locks the exact file bytes before sending." + (extra || ""),
  ]);
  const r = mk("label", "cw-rl");
  const cb = mk("input");
  cb.type = "checkbox";
  cb.checked = !!draft.images;
  cb.setAttribute("aria-label", "Images through " + label);
  cb.setAttribute("data-cw", key);
  const text = () => !draft.images
    ? "Off: a picture sent to a Prop is not taken in, and a Prop cannot send one."
    : "Images are ON for " + label + ". Where a reply goes out without your approval, its image goes with it and nobody sees the picture first. Where a reply waits for you, so does its image.";
  const sub = mk("div", "cw-sub", text());
  cb.onchange = () => { draft.images = cb.checked; sub.textContent = text(); refresh(); };
  r.appendChild(cb);
  r.appendChild(mk("span", "cw-aplab", "Images in, and one image out with a reply"));
  f.appendChild(r);
  f.appendChild(sub);
  return f;
}

// --- one video out through a connector (v12.85) ---
/** The Videos switch of a connector's window: off until ticked. On, a Prop's reply may carry ONE WebM video, which goes
 *  the way the reply goes (8 December 2026; until then it always waited in OUTBOX). What it means is on the ? beside the
 *  label; the line under the switch says how it stands. `extra` is what only this
 *  connector adds (its size). What it does is the server's and the courier's to decide; this is only the draft. */
function depVideosField(field, mk, draft, label, key, refresh, extra) {
  const f = field("Videos", [
    "Allows sending WebM (.webm) and MP4 (.mp4) videos up to 50 MB at most (or less where this connector sets a lower limit), verified by actual file contents and never by its name.",
    "Out only: lets a Prop attach one video to a reply instead of an image. Incoming videos sent to a Prop are never taken in.",
    "It goes the way the reply goes: where the reply waits in OUTBOX, you see the file and size first; where approval is off (no web links, within the daily limit), it goes without you seeing it. PROMPIT locks its exact bytes, and the courier sends those exact bytes or nothing." + (extra || ""),
    "At most 10 videos a day through this connector; any beyond that are blocked and reported to you. Off until you tick it.",
  ]);
  const r = mk("label", "cw-rl");
  const cb = mk("input");
  cb.type = "checkbox";
  cb.checked = !!draft.videos;
  cb.setAttribute("aria-label", "Videos through " + label);
  cb.setAttribute("data-cw", key);
  const text = () => draft.videos
    ? "Videos are ON for " + label + ". Where a reply goes out without your approval, its video goes with it and nobody sees it first. Where a reply waits for you, so does its video."
    : "Off: a Prop cannot send a video through " + label + ".";
  const sub = mk("div", "cw-sub", text());
  cb.onchange = () => { draft.videos = cb.checked; sub.textContent = text(); refresh(); };
  r.appendChild(cb);
  r.appendChild(mk("span", "cw-aplab", "One video out with a reply"));
  f.appendChild(r);
  f.appendChild(sub);
  return f;
}

// --- one text file or locked page out through a connector ---
/** The Files switch of a connector's window: off until ticked, titled "Files" with no sentence under it. On, a Prop's
 *  reply may carry one text file (txt md csv json) or a page, sent as a locked page; it goes by this connector's own
 *  approval setting. What it does is the server's and the courier's to decide; this is only the draft. */
function depFilesField(field, mk, draft, label, key, refresh) {
  const f = field("Files");
  const r = mk("label", "cw-rl");
  const cb = mk("input");
  cb.type = "checkbox";
  cb.checked = !!draft.files;
  cb.setAttribute("aria-label", "Files through " + label);
  cb.setAttribute("data-cw", key);
  cb.onchange = () => { draft.files = cb.checked; refresh(); };
  r.appendChild(cb);
  f.appendChild(r);
  return f;
}

// --- receipts and status lines (v12.70) ---
/** The Show progress switch of a connector's window: off until ticked. On, the courier reacts with a receipt under each
 *  message it keeps from someone who may instruct a Prop, and posts one status line per task as a reply, edited as the
 *  task moves. They are PROMPIT's own fixed words, so they go without approval; what that means is on the ? beside the
 *  label. What it does is the server's and the courier's to decide; this is only the draft. */
function depProgressField(field, mk, draft, label, key, refresh, extra) {
  const f = field("Show progress", [
    "Reacts with 👀 on each approved message as soon as the courier picks it up, then posts a live status reply.",
    "The single status reply updates in place (at most once every 20 seconds) as the task moves through stages: queued, starting the engine, working through steps, and finishing (sent, waiting in OUTBOX, no reply, stopped, or retrying).",
    "Status updates use only PROMPIT's own fixed labels and numbers (never AI-generated text or file contents), so they send without waiting for approval. The Prop's actual reply still follows your approval setting." + (extra || ""),
    "Off until you check it. When off, nothing is posted until the final reply.",
  ]);
  const r = mk("label", "cw-rl");
  const cb = mk("input");
  cb.type = "checkbox";
  cb.checked = !!draft.progress;
  cb.setAttribute("aria-label", "Show progress through " + label);
  cb.setAttribute("data-cw", key);
  const text = () => draft.progress
    ? "On: a receipt and one status line per task go out in " + label + " without your approval, in PROMPIT's own words."
    : "Off: nothing shows in " + label + " before the Prop's reply.";
  const sub = mk("div", "cw-sub", text());
  cb.onchange = () => { draft.progress = cb.checked; sub.textContent = text(); refresh(); };
  r.appendChild(cb);
  r.appendChild(mk("span", "cw-aplab", "Receipts and status lines (they go without approval)"));
  f.appendChild(r);
  f.appendChild(sub);
  return f;
}

/** The image a pending request names, fetched behind the token (v12.53): an address to show it by, and the hash of the
 *  very bytes the server sent, which an approval must name. `error` when it cannot be shown. */
async function outboxPicture(project, name) {
  const headers = new Headers();
  if (AUTH) headers.set("X-PROMPIT-Token", AUTH);
  const r = await fetch("/api/outbox/image?project=" + encodeURIComponent(project) + "&name=" + encodeURIComponent(name), { headers }).catch(() => null);
  if (!r) return { error: "could not reach PROMPIT for the image" };
  if (!r.ok) {
    let e = null;
    try { e = await r.json(); } catch (x) { e = null; }
    return { error: (e && e.error) || "the image could not be shown" };
  }
  const sha = r.headers.get("x-prompit-image-sha256") || "";
  const blob = await r.blob().catch(() => null);
  if (!blob || !sha) return { error: "the image could not be shown" };
  return { url: URL.createObjectURL(blob), sha, bytes: blob.size };
}

/** PROMPIT's own window with the picture in it (v12.53). Resolves to the hash of what was shown when the operator
 *  pressed the button, "" when they did not, or when the picture could not be shown (said). */
async function askWithPicture(project, name, title, body, okLabel, danger, alertOnly) {
  const pic = await outboxPicture(project, name);
  if (pic.error) { prompitAlert(pic.error); return ""; }
  const img = $("ask-pic");
  img.src = pic.url;
  img.classList.remove("hidden");
  let ok = false;
  try { ok = await prompitConfirm(title, body, okLabel, danger, alertOnly); }
  finally {
    img.classList.add("hidden");
    img.removeAttribute("src");
    URL.revokeObjectURL(pic.url);
  }
  return ok ? pic.sha : "";
}

/** v12.85 (review, 31 October 2026): the video a request names, fetched behind the token as the picture is (outboxPicture):
 *  a blob of the bytes, and their hash from the server's header. Part D: `kind` "sound" fetches a speech file the same way. */
async function outboxVideo(project, name, kind) {
  const k = kind === "sound" ? "sound" : "video", what = k === "sound" ? "the sound file" : "the video";
  const headers = new Headers();
  if (AUTH) headers.set("X-PROMPIT-Token", AUTH);
  const r = await fetch("/api/outbox/" + k + "?project=" + encodeURIComponent(project) + "&name=" + encodeURIComponent(name), { headers }).catch(() => null);
  if (!r) return { error: "could not reach PROMPIT for " + what };
  if (!r.ok) {
    let e = null;
    try { e = await r.json(); } catch (x) { e = null; }
    return { error: (e && e.error) || what + " could not be played" };
  }
  const sha = r.headers.get("x-prompit-" + k + "-sha256") || "";
  const blob = await r.blob().catch(() => null);
  if (!blob || !sha) return { error: what + " could not be played" };
  return { url: URL.createObjectURL(blob), sha, bytes: blob.size };
}

/** PROMPIT's own window with the video in it, playable (v12.85, review). Resolves to the hash of the bytes in the window
 *  when the operator pressed the button, "" when they did not, or when the video could not be fetched (said). */
async function askWithVideo(project, name, title, body, okLabel, kind) {
  const clip = await outboxVideo(project, name, kind);
  if (clip.error) { prompitAlert(clip.error); return ""; }
  const vid = $("ask-vid");
  vid.setAttribute("aria-label", kind === "sound" ? "The sound file this request would send" : "The video this request would send");
  // Whether the window could play it at all: a video that never loaded was not watched, so it is not approved.
  let loaded = false;
  vid.onloadedmetadata = () => { loaded = true; };
  vid.src = clip.url;
  vid.classList.remove("hidden");
  let ok = false;
  try { ok = await prompitConfirm(title, [body + "\n\nSize: " + (clip.bytes / 1048576).toFixed(1) + " MB", { sep: true }, "sha256 " + clip.sha.slice(0, 16)], okLabel); }
  finally {
    loaded = loaded || vid.readyState >= 1;
    vid.onloadedmetadata = null;
    try { vid.pause(); } catch (x) { /* not playing */ }
    vid.classList.add("hidden");
    vid.removeAttribute("src");
    try { vid.load(); } catch (x) { /* nothing loaded */ }
    URL.revokeObjectURL(clip.url);
  }
  if (ok && !loaded) { prompitAlert((kind === "sound" ? "The sound file" : "The video") + " could not be played in this window, so it was not approved: nothing was sent."); return ""; }
  return ok ? clip.sha : "";
}

// --- the outbox (v11.16): approve or reject what a Prop asked to send ---
async function loadOutbox(t) {
  if (!t || t !== AT()) return;
  const wrap = $("outbox-wrap"), list = $("outbox-list"), counts = $("outbox-counts");
  const r = await api("/api/outbox?project=" + encodeURIComponent(t.name)).catch(() => null);
  // v12.75 (review g6 G7): the operator may have moved to another folder while this was asked; the one on screen asks for
  // its own (activate does). Drawn anyway, this folder's rows would sit under the other's name.
  if (t !== AT()) return;
  const pending = (r && r.ok && r.data && r.data.pending) || [];
  const c = (r && r.ok && r.data && r.data.counts) || {};
  // v12.37: the replies a Prop task holds until it ends, and those of a task that ended without an accepted TASK_COMPLETE.
  const held = (r && r.ok && r.data && r.data.held) || [];
  const any = pending.length || held.length || Object.keys(c).length;
  wrap.classList.toggle("hidden", !any);
  list.textContent = "";
  for (const p of pending.slice(0, 20)) {
    const row = document.createElement("div");
    row.className = "snaprow";
    const head = document.createElement("b");
    // v12.6: three kinds. Where it goes, then (in the line below) what it says.
    const it = p.item;
    // Parts (sepText): the subject, the address and the reasons are not PROMPIT's words, so only its separators are green.
    const by = (p.hall ? ["PROMPIT's answer to a command"] : []), auto = (p.auto ? ["goes out by itself"] : []);
    const line = !it ? [p.name, "cannot be sent: " + (p.error || "malformed")]
      // Prop: Set a reminder when asked: who it is for, where, and when, from PROMPIT's record (none: it cannot be approved).
      : it.kind === "reminder" ? reminderLine(p, p.name.startsWith("reminder/") ? "its time came while your approval is on" : "")
      // Prop: Ask for a scheduled task: never approved here (its row says why).
      : it.kind === "schedule" ? ["SCHEDULE"]
      : it.kind === "message" ? ["Discord", it.to, ...by, ...auto]
      : it.kind === "notify" ? ["Discord", "a note to you"]
      // v12.50: a Telegram message, or PROMPIT's answer to a command there.
      : it.kind === "telegram" ? ["Telegram", ...(p.hall ? by : it.reply_to ? ["a reply"] : []), ...auto]
      : it.kind === "slack" ? ["Slack", ...(p.hall ? by : it.reply_to ? ["a reply"] : []), ...auto]
      // v12.50: an email with no `to` goes to the operator (Email).
      : [it.to.length ? it.to.join(", ") : "you", it.subject];
    // v12.53: a request that carries an image says so; the picture is one press away, and is shown again at the approval.
    // Next version: one that carries a GIF of a page names the page (its picture is PROMPIT's recording of it).
    if (it && p.image && it.gif) line.push("with a GIF of " + it.gif + " (" + Math.max(1, Math.round(p.image.bytes / 1024)) + " KB)");
    else if (it && p.image) line.push("with an image (" + Math.max(1, Math.round(p.image.bytes / 1024)) + " KB)");
    // v12.85: one that carries a video says which file and how large (no player here).
    if (it && p.video) line.push("with the video " + p.video.rel + " (" + (p.video.bytes / 1048576).toFixed(1) + " MB)");
    // Files: one that carries a text file or a page says so; its whole text is in the approve window.
    // Part B: a packed page says how many files it holds and how large it goes.
    if (it && p.file) line.push(fileRowWords(p.file));
    if (it && p.blocked) line.push("cannot be approved: " + p.blocked);
    sepText(head, line);
    head.title = p.name + " · " + p.bytes + " bytes";
    const what = document.createElement("i");
    const text = !it ? "" : it.kind === "email" ? it.body : it.kind === "schedule" ? it.goal : it.text;
    what.textContent = text.slice(0, 160).replace(/\s+/g, " ");
    what.title = text.slice(0, 2000);
    const acts = document.createElement("span");
    acts.className = "snapacts";
    const mk = (label, fn) => { const b = document.createElement("button"); b.className = "linkbtn"; b.textContent = label; b.onclick = fn; return b; };
    if (it && p.image) acts.appendChild(mk("view image", () => askWithPicture(t.name, p.name, "The image", [p.image.rel, { sep: true }, Math.max(1, Math.round(p.image.bytes / 1024)) + " KB"], "CLOSE", false, true).catch(oops)));
    // v12.75 (review g6 G7): each row hands over the folder it was drawn for (the last argument), so a press acts on that
    // folder whatever tab is on screen by then.
    // v12.85: with the video the row listed, whose hash the approval must name.
    if (it && !p.blocked) acts.appendChild(mk("approve", () => decideOutbox(p.name, "approve", p.item, p.sha256, t, p.video, p.reminder).catch(oops)));
    acts.appendChild(mk("reject", () => decideOutbox(p.name, "reject", p.item, undefined, t).catch(oops)));
    row.appendChild(head); row.appendChild(what); row.appendChild(acts);
    list.appendChild(row);
  }
  // A held reply of a task still working has nothing to decide: it goes out when the task ends. One of a task that did
  // not finish waits for you, like any other, and is approved or rejected the same way (by its key).
  for (const h of held.slice(0, 20)) {
    const row = document.createElement("div");
    row.className = "snaprow";
    const head = document.createElement("b");
    const it = h.item;
    // Parts (sepText), as for a waiting one.
    const line = !it ? [h.name, "cannot be sent: " + (h.error || "malformed")]
      : it.kind === "reminder" ? reminderLine(h, "")
      : it.kind === "schedule" ? ["SCHEDULE"]
      : it.kind === "message" ? ["Discord", it.to] : it.kind === "notify" ? ["Discord", "a note to you"]
      : it.kind === "telegram" ? ["Telegram", ...(it.reply_to ? ["a reply"] : [])] : it.kind === "slack" ? ["Slack", ...(it.reply_to ? ["a reply"] : [])]
      : [it.to.length ? it.to.join(", ") : "you", it.subject];
    line.push(h.state === "running" ? "held until the task ends" : "held: the task did not finish");
    // v12.54: a held request that carries an image says so, and the picture is one press away, as for a waiting one.
    // Next version: one that carries a GIF of a page names the page (its picture is PROMPIT's recording of it).
    if (it && h.image && it.gif) line.push("with a GIF of " + it.gif + " (" + Math.max(1, Math.round(h.image.bytes / 1024)) + " KB)");
    else if (it && h.image) line.push("with an image (" + Math.max(1, Math.round(h.image.bytes / 1024)) + " KB)");
    // v12.85: and one that carries a video, as for a waiting one.
    if (it && h.video) line.push("with the video " + h.video.rel + " (" + (h.video.bytes / 1048576).toFixed(1) + " MB)");
    // Files: and one that carries a file, as for a waiting one.
    // Part B: a packed page says how many files it holds and how large it goes.
    if (it && h.file) line.push(fileRowWords(h.file));
    if (it && h.blocked) line.push("cannot be approved: " + h.blocked);
    sepText(head, line);
    head.title = "task #" + h.task + " · " + h.bytes + " bytes";
    const what = document.createElement("i");
    const text = !it ? "" : it.kind === "email" ? it.body : it.kind === "schedule" ? it.goal : it.text;
    what.textContent = text.slice(0, 160).replace(/\s+/g, " ");
    what.title = text.slice(0, 2000);
    const acts = document.createElement("span");
    acts.className = "snapacts";
    const mkb = (label, fn) => { const b = document.createElement("button"); b.className = "linkbtn"; b.textContent = label; b.onclick = fn; return b; };
    if (it && h.image) acts.appendChild(mkb("view image", () => askWithPicture(t.name, h.key, "The image", [h.image.rel, { sep: true }, Math.max(1, Math.round(h.image.bytes / 1024)) + " KB"], "CLOSE", false, true).catch(oops)));
    if (h.state !== "running") {
      if (it && !h.blocked) acts.appendChild(mkb("approve", () => decideOutbox(h.key, "approve", h.item, h.sha256, t, h.video, h.reminder).catch(oops)));
      acts.appendChild(mkb("reject", () => decideOutbox(h.key, "reject", h.item, undefined, t).catch(oops)));
    }
    row.appendChild(head); row.appendChild(what); row.appendChild(acts);
    list.appendChild(row);
  }
  const parts = ["approved", "sent", "failed", "rejected"].filter((k) => c[k]).map((k) => c[k] + " " + k);
  const heldRunning = held.filter((h) => h.state === "running").length, heldKept = held.length - heldRunning;
  const heldWords = [heldRunning ? heldRunning + " held until the task ends" : "", heldKept ? heldKept + " held, task did not finish" : ""].filter(Boolean);
  // Next version: a row that goes out by itself (`auto`) waits for nobody, so it is counted apart from those that need you.
  const autoN = pending.filter((p) => p.auto).length;
  const waiting = pending.length - autoN + heldKept;
  const autoWords = autoN ? [autoN + (autoN === 1 ? " goes out by itself" : " go out by themselves")] : [];
  sepText(counts, (waiting ? waiting + " waiting for you" : "nothing waiting") + (autoWords.length ? " · " + autoWords[0] : "") + (heldWords.length ? " · " + heldWords.join(" · ") : "") + (parts.length ? " · " + parts.join(" · ") : ""));
}

/** Prop: Set a reminder when asked. A REMINDER row's parts (sepText): the asker's name is a chat's, so only PROMPIT's
 *  separators are green. `row.reminder` is PROMPIT's record of it; a row without one says only that it is a reminder. */
const REMINDER_VIA = { discord: "Discord", telegram: "Telegram", slack: "Slack", email: "Email" };
function reminderLine(row, extra) {
  const rm = row.reminder;
  return ["REMINDER", ...(rm ? ["for " + rm.person_name, REMINDER_VIA[rm.via] || rm.via, (rm.daily ? "daily " + rm.daily + ", first " : "due ") + rm.due_words] : []), ...(extra ? [extra] : [])];
}

// v12.69 (S3): `sha` is the hash of the request text this row shows (the list's `sha256`). An approval carries it, and
// the server approves only that text: one the model rewrote after the list loaded is refused, not sent unseen.
// v12.75 (review g6 G7): `owner` is the folder the row was drawn for. It was read from the tab on screen at the moment of
// the press, and between a switch of folder and the new folder's list arriving the old rows are still there to press: the
// decision (or the question) named one folder and went to the other. The rows pass their folder; a caller that does not
// still gets the one on screen.
// v12.85: `video` is what the row listed of the video its request names (path, size, hash). An approval names that hash,
// and the server approves only those bytes; with none listed there is no approval.
/** Part B: what the approve window says of the files packed into a page: each with its size, and a script's or a style
 *  sheet's whole text to read. Pictures, sounds and videos are listed by name and size. Text only, never markup. */
/** Files: what a row says of what goes with its request: a file, a page (Part B: with what it packs), (Part C) a folder,
 *  (Part D) a sound file, a Word or PowerPoint file or a PDF PROMPIT wrote from a Markdown file, an Excel file it wrote from a
 *  .csv or .tsv, or a PDF of the project. */
function fileRowWords(f) {
  const mb = (n) => (n / 1048576).toFixed(1) + " MB";
  if (f.kind === "folder") return "with a folder (" + (Number(f.files) || 0) + " files, " + mb(Number(f.bytes) || 0) + ")";
  if (f.kind === "sound") return "with a sound file (" + mb(Number(f.bytes) || 0) + ")";
  if (f.kind === "pdf") return "with a PDF (" + mb(Number(f.bytes) || 0) + ")";
  if (f.kind === "office") return "with " + (f.as === "pptx" ? "a PowerPoint" : f.as === "pdf" ? "a PDF" : f.as === "xlsx" ? "an Excel" : "a Word") + " file (" + mb(Number(f.bytes) || 0) + ")";
  if (f.kind === "page") return f.packed ? "with a page (" + f.packed + " files packed, " + mb(Number(f.bytes) || 0) + ")" : "with a page";
  return "with a file";
}

/** Part C: what the approve window says of a folder's files: each with its size, and a text file's whole text to read.
 *  Pictures and sounds are listed by name and size (a picture also shows, askPictures). Text only, never markup. */
function folderWords(entries) {
  if (!Array.isArray(entries) || !entries.length) return "";
  const size = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
  return "\n\nIn the zip (" + entries.length + "):\n" + entries.map((e) => "  " + String(e.path) + " (" + String(e.kind) + ", " + size(Number(e.bytes) || 0) + ")").join("\n") +
    entries.filter((e) => typeof e.text === "string").map((e) => "\n\n--- " + String(e.path) + " ---\n" + e.text).join("");
}

/** Review B-2 (and C-1, a folder's): show these pictures in the approve window, above its text, each from its own data: URL (the bytes read for
 *  this approval); none clears them. A src that is not a picture's data: URL is never set. */
function askPictures(pics) {
  const box = $("ask-pics");
  if (!box) return;
  box.textContent = "";
  for (const p of Array.isArray(pics) ? pics : []) {
    const url = String(p && p.url || "");
    if (!/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(url)) continue;
    const img = document.createElement("img");
    img.className = "ask-pic";
    img.alt = String(p.rel ?? p.path);
    img.title = String(p.rel ?? p.path);
    img.src = url;
    box.appendChild(img);
  }
  box.classList.toggle("hidden", !box.childNodes.length);
}

function packedWords(packed) {
  if (!Array.isArray(packed) || !packed.length) return "";
  const size = (n) => n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
  return "\n\nPacked into the page (" + packed.length + "):\n" + packed.map((p) => "  " + String(p.rel) + " (" + String(p.kind) + ", " + size(Number(p.bytes) || 0) + ")").join("\n") +
    packed.filter((p) => typeof p.text === "string").map((p) => "\n\n--- " + String(p.rel) + " ---\n" + p.text).join("");
}

// Prop: Set a reminder when asked: `rem` is a REMINDER row's record (who, where, when), named in the approval.
async function decideOutbox(name, decision, item, sha, owner, video, rem) {
  const t = owner || AT(); if (!t) return;
  let shown = "";
  let clip = "";
  let doc = "";
  // Approving names exactly what leaves the machine, and to whom.
  // Title, then body, then the button label: the first version passed the
  // whole message as the TITLE, which the modal renders uppercase in one
  // line, and "APPROVE" as the body. Seen on the operator's screenshot.
  // v12.6: a Discord message or note names its destination nickname instead.
  // Built only when approving: a malformed request has no item and can still
  // be rejected.
  if (decision === "approve" && item.kind === "reminder") {
    if (!rem) { prompitAlert("This reminder has no record of PROMPIT's, so it cannot be approved. Look at OUTBOX again."); return; }
    const where = "For " + rem.person_name + " in " + (REMINDER_VIA[rem.via] || rem.via) + ", in the chat it was asked in\n"
      + (name.startsWith("reminder/") ? "Due " + rem.due_words : rem.daily ? "Every day at " + rem.daily + ", first " + rem.due_words : "Due " + rem.due_words);
    const after = name.startsWith("reminder/")
      ? "The courier sends it now, with \"Reminder: \" before these words."
      : "PROMPIT keeps it and sends these words at that time, with \"Reminder: \" before them, with no model and no second look. If that time has passed, it goes at once, marked late.";
    if (!await prompitConfirm(name.startsWith("reminder/") ? "Send this reminder?" : "Set this reminder?", where + "\n\n" + item.text + "\n\n" + after, "APPROVE")) return;
  } else if (decision === "approve") {
    const body = item.kind === "email" ? item.body : item.text;
    // v12.69 (S4): every field the courier sends is named, and the whole text is shown (the window scrolls). Until
    // v12.68 an email's Reply-To, which steers where the answers go, was sent and never shown, and a body past 600
    // characters was approved unread.
    const where = (item.kind === "email" ? "To: " + (item.to.length ? item.to.join(", ") : "you (your own address, under DEPLOY, Email)") + "\nSubject: " + item.subject
        + (item.reply_to ? "\nReply-To: " + item.reply_to : "") + (item.in_reply_to ? "\nIn reply to: " + item.in_reply_to : "")
      : item.kind === "message" ? "To Discord: " + item.to : item.kind === "telegram" ? "To Telegram" : item.kind === "slack" ? "To Slack" : "To Discord: your own channel")
      + (item.kind !== "email" && item.reply_to ? "\nAs a reply to message " + item.reply_to : "");
    // v12.50: under Email, only to the operator's own addresses; under a hand-written route, its allowlist.
    const after = item.kind === "email" ? "The courier delivers it only to addresses it allows: your own, under DEPLOY, Email, or a hand-written route's allowlist."
      : item.kind === "telegram" ? "The courier sends it in your bot's chat: as a reply to the message it answers, else to the first person on the list. Link previews are off."
      : item.kind === "slack" ? "The courier sends it in the app's direct message with the person it answers, else with the first person on the list. As plain text, link previews off."
      : "The courier posts it to that Discord channel, with mentions and link previews off.";
    // v12.53: with an image, the picture is IN this window, and the approval names the hash of the bytes shown here:
    // the server sends exactly those, or refuses (the file changed since).
    // Next version: a GIF of a page is the reply's picture, shown here the same way (the recording PROMPIT made of it).
    if (item.image || item.gif) {
      shown = await askWithPicture(t.name, name, "Send this, with this image?",
        where + (item.gif ? "\nGIF of: " + item.gif : "\nImage: " + item.image) + "\n\n" + body +
        "\n\n" + after + " The picture above is what goes, byte for byte. This cannot be unsent.",
        "APPROVE");
      if (!shown) return;
    } else if (item.video) {
      // v12.85 (review, 31 October 2026): the video plays IN this window, and the approval names the hash of the bytes in
      // it: the server sends exactly those, or refuses (the file changed since). Before, the window only named the file,
      // and what the operator had watched in PREVIEW could have been replaced by then.
      if (!video || !video.sha256) { prompitAlert("This request's video was not listed, so it cannot be approved. Look at OUTBOX again."); return; }
      clip = await askWithVideo(t.name, name, "Send this, with this video?",
        where + "\nVideo: " + item.video + "\n\n" + body +
        "\n\n" + after + " The video above is what goes, byte for byte, kept for the courier when you approve. This cannot be unsent.",
        "APPROVE");
      if (!clip) return;
    } else if (item.file && /\.wav$/i.test(item.file)) {
      // Part D: a speech file plays IN this window, fetched now, and the approval names the hash of those very bytes, as a
      // video's does: the server reads once more and sends exactly those, or refuses (the file changed since).
      doc = await askWithVideo(t.name, name, "Send this, with this sound file?",
        where + "\nSound file: " + item.file + "\n\n" + body +
        "\n\n" + after + " The sound above is what goes, byte for byte, kept for the courier when you approve. This cannot be unsent.",
        "APPROVE", "sound");
      if (!doc) return;
    } else if (item.file || item.folder) {
      // Files: the file is read again now, through the reader, as it would go (a page inside its lock), and its whole
      // text is shown here (for a page, the Prop's page as read). The approval names the hash of what was read: the
      // server reads once more, and sends exactly those bytes or refuses (the file changed since).
      const r = await post("/api/outbox/file", { project: t.name, name }).catch(() => null);
      const f = r && r.ok && r.data && typeof r.data.sha256 === "string" && (!item.folder || typeof r.data.manifest === "string") ? r.data : null;
      if (!f) { prompitAlert((r && r.data && r.data.error) || "This request's file could not be read, so it cannot be approved. Look at OUTBOX again."); return; }
      // Part C: a folder goes as one zip; the window lists every file in it, and the approval names the list's hash.
      // Review B-2, C-1: each picture packed into the page, or in the folder, shows while the window asks.
      askPictures(item.folder ? f.entries : f.packed);
      let yes = false;
      try {
        if (item.folder) {
          yes = await prompitConfirm("Send this, with this folder?",
            where + "\nFolder: " + item.folder + ", sent as " + f.name + " (" + f.bytes + " bytes)\n\n" + body +
            "\n\n" + after + " The files below are what goes, zipped and kept for the courier when you approve. This cannot be unsent." + folderWords(f.entries),
            "APPROVE");
        } else {
          yes = await prompitConfirm("Send this, with this file?",
            where + "\nFile: " + f.name + " (" + (f.kind === "page" ? "a page, sent inside the locked frame" : f.kind === "office" ? (item.as === "pptx" ? "a PowerPoint" : item.as === "pdf" ? "a PDF" : item.as === "xlsx" ? "an Excel" : "a Word") + " file PROMPIT writes from " + item.file : f.kind === "pdf" ? "a PDF of this project, sent as it is" : "text") + ", " + f.bytes + " bytes)\n\n" + body +
            "\n\n" + after + (f.kind === "office" ? " The file is written from the text below, and kept for the courier when you approve. This cannot be unsent.\n\n" : f.kind === "pdf" ? " The PDF is what goes, byte for byte, kept for the courier when you approve. PROMPIT checked that it holds no scripts, actions, links or attached files. This cannot be unsent.\n\n" : " The file below is what goes, kept for the courier when you approve. This cannot be unsent.\n\n") +
            // Ruling R2 (the operator, 7 December 2026): PROMPIT's own fixed line for a page, above its text; never a model's words.
            (f.kind === "page" ? "A page runs in the browser of whoever opens it. It cannot load other files or move the tab, but in Chrome and Edge it can still contact a server and send what it holds.\n\n" : "") +
            String(f.text) + packedWords(f.packed),
            "APPROVE");
        }
      } finally { askPictures([]); }
      if (!yes) return;
      doc = item.folder ? f.manifest : f.sha256;
    } else if (!await prompitConfirm(
      "Send this?",
      where + "\n\n" + body +
      "\n\n" + after + " This cannot be unsent.",
      "APPROVE")) return;
  }
  // v12.35: through post(), which sends text. This was api() with an OBJECT body (v12.6 to v12.34): fetch sends
  // an object as "[object Object]", the server read no project, and every APPROVE and REJECT answered
  // "unknown project". The suite's v12.35 tests send it through the page's own api() into the real endpoint.
  const req = { project: t.name, name, decision };
  if (decision === "approve" && sha) req.request_sha256 = sha;
  if (shown) req.image_sha256 = shown;
  if (clip) req.video_sha256 = clip;   // v12.85
  if (doc) req.file_sha256 = doc;   // Files
  const r = await post("/api/outbox/decide", req);
  if (!r.ok) { prompitAlert(r.data && r.data.error || "could not record that decision"); return; }
  await loadOutbox(t);
}

async function loadSnaps(t) {
  // Next version: with no folder on screen, no points (ROLLBACK lives in HISTORY, which shows with no folder open).
  if (!t && !AT()) { $("snap-wrap").classList.add("hidden"); $("snap-list").textContent = ""; const c = $("snap-count"); if (c) c.textContent = ""; return; }
  if (!t || t !== AT()) return;
  const wrap = $("snap-wrap"), list = $("snap-list");
  const r = await api("/api/snapshots?project=" + encodeURIComponent(t.name)).catch(() => null);
  // v12.75 (review g6 G7): see loadOutbox. The folder now on screen reads its own points.
  if (t !== AT()) return;
  const rows = (r && r.ok && r.data && r.data.snapshots) || [];
  wrap.classList.toggle("hidden", !rows.length);
  list.textContent = "";
  // Next version: ROLLBACK's head says how many points there are, and "12 of N" when more exist than are listed.
  const count = $("snap-count");
  if (count) count.textContent = !rows.length ? "" : rows.length > 12 ? "12 of " + rows.length + " points" : rows.length + (rows.length === 1 ? " point" : " points");
  for (const s of rows.slice(0, 12)) {
    const row = document.createElement("div");
    row.className = "snaprow";
    // Next version: the locale's short date and time on the card, the full one in its title.
    const when = document.createElement("b");
    const at = new Date(s.at || 0);
    when.textContent = at.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
    when.title = at.toLocaleString();
    const what = document.createElement("i");
    // `skipped` is the server's own count of files the capture saw and could
    // not store; it reached the API row in v11.35 and was dropped here.
    // Parts (sepText): the label is the point's own, so only PROMPIT's separator is green.
    sepText(what, [s.incomplete ? s.label + " — incomplete, cannot restore" : s.label, ...(s.skipped ? [s.skipped + " file(s) not captured"] : [])]);
    // Next version: the label is cut to one line on the card, so its title holds all of it.
    what.title = what.textContent + " · " + s.files + " file(s)";
    const acts = document.createElement("span");
    acts.className = "snapacts";
    const mk = (label, fn) => {
      const b = document.createElement("button");
      b.className = "linkbtn";
      b.textContent = label;
      b.onclick = fn;
      return b;
    };
    // v12.75 (review g6 G7): a row acts on the folder it was drawn for (the last argument), not the tab on screen when it
    // is pressed.
    acts.appendChild(mk("changes", () => showSnapDiff(s.id, t).catch(oops)));
    if (!s.incomplete) acts.appendChild(mk("restore", () => restoreSnap(s.id, t).catch(oops)));
    row.appendChild(when); row.appendChild(what); row.appendChild(acts);
    list.appendChild(row);
  }
}

async function showSnapDiff(id, owner) {
  const t = owner || AT(); if (!t) return;
  const r = await api("/api/snapshots/diff?project=" + encodeURIComponent(t.name) + "&id=" + encodeURIComponent(id));
  if (!r.ok) { prompitAlert(r.data && r.data.error || "could not read that rollback point"); return; }
  const d = r.data;
  const say = (label, arr) => arr.length ? label + " (" + arr.length + "): " + arr.slice(0, 20).join(", ") + (arr.length > 20 ? " …" : "") : "";
  const parts = [say("changed", d.changed), say("added", d.added), say("removed", d.removed)].filter(Boolean);
  // A diff taken over a TRUNCATED walk lists files that are sitting on disk as
  // "removed", because the walk never reached them (v11.50). The server says so
  // now; saying nothing here would leave the operator reading the same lie in
  // the one list they consult before pressing restore.
  if (d.incomplete) {
    parts.unshift("This list is PARTIAL: the project has grown past what a rollback point can hold ("
      + d.incomplete + "), so anything the scan did not reach is listed as removed when it is still there. "
      + "A restore of this point is refused for the same reason.");
  }
  prompitAlert(parts.length ? parts.join("\n\n") : "Nothing has changed since that point.");
}

async function restoreSnap(id, owner) {
  const t = owner || AT(); if (!t) return;
  // The confirm names the destruction, because that is the half people do not
  // expect: files created since the point are REMOVED, not merged.
  if (!await prompitConfirm(
    "Restore " + t.name + " to " + id + "?",
    "Files will be put back as they were, and files created since then will be REMOVED. " +
    "A fresh rollback point is taken first, so this can itself be undone.",
    "Restore")) return;
  const r = await post("/api/snapshots/restore", { project: t.name, id });
  if (!r.ok) { prompitAlert(r.data && r.data.error || "restore failed"); return; }
  const stuck = r.data.removalFailed || [];
  prompitAlert("Restored: " + r.data.restored + " file(s) put back, " + r.data.removed + " removed" +
    (r.data.missing && r.data.missing.length ? ", " + r.data.missing.length + " could not be found in the store" : "") + "." +
    // A file the OS would not delete — an editor or a dev server holding it —
    // is the one file that makes this a different state from the one asked
    // for, so it is named rather than swallowed (v11.50).
    (stuck.length ? "\n\n" + stuck.length + " file(s) could NOT be removed, most likely because something has them open: "
      + stuck.slice(0, 10).join(", ") + (stuck.length > 10 ? " …" : "")
      + "\n\nClose whatever is holding them and restore again." : ""));
  await loadTree(t).catch(() => {});
  // v12.69 (B6): the point this restore took first is a row now, and the open file may be another copy.
  await loadSnaps(t).catch(() => {});
  await openFileChanged(t).catch(() => {});
}

async function clearSnaps() {
  const t = AT(); if (!t) return;
  if (!await prompitConfirm("Delete every rollback point for " + t.name + "?",
    "The project itself is untouched, but nothing can be rolled back afterwards.", "Delete")) return;
  const r = await post("/api/snapshots/clear", { project: t.name });
  if (!r.ok) { prompitAlert(r.data && r.data.error || "could not clear the store"); return; }
  await loadSnaps(t);
}
const relOf = (abs, root) => { const a = String(abs).replace(/\\/g, "/"), r = String(root).replace(/\\/g, "/").replace(/\/+$/, ""); return a.startsWith(r + "/") ? a.slice(r.length + 1) : abs; };
/** Icon buttons (2026-11-10): a DEPLOY or connector-window button that is only a drawn icon (UI_ICONS), made with the
 *  row's own mk. Its word is its name on hover and for a screen reader. */
function depIconBtn(mk, cls, icon, label) {
  const b = mk("button", cls);
  b.type = "button"; b.title = label;
  b.setAttribute("aria-label", label);
  b.appendChild(uiIcon(icon));
  return b;
}
/** Everything @ can name: files, and FOLDERS.
 *
 *  A folder was always ATTACHABLE. resolveAttachments has handled a directory
 *  since the tray existed, listing its immediate contents. It was simply never
 *  offerable, because this walker collected files only. Naming a folder is how
 *  you say "here is where this lives" in one token instead of eight, which is
 *  most of what makes a task quick to write.
 *
 *  A folder carries a trailing slash into the picker, the composer text and the
 *  tray. That is what tells "src" the folder from "src" a file with no
 *  extension. The slash does NOT go to the server: it decides what a path is by
 *  asking the filesystem, which is the only answer that cannot be spoofed by a
 *  name. */
function collect(node, t) {
  if (node.type === "File") { t.filePaths.push(relOf(node.data.path, t.root)); return; }
  const rel = relOf(node.data.path, t.root);
  // Not the root itself: "@" the whole project IS the project, and it would sit
  // at the top of every picker as an answer nobody is looking for.
  if (rel && rel !== node.data.path) t.filePaths.push(rel.replace(/[/]+$/, "") + "/");
  for (const c of node.data.children || []) collect(c, t);
}
/* A folder icon and a file icon, drawn rather than typed.
 *
 *  The tree used to distinguish the two with "▸" against "·", which at 11px is
 *  a caret against a dot — and the row already HAS a caret, doing the other job
 *  of saying whether the folder is open. So the only reliable tell for a file
 *  was the absence of something.
 *
 *  createElementNS, never innerHTML: these sit on the same row as a filename,
 *  and §3 allows exactly two HTML-string builders in this app, both of which
 *  escape their own input. Neutral by construction — currentColor, so they take
 *  --mut2 from .tr .ic and the accent from .tr.sel with no colour of their own
 *  (§0.7: one definition of each value, in :root). */
const SVG_NS = "http://www.w3.org/2000/svg";
const ICON_PATHS = {
  // A plain tab folder, and a page with its corner turned.
  folder: ["M3 6.2a1.6 1.6 0 0 1 1.6-1.6h3.4l1.7 2h6.7a1.6 1.6 0 0 1 1.6 1.6v8.6a1.6 1.6 0 0 1-1.6 1.6H4.6A1.6 1.6 0 0 1 3 16.8z"],
  file: ["M6 3.4h6.2L17 8.2v12.4a1.4 1.4 0 0 1-1.4 1.4H6a1.4 1.4 0 0 1-1.4-1.4V4.8A1.4 1.4 0 0 1 6 3.4z", "M12 3.6v4.8h4.8"],
};
function treeIcon(kind) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", kind === "folder" ? "0 0 22 22" : "0 0 22 25");
  svg.setAttribute("width", "13"); svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ICON_PATHS[kind]) {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

function renderTree() {
  const host = $("tree"), t = AT();
  host.innerHTML = "";
  if (!t || !t.tree) { host.innerHTML = '<div class="empty">No files indexed.</div>'; return; }
  host.appendChild(treeNode(t.tree, 0, t, true));
}
function treeNode(node, depth, t, isRoot) {
  const wrap = document.createElement("div");
  if (node.type === "Folder") {
    const key = node.data.path, open = isRoot || t.expanded.has(key);
    const row = document.createElement("div");
    row.className = "tr"; row.style.paddingLeft = depth * 12 + "px";
    const car = document.createElement("span"); car.className = "car"; car.textContent = open ? "▼" : "▶";
    const ic = document.createElement("span"); ic.className = "ic"; ic.appendChild(treeIcon("folder"));
    const nm = treeName(node.data.name);
    row.appendChild(car); row.appendChild(ic); row.appendChild(nm);
    // v12.53: delete from here (never the project folder itself, which is the root row).
    if (!isRoot) row.appendChild(treeDelete(t, relOf(node.data.path, t.root)));
    focusRow(row).onclick = () => { if (t.expanded.has(key)) t.expanded.delete(key); else t.expanded.add(key); renderTree(); };
    wrap.appendChild(row);
    if (open) for (const c of node.data.children || []) wrap.appendChild(treeNode(c, depth + 1, t, false));
  } else {
    const rel = relOf(node.data.path, t.root);
    const row = document.createElement("div");
    row.className = "tr" + (t.editorRel === rel ? " sel" : "");
    row.style.paddingLeft = depth * 12 + 14 + "px";
    const ic = document.createElement("span"); ic.className = "ic"; ic.appendChild(treeIcon("file"));
    const nm = treeName(node.data.name);
    row.appendChild(ic); row.appendChild(nm);
    row.appendChild(treeDelete(t, rel));
    focusRow(row).onclick = () => openFile(rel, { fromTree: true }).catch(oops);
    wrap.appendChild(row);
  }
  return wrap;
}

/* A tree row's name: cut to its row with an ellipsis (prompit.css .tr-nm), the whole name in its title. textContent and
   title only, like every file name on this page (§3). */
function treeName(name) {
  const nm = document.createElement("span");
  nm.className = "tr-nm"; nm.textContent = name; nm.title = name;
  return nm;
}

/* The delete control on a tree row (v12.53; the operator, 12 October 2026: "delete files via prompit rather than going
   through file explorer"). A real button, so the keyboard reaches it; it shows when its row is pointed at or it has the
   focus. The name it deletes goes through textContent only, like every file name on this page (§3). */
function treeDelete(t, rel) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "tr-del"; b.textContent = "×";
  b.title = "Delete " + rel; b.setAttribute("aria-label", "Delete " + rel);
  b.onclick = (e) => { e.stopPropagation(); deleteEntry(t, rel).catch(oops); };
  return b;
}
/** Ask the server what a delete would do (it changes nothing), say so in PROMPIT's own window, then delete. The
 *  server decides whether ROLLBACK can put it back; when it cannot, the button says FOR GOOD and the request says
 *  `permanent`, which is the only way the server deletes what no rollback point holds. */
async function deleteEntry(t, rel) {
  const ask = (extra) => api("/api/workspace/delete", { method: "POST", body: JSON.stringify(Object.assign({ project: t.name, rel }, extra)) });
  const look = await ask({ dry: true });
  if (!look.ok || !look.data || look.data.error) { prompitAlert((look.data && look.data.error) || "could not look at that", "COULD NOT DELETE"); return; }
  const x = look.data;
  const what = x.kind === "folder" ? "the folder “" + rel + "”" + (x.files ? " and the " + x.files + " file" + (x.files === 1 ? "" : "s") + " in it" : " (no files in it)")
    : x.kind === "link" ? "the link “" + rel + "”" : "“" + rel + "”";
  const open = t.editorRel && (t.editorRel === rel || t.editorRel.startsWith(rel + "/"));
  const body = "Delete " + what + "?\n\n" + (x.undo ? "A rollback point is kept first, so ROLLBACK can put it back." : x.why)
    + (open && t.editorDirty ? "\n\nYour unsaved changes to “" + t.editorRel + "” are dropped." : "");
  if (!await prompitConfirm(x.kind === "folder" ? "DELETE FOLDER" : x.kind === "link" ? "DELETE LINK" : "DELETE FILE", body, x.undo ? "DELETE" : "DELETE FOR GOOD", true)) return;
  const r = await ask({ permanent: !x.undo });
  if (!r.ok || !r.data || r.data.error) { prompitAlert((r.data && r.data.error) || ("the server answered " + r.status), "COULD NOT DELETE"); await loadTree(t).catch(oops); return; }
  // The editor was showing it: nothing is left to show.
  if (open) { t.editorRel = ""; t.editorText = ""; t.editorDirty = false; t.editorMode = "view"; t.editorBinary = null; }
  await loadTree(t).catch(oops);
  if (AT() === t) renderRight();
}

/* ---------------------------- right panel ---------------------------- */
function rtab(which) {
  const t = AT(); if (t) t.rightTab = which;
  lastRightTab = which;
  saveUiPrefs({ right_tab: which });
  renderRight();
}
/** The tab the right panel is on. With no folder open there is no Shell or Review to keep a tab for; Resources is the
 *  machine's, not a folder's, so it stays reachable. */
function rightTabNow() { const t = AT(); return t ? t.rightTab : (lastRightTab === "resources" ? "resources" : "shell"); }
/** What the panel draws for a tab: "split" (Shell and Resources as two rows) when split view is on and the tab is one of
 *  those two, else the tab itself. Review ("files") is always drawn alone. */
function rightViewOf(tab) { return inspSplit && tab !== "files" ? "split" : tab; }
/** The split button. From Review, split shows Shell on top and Resources below; from Shell or Resources the tab stays on
 *  top. Turning it off keeps the tab. */
function toggleInspSplit() {
  inspSplit = !inspSplit;
  saveUiPrefs({ right_split: inspSplit });
  if (inspSplit && rightTabNow() === "files") { rtab("shell"); return; }
  renderRight();
}
/** The SHELL / RESOURCES / FILES tab buttons only: which one is on, and the shell's unread
 *  mark. v12.69 (B2): a line of shell output while a file is open repaints
 *  THIS and nothing else. It used to call renderRight, which rebuilt the editor
 *  on every line of a Pump run: the caret, the selection and the scroll went. */
function paintRightTabs() {
  const t = AT(), which = rightTabNow(), split = rightViewOf(which) === "split";
  // Split: both rows are on screen, so both tabs are lit and the shell has nothing unread. The tab on top is the
  // bright one ("top"), the other the dim one ("under"), and each title says which; out of split neither is set.
  const pos = (tab) => (split ? (which === tab ? " top" : " under") : "");
  const title = (tab, name) => (split ? (which === tab ? name + " (on top)" : name + ": press to put it on top") : name);
  $("rt-shell").className = "rt" + (which === "shell" || split ? " on" : "") + pos("shell") + (t && t.shellUnread && !split ? " unread" : "");
  $("rt-res").className = "rt" + (which === "resources" || split ? " on" : "") + pos("resources");
  $("rt-files").className = "rt" + (which === "files" ? " on" : "");
  $("rt-shell").title = title("shell", "Shell");
  $("rt-res").title = title("resources", "Resources");
}
function renderRight() {
  const t = AT(), which = rightTabNow(), split = rightViewOf(which) === "split";
  const shell = which === "shell" || split, res = which === "resources" || split;
  if (t && shell) t.shellUnread = false;
  paintRightTabs();
  const btn = $("insp-split");
  btn.setAttribute("aria-pressed", inspSplit ? "true" : "false");
  btn.title = inspSplit ? "Back to one view" : "Split view: Shell and Resources together";
  // Split view: the tab picked is the top row. Only Resources is moved, so the shell keeps its scroll; out of split it
  // goes back below Shell, where it always was.
  const insp = $("insp"), ps = $("pane-shell"), pr = $("pane-res");
  insp.classList.toggle("split", split);
  if (split && which === "resources") { if (pr.nextElementSibling !== ps) insp.insertBefore(pr, ps); }
  else if (ps.nextElementSibling !== pr) insp.insertBefore(pr, ps.nextElementSibling);
  // Two rows are named for a screen reader; one view is named by its lit tab.
  for (const [el, name] of [[ps, "Shell"], [pr, "Resources"]]) {
    if (split) { el.setAttribute("role", "region"); el.setAttribute("aria-label", name); }
    else { el.removeAttribute("role"); el.removeAttribute("aria-label"); }
  }
  ps.classList.toggle("hidden", !shell);
  pr.classList.toggle("hidden", !res);
  $("pane-files").classList.toggle("hidden", which !== "files");
  // The line figure belongs to the file being REVIEWED. Left standing while
  // another tab is up it reads as that tab's line count, which it is not.
  if (which !== "files") { $("rev-lines").textContent = ""; $("rev-lines").title = "Lines in the file being viewed"; }
  // The pane is re-rendered: switching back to SHELL used to show whatever
  // the previous tab had left in the DOM.
  if (shell) renderShell();
  if (res) renderResources();
  if (!shell && !res) renderReview();
}

/* ---------------------------- resources tab ---------------------------- */
/* What the machine reports about itself (prompit_meter.ts), asked for once a second and ONLY while this tab is on
   screen, on its own or as a row of the split view: the server samples for a few seconds after each ask and then
   stops. resData is the last answer; null means "nothing to show yet", which paints dashes and claims nothing, not
   even "not read". */
let resData = null, resTimer = null, resBusy = 0, resSeq = 0;
const RES_WHOLE = "Whole device";   // COVER_WHOLE in prompit_meter.ts: the one coverage that is the full draw

function resOnScreen() {
  const v = rightViewOf(rightTabNow());
  return (v === "resources" || v === "split") && !inspCollapsed && !document.hidden && $("pane-res").offsetParent !== null;
}
async function resPoll() {
  const v = rightViewOf(rightTabNow());
  if (v !== "resources" && v !== "split") { clearInterval(resTimer); resTimer = null; resData = null; return; }
  // Folded, behind another window, or under Promport: nothing is asked for, and an old figure is not left standing.
  if (!resOnScreen()) { if (resData) { resData = null; paintResources(); } return; }
  const now = performance.now();
  if (resBusy && now - resBusy < 10000) return;
  resBusy = now;
  const seq = ++resSeq;
  let r = null;
  try { r = await post("/api/meter"); } catch { /* the server is away: the figures go back to dashes */ }
  if (seq !== resSeq) return;   // a later ask went out while this one hung; its answer is the one shown
  resBusy = 0;
  resData = resOnScreen() && r && r.ok && r.data && r.data.power ? r.data : null;
  paintResources();
}
function renderResources() {
  paintResources();
  if (resTimer === null) { resTimer = setInterval(resPoll, 1000); resPoll(); }
}

/** The last minute of power as a stepped line: one step a second, oldest on the left. A second with no reading is a
 *  gap in the line, never a zero and never a bridge between its neighbours. */
function resGraph(history, top) {
  const NS = "http://www.w3.org/2000/svg", W = 300, H = 40, n = 60, dx = W / n;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "res-graph"); svg.setAttribute("viewBox", "0 0 " + W + " " + H);
  svg.setAttribute("preserveAspectRatio", "none"); svg.setAttribute("aria-hidden", "true");
  const h = Array.isArray(history) ? history.slice(-n) : [], off = n - h.length;
  const mx = top > 0 ? top * 1.08 : 1;
  const y = (v) => (H - 1 - Math.min(1, Math.max(0, v / mx)) * (H - 2)).toFixed(1);
  let line = "", area = "", open = false;
  for (let i = 0; i < n; i++) {
    const v = i < off ? null : h[i - off], ok = typeof v === "number" && Number.isFinite(v);
    if (ok) {
      const a = (i * dx).toFixed(1), b = ((i + 1) * dx).toFixed(1), yy = y(v);
      if (open) { line += "L" + a + " " + yy; area += "L" + a + " " + yy; }
      else { line += "M" + a + " " + yy; area += "M" + a + " " + H + "L" + a + " " + yy; open = true; }
      line += "L" + b + " " + yy; area += "L" + b + " " + yy;
    }
    if (open && (!ok || i === n - 1)) { area += "L" + ((ok ? i + 1 : i) * dx).toFixed(1) + " " + H + "Z"; open = false; }
  }
  if (line) {
    const pa = document.createElementNS(NS, "path"), pl = document.createElementNS(NS, "path");
    pa.setAttribute("class", "a"); pa.setAttribute("d", area);
    pl.setAttribute("class", "l"); pl.setAttribute("d", line); pl.setAttribute("vector-effect", "non-scaling-stroke");
    svg.append(pa, pl);
  }
  return svg;
}

/** Build the Resources pane from resData. Text only (textContent), the app's own header, meter and tokens. A figure
 *  the machine did not give is a dash; "not read" is said only once the readers have had their first seconds. */
function paintResources() {
  const d = resData, pane = $("pane-res"), out = [];
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const known = (v) => typeof v === "number" && Number.isFinite(v);
  const settled = !!d && !d.warming;
  const frac = (a, b) => known(a) && known(b) && b > 0 ? Math.min(1, Math.max(0, a / b)) : 0;
  const watts = (v) => v < 99.95 ? v.toFixed(1) : String(Math.round(v));
  // Three figures or so, whatever the size: 0.004, 1.31, 16.4, 2,240.
  const fig = (v) => { if (!known(v)) return null; const dp = v < 0.9995 ? 3 : v < 9.995 ? 2 : v < 99.95 ? 1 : 0; return dp ? v.toFixed(dp) : Math.round(v).toLocaleString("en-US"); };
  const sect = (title, right) => { const s = el("div", "sect"); s.append(el("span", "", title), el("span", "grow")); if (right) s.append(right); return s; };
  const pill = (text) => { const q = el("span", "res-cov" + (text === RES_WHOLE ? " on" : "")); q.append(el("i"), el("span", "", text)); return q; };
  const row = (k, v, unit, f, hot) => {
    const r = el("div", "res-row"); r.append(el("span", "res-k", k));
    if (v == null) { r.append(el("span", "res-none", settled ? "not read" : ""), el("span", "res-dash", "—")); return r; }
    const bar = el("span", "meter res-bar"), fill = el("i", hot ? "hot" : ""); fill.style.width = Math.round(f * 100) + "%"; bar.append(fill);
    const val = el("span", "res-v"); val.append(el("b", hot ? "hot" : "", v), el("span", "", " " + unit));
    r.append(bar, val); return r;
  };
  const strip = (cells) => {
    const g = el("div", "res-strip");
    for (const [k, v, unit] of cells) {
      const c = el("div", "res-cell"), f = el("div", "res-fig" + (v == null ? " none" : ""), v == null ? "—" : v);
      if (v != null && unit) f.append(el("span", "", " " + unit));
      c.append(el("div", "res-k", k), f); g.append(c);
    }
    return g;
  };

  // POWER: the figure, the last minute, then what the figure is made of.
  const p = d && d.power ? d.power : null;
  const w = p && known(p.watts) ? p.watts : null, peak = p && known(p.peak) ? p.peak : null;
  const top = Math.max(w === null ? 0 : w, peak === null ? 0 : peak);
  out.push(sect("Power", settled && p ? pill(String(p.coverage)) : null));
  const pw = el("div", "res-body res-power"), head = el("div", "res-top");
  head.append(el("b", "res-big" + (w === null ? " none" : ""), w === null ? "—" : watts(w)));
  if (w !== null) head.append(el("span", "res-unit", "W"));
  head.append(el("span", "grow"));
  if (peak !== null) { const pk = el("span", "res-peak", "Peak "); pk.append(el("b", "", watts(peak)), el("span", "", " W")); head.append(pk); }
  const axis = el("div", "res-axis"); axis.append(el("span", "", "60 s"), el("span", "", "Now"));
  pw.append(head, resGraph(p ? p.history : [], top), axis);
  for (const x of (p && Array.isArray(p.parts) ? p.parts : [])) pw.append(row(String(x.k), known(x.w) ? watts(x.w) : null, "W", frac(x.w, top), false));
  out.push(pw);

  // MEMORY: amber from 85% full.
  out.push(sect("Memory"));
  const mm = el("div", "res-body");
  for (const m of (d && Array.isArray(d.mem) && d.mem.length ? d.mem : [{ k: "RAM" }, { k: "VRAM" }])) {
    const ok = known(m.used) && known(m.total) && m.total > 0, f = frac(m.used, m.total);
    mm.append(row(String(m.k), ok ? (m.used / 1024).toFixed(1) : null, ok ? "/ " + (m.total / 1024).toFixed(1) + " GB" : "", f, f >= 0.85 && m.calm !== true));
  }
  out.push(mm);

  // GPU: amber from 85 °C.
  const g = d && d.gpu ? d.gpu : {};
  out.push(sect("GPU"));
  const gp = el("div", "res-body");
  gp.append(row("Busy", known(g.busy) ? String(Math.round(g.busy)) : null, "%", frac(g.busy, 100), false),
    row("Temp", known(g.temp) ? String(Math.round(g.temp)) : null, "°C", frac(g.temp, 100), known(g.temp) && g.temp >= 85));
  out.push(gp);

  // CLOCKS, in GHz. The memory clock has a cell only on a card that reports one.
  const c = d && d.clocks ? d.clocks : {};
  const ghz = (v) => known(v) && v > 0 ? (v / 1000).toFixed(2) : null;
  const cells = [["CPU", ghz(c.cpu), "GHz"], ["GPU", ghz(c.gpu), "GHz"]];
  if (ghz(c.vram) !== null) cells.push(["VRAM", ghz(c.vram), "GHz"]);
  out.push(sect("Clocks"), strip(cells));

  // LAST TASK: the Steam Deck only (the server sends none anywhere else).
  if (d && d.deck) {
    const l = d.last && known(d.last.wh) ? d.last : null;
    out.push(sect("Last task", l ? pill(String(l.coverage)) : null),
      strip([["Tok / Wh", l ? fig(l.tokPerWh) : null, ""], ["Energy", l ? fig(l.wh) : null, "Wh"], ["Per token", l ? fig(l.jPerTok) : null, "J"]]));
  }
  pane.replaceChildren(...out);
}

/** `opts.fromTree`: the operator clicked the file in the tree. Only that click opens an HTML or Markdown file in PREVIEW
 *  by itself (next version); a file opened any other way (a chat link, a search hit, a refresh) opens as before. */
async function openFile(rel, opts) {
  // Next version: a press outside the open preview that clicked this open closes the preview once the open has finished,
  // unless it showed the preview (prompit_ui_engine.js, previewPressSettle); a refusal, an error or Cancel closes it too.
  const press = previewTakePress();
  try {
    const t = AT(); if (!t) return;
    if (t.editorDirty && t.editorRel && !await prompitConfirm("UNSAVED CHANGES",
      "Discard unsaved changes to “" + t.editorRel + "”?", "DISCARD")) return;
    const r = await api("/api/workspace/file", { method: "POST", body: JSON.stringify({ project: t.name, rel }) });
    if (r.data.error) { setStatus(t, "⚠ " + r.data.error, true); return; }
    // v12.74: a binary file comes back as what it is, never as text: a picture opens in PREVIEW (when the server says
    // Preview would show it), anything else is "not shown". Nothing of it is in the editor, so SAVE has nothing to write.
    t.editorBinary = binaryInfo(r.data);
    t.editorRel = rel; t.editorText = t.editorBinary ? "" : r.data.content; t.editorDirty = false;
    t.editorBase = t.editorBinary ? "" : (r.data.sha256 || ""); t.editorStale = false;
    if (t.editorBinary && t.editorBinary.preview) openPreviewAt(t, rel);
    else if (!t.editorBinary && opts && opts.fromTree && /\.(html?|md|markdown)$/i.test(rel)) openPreviewAt(t, rel);
    // Files open READING first: numbered, highlighted, exactly like a proposal.
    // EDIT is one click away; most opens are looks, not changes.
    t.editorMode = "view";
    t.rightTab = "files";
    // Opening a file has to SHOW it. Clicking one while the inspector was hidden
    // loaded it into a panel nobody could see, which reads as nothing happening.
    if (inspCollapsed) collapseInspector(false);
    renderTree(); renderRight();
  } finally {
    if (press) previewPressSettle(press);
  }
}

/** Re-read the open file from disk. openFile owns the unsaved-changes
 *  confirm and the render; the one thing preserved across the reload is the
 *  view/edit mode, because a refresh is "show me the disk", not "put me back
 *  in reading mode". */
async function refreshReviewFile() {
  const t = AT(); if (!t || !t.editorRel) return;
  const mode = t.editorMode;
  const rel = t.editorRel;
  await openFile(rel);
  // Only restore the mode if the reload actually happened (a declined
  // discard-confirm leaves everything as it was).
  if (t.editorRel === rel && !t.editorDirty) { t.editorMode = mode; renderReview(); }
}

/** The open file changed on disk: a model wrote it, a restore put another copy back (v12.69, B6). An unedited buffer
 *  is simply re-read, keeping view or edit; an edited one is left alone and marked, and its SAVE asks before it goes
 *  over the new content (the server refuses it otherwise). A file that is gone closes when nothing was edited. */
async function openFileChanged(t) {
  if (!t || !t.editorRel) return;
  const rel = t.editorRel;
  if (t.editorDirty) {
    t.editorStale = true;
    setStatus(t, "⚠ " + rel + " changed on disk while you were editing it. SAVE will ask before writing over it.", true);
    return;
  }
  const r = await api("/api/workspace/file", { method: "POST", body: JSON.stringify({ project: t.name, rel }) });
  if (t.editorRel !== rel || t.editorDirty) return;
  if (r.status === 404) {
    t.editorRel = ""; t.editorText = ""; t.editorBase = ""; t.editorMode = "view"; t.editorBinary = null;
    setStatus(t, rel + " is no longer on disk, so it was closed.", false);
  } else if (r.data && !r.data.error) {
    // v12.74: what it is now: a file that became binary is shown as one, never as text.
    t.editorBinary = binaryInfo(r.data);
    t.editorText = t.editorBinary ? "" : r.data.content; t.editorBase = t.editorBinary ? "" : (r.data.sha256 || ""); t.editorStale = false;
  } else return;
  if (AT() === t && t.rightTab === "files") renderReview();
}
const sameRel = (a, b) => String(a || "").replace(/\\/g, "/") === String(b || "").replace(/\\/g, "/");

/** AUD: TRANSCRIBE on an open audio file. The transcript is written beside it by the server; one already there is
 *  written over only once the operator says so. The transcript then opens, as text. */
async function transcribeOpenFile(t, rel, btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = "transcribing…";
  try {
    let r = await post("/api/audio/transcribe", { project: t.name, rel });
    if (!r.ok && r.data && r.data.exists) {
      const out = rel.replace(/\.(wav|mp3|flac)$/i, "") + ".transcript.txt";
      if (!await prompitConfirm("TRANSCRIPT ALREADY THERE", "Write over “" + out + "” with a new transcript of “" + rel + "”?", "WRITE OVER")) return;
      r = await post("/api/audio/transcribe", { project: t.name, rel, overwrite: true });
    }
    if (!r.ok) { setStatus(t, "⚠ " + ((r.data && r.data.error) || "the transcript was not made"), true); return; }
    setStatus(t, "Transcribed " + rel + " into " + r.data.out + " (" + r.data.chars + " characters).", false);
    await loadTree(t).catch(() => {});
    if (AT() === t) await openFile(r.data.out);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/** AUD: the SPEAK being made from the page now (the file and its button), or null: AUDIO_STATUS shows its progress on
 *  the button, and a button drawn again while it works is drawn busy. */
let speakingNow = null;

/** AUD: SPEAK on an open .txt or .md. The server speaks the file as it is on disk into a .wav beside it; one already
 *  there is written over only once the operator says so. STOP ALL stops it. */
async function speakOpenFile(t, rel, btn) {
  if (btn.disabled || speakingNow) return;
  if (t.editorDirty) { setStatus(t, "⚠ Save the file first: SPEAK reads it as it is on disk.", true); return; }
  btn.disabled = true;
  btn.textContent = "speaking…";
  speakingNow = { rel, btn };
  try {
    let r = await post("/api/audio/speakfile", { project: t.name, rel });
    if (!r.ok && r.data && r.data.exists) {
      const out = rel.replace(/\.(txt|md)$/i, "") + ".wav";
      if (!await prompitConfirm("SPEECH ALREADY THERE", "Write over “" + out + "” with new speech of “" + rel + "”?", "WRITE OVER")) return;
      r = await post("/api/audio/speakfile", { project: t.name, rel, overwrite: true });
    }
    if (!r.ok) { setStatus(t, "⚠ " + ((r.data && r.data.error) || "the speech was not made"), true); return; }
    setStatus(t, "Spoke " + rel + " into " + r.data.out + " (" + Math.round(Number(r.data.seconds) || 0) + " s).", false);
    await loadTree(t).catch(() => {});
    if (AT() === t && r.data.out) await openFile(r.data.out);
  } finally {
    const b = speakingNow ? speakingNow.btn : btn;
    speakingNow = null;
    b.disabled = false;
    b.textContent = "speak";
  }
}
/** AUDIO_STATUS: the piece the page's SPEAK is on, as "speaking 3/12…" on its button. */
function speakProgress(job) {
  const s = speakingNow;
  if (!s || !job || job.who !== "the page" || job.what !== s.rel || !(Number(job.pieces) > 0)) return;
  s.btn.textContent = "speaking " + (Number(job.piece) || 0) + "/" + Number(job.pieces) + "…";
}

/** v12.74: a binary answer from /api/workspace/file, as the editor keeps it, or null for text. */
function binaryInfo(d) {
  if (!d || d.binary !== true) return null;
  // v12.85: `video`, a WebM by its header; AUD: `audio`, a WAV/FLAC/MP3 by its header — both played in PREVIEW.
  // The media plan's Wave 2: `pdf`, a PDF by its header, shown in PREVIEW by PROMPIT's PDF viewer.
  return { image: d.image || null, video: d.video || null, audio: d.audio || null, pdf: d.pdf === true, bytes: Number(d.bytes) || 0, preview: d.preview === true, why: String(d.preview_refused || "") };
}

/** "312 lines" for the header, counting the way an editor does: a trailing
 *  newline does not add a phantom empty line to the figure. */
function lineCountLabel(text) {
  const s = String(text || "");
  if (!s) return "0 lines";
  const n = s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
  return n + (n === 1 ? " line" : " lines");
}

/** Open, from a file block in the chat, the file AS IT NOW IS ON DISK.
 *
 *  This used to load the block's own text into a review queue for approval.
 *  The queue is gone (v11.3) — the server writes the file as the reply lands,
 *  so the useful act is jumping to the real file, which is also the only
 *  version that can be run or previewed. */
function openWrittenFile(rel) {
  const t = AT(); if (!t) return;
  if (inspCollapsed) collapseInspector(false);
  openFile(rel).catch(oops);
}

function renderReview() {
  const t = AT(), body = $("rev-body"), title = $("rev-title"), count = $("rev-count");
  body.innerHTML = ""; count.textContent = ""; $("rev-lines").textContent = ""; $("rev-lines").title = "Lines in the file being viewed";
  // Refresh follows the OPENED file: a proposal has no disk copy to re-read.
  $("rev-refresh").classList.toggle("hidden", !(t && t.editorRel));
  $("commit-btn").disabled = true;
  // Hidden by default; only the multi-proposal branch below turns it back on.
  if (!t) { title.innerHTML = "<b>Nothing to review</b>"; return; }

  if (t.editorRel && t.editorBinary) {
    // v12.74: a binary file: what it is and its size, never its bytes as text. No EDIT, and SAVE stays off.
    const bi = t.editorBinary;
    title.innerHTML = ""; const bt = document.createElement("b"); bt.textContent = t.editorRel;
    title.appendChild(bt); title.append(...sepNodes(["", bi.image ? "picture" : bi.video ? "video" : bi.audio ? "audio" : bi.pdf ? "PDF" : "binary"]));
    const size = (bi.video || bi.audio || bi.pdf) && bi.bytes >= 1024 * 1024 ? (bi.bytes / (1024 * 1024)).toFixed(1) + " MB" : Math.max(1, Math.round(bi.bytes / 1024)) + " KB";
    // AUD: an audio file can be transcribed once the audio model is set up (engine settings, AUD).
    const audio = /\.(wav|mp3|flac)$/i.test(t.editorRel) && audReady();
    if (bi.preview || audio) {
      const nav = document.createElement("span");
      nav.className = "revnav";
      if (bi.preview) {
        const pv = document.createElement("button");
        pv.textContent = bi.audio ? "play" : "preview";
        pv.onclick = () => openPreviewAt(t, t.editorRel);
        nav.appendChild(pv);
      }
      if (audio) {
        const tr = document.createElement("button");
        tr.textContent = "transcribe";
        tr.title = "Write what is said in it beside it, as " + t.editorRel.replace(/\.(wav|mp3|flac)$/i, "") + ".transcript.txt";
        tr.onclick = () => transcribeOpenFile(t, t.editorRel, tr).catch(oops);
        nav.appendChild(tr);
      }
      count.appendChild(nav);
    }
    const box = document.createElement("div");
    box.className = "empty";
    box.textContent = bi.video ? (bi.preview ? "A video (" + size + "), played in PREVIEW rather than shown as text." : "A video (" + size + "), not shown" + (bi.why ? ": " + bi.why : "") + ".")
      : bi.audio ? (bi.preview ? "An audio file (" + size + "), played in PREVIEW rather than shown as text." : "An audio file (" + size + "), not shown" + (bi.why ? ": " + bi.why : "") + ".")
      : bi.pdf ? (bi.preview ? "A PDF (" + size + "), shown in PREVIEW rather than as text." : "A PDF (" + size + "), not shown" + (bi.why ? ": " + bi.why : "") + ".")
      : !bi.image ? "Binary file (" + size + "), not shown."
      : bi.preview ? "A picture (" + size + "), shown in PREVIEW rather than as text."
      : "A picture (" + size + "), not shown" + (bi.why ? ": " + bi.why : "") + ".";
    body.appendChild(box);
    return;
  }
  if (t.editorRel) {
    const viewing = t.editorMode !== "edit";
    title.innerHTML = ""; const b = document.createElement("b"); b.textContent = t.editorRel;
    title.appendChild(b); title.append(...sepNodes(["", viewing ? "viewing" : "editing"]));
    // The figure is in the title too: at the panel's narrowest the count is cut with an ellipsis.
    $("rev-lines").textContent = lineCountLabel(t.editorText); $("rev-lines").title = "Lines in the file being viewed: " + lineCountLabel(t.editorText);
    // The mode toggle lives beside the title, in the same style as the
    // prev/next proposal buttons, so the pane has one control language.
    const nav = document.createElement("span");
    nav.className = "revnav";
    const sw = document.createElement("button");
    sw.textContent = viewing ? "edit" : "view";
    sw.onclick = () => { t.editorMode = viewing ? "edit" : "view"; renderReview(); };
    nav.appendChild(sw);
    // AUD: a .txt or .md can be spoken into a .wav beside it, only while the audio model can speak (no dead button).
    if (/\.(txt|md)$/i.test(t.editorRel) && audSpeaks()) {
      const sp = document.createElement("button");
      const busy = !!(speakingNow && sameRel(speakingNow.rel, t.editorRel));
      sp.textContent = busy ? speakingNow.btn.textContent : "speak";
      sp.disabled = busy;
      if (busy) speakingNow.btn = sp;
      sp.title = "Read it aloud with the audio model and write the speech beside it, as " + t.editorRel.replace(/\.(txt|md)$/i, "") + ".wav";
      sp.onclick = () => speakOpenFile(t, t.editorRel, sp).catch(oops);
      nav.appendChild(sp);
    }
    count.appendChild(nav);
    if (viewing) {
      // Read view: the SAME gutter + raw-highlight pair a proposal gets, so a
      // file looks identical whether the model proposed it or you opened it.
      const lines = t.editorText.split("\n");
      const wrap = document.createElement("div");
      wrap.className = "revcode";
      const gut = document.createElement("code");
      gut.className = "revgut";
      gut.setAttribute("aria-hidden", "true");
      gut.textContent = lines.map((_, i) => String(i + 1)).join("\n");
      const code = document.createElement("code");
      code.className = "revsrc";
      code.innerHTML = highlightCode(t.editorText, t.editorRel);
      wrap.appendChild(gut); wrap.appendChild(code);
      body.appendChild(wrap);
      // Nothing changed, nothing to save: SAVE stays off until EDIT is chosen
      // (or the buffer is already dirty from an earlier edit).
      $("commit-btn").disabled = !t.editorDirty;
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = t.editorText;
    ta.oninput = () => {
      t.editorText = ta.value; t.editorDirty = true;
      $("rev-lines").textContent = lineCountLabel(ta.value); $("rev-lines").title = "Lines in the file being viewed: " + lineCountLabel(ta.value);
    };
    body.appendChild(ta);
    $("commit-btn").disabled = false;
    return;
  }
  title.innerHTML = "<b>No file open</b>";
  body.innerHTML = '<div class="empty">Click a file in the tree to read or edit it, or “open →” on a file the model wrote.</div>';
}

/** SAVE, for the EDITOR only.
 *
 *  The proposal queue this used to serve is gone (v11.3): the model's files
 *  are written by the server as they arrive. What remains is the operator's
 *  own buffer — you opened a file, you pressed EDIT, you changed it — and
 *  that still needs a way back to disk. */
async function commit() {
  const t = AT(); if (!t || !t.editorRel) return;
  // v12.74: a binary file was never opened as text, so there is nothing of it to save (the server refuses one too).
  if (t.editorBinary) return;
  if ($("commit-btn").disabled) return;
  const target = { rel: t.editorRel, content: t.editorText };
  $("commit-btn").disabled = true;
  try {
    const put = (base) => api("/api/workspace/file", { method: "PUT", body: JSON.stringify({ project: t.name, rel: target.rel, content: target.content, ...(base ? { base_sha256: base } : {}) }) });
    let r = await put(t.editorBase);
    // v12.69 (B6): the disk no longer holds what was opened. Writing over it is the operator's call, never silent.
    if (r.status === 409 && r.data && r.data.changed) {
      if (!await prompitConfirm("CHANGED ON DISK", "“" + target.rel + "” changed on disk after you opened it: a model wrote it, a restore put another copy back, or another program saved it.\n\nSave your version over it? What is on disk now is lost, unless a rollback point holds it.", "SAVE OVER IT", true)) {
        setStatus(t, "⚠ not saved: " + target.rel + " changed on disk. Copy your edits out, then reload it.", true);
        renderRight();
        return;
      }
      r = await put("");
    }
    if (r.data.ok) {
      // v12.75 (review g6 G5): the editor is a live buffer and the request took time. Only if the open file is still the
      // one written does its state change: the hash of the new copy on disk is its base, and it is clean only if the
      // box still holds exactly what went out (more typed meanwhile is still unsaved). Another file opened meanwhile
      // keeps its own hash and its own clean state; taking this one's gave it a false clean, or a false 409 on save.
      if (t.editorRel === target.rel) {
        t.editorBase = r.data.sha256 || ""; t.editorStale = false;
        t.editorDirty = t.editorText !== target.content;
      }
      setStatus(t, "✓ saved " + target.rel, false);
    } else {
      setStatus(t, "⚠ " + target.rel + ": " + (r.data.error || r.status), true);
    }
  } catch (e) {
    setStatus(t, "⚠ " + target.rel + ": " + (e && e.message ? e.message : e), true);
  }
  renderRight();
  loadTree(t).catch(oops);
  refreshPreview();
}

/** If the preview drawer is open, show the file as it is NOW. Saving without
 *  this left the old page on screen, which looked like the save had not
 *  happened at all. */
function refreshPreview() {
  // Next version: a drawn Markdown page reads its file again.
  const t = AT();
  if (mdPreview.rel && t && t.name === mdPreview.project && $("drawer").classList.contains("open")) { openMarkdownPreview(t, mdPreview.rel).catch(oops); return; }
  const f = $("preview-frame");
  if (!$("drawer").classList.contains("open") || !f.src || f.src === "about:blank") return;
  // Cache-bust: the preview server sends no-store for HTML, but subresources
  // and the browser's memory cache can still hand back the old bytes.
  try {
    const u = new URL(f.src);
    u.searchParams.set("_", String(performance.now() | 0));
    f.src = u.href;
  } catch (e) { /* leave it alone if the URL is odd */ }
}

/** Close the open file. The proposal queue this once emptied is gone; what is left is the editor's own way out.
 *  v12.75 (review g6 G2): it dropped unsaved edits without a word, though opening another file and deleting one both
 *  ask. It asks the same question now, and a no leaves the file and its edits as they were. The button's markup calls
 *  this by its old name, so the question is asked in the function below and any failure goes to oops. */
function closeReviewFile() { closeReviewFileAsk().catch(oops); }
async function closeReviewFileAsk() {
  const t = AT(); if (!t) return;
  if (t.editorDirty && t.editorRel && !await prompitConfirm("UNSAVED CHANGES",
    "Discard unsaved changes to “" + t.editorRel + "”?", "DISCARD")) return;
  t.editorRel = ""; t.editorDirty = false; t.editorMode = "view"; t.editorBinary = null;
  if (AT() === t) { renderRight(); renderTree(); }
}

function setStatus(t, text, err, busy, step) {
  t.status = text; t.statusErr = !!err; t.statusBusy = !!busy; t.statusStep = !!step;
  if (t !== AT()) return;
  const el = $("run-status");
  el.className = "runstatus" + (text ? (err ? " err" : " ok") : " hidden") + (busy && text ? " busy" : "");
  // textContent would delete the face, which is a child of this row. The phrase
  // is painted with its ellipsis animating — the same painter the chat uses.
  paintPhrase($("run-status-text"), text);
  // The face stands in for the old "…" animation, so it appears on exactly the
  // same condition: something is actually in flight.
  const f = $("status-face");
  f.classList.toggle("hidden", !(busy && text));
  if (busy && text) facePaint(f);
  // The caret in the chat shows the same words, so it moves with this.
  syncCaretLabel();
}

/* ---------------------------- shell ---------------------------- */
let shellTab = null, shellDrawn = 0;

function shellLineNode(l) {
  const d = document.createElement("div");
  // A llama.cpp line carries its own severity; anything else keeps the old
  // error/dim treatment.
  if (l.sev) d.className = "llog " + l.sev;
  else if (l.err) d.className = "err";
  else if (l.dim) d.className = "dim";
  d.textContent = l.text;
  return d;
}
function renderShell() {
  const host = $("shell"), t = AT();
  host.innerHTML = "";
  shellTab = activeId; shellDrawn = 0;
  if (!t) return;
  const frag = document.createDocumentFragment();
  for (const l of t.shell) frag.appendChild(shellLineNode(l));
  host.appendChild(frag);
  shellDrawn = t.shell.length;
  host.scrollTop = host.scrollHeight;
  updateShellJump();
  // v12.85 (UI review #4): a folder whose shell already has lines (they came while another was on screen) unfolds a pane
  // that started folded because it was empty. Last, once the lines are drawn: unfolding draws the pane again from scratch.
  if (t.shell.length) inspShowContent();
}
function pushShell(t, text, err, dim, sev) {
  // The engine's own log is not the loop's business and stays visible; only
  // PROMPIT's step lines are gated, above, where the event arrives.
  
  const line = { text, err, dim, sev };
  const drawnBefore = t.shell.length;
  t.shell.push(line);
  const over = Math.max(0, t.shell.length - 2000);
  if (over) t.shell.splice(0, over);
  // v12.85 (UI review #4): the first line for the folder on screen unfolds a pane that started folded because it was empty.
  if (t === AT()) inspShowContent();
  // Drawn while the shell is on screen: its own tab, or a row of the split view.
  const v = rightViewOf(t.rightTab);
  if (t !== AT() || (v !== "shell" && v !== "split")) return;
  // Append one node. Rebuilding the whole buffer per line made a chatty build
  // lock the UI, and it killed any text the operator had selected in it.
  const host = $("shell");
  if (shellTab !== activeId || shellDrawn !== drawnBefore || host.childElementCount !== drawnBefore) { renderShell(); return; }
  const stick = host.scrollHeight - host.scrollTop - host.clientHeight < 48;
  // v12.69 (P5): at the 2,000-line cap the oldest line leaves the pane as it leaves the buffer. The pane was rebuilt, all
  // 2,000 lines, for every new line, and pulled to the bottom under a reader who had scrolled up. A reader scrolled up is
  // put where they were less the height taken off the top: the same line, whether or not the browser had already kept
  // the view still itself (scroll anchoring), since the position is set, not moved.
  if (over) {
    const top = host.scrollTop, tall = host.scrollHeight;
    for (let i = 0; i < over && host.firstElementChild; i++) host.firstElementChild.remove();
    if (!stick) host.scrollTop = top - (tall - host.scrollHeight);
  }
  host.appendChild(shellLineNode(line));
  shellDrawn = t.shell.length;
  if (stick) host.scrollTop = host.scrollHeight;
  updateShellJump();
}


/** `handoff` (next version): the lists of a note PROMPIT wrote itself (LOOP_HANDOFF, mechanical), drawn as a HANDOFF NOTE
 *  card in place of the line (sysTurnEl). Kept on this page's list only, as the line itself is: no system turn is saved. */
function sysLine(t, text, err, handoff) {
  // CLOSE the live assistant turn first, so this line lands after everything
  // the model has said so far and whatever it says next appears BELOW it.
  //
  // Without this the reply kept streaming into an EARLIER index while the
  // system line stayed last in the array — so a notice emitted at the start of
  // a run rendered under a block that grew above it all run, and sat pinned to
  // the bottom of the view for the whole thing. Chronological order is what a
  // chat is; this makes PROMPIT's turns obey it.
  //
  // Nothing is lost by ending the turn: the TOKEN handler opens a fresh
  // assistant message when streamIdx no longer points at one, so the rest of
  // the reply continues in a new turn underneath. The transcript the MODEL
  // sees is kept server-side and is untouched by how the UI splits turns.
  const live = t.streamIdx >= 0 ? t.messages[t.streamIdx] : null;
  let closed = -1, spliced = -1, mid = false;
  if (live && live.role === "assistant") {
    // An empty turn would render as a stray blank bubble above the notice.
    if (!live.content && !live.think) {
      t.messages.splice(t.streamIdx, 1); spliced = t.streamIdx;
      // Next version: its keys go with it, and the messages after it (when it was not the last) move up by one, keys
      // and all (msgSeq). A message taken from the middle is an edit of an earlier turn: everything is drawn below.
      const gone = msgSeq(t, spliced);
      moveKeys(t, (s) => s === gone ? -1 : s > gone ? s - 1 : s);
      mid = spliced < t.messages.length;
    } else { live.streaming = false; closed = t.streamIdx; }
    t.streamIdx = -1;
  }
  t.messages.push({ role: "system", content: text, err: !!err, ...(handoff ? { handoff } : {}) });
  trimChat(t);   // next version: in a folder with no saved message, PROMPIT's own lines are kept to the same number
  // v12.69 (P6): drawn on its own when the screen is in step; next version: otherwise what changed is drawn (drawChat),
  // and everything only after a message was taken from the middle.
  if (t === AT() && !appendSysTurn(t, closed, spliced)) { if (mid) renderChat(); else chatChanged(t); }
}

/* ---------------------------- counters ---------------------------- */
/* One ticker for the whole app rather than one per tab: it only ever updates
   the ACTIVE tab's readout, and a timer per tab would keep running for tabs
   nobody is looking at. */
let timeTicker = null;
function fmtSecs(ms) {
  const sec = ms / 1000;
  if (sec < 60) return sec.toFixed(1) + "s";
  const m = Math.floor(sec / 60);
  return m + "m " + Math.round(sec - m * 60) + "s";
}
function syncTimeTicker() {
  const t = AT();
  const running = !!(t && t.running);
  if (running && !timeTicker) timeTicker = setInterval(updateCounters, 100);
  if (!running && timeTicker) { clearInterval(timeTicker); timeTicker = null; }
}

function updateCounters() {
  const t = AT();
  // Elapsed while streaming, frozen at the final duration afterwards, so the
  // last response's cost is still readable once it has finished.
  const el = $("tok-time");
  if (el) {
    const started = t && t.runStartedAt;
    const ms = started ? ((t.running ? Date.now() : (t.runEndedAt || Date.now())) - started) : 0;
    el.textContent = started ? fmtSecs(ms) : "0.0s";
    $("time-pill").className = "cp-part" + (t && t.running ? " hot" : "");
  }
  const tilde = t && t.tokEst ? "~" : "";
  // While a reply is streaming the engine has reported nothing yet, so OUT
  // would sit at the PREVIOUS turn's figure until the very end — the counter
  // looked frozen for the entire length of a long answer. During a stream it
  // shows the live estimate from what has actually arrived, marked with ~.
  const liveOut = t && t.running ? (t.liveOutTok || 0) : 0;
  const streamingNow = !!(t && t.running && liveOut > 0);
  $("tok-in").textContent = tilde + (t ? kfmt(t.tokIn) : "0");
  $("tok-out").textContent = streamingNow
    ? "~" + kfmt((t.tokOut || 0) + liveOut)
    : tilde + (t ? kfmt(t.tokOut) : "0");
  // Thinking is a BREAKDOWN of OUT, not a rival counter. It used to be shown
  // twice — once inside OUT and again in its own pill — with a third number in
  // the think block and a fourth in the status line, all disagreeing.
  $("tok-think").textContent = t && t.tokThink > 0
    ? "  (" + (t.thinkEst ? "~" : "") + kfmt(t.tokThink) + " thinking)"
    : "";
  // How full the window is = the size of the last prompt the engine measured.
  // Before the first reply of a session there is no measurement yet — and a
  // conversation restored from disk can already be long — so fall back to the
  // character estimate rather than showing a confident 0.
  const measuredCtx = t ? (t.tokCtx || 0) : 0;
  const used = measuredCtx || (t ? t.messages.reduce((n, m) => n + approxTok(m.content), 0) : 0);
  const ctxTilde = measuredCtx ? tilde : (used ? "~" : "");
  const cap = llama.caps.nCtx || 0;
  const pct = cap ? Math.min(100, Math.round((used / cap) * 100)) : 0;
  const fill = $("ctx-fill");
  fill.style.width = pct + "%";
  fill.className = pct > 80 ? "hot" : "";
  $("ctx-pill").className = "cp-part" + (pct > 80 ? " hot" : "");
  $("ctx-text").textContent = cap ? (ctxTilde + kfmt(used) + "/" + kfmt(cap)) : ctxTilde + kfmt(used);
  // The mission pane's TIME ring rides the same ticker as the header pill, so a
  // loop cycle that runs for minutes without an event still shows time passing.
  // Nothing else in the strip is touched: cycles and tokens cannot move without
  // the server, and guessing at them would be a lie on screen.
  if (t && t.loop) paintLoopTime(t);
  paintSpeed(t);
}
/** v12.100: Unbiased Strata's own speed, from its timings (SPEED_LIVE; the server sends them for Strata only, llama.cpp's
 *  speed is in llama-server's own lines in the shell pane). Generation while a reply streams, then the reply's final
 *  figures, kept until the next run; prompt reading in the tooltip once Strata has counted the prompt. Hidden until then.
 *  Next version: or a vLLM run's, timed by PROMPIT or vLLM's own (`by`), and the tooltip says which. */
function paintSpeed(t) {
  const s = t && t.liveSpeed;
  const show = !!(s && Number.isFinite(Number(s.gen)));
  $("speed-pill").classList.toggle("hidden", !show);
  $("speed-sep").classList.toggle("hidden", !show);
  if (!show) return;
  $("tok-speed").textContent = Number(s.gen).toFixed(1);
  $("speed-pill").title = (s.by === "prompit" ? "Timed by PROMPIT: generation " : s.by === "vllm" ? "vLLM's own figures: generation " : "Pro-Strata's own figures: generation ") + Number(s.gen).toFixed(1) + " tokens/s"
    + (Number.isFinite(Number(s.prompt)) ? ", prompt reading " + Number(s.prompt).toFixed(1) + " tokens/s" : "")
    + (s.final ? " (the last reply)" : " (so far, this reply)");
}
const kfmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));

/** How long something took, with no label and no empty leading units: a
 *  38-second task reads "38s", not "0h 00m 38s". Seconds are dropped past an
 *  hour, where they are noise. The CSS sets tabular figures, so a column of
 *  these lines up and can be compared down rather than read one at a time. */
function fmtDur(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return h + "h " + String(m).padStart(2, "0") + "m";
  if (m) return m + "m " + String(sec).padStart(2, "0") + "s";
  return sec + "s";
}

/** A token count at a glance. One decimal below 10k and above 1M, none in
 *  between, so the column keeps its width whatever the figure. */
function fmtTok(n) {
  n = Number(n) || 0;
  if (n >= 1000000) return (n / 1000000).toFixed(2) + "M";
  if (n >= 10000) return Math.round(n / 1000) + "k";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(n);
}

/** The figures on a Prop row, separated by a hairline rule rather than a dot:
 *  these are different quantities and a row of dots reads as one run-on string.
 *  The rule is a border on the palette's own ramp, so it is the same hairline
 *  the panels use rather than a glyph pretending to be one.
 *
 *  createElement throughout: one of these strings is a stop reason and another
 *  is a count, but the row they join carries model-written text beside them and
 *  nothing on this path may become markup (§3). */
function metaStrip(parts) {
  const el = document.createElement("span");
  // NOT "meta": that class already belonged to the chats list and the skills
  // list, and a bare rule here made both of them flex containers in a mono
  // face. §4.3k, in my own code, one version after writing it down.
  el.className = "figstrip";
  for (const p of parts) {
    if (p === null || p === undefined || p === "") continue;
    const s = document.createElement("span");
    s.textContent = String(p);
    el.appendChild(s);
  }
  return el;
}

