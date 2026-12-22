"use strict";
/* ---------------------------- model bar ---------------------------- */
function currentOpts() {
  const mdl = $("mdl");
  return {
    model: mdl.value || "",
    ctx: sliderTokens("ctx"),
    ngl: parseInt($("ngl").value, 10),
    threads: parseInt($("thr").value, 10),
    flashAttn: $("flash").value === "on",
    load: $("mmap").value,
    decoding: $("decoding").value,
    mmproj: $("vision").value || null,
    // v12.66: the pick as shown, "" for none. Null made the server keep the last launch's file, so an
    // empty MTP head picker still ran the previous head while the line under it said Plain.
    draft: $("draft").value,
    // Which engine START runs: the one this folder's PROVIDER names (llama.cpp unless it is Unbiased Strata or vLLM).
    engine: provKind($("provider") ? $("provider").value : ""),
    // Next version, vLLM: the model is a FOLDER from vLLM's list, with the two parsers picked for it; no vision file and
    // no draft (GGUF pickers it does not take).
    ...(isVllmProv() ? { mmproj: null, draft: "", parsers: { tool: $("vllm-tool").value || "none", reasoning: $("vllm-reasoning").value || "none" } } : {}),
  };
}
/** Is this folder's PROVIDER vLLM (next version)? */
function isVllmProv() { return !!$("provider") && $("provider").value === "vllm"; }
/* True while the UI is being filled in FROM the server. Without it, populating
   the model list at page load marked the sliders dirty, and the running
   server's real settings were then never allowed to sync into them. */
let syncingOpts = false;
/** Next version: KV QUANT's own saves on their way, and the newest pick's number. Saves go one after another (kvSaveChain),
 *  so two quick picks end on the last on the server too; while any is on its way a status does not set the menu. */
let kvSaving = 0, kvPickSeq = 0, kvSaveChain = Promise.resolve();

function onOptsChanged() {
  refreshFit();
  paintDecoding();
  $("ctx-val").textContent = sliderTokens("ctx");
  paintStepper($("ctx"));
  $("ngl-val").textContent = $("ngl").value;
  $("thr-val").textContent = $("thr").value;
  syncSliders(); syncChip();
  if (syncingOpts) return;
  optsDirty = true;
  paintRestartHint();
  // Remembered whether or not the engine is ever started. Dialling in a
  // configuration and closing PROMPIT used to lose every one of these numbers.
  saveEngineOpts();
}
/** Next version: the operator picking a vision file turns SHOW RENDERS on, saved as any change to it is (onSampling),
 *  after the engine's own change (onOptsChanged, called first by #vision's handler). Only a pick: loading saved settings
 *  and a model change fill #vision without a change event, and "off" leaves SHOW RENDERS as it is. The operator can still
 *  turn it off. */
function visionShowsRenders() {
  if ($("vision").value && $("renderview").value !== "1") {
    $("renderview").value = "1";
    onSampling().catch(oops);
  }
}
/** The VISION choices for a model (v12.7), in order: "off" first and chosen
 *  unless `active` names one, then the encoders that FIT (read from both
 *  headers), those whose width is unknown, and those that do not fit, each
 *  saying which. A non-fitting one stays choosable: some encoder types may
 *  size themselves differently, and llama.cpp is the one that decides. */
function visionChoices(m, active) {
  const all = (m && m.mmprojs) || [];
  const fit = (m && m.mmproj_fit) || {};
  const rank = (n) => (fit[n] && fit[n].fits === true ? 0 : fit[n] && fit[n].fits === false ? 2 : 1);
  const out = [{ value: "", label: all.length ? "off" : "no mmproj found", selected: !active || !all.includes(active) }];
  for (const name of all.slice().sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    const f = fit[name];
    const note = f && f.fits === true ? "  (fits this model)"
      : f && f.fits === false ? "  (does not fit: " + f.dim + " vs " + m.n_embd + ")"
      : m && m.mmproj === name ? "  (likely match)" : "";
    out.push({ value: name, label: name + note, selected: !!active && name === active });
  }
  return out;
}
function onModelPick() {
  const m = models.find((x) => x.name === $("mdl").value);
  const all = (m && m.mmprojs) || [];
  const vis = $("vision");
  vis.innerHTML = "";
  // OFF is the default, always. Auto-selecting a guessed encoder is what made
  // llama-server abort at load with an n_embd mismatch and then crash-loop:
  // a wrong mmproj is fatal, while no mmproj is merely no vision. Every
  // encoder in the folder is listed so the right one can be chosen by hand;
  // since v12.7 each says whether its width fits this model's, read from the
  // files' own headers rather than guessed from their names.
  // Restore what the RUNNING server was actually started with. Forcing "off"
  // here meant a reload silently disarmed vision, and the next Restart dropped
  // the encoder without a word. Only for the model it was started WITH
  // (v12.4): picking another model kept the running model's encoder selected,
  // since every encoder in the folder is listed for every model, and the next
  // Start loaded Qwen 3.5 9B with Gemma's mmproj, which llama.cpp refused.
  const active = llama.opts && m && llama.opts.model === m.name ? llama.opts.mmproj : null;
  for (const c of visionChoices(m, active)) {
    const o = document.createElement("option");
    o.value = c.value; o.textContent = c.label; o.selected = c.selected;
    vis.appendChild(o);
  }
  $("g-vision").classList.toggle("disabled", all.length === 0);
  paintVllmParsers();
  onOptsChanged();
  syncChip();
}
/* Every one of these disables the whole button group for the duration. A second
   click while the first request is in flight used to reach the server as a
   second start, and an inline async onclick swallowed any failure silently. */
let llamaBusy = false;
/** v12.40: the model last seen RUNNING, so a change of it (a start, a Prop's profile switch) can be told from any other status. */
let syncedModel = null;
/** v12.40: the running model the folder listing was last read again for, so a model it does not hold is looked for ONCE,
 *  not on every status. */
let syncLookedFor = null;
/** v12.40: put the running model, and the vision file it runs with, in the Model field without counting it as an edit. A
 *  model the folder listing does not have yet (a profile can name a file added since) is looked for after reading the
 *  listing again, rather than leaving the field on the old pick. Nothing is rebuilt when the field already says it, or
 *  when the only difference is a vision file the list does not hold (rebuilding could not show it, and every status would
 *  close an open Vision list). */
function syncModelField(o) {
  const sel = $("mdl");
  const has = () => [...sel.options].some((x) => x.value === o.model);
  const put = () => {
    if (!has()) return;
    const vis = $("vision");
    if (sel.value === o.model && ((vis.value || "") === (o.mmproj || "") || (o.mmproj && ![...vis.options].some((x) => x.value === o.mmproj)))) return;
    const was = syncingOpts; syncingOpts = true;
    try { sel.value = o.model; onModelPick(); } finally { syncingOpts = was; }
  };
  if (has()) put();
  else if (syncLookedFor !== o.model) { syncLookedFor = o.model; loadModels().then(put).catch(() => {}); }
}
/** `applies` (v12.69, B7): the request launches with the fields as they stand (START, RESTART), so they are no longer
 *  edits waiting. STOP, and a STOP the operator cancelled, apply nothing: clearing the mark there hid "restart to
 *  apply" and let the next status put the running values back over what the operator had dialled in. */
async function llamaAction(fn, applies) {
  if (llamaBusy) return;
  llamaBusy = true;
  const btns = ["btn-power", "btn-restart"].map($);
  btns.forEach((b) => { b.disabled = true; });
  try {
    const r = await fn();
    if (r && r.data && r.data.error) prompitAlert(r.data.error);
    // Steam Deck part 2: a load the operator declined to risk (askFreeze) is a refused START: nothing was applied.
    else if (applies && !(r && r.declined)) { optsDirty = false; restartApplied(); }
  } catch (e) {
    oops(e);
  } finally {
    llamaBusy = false;
    // Re-derive from the last known status rather than restoring what the
    // buttons happened to be before the click.
    // v12.75 (review g7 G1b): inside its own try. START, STOP and RESTART call this from a click and nothing waits on it
    // (their lines are pinned as they are), so a throw from the redraw here was an unhandled rejection that said nothing.
    try { applyLlamaStatus(llama); } catch (e) { oops(e); }
  }
}
function llamaStart() { llamaAction(() => askFreeze("/api/llama/start", currentOpts()), true); }
/** Steam Deck part 2: on shared memory the server asks (409, needs_yes) before a load that could freeze the desktop.
 *  The answer is the operator's: yes re-posts with freeze_ok, no leaves the engine as the server left it. */
async function askFreeze(url, opts) {
  const r = await post(url, opts);
  if (r && r.status === 409 && r.data && r.data.needs_yes) {
    const ok = await prompitConfirm("Load it anyway?", String(r.data.ask || r.data.error || ""), "Load anyway", true);
    if (!ok) return { ok: false, data: {}, declined: true };
    return await post(url, Object.assign({}, opts, { freeze_ok: true }));
  }
  return r;
}
/**
 * STOP on the engine.
 *
 * The server refuses with 409 while anything is using the engine, and names
 * what. That refusal is the confirmation: pressing STOP while an overnight run
 * is working should say so, not end it silently. Answering yes re-posts with
 * force, which aborts those runs FIRST so the engine is not pulled out from
 * under a request in flight.
 */
function llamaStop() {
  llamaAction(async () => {
    const r = await post("/api/llama/stop", {});
    if (r && r.status === 409 && r.data && r.data.needs_force) {
      const ok = await prompitConfirm("Stop the engine?", r.data.error, "Stop both", true);
      if (!ok) return { ok: true, data: {} };
      return await post("/api/llama/stop", { force: true });
    }
    return r;
  });
}

/**
 * The circuit breaker: stop everything, whoever started it.
 *
 * It exists because every OTHER stop in the app is scoped to something. HALT
 * is scoped to a tab, the Prop STOP to one task, the engine STOP to the
 * engine. When the app is doing something you did not ask for, the question is
 * not which of those it is.
 */
async function stopEverything() {
  const ok = await prompitConfirm(
    "Stop everything?",
    "Stops every run in the app: the Prop's task and any project still generating, "
    + "in this page or one you have since reloaded. Queues, schedules and watchers are left alone. "
    + "Work already written to disk stays written.",
    "Stop everything", true);
  if (!ok) return;
  // AUD: and a reply being read aloud, in this page (the server stops what the audio model is making).
  sayStop();
  const withEngine = await prompitConfirm(
    "Stop the engine too?",
    "Stopping llama-server as well releases its VRAM. Leave it loaded if you are about to start something else.",
    "Stop the engine too", true);
  const r = await post("/api/stop-all", { engine: !!withEngine }).catch(oops);
  if (r && r.data && r.data.error) prompitAlert(r.data.error);
  await refreshProps().catch(() => {});
}

/** Stop the selected Prop's task in flight. Next version: always named, as several may run at once (no name stops them all). */
async function stopProp() {
  const b = propCurrent();
  if (!b) return;
  const r = await post("/api/butler/stop", { project: b.project }).catch(oops);
  if (r && r.data && r.data.error) { prompitAlert(r.data.error); return; }
  await refreshProps().catch(() => {});
}
function llamaRestart() { llamaAction(() => askFreeze("/api/llama/restart", currentOpts()), true); }
/* Reads the state at CLICK time rather than a remembered flag: the engine can
   stop on its own (a crash, an orphan killed elsewhere) between the last paint
   and the press, and a button acting on a stale idea of which way it points is
   worse than one that is briefly wrong. */
function llamaPower() {
  if (llama.running || llama.starting) { llamaStop(); return; }
  // UI review 2026-11-09 (F1): START with a folder open whose engine is None started llama.cpp, but the folder still had
  // no engine, so the chip went on saying NO ENGINE and SEND was refused. Pressing START here is choosing llama.cpp for
  // this folder, so it is recorded as that choice. Pep and Pump only: Prop locks its own engine (forcingProvider) and CLI
  // runs no engine. A folder that chose an engine, and folders opened later, are untouched.
  const sel = $("provider"), m = $("mode") ? $("mode").value : "";
  if (sel && !sel.value && AT() && !forcingProvider && (m === "oneshot" || m === "loop")) { sel.value = "local"; onProvider(); }
  llamaStart();
}

/** The ▲▼ beside TEMP / TOP-P / TOP-K / PRESENCE / DRY: ±0.1 (±1 for TOP-K),
 *  clamped to the same ranges the server's sanitizeSampling enforces, so the
 *  field never shows a value the request would silently correct. Programmatic
 *  writes do not fire onchange, so onSampling() is called explicitly. */
function stepSampling(id, dir) {
  const spec = id === "topk" ? { step: 1, lo: 0, hi: 200, dp: 0 }
    : id === "topp" ? { step: 0.1, lo: 0, hi: 1, dp: 2 }
    : id === "dry" ? { step: 0.1, lo: 0, hi: 5, dp: 2 }
    : { step: 0.1, lo: 0, hi: 2, dp: 2 };          // temp and presence share 0..2
  const el = $(id);
  const cur = parseFloat(el.value);
  const base = Number.isFinite(cur) ? cur : spec.lo;
  const next = Math.min(spec.hi, Math.max(spec.lo, Math.round((base + dir * spec.step) * 100) / 100));
  el.value = spec.dp ? next.toFixed(spec.dp) : String(Math.round(next));
  onSampling().catch(() => {});
}

async function onSampling() {
  $("maxreply-val").textContent = sliderTokens("maxreply");
  paintEngineHowSet();
  paintStepper($("maxreply"));
  sliderFill("maxreply"); syncChip();
  // Held until init has put the saved sampling back (next version): sent now, it would save the page's defaults over every
  // value the operator did not touch. init sends the merged set once, if anything here was changed before then.
  if (!samplingRestored) { applySamplingAuto(); return; }
  // THINKING no longer marks the engine dirty. It rides in the request body as
  // `reasoning_effort`, so the next message carries it — the restart prompt
  // this used to raise was for the launch flag it replaced.
  await post("/api/sampling", {
    temperature: parseFloat($("temp").value),
    top_p: parseFloat($("topp").value),
    top_k: parseInt($("topk").value, 10),
    presence_penalty: parseFloat($("presence").value) || 0,
    dry_multiplier: parseFloat($("dry").value) || 0,
    reasoning_effort: $("think").value,
    write_reserve: parseInt($("reserve").value, 10) || 0,
    plan_think_cap: parseInt($("plancap").value, 10) || 0,
    auto_view_render: $("renderview").value === "1",
    // Next version, CRITICAL PASSES: no `|| 2` here, which would send 0 as 2. The server clamps (sanitizeSampling).
    critical_passes: parseInt($("critpass").value, 10),
    // Next version, PEP COMPACT AT: no `|| ...` either: Auto is 0 and stays 0. The server takes only its six values.
    pep_compact_at: parseInt($("pepcompact").value, 10),
    sampling_auto: samplingAuto,
    max_tokens: sliderTokens("maxreply"),
  }).catch(oops);
  applySamplingAuto();
}

/* Step 5, SAMPLING AUTO: the loaded model file's recommended sampling (llama.modelSampling, read by the server from the
   file) is sent in place of the dials it covers. ON by default. The dials keep the operator's own values and are dimmed
   while the file's value is used in their place; nothing here decides what is sent, the server does. */
let samplingAuto = true;

/* The SAMPLING controls as the page shows them (next version). init reads them before and after /api/llama/status is on its way,
   and its restore leaves alone any the operator changed in between; samplingRestored is false until then. */
const SAMPLING_BOXES = ["temp", "topp", "topk", "presence", "dry", "think", "reserve", "plancap", "renderview", "critpass", "pepcompact"];
let samplingRestored = false;
function samplingNow() {
  const o = { auto: samplingAuto, maxreply: sliderTokens("maxreply") };
  for (const id of SAMPLING_BOXES) o[id] = $(id).value;
  return o;
}
/** The names of the controls that differ between two samplingNow() readings. */
function samplingMoved(a, b) { return Object.keys(a).filter((k) => a[k] !== b[k]); }

/* Next version: HOW PROMPIT WORKS WITH IT, the one group of the TXT page that folds. It starts folded; the operator's own fold
   or unfold is kept in the UI prefs (engine_how_open). Folded, its header names each of its five that is not at its
   default, so a changed value is never hidden without a word. */
let engineHowOpen = false;
/** The group's five, with the label its header names and each one's default, the server's too: "0" for the first three
 *  (Auto, Full, Off), "0" for CRITICAL PASSES too (opt-in since 8 December 2026; it was "2"), and "0" (Auto) for PEP
 *  COMPACT AT (next version). */
const ENGINE_HOW = [["reserve", "WRITE RESERVE", "0"], ["plancap", "PLAN STEP THINKING", "0"], ["renderview", "SHOW RENDERS", "0"], ["critpass", "CRITICAL PASSES", "0"], ["pepcompact", "PEP COMPACT AT", "0"]];
/** Fold or unfold the group: no argument is the operator's press (saved), a boolean is the saved choice put back. */
function foldEngineHow(open) {
  const byOperator = typeof open !== "boolean";
  engineHowOpen = byOperator ? !engineHowOpen : open;
  $("adv-how").classList.toggle("hidden", !engineHowOpen);
  $("esec-how").setAttribute("aria-expanded", engineHowOpen ? "true" : "false");
  $("esec-how-mk").textContent = engineHowOpen ? "\u25BE hide" : "\u25B8 show";
  if (byOperator) saveUiPrefs({ engine_how_open: engineHowOpen });
  paintEngineHowSet();
}
/** The folded header's words: which of the five is not at its default. Text only; nothing when open or all at default. */
function paintEngineHowSet() {
  const el = $("esec-how-set");
  if (!el) return;
  const moved = ENGINE_HOW.filter(([id, , dflt]) => $(id).value !== dflt).map(([, name]) => name);
  el.textContent = moved.length ? "changed: " + moved.join(", ") : "";
  el.classList.toggle("hidden", engineHowOpen || !moved.length);
}

function toggleSamplingAuto() {
  samplingAuto = !samplingAuto;
  onSampling().catch(oops);
}

function applySamplingAuto() {
  const rec = llama.modelSampling || null;
  const btn = $("sampling-auto");
  btn.classList.toggle("on", samplingAuto);
  btn.title = samplingAuto
    ? "Using the model file's recommended sampling where it gives one. Click to use your own dials."
    : "Using your own dials. Click to use the model file's recommended sampling.";
  for (const [id, key] of [["temp", "temperature"], ["topp", "top_p"], ["topk", "top_k"]]) {
    const used = samplingAuto && !!rec && rec[key] !== undefined;
    $(id).style.opacity = used ? "0.55" : "";
    $(id).title = used ? `AUTO sends the model file's ${rec[key]}. Your value is kept for when AUTO is off.` : "";
  }
  const parts = rec
    ? [["temp", rec.temperature], ["top-p", rec.top_p], ["top-k", rec.top_k], ["min-p", rec.min_p]]
        .filter(([, v]) => v !== undefined).map(([k, v]) => `${k} ${v}`)
    : [];
  const note = !llama.running ? ""
    : parts.length ? (samplingAuto ? "Using the model file's recommended settings: " : "This model file recommends: ") + parts.join(" · ")
    : "This model file does not include recommended settings, so your manual values apply.";
  // UI review 2026-11-09 (P5): the line is SAMPLING's explainer's last paragraph, shown only when there is one.
  sepText($("sampling-auto-note"), note);
  $("sampling-auto-note").classList.toggle("hidden", !note);
}

/** Next version, vLLM's side of the models listing: its model folders (names only, never a GGUF), what an empty list
 *  says, and vLLM 0.33.0's own parser names. */
let vllmList = { dir: "", models: [], empty: "", tool_parsers: [], reasoning_parsers: [] };
/** The GGUF folder the last listing read, for the empty list's words. */
let ggufDir = "";
/** vLLM's model folder names, as strings only. */
function vllmNames() { return Array.isArray(vllmList.models) ? vllmList.models.filter((x) => typeof x === "string") : []; }

/** The model listing, read and applied. `asked`: the listing already asked for (startup asks for it beside the others). */
async function loadModels(asked) {
  const r = asked ? await asked : await api("/api/llama/models");
  models = r.data.models || [];
  ggufDir = r.data.dir || "";
  const v = r.data.vllm && typeof r.data.vllm === "object" ? r.data.vllm : {};
  vllmList = {
    dir: String(v.dir || ""), models: Array.isArray(v.models) ? v.models : [], empty: String(v.empty || ""),
    tool_parsers: Array.isArray(v.tool_parsers) ? v.tool_parsers : [], reasoning_parsers: Array.isArray(v.reasoning_parsers) ? v.reasoning_parsers : [],
  };
  fillParserPickers();
  // v12.66: the MTP head files (by their headers) and whether this build does MTP.
  mtpInfo = { heads: Array.isArray(r.data.mtp_heads) ? r.data.mtp_heads : [], build: typeof r.data.mtp_build === "boolean" ? r.data.mtp_build : null };
  // DFlash: the drafters (by their headers), which the model list leaves out and the draft picker offers.
  dflashDrafters = Array.isArray(r.data.dflash_drafters) ? r.data.dflash_drafters.filter((x) => typeof x === "string") : [];
  fillModelList();
}

/** The MODEL list for this folder's PROVIDER, from the last listing: under vLLM its model folders only (the operator,
 *  13 November 2026: "only model weight formats compatible to it should show and no GGUFs"), else the GGUF files. Keeps
 *  the pick where the list still has it. */
function fillModelList() {
  const sel = $("mdl");
  if (!sel) return;
  const want = sel.value || (llama.opts && llama.opts.model) || "";
  sel.innerHTML = "";
  if (isVllmProv()) {
    const names = vllmNames();
    if (!names.length) {
      const o = document.createElement("option"); o.value = ""; o.textContent = vllmList.empty || "no model folder vLLM can load";
      sel.appendChild(o);
    }
    for (const n of names) {
      const o = document.createElement("option");
      o.value = n; o.textContent = n;
      if (n === want) o.selected = true;
      sel.appendChild(o);
    }
  } else {
  if (!models.length) {
    const o = document.createElement("option"); o.value = ""; o.textContent = "no .gguf files in " + (ggufDir || "models folder");
    sel.appendChild(o);
  }
  for (const m of models) {
    const o = document.createElement("option");
    o.value = m.name;
    // The verdict is the server's, from this machine's last-reported free
    // VRAM. No figure recorded → no verdict shown; the honest amount of
    // knowledge is sometimes nothing.
    const v = m.verdict
      ? (m.verdict.fit === "full" ? " · fits" : m.verdict.fit === "partial" ? " · ~partial GPU" : " · ~won't fit in VRAM")
      : "";
    o.textContent = m.name + v;
    if (m.verdict) o.title = m.verdict.detail;
    if (m.name === want) o.selected = true;
    sel.appendChild(o);
  }
  }
  fillDraft();
  syncingOpts = true;
  try { onModelPick(); } finally { syncingOpts = false; }
}

/** Next version: the two parser pickers under vLLM, "none" first, then vLLM 0.33.0's own names as the server lists them.
 *  Built once a listing, with createElement (the names are the server's, never markup). */
function fillParserPickers() {
  for (const pk of [{ id: "vllm-tool", list: vllmList.tool_parsers }, { id: "vllm-reasoning", list: vllmList.reasoning_parsers }]) {
    const sel = $(pk.id);
    if (!sel) continue;
    const names = ["none"].concat(pk.list.filter((x) => typeof x === "string" && x !== "none"));
    const key = names.join("|");
    if (sel.dataset.list === key) continue;
    const keep = sel.value || "none";
    sel.dataset.list = key;
    sel.innerHTML = "";
    for (const n of names) {
      const o = document.createElement("option");
      o.value = n; o.textContent = n;
      if (n === keep) o.selected = true;
      sel.appendChild(o);
    }
  }
}

/** Next version: the parsers shown for the model picked under vLLM: the ones its folder was last started with (the
 *  server remembers them per folder), else the running engine's for its own model, else none. */
function paintVllmParsers() {
  const row = $("row-vllm-parsers");
  const on = isVllmProv();
  if (row) row.classList.toggle("hidden", !on);
  if (!on) return;
  const name = $("mdl").value;
  const kept = llama.vllm && llama.vllm.parsers && Object.prototype.hasOwnProperty.call(llama.vllm.parsers, name) ? llama.vllm.parsers[name] : null;
  const run = llama.opts && llama.opts.engine === "vllm" && llama.opts.model === name ? llama.opts.parsers : null;
  const p = kept || run || { tool: "none", reasoning: "none" };
  const put = (id, v) => { const sel = $(id); if (sel && [...sel.options].some((o) => o.value === v)) sel.value = v; else if (sel) sel.value = "none"; };
  put("vllm-tool", String(p.tool || "none"));
  put("vllm-reasoning", String(p.reasoning || "none"));
}

/* v12.66: what the models list says about MTP: the head files in the folder, known by their
   headers, and whether this llama.cpp does MTP (true, false, or null when not known). */
let mtpInfo = { heads: [], build: null };
/** DFlash: the DFlash drafter files in the folder, known by their headers. */
let dflashDrafters = [];

/** The #draft picker's choices (v12.66). For "Draft model", any gguf in the folder: which one is
 *  sane is a judgement about families this UI does not pretend to make, so the operator picks.
 *  For MTP, the head files. Rebuilt only when the list changes, and keeps the pick it can. */
function fillDraft() {
  const ds = $("draft");
  const mtp = $("decoding").value === "mtp";
  // v12.115: for MTP, the heads that may go with the chosen model (the listing's per-model mtp_heads), else every head.
  const cur = models.find((x) => x.name === $("mdl").value);
  const names = mtp ? (cur && Array.isArray(cur.mtp_heads) ? cur.mtp_heads.filter((x) => typeof x === "string") : mtpInfo.heads)
    : models.map((m) => m.name).concat(dflashDrafters);
  const key = (mtp ? "mtp:" : "draft:") + names.join("|");
  if (ds.dataset.list === key) return;
  const want = ds.value || (llama.opts && llama.opts.draft) || "";
  ds.dataset.list = key;
  ds.innerHTML = "";
  const none = document.createElement("option");
  none.value = ""; none.textContent = !mtp ? "pick a draft model…" : names.length ? "pick an MTP head file…" : "no MTP head file found";
  ds.appendChild(none);
  for (const n of names) {
    const o = document.createElement("option");
    o.value = n; o.textContent = n;
    if (n === want) o.selected = true;
    ds.appendChild(o);
  }
  ds.title = mtp ? "The MTP head file for this model: use the one made for it" : "The small model that drafts tokens, costs VRAM";
}

/** The draft picker shows for "Draft model", and for MTP on a model without its own MTP layer;
 *  the line under DECODING says what MTP will do (v12.66). */
function paintDecoding() {
  fillDraft();
  const dec = $("decoding").value;
  const m = models.find((x) => x.name === $("mdl").value);
  const own = m && typeof m.mtp_own === "boolean" ? m.mtp_own : null;
  // v12.103: on Unbiased Strata DECODING sets Strata's own guessing (strataPlan on the server): no separate draft model,
  // and a head file is its --draft-model whatever llama.cpp's build can do.
  const strata = $("provider").value === "strata";
  // Next version: vLLM takes no draft and no DECODING from PROMPIT (dimmed with the reason, paintStrataNa).
  const vllm = isVllmProv();
  // Next version: on Pro-Strata Draft model picks a DFlash or DSpark drafter for a model whose plan takes one (Inkling 2).
  $("draft").classList.toggle("hidden", vllm || (strata ? !(dec === "draft" || (dec === "mtp" && own !== true)) : !(dec === "draft" || (dec === "mtp" && own !== true && mtpInfo.build !== false))));
  const note = vllm ? "" : strata ? strataDecodingNote(dec, own, $("draft").value) : dec === "mtp" ? mtpNote(mtpInfo.build, own, mtpInfo.heads.length, $("draft").value)
    : dec === "draft" ? draftNote($("draft").value, dflashDrafters) : "";
  $("mtp-note").textContent = note;
  $("mtp-note").classList.toggle("hidden", !note);
  paintStrataNa();
  // Next version: KV QUANT's lines and the restart hint follow the engine, the model and FLASH-ATTN too, and this is
  // where a change of any of them is painted (onOptsChanged, onProvider, applyLlamaStatus).
  paintKvNote();
  paintRestartHint();
}

/** DFlash: the line under DECODING for "Draft model", in the words draftPlan acts on. Pure. */
function draftNote(pick, drafters) {
  if (pick && drafters.includes(pick)) return "DFlash drafter selected: speeds up only the specific model it was built for (llama.cpp --spec-type draft-dflash). START will refuse it for a different model or on an older llama.cpp build that does not support DFlash.";
  return "Pick a smaller model from the same family to guess upcoming words, or choose a DFlash drafter built for this model.";
}

/** v12.103: what DECODING does on Unbiased Strata with this model, in the words strataPlan acts on. Pure. */
function strataDecodingNote(dec, own, pick) {
  if (dec === "draft") return "On Pro-Strata: Draft model works only for a model that takes a DFlash or DSpark drafter (Inkling 2), with the drafter made for it. For any other model START refuses it: choose MTP, ngram-mod, or Plain instead.";
  if (dec === "ngram") return "On Pro-Strata: predicts upcoming words using repeated patterns only.";
  if (dec !== "mtp") return "On Pro-Strata: speculative decoding is off.";
  if (own === true) return "On Pro-Strata: uses the model's built-in MTP layer alongside repeat-based guessing.";
  if (pick) return "On Pro-Strata: uses the MTP file " + pick + " alongside repeat-based guessing.";
  return own === false ? "This model has no built-in MTP layer: choose its MTP head file, or Pro-Strata will use repeat-based guessing only."
    : "On Pro-Strata: uses the model's built-in MTP layer if available, otherwise uses repeat-based guessing (or select a separate MTP head file here).";
}

/** v12.103: GPU LAYERS and FLASH-ATTN dimmed under Unbiased Strata, which uses neither; never disabled, since the values
 *  are llama.cpp's for its folders. The line under GPU LAYERS says so. */
function paintStrataNa() {
  const strata = $("provider").value === "strata";
  // Next version: under vLLM, which places the model itself, these are dimmed too (never disabled: llama.cpp's folders
  // keep their values), and the vision file, a GGUF picker, is not offered at all.
  const vllm = $("provider").value === "vllm";
  for (const id of ["row-ngl", "g-flash"]) { const el = $(id); if (el) el.classList.toggle("dim", strata || vllm); }
  // Next version: KV QUANT too, which is not passed to vLLM. Not under Pro-Strata, where it sets Pro-Strata's own cache.
  for (const id of ["row-thr", "g-decoding", "g-kvquant", "g-mmap"]) { const el = $(id); if (el) el.classList.toggle("dim", vllm); }
  const gv = $("g-vision");
  if (gv) gv.classList.toggle("hidden", vllm);
  const n = $("strata-na");
  if (n) n.classList.toggle("hidden", !strata);
  const nv = $("vllm-na");
  if (nv) nv.classList.toggle("hidden", !vllm);
  paintStrataTune();
}

/** v12.115: the ENGINE panel's Pro-Strata settings, shown only under Pro-Strata: each as stored (the status's
 *  strata.tune, null = Auto), its Auto option naming what Auto runs for the picked model (the listing's strata_tune), and
 *  CACHE BIAS dimmed for a model whose type does not take it. Never disabled. */
function paintStrataTune() {
  const strata = $("provider").value === "strata";
  for (const id of ["g-sskip", "g-sbias", "g-sres", "g-sram", "g-sbatch", "g-sbatchmtp"]) { const el = $(id); if (el) el.classList.toggle("hidden", !strata); }
  if (!strata) return;
  const tune = llama.strata && llama.strata.tune && typeof llama.strata.tune === "object" ? llama.strata.tune : {};
  const m = models.find((x) => x.name === $("mdl").value);
  const t = m && m.strata_tune && typeof m.strata_tune === "object" ? m.strata_tune : null;
  const auto = t && t.auto && typeof t.auto === "object" ? t.auto : {};
  paintTuneSelect("strata-skip", tune.skip, typeof auto.skip === "number" ? (auto.skip === 0 ? "off" : String(auto.skip)) : t ? "the engine's own" : "");
  paintTuneSelect("strata-bias", tune.bias, typeof auto.bias === "number" ? String(auto.bias) : t ? "off" : "");
  paintTuneSelect("strata-reserve", tune.reserve, typeof auto.reserve === "number" ? auto.reserve + " MiB" : "the engine's own");
  // Next version: RAM CACHE. Auto passes nothing (Pro-Strata's own); dimmed for a model it does not reach (the listing's
  // ram: strataTuneFor's own result).
  paintTuneSelect("strata-ram", tune.ram, t && t.ram === false ? "not used" : "Pro-Strata's own");
  // Concurrent batching: PARALLEL SLOTS (`--batch N`, Off (1) or 2..8, independent of SUBAGENTS) and strata-only BATCH MTP (`--batch-mtp`).
  const batchMax = t && typeof t.batch === "number" ? t.batch : null;
  const bsel = $("strata-batch");
  if (bsel) {
    bsel.options[0].textContent = batchMax === 0 ? "Off (1 · not supported)" : "Off (1)";
    const wantBatch = typeof tune.batch === "number" && Number.isFinite(tune.batch) && tune.batch >= 2 ? String(tune.batch) : "0";
    if (![...bsel.options].some((o) => o.value === wantBatch)) {
      const o = document.createElement("option");
      o.value = wantBatch; o.textContent = wantBatch;
      bsel.appendChild(o);
    }
    if (document.activeElement !== bsel) bsel.value = wantBatch;
    if (batchMax !== null && batchMax >= 2) {
      for (const opt of bsel.options) {
        const n = Number(opt.value);
        if (Number.isInteger(n) && n >= 2) opt.hidden = n > batchMax && opt.value !== bsel.value;
      }
    } else {
      for (const opt of bsel.options) { opt.hidden = false; }
    }
  }
  const msel = $("strata-batch-mtp");
  if (msel && document.activeElement !== msel) msel.value = tune.batchMtp === true ? "on" : "off";
  const effBatch = typeof tune.batch === "number" && tune.batch >= 2 ? tune.batch : 0;
  $("g-sbias").classList.toggle("dim", !!t && t.bias === false);
  const gr = $("g-sram");
  if (gr) gr.classList.toggle("dim", !!t && t.ram === false);
  const gb = $("g-sbatch");
  if (gb) gb.classList.toggle("dim", batchMax === 0);
  const gm = $("g-sbatchmtp");
  if (gm) gm.classList.toggle("dim", (!!t && t.batchMtp === false) || effBatch < 2);
}

/** One Pro-Strata setting's picker: its stored value picked (one not in the list is added), "Auto (<what it runs>)". */
function paintTuneSelect(id, v, autoWords) {
  const sel = $(id);
  if (!sel) return;
  sel.options[0].textContent = autoWords ? "Auto (" + autoWords + ")" : "Auto";
  const want = typeof v === "number" && Number.isFinite(v) ? String(v) : "auto";
  if (![...sel.options].some((o) => o.value === want)) {
    const o = document.createElement("option");
    o.value = want; o.textContent = id === "strata-reserve" ? want + " MiB" : id === "strata-ram" ? want + " GiB" : want;
    sel.appendChild(o);
  }
  if (document.activeElement !== sel) sel.value = want;
}

/** A Pro-Strata setting changed: all Pro-Strata settings saved as shown (Auto or a value). The status that comes back repaints them. */
async function onStrataTune() {
  const val = (id) => { const el = $(id); return !el || el.value === "auto" ? "auto" : Number(el.value); };
  const batchEl = $("strata-batch");
  const batchN = batchEl ? Number(batchEl.value) : 0;
  const mtpEl = $("strata-batch-mtp");
  const r = await post("/api/llama/strata-tune", {
    skip: val("strata-skip"),
    bias: val("strata-bias"),
    reserve: val("strata-reserve"),
    ram: val("strata-ram"),
    batch: Number.isInteger(batchN) && batchN >= 2 ? batchN : 0,
    batchMtp: mtpEl && mtpEl.value === "on" ? true : null,
  });
  if (r && r.data && r.data.error) prompitAlert(r.data.error);
  // Next version: a save that went through waits for RESTART while the engine runs (strataTuneWaits).
  else if (r && r.ok) { strataTuneWaits = true; paintRestartHint(); }
  if (r && r.data && r.data.status && r.data.status.strata) { llama.strata = r.data.status.strata; paintStrataTune(); }
}

/** The line under DECODING with MTP chosen (v12.66). Pure. */
function mtpNote(build, own, heads, pick) {
  if (build === false) return "This llama.cpp build does not support MTP, so it runs Plain instead.";
  if (own === true) return "Uses this model's own MTP layer (needs about 1 GB of extra graphics card memory).";
  const lacks = own === false ? "This model has no built-in MTP layer" : "This model's file does not say it has an MTP layer";
  if (!heads) return lacks + ", and your models folder has no MTP head file, so it runs Plain.";
  if (!pick) return lacks + ": pick its MTP head file, or it runs Plain.";
  return "Uses this MTP head file for speculative decoding. Make sure it matches the selected model.";
}

/** Bring the right panel back and put it on the Shell tab, where llama-server's
 *  own output streams. Not in Promport, which has no right panel of its own. */
function showEngineShell() {
  if (document.querySelector("main.promport")) return;
  if (inspCollapsed) collapseInspector(false);
  if (lastRightTab !== "shell") rtab("shell");
}

/** The engine's last loads, newest first (v12.34): how long each took and what it loaded with. Text only. */
function renderEngineLoads(loads) {
  const box = $("eng-loads"), list = $("eng-loads-list");
  if (!box || !list) return;
  // v12.73: the five latest (the operator: "show only the 5 latest loads to save space"); the server keeps five.
  const rows = (Array.isArray(loads) ? loads : []).slice(0, 5);
  box.classList.toggle("hidden", !rows.length);
  list.textContent = "";
  for (const l of rows) {
    const r = document.createElement("div");
    // v12.73: a load that never answered says FAILED where the time is, and why under it.
    const failed = typeof l.failed === "string" && l.failed !== "";
    r.className = "eng-load" + (failed ? " eng-load-failed" : "");
    const t = document.createElement("b");
    t.textContent = failed ? "FAILED" : engLoadSecs(l.ms);
    if (failed) t.title = "Never answered; PROMPIT stopped trying after " + engLoadSecs(l.ms);
    const m = document.createElement("span");
    m.className = "eng-load-model";
    m.textContent = String(l.model || "?");
    m.title = String(l.model || "");
    const d = document.createElement("span");
    d.className = "eng-load-set";
    sepText(d, engLoadSettings(l, true));
    if (failed) {
      const why = document.createElement("span");
      why.className = "eng-load-why";
      why.textContent = l.failed;
      d.append(...sepNodes(["", ""]), why);   // " · ", its dot green; the reason is the engine's, plain text
    }
    const w = document.createElement("span");
    w.className = "eng-load-when";
    const at = new Date(l.at);
    w.textContent = isNaN(at.getTime()) ? "" : at.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    // v12.40: an × on the row removes that one entry, named by its time and its model.
    const x = document.createElement("button");
    x.type = "button"; x.className = "eng-load-del"; x.title = "Remove this entry"; x.setAttribute("aria-label", "Remove this entry");
    x.appendChild(engLoadX());
    x.onclick = () => { post("/api/llama/loads", { at: String(l.at || ""), model: String(l.model || "") }).then((res) => { if (res && res.data && res.data.error) prompitAlert(res.data.error); }).catch(oops); };
    // The moment before the settings: the grid then puts it on the model's line, at the right, the × after it.
    r.append(t, m, w, x, d);
    list.appendChild(r);
  }
}
/** The × of a RECENT LOADS row (v12.40), built as elements. */
function engLoadX() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  for (const [k, v] of [["viewBox", "0 0 24 24"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "2"], ["stroke-linecap", "round"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
  for (const d of ["M7 7l10 10", "M17 7L7 17"]) { const p = document.createElementNS(NS, "path"); p.setAttribute("d", d); svg.appendChild(p); }
  return svg;
}
/** CLEAR ALL beside RECENT LOADS (v12.40): asks once, then removes every entry. */
async function clearEngineLoads() {
  const ok = await prompitConfirm("Clear the load history?", "Removes every entry in RECENT LOADS. It is a timing history only: nothing else uses it.", "Clear all", true);
  if (!ok) return;
  const r = await post("/api/llama/loads", { clear: true }).catch(oops);
  if (r && r.data && r.data.error) prompitAlert(r.data.error);
}
/** A load's length in words: "0.8 s", "12 s", "2 min 5 s". Pure. */
function engLoadSecs(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  return s < 10 ? s.toFixed(1) + " s" : s < 120 ? Math.round(s) + " s" : Math.floor(s / 60) + " min " + Math.round(s % 60) + " s";
}
/** What a load loaded with, as one line. Pure. With asParts, the same items as an array for sepText, so a dot in the
 *  draft file's name stays plain. */
function engLoadSettings(l, asParts) {
  const n = (v) => (Number(v) || 0).toLocaleString("en-US");
  // v12.56: a stored "auto" that PROMPIT started another way says so: "read auto (direct I/O)".
  const picked = l.picked === "dio" ? " (direct I/O)" : l.picked === "none" ? " (up front)" : "";
  // Unbiased Strata: its engine places the model itself, so only what PROMPIT passed it is listed. v12.103: with the
  // cache and the decoding its launch ran (strataPlan); a load recorded before v12.103 has no cache and says none.
  // Next version: vLLM's GPU layers, flash attention, decoding and cache are its own; only the context is PROMPIT's.
  const out = (a) => (asParts ? a : a.join(" · "));
  if (l.engine === "vllm") return out(["vLLM", "context " + n(l.ctx) + (l.n_ctx && Number(l.n_ctx) !== Number(l.ctx) ? " (got " + n(l.n_ctx) + ")" : "")]);
  if (l.engine === "strata") {
    const sp = ["Pro-Strata", "context " + n(l.ctx) + (l.n_ctx && Number(l.n_ctx) !== Number(l.ctx) ? " (got " + n(l.n_ctx) + ")" : "")];
    if (l.strata_plan && (l.kv === "q8_0" || l.kv === "f16")) sp.push("cache " + kvWords(l.kv), "decoding " + String(l.decoding || "plain"));
    if (Number(l.threads) > 0) sp.push(n(l.threads) + " threads");
    if (l.vision) sp.push("vision");
    return out(sp);
  }
  const parts = ["context " + n(l.ctx) + (l.n_ctx && Number(l.n_ctx) !== Number(l.ctx) ? " (got " + n(l.n_ctx) + ")" : ""), "GPU layers " + n(l.ngl), "read " + String(l.load || "auto") + picked,
    "flash attention " + (l.flash ? "on" : "off"), "decoding " + String(l.decoding || "plain") + (l.decoding === "draft" && l.drafter === "dflash" ? " (DFlash)" : "")];
  // v12.67: the cache that ran; a load recorded before v12.67 has none, and none is shown. Next version: any of KV QUANT's
  // four choices, in the server's own words for it.
  if (kvWords(l.kv)) parts.push("cache " + kvWords(l.kv));
  if (Number(l.threads) > 0) parts.push(n(l.threads) + " threads");
  if (l.vision) parts.push(l.vision_cpu ? "vision on the CPU" : "vision");
  // v12.67, Windows: what the driver put in system RAM when the load had filled the card.
  if (l.spilled && Number(l.shared_mib) > 0) parts.push("spilled " + (Number(l.shared_mib) / 1024).toFixed(1) + " GB to system RAM");
  // v12.69 (W2): the halved working buffer, the one a spill or a small card picks.
  if (Number(l.ubatch) === 256) parts.push("working buffer 256");
  if (l.draft) parts.push("draft " + l.draft);
  return out(parts);
}

/** The last LLAMA_STATUS payload, as sent: the engine chip is painted from it and from the image being made (imgJob). */
let chipSt = {};

/** v12.75: the image being made, in the engine chip's words (the operator, 27 October 2026: the engine "says stopped even
 *  though it's generating image"). The speed is sd-cli's own figure, seconds a step; tokens a second mean nothing for a
 *  picture. */
function imgChipWords(j) {
  // v12.85: a video holds the card through the same slot, in its own words.
  const vid = j.kind === "video";
  if (j.stage === "drawing" && Number(j.of) > 0) {
    const s = Number(j.s_per_step);
    const rate = s > 0 ? " · " + (s >= 10 ? String(Math.round(s)) : s >= 0.1 ? s.toFixed(1) : s.toFixed(2)) + " s/it" : "";
    return (vid ? "RENDERING " : "DRAWING ") + Number(j.step) + "/" + Number(j.of) + rate;
  }
  return j.stage === "loading" ? (vid ? "LOADING VIDEO MODEL" : "LOADING IMAGE MODEL")
    : j.stage === "engine-stop" ? "UNLOADING TEXT MODEL"
    : j.stage === "decoding" ? "DECODING VIDEO"
    : j.stage === "writing" ? (vid ? "SAVING VIDEO" : "SAVING PICTURE")
    : j.stage === "engine-start" ? "LOADING TEXT MODEL"
    : vid ? "VIDEO STARTING" : "PICTURE STARTING";
}

/** v12.85 (UI review #1): whether the engine chip says NO ENGINE · set up, in Pep, Pump and Prop alike: no engine chosen
 *  for this project, or llama.cpp chosen and llama-server not found (known only once a status has come in, so the chip
 *  never claims it while it is still CHECKING). CLI mode has no engine of its own, so never there. */
function chipNoEngine() {
  if (!$("mode") || $("mode").value === "cli") return false;
  const prov = $("provider") ? $("provider").value : "";
  if (!prov) return true;
  return isEngineProv(prov) && typeof chipSt.available === "boolean" && !engineAvailableFor(prov) && !llama.running;
}

/** v12.85 (UI review #2): the chat (Pep or Pump) with nothing to run text with: its empty page says so, SEND is off and
 *  THINKING is hidden. Prop's composer (ADD TASK) and CLI's terminals are left as they are. */
function chatNoEngine() {
  const m = $("mode") ? $("mode").value : "";
  return (m === "oneshot" || m === "loop") && chipNoEngine();
}
/** Which empty page the chat shows (renderChatEmpty): "" for the usual one, else which engine is missing, so a change
 *  between "none chosen" and "llama-server not found" draws it again with the right words. */
function chatEmptyKind() {
  const p = $("provider").value;
  return chatNoEngine() ? (p === "strata" ? "strata" : p === "vllm" ? "vllm" : p ? "not-found" : "none") : "";
}

/** v12.85 (UI review #1): the hover of the NO ENGINE chip: what is missing, where llama-server was looked for when it was
 *  not found (the server's words), and where to set it. */
function noEngineTip() {
  const prov = $("provider") ? $("provider").value : "";
  // Unbiased Strata: the server's own words for what stops it (not set, not runnable, not on this system).
  if (prov === "strata") return "Pro-Strata is chosen for this project. " + String((llama.strata && llama.strata.problem) || "");
  if (prov === "vllm") return "vLLM is chosen for this project. " + String((llama.vllm && llama.vllm.problem) || "");
  const missing = typeof chipSt.available === "boolean" && !llama.available;
  return (prov ? "llama.cpp is chosen for this project, but llama-server was not found."
      : "No engine is chosen for this project. Choose one in the engine settings.")
    + (missing ? (prov ? "" : " llama-server was not found either.") + (llama.searchNote ? " " + llama.searchNote : "")
      + " Set its path under Engine paths in the engine settings." : "");
}

/** The engine chip: the state word, its dot and its hover. While a picture is being made it says so, in every mode,
 *  whatever the text engine is doing; the hover adds what the text engine is doing meanwhile. */
function paintEngineChip() {
  const st = chipSt;
  const live = $("llama-live");
  if (!live) return;
  const dot = $("chip-dot");
  const j = typeof imgJob !== "undefined" ? imgJob : null;
  // v12.85 (UI review, found in review): the chip knows a job holds it, so with no text engine it shows the job alone.
  const chip = $("engine-chip");
  if (chip) chip.classList.toggle("ec-job", !!j);
  if (j) {
    live.className = "live running";
    if (dot) dot.className = "dot busy";
    sepText(live, imgChipWords(j));
    live.title = "Making " + (j.rel || (j.kind === "video" ? "a video" : "a picture")) + (j.who ? " for " + j.who : "") + ". "
      + (j.stopped_engine ? (j.kind === "video" ? "The text model is unloaded while it is made." : "The text model is unloaded while it is drawn.")
        : j.keep_chat ? "The text model stays loaded" + (st.running ? " (RUNNING :" + st.port + ")." : ".")
        : st.running ? "The text engine is RUNNING :" + st.port + "." : "The text engine is stopped.");
    return;
  }
  // v12.85 (UI review #1): nothing to run text with. One state and one action, the hover saying the rest (syncChip
  // writes "set up" and the chip's hover); the state word takes the chip's hover, so it has none of its own.
  if (chipNoEngine()) {
    live.className = "live";
    if (dot) dot.className = "dot off";
    live.textContent = "NO ENGINE";
    live.removeAttribute("title");
    return;
  }
  live.className = "live" + (st.running ? " running" : (st.lastError ? " error" : ""));
  // v12.32: the dot beside it in the engine chip says the same thing in colour: green when up,
  // pulsing while it starts, red after a crash or an error, grey when stopped or missing.
  // Next version: a vLLM folder needs vLLM set up (chipNoEngine above), never llama-server.
  const missing = !st.available && !isVllmProv();
  if (dot) dot.className = "dot" + (missing ? " off" : st.starting ? " busy" : st.running ? "" : (st.gaveUp || st.lastError) ? " err" : " off");
  live.textContent = missing ? "llama-server NOT FOUND"
    : st.starting ? "STARTING…"
    : st.running ? ("RUNNING :" + st.port + (st.managed ? "" : " (UNMANAGED)"))
    : st.gaveUp ? "CRASH LOOP: STOPPED"
    // v12.74: a Prop on Pictures unloaded it for a picture; the next task that needs text loads it again. v12.85: or a
    // video, or a prompt the decision model sent straight to the image or video model.
    : st.parked ? "UNLOADED FOR PICTURES/VIDEOS"
    : (st.lastError ? "ERROR" : "STOPPED");
  // An engine PROMPIT did not start and key is whatever happens to be on 8080.
  // Everything sent to it — your files, your whole conversation, PROMPIT.md —
  // goes to a process PROMPIT cannot identify.
  // v12.33: an empty title on the state word blocked the engine chip's own hover text there (an empty
  // title means "none", it does not fall back to the chip's); without a warning the word has none of its own.
  const tip = st.lastError || (st.running && !st.managed
    ? "PROMPIT did not start this engine, so it cannot verify what is on port 8080. Press STOP then START to let PROMPIT launch and lock its own."
    : st.parked ? "The text model was unloaded to make a picture or a video, and stays unloaded until something needs it. The next task that needs it loads it again, or press START."
    : "");
  if (tip) live.title = tip; else live.removeAttribute("title");
}

/** Unbiased Strata under PROVIDER: listed everywhere, pickable only where it runs (Linux, and since v12.126 Windows).
 *  Elsewhere the row is greyed and says why ("runs on Linux and Windows, not on darwin"), from the server's status. */
function paintStrataChoice() {
  const o = document.querySelector('#provider option[value="strata"]');
  if (o) {
    const s = llama.strata || {};
    // Next version: and never in Prop mode, where a Prop runs on llama.cpp or vLLM (paintPropProviderLock).
    o.disabled = s.supported !== true || forcingProvider;
    o.dataset.why = forcingProvider ? "A Prop runs on llama.cpp or vLLM." : o.disabled ? String(s.problem || "Pro-Strata does not run on this system.") : "";
  }
}
/** Next version: vLLM likewise, listed everywhere and pickable only on Linux. */
function paintVllmChoice() {
  const v = document.querySelector('#provider option[value="vllm"]');
  if (v) {
    const s = llama.vllm || {};
    v.disabled = s.supported !== true;
    v.dataset.why = v.disabled ? String(s.problem || "vLLM does not run on this system.") : "";
  }
}
function applyLlamaStatus(st) {
  // Defensive: a status payload that predates a field (or an error response
  // that reached here by mistake) used to throw on st.caps and leave the whole
  // model bar frozen.
  st = st || {};
  st.caps = Object.assign({ vision: false, thinking: false, nCtx: 0 }, st.caps || {});
  // The engine just began starting (a start, a restart, a crash restart or a
  // Prop's profile switch): open the Shell pane on its output, even if the
  // operator had collapsed it, so a start is seen to happen (v11.86).
  if (st.starting && !llama.starting) showEngineShell();
  llama = Object.assign(llama, st);
  renderEngineLoads(st.loads);
  paintStrataChoice();
  paintVllmChoice();
  // v12.69 (W4): a load just recorded (its record and the measured fit are written in the same tick) redraws the fit line,
  // so a spill shows there with its two presses at once rather than when a slider next moves.
  {
    const newest = Array.isArray(st.loads) && st.loads[0] ? String(st.loads[0].at || "") : "";
    if (newest && newest !== lastLoadSeen) { if (lastLoadSeen !== null) refreshFit(); lastLoadSeen = newest; }
  }
  // v12.40: the Model field follows the model that RUNS. When the engine comes up on a different model than the one last
  // seen running (a start, or a Prop's profile switch), edits not applied yet belong to a configuration that is gone: they
  // are dropped here, before the restart hint below is worked out, so the fields and the hint describe what is loaded.
  const runningModel = st.running && !st.starting && st.opts ? st.opts.model : null;
  if (runningModel && runningModel !== syncedModel) { syncedModel = runningModel; optsDirty = false; }
  if (!st.running) syncedModel = null;
  // Next version: any start reads Pro-Strata's four as stored, and a stopped engine waits for nothing.
  if (st.starting || !st.running) strataTuneWaits = false;
  chipSt = st;
  paintEngineChip();
  // v12.75 (review g7 H13): a profile card's IN USE mark, and the "loaded" in the task picker, are the SERVER's answer to
  // "does the running engine match this profile", sent with the Prop frame and the profile list. The engine changing (START,
  // STOP, a model switch) sends neither, so the marks stayed on a model that was gone and missed the one that came up. They
  // are read again when the engine's state changes (not on every frame: the same engine, frame after frame, asks nothing).
  // The last state seen is kept on the function, so the page gains no variable for it.
  {
    const sig = (st.running || st.starting) ? (st.running ? "up " : "starting ") + JSON.stringify(st.opts || null) : "";
    if (sig !== (applyLlamaStatus.engineSig || "")) {
      applyLlamaStatus.engineSig = sig;
      if (typeof profiles !== "undefined" && profiles.length) loadProfiles().catch(() => {});
    }
  }
  // One button: STOP while it is up or coming up, START otherwise. Disabled
  // only when there is nothing it could do — no binary at all, or a request
  // already in flight. Next version: a vLLM folder asks whether vLLM is set up, not whether llama-server was found.
  const startable = isVllmProv() ? engineAvailableFor("vllm") : st.available;
  {
    const on = st.running || st.starting;
    const power = $("btn-power");
    power.textContent = on ? "STOP" : "START";
    power.classList.toggle("stop", on);
    power.title = on ? "Stop the engine" : "Start the engine";
    power.disabled = llamaBusy || (!on && !startable);
  }
  $("btn-restart").disabled = llamaBusy || !startable || !st.running;
  paintRestartHint();
  // Shown ONLY when the port is busy and PROMPIT remembers starting the engine
  // that is probably on it. The pid is on the button, because process ids get
  // reused and the operator should be pressing it with the number in view.
  const orphan = !st.running && st.orphanPid;
  $("btn-freeport").classList.toggle("hidden", !orphan);
  if (orphan) $("btn-freeport").textContent = `END ORPHANED ENGINE (pid ${st.orphanPid})`;
  // DIMMED, never disabled. The old code hard-locked this on a chat-template
  // guess, so a model that was actively streaming reasoning could not have its
  // reasoning capped — the one control that would have helped was the one
  // control out of reach.
  $("g-think").classList.toggle("dim", !(st.hasReasoningEffort || st.caps.thinking));
  // No restart, ever: it is a request field now. What the pill says is whether this MODEL's template will act on it, which
  // is a different question from whether the binary accepts a flag, and the one that actually decides whether the control
  // does anything; and which of the situations this is, rather than leaving the operator to guess whether the setting is
  // unavailable or merely untested. Next version: in the pill's hover, and a warning in its menu too (effortSays), since
  // the ? explainer that said it is gone.
  effortSaid = effortSays(st);
  // The pill wears the same dimming as the explainer it came from.
  syncEffortPill();
  if (st.opts) {
    if (!optsDirty) {
      setSliderTokens("ctx", st.opts.ctx); $("ngl").value = st.opts.ngl; $("thr").value = st.opts.threads;
      $("flash").value = st.opts.flashAttn ? "on" : "off";
      // v12.16: four load modes; settings saved before then carry only mmap (on = mmap, off = auto).
      $("mmap").value = st.opts.load || (st.opts.mmap ? "mmap" : "auto");
      $("decoding").value = st.opts.decoding || "plain";
      $("ctx-val").textContent = st.opts.ctx; $("ngl-val").textContent = st.opts.ngl; $("thr-val").textContent = st.opts.threads;
      // v12.40: and the model and its vision file, which were never synced: after a profile switch the field kept the
      // operator's earlier pick while another model ran.
      if (runningModel) syncModelField(st.opts);
    }
  }
  renderTray();
  updateCounters();
  syncSliders(); syncChip();
  paintNoEngine();   // v12.85 (UI review #2): llama-server found or lost changes what the composer offers
  applyHandoffAuto();
  applySamplingAuto();
  // The draft picker: "Draft model", or MTP on a model without its own layer (v12.66).
  {
    fillDraft();
    if (st.opts && !optsDirty && st.opts.draft) $("draft").value = st.opts.draft;
    paintDecoding();
  }
  // v12.85 (UI review #9): SETTINGS' switch, from the server's answer.
  const sb = $("subagents-sw");
  if (sb) sb.checked = !!st.subagents;
  paintStrataTune();
  // Next version: KV QUANT's menu follows the stored choice, assigned only when it differs (an open menu is not closed by
  // every status) and never while one of its own saves is on its way; its lines and the hint are worked out again.
  {
    const kvSel = $("set-kvquant");
    const kvStored = typeof llama.kvQuant === "string" && llama.kvQuant ? llama.kvQuant : "f16";
    if (kvSel && !kvSaving && kvSel.value !== kvStored) kvSel.value = kvStored;
    paintKvNote();
    paintRestartHint();
  }
  if (!$("llama-modal").classList.contains("hidden")) paintSaverGates();
  if (railPanel === "set") refreshSetPanel();
}

async function freePort() {
  const r = await post("/api/llama/free-port", {});
  if (r.data.error) { prompitAlert(r.data.error); return; }
  if (r.data.note) prompitAlert(r.data.note);
  const st = await api("/api/llama/status");
  if (st.data) applyLlamaStatus(st.data);
}

/* --------------------------- the fit line ---------------------------------
 * A read-only answer to "will these settings fit on the card". It replaced
 * AUTO FIT and FIT NOW, which between them started the engine, sized the
 * context and got it wrong: the arithmetic answered a stricter question than
 * the operator was asking, proposing 4k where 32k runs fine with some layers
 * on the CPU.
 *
 * Asked for only when a slider or the model changes, debounced, because it
 * costs an nvidia-smi call. It never changes a value.
 */
let fitTimer = null;
/** The newest load the page has drawn the fit line after (v12.69, W4); null before the first status. */
let lastLoadSeen = null;
function refreshFit() {
  if (fitTimer) clearTimeout(fitTimer);
  // v12.75 (review g7 G1b): doFit is async and nothing waits on it here, so a failure in drawing the line was an unhandled
  // rejection that said nothing. The fit line is advice: a failure to draw it leaves it as it was.
  fitTimer = setTimeout(() => { fitTimer = null; doFit().catch(() => {}); }, 250);
}
async function doFit() {
  const el = $("fit-note");
  if (!el) return;
  // v12.75 (review g7 H12): each ask takes a number, and an answer is drawn only if no later ask has been made. The
  // estimate costs an nvidia-smi call and answers in whatever order the server finishes, so a slider moved twice could
  // show the FIRST position's figures under the second position's slider (or, for a failure, hide the line the second had
  // drawn). The number is kept on the function itself so the page gains no variable for it.
  const mine = doFit.seq = (doFit.seq || 0) + 1;
  if ($("provider").value !== "local" || !$("mdl").value) { el.classList.add("hidden"); paintFitFixes(null); seeEff(el); return; }
  let r;
  try { r = await post("/api/llama/fit", currentOpts()); } catch { if (mine !== doFit.seq) return; el.classList.add("hidden"); paintFitFixes(null); seeEff(el); return; }
  if (mine !== doFit.seq) return;
  const n = fitNote(r.data || {}, sliderTokens("ctx"));
  const fx = fitFixesOf(r.data || {});
  // v12.67: KV QUANT on and not passed is said beside the figures, which were counted for the f16 cache it keeps.
  el.textContent = (r.data && r.data.ok && r.data.kvNote ? n.text + " " + r.data.kvNote : n.text) + fx.text;
  el.className = n.cls;
  paintFitFixes(fx.fixes);
  seeEff(el);
}

/* v12.69 (W3, W4): the fit line's two presses, offered by the server (fitFixes) for a load too tight for the card or one
   measured spilling. Each changes one setting through the path its own control takes, and nothing else: the engine is
   not started or restarted, and the restart hint says a restart applies it. */
let fitFixWant = { ctx: 0, kvFlash: false, ngl: 0 };
/** The presses an estimate offers, and the words that go with KV QUANT's: what llama.cpp's figures say with it on.
 *  Pure, so a test reads what the operator would be offered. */
function fitFixesOf(d) {
  if (!d || !d.ok) return { text: "", fixes: null };
  const ctx = Number(d.fitCtx) > 0 ? Number(d.fitCtx) : 0;
  const kv = d.kvFix && Number(d.kvFix.needMib) > 0 ? { flash: !!d.kvFix.flash } : null;
  // Next version, shared memory: the largest GPU LAYERS at which llama.cpp's figures clear the question.
  const ngl = Number.isInteger(d.fitNgl) && d.fitNgl > 0 ? d.fitNgl : 0;
  const text = kv ? " With KV QUANT on (CTX kept), llama.cpp's figures say ~" + (Number(d.kvFix.needMib) / 1024).toFixed(1) + " GB"
    + (d.kvFix.verdict === "fits" ? ", which fits." : d.shared ? ", still close to full shared memory." : ", still close to what Windows keeps.") : "";
  return { text, fixes: ctx || kv || ngl ? { ctx, kv, ngl } : null };
}
function paintFitFixes(fx) {
  const box = $("fit-fix");
  if (!box) return;
  fitFixWant = { ctx: fx && fx.ctx > 0 ? fx.ctx : 0, kvFlash: !!(fx && fx.kv && fx.kv.flash), ngl: fx && fx.ngl > 0 ? fx.ngl : 0 };
  const ctx = $("fit-fix-ctx"), kv = $("fit-fix-kv"), ngl = $("fit-fix-ngl");
  ctx.classList.toggle("hidden", !fitFixWant.ctx);
  ctx.textContent = fitFixWant.ctx ? "CTX " + fitFixWant.ctx.toLocaleString() : "";
  kv.classList.toggle("hidden", !(fx && fx.kv));
  kv.textContent = fx && fx.kv ? (fx.kv.flash ? "FLASH ATTN + KV QUANT ON" : "KV QUANT ON") : "";
  ngl.classList.toggle("hidden", !fitFixWant.ngl);
  ngl.textContent = fitFixWant.ngl ? "GPU LAYERS " + fitFixWant.ngl : "";
  box.classList.toggle("hidden", !(fitFixWant.ctx || (fx && fx.kv) || fitFixWant.ngl));
}
/** CTX to the figure the fit line offered. */
function fitFixCtx() {
  if (!(fitFixWant.ctx > 0)) return;
  setSliderTokens("ctx", fitFixWant.ctx);
  onOptsChanged();
}
/** Next version: GPU LAYERS to the figure the fit line offered (shared memory). Nothing is started or restarted. */
function fitFixNgl() {
  if (!(fitFixWant.ngl > 0)) return;
  $("ngl").value = String(fitFixWant.ngl);
  onOptsChanged();
}
/** KV QUANT on (and FLASH ATTN, which it needs), CTX kept: KV QUANT's own endpoint, as a pick in its menu on the ENGINE
 *  panel uses. onOptsChanged first, so the status read after it cannot put the running engine's FLASH ATTN back over the
 *  press. Next version: q8_0, the choice its figures were asked with (offered only from f16). */
async function fitFixKv() {
  if (fitFixWant.kvFlash) $("flash").value = "on";
  onOptsChanged();
  $("set-kvquant").value = "q8_0";
  // Next version: the menu is on the panel now; a status read while this is on its way does not set it back.
  kvSaving++;
  try { await post("/api/llama/tune", { kv_quant: "q8_0" }); } finally { kvSaving--; }
  const st = await api("/api/llama/status");
  if (st.data) applyLlamaStatus(st.data);
  paintSaverGates();
  paintKvNote();
  refreshFit();
}

/** The fit line's words and colour for one estimate (v12.24: a pure function, so a test reads
 *  exactly what the operator would see for a real estimate). */
function fitNote(d, ctxTokens) {
  if (!d.ok) return { text: d.reason || "", cls: "effnote ok" + (d.reason ? "" : " hidden") };
  const gb = (mib) => (mib / 1024).toFixed(1) + " GB";
  // Steam Deck part 2: shared memory close to full can freeze the desktop; START asks before such a load.
  if (d.freezeRisk && d.freeMib != null && d.needMib != null) {
    const gb2 = (mib) => (mib / 1024).toFixed(2) + " GB";   // the whole question lies inside one tenth of a GB here
    return { text: "~" + gb2(d.needMib) + " needed of " + gb2(d.freeMib) + " free in shared memory — "
      + (d.freezeRisk === "too_much" ? "too much" : "tight") + ": on a Steam Deck, loads this close to full froze the whole desktop, once until a forced restart. "
      + (d.overFree ? "START will not load it" : "START will ask before loading it") + ". Lower CTX, turn on KV QUANT, or pick a smaller model.", cls: "effnote" };
  }
  // v12.67: MTP and the image encoder do not both fit, so the start keeps the encoder on the CPU (the server's rule).
  const cpu = d.visionCpu ? " Vision runs on the CPU for this load: MTP and the image encoder do not both fit (text speed was unchanged in the measurements; images take much longer to read)." : "";
  if (d.measuredMib && d.measuredSpilled) {
    // v12.67: the drop in free memory stops at a full card; the engine's own counters said it spilled.
    return { text: "measured: this model at " + Number(ctxTokens).toLocaleString() + " ctx filled the card when it last started, and Windows put "
      + gb(d.measuredSharedMib || 0) + " of it in system RAM (shared GPU memory): it spilled, so it runs slower. Turn on KV QUANT, lower CTX, or turn VISION off." + cpu, cls: "effnote" };
  }
  if (d.measuredMib) {
    // A measurement beats the arithmetic, and is labelled as one.
    return { text: "measured: this model at " + Number(ctxTokens).toLocaleString()
      + " ctx used " + gb(d.measuredMib) + " of " + gb(d.freeMib) + " free when it last started" + (cpu ? "." + cpu : ""), cls: "effnote ok" };
  }
  // Whose figures (v12.15): the installed llama.cpp's own, or PROMPIT's arithmetic,
  // which counts every layer at full length and so overstates sliding-window and
  // hybrid models, sometimes many times over.
  // v12.94: on shared memory the figure is llama.cpp's corrected against real loads, so it is no longer theirs to sign.
  const by = d.source === "llama.cpp" && !d.shared ? "llama.cpp: " : "";
  const bound = d.source === "llama.cpp" ? "" : " (PROMPIT's arithmetic, an upper bound: sliding-window and hybrid models need less)";
  // v12.66: MTP's share, which llama.cpp's tool cannot count, is PROMPIT's estimate and is said so.
  const mtp = (d.mtpMib ? " That counts about " + gb(d.mtpMib) + " for MTP, PROMPIT's estimate." : "") + cpu;
  const plain = d.mtpMib ? ", set DECODING to Plain" : "";
  if (d.freeMib == null) {
    return { text: by + "~" + gb(d.needMib) + " needed on the GPU. The card's free memory could not be read to compare." + mtp, cls: "effnote ok" };
  }
  // v12.24: with every layer on the card llama.cpp does not spill, it fails; and on Windows the
  // system keeps part of the card, so a small margin is not "fits". Both are warnings, not refusals.
  if (d.verdict === "wont_load") {
    // v12.67: on Windows (a reserve is kept there) the driver may put the rest in system RAM instead, and
    // the load starts: measured on the VM, where a load this line called "will NOT load" ran, spilled.
    const win = d.reserveMib > 0;
    return { text: by + "~" + gb(d.needMib) + " needed, " + gb(d.freeMib) + (win ? " free — this will not fit on the card: GPU LAYERS puts every layer on it, " : " free — this will NOT load: GPU LAYERS puts every layer on the card, ")
      + "and about " + gb(d.spillMib) + " more is needed." + (win ? " On Windows it may still start, with the rest in system RAM, and run slower." : "") + " Lower CTX (up to " + (d.maxCtxOnGpu || 0).toLocaleString() + " fits), turn on KV QUANT "
      + "(halves the context's memory)" + (d.visionCpu ? "" : ", turn VISION off") + plain + ", or lower GPU LAYERS so the rest runs on the CPU (slower)." + mtp + bound, cls: "effnote" };
  }
  if (d.verdict === "tight") {
    return { text: by + "~" + gb(d.needMib) + " needed of " + gb(d.freeMib) + " free — too tight on Windows, which keeps about "
      + gb(d.reserveMib || 2048) + " of the card for itself: this may not load. Turn on KV QUANT, lower CTX" + plain + (d.visionCpu ? "." : ", or turn VISION off.") + mtp + bound, cls: "effnote" };
  }
  if (d.spillMib > 0) {
    return { text: by + "~" + gb(d.needMib) + " needed, " + gb(d.freeMib) + " free — about "
      + gb(d.spillMib) + " would run on the CPU instead (slower, still works). "
      + "Up to " + (d.maxCtxOnGpu || 0).toLocaleString() + " ctx fits entirely on the card at these layers." + mtp + bound, cls: "effnote" };   // amber: worth knowing, not an error
  }
  return { text: by + "~" + gb(d.needMib) + " needed of " + gb(d.freeMib)
    + " free — fits on the card. Room for up to " + (d.maxCtxOnGpu || 0).toLocaleString() + " ctx." + mtp + bound, cls: "effnote ok" };
}

/* ---- the in-sheet path picker ------------------------------------------
 * It reuses GET /api/fs/list, which already returns files alongside folders
 * with an isDir flag, and it swaps the CURRENT sheet rather than opening a
 * second modal over the first: a picker stacked on the dialog that opened it
 * is two windows to dismiss for one decision.
 *
 * Single click enters a folder, which is what the project picker already
 * does — the two must not disagree about what a click means.
 *
 * A filter that hides everything is worse than no filter, so "all files" is
 * always one click away, and whatever was hidden is STATED. Told "no match"
 * for a file sitting in front of them, an operator concludes it is not there.
 */
const PB_MODES = {
  file: {
    pick: "file", field: "set-binary", ok: "USE THIS FILE",
    title: "SELECT LLAMA-SERVER",
    hint: "Click a folder to open it. Click llama-server to choose it.",
    filters: [{ label: "llama-server", test: (n) => /^llama-server(\.exe)?$/i.test(n) },
              { label: "all files", test: () => true }],
  },
  dir: {
    pick: "dir", field: "set-models", ok: "USE THIS FOLDER",
    title: "SELECT MODELS FOLDER",
    hint: "Click a folder to open it.",
    filters: [{ label: ".gguf", test: (n) => /\.gguf$/i.test(n) },
              { label: "all files", test: () => true }],
  },
  // v12.100: Unbiased Strata's two programs, through the same picker. The engine is listed by its name first: PROMPIT
  // hands the model and the threads only to a file named strata-poly (strataReadsGguf), so the hint says so.
  "strata-front": {
    pick: "file", field: "set-strata-front", ok: "USE THIS FILE",
    title: "SELECT UNBIASED-STRATA",
    hint: "Click a folder to open it. Click unbiased-strata, the front end, to choose it.",
    filters: [{ label: "unbiased-strata", test: (n) => /^unbiased-strata(\.exe)?$/i.test(n) },
              { label: "all files", test: () => true }],
  },
  "strata-engine": {
    pick: "file", field: "set-strata-engine", ok: "USE THIS FILE",
    title: "SELECT THE STRATA ENGINE",
    hint: "Click a folder to open it. Click the engine to choose it. PROMPIT passes the model and threads only to one named strata-poly.",
    filters: [{ label: "strata-poly", test: (n) => /^strata-poly(\.exe)?$/i.test(n) },
              { label: "all files", test: () => true }],
  },
  // Next version: vLLM's program (normally bin/vllm inside its virtual environment) and its models folder.
  "vllm-program": {
    pick: "file", field: "set-vllm-program", ok: "USE THIS FILE",
    title: "SELECT VLLM",
    hint: "Click a folder to open it. Click vllm, usually in the bin folder of its virtual environment, to choose it.",
    filters: [{ label: "vllm", test: (n) => /^vllm$/i.test(n) },
              { label: "all files", test: () => true }],
  },
  "vllm-models": {
    pick: "dir", field: "set-vllm-models", ok: "USE THIS FOLDER",
    title: "SELECT VLLM'S MODELS FOLDER",
    hint: "Click a folder to open it. Choose the folder that holds one folder per model.",
    filters: [{ label: "all files", test: () => true }],
  },
};
/** v12.100: whether the picker is choosing a FILE (a program) rather than a folder. */
const pbPicksFile = () => PB_MODES[pbMode].pick === "file";
let pbMode = "file", pbPath = "", pbParent = null, pbFilter = 0, pbPick = null;
let pbSeq = 0, pbEntries = [];

function pbShow(on) {
  $("paths-browse").classList.toggle("hidden", !on);
  $("paths-browse-foot").classList.toggle("hidden", !on);
  document.querySelector("#llama-modal .sheetbody").classList.toggle("hidden", on);
  $("paths-foot").classList.toggle("hidden", on);
  document.querySelector("#llama-modal .sheethead span").textContent =
    on ? PB_MODES[pbMode].title : "ENGINE PATHS";
}
function pathBrowse(mode) {
  pbMode = mode; pbFilter = 0; pbPick = null; pbEntries = [];
  const cur = ($(PB_MODES[mode].field).value || "").trim();
  // Start where the operator already is, so Browse is one click from useful.
  // For the binary that means its FOLDER, not the file itself.
  const start = PB_MODES[mode].pick === "file" ? cur.replace(/[\\/][^\\/]*$/, "") : cur;
  pbShow(true);
  pbLoad(start).catch(oops);
}
function pbCancel() { pbShow(false); }
function pbUp() {
  // Never a dead button. The server reports no parent for a drive root, and
  // a failed listing reports none at all; in both cases up is the drive list.
  const up = pbParent !== null ? pbParent : pbParentOf(pbPath);
  if (up === null) return;                        // genuinely at the drive list
  pbLoad(up).catch(oops);
}

/** v12.69 (B11): backslashes only for a Windows path, one with a drive letter or a UNC share. A Linux path starts at
 *  "/", and every one used to be turned round into "\home\pat\llama.cpp", which no Linux program can open. */
function pbSpell(p) {
  const s = String(p);
  return /^([A-Za-z]:|[\\/]{2}[^\\/])/.test(s) ? s.replace(/\//g, "\\") : s;
}

/** The parent of a path, worked out on THIS side, because a listing that
 *  failed never gave us one. "" means the drive list, null means there is
 *  nowhere further up. */
function pbParentOf(p) {
  if (!p) return null;                                   // already at the drives
  const s = String(p).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!s || /^[A-Za-z]:$/.test(s)) return "";            // a drive root: up is the drive list
  const i = s.lastIndexOf("/");
  return i <= 0 ? "" : s.slice(0, i);
}

/**
 * List one folder.
 *
 * A path that does not resolve WALKS UP to the nearest folder that does,
 * rather than leaving an empty pane. This is not politeness: the box is
 * pre-filled from the saved setting, so the very first thing Browse does is
 * open a path that may be stale — a moved llama.cpp, a renamed models folder,
 * a drive that is not mounted. The first version left `pbPath`/`pbParent`
 * unset in that case, which emptied the list AND disabled Up, so the picker
 * was dead with no way out and no way to tell why. That is exactly what it
 * did on the operator's machine.
 */
async function pbLoad(path, fellBackFrom, depth) {
  // The same guard the project picker carries: two overlapping listings must
  // not interleave their rows, or "use this" takes somewhere never chosen.
  const seq = ++pbSeq;
  $("pb-list").textContent = "";
  $("pb-hint").textContent = "loading " + (path || "drives") + "…";
  let r;
  try { r = await api("/api/fs/list?path=" + encodeURIComponent(path || "")); }
  catch (e) {
    if (seq !== pbSeq) return;
    $("pb-hint").textContent = String(e && e.message ? e.message : e);
    // Even a transport failure must leave a usable picker.
    if (!path) { pbPath = ""; pbParent = null; pbEntries = []; pbRender(); }
    else await pbLoad("", fellBackFrom || path, (depth || 0) + 1);
    return;
  }
  if (seq !== pbSeq) return;                       // superseded: say nothing, touch nothing
  if (r.data.error) {
    const up = pbParentOf(path);
    // Bounded: a pathological path must not spin. Depth 24 is far more than
    // any real folder nesting and still terminates.
    if (up !== null && (depth || 0) < 24) {
      await pbLoad(up, fellBackFrom || path, (depth || 0) + 1);
      return;
    }
    // Nothing above it resolved either. Land on the drive list rather than on
    // nothing, and say so where it can be read.
    pbPath = ""; pbParent = null; pbEntries = []; pbPick = null;
    pbRender(r.data.error + ": " + (fellBackFrom || path || "(drives)"));
    return;
  }
  pbPath = r.data.path || ""; pbParent = r.data.parent; pbPick = null;
  pbEntries = r.data.entries || [];
  pbRender(fellBackFrom
    ? "“" + pbSpell(fellBackFrom) + "” is not there any more, so this is the nearest folder that is."
    : "");
}

function pbRender(notice) {
  const M = PB_MODES[pbMode];
  $("pb-path").value = pbPath ? pbSpell(pbPath) : "(drives)";
  // Up is dead ONLY at the drive list. The server reports no parent for a
  // drive root, which used to strand the picker one level from the top.
  $("pb-up").disabled = pbParent === null && !pbPath;

  const fh = $("pb-filters"); fh.textContent = "";
  M.filters.forEach((f, i) => {
    const b = document.createElement("button");
    b.className = "btn" + (i === pbFilter ? " primary" : "");
    b.textContent = f.label;
    b.onclick = () => { pbFilter = i; pbPick = null; pbRender(); };
    fh.appendChild(b);
  });

  const host = $("pb-list"); host.textContent = "";
  const test = M.filters[pbFilter].test;
  let hidden = 0, shown = 0;
  for (const e of pbEntries) {
    if (!e.isDir && !test(e.name)) { hidden++; continue; }
    shown++;
    const row = document.createElement("div");
    row.className = "dirrow " + (e.isDir ? "dir" : "file") + (pbPick === e.name ? " sel" : "");
    const ic = document.createElement("span"); ic.textContent = e.isDir ? "▸" : "·";
    // textContent, never innerHTML: this is a filename off the disk.
    const nm = document.createElement("span"); nm.textContent = e.name;
    row.appendChild(ic); row.appendChild(nm);
    if (!e.isDir && e.size) {
      const sz = document.createElement("span");
      sz.style.cssText = "margin-left:auto;color:var(--mut2);font:11px/1 var(--mono)";
      sz.textContent = e.size >= 1e9 ? (e.size / 1e9).toFixed(1) + " GB"
                     : e.size >= 1e6 ? (e.size / 1e6).toFixed(1) + " MB"
                     : Math.max(1, Math.round(e.size / 1000)) + " KB";
      row.appendChild(sz);
    }
    if (e.isDir) focusRow(row).onclick = () => pbLoad(e.path).catch(oops);
    else if (pbPicksFile()) {
      // .dirrow.file is cursor:default and --mut3, because a file has never
      // been clickable here. A selectable one must not look disabled.
      row.style.cursor = "pointer"; row.style.color = "var(--txt2)";
      focusRow(row).onclick = () => { pbPick = e.name; pbRender(); };
    }
    host.appendChild(row);
  }
  if (!shown) {
    const em = document.createElement("div"); em.className = "empty";
    em.textContent = pbEntries.length
      ? "Nothing here matches the filter. Switch to “all files” to see the rest."
      : "This folder is empty.";
    host.appendChild(em);
  }
  const hint = pbPicksFile()
    ? (pbPick ? "Chooses " + pbSpell(pbPath + "/" + pbPick) : M.hint)
    : (pbPath ? "Takes " + pbSpell(pbPath) : "Pick a drive.");
  // Parts (sepText), so a dot in a folder's name stays plain; "   ·   " as before, its dot green.
  const parts = [hint];
  if (hidden) parts.push(hidden + " non-matching file(s) hidden");
  // A fallback has to be said out loud: silently showing a DIFFERENT folder
  // from the one asked for is how an operator saves the wrong path.
  if (notice) parts.unshift(notice);
  sepText($("pb-hint"), parts.map((p, i) => (i ? "  " : "") + p + (i < parts.length - 1 ? "  " : "")));
  $("pb-ok").textContent = M.ok;
  $("pb-ok").disabled = pbPicksFile() ? !pbPick : !pbPath;
}

function pbAccept() {
  if ($("pb-ok").disabled) return;
  const v = pbPicksFile() ? pbPath + "/" + pbPick : pbPath;
  // Windows spelling on the way into the box, because that is what the
  // operator would have typed and what SAVE sends on. On Windows only (B11).
  $(PB_MODES[pbMode].field).value = pbSpell(v);
  pbShow(false);
}

/* v12.67: VERIFY ENGINE FEATURES is gone; the two savers act once switched on (KV QUANT, on the ENGINE panel since the
   next version, the moment it is picked; CACHE REUSE once saved in the sheet). The line under each says what still stands
   between it and the engine: KV QUANT without FLASH ATTN, a running engine started the other way, and a GPU fault that
   switched one off. */
const SAVER_LABEL = { kv_quant: "KV QUANT", cache_reuse: "CACHE REUSE" };
/** Next version: a KV QUANT choice in the words the records use, from the server's one table (status.kvChoices); "" for
 *  a value that is no choice (a load recorded before v12.67 has none). */
function kvWords(kv) {
  const c = llama.kvChoices && typeof kv === "string" && Object.hasOwn(llama.kvChoices, kv) ? llama.kvChoices[kv] : null;
  return c ? String(c.words) : "";
}
/** The driver fault's sentence for the savers it switched off that are in `names`, ending `tail` ("" when none of them).
 *  Next version: each place says its own (KV QUANT on the ENGINE panel, CACHE REUSE in the sheet). */
function saverFaultSentence(names, tail) {
  const f = llama.saverFault;
  const off = f && Array.isArray(f.off) ? f.off.filter((g) => names.includes(g)) : [];
  if (!off.length) return "";
  const at = new Date(f.at);
  const when = isNaN(at.getTime()) ? "" : " on " + at.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return "The graphics driver reported a fault" + when + " while " + off.map((g) => SAVER_LABEL[g] || g).join(" and ") + (off.length === 1 ? " was on, so PROMPIT switched it off. " + tail : " were on, so PROMPIT switched them off. " + tail);
}
/** v12.114: what Pro-Strata runs for the picked model under KV QUANT's choice `pick`, and the sentence said when that is
 *  not the choice: the server's answer (strata_kv, the start's own rule); null when it has none. */
function strataKvFor(pick) {
  const sm = models.find((x) => x.name === $("mdl").value);
  return sm && sm.strata_kv && typeof sm.strata_kv === "object" && sm.strata_kv[pick] ? sm.strata_kv[pick] : null;
}
/** Next version: the cache a restart would give, for KV QUANT's pick and the fields as they stand. llama.cpp: the pick with
 *  FLASH-ATTN on and a build that has both cache flags (status.flags; none listed means the probe failed and they are
 *  taken as there, as the server's hasFlag does), else f16, as kvCacheFor decides. Pro-Strata: the server's answer for the
 *  model, null when it has none. vLLM: null, KV QUANT is not passed to it. */
function kvAfterRestart() {
  const pv = $("provider");
  const prov = pv ? pv.value : "";
  const pick = $("set-kvquant").value || "f16";
  if (prov === "vllm" || llama.engine === "vllm") return null;
  if (prov === "strata") { const sk = strataKvFor(pick); return sk && typeof sk.kv === "string" ? sk.kv : null; }
  const flags = Array.isArray(llama.flags) ? llama.flags : [];
  const has = (f) => !flags.length || flags.includes(f);
  return pick !== "f16" && $("flash").value === "on" && has("--cache-type-k") && has("--cache-type-v") ? pick : "f16";
}
/** Next version, the one answer to "does the cache wait for a restart": the engine runs with a cache other than the one a
 *  restart would give. Asked by the restart hint and by the RESTART sentence under KV QUANT. */
function kvWaitsRestart() {
  const next = kvAfterRestart();
  return next !== null && !!llama.running && typeof llama.runningKv === "string" && llama.runningKv !== next;
}
/** Next version: a Pro-Strata setting (EXPERT SKIP, CACHE BIAS, VRAM RESERVE, RAM CACHE) saved since the engine started.
 *  The status carries only the stored four, not the ones the engine started with, so this mark stands in for them: set by
 *  a save that went through, cleared when a start reads them (START, RESTART, any start the status shows) or nothing runs. */
let strataTuneWaits = false;
/** Next version: which restart group waits for RESTART, { size, load }: a setting in it differs from the one the engine
 *  runs with. `page` is the fields as shown and `run` the running settings as the same fields would show them (both from
 *  restartWaitsNow). A setting the picked engine does not use (dimmed by paintStrataNa, the draft picker hidden) waits for
 *  nothing; another engine picked waits in MODEL AND SIZE, where PROVIDER is. Pure. */
function restartWaitsFor(page, run) {
  const out = { size: false, load: false };
  if (!page || !run) return out;
  if (page.engine !== run.engine) { out.size = true; return out; }
  const strata = page.engine === "strata", vllm = page.engine === "vllm";
  const diff = (k) => page[k] !== run[k];
  out.size = diff("model") || diff("ctx") || (!strata && !vllm && diff("ngl")) || (!vllm && diff("threads")) || (vllm && diff("parsers"));
  out.load = !vllm && (diff("decoding") || (!strata && diff("flash")) || diff("load") || diff("mmproj") || (page.draftShown && diff("draft")));
  return out;
}
/** Next version: restartWaitsFor on the fields as they stand and the running engine's settings (the status's opts), each
 *  read the way the page puts it in its field (applyLlamaStatus), so a value a field cannot show (CTX off its ladder,
 *  GPU over 99) is not a change. Nothing waits while the engine is not running, or with no engine picked. A model list
 *  not read yet says nothing about the model, its vision file or its draft. Plus Pro-Strata's own four (strataTuneWaits). */
function restartWaitsNow() {
  const o = llama.opts;
  const p = $("provider") ? $("provider").value : "";
  if (!llama.running || !o || !isEngineProv(p)) return { size: false, load: false };
  const clampTo = (id, n) => { const e = $(id); const v = parseInt(n, 10); return Math.min(parseInt(e.max, 10), Math.max(parseInt(e.min, 10), Number.isFinite(v) ? v : 0)); };
  const L = ladderOf($("ctx"));
  const ctxShown = (t) => (L ? Math.min(L[L.length - 1], Math.max(L[0], Math.round(Number(t) / TOKEN_STEP) * TOKEN_STEP)) : Number(t));
  const parsersOf = (x) => (x ? String(x.tool || "none") + "/" + String(x.reasoning || "none") : "none/none");
  const cur = currentOpts();
  const vllm = cur.engine === "vllm";
  const run = {
    engine: o.engine || "llama", model: o.model || "", ctx: ctxShown(o.ctx), ngl: clampTo("ngl", o.ngl), threads: clampTo("thr", o.threads),
    parsers: parsersOf(o.parsers), decoding: o.decoding || "plain", flash: o.flashAttn ? "on" : "off",
    load: o.load || (o.mmap ? "mmap" : "auto"), mmproj: o.mmproj || "", draft: o.draft || "",
  };
  const known = cur.model !== "";
  const page = {
    engine: cur.engine, model: known ? cur.model : run.model, ctx: cur.ctx, ngl: cur.ngl, threads: cur.threads,
    parsers: vllm ? parsersOf(cur.parsers) : run.parsers, decoding: cur.decoding, flash: $("flash").value, load: cur.load,
    mmproj: known ? cur.mmproj || "" : run.mmproj, draft: known ? cur.draft || "" : run.draft, draftShown: !$("draft").classList.contains("hidden"),
  };
  const w = restartWaitsFor(page, run);
  if (strataTuneWaits && cur.engine === "strata" && run.engine === "strata") w.load = true;
  return w;
}
/** Next version: the yellow "restart to apply" in MODEL AND SIZE's and LOADING AND MEMORY's headers, each only while a
 *  setting in its group waits for RESTART (restartWaitsNow; the cache in LOADING AND MEMORY, kvWaitsRestart), and
 *  "changed, restart to apply" beside RESTART while either does. Read from the status, so they are right after a reload. */
function paintRestartHint() {
  const w = restartWaitsNow();
  const load = w.load || kvWaitsRestart();
  const words = (e, on) => { if (e) e.classList.toggle("hidden", !on); };
  words($("esec-size-wait"), w.size);
  words($("esec-load-wait"), load);
  $("restart-hint").classList.toggle("hidden", !(w.size || load));
}
/** Next version: a START or RESTART went through and runs the fields as they stand. Pro-Strata's four were read by it, and
 *  the line under MAX REPLY about the last request (lastReply) described an engine run that has ended. */
function restartApplied() {
  strataTuneWaits = false;
  lastReply = { cap: 0, limitedBy: "", requested: 0 };
  syncEffNotes();
}
/** Next version: KV QUANT's lines, under its row on the ENGINE panel, painted whether the sheet is open or not. */
function paintKvNote() {
  const el = $("kv-note");
  if (!el) return;
  const lines = [];
  const fault = saverFaultSentence(["kv_quant"], "Switch it on to try again");
  if (fault) lines.push(fault);
  // Next version: one of four choices; "f16" is off.
  const kvPick = $("set-kvquant").value || "f16";
  const kvOn = kvPick !== "f16";
  // v12.103: on Unbiased Strata FLASH ATTN plays no part. v12.114: what each choice runs for the model, and the sentence
  // said when that is not the choice, are the server's (strata_kv, the start's own rule); the page reads both from it.
  const pv = $("provider");
  const strata = !!pv && pv.value === "strata";
  const sk = strata ? strataKvFor(kvPick) : null;
  if (strata) {
    if (sk && sk.kv !== kvPick && sk.note) lines.push(String(sk.note));
  } else if (kvOn && $("flash").value !== "on") lines.push("KV QUANT needs FLASH ATTN on; without it the engine keeps an f16 cache");
  if (kvWaitsRestart()) lines.push("The running engine has the " + (kvWords(llama.runningKv) || llama.runningKv) + " cache: RESTART it to apply");
  // Next version, vLLM: KV QUANT does not reach it; its cache type is its own option (--kv-cache-dtype).
  if (llama.running && llama.engine === "vllm" && kvOn) lines.push("KV QUANT is not passed to vLLM: set --kv-cache-dtype in vLLM's options for its cache");
  sepText(el, lines.join(" · "));
  el.classList.toggle("hidden", !lines.length);
}
/** Next version: a pick in KV QUANT's menu is saved at once, alone, through /api/llama/tune. It starts, stops and restarts
 *  nothing: START and RESTART apply it. A refused or failed save puts the stored choice back and says why. */
function onKvQuantPicked() {
  const sel = $("set-kvquant");
  const pick = sel.value || "f16";
  const seq = ++kvPickSeq;
  kvSaving++;
  paintKvNote();
  paintRestartHint();
  const save = kvSaveChain.then(async () => {
    let err = "";
    try {
      const r = await post("/api/llama/tune", { kv_quant: pick });
      if (!r.ok || r.data.error) err = String(r.data.error || ("KV QUANT was not saved (HTTP " + r.status + ")."));
      else { llama.kvQuant = r.data.kv_quant; llama.saverFault = r.data.saver_fault || null; }
    } catch (e) { err = e && e.message ? e.message : String(e); }
    if (err) {
      // The newest pick owns the menu: an older pick's failure says why, and leaves a newer pick alone.
      if (seq === kvPickSeq) sel.value = typeof llama.kvQuant === "string" && llama.kvQuant ? llama.kvQuant : "f16";
      prompitAlert(err);
    }
    if (seq !== kvPickSeq) return;
    const st = await api("/api/llama/status").catch(() => null);
    if (st && st.data) applyLlamaStatus(st.data);
  });
  kvSaveChain = save.catch(oops).finally(() => {
    kvSaving--;
    if (seq !== kvPickSeq) return;
    paintKvNote();
    paintRestartHint();
    refreshFit();
  });
  return kvSaveChain;
}
function paintSaverGates() {
  const gates = [];
  // Next version: the sheet's line names CACHE REUSE only; KV QUANT's fault is said under KV QUANT (paintKvNote).
  const fault = saverFaultSentence(["cache_reuse"], "Switch it on and save to try again");
  if (fault) gates.push(fault);
  // Next version: llama.cpp drops --cache-reuse at load with a vision file, or on a model whose memory cannot be shifted.
  if (llama.running && llama.cacheReuseOff === "vision") gates.push("The running engine turned CACHE REUSE off: llama.cpp does not support it while a vision file is loaded");
  else if (llama.running && llama.cacheReuseOff === "model") gates.push("The running engine turned CACHE REUSE off: llama.cpp does not support it on this model (hybrid or recurrent memory)");
  // Next version: KEEP THINKING acts only where the loaded template keeps earlier thinking.
  const keep = $("set-keepthinking");
  // Next version, vLLM: KEEP THINKING does not reach it: PROMPIT cannot see whether its template keeps earlier thinking,
  // so it sends none.
  const onVllm = llama.running && llama.engine === "vllm";
  if (keep && keep.value === "on" && onVllm) gates.push("KEEP THINKING does nothing on vLLM: PROMPIT cannot see whether the model's template keeps earlier thinking, so it sends none");
  else if (keep && keep.value === "on" && llama.running && !llama.keepsThinking) gates.push("KEEP THINKING does nothing with this model: its template drops earlier thinking");
  sepText($("set-gates"), gates.join(" · "));
}

/* ---------- THEME (v12.45): Void, the true black, or Neutral, the light grey ----------
   The operator, 7 October 2026, after five rounds of a draft: "Use grey 3 but name true black as void and grey as neutral",
   then "implement". The stylesheet keys on <html data-theme="neutral">; with no attribute it is Void. The server writes the
   attribute into the page when Neutral is the saved choice, so a load never shows Void first. */

/** The theme the page shows now. */
function themeNow() {
  return document.documentElement.getAttribute("data-theme") === "neutral" ? "neutral" : "void";
}

/** Show `t` at once: the attribute the stylesheet keys on, the pressed button, and any terminal already open (xterm takes its
 *  colours as data, read from the tokens when it is made). Anything but "neutral" is Void. */
function applyTheme(t) {
  const neutral = t === "neutral";
  if (neutral) document.documentElement.setAttribute("data-theme", "neutral");
  else document.documentElement.removeAttribute("data-theme");
  for (const b of document.querySelectorAll("[data-theme-pick]")) b.setAttribute("aria-pressed", String(b.dataset.themePick === (neutral ? "neutral" : "void")));
  // The terminal's file loads after this one; at start-up there is no terminal to recolour yet.
  if (typeof termRetheme === "function") termRetheme();
  // City Hall shows the theme in use; the city's file loads after this one, so it is asked only once it is there.
  if (typeof ppRefresh === "function") ppRefresh();
}

/** SETTINGS, THEME: apply it, and keep it with the settings so the browser and the desktop app open in it. */
function pickTheme(t) {
  if (t !== "void" && t !== "neutral") return;
  applyTheme(t);
  saveUiPrefs({ theme: t });
}

async function toggleSubagents() {
  // v12.85 (UI review #9): the switch says what was asked for; the server's answer sets it back (applyLlamaStatus).
  const next = $("subagents-sw").checked;
  await post("/api/llama/tune", { subagents: next }).catch(oops);
  const st = await api("/api/llama/status");
  if (st.data) applyLlamaStatus(st.data);
  // The operator-requested notice, at the moment of switching ON: WHERE it
  // fires, what it costs, and that a restart applies the 2-slot layout.
  //
  // The trigger sentence leads: the setting is app-wide and its one trigger
  // (an oversized @ attachment) is easy to miss.
  //
  // Deliberately NOT written from the current mode. The statement is a fact
  // about the triggers rather than about the project on screen, so there is no
  // state to read and nothing that can go stale when the mode or the project
  // changes underneath it.
  if (next && llama.subagents) {
    $("subagents-note").textContent =
      "On. It fires on an oversized @ attachment, in any mode. Each digest is a full extra generation, so steps get slower. " +
      "If the engine is running, RESTART it so the two-slot layout (which keeps your conversation's cache safe during digests) applies. " +
      "On a small CTX, consider raising CTX or lowering MAX REPLY so digest calls have room.";
    $("subagents-note").classList.remove("hidden");
  } else {
    $("subagents-note").classList.add("hidden");
  }
}

function openLlamaSettings() {
  $("set-binary").value = llama.binary || "";
  $("set-models").value = llama.modelsDir || "";
  $("set-port").value = llama.port || "";
  {
    const s = llama.strata || {};
    $("set-strata-front").value = s.frontend || "";
    $("set-strata-engine").value = s.engine || "";
    $("set-strata-opts").value = s.options || "";
    // Off Linux the three boxes stay, greyed, under the reason, so what PROVIDER lists is explained in one place.
    for (const id of ["set-strata-front", "set-strata-engine", "set-strata-opts", "set-strata-front-browse", "set-strata-engine-browse"]) $(id).disabled = s.supported !== true;
    $("set-strata-note").textContent = s.supported !== true ? String(s.problem || "") : "";
  }
  {
    // Next version: vLLM's three, the same way.
    const v = llama.vllm || {};
    $("set-vllm-program").value = v.program || "";
    $("set-vllm-models").value = v.modelsDir || "";
    $("set-vllm-opts").value = v.options || "";
    for (const id of ["set-vllm-program", "set-vllm-models", "set-vllm-opts", "set-vllm-program-browse", "set-vllm-models-browse"]) $(id).disabled = v.supported !== true;
    $("set-vllm-note").textContent = v.supported !== true || !v.available ? String(v.problem || "") : "";
  }
  // Reset the class too: reopening the dialog after a refusal used to show the
  // new, harmless message still painted red.
  $("set-status").className = "hint";
  $("set-status").textContent = llama.available ? "" : "llama-server was not found automatically.";
  // Next version: KV QUANT is on the ENGINE panel, filled from the status (applyLlamaStatus).
  $("set-cachereuse").value = llama.cacheReuse ? "on" : "off";
  $("set-keepthinking").value = llama.keepThinking ? "on" : "off";
  paintSaverGates();
  // Always open on the PATHS view. Without this, a sheet closed while the
  // picker was up reopens in the picker, over a listing from last time.
  pbShow(false);
  $("llama-modal").classList.remove("hidden");
}
function closeLlamaSettings() { $("llama-modal").classList.add("hidden"); }
async function saveLlamaSettings() {
  // The tuning switches ride the same SAVE, through their own endpoint: one
  // button commits the whole sheet, and each value is sanitized server-side.
  // Next version: KV QUANT is not among them; it is saved the moment it is picked on the ENGINE panel.
  await post("/api/llama/tune", {
    cache_reuse: $("set-cachereuse").value === "on",
    keep_thinking: $("set-keepthinking").value === "on",
  }).catch(oops);
  const r = await post("/api/llama/settings", {
    binary: $("set-binary").value.trim(),
    models_dir: $("set-models").value.trim(),
    port: $("set-port").value.trim(),
    // Only where Strata runs: elsewhere the boxes are greyed and nothing of theirs is sent.
    ...(llama.strata && llama.strata.supported === true ? {
      strata_frontend: $("set-strata-front").value.trim(),
      strata_engine: $("set-strata-engine").value.trim(),
      strata_options: $("set-strata-opts").value.trim(),
    } : {}),
    // Next version: vLLM's, likewise only where it runs.
    ...(llama.vllm && llama.vllm.supported === true ? {
      vllm_program: $("set-vllm-program").value.trim(),
      vllm_models_dir: $("set-vllm-models").value.trim(),
      vllm_options: $("set-vllm-opts").value.trim(),
    } : {}),
  });
  if (r.data.error) {
    // As an ERROR, not a muted note. The sandbox refusal is several lines long
    // and tells you which file to edit; in grey it reads as a footnote.
    $("set-status").className = "hint err";
    $("set-status").textContent = r.data.error;
    return;
  }
  $("set-status").className = "hint";
  $("set-status").textContent = "";
  closeLlamaSettings();
  applyLlamaStatus(r.data.status);
  await loadModels();
}

/* ---------------------------- preview ---------------------------- */
function previewUrl(t, rel) {
  if (!t || !t.previewOrigin) return "";
  const clean = String(rel || "index.html").replace(/^\/+/, "");
  // The media plan's Wave 2: a .pdf opens in PROMPIT's own PDF viewer on the same port, never in the browser's.
  return t.previewOrigin + (/\.pdf$/i.test(clean) ? "/_pdfview/" : "/preview/") + encodeURIComponent(t.name) + "/" + clean.split("/").filter(Boolean).map(encodeURIComponent).join("/");
}
/** v12.74: PREVIEW at one file of the project: a picture clicked in the tree. False when the project has no preview port. */
function openPreviewAt(t, rel) {
  // Next version: a Markdown file is drawn by this page (prompit_ui_docs.js, mdDraw), so it needs no preview port.
  if (isMarkdownRel(rel)) { openMarkdownPreview(t, rel).catch(oops); return true; }
  const url = previewUrl(t, rel);
  if (!url) { prompitAlert("No preview port for this project yet. Try ↻ refresh, or restart PROMPIT if you have opened many projects."); return false; }
  previewShowFrame();
  $("addr").value = url; $("preview-frame").src = url;
  $("drawer").classList.add("open"); previewOpens++;
  inspShowContent();   // v12.85 (UI review #4)
  return true;
}
function openPreview() {
  const t = AT();
  if (t && isMarkdownRel(t.editorRel)) { openMarkdownPreview(t, t.editorRel).catch(oops); return; }
  const url = previewUrl(t, t && (t.editorRel || "index.html"));
  if (!url) { prompitAlert("No preview port for this project yet. Try ↻ refresh, or restart PROMPIT if you have opened many projects."); return; }
  previewShowFrame();
  $("addr").value = url; $("preview-frame").src = url;
  $("drawer").classList.add("open"); previewOpens++;
  inspShowContent();   // v12.85 (UI review #4)
}
/** Widen the preview to 80% of the screen and back. Remembered, because the
 *  size you want depends on your monitor, not on the moment. */
function togglePreviewWide() {
  const d = $("drawer");
  const wide = d.classList.toggle("wide");
  // v12.32: the button's two drawings follow #drawer.wide in the stylesheet; only its name changes here.
  $("drawer-wide").title = wide ? "Back to the normal width" : "Widen to 80% of the screen";
  saveUiPrefs({ preview_wide: wide });
}

function closePreview() { $("drawer").classList.remove("open"); previewShowFrame(); $("preview-frame").src = "about:blank"; }
/* Next version: a press outside the open preview closes it when the press ends, exactly as X does (closePreview, so the
 * page stops). Nothing here calls preventDefault or stopPropagation, so the press still does what it was aimed at.
 * A press inside the drawer, or inside a window, explainer, menu or toast above it (PREVIEW_PRESS_KEEPS), leaves it
 * open. So does a press whose click shows the preview again (each opener counts itself in previewOpens): the close
 * waits until that click has run and, when the click started a file open (openFile takes the press), until that open
 * has finished, whatever its end. A click made with the keyboard has no press, and a press inside the frame never
 * reaches this page; no listener is added to the frame. */
let previewOpens = 0;
/** The press outside that may close the preview. `opens`: previewOpens at the press. */
let previewPress = null;
const PREVIEW_PRESS_KEEPS = "#drawer, .modal, .pop, .pickmenu, .toast";
function previewPressSettle(p) {
  if (p.done) return;
  p.done = true;
  if (previewPress === p) previewPress = null;
  if (previewOpens === p.opens && $("drawer").classList.contains("open")) closePreview();
}
/** openFile's first act: the press whose click is running now, if any, waits for this file open to finish. */
function previewTakePress() {
  const p = previewPress;
  if (!p || !p.inClick || p.taken || p.done) return null;
  p.taken = true;
  return p;
}
document.addEventListener("pointerdown", (e) => {
  previewPress = null;
  if (e.button !== 0 || !(e.target instanceof Element) || !$("drawer").classList.contains("open")) return;
  if (e.target.closest(PREVIEW_PRESS_KEEPS)) return;
  previewPress = { opens: previewOpens, inClick: false, taken: false, done: false };
}, true);
// The press ends. A mouse's click is dispatched before a zero timer set here runs; a finger's or a pen's comes a moment
// later, as its own event (about 1 ms in Chrome), so for those the end waits up to PREVIEW_TAP_WAIT for it. With no click
// (a drag, a scrollbar, a cancelled touch) the timer closes it; a click that comes settles it itself, below.
const PREVIEW_TAP_WAIT = 300;
const previewPressEnd = (e) => {
  const p = previewPress;
  if (p) setTimeout(() => { if (!p.inClick) previewPressSettle(p); }, e.pointerType === "mouse" || e.type === "pointercancel" ? 0 : PREVIEW_TAP_WAIT);
};
document.addEventListener("pointerup", previewPressEnd, true);
document.addEventListener("pointercancel", previewPressEnd, true);
document.addEventListener("click", () => {
  const p = previewPress;
  if (!p || p.inClick || p.done) return;
  p.inClick = true;
  setTimeout(() => { if (!p.taken) previewPressSettle(p); }, 0);
}, true);
function reloadPreview() {
  const raw = $("addr").value.trim();
  // A Markdown page reloads by reading its file again; any other address typed over it goes to the frame as before.
  const t = AT();
  if (mdPreview.rel && t && t.name === mdPreview.project && raw === mdPreview.rel) { openMarkdownPreview(t, mdPreview.rel).catch(oops); return; }
  let u; try { u = new URL(raw, location.origin); } catch (e) { prompitAlert("Not a valid URL."); return; }
  if (u.protocol !== "http:" || (u.hostname !== "127.0.0.1" && u.hostname !== "localhost")) {
    prompitAlert("This panel only loads local pages:\n\n  http://127.0.0.1:<port>/...\n  http://localhost:<port>/...");
    return;
  }
  previewShowFrame();
  $("preview-frame").src = u.href;
}

/* Next version: a .md or .markdown file in the Preview. The frame is hidden and blank while the page draws the file
 * (mdDraw in prompit_ui_docs.js), and comes back for every other file. The text is read through the editor's own file
 * read, so its folder walls and its text cap apply and a refusal shows the editor's own words. No preview port, no
 * request to the preview server, nothing loaded from the file. */
const mdPreview = { rel: null, project: null, seq: 0 };
function isMarkdownRel(rel) { return /\.(md|markdown)$/i.test(String(rel || "")); }
/** The frame back, the drawn page gone; any read still in flight is dropped when it lands. */
function previewShowFrame() {
  mdPreview.rel = null; mdPreview.project = null; mdPreview.seq++;
  const md = $("preview-md");
  md.textContent = ""; md.hidden = true;
  $("preview-frame").hidden = false;
}
async function openMarkdownPreview(t, rel) {
  if (!t) return;
  const seq = ++mdPreview.seq;
  mdPreview.rel = rel; mdPreview.project = t.name;
  const fr = $("preview-frame"), md = $("preview-md");
  fr.src = "about:blank"; fr.hidden = true;
  md.hidden = false;
  $("addr").value = rel;
  $("drawer").classList.add("open"); previewOpens++;
  inspShowContent();
  const r = await api("/api/workspace/file", { method: "POST", body: JSON.stringify({ project: t.name, rel }) });
  if (seq !== mdPreview.seq) return;   // another file, another project, or the drawer closed meanwhile
  md.textContent = "";
  const d = r.data || {};
  if (d.error || d.binary || typeof d.content !== "string") {
    md.appendChild(mdEl("div", "mdv-note", d.error ? "⚠ " + d.error : "⚠ " + rel + " is not text, so it is not drawn."));
    return;
  }
  md.appendChild(mdDraw(d.content, { t, rel }));
  md.scrollTop = 0;
}

/* ---------------------------- folder browser ---------------------------- */
let dirPath = "", dirParent = null;
/** Next version: the names the window last listed in `dirPath` (folders and files), so "Make and open" never makes a name
 *  that is already there; and whether the path line has been typed in since that listing (`dirTyped`): while it has,
 *  neither button acts, because what they open is `dirPath`, the folder the server listed, never the typed text. */
let dirNames = [], dirTyped = false;
// No `mode` any more: the branch that read it went with the + OPEN button, and
// an argument nothing reads is a claim that something can vary when it cannot.
async function browseFolder() {
  // Next version: New folder in PROJECTS opens this window at once. "Make and open" is for that door and NEW PROP
  // (dirCanMake); a tower floor and DEPLOY pick an existing folder, as before.
  $("dir-make").classList.toggle("hidden", !dirCanMake());
  $("dir-make-name").value = "";
  $("dir-modal").classList.remove("hidden");
  await dirLoad(AT() ? AT().root : "");
}
// Closing the picker forgets who opened it (v11.70). ✕ used to leave a
// "butler" (or, now, a tower's "book:") destination behind, so the NEXT
// ordinary Browse from PROJECTS made a Prop out of the folder it picked.
function closeDir() { $("dir-modal").classList.add("hidden"); dirTyped = false; $("dir-make-name").value = ""; dirTarget = "project"; }
function dirUp() { if (dirParent !== null && dirParent !== undefined) dirLoad(dirParent).catch(oops); }
function dirFail(text) {
  // Errors go to the HINT line, which is always on screen. Writing them into
  // the list area meant that when the list was empty the message had nowhere
  // to render and the picker just looked blank.
  $("dir-hint").textContent = text;
  $("dir-hint").className = "hint err";
  $("dir-list").textContent = "";
  syncDirButtons();
}

/** Who opened the folder picker. "project" fills the OPEN boxes as it always
 *  did; "butler" makes a Prop out of the folder instead. Reset after every
 *  use, so a later Browse cannot inherit the wrong destination. */
let dirTarget = "project";
/** Next version: whether this opener may make a new folder here: PROJECTS' New folder and NEW PROP. */
function dirCanMake() { return dirTarget === "project" || dirTarget === "butler"; }
let dirSeq = 0;
async function dirLoad(path) {
  // Two overlapping loads used to interleave: the slower one appended its rows
  // under the faster one's and renamed the path box, so "Open this folder"
  // could create a project somewhere the operator never chose.
  const seq = ++dirSeq;
  const host = $("dir-list");
  // Next version: the path line shows where this load is going (a pasted path stays there if it fails, to be corrected),
  // and nothing can be opened until the server has listed it.
  dirPath = ""; dirParent = null; dirNames = []; dirTyped = false; $("dir-path").value = path || "";
  syncDirButtons();
  host.innerHTML = "";
  $("dir-hint").className = "hint";
  $("dir-hint").textContent = "loading " + (path || "drives") + "…";
  try {
    // A hung listing must not leave a silent empty box. Windows drive
    // enumeration in particular can stall on removable media.
    const slow = setTimeout(() => seq === dirSeq && dirFail("Still waiting on " + (path || "the drive list") + "… if this does not clear, that drive is not responding."), 4000);
    let r;
    try { r = await api("/api/fs/list?path=" + encodeURIComponent(path || "")); }
    finally { clearTimeout(slow); }
    if (seq !== dirSeq) return;                       // superseded — say nothing, touch nothing
    if (r.data.error) { dirFail(r.data.error + ": " + (path || "(drives)")); return; }
    dirPath = r.data.path || ""; dirParent = r.data.parent;
    dirNames = (r.data.entries || []).map((e) => String(e.name));
    if (!dirTyped) $("dir-path").value = dirPath || "(drives)";
    for (const e of r.data.entries || []) {
      const row = document.createElement("div");
      row.className = "dirrow " + (e.isDir ? "dir" : "file");
      const ic = document.createElement("span"); ic.textContent = e.isDir ? "▸" : "·";
      const nm = document.createElement("span"); nm.textContent = e.name;
      row.appendChild(ic); row.appendChild(nm);
      // One click opens it. Selecting on single click and only entering on
      // double meant a drive looked like it did nothing the first time you
      // clicked it. Where you ARE is what "Open this folder" takes, which is how
      // every other folder picker behaves.
      if (e.isDir) focusRow(row).onclick = () => dirLoad(e.path).catch(oops);
      host.appendChild(row);
    }
    syncDirControls();
    if (dirPath && !dirTyped && !$("dir-make-name").value.trim() && !(r.data.entries || []).some((e) => e.isDir)) {
      $("dir-hint").textContent = "This folder has no sub-folders. “Open this folder” opens it as it is.";
    }
  } catch (err) { if (seq === dirSeq) dirFail(String(err && err.message ? err.message : err)); }
}
function updateDirHint() {
  $("dir-hint").className = "hint";
  $("dir-hint").textContent = dirPath
    ? "Click a folder to go into it. “Open this folder” opens " + dirPath
    : "Pick a drive.";
}
/** Next version: a pasted path. Enter goes there (dirLoad, which the server answers); Escape puts back where the window
 *  is. Typing alone changes nothing that can be opened. */
function dirPathTyped() { dirTyped = true; syncDirControls(); }
function dirPathKey(e) {
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    const v = cleanPath($("dir-path").value);
    dirLoad(v === "(drives)" ? "" : v).catch(oops);
  } else if (e.key === "Escape" && dirTyped) {
    e.preventDefault();
    dirTyped = false;
    $("dir-path").value = dirPath || "(drives)";
    syncDirControls();
  }
}
/** Next version: the one folder name "Make and open" takes, or why not (null when it can be made). Refused: empty, a
 *  path separator, `.` and `..`, a colon (a drive or an NTFS stream), control characters, what Windows does not allow or
 *  silently changes (a trailing dot or space, < > " | ? *, a reserved device name, an 8.3 short name), and a name
 *  already listed here, in any case. The server's own checks on a new project folder still decide after these. */
function newFolderNameFault(name, names) {
  const n = String(name);
  if (!n.trim()) return "Type a name for the new folder.";
  if (n !== n.trim()) return "A folder name cannot start or end with a space.";
  if (n === "." || n === "..") return "“" + n + "” is not a folder name.";
  if (/[\\/]/.test(n)) return "One folder name only, without \\ or /.";
  if (n.includes(":")) return "A colon is a drive separator and an NTFS stream marker, never part of a folder name.";
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(n)) return "A folder name cannot hold a control character.";
  if (/[<>"|?*]/.test(n)) return "Windows does not allow < > \" | ? * in a folder name.";
  if (n.endsWith(".")) return "Windows drops a trailing dot, so the folder would not be the one you named.";
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(n)) return "That is a reserved Windows device name.";
  if (/^[^\\/]{1,6}~[0-9]+(\.[^.\\/]{0,3})?$/.test(n)) return "That is an 8.3 short name, which can stand for another folder.";
  if (n.length > 255) return "That name is too long.";
  const low = n.toLowerCase();
  if ((names || []).some((x) => String(x).toLowerCase() === low)) return "“" + n + "” is already here: click it in the list to go into it, then press Open this folder.";
  return null;
}
/** Next version: `<base>/<name>`, spelled with the separator `base` uses. Pure. */
function newFolderPath(base, name) {
  const win = /^[A-Za-z]:/.test(base) || base.startsWith("\\\\") || (base.includes("\\") && !base.includes("/"));
  return base.replace(/[\\/]+$/, "") + (win ? "\\" : "/") + name;
}
/** Next version: what the window's two buttons may do now. "Open this folder" waits while the path line is typed in;
 *  "Make and open" also needs a folder shown (not the drive list) and a name it can make. */
function syncDirButtons() {
  const name = $("dir-make-name").value;
  $("dir-use").disabled = dirTyped;
  $("dir-make-name").disabled = !dirPath;
  $("dir-make-btn").disabled = dirTyped || !dirPath || newFolderNameFault(name, dirNames) !== null;
}
function syncDirControls() {
  syncDirButtons();
  const hint = $("dir-hint");
  if (dirTyped) {
    hint.className = "hint";
    hint.textContent = "Press Enter to go to this path, or Escape to stay in " + (dirPath || "the drive list") + ".";
    return;
  }
  if (!dirPath) { if (!hint.classList.contains("err")) updateDirHint(); return; }   // a listing's error keeps its words
  const name = $("dir-make-name").value;
  if (!name || $("dir-make").classList.contains("hidden")) { updateDirHint(); return; }
  const fault = newFolderNameFault(name, dirNames);
  hint.className = fault ? "hint err" : "hint";
  hint.textContent = fault || (dirTarget === "butler"
    ? "“Make and open” makes " + newFolderPath(dirPath, name) + " for the new Prop"
    : "“Make and open” makes and opens " + newFolderPath(dirPath, name));
}
function updateDirMake() { syncDirControls(); }
/** Next version: makes `<the folder shown>/<name>` and opens it, through the same open as every other door (addProject,
 *  asked to create, so the server's own checks on a project folder decide). No question: the press is the decision, and
 *  the full path was in the hint as it was typed. For NEW PROP the folder is made by the same create (POST /api/projects,
 *  open_existing false) inside propFromFolder, which then goes on as a picked folder does: "Name this Prop". */
function makeFolder() {
  if (!dirCanMake() || dirTyped || !dirPath) return;
  const name = $("dir-make-name").value;
  const fault = newFolderNameFault(name, dirNames);
  if (fault) { $("dir-hint").className = "hint err"; $("dir-hint").textContent = fault; return; }
  const chosen = newFolderPath(dirPath, name);
  // Read once: closeDir() resets it.
  const target = dirTarget;
  closeDir();
  if (target === "butler") { propFromFolder(chosen, true).catch(oops); return; }
  addProject(false, chosen, name).catch(oops);
}
function useFolder() {
  if (dirTyped) return;   // the path line says somewhere the window has not gone: Enter first
  const chosen = dirPath;
  if (!chosen) { prompitAlert("Select a folder first."); return; }
  // Read once: closeDir() resets it, so every branch below decides on this.
  const target = dirTarget;
  // The DEPLOY panel borrows the picker (v11.17). Before the whole-drive
  // check on purpose: a USB stick's root is exactly where a key goes.
  if (target === "deploy-key" || target === "deploy-projects" || target === "deploy-keyfolder") {
    closeDir();
    if (target === "deploy-key") depMoveKey(chosen).catch(oops);
    else if (target === "deploy-keyfolder") depKeyFolder(chosen).catch(oops);
    else { depProjectsDir = chosen; loadDeploy().catch(oops); }
    return;
  }
  if (/^([A-Za-z]:[\\/]*|[\\/]+)$/.test(chosen)) { prompitAlert("A whole drive cannot be a project folder."); return; }
  const base = chosen.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "project";
  closeDir();
  if (target === "butler") {
    propFromFolder(chosen).catch(oops);
    return;
  }
  // A tower's BOOK A FLOOR (v11.70): the same open, then the folder goes on
  // that tower. The whole-drive refusal above applies to it as to any project.
  if (target.startsWith("book:")) {
    ppBookFolder(chosen, base, target.slice(5)).catch(oops);
    return;
  }
  // Choosing a folder IS the decision. Waiting for a second press made it three
  // clicks for one intention, and the second asked nothing the first had not
  // already answered. Next version: the folder opened is `chosen`, the one the window showed.
  addProject(true, chosen, base).catch(oops);
}

