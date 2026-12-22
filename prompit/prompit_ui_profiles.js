"use strict";
/* ---- engine profiles (v11.19) ----
 * The list rides the Prop status frame (`profiles`); the editor talks to
 * /api/profiles. Everything here is createElement/textContent: a profile's
 * name and model filename came off disk. */
let profEditing = null;   // the name being edited, or null for a new one

function fillProfilePicker() {
  const sel = $("when-profile");
  if (!sel) return;
  const keep = sel.value;
  // "" means: the Prop's default profile when it has one, else the engine
  // as loaded. The label says which, so "I forgot to pick one" has an
  // answer on the row itself.
  const b = propCurrent();
  const items = [{ value: "", text: b && b.profile ? "Prop default (" + b.profile + ")" : "as loaded" }];
  for (const p of profiles) {
    items.push({
      value: p.name,
      // v12.72: a Stable diffusion profile makes the images the task asks for. v12.73: the one is the built-in Pictures.
      // Next version: a text profile says which engine it runs on.
      text: p.name + (p.loaded ? " · loaded" : "") + (p.kind === "image" ? " · makes pictures" : p.kind === "video" ? " · makes videos" : " · " + profEngineWord(p)),
      title: p.kind === "image" ? "The image model (engine settings, IMAGE) · " + p.model + " · " + p.size
        // v12.85: the built-in Videos.
        : p.kind === "video" ? "The video model (engine settings, VDO) · " + (p.label || p.family) + " · " + p.model + " · " + p.size + " · " + p.seconds + " s"
        : profEngineWord(p) + " · " + p.model + " · ctx " + p.ctx + " · " + p.effort,
    });
  }
  // v12.75 (review g7 H11): rebuilt only when the options are not the ones it holds. A status frame arrives every few
  // seconds and drew this each time, which shuts a list the operator has open under the pointer. The options last drawn
  // are kept on the select itself.
  const sig = JSON.stringify(items);
  if (sel.__optSig !== sig) {
    sel.__optSig = sig;
    sel.textContent = "";
    for (const it of items) {
      const o = document.createElement("option");
      o.value = it.value; o.textContent = it.text;
      if (it.title) o.title = it.title;
      sel.appendChild(o);
    }
    if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
  }
  // The picker only shows once there is something to pick. With no profiles
  // the row is exactly what it was before this existed.
  const wrap = $("prof-wrap");
  if (wrap) wrap.classList.toggle("hidden", !profiles.length || $("mode").value !== "butler");
}

function renderProfiles() {
  const host = $("prof-list");
  if (!host || propViewNow !== "setup") return;
  host.textContent = "";
  // The Prop's default, chosen here once instead of on every task.
  {
    const b = propCurrent();
    const row = $("prof-default-row"), sel = $("prof-default");
    row.classList.toggle("hidden", !profiles.length || !b);
    if (b && profiles.length) {
      // v12.75 (review g7 H11): rebuilt only when its options change, as fillProfilePicker's is; the value follows the
      // Prop either way.
      const items = [{ value: "", text: "none (engine as loaded)" }];
      for (const p of profiles) items.push({ value: p.name, text: p.name + " · " + (p.kind === "image" ? "makes pictures (" + p.model + ")" : p.kind === "video" ? "makes videos (" + p.model + ")" : profEngineWord(p) + " · " + p.model) });
      const sig = JSON.stringify(items);
      if (sel.__optSig !== sig) {
        sel.__optSig = sig;
        sel.textContent = "";
        for (const it of items) {
          const o = document.createElement("option");
          o.value = it.value; o.textContent = it.text;
          sel.appendChild(o);
        }
      }
      if (sel.value !== (b.profile || "")) sel.value = b.profile || "";
      // v12.34: the plain words; whose Prop it is shows on its hover.
      $("prof-default-lbl").textContent = "Profile this Prop uses";
      $("prof-default-lbl").title = b.name;
    }
  }
  if (!profiles.length) {
    const e = document.createElement("div");
    e.className = "empty"; e.textContent = "No profiles yet. New makes one from the model list.";
    host.appendChild(e);
    return;
  }
  // v12.34: a card per profile: its name with Edit and Delete, then each fact on a labelled line (the
  // operator: the one-line badge was "crammed and incoherent").
  for (const p of profiles) {
    const row = document.createElement("div");
    row.className = "prof-card" + (p.loaded ? " prof-loaded" : "");
    const head = document.createElement("div");
    head.className = "prof-cardhead";
    const g = document.createElement("span");
    g.className = "prof-cardname";
    g.textContent = p.name;
    head.appendChild(g);
    if (p.loaded) {
      const on = document.createElement("span");
      on.className = "btl-src prof-inuse";
      on.textContent = "IN USE";
      on.title = "The engine is running this profile's model and settings now";
      head.appendChild(on);
    }
    const grow = document.createElement("span"); grow.className = "grow"; head.appendChild(grow);
    const acts = head;
    // v12.73: the built-in Pictures is IMAGE's in the engine settings: its card opens those, and has no Edit or Delete.
    // v12.85: the built-in Videos likewise, on VDO.
    if (p.kind === "image" || p.kind === "video") {
      const vid = p.kind === "video";
      const mk = document.createElement("button");
      mk.className = "btn sm icb"; mk.type = "button"; mk.appendChild(uiIcon("gear"));
      mk.title = vid ? "Open the engine settings on VDO, where the video model is set up" : "Open the engine settings on IMAGE, where the image model is set up";
      mk.setAttribute("aria-label", mk.title);
      mk.onclick = (e) => vid ? openEngineVideo(e) : openEngineImage(e);
      acts.appendChild(mk);
      row.appendChild(head);
      const facts = document.createElement("dl");
      facts.className = "prof-facts";
      for (const [k, v] of profFacts(p)) {
        const dt = sepText(document.createElement("dt"), k);
        const dd = sepText(document.createElement("dd"), v);
        facts.appendChild(dt); facts.appendChild(dd);
      }
      row.appendChild(facts);
      host.appendChild(row);
      continue;
    }
    const ed = uiIconButton("btn sm icb", "pencil", "Edit this profile");
    ed.onclick = () => { profEdit(p.name).catch(oops); };
    acts.appendChild(ed);
    const x = document.createElement("button");
    x.className = "btl-x"; x.textContent = "×"; x.title = "Delete this profile";
    // v12.75 (review g7 G1b): was an async arrow with no catch on the click; the whole chain is caught now.
    x.onclick = () => {
      prompitConfirm("Delete profile " + p.name + "?",
        "Tasks and schedules that name it will be refused when their turn comes, not run on another engine.", "Delete", true).then((ok) => {
        if (!ok) return;
        return post("/api/profiles/drop", { name: p.name }).then(loadProfiles);
      }).catch(oops);
    };
    acts.appendChild(x);
    row.appendChild(head);
    const facts = document.createElement("dl");
    facts.className = "prof-facts";
    for (const [k, v] of profFacts(p)) {
      const dt = sepText(document.createElement("dt"), k);
      const dd = sepText(document.createElement("dd"), v);
      facts.appendChild(dt); facts.appendChild(dd);
    }
    row.appendChild(facts);
    host.appendChild(row);
  }
}

/** A profile's facts as labelled lines (v12.34): the model, its context and thinking, and what each task may
 *  use. v12.58: the step as stored, one of five; HIGH and XHIGH are two steps, so v12.55's renaming of the
 *  loaded profile's top step is gone. A value that holds a file or model name is a parts array (sepText), so only
 *  PROMPIT's separators are green and a dot inside the name stays plain. */
function profFacts(p) {
  // v12.72: a Stable diffusion profile's own facts. v12.73: the built-in Pictures, from IMAGE in the engine settings.
  if (p.kind === "image") {
    const per = Number(p.per_task) || 0;
    return [
      ["Makes pictures", ["Stable diffusion", p.model]],
      ["Encoder · VAE", [p.encoder, p.vae]],
      ["Each picture", p.size + " · " + p.steps + " steps"],
      ["Each task", per + " picture" + (per === 1 ? "" : "s") + " · " + (p.keep_chat ? "the text model stays loaded" : "the text model is unloaded while it draws")],
      ["Set up", "in the engine settings, under IMAGE"],
      ...(Array.isArray(p.missing) && p.missing.length ? [["MISSING", [p.missing.join(", "), "not in the models folder"]]] : []),
    ];
  }
  // v12.85: the built-in Videos, from VDO in the engine settings.
  if (p.kind === "video") {
    const per = Number(p.per_task) || 0;
    return [
      ["Makes videos", [p.label || p.family, p.model]],
      ["Encoder · VAE", [p.encoder, p.vae]],
      ["Each video", p.size + " · " + p.seconds + " s" + (p.fps ? " at " + p.fps + " fps" : "") + " · " + p.steps + " steps"],
      ["Each task", per + " video" + (per === 1 ? "" : "s") + " · the text model is unloaded while it is made"],
      ["Set up", "in the engine settings, under VDO"],
      ...(Array.isArray(p.missing) && p.missing.length ? [["MISSING", [p.missing.join(", "), "not in the models folder"]]] : []),
    ];
  }
  const think = { none: "off", low: "low", medium: "medium", high: "high", xhigh: "xhigh" }[p.effort] || String(p.effort || "as the model");
  const tok = Number(p.tokens) || 0;
  const tokens = tok >= 1048576 ? (Math.round(tok / 104857.6) / 10) + "M" : Math.round(tok / 1024) + "K";
  // Next version: a vLLM profile has its two parsers where llama.cpp's has DECODING, and every card says its engine.
  const vllm = p.engine_kind === "vllm";
  return [
    ["Model", [p.model, ...(p.vision && !vllm ? ["sees images"] : [])]],
    ["Context · Thinking", (Number(p.ctx) || 0).toLocaleString("en-US") + " tokens · thinking " + think],
    ["Each task may use", p.minutes + " min · " + p.cycles + " cycles · " + tokens + " tokens"],
    vllm ? ["Parsers", ["tools " + String((p.parsers && p.parsers.tool) || "none"), "thinking " + String((p.parsers && p.parsers.reasoning) || "none")]]
      : ["Decoding", profDecodingText(p)],
    ["Engine", profEngineWord(p)],
    ...(p.engine_kind === "strata" ? [["Parallel slots", Number(p.strata_batch) >= 2 ? [String(p.strata_batch), ...(p.strata_batch_mtp ? ["batch MTP"] : [])] : "Off (1)"]] : []),
  ];
}

/** Next version: the engine a text profile runs on, in PROVIDER's words (ENGINE_WORD). */
function profEngineWord(p) {
  return p.engine_kind === "vllm" ? "vLLM" : p.engine_kind === "strata" ? "Pro-Strata" : "llama.cpp";
}

/** v12.69 (U4): a profile's DECODING in the ENGINE panel's words, and the file it drafts with when it takes one.
 *  As parts (sepText), so a dot in the file's name stays plain. */
function profDecodingText(p) {
  const name = { plain: "Plain", ngram: "ngram-mod", mtp: "MTP", draft: "Draft model" }[p.decoding] || "Plain";
  return [name, ...(p.draft && (p.decoding === "mtp" || p.decoding === "draft") ? [p.draft] : [])];
}

async function setPropDefaultProfile() {
  const b = propCurrent();
  if (!b) return;
  const r = await post("/api/butler/rename", { project: b.project, name: b.name, profile: $("prof-default").value }).catch(() => null);
  if (!r || !r.ok) { prompitAlert((r && r.data && r.data.error) || "could not set the default profile"); return; }
  await refreshProps();
  fillProfilePicker();
}

async function loadProfiles() {
  const r = await api("/api/profiles").catch(() => null);
  if (r && r.data && Array.isArray(r.data.profiles)) {
    // v12.72: a Stable diffusion profile has no engine, sampling or budget, so it is read by its own fields. v12.73: the
    // one there is, the built-in Pictures.
    profiles = r.data.profiles.map((p) => p.kind === "image" ? {
      name: p.name, kind: "image", model: p.image.gen, encoder: p.image.encoder, vae: p.image.vae, size: p.image.size,
      steps: p.image.steps, keep_chat: !!p.image.keepChat, per_task: p.image.perTask, loaded: false, builtin: true,
      missing: Array.isArray(p.missing) ? p.missing : [], full: p,
    } : p.kind === "video" ? {
      // v12.85: the built-in Videos, read by its own fields as Pictures is.
      name: p.name, kind: "video", family: p.video.family, label: p.label || p.video.family, model: p.video.gen, encoder: p.video.encoder,
      vae: p.video.vae, size: p.video.size, seconds: p.video.seconds, fps: p.video.fps, steps: p.video.steps, per_task: p.video.perTask, loaded: false,
      builtin: true, missing: Array.isArray(p.missing) ? p.missing : [], full: p,
    } : ({
      name: p.name, model: p.engine.model, ctx: p.engine.ctx, effort: p.sampling.reasoning_effort,
      minutes: p.budget.minutes, cycles: p.budget.cycles, tokens: p.budget.tokens, loaded: !!p.loaded,
      vision: !!p.engine.mmproj, decoding: p.engine.decoding, draft: p.engine.draft || "",
      engine_kind: p.engine.engine === "vllm" ? "vllm" : p.engine.engine === "strata" ? "strata" : "llama", parsers: p.engine.parsers || null,
      ...(p.engine.engine === "strata" ? {
        strata_batch: p.engine.strataSet && p.engine.strataSet.tune && typeof p.engine.strataSet.tune.batch === "number" && p.engine.strataSet.tune.batch >= 2 ? p.engine.strataSet.tune.batch : 0,
        strata_batch_mtp: !!(p.engine.strataSet && p.engine.strataSet.tune && p.engine.strataSet.tune.batchMtp === true),
      } : {}),
      full: p,
    }));
    fillProfilePicker();
    renderProfiles();
  }
}

let profModelList = [];   // the last model list, for the VISION options
let profMtp = { heads: [], build: null, dflash: [] };   // v12.69 (U4): from the same list, as mtpInfo is for the ENGINE panel
/** The VISION options for the model picked: the mmproj files beside it, the
 *  way the ENGINE sheet offers them (visionChoices, v12.7: fits first, each
 *  saying whether it fits). "off" when none exists. */
function profVisionOptions(want) {
  const sel = $("prof-vision");
  const m = profModelList.find((x) => x.name === $("prof-model").value);
  const all = (m && m.mmprojs) || [];
  sel.textContent = "";
  for (const c of visionChoices(m, want || null)) {
    const o = document.createElement("option");
    o.value = c.value; o.textContent = c.label; o.selected = c.selected;
    sel.appendChild(o);
  }
  sel.disabled = !all.length;
}

/** Next version: picking a vision file in a profile turns that profile's SHOW RENDERS on, kept by Save profile as every
 *  field is. Only a pick: profVisionOptions and opening a profile fill #prof-vision without a change event. */
function profVisionPicked() {
  if ($("prof-vision").value) $("prof-renderview").value = "1";
}

/** Next version: vLLM's side of the listing, for a vLLM profile: its model folders (never a GGUF), what an empty list
 *  says, and its parser names, as the ENGINE panel reads them. */
let profVllm = { models: [], empty: "", tool_parsers: [], reasoning_parsers: [] };
async function profModels(want) {
  const sel = $("prof-model");
  sel.textContent = "";
  const r = await api("/api/llama/models").catch(() => null);
  const v = r && r.data && r.data.vllm && typeof r.data.vllm === "object" ? r.data.vllm : {};
  profVllm = {
    models: Array.isArray(v.models) ? v.models.filter((x) => typeof x === "string") : [], empty: String(v.empty || ""),
    tool_parsers: Array.isArray(v.tool_parsers) ? v.tool_parsers : [], reasoning_parsers: Array.isArray(v.reasoning_parsers) ? v.reasoning_parsers : [],
  };
  if ($("prof-engine").value === "vllm") { profVllmModels(want); return; }
  const list = (r && r.data && r.data.models) || [];
  profModelList = list;
  profMtp = { heads: r && r.data && Array.isArray(r.data.mtp_heads) ? r.data.mtp_heads : [], build: r && r.data && typeof r.data.mtp_build === "boolean" ? r.data.mtp_build : null,
    // DFlash: the drafters, left out of the model list and offered for Draft model, as on the ENGINE panel.
    dflash: r && r.data && Array.isArray(r.data.dflash_drafters) ? r.data.dflash_drafters.filter((x) => typeof x === "string") : [] };
  if (!list.length) {
    const o = document.createElement("option"); o.value = "";
    o.textContent = want ? want + " · MISSING from the models folder" : "no .gguf files in the models folder";
    sel.appendChild(o);
    return;
  }
  for (const m of list) {
    const o = document.createElement("option");
    o.value = m.name;
    const v = m.verdict ? (m.verdict.fit === "full" ? " · fits" : m.verdict.fit === "partial" ? " · ~partial GPU" : " · ~won't fit in VRAM") : "";
    o.textContent = m.name + v;
    if (m.verdict) o.title = m.verdict.detail;
    if (m.name === want) o.selected = true;
    sel.appendChild(o);
  }
  // A profile whose file has gone must SAY so, not quietly show the first
  // file in the folder: saving it then would rewrite the profile to a model
  // nobody chose. The option is unselectable on purpose; pick a real one.
  if (want && !list.some((m) => m.name === want)) {
    const o = document.createElement("option");
    o.value = ""; o.textContent = want + " · MISSING from the models folder"; o.selected = true;
    sel.insertBefore(o, sel.firstChild);
  }
}

/** Next version: a vLLM profile's MODEL list: vLLM's model folders by name, as the ENGINE panel lists them under vLLM. A
 *  folder that has gone says so and stays picked-but-unsaveable, as a missing GGUF does. */
function profVllmModels(want) {
  const sel = $("prof-model");
  sel.textContent = "";
  profModelList = [];
  const names = profVllm.models;
  if (!names.length) {
    const o = document.createElement("option"); o.value = "";
    o.textContent = want ? want + " · MISSING from vLLM's models folder" : (profVllm.empty || "no model folder vLLM can load");
    sel.appendChild(o);
    return;
  }
  for (const n of names) {
    const o = document.createElement("option");
    o.value = n; o.textContent = n; o.selected = n === want;
    sel.appendChild(o);
  }
  if (want && !names.includes(want)) {
    const o = document.createElement("option");
    o.value = ""; o.textContent = want + " · MISSING from vLLM's models folder"; o.selected = true;
    sel.insertBefore(o, sel.firstChild);
  }
}

/** Next version: the two parser picks for a vLLM profile, "none" first, then vLLM's own names. `want` is the pair to show. */
function profFillParsers(want) {
  for (const pk of [{ id: "prof-tool", list: profVllm.tool_parsers, v: want.tool }, { id: "prof-reasoning", list: profVllm.reasoning_parsers, v: want.reasoning }]) {
    const sel = $(pk.id);
    sel.textContent = "";
    const names = ["none"].concat(pk.list.filter((x) => typeof x === "string" && x !== "none"));
    for (const n of names) {
      const o = document.createElement("option");
      o.value = n; o.textContent = n; o.selected = n === pk.v;
      sel.appendChild(o);
    }
    if (!names.includes(pk.v)) sel.value = "none";
  }
}

/** Next version: the editor under the engine picked. vLLM greyed with the reason where it does not run or is not set up;
 *  under vLLM the PARSERS row shows and GPU LAYERS, FLASH-ATTN, VISION, DECODING (and its file) and MMAP are hidden, as
 *  the ENGINE panel leaves them for vLLM. Part D: Pro-Strata greyed with the reason where PROVIDER greys it; under it
 *  GPU LAYERS, FLASH-ATTN and MMAP are hidden (not on its launch line) and its KV QUANT and four settings show. */
function profPaintEngine() {
  const v = $("prof-engine").querySelector('option[value="vllm"]');
  const s = llama.vllm || {};
  const off = s.supported !== true || s.available !== true;
  v.disabled = off;
  v.title = off ? String(s.problem || "vLLM does not run on this system, or is not set up under Engine paths.") : "";
  const so = $("prof-engine").querySelector('option[value="strata"]');
  const ss = llama.strata || {};
  so.disabled = ss.supported !== true;
  so.title = so.disabled ? String(ss.problem || "Pro-Strata does not run on this system.") : "";
  const vllm = $("prof-engine").value === "vllm", strata = $("prof-engine").value === "strata";
  for (const id of ["prof-vision-row", "prof-decoding-row"]) $(id).classList.toggle("hidden", vllm);
  for (const id of ["prof-ngl-row", "prof-fa-row", "prof-load-row"]) $(id).classList.toggle("hidden", vllm || strata);
  for (const id of PROF_STRATA_CELLS) $(id + "-cell").classList.toggle("hidden", !strata);
  $("prof-parsers-row").classList.toggle("hidden", !vllm);
}

/** Part D: a Pro-Strata profile's own cells: KV QUANT, then the ENGINE panel's Pro-Strata settings. */
const PROF_STRATA_CELLS = ["prof-kv", "prof-sbias", "prof-sskip", "prof-sres", "prof-sram", "prof-sbatch", "prof-sbatchmtp"];
/** Part D: fill them: a Pro-Strata profile's own values, else the ENGINE panel's as they stand (a new profile starts from
 *  the panel, as every other field does). A value not in a menu is added, as the panel adds it (paintTuneSelect). */
function profFillStrata(set) {
  const own = set && typeof set === "object";
  const panel = llama.strata && llama.strata.tune && typeof llama.strata.tune === "object" ? llama.strata.tune : {};
  const tune = own && set.tune && typeof set.tune === "object" ? set.tune : own ? {} : panel;
  const kv = own ? set.kv : llama.kvQuant;
  $("prof-kv").value = ["f16", "q8_0", "q4_0", "q8_0/q4_0"].includes(kv) ? kv : "f16";
  for (const [id, k, unit] of [["prof-sbias", "bias", ""], ["prof-sskip", "skip", ""], ["prof-sres", "reserve", " MiB"], ["prof-sram", "ram", " GiB"]]) {
    const sel = $(id), v = tune[k];
    if (!sel) continue;
    const want = typeof v === "number" && Number.isFinite(v) ? String(v) : "auto";
    if (![...sel.options].some((o) => o.value === want)) {
      const o = document.createElement("option");
      o.value = want; o.textContent = want + unit;
      sel.appendChild(o);
    }
    sel.value = want;
  }
  const bsel = $("prof-sbatch");
  if (bsel) {
    const wantBatch = typeof tune.batch === "number" && Number.isFinite(tune.batch) && tune.batch >= 2 ? String(tune.batch) : "0";
    if (![...bsel.options].some((o) => o.value === wantBatch)) {
      const o = document.createElement("option");
      o.value = wantBatch; o.textContent = wantBatch;
      bsel.appendChild(o);
    }
    bsel.value = wantBatch;
  }
  const mtp = $("prof-sbatchmtp");
  if (mtp) mtp.value = tune.batchMtp === true ? "on" : "off";
}
/** Part D: the Pro-Strata settings as saved: null for auto, 0/2..N for batch, and true/null for batchMtp. */
function profStrataTune() {
  const v = (id) => { const el = $(id); return !el || el.value === "auto" ? null : Number(el.value); };
  const bsel = $("prof-sbatch");
  const bn = bsel ? Number(bsel.value) : 0;
  const mtp = $("prof-sbatchmtp");
  return {
    skip: v("prof-sskip"),
    bias: v("prof-sbias"),
    reserve: v("prof-sres"),
    ram: v("prof-sram"),
    batch: Number.isInteger(bn) && bn >= 2 ? bn : 0,
    batchMtp: mtp && mtp.value === "on" ? true : null,
  };
}

/** Next version: the engine picked in the editor: its model list and rows. Back on the engine the profile was opened with,
 *  its own model is picked again (MISSING if it has gone); on the other engine nothing is carried over, as a GGUF file is
 *  never a vLLM model folder, nor the reverse. */
let profOpened = { engine: "llama", model: "" };
async function onProfEngine() {
  profPaintEngine();
  await profModels($("prof-engine").value === profOpened.engine ? profOpened.model : "");
  if ($("prof-engine").value === "vllm") profFillParsers({ tool: $("prof-tool").value || "none", reasoning: $("prof-reasoning").value || "none" });
  else { profVisionOptions(""); profPaintDecoding(); }
  profPaintEffort();
}

/** Next version: THINKING in the editor, for a profile on the model that is loaded now, whose levels llama.cpp lists
 *  (the server's effortSteps): a step the model lacks is hidden, and when it is the profile's own it stays, saying what it
 *  is sent as. Any other profile, or no list: all five, as before. The stored value is never changed. Text only. */
const PROF_EFFORT_LABELS = { none: "off", low: "low", medium: "medium", high: "high", xhigh: "xhigh" };
function profPaintEffort() {
  const sel = $("prof-effort");
  if (!sel) return;
  const steps = llama.running && llama.effortSteps && typeof llama.effortSteps === "object" && llama.opts
    && provKind($("prof-engine").value) === (llama.engine || "llama") && $("prof-model").value === llama.opts.model ? llama.effortSteps : null;
  for (const o of sel.options) {
    const st = steps && Object.prototype.hasOwnProperty.call(steps, o.value) ? steps[o.value] : null;
    const lacks = !!st && st.shown === false;
    o.hidden = lacks && o.value !== sel.value;
    const to = lacks ? effortWordName(st.word).toLowerCase() : "";
    o.textContent = (PROF_EFFORT_LABELS[o.value] || o.value) + (to ? " → sent as " + to : "");
  }
}
// The model picked in the editor decides it, so a change of model draws it again.
document.addEventListener("change", (e) => { if (e.target && e.target.id === "prof-model") profPaintEffort(); });

async function profEdit(name) {
  profEditing = name;
  const form = $("prof-form");
  form.classList.remove("hidden");
  // The status frame carries a SLIM profile (name, model, a few figures);
  // editing needs the whole record, so it is fetched first. Without this the
  // form opened on the defaults and a save would have silently rewritten
  // the profile to them.
  if (name) await loadProfiles();
  // Start from the ENGINE panel's current dial-in for a new profile, so the
  // usual case is "name it and save" rather than retyping every number.
  const cur = name ? (profiles.find((p) => p.name === name) || {}).full : null;
  if (name && !cur) { prompitAlert("That profile is gone."); form.classList.add("hidden"); return; }
  // v12.73: the editor makes text profiles only (llama.cpp, or next version vLLM); the image model is IMAGE's in the engine settings.
  if (cur && cur.kind === "image") { form.classList.add("hidden"); profEditing = null; openEngineImage(); return; }
  // v12.85: nor the video model, which is VDO's.
  if (cur && cur.kind === "video") { form.classList.add("hidden"); profEditing = null; openEngineVideo(); return; }
  const lc = cur || null;
  const eng = lc ? lc.engine : (llama.opts || {});
  const smp = lc ? lc.sampling : {};
  const bud = lc ? lc.budget : {};
  $("prof-name").value = name || "";
  setSliderTokens("prof-ctx", eng.ctx || 32768);
  $("prof-ngl").value = String(Math.min(99, eng.ngl === undefined ? 99 : eng.ngl));
  $("prof-fa").checked = eng.flashAttn === undefined ? true : !!eng.flashAttn;
  $("prof-effort").value = smp.reasoning_effort || $("think").value || "xhigh";
  $("prof-temp").value = smp.temperature !== undefined ? smp.temperature : ($("temp").value || 0.3);
  $("prof-topp").value = smp.top_p !== undefined ? smp.top_p : ($("topp").value || 0.95);
  $("prof-topk").value = smp.top_k !== undefined ? smp.top_k : ($("topk").value || 20);
  $("prof-presence").value = smp.presence_penalty !== undefined ? smp.presence_penalty : ($("presence").value || 0);
  $("prof-dry").value = smp.dry_multiplier !== undefined ? smp.dry_multiplier : ($("dry").value || 0);
  $("prof-reserve").value = String(smp.write_reserve !== undefined ? smp.write_reserve : (parseInt($("reserve").value, 10) || 0));
  $("prof-plancap").value = String(smp.plan_think_cap !== undefined ? smp.plan_think_cap : (parseInt($("plancap").value, 10) || 0));
  $("prof-renderview").value = (smp.auto_view_render !== undefined ? smp.auto_view_render : $("renderview").value === "1") ? "1" : "0";
  // Next version, CRITICAL PASSES: `??`, never `||`, so a profile's 0 stays 0.
  $("prof-critpass").value = String(smp.critical_passes ?? $("critpass").value);
  $("prof-min").value = bud.minutes || 360;
  $("prof-cyc").value = bud.cycles || 50;
  $("prof-tok").value = bud.tokens ? Math.round(bud.tokens / 1048576) : 10;
  $("prof-hand").value = bud.handoff ? Math.round(bud.handoff / 1024) : 40;
  $("prof-auto").checked = bud.auto === undefined ? true : !!bud.auto;
  $("prof-fit").textContent = "";
  // Next version: an edited profile on its own engine; a new one on the engine the ENGINE panel runs (Part D: Pro-Strata
  // too). Painted before the model list, which follows it.
  const kindNow = provKind($("provider") ? $("provider").value : "");
  $("prof-engine").value = provKind(lc ? lc.engine.engine : kindNow);
  profFillStrata(lc ? lc.engine.strataSet : null);
  profOpened = { engine: $("prof-engine").value, model: eng.model || "" };
  profPaintEngine();
  // Programmatic writes fire no input event, so the paint is explicit here:
  // the value cells, the fills, the stepper ends, and the auto estimate.
  onProfNgl();
  await onProfCtx();
  await profModels(eng.model || "");
  // A new vLLM profile takes the ENGINE panel's parser picks; an edited one its own.
  profFillParsers(lc && lc.engine.parsers ? lc.engine.parsers
    : { tool: ($("vllm-tool") && $("vllm-tool").value) || "none", reasoning: ($("vllm-reasoning") && $("vllm-reasoning").value) || "none" });
  profVisionOptions(eng.mmproj || "");
  $("prof-decoding").value = ["plain", "ngram", "mtp", "draft"].includes(eng.decoding) ? eng.decoding : "plain";
  // v12.75: the profile's own load mode; a new profile starts on auto, never on what the ENGINE panel has now.
  $("prof-load").value = lc && ["auto", "none", "mmap", "dio"].includes(lc.engine.load) ? lc.engine.load : "auto";
  profStored = { decoding: $("prof-decoding").value, draft: eng.draft || "" };
  profPaintDecoding(eng.draft || "");
  profPaintEffort();
  $("prof-name").focus();
}

/** v12.69 (U4): the profile's DECODING, drawn as the ENGINE panel's is (paintDecoding, fillDraft). The file picker shows
 *  for Draft model, and for MTP on a model without its own MTP layer; for Draft model it lists the models, for MTP the
 *  head files. The file the profile was opened with, under the decoding it was opened with, stays picked when it has
 *  gone and says so, as a missing model does: saving the profile must not quietly change it. Any other pick that is not
 *  in the list (a head file after a switch to Draft model) is dropped, as the ENGINE panel drops it. `want` is the file
 *  to keep; without it, the one picked now. */
let profStored = { decoding: "", draft: "" };
function profPaintDecoding(want) {
  const dec = $("prof-decoding").value, ds = $("prof-draft");
  const mtp = dec === "mtp";
  const keep = want !== undefined ? want : ds.value;
  // v12.115: for MTP, the heads that may go with the chosen model (the listing's per-model mtp_heads), else every head.
  const cur = profModelList.find((x) => x.name === $("prof-model").value);
  const names = mtp ? (cur && Array.isArray(cur.mtp_heads) ? cur.mtp_heads.filter((x) => typeof x === "string") : profMtp.heads)
    : profModelList.map((m) => m.name).concat(profMtp.dflash || []);
  ds.textContent = "";
  const none = document.createElement("option");
  none.value = ""; none.textContent = !mtp ? "pick a draft model…" : names.length ? "pick an MTP head file…" : "no MTP head file found";
  ds.appendChild(none);
  for (const n of names) {
    const o = document.createElement("option");
    o.value = n; o.textContent = n; o.selected = n === keep;
    ds.appendChild(o);
  }
  if (keep && !names.includes(keep) && dec === profStored.decoding && keep === profStored.draft) {
    const o = document.createElement("option");
    o.value = keep; o.textContent = keep + (mtp && profMtp.heads.includes(keep) ? " · not made for this model" : " · MISSING from the models folder"); o.selected = true;
    ds.appendChild(o);
  }
  const m = profModelList.find((x) => x.name === $("prof-model").value);
  const own = m && typeof m.mtp_own === "boolean" ? m.mtp_own : null;
  ds.classList.toggle("hidden", !(dec === "draft" || (mtp && own !== true && profMtp.build !== false)));
  ds.title = mtp ? "The MTP head file for this model: use the one made for it" : "The small model that drafts tokens, costs VRAM";
}
/** The file a profile saves: the pick while the picker shows, else none (""; null would take the loaded engine's). */
function profDraftValue() { return $("prof-draft").classList.contains("hidden") ? "" : $("prof-draft").value; }

/** CTX moved (drag, stepper or restore): paint it and refresh the estimate. */
async function onProfCtx() {
  const el = $("prof-ctx");
  $("prof-ctx-val").textContent = sliderTokens(el);
  sliderFill(el);
  paintStepper(el);
  await profAutoEstimate();
}

function onProfNgl() {
  $("prof-ngl-val").textContent = $("prof-ngl").value;
  sliderFill("prof-ngl");
}

/** handoff auto: PROMPIT's estimate for THIS profile's context, from the
 *  server's own formula (one formula, one place). The field is read-only
 *  while auto is on, and the stored figure is ignored at run time under auto
 *  anyway, so what is shown is what will happen. Unticking leaves the
 *  estimate in the box as the starting point. */
let profEstimateSeq = 0;
async function profAutoEstimate() {
  const auto = $("prof-auto").checked;
  const box = $("prof-hand");
  box.readOnly = auto;
  box.style.opacity = auto ? "0.7" : "";
  if (!auto) return;
  const seq = ++profEstimateSeq;
  const ctx = sliderTokens("prof-ctx");
  const r = await api("/api/loop/handoff-auto?ctx=" + ctx).catch(() => null);
  // A slower reply for an older CTX must not overwrite a newer one.
  if (seq !== profEstimateSeq || !$("prof-auto").checked) return;
  if (r && r.data && r.data.tokens > 0) box.value = Math.round(r.data.tokens / 1024);
}

function onProfAuto() { profAutoEstimate().catch(() => {}); }

function profCancel() {
  profEditing = null;
  $("prof-form").classList.add("hidden");
}

async function profSave() {
  const body = {
    name: $("prof-name").value.trim(),
    rename: profEditing || undefined,
    engine: {
      model: $("prof-model").value,
      ctx: sliderTokens("prof-ctx"), ngl: Number($("prof-ngl").value),
      flashAttn: $("prof-fa").checked,
      mmproj: $("prof-vision").value || null,
      // Threads follow the ENGINE panel's current dial-in: a machine fact, not a per-task choice.
      threads: llama.opts ? llama.opts.threads : undefined,
      // v12.75: the load mode is the profile's own (MMAP in the form). It was copied from the ENGINE panel at save
      // time, so a profile saved while the panel said mmap put the engine back on mmap at every task.
      load: $("prof-load").value,
      // v12.69 (U4): DECODING is the profile's own, and so is its file, sent even when it is none.
      decoding: $("prof-decoding").value,
      draft: profDraftValue(),
      // Next version: the engine it runs on; a vLLM profile with its two parsers, no vision file and no draft.
      ...($("prof-engine").value === "vllm" ? { engine: "vllm", mmproj: null, draft: "", parsers: { tool: $("prof-tool").value || "none", reasoning: $("prof-reasoning").value || "none" } } : {}),
      // Part D: a Pro-Strata profile with its own KV QUANT and four settings.
      ...($("prof-engine").value === "strata" ? { engine: "strata", strataSet: { kv: $("prof-kv").value, tune: profStrataTune() } } : {}),
    },
    sampling: {
      temperature: Number($("prof-temp").value), top_p: Number($("prof-topp").value),
      top_k: Number($("prof-topk").value), reasoning_effort: $("prof-effort").value,
      presence_penalty: Number($("prof-presence").value) || 0, dry_multiplier: Number($("prof-dry").value) || 0,
      write_reserve: parseInt($("prof-reserve").value, 10) || 0,
      plan_think_cap: parseInt($("prof-plancap").value, 10) || 0,
      auto_view_render: $("prof-renderview").value === "1",
      critical_passes: parseInt($("prof-critpass").value, 10),
    },
    budget: {
      minutes: Number($("prof-min").value), cycles: Number($("prof-cyc").value),
      tokens: Number($("prof-tok").value) * 1048576, handoff: Number($("prof-hand").value) * 1024,
      auto: $("prof-auto").checked,
    },
  };
  if (!body.name) { prompitAlert("Give the profile a name."); return; }
  if (!body.engine.model) { prompitAlert(body.engine.engine === "vllm" ? "Pick a model folder." : "Pick a model file."); return; }
  const r = await post("/api/profiles/save", body).catch(() => null);
  if (!r || !r.ok) { prompitAlert((r && r.data && r.data.error) || "could not save that profile"); return; }
  profCancel();
  await loadProfiles();
}

/* ---- IMAGE, the engine settings' second type (v12.73) ----
 * TYPE [TEXT][IMAGE] above everything in the engine settings (the operator, 26 October 2026). IMAGE holds the image
 * model's settings, each saved as it changes: the three files (each picker lists only its own kind, by the file's own
 * header), the size and the rest, sd-cli's path, and the tick "Pump and Prop may make pictures". Setting the image model
 * up is the yes; the tick turns it off. Only which settings show changes: the text model stays loaded. Replaces the
 * IMAGE window and SETTINGS, IMAGES (v12.72). Everything here is textContent. */
let engType = "text";
let imgJob = null;          // the last IMAGE_STATUS payload: the image being made now, or null
let imgShown = null;        // the last /api/image/status answer painted
let imgTick = 0;            // the one-second repaint while an image is being made and IMAGE shows

/** TEXT, IMAGE, VIDEO (v12.85), AUDIO, DCN (v12.76) or EMB: which settings the engine panel shows. */
function setEngineType(t) {
  engType = t === "image" || t === "video" || t === "audio" || t === "decision" || t === "embed" ? t : "text";
  for (const b of document.querySelectorAll("#eng-type button")) b.classList.toggle("on", b.getAttribute("data-t") === engType);
  $("engine-panel").classList.toggle("eng-img", engType === "image");
  $("engine-panel").classList.toggle("eng-dec", engType === "decision");
  $("eng-image").classList.toggle("hidden", engType !== "image");
  // v12.85: VDO, the video model's settings, shown as IMAGE's are.
  $("engine-panel").classList.toggle("eng-vdo", engType === "video");
  $("eng-video").classList.toggle("hidden", engType !== "video");
  // AUD: the audio model's settings, shown as IMAGE's are.
  $("engine-panel").classList.toggle("eng-aud", engType === "audio");
  $("eng-audio").classList.toggle("hidden", engType !== "audio");
  // v12.76: DCN, the decision model's settings.
  $("eng-dcn").classList.toggle("hidden", engType !== "decision");
  // EMB: the embedding model's settings, shown as AUD's are.
  $("engine-panel").classList.toggle("eng-emb", engType === "embed");
  $("eng-embed").classList.toggle("hidden", engType !== "embed");
  if (engType === "image") imgLoadSettings().catch(() => {});
  else if (engType === "video") vdoLoadSettings().catch(() => {});
  else if (engType === "audio") audLoadSettings().catch(() => {});
  else if (engType === "decision") dcnLoadSettings().catch(() => {});
  else if (engType === "embed") embLoadSettings().catch(() => {});
  else seeRefresh($("engine-panel"));
}
/** v12.85 (UI review #7): the dot on each TYPE button, green when that model is set up and on, grey when it is not: TXT
 *  while llama.cpp runs for this project, IMG, VDO, AUD and EMB when the server says Pump and Prop are offered them (models_may: set up
 *  and ticked), DCN when it is set up with routing ticked for Pump or Prop. Read from the answers already painted; grey until one is read.
 *  Each button's hover says which. */
function paintTypeDots() {
  const prov = $("provider") ? $("provider").value : "";
  const textOn = !chipNoEngine() && isEngineProv(prov) && engineIsProv(prov) && !!(llama.running && !llama.starting);
  const dcnOn = !!(dcnShown && !dcnShown.problem && dcnShown.setup && (dcnShown.setup.route === true || dcnShown.setup.routeProp === true));
  const state = {
    text: [textOn, textOn ? "TXT: the text engine is running" : "TXT: the text engine is not running"],
    image: [!!(imgShown && imgShown.models_may), imgShown && imgShown.models_may ? "IMG: set up, and ticked for Pump and Prop" : "IMG: not set up, or not ticked"],
    video: [!!(vdoShown && vdoShown.models_may), vdoShown && vdoShown.models_may ? "VDO: set up, and ticked for Pump and Prop" : "VDO: not set up, or not ticked"],
    audio: [!!(audShown && audShown.models_may), audShown && audShown.models_may ? "AUD: set up, and ticked for Pump and Prop" : "AUD: not set up, or not ticked"],
    decision: [dcnOn, dcnOn ? "DCN: set up, with routing ticked" : "DCN: not set up, or routing not ticked"],
    embed: [!!(embShown && embShown.models_may), embShown && embShown.models_may ? "EMB: set up, and ticked for Pump and Prop" : "EMB: not set up, or not ticked"],
  };
  for (const b of document.querySelectorAll("#eng-type button")) {
    const st = state[b.getAttribute("data-t")], d = b.querySelector(".dot");
    if (!st || !d) continue;
    d.className = "dot" + (st[0] ? "" : " off");
    b.title = st[1];
  }
}
/** v12.85 (UI review #7): the engine settings opened: every type's status is read again, so each dot says how it stands
 *  now (each answer paints its own settings, as choosing the type does). */
function engTypeLoadAll() {
  imgLoadSettings().catch(() => {});
  vdoLoadSettings().catch(() => {});
  audLoadSettings().catch(() => {});
  dcnLoadSettings().catch(() => {});
  embLoadSettings().catch(() => {});
  paintTypeDots();
}
/** The engine settings, opened on IMAGE: from the Pictures card in ENGINE PROFILES. */
function openEngineImage(ev) {
  if (ev) ev.stopPropagation();
  if ($("engine-panel").classList.contains("hidden")) toggleEngine();
  if (!$("engine-panel").classList.contains("hidden")) setEngineType("image");
}
/** v12.85: the engine settings, opened on VDO: from the Videos card in ENGINE PROFILES. */
function openEngineVideo(ev) {
  if (ev) ev.stopPropagation();
  if ($("engine-panel").classList.contains("hidden")) toggleEngine();
  if (!$("engine-panel").classList.contains("hidden")) setEngineType("video");
}

function imgFileSize(n) {
  const b = Number(n) || 0;
  return b >= 1073741824 ? (Math.round(b / 107374182.4) / 10) + " GB" : Math.round(b / 1048576) + " MB";
}
/** A job's stage in words, with the time it has taken. */
function imgStageText(j) {
  const secs = Math.max(0, Math.round((Date.now() - (Number(j.started) || Date.now())) / 1000));
  const vid = j.kind === "video";   // v12.85: a video's job, in its own words
  const st = { waiting: "waiting its turn", "engine-stop": "unloading the text model", loading: vid ? "loading the video model" : "loading the image model",
    drawing: (vid ? "rendering" : "drawing") + (j.of ? " (step " + j.step + " of " + j.of + (vid && Number(j.step) === 1 ? ", which includes moving the model to the card" : "") + ")" : ""),
    decoding: "decoding the frames", writing: "writing it into the project",
    "engine-start": "loading the text model again" }[j.stage] || String(j.stage || "");
  return "Making " + j.rel + " for " + j.who + ": " + st + ", " + secs + " s";
}

/** One file picker: "choose" first, then the files of its kind with their sizes. A file kept from before that is not
 *  offered (gone, or not this kind) is named and stays chosen, so saving another field never rewrites it. `always`: the
 *  first line says `ask` even with no file listed (VISION, whose none is a choice of its own). */
function imgFillPick(id, list, want, ask, always) {
  const sel = $(id);
  sel.textContent = "";
  const none = document.createElement("option");
  none.value = ""; none.textContent = list.length || always ? ask : "none of this kind in the models folder";
  sel.appendChild(none);
  for (const m of list) {
    const o = document.createElement("option");
    o.value = m.name; o.textContent = m.name;
    sel.appendChild(o);
  }
  if (want && !list.some((m) => m.name === want)) {
    const o = document.createElement("option");
    o.value = want; o.textContent = want + " · not offered: gone, or not this kind of file";
    sel.appendChild(o);
  }
  sel.value = want || "";
  const m = list.find((x) => x.name === sel.value);
  $(id + "-size").textContent = m ? imgFileSize(m.size) : "";
}

function imgPaintSettings(d) {
  imgShown = d;
  const s = d.setup || {};
  const files = d.models || {};
  imgFillPick("eimg-gen", Array.isArray(files.gen) ? files.gen : [], s.gen, "choose the image model…");
  imgFillPick("eimg-enc", Array.isArray(files.encoder) ? files.encoder : [], s.encoder, "choose the text encoder…");
  imgFillPick("eimg-vae", Array.isArray(files.vae) ? files.vae : [], s.vae, "choose the VAE…");
  // v12.85 (references): optional; none means pictures from words alone.
  imgFillPick("eimg-vision", Array.isArray(files.vision) ? files.vision : [], s.vision, "none: no reference pictures", true);
  // Step 1 of the IMG families plan: models that take references with no vision projector (FLUX.2, FLUX.3). Offered
  // whether or not any mmproj is listed; "*" is no file name (the server's names end in .gguf/.safetensors/.sft).
  {
    const vs = $("eimg-vision");
    const b = document.createElement("option");
    b.value = "*"; b.textContent = "built into the model (FLUX.2, FLUX.3): no file";
    vs.appendChild(b);
    if (!s.vision && s.visionBuiltIn) vs.value = "*";
  }
  const ss = $("eimg-size");
  ss.textContent = "";
  for (const z of Array.isArray(d.sizes) && d.sizes.length ? d.sizes : ["1024x1024"]) {
    const o = document.createElement("option");
    o.value = z; o.textContent = z;
    ss.appendChild(o);
  }
  ss.value = s.size || "1024x1024";
  // A number being typed is left alone; the server's value lands once it is changed.
  const num = (id, v) => { if (document.activeElement !== $(id)) $(id).value = String(v); };
  num("eimg-steps", s.steps || 20);
  num("eimg-cfg", s.cfg || 6);
  num("eimg-shift", Number(s.flowShift) || 0);
  num("eimg-per", s.perTask || 4);
  num("eimg-min", s.minutes || 20);
  $("eimg-offload").value = s.offload === false ? "off" : "on";
  $("eimg-mmap").value = s.mmap === false ? "off" : "on";
  $("eimg-tiling").value = s.vaeTiling ? "on" : "off";
  if ($("eimg-fast")) $("eimg-fast").value = s.fast === "off" || s.fast === "fast" ? s.fast : "balanced";
  $("eimg-keep").value = s.keepChat ? "on" : "off";
  if (document.activeElement !== $("eimg-sd")) $("eimg-sd").value = d.sd_set || "";
  $("eimg-sd").placeholder = d.sd ? "found: " + d.sd : "sd-cli's full path, or empty to look for it";
  $("eimg-on").checked = d.on !== false;
  imgPaintFit(d.fit, !!(d.setup && d.setup.offload));
  imgPaintShared(d.shared);
  imgPaintNote();
  paintTypeDots();
}
/** v12.74: under TEXT MODEL, when it "stays loaded" and the server judged that a picture does not fit beside the text
 *  model running now. The judgement is the server's (the one a picture is made under); this only words it. */
function imgPaintFit(f, offload) {
  const el = $("eimg-fit");
  const gb = (m) => (Number(m) / 1024).toFixed(1) + " GB";
  if (!f || f.fits) { el.textContent = ""; el.classList.add("hidden"); return; }
  el.textContent = f.remembered
    ? "Won't fit: a picture ran out of memory beside " + f.model + " since PROMPIT started, so PROMPIT unloads the text model for each picture anyway."
    : "Won't fit beside " + f.model + ": a picture at " + f.size + " needs about " + gb(f.need_mib) + " of the card and " + gb(f.free_mib) +
      " is free, so PROMPIT unloads the text model for each picture anyway. " + (offload ? "A smaller text model may let both fit." : "OFFLOAD on, or a smaller text model, may let both fit.");
  el.classList.remove("hidden");
}
/** Steam Deck part 3: on shared memory, the server's judgement of a picture at the default size, in its own words. A
 *  "too much" size not yet allowed offers ALLOW THIS SIZE; "tight" only warns. */
function imgPaintShared(s) {
  const box = $("eimg-shared"), btn = $("eimg-shared-allow");
  if (!s || !s.text) { box.classList.add("hidden"); btn.classList.add("hidden"); return; }
  const t = String(s.text);
  $("eimg-shared-t").textContent = t.charAt(0).toUpperCase() + t.slice(1) + "."
    + (s.risk === "too_much" ? (s.allowed ? " You allowed this size until PROMPIT restarts." : " Runs do not make it until you allow it.") : "");
  btn.classList.toggle("hidden", !(s.risk === "too_much" && !s.allowed));
  box.classList.remove("hidden");
}
async function imgAllowShared() {
  const s = (imgShown && imgShown.shared) || null;
  if (!s) return;
  const ok = await prompitConfirm("Allow " + s.size + " anyway?", String(s.text || "") + ". Runs may then make pictures at this size until PROMPIT restarts.", "Allow anyway", true);
  if (!ok) return;
  await imgSave({ allow_size: true }, "the picture size");
}
/** The line under IMAGE: what is being made now, else whether Pump and Prop are offered the image tool and why not. */
function imgPaintNote() {
  const d = imgShown || {};
  const note = $("eimg-note");
  if (imgJob) {
    note.textContent = imgStageText(imgJob);
    note.className = "note";
    if (!imgTick && engType === "image") imgTick = setTimeout(() => { imgTick = 0; imgPaintNote(); }, 1000);
    return;
  }
  if (d.models_may) {
    // v12.85: and what a model may add to a picture: placed PNGs always, reference pictures with VISION set.
    // v12.85 (review): VISION set and its file gone: references are off, and said so.
    const refs = d.setup && d.setup.vision
      ? (d.vision_problem ? " Reference pictures are off: " + d.vision_problem + "." : " It may give the image model up to " + (d.refs_max || 3) + " reference pictures (VISION is set).")
      : d.setup && d.setup.visionBuiltIn ? " It may give the image model up to " + (d.refs_max || 3) + " reference pictures (VISION: built into the model)." : "";
    note.textContent = "Ready. Pump and Prop are offered the image tool: a model asks for a picture when its task needs one. A Prop on the profile " + (d.pictures || "Pictures") + " makes the pictures its tasks describe. A model may place PNG pictures from the project on a picture exactly as they are." + refs;
    note.className = "note ok";
  } else if (d.on === false && !d.problem) {
    note.textContent = "Set up, and unticked: Pump and Prop make no pictures. A Prop on " + (d.pictures || "Pictures") + " still does.";
    note.className = "note";
  } else {
    note.textContent = "Not set up: " + (d.problem || "unknown") + ". Until it is, no run is offered the image tool.";
    note.className = "note bad";
  }
}
/** IMAGE_STATUS: the image being made now, by any run, or null when none is. */
function imgOnStatus(job) {
  imgJob = job && typeof job === "object" ? job : null;
  if (engType === "image") imgPaintNote();
  // v12.85: a video holds the same slot, so VDO's line says the same job.
  else if (engType === "video") vdoPaintNote();
  // v12.75: the engine chip shows the picture, in every mode and whichever type the engine settings show.
  paintEngineChip();
}
async function imgLoadSettings() {
  const r = await api("/api/image/status").catch(() => null);
  if (r && r.ok) imgPaintSettings(r.data);
}
async function imgSave(body, what) {
  const r = await post("/api/image/settings", body).catch(() => null);
  if (!r || !r.ok) {
    prompitAlert((r && r.data && r.data.error) || "could not change " + what);
    await imgLoadSettings();
    return;
  }
  imgPaintSettings(r.data);
}
/** Any field of the setup changed: all of it is sent, as the fields show it. */
async function imgSetupChanged() {
  const setup = {
    gen: $("eimg-gen").value, encoder: $("eimg-enc").value, vae: $("eimg-vae").value,
    vision: $("eimg-vision").value === "*" ? "" : $("eimg-vision").value, visionBuiltIn: $("eimg-vision").value === "*",
    size: $("eimg-size").value, steps: Number($("eimg-steps").value), cfg: Number($("eimg-cfg").value), flowShift: Number($("eimg-shift").value),
    perTask: Number($("eimg-per").value), minutes: Number($("eimg-min").value),
    offload: $("eimg-offload").value === "on", mmap: $("eimg-mmap").value === "on", vaeTiling: $("eimg-tiling").value === "on",
    ...($("eimg-fast") ? { fast: $("eimg-fast").value } : {}),
    keepChat: $("eimg-keep").value === "on",
  };
  await imgSave({ setup }, "the image model's settings");
}
async function imgSaveSd() {
  await imgSave({ sd_binary: $("eimg-sd").value.trim() }, "sd-cli's path");
}
/** The tick. Turning it ON asks first, as letting models make images did in v12.72; turning it off does not. */
async function imgToggleOn() {
  const box = $("eimg-on");
  if (box.checked) {
    const per = Number($("eimg-per").value) || 4;
    const ok = await prompitConfirm("Let Pump and Prop make pictures?",
      "Once the image model is set up, a model in a Pump or Prop run can ask for pictures, at most " + per + " a task. Each is written into its project through the same refusals as a file. " +
      ($("eimg-keep").value === "on" ? "The text model stays loaded while one is drawn." : "The text model is unloaded while one is drawn and loaded again after."),
      "Let them", false);
    if (!ok) { box.checked = false; return; }
  }
  await imgSave({ on: box.checked }, "whether Pump and Prop may make pictures");
}

/* ---- VDO, the engine settings' video type (v12.85) ----
 * The video model's settings, each saved as it changes: the family, which decides the file rows shown (the panel's
 * fam-<family> class), the files (every picker lists the models folder's .gguf and .safetensors; sd-cli refuses a wrong
 * one), the size, length and the rest, and the tick "Pump and Prop may make videos". sd-cli is IMAGE's, shown here. A
 * video holds the image job's slot, so the line under VDO says whichever job holds the card. Everything here is
 * textContent. */
let vdoShown = null;        // the last /api/video/status answer painted
let vdoTick = 0;            // the one-second repaint while a job holds the card and VDO shows
const VDO_FILE_FIELDS = ["gen", "high", "vae", "audioVae", "encoder", "vision", "connectors", "clipVision"];

/** The family's rows: the high-noise model for Wan, the audio VAE for LTX-2.x and MiniMax-H3, the connectors for LTX-2.x,
 *  the vision tower for MiniMax-H3 (prompit.css hides the rest by the class). */
function vdoPaintFamily(family) {
  const el = $("eng-video");
  for (const f of ["ltx", "wan", "h3"]) el.classList.toggle("fam-" + f, f === family);
}
function vdoPaintSettings(d) {
  vdoShown = d;
  const s = d.setup || {};
  const fams = d.families && typeof d.families === "object" ? d.families : {};
  const family = fams[s.family] ? s.family : "ltx";
  const fam = fams[family] || { label: family, sizes: [], size: "", max_frames: 305, fps: 24, fps_choices: [24], audio: "none" };
  const fs = $("evdo-family");
  fs.textContent = "";
  for (const [k, f] of Object.entries(fams)) {
    const o = document.createElement("option");
    o.value = k; o.textContent = f.label + (f.audio === "always" ? " · with sound" : f.audio === "optional" ? " · sound optional" : " · silent");
    fs.appendChild(o);
  }
  fs.value = family;
  vdoPaintFamily(family);
  const files = Array.isArray(d.models) ? d.models : [];
  imgFillPick("evdo-gen", files, s.gen, "choose the video model…");
  imgFillPick("evdo-high", files, s.high, "none: a one-model Wan");
  imgFillPick("evdo-vae", files, s.vae, "choose the video VAE…");
  imgFillPick("evdo-avae", files, s.audioVae, fam.audio === "always" ? "choose the audio VAE…" : "none: the video is silent");
  imgFillPick("evdo-enc", files, s.encoder, "choose the text encoder…");
  imgFillPick("evdo-conn", files, s.connectors, "none: LTX-2.5");
  imgFillPick("evdo-vision", files, s.vision, "none: the encoder holds it");
  // v12.85 (references): Wan 2.1's CLIP vision, and whether the model takes a start (and an end) frame.
  imgFillPick("evdo-clip", files, s.clipVision, "none: Wan 2.2 needs none");
  $("evdo-frames").value = s.frames === "start" || s.frames === "both" ? s.frames : "off";
  const ss = $("evdo-size");
  ss.textContent = "";
  for (const z of Array.isArray(fam.sizes) ? fam.sizes : []) {
    const o = document.createElement("option");
    o.value = z; o.textContent = z;
    ss.appendChild(o);
  }
  ss.value = s.size || fam.size;
  // The rates this family can be made at; LENGTH's cap is its most frames at the rate chosen.
  const fsel = $("evdo-fps");
  fsel.textContent = "";
  const rates = Array.isArray(fam.fps_choices) && fam.fps_choices.length ? fam.fps_choices : [fam.fps || 24];
  for (const r of rates) {
    const o = document.createElement("option");
    o.value = String(r); o.textContent = r + " fps";
    fsel.appendChild(o);
  }
  const rate = rates.includes(Number(s.fps)) ? Number(s.fps) : Number(fam.fps) || rates[0];
  fsel.value = String(rate);
  $("evdo-sec").max = String(Math.max(1, Math.floor((Number(fam.max_frames) || 305) / rate)));
  // A number being typed is left alone; the server's value lands once it is changed.
  const num = (id, v) => { if (document.activeElement !== $(id)) $(id).value = String(v); };
  num("evdo-sec", s.seconds || fam.seconds || 5);
  num("evdo-steps", s.steps || 20);
  num("evdo-cfg", s.cfg || fam.cfg || 3);
  num("evdo-per", s.perTask || 1);
  num("evdo-min", s.minutes || 60);
  $("evdo-offload").value = s.offload === false ? "off" : "on";
  $("evdo-mmap").value = s.mmap === false ? "off" : "on";
  $("evdo-tiling").value = s.vaeTiling === false ? "off" : "on";
  if ($("evdo-fast")) $("evdo-fast").value = s.fast === "off" || s.fast === "fast" ? s.fast : "balanced";
  const sd = $("evdo-sd");
  sd.textContent = d.sd ? d.sd : "not found: set its path under IMG";
  sd.title = d.sd ? d.sd : (d.sd_note || "");
  $("evdo-on").checked = d.on !== false;
  vdoPaintNote();
  paintTypeDots();
}
/** The line under VDO: the job holding the card now (a picture's or a video's), else whether Pump and Prop are offered the
 *  video tool and why not. */
function vdoPaintNote() {
  const d = vdoShown || {};
  const note = $("evdo-note");
  if (imgJob) {
    note.textContent = imgStageText(imgJob);
    note.className = "note";
    if (!vdoTick && engType === "video") vdoTick = setTimeout(() => { vdoTick = 0; vdoPaintNote(); }, 1000);
    return;
  }
  const s = d.setup || {};
  const fam = (d.families || {})[s.family] || {};
  const sound = fam.audio === "always" || (fam.audio === "optional" && s.audioVae) ? "Its videos have sound." : "Its videos are silent.";
  // The video fix map (F13): a Q4_K text encoder is said in every state; it never stops the videos.
  const warn = typeof d.encoder_warning === "string" && d.encoder_warning ? " Warning: " + d.encoder_warning + "." : "";
  if (d.models_may) {
    // v12.85: and whether a model may begin it (and end it) on a picture from the project.
    const frames = s.frames === "both" ? " A model may begin and end it on PNG pictures from the project." : s.frames === "start" ? " A model may begin it on a PNG picture from the project." : "";
    note.textContent = "Ready. Pump and Prop are offered the video tool: a model asks for a video when its task needs one. A Prop on the profile " + (d.videos || "Videos") +
      " makes the videos its tasks describe. " + sound + frames + " The text model is unloaded while a video is made." + warn;
    note.className = warn ? "note" : "note ok";
  } else if (d.on === false && !d.problem) {
    note.textContent = "Set up, and unticked: Pump and Prop make no videos. A Prop on " + (d.videos || "Videos") + " still does. " + sound + warn;
    note.className = "note";
  } else {
    note.textContent = "Not set up: " + (d.problem || "unknown") + ". Until it is, no run is offered the video tool." + warn;
    note.className = "note bad";
  }
}
async function vdoLoadSettings() {
  const r = await api("/api/video/status").catch(() => null);
  if (r && r.ok) vdoPaintSettings(r.data);
}
async function vdoSave(body, what) {
  const r = await post("/api/video/settings", body).catch(() => null);
  if (!r || !r.ok) {
    prompitAlert((r && r.data && r.data.error) || "could not change " + what);
    await vdoLoadSettings();
    return;
  }
  vdoPaintSettings(r.data);
}
/** The setup as the fields show it. The server blanks a file its family takes none of. */
function vdoFields() {
  return {
    family: $("evdo-family").value, gen: $("evdo-gen").value, high: $("evdo-high").value, vae: $("evdo-vae").value,
    audioVae: $("evdo-avae").value, encoder: $("evdo-enc").value, vision: $("evdo-vision").value, connectors: $("evdo-conn").value,
    clipVision: $("evdo-clip").value, frames: $("evdo-frames").value,
    size: $("evdo-size").value, fps: Number($("evdo-fps").value), seconds: Number($("evdo-sec").value), steps: Number($("evdo-steps").value), cfg: Number($("evdo-cfg").value),
    perTask: Number($("evdo-per").value), minutes: Number($("evdo-min").value),
    offload: $("evdo-offload").value === "on", mmap: $("evdo-mmap").value === "on", vaeTiling: $("evdo-tiling").value === "on",
    ...($("evdo-fast") ? { fast: $("evdo-fast").value } : {}),
  };
}
/** Any field but the family changed: all of it is sent, as the fields show it. */
async function vdoSetupChanged() {
  await vdoSave({ setup: vdoFields() }, "the video model's settings");
}
/** FAMILY changed. Each family takes its own files, so those chosen are cleared (asked first when there are any), and the
 *  size, length and CFG become the new family's own. */
async function vdoFamilyChanged() {
  const sel = $("evdo-family");
  const d = vdoShown || {};
  const was = d.setup || {};
  const fams = d.families || {};
  const to = fams[sel.value];
  if (!to || sel.value === was.family) return;
  if (VDO_FILE_FIELDS.some((k) => was[k])) {
    const from = (fams[was.family] || {}).label || "the family before";
    const ok = await prompitConfirm("Switch to " + to.label + "?",
      "The files chosen for " + from + " are cleared: each family takes its own files. SIZE, FRAME RATE, LENGTH and CFG become " + to.label + "'s own, and START FRAME goes back to off.",
      "Switch", true);
    if (!ok) { sel.value = was.family || "ltx"; return; }
  }
  const setup = vdoFields();
  for (const k of VDO_FILE_FIELDS) setup[k] = "";
  setup.size = to.size; setup.fps = to.fps; setup.seconds = to.seconds; setup.cfg = to.cfg;
  // v12.85: another family is another model, which may take no frame: START FRAME goes back to off.
  setup.frames = "off";
  await vdoSave({ setup }, "the video model's family");
}
/** The tick. Turning it ON asks first, as for pictures; turning it off does not. */
async function vdoToggleOn() {
  const box = $("evdo-on");
  if (box.checked) {
    const per = Number($("evdo-per").value) || 1;
    const ok = await prompitConfirm("Let Pump and Prop make videos?",
      "Once the video model is set up, a model in a Pump or Prop run can ask for videos, at most " + per + " a task. Each is written into its project through the same refusals as a file. " +
      "The text model is unloaded while one is made; after a prompt sent straight to the video model it stays unloaded until a prompt needs text.",
      "Let them", false);
    if (!ok) { box.checked = false; return; }
  }
  await vdoSave({ on: box.checked }, "whether Pump and Prop may make videos");
}

/* ---- AUD, the engine settings' audio type ----
 * The audio model's settings, each saved as it changes: the model and its audio encoder (each picker lists only its own
 * kind, by the file's own header), the instruction, the language and the rest, and the tick "Pump and Prop may
 * transcribe". Setting it up is the yes, as for pictures; the tick turns it off for Pump and Prop. The same answer says
 * whether the composer's microphone works (it is gray until then) and an audio file shows TRANSCRIBE. Everything here
 * is textContent. */
let audShown = null;        // the last /api/audio/status answer painted
let audJob = null;          // the last AUDIO_STATUS payload: the transcript being made now, or null
let audLoadedNow = null;    // the last AUDIO_STATUS's loaded: the audio model loaded now, by name, or null
let audTick = 0;            // the one-second repaint while a transcript is being made and AUD shows

/** Whether the audio model is set up: what the microphone works by (gray until then) and TRANSCRIBE is shown by. */
function audReady() { return !!(audShown && audShown.ok && !audShown.problem); }
/** Whether replies can be read aloud: set up, and the encoder's own header says it makes speech. */
function audSpeaks() { return audReady() && audShown.speaks === true; }

function audPaintSettings(d) {
  const wasReady = audReady(), wasSpeaks = audSpeaks();
  audShown = d;
  const s = d.setup || {};
  const files = d.models || {};
  imgFillPick("eaud-model", Array.isArray(files.model) ? files.model : [], s.model, "choose the audio model…");
  imgFillPick("eaud-enc", Array.isArray(files.encoder) ? files.encoder : [], s.encoder, "choose its audio encoder…");
  const keep = (id, v) => { if (document.activeElement !== $(id)) $(id).value = String(v); };
  keep("eaud-instr", s.instruction || d.instruction_default || "");
  audFillLanguages(Array.isArray(d.languages) ? d.languages : [], s.language || "en");
  keep("eaud-threads", s.threads || 8);
  keep("eaud-ctx", s.ctx || 32768);
  keep("eaud-min", s.fileMinutes || 5);
  keep("eaud-idle", s.idleMinutes === undefined ? 10 : Number(s.idleMinutes) || 0);
  keep("eaud-mickey", s.micKey || d.mic_key_default || "Alt+S");
  $("eaud-cpu").value = s.cpu === false ? "card" : "cpu";
  $("eaud-voice").value = s.voice === "male" ? "male" : "female";
  $("eaud-speak").checked = s.speakReplies === true;
  audPaintSpeakRows(audSpeakWhy(d));
  $("eaud-on").checked = d.on !== false;
  // Opt-out like transcribe, images and videos: on once a speaking encoder is set up, until unticked.
  $("eaud-speech").checked = d.speech_on !== false;
  if ("loaded" in d) audLoadedNow = d.loaded || null;
  audPaintNote();
  paintTypeDots();
  micPaint();
  // Each reply's read-aloud button is drawn only while the audio model is set up and can speak.
  if (audReady() !== wasReady || audSpeaks() !== wasSpeaks) renderChat();
}
/** Why VOICE and "Read replies aloud" are greyed, or null when the setup can speak: no model or encoder chosen, else
 *  the setup's problem, else the server's own reason (speak_why). */
function audSpeakWhy(d) {
  if (d.ok && !d.problem && d.speaks === true) return null;
  const s = d.setup || {};
  if (!s.model || !s.encoder) return "Choose an audio model and encoder first.";
  if (typeof d.problem === "string" && d.problem) return "Not set up: " + d.problem.replace(/\.$/, "") + ".";
  return typeof d.speak_why === "string" && d.speak_why ? d.speak_why : "This audio encoder cannot speak.";
}
/** VOICE and "Read replies aloud" are always drawn. Until the setup can speak they are greyed, as the microphone is
 *  (aria-disabled, still reachable by keyboard), with the reason as their hover; a change is refused in audSetupChanged.
 *  The reason is text only. */
function audPaintSpeakRows(why) {
  for (const id of ["eaud-voice-g", "eaud-speak-l", "eaud-speech-l"]) {
    $(id).classList.toggle("disabled", !!why);
    if (why) $(id).title = why; else $(id).removeAttribute("title");
  }
  for (const id of ["eaud-voice", "eaud-speak", "eaud-speech"]) {
    if (why) $(id).setAttribute("aria-disabled", "true"); else $(id).removeAttribute("aria-disabled");
  }
  $("eaud-voice").title = why || "The voice replies are read in";
  if (why) $("eaud-speak").title = why; else $("eaud-speak").removeAttribute("title");
  if (why) $("eaud-speech").title = why; else $("eaud-speech").removeAttribute("title");
}
/** LANGUAGE's choices, from the server's list: auto, then each language by its English name. */
function audFillLanguages(list, value) {
  const sel = $("eaud-lang");
  if (document.activeElement === sel) return;
  sel.textContent = "";
  const add = (v, label) => { const o = document.createElement("option"); o.value = v; o.textContent = label; sel.appendChild(o); };
  for (const l of list) if (l && typeof l.code === "string") add(l.code, String(l.name || l.code));
  if (!sel.options.length) add("en", "English");
  add("auto", "auto (the model tells)");
  sel.value = value;
  if (sel.value !== value) sel.value = "en";
}
/** The line under AUD: what is being transcribed now, else whether it is set up and what that offers. */
function audPaintNote() {
  const d = audShown || {};
  const note = $("eaud-note");
  if (audJob) {
    const secs = Math.max(0, Math.round((Date.now() - (Number(audJob.started) || Date.now())) / 1000));
    const doing = audJob.stage === "listening" ? "listening" : audJob.stage === "speaking" ? "speaking" : "loading the audio model";
    note.textContent = (audJob.stage === "speaking" ? "Reading " : "Transcribing ") + audJob.what + " for " + audJob.who + ": " + doing + ", " + secs + " s";
    note.className = "note";
    if (!audTick && engType === "audio") audTick = setTimeout(() => { audTick = 0; audPaintNote(); }, 1000);
    return;
  }
  if (d.problem) {
    note.textContent = "Not set up: " + d.problem + ". Until it is, nothing is transcribed.";
    note.className = "note bad";
  } else if (d.models_may) {
    note.textContent = "Ready. Pump and Prop are offered the transcribe tool, an audio file shows TRANSCRIBE, and the composer's microphone works." + audLoadedWords();
    note.className = "note ok";
  } else {
    note.textContent = "Set up, and unticked: Pump and Prop transcribe nothing. TRANSCRIBE on an audio file and the composer's microphone still work." + audLoadedWords();
    note.className = "note";
  }
}
/** Whether the audio model is loaded now, for the line under AUD. */
function audLoadedWords() {
  return audLoadedNow ? " The audio model is loaded now." : " The audio model loads at its next use.";
}
/** AUDIO_STATUS: the transcript being made now, by anyone, or null when none is, and the model loaded now. */
function audOnStatus(job, loaded) {
  audJob = job && typeof job === "object" ? job : null;
  if (loaded !== undefined) audLoadedNow = typeof loaded === "string" && loaded ? loaded : null;
  if (engType === "audio") audPaintNote();
  speakProgress(audJob);
}
async function audLoadSettings() {
  const r = await api("/api/audio/status").catch(() => null);
  if (r && r.ok) audPaintSettings(r.data);
}
async function audSave(body, what) {
  const r = await post("/api/audio/settings", body).catch(() => null);
  if (!r || !r.ok) {
    prompitAlert((r && r.data && r.data.error) || "could not change " + what);
    await audLoadSettings();
    return;
  }
  audPaintSettings(r.data);
}
/** Any field of the setup changed: all of it is sent, as the fields show it. */
async function audSetupChanged() {
  // Greyed (the setup cannot speak): a change to VOICE or "Read replies aloud" is put back and nothing is saved, so a
  // saved tick is kept for when it can. A change to another field still saves, with these two as saved.
  if (audSpeakWhy(audShown || {})) {
    const s = (audShown && audShown.setup) || {};
    const voice = s.voice === "male" ? "male" : "female", tick = s.speakReplies === true;
    if ($("eaud-voice").value !== voice || $("eaud-speak").checked !== tick) {
      $("eaud-voice").value = voice;
      $("eaud-speak").checked = tick;
      return;
    }
  }
  const setup = {
    model: $("eaud-model").value, encoder: $("eaud-enc").value,
    instruction: $("eaud-instr").value, language: $("eaud-lang").value,
    cpu: $("eaud-cpu").value !== "card", threads: Number($("eaud-threads").value),
    ctx: Number($("eaud-ctx").value), fileMinutes: Number($("eaud-min").value),
    idleMinutes: Number($("eaud-idle").value), voice: $("eaud-voice").value,
    speakReplies: $("eaud-speak").checked, micKey: $("eaud-mickey").value,
  };
  await audSave({ setup }, "the audio model's settings");
}
/** MIC KEY: the box takes the next key combination pressed (modifiers held, then a key), saved at once; Escape or
 *  leaving the box keeps the one saved. The server judges it, and a refused one is said and put back. */
function audMicKeyDown(e) {
  const box = $("eaud-mickey");
  if (e.key === "Tab") return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  const saved = (audShown && audShown.setup && audShown.setup.micKey) || "Alt+S";
  if (e.key === "Escape") { box.value = saved; box.blur(); return; }
  if (/^(Control|Alt|Shift|Meta|OS)/.test(e.code || "")) {
    box.value = micKeyMods(e).map((m) => m + "+").join("") + "…";
    return;
  }
  const name = micKeyOf(e);
  if (!name) { box.value = saved; prompitAlert("That key cannot start the microphone: use modifiers with one of A-Z, 0-9, Space or F1-F12."); return; }
  box.value = name;
  if (name !== saved) audSetupChanged().catch(oops);
}
function audMicKeyBlur() {
  const box = $("eaud-mickey");
  if (/…$/.test(box.value)) box.value = (audShown && audShown.setup && audShown.setup.micKey) || "Alt+S";
}
/** The tick. Turning it ON asks first, as the image tick does; turning it off does not. */
async function audToggleOn() {
  const box = $("eaud-on");
  if (box.checked) {
    const ok = await prompitConfirm("Let Pump and Prop transcribe?",
      "Once the audio model is set up, a model in a Pump or Prop run can ask PROMPIT to transcribe an audio file in its project. The transcript is written beside the file through the same refusals as a file, and the model reads it.",
      "Let them", false);
    if (!ok) { box.checked = false; return; }
  }
  await audSave({ on: box.checked }, "whether Pump and Prop may transcribe");
}
/** "Pump and Prop may make speech": opt-out like transcribe, images and videos. Greyed while the setup cannot speak
 *  (the change is put back and nothing is saved); turning it ON asks first, as the transcribe tick does; turning it off does not. */
async function audToggleSpeech() {
  const box = $("eaud-speech");
  if (audSpeakWhy(audShown || {})) { box.checked = !(audShown && audShown.speech_on === false); return; }
  if (box.checked) {
    const ok = await prompitConfirm("Let Pump and Prop make speech?",
      "Once a speaking audio model is set up, a model in a Pump or Prop run can ask PROMPIT to generate a .wav speech file from text or from a .txt/.md script in its project. The speech is written through the same refusals as a file; one already there is never written over. The text goes only to the local audio model.",
      "Let them", false);
    if (!ok) { box.checked = false; return; }
  }
  await audSave({ speech: box.checked }, "whether Pump and Prop may make speech");
}

/* ---- DCN, the engine settings' third type (v12.76) ----
 * The decision model's settings, each saved as it changes: the file (the picker lists only decision models, by their
 * headers), GPU layers (0 = the CPU), the idle unload, the threshold, and the tick "Route picture-only and video-only
 * prompts in Pump and Prop" (v12.85: videos too). START and STOP load and unload its own engine; the text model is never touched. Everything here is textContent. */
let dcnShown = null;        // the last /api/decision/status answer painted

function dcnPaintSettings(d) {
  dcnShown = d;
  const s = d.setup || {};
  const list = Array.isArray(d.models) ? d.models : [];
  const sel = $("edcn-model");
  sel.textContent = "";
  const none = document.createElement("option");
  none.value = ""; none.textContent = list.length ? "choose the decision model…" : "no decision model in the models folder";
  sel.appendChild(none);
  for (const m of list) {
    const o = document.createElement("option");
    o.value = m.name; o.textContent = m.name + (m.type ? " · " + m.type : "") + (m.note ? " · can't route" : "");
    sel.appendChild(o);
  }
  if (s.model && !list.some((m) => m.name === s.model)) {
    const o = document.createElement("option");
    o.value = s.model; o.textContent = s.model + " · not offered: gone, or not a decision model";
    sel.appendChild(o);
  }
  sel.value = s.model || "";
  const m = list.find((x) => x.name === sel.value);
  $("edcn-model-size").textContent = m ? imgFileSize(m.size) : "";
  const num = (id, v) => { if (document.activeElement !== $(id)) $(id).value = String(v); };
  num("edcn-ngl", Number(s.ngl) || 0);
  num("edcn-idle", s.idleMin === undefined ? 10 : Number(s.idleMin) || 0);
  num("edcn-threshold", (Number(s.threshold) || 0.85).toFixed(2));
  $("edcn-route").checked = s.route === true;
  $("edcn-route-prop").checked = s.routeProp === true;
  dcnPaintEngine(d.engine || null);
  paintTypeDots();
}
/** The line under DCN and the START/STOP button, from the engine's stage. */
function dcnPaintEngine(e) {
  const d = dcnShown || {};
  if (e) d.engine = e;
  const eng = d.engine || {};
  const note = $("edcn-note");
  const btn = $("edcn-power");
  const up = eng.stage === "ready" || eng.stage === "loading";
  btn.textContent = up ? "STOP" : "START";
  btn.disabled = !up && !!d.problem;
  // A model that cannot answer the routing question says so (its note, from its header), so every prompt going to the
  // text model is never a surprise.
  const chosen = (Array.isArray(d.models) ? d.models : []).find((m) => d.setup && m.name === d.setup.model);
  const cantRoute = chosen && chosen.note ? " This model can't route: " + chosen.note + ", so every prompt goes to the text model." : "";
  const pumpOn = !!(d.setup && d.setup.route === true), propOn = !!(d.setup && d.setup.routeProp === true);
  const asks = pumpOn && propOn ? "Pump and Prop ask" : pumpOn ? "Pump asks" : propOn ? "Prop asks" : "";
  const routeLine = (asks
    ? " Routing is on: " + asks + " it whether a prompt only asks a question" + (d.image_ready && d.video_ready ? ", or only for a picture or a video" : d.image_ready ? ", or only for a picture" : d.video_ready ? ", or only for a video" : "") + "."
    : "") + cantRoute;
  if (d.problem) {
    note.textContent = "Not set up: " + d.problem + ".";
    note.className = "note bad";
  } else if (eng.stage === "ready") {
    note.textContent = "Loaded: " + (eng.model || "") + (Number(eng.ngl) ? " with " + eng.ngl + " GPU layers" : " on the CPU") + ", on 127.0.0.1:" + eng.port + "." + routeLine;
    note.className = "note ok";
  } else if (eng.stage === "loading") {
    note.textContent = "Loading " + (eng.model || "the decision model") + "…";
    note.className = "note";
  } else if (eng.stage === "failed") {
    note.textContent = "Did not load: " + (eng.error || "unknown") + "." + routeLine;
    note.className = "note bad";
  } else {
    note.textContent = (eng.error ? eng.error.charAt(0).toUpperCase() + eng.error.slice(1) + ". " : "Set up, not loaded: the first question loads it, or press START.") + routeLine;
    note.className = "note";
  }
}
/** DECISION_STATUS: the decision engine's stage, from any page or question. */
function dcnOnStatus(e) {
  if (!e || typeof e !== "object") return;
  if (dcnShown) dcnPaintEngine(e);
}
async function dcnLoadSettings() {
  const r = await api("/api/decision/status").catch(() => null);
  if (r && r.ok) dcnPaintSettings(r.data);
}
async function dcnSave(setup, what) {
  const r = await post("/api/decision/settings", { setup }).catch(() => null);
  if (!r || !r.ok) {
    prompitAlert((r && r.data && r.data.error) || "could not change " + what);
    await dcnLoadSettings();
    return;
  }
  dcnPaintSettings(r.data);
}
/** Any field changed: the four fields are sent as they show; the tick has its own. */
async function dcnSetupChanged() {
  await dcnSave({
    model: $("edcn-model").value, ngl: Number($("edcn-ngl").value),
    idleMin: Number($("edcn-idle").value), threshold: Number($("edcn-threshold").value),
  }, "the decision model's settings");
}
/** The tick, saved as it is clicked like the other DCN settings; what it means is on its ?, and the server audits it. */
async function dcnToggleRoute() {
  await dcnSave({ route: $("edcn-route").checked }, "routing");
}
/** Prop's own tick (3 November 2026), saved and audited as Pump's is. */
async function dcnToggleRouteProp() {
  await dcnSave({ routeProp: $("edcn-route-prop").checked }, "Prop routing");
}
/** START or STOP the decision engine. */
async function dcnPower() {
  const up = dcnShown && dcnShown.engine && (dcnShown.engine.stage === "ready" || dcnShown.engine.stage === "loading");
  const r = await post(up ? "/api/decision/stop" : "/api/decision/start", {}).catch(() => null);
  if (!r || !r.ok) {
    prompitAlert((r && r.data && r.data.error) || "the decision model did not " + (up ? "stop" : "start"));
    await dcnLoadSettings();
    return;
  }
  dcnPaintSettings(r.data);
}

/* ---- EMB, the engine settings' embedding type ----
 * The embedding model's settings, each saved as it changes: the model and, for pictures, its vision encoder (each
 * picker lists only its own kind, by the file's own header), where it runs and the rest, the extra folders (indexed
 * read-only), INDEX NOW, the page's own search by meaning, and the tick "Pump and Prop may search by meaning". Setting
 * it up is the yes, as for pictures and transcripts; the tick turns it off for Pump and Prop. Everything here is
 * textContent: a passage found is a file's text, shown as text. */
let embShown = null;        // the last /api/embed/status answer painted
let embJob = null;          // the last EMBED_STATUS payload: the engine, the indexes being built, the pause

function embPaintSettings(d) {
  embShown = d;
  const s = d.setup || {};
  const files = d.models || {};
  imgFillPick("eemb-model", Array.isArray(files.model) ? files.model : [], s.model, "choose the embedding model…");
  imgFillPick("eemb-enc", Array.isArray(files.encoder) ? files.encoder : [], s.encoder, "choose its vision encoder…");
  // The encoder is optional: "none" is a choice here, not a file still to pick.
  const none = $("eemb-enc").querySelector('option[value=""]');
  if (none) none.textContent = "none: pictures are not indexed";
  const keep = (id, v) => { if (document.activeElement !== $(id)) $(id).value = String(v); };
  const r = d.ranges || {};
  keep("eemb-threads", s.threads || (r.threads && r.threads.dflt) || 4);
  keep("eemb-ctx", s.ctx || (r.ctx && r.ctx.dflt) || 2048);
  keep("eemb-idle", s.idleMinutes || (r.idle && r.idle.dflt) || 5);
  $("eemb-cpu").value = s.cpu === false ? "card" : "cpu";
  $("eemb-on").checked = d.on !== false;
  embPaintFolders();
  if (d.status && typeof d.status === "object") embJob = d.status;
  embPaintNote();
  paintTypeDots();
}
/** Facts of one index, in a few words: how many files and passages, and when it was last brought up to date. */
function embIndexWords(ix) {
  if (!ix) return "not indexed yet";
  const when = Number(ix.built) ? new Date(Number(ix.built)).toLocaleString() : "";
  return ix.files + " file(s), " + ix.chunks + " passage(s)" + (ix.capped ? ", capped" : "") + (when ? ", " + when : "");
}
/** The extra folders, each with what its index holds, why it is refused now if it is, and × to take it off. */
function embPaintFolders() {
  const host = $("eemb-folders");
  host.textContent = "";
  const d = embShown || {};
  const list = (d.indexes && Array.isArray(d.indexes.folders)) ? d.indexes.folders : [];
  if (!list.length) {
    const p = document.createElement("div");
    p.className = "hint";
    p.textContent = "No extra folders: only your projects are searched.";
    host.appendChild(p);
    return;
  }
  for (const f of list) {
    const row = document.createElement("div");
    row.className = "emb-folder";
    const path = document.createElement("span");
    path.className = "mono path";
    path.textContent = f.path;
    const facts = document.createElement("span");
    facts.className = f.problem ? "facts bad" : "facts";
    facts.textContent = f.problem ? "refused now: " + f.problem : embIndexWords(f.index);
    const x = document.createElement("button");
    x.type = "button"; x.className = "btn"; x.textContent = "×";
    x.title = "Take this folder off, and drop its index";
    x.setAttribute("aria-label", "Take " + f.path + " off");
    x.onclick = () => embRemoveFolder(f.path).catch(oops);
    row.append(path, facts, x);
    host.appendChild(row);
  }
}
/** EMB families: what the line under EMB adds about the chosen model: whose prompts it is given (or that none are
 *  known), the limit its passages are held to when its own is below the setup's, and the files left out of the picker
 *  because their header names no pooling. */
function embModelWords(d) {
  const s = d.setup || {};
  let w = "";
  if (s.model) w += d.family ? " Questions and passages get " + String(d.family) + "'s prompts." : " PROMPIT knows no prompts for this model, so texts go to it as they are.";
  if (s.model && Number(d.held_ctx) > 0) w += " This model reads at most " + Number(d.held_ctx) + " tokens, so its passages are held to that.";
  const left = Array.isArray(d.no_pooling) ? d.no_pooling.map(String) : [];
  if (left.length) w += " Not offered: " + left.slice(0, 5).join(", ") + (left.length > 5 ? " and " + (left.length - 5) + " more" : "") +
    ". Its header names no pooling, so llama-server would not make one vector of a text; converting it again with llama.cpp's convert_hf_to_gguf.py, from a copy that has its pooling settings, fixes that.";
  return w;
}
/** The line under EMB: what is being indexed now, else whether it is set up and what that offers. */
function embPaintNote() {
  const d = embShown || {};
  const note = $("eemb-note");
  const jobs = embJob && Array.isArray(embJob.jobs) ? embJob.jobs : [];
  if (jobs.length) {
    note.textContent = "Indexing " + jobs.join(", ") + "…";
    note.className = "note";
    return;
  }
  const tail = (embJob && embJob.paused ? " STOP ALL paused the background re-index: INDEX NOW starts it again." : "") + embModelWords(d);
  // v12.79: a build that failed is said here, not only in the record: before, it failed every two minutes in silence.
  const failed = embJob && Array.isArray(embJob.failed) ? embJob.failed : [];
  if (d.problem) {
    note.textContent = "Not set up: " + d.problem + ". Until it is, nothing is indexed or searched by meaning." + embModelWords(d);
    note.className = "note bad";
  } else if (failed.length) {
    const f = failed[0];
    note.textContent = "Indexing " + String(f.source) + " failed: " + String(f.error).slice(0, 300) +
      (failed.length > 1 ? " (and " + (failed.length - 1) + " more)" : "") +
      ". It is tried again when its files or this setup change, or after 30 minutes; INDEX NOW tries at once." + tail;
    note.className = "note bad";
  } else if (d.models_may) {
    note.textContent = "Ready. Pump and Prop are offered the meaning tool, and each run is shown the closest notes of its memory." +
      (embJob && embJob.engine ? " The embedding model is running." : "") + tail;
    note.className = "note ok";
  } else {
    note.textContent = "Set up, and unticked: Pump and Prop search nothing by meaning. Your own search here still works." + tail;
    note.className = "note";
  }
}
/** EMBED_STATUS: the engine, the indexes being built now, and whether STOP ALL paused the background re-index. */
function embOnStatus(st) {
  embJob = st && typeof st === "object" ? st : null;
  if (engType === "embed") embPaintNote();
}
async function embLoadSettings() {
  const r = await api("/api/embed/status").catch(() => null);
  if (r && r.ok) embPaintSettings(r.data);
}
async function embSave(body, what) {
  const r = await post("/api/embed/settings", body).catch(() => null);
  if (!r || !r.ok) {
    prompitAlert((r && r.data && r.data.error) || "could not change " + what);
    await embLoadSettings();
    return false;
  }
  embPaintSettings(r.data);
  return true;
}
/** The setup as the fields show it, with the extra folders given (the list kept, or the list changed). */
function embSetupFrom(folders) {
  return {
    model: $("eemb-model").value, encoder: $("eemb-enc").value,
    cpu: $("eemb-cpu").value !== "card", threads: Number($("eemb-threads").value),
    ctx: Number($("eemb-ctx").value), idleMinutes: Number($("eemb-idle").value),
    folders,
  };
}
function embFolders() {
  const s = (embShown && embShown.setup) || {};
  return Array.isArray(s.folders) ? s.folders.slice() : [];
}
/** Any field of the setup changed: all of it is sent, as the fields show it. */
async function embSetupChanged() {
  await embSave({ setup: embSetupFrom(embFolders()) }, "the embedding model's settings");
}
/** ADD: a folder outside the projects, asked first, since a model is then shown what a search finds there. */
async function embAddFolder() {
  const box = $("eemb-folder");
  const path = box.value.trim();
  if (!path) return;
  const folders = embFolders();
  const max = (embShown && Number(embShown.folders_max)) || 8;
  if (folders.length >= max) { prompitAlert(max + " extra folders at most"); return; }
  const ok = await prompitConfirm("Add an extra folder?",
    "PROMPIT will index " + path + " read-only, and Pump and Prop will be shown the passages a search by meaning finds there. They can read, write or run nothing else in it. Credential files are never read.",
    "Add it", false);
  if (!ok) return;
  folders.push(path);
  if (await embSave({ setup: embSetupFrom(folders) }, "the extra folders")) box.value = "";
}
/** ×: the folder taken off, and its index dropped. Not asked: it narrows what a model is shown. */
async function embRemoveFolder(path) {
  await embSave({ setup: embSetupFrom(embFolders().filter((f) => f !== path)) }, "the extra folders");
}
/** INDEX NOW: the open project (and its memory) and every extra folder, brought up to date. */
async function embIndexNow() {
  const btn = $("eemb-index");
  const note = $("eemb-index-note");
  const t = AT();
  btn.disabled = true;
  note.textContent = "indexing…";
  try {
    const r = await post("/api/embed/index", { project: t ? t.name : "" }).catch(() => null);
    if (!r || !r.ok) { note.textContent = ""; prompitAlert((r && r.data && r.data.error) || "could not index"); return; }
    note.textContent = Array.isArray(r.data.lines) ? r.data.lines.join("; ") : "done";
  } finally {
    btn.disabled = false;
    await embLoadSettings();
  }
}
/** FIND: the open project's passages and the extra folders', closest in meaning first. A project's hit opens its file. */
async function embSearch() {
  const text = $("eemb-q").value.trim();
  const host = $("eemb-hits");
  if (!text) return;
  const t = AT();
  host.textContent = "";
  const wait = document.createElement("div");
  wait.className = "hint";
  wait.textContent = "searching…";
  host.appendChild(wait);
  const r = await post("/api/embed/search", { project: t ? t.name : "", text }).catch(() => null);
  host.textContent = "";
  if (!r || !r.ok) {
    const p = document.createElement("div");
    p.className = "hint bad";
    p.textContent = (r && r.data && r.data.error) || "could not search";
    host.appendChild(p);
    return;
  }
  const hits = Array.isArray(r.data.hits) ? r.data.hits : [];
  const notes = Array.isArray(r.data.notes) ? r.data.notes : [];
  if (!hits.length) {
    const p = document.createElement("div");
    p.className = "hint";
    p.textContent = "Nothing found.";
    host.appendChild(p);
  }
  for (const h of hits) {
    const row = document.createElement(h.where ? "div" : "button");
    row.className = "emb-hit";
    const head = document.createElement("div");
    head.className = "mono head";
    const lines = h.image ? " (picture)" : " lines " + h.a + "-" + h.b;
    // Parts (sepText): the file's path stays plain; only PROMPIT's separator before the score is green.
    sepText(head, [(h.where ? h.where + " / " : "") + h.f + lines, Number(h.score).toFixed(3)]);
    row.appendChild(head);
    if (h.text) {
      const body = document.createElement("div");
      body.className = "mono body";
      body.textContent = String(h.text).slice(0, 600);
      row.appendChild(body);
    }
    if (!h.where && t) {
      row.type = "button";
      row.title = "Open " + h.f;
      row.onclick = () => openFile(h.f).catch(oops);
    }
    host.appendChild(row);
  }
  for (const n of notes) {
    const p = document.createElement("div");
    p.className = "hint";
    p.textContent = String(n);
    host.appendChild(p);
  }
}
/** The tick. Turning it ON asks first, as the image and audio ticks do; turning it off does not. */
async function embToggleOn() {
  const box = $("eemb-on");
  if (box.checked) {
    const ok = await prompitConfirm("Let Pump and Prop search by meaning?",
      "Once the embedding model is set up, a model in a Pump or Prop run can search its project and the extra folders by meaning and is shown the passages found, and each run is shown the notes of its memory closest to its task. The same read refusals apply as for a file.",
      "Let them", false);
    if (!ok) { box.checked = false; return; }
  }
  await embSave({ on: box.checked }, "whether Pump and Prop may search by meaning");
}

/** ACTIVE TASKS needs its own refresh on a status frame: renderPropSettings
 *  guards on SETUP and would never reach it. Since v12.55 it is a section of
 *  the TASKS view, so that is the view it follows. */
function renderPropActive() {
  if (propCurrent() && propViewNow === "tasks") renderActiveTasks();
}

/**
 * Every standing trigger, in one list.
 *
 * Schedules and the watcher were two lists split by the MECHANISM that fires
 * them, so "what will make this Prop work" was two places to look. They are
 * one kind of thing — a task that runs without being asked — so the badge
 * carries the difference and the list carries the rest.
 *
 * TWO LINES per row, not one. A goal is prose the operator wrote, and putting
 * it in a flex row beside its controls pushed ON and × off the end of the
 * wrapped text, leaving them floating against nothing. The controls have a row
 * of their own now, aligned whatever the goal does.
 */
function renderActiveTasks() {
  const b = propCurrent();
  const host = $("butler-active");
  if (!b || !host) return;
  host.innerHTML = "";

  const rows = [];
  for (const sc of (b.schedules || [])) {
    // Parts (sepText): the profile's name is the operator's, so only PROMPIT's separator before it is green.
    // Prop: Ask for a scheduled task: a one-time one says when, and one the Prop asked for says so and who asked (a chat's
    // name: text only).
    const when = sc.kind === "daily" ? "daily " + sc.at : sc.kind === "once" ? "once at " + (sc.next_words || "") : "every " + sc.hours + "h";
    const parts = [...(sc.asked ? ["asked by the Prop", "by " + sc.asked.by] : []), when, ...(sc.profile ? ["⚙ " + sc.profile] : [])];
    rows.push({
      key: "sch" + sc.id, badge: parts.join(" · "), parts,
      goal: sc.goal, on: !!sc.on, fails: sc.fails || 0,
      // One that waits for APPROVE shows its whole goal, and APPROVE in place of ON/OFF; it names the goal it showed.
      approve: sc.unapproved ? () => post("/api/butler/schedule/approve", { project: b.project, id: sc.id, goal_sha256: sc.goal_sha256 }) : null,
      toggle: () => post("/api/butler/schedule/toggle", { project: b.project, id: sc.id }),
      drop: () => post("/api/butler/schedule/drop", { project: b.project, id: sc.id }),
      dropTitle: "Delete this schedule",
    });
  }
  const w = b.watch;
  if (w && w.goal) {
    rows.push({
      badge: "on change in " + (w.globs || "the whole project"),
      goal: w.goal, on: !!w.on, fails: 0,
      toggle: () => post("/api/butler/watch", { project: b.project, on: !w.on, globs: w.globs, goal: w.goal }),
      drop: () => post("/api/butler/watch", { project: b.project, on: false, globs: "", goal: "" }),
      dropTitle: "Stop watching",
    });
  }

  // Prop: Set a reminder when asked: one row each, marked "set by the Prop". Its words and the asker's name came from a
  // chat and a model: textContent only (sepText builds text nodes).
  const VIA = { discord: "Discord", telegram: "Telegram", slack: "Slack", email: "Email" };
  for (const rm of (b.reminders || [])) {
    const parts = ["set by the Prop", "for " + rm.person_name, VIA[rm.via] || rm.via,
      (rm.daily ? "daily " + rm.daily + ", next " : "due ") + (rm.due_words || "")];
    rows.push({
      key: "rem" + rm.id, badge: parts.join(" · "), parts,
      goal: rm.text, on: !!rm.on, fails: 0,
      hint: rm.on && b.reminders_courier === false ? "the courier needs update code" : "",
      toggle: () => post("/api/butler/reminder/toggle", { project: b.project, id: rm.id }),
      drop: () => post("/api/butler/reminder/drop", { project: b.project, id: rm.id }),
      dropTitle: "Delete this reminder",
    });
  }

  if (!rows.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.textContent = "Nothing standing. Add one below with WHEN.";
    host.appendChild(e);
    return;
  }

  for (const r of rows) {
    const card = document.createElement("div");
    card.className = "btl-rule" + (r.on ? "" : " off");

    const goal = document.createElement("div");
    goal.className = "btl-rulegoal";
    goal.textContent = r.goal;                     // textContent: it came off disk
    if (!r.approve) foldGoal(goal, "act:" + b.project + "#" + (r.key || r.badge));
    card.appendChild(goal);

    const acts = document.createElement("div");
    acts.className = "btl-ruleacts";
    const badge = document.createElement("span");
    badge.className = "btl-src";
    sepText(badge, r.parts || [r.badge]);
    acts.appendChild(badge);
    // A schedule that has stumbled says so, rather than going quiet until it
    // switches itself off.
    if (r.fails > 0 && r.on) {
      const f = document.createElement("span");
      f.className = "hint";
      f.textContent = r.fails + " failed";
      acts.appendChild(f);
    }
    if (r.hint) {
      const h = document.createElement("span");
      h.className = "hint";
      h.textContent = r.hint;
      acts.appendChild(h);
    }
    const spacer = document.createElement("span");
    spacer.className = "grow";
    acts.appendChild(spacer);
    const toggle = document.createElement("button");
    toggle.className = "btn sm" + (r.on ? " on" : "");
    toggle.textContent = r.approve ? "APPROVE" : r.on ? "ON" : "OFF";
    // APPROVE's refusal (another goal than the one shown, say) is said, never swallowed.
    toggle.onclick = r.approve
      ? () => { r.approve().then((res) => { if (res && !res.ok) prompitAlert((res.data && res.data.error) || "not approved"); return refreshProps(); }).catch(oops); }
      : () => { r.toggle().then(refreshProps).catch(oops); };
    const x = document.createElement("button");
    x.className = "btl-x"; x.textContent = "×"; x.title = r.dropTitle;
    x.onclick = () => { r.drop().then(refreshProps).catch(oops); };
    acts.appendChild(toggle); acts.appendChild(x);
    card.appendChild(acts);
    host.appendChild(card);
  }
}


function onWhen() {
  const v = $("when").value;
  $("when-at").classList.toggle("hidden", v !== "daily");
  $("when-hours").classList.toggle("hidden", v !== "every");
  $("when-globs").classList.toggle("hidden", v !== "watch");
  // The BUTTON says what pressing it will do. "ADD" against "ADD TASK" was far
  // too subtle for a control that decides whether your words become a queued
  // task or REPLACE a standing rule.
  $("btn-addtask").textContent =
    v === "watch" ? "SET WATCHER" : v === "now" ? "ADD TASK" : "ADD SCHEDULE";
  const box = $("prompt");
  const b = propCurrent();
  box.placeholder = v === "watch"
    ? "what to do when something changes…"
    : v === "now"
    ? "Give " + (b ? b.name : "it") + " a task…"
    : "what to do, each time…";
}

/** Prop task templates: one per kind of WHEN, fixed here in the signed page (no network, no setting, nothing stored).
 *  Picking one only FILLS the task box and WHEN; ADD TASK still adds it. Every text reaches the page through
 *  textContent or a value, never as markup. */
const PROP_TEMPLATES = Object.freeze([
  Object.freeze({
    title: "Personal assistant: morning brief",
    about: "Reads the notes and to-do files in this folder and writes today.md: what is due, what changed, what to do first.",
    chip: "DAILY AT 08:00", when: "daily", at: "08:00",
    task: "Read every file in notes/ and todo.md. Write today.md with three short sections: Due today, Changed since yesterday, Do first. Use only what the files say. If a file is missing, say so in today.md and carry on. Do not change any other file.",
  }),
  Object.freeze({
    title: "Ticket sorter",
    about: "When a file lands in inbox/, reads it, moves it to the right folder under tickets/ and adds one line to tickets/index.md.",
    chip: "WHEN FILES CHANGE · inbox/**", when: "watch", globs: "inbox/**",
    task: "For each new file in inbox/: read it, decide which one of these it is: bug, question, request, other. Move it to tickets/<kind>/ keeping its name. Add one line to tickets/index.md: the date, the file name, the kind, and a ten-word summary. Never delete a file. If you cannot tell the kind, use other.",
  }),
  Object.freeze({
    title: "Folder check-up",
    about: "Looks over the folder, lists what is new or broken since the last check, and appends it to status.md.",
    chip: "EVERY 6 HOURS", when: "every", hours: 6,
    task: "Look over this folder. Compare with the last entry in status.md. Append a new entry to status.md with today's date and time: files added, files changed, anything that looks broken or unfinished. Keep it under fifteen lines. Do not change any other file.",
  }),
]);

function closeTemplates(refocus) {
  const menu = $("tpl-menu"), btn = $("tpl-btn");
  if (!menu || menu.classList.contains("hidden")) return;
  menu.classList.add("hidden");
  if (btn) { btn.setAttribute("aria-expanded", "false"); if (refocus) btn.focus(); }
}

function toggleTemplates(e) {
  e.stopPropagation();
  const menu = $("tpl-menu"), btn = $("tpl-btn");
  if (!menu || !btn) return;
  if (!menu.classList.contains("hidden")) { closeTemplates(false); return; }
  // One menu at a time: THINKING's opens just beside it.
  const eff = $("eff-menu");
  if (eff) eff.classList.add("hidden");
  menu.textContent = "";
  const head = document.createElement("div");
  head.className = "pp-menu-head";
  head.textContent = "TASK TEMPLATES";
  menu.appendChild(head);
  PROP_TEMPLATES.forEach((tpl, i) => {
    const opt = document.createElement("button");
    opt.type = "button";
    opt.className = "tplopt";
    const g = document.createElement("span"); g.className = "g";
    const b = document.createElement("b"); b.textContent = tpl.title;
    const s = document.createElement("small"); s.textContent = tpl.about;
    g.appendChild(b); g.appendChild(s);
    const chip = document.createElement("span"); chip.className = "pk-c"; chip.textContent = tpl.chip;
    opt.appendChild(g); opt.appendChild(chip);
    opt.onclick = (ev) => { ev.stopPropagation(); pickPropTemplate(i).catch(oops); };
    menu.appendChild(opt);
  });
  menu.classList.remove("hidden");
  placeTemplates(menu, innerWidth);
  btn.setAttribute("aria-expanded", "true");
  const first = menu.querySelector(".tplopt");
  if (first) first.focus();
}

/** THINKING's anchor (the pill's right edge) keeps the list inside the window while TEMPLATES sits right of THINKING;
 *  when the row wraps TEMPLATES moves to the left and the list would run off the window's left edge. So it is moved
 *  back by what runs over, 8 px in from either edge. Its width (CSS) never passes the window's less 32 px. */
function placeTemplates(menu, vw) {
  const pad = 8;
  menu.style.right = "";
  const r = menu.getBoundingClientRect();
  if (r.left < pad) menu.style.right = -Math.ceil(pad - r.left) + "px";
  else if (r.right > vw - pad) menu.style.right = Math.ceil(r.right - (vw - pad)) + "px";
}

async function pickPropTemplate(i) {
  const tpl = PROP_TEMPLATES[i];
  if (!tpl) return;
  closeTemplates(false);
  const box = $("prompt");
  if (box.value.trim() && box.value !== tpl.task) {
    const ok = await prompitConfirm("Replace the task?",
      "The task box already holds text. “" + tpl.title + "” replaces it.", "Replace it", true);
    if (!ok) { box.focus(); return; }
  }
  box.value = tpl.task;
  $("when").value = tpl.when;
  if (tpl.at) $("when-at").value = tpl.at;
  if (tpl.hours) $("when-hours").value = String(tpl.hours);
  if (tpl.globs !== undefined) $("when-globs").value = tpl.globs;
  onWhen();
  autoGrow();
  box.focus();
}

// Escape closes it (focus back on the button), and so does a click anywhere outside it. Capture phase, so a control
// that stops its own click (THINKING's pill) still closes it.
document.addEventListener("keydown", (e) => {
  const menu = $("tpl-menu");
  if (e.key === "Escape" && menu && !menu.classList.contains("hidden")) { e.preventDefault(); closeTemplates(true); }
});
document.addEventListener("click", (e) => {
  const menu = $("tpl-menu"), btn = $("tpl-btn");
  if (!menu || menu.classList.contains("hidden")) return;
  if (menu.contains(e.target) || (btn && btn.contains(e.target))) return;
  closeTemplates(false);
}, true);

async function addPropTask() {
  const b = propCurrent();
  const t = AT();
  if (!b) {
    prompitAlert(t
      ? "No Prop works in “" + t.name + "”. Make one for this folder in the roster, or open the folder of the Prop you meant."
      : "Open a folder first, then make a Prop for it.");
    return;
  }
  const box = $("prompt");
  const goal = box.value.trim();
  const when = $("when").value;
  if (!goal) {
    // It used to return here silently, BEFORE the reset at the end, so WHEN
    // stayed armed on "when files change" and the next thing typed overwrote
    // the watcher instead of being queued. That is the reported fault: a task
    // that vanished from the queue and turned up as the watcher's goal.
    prompitAlert(when === "watch"
      ? "Type what the Prop should do when a file changes, then press SET WATCHER."
      : "Type a task first.");
    $("when").value = "now";
    onWhen();
    return;
  }
  // The composer's @ picker lists the ACTIVE TAB's files; the task goes to
  // the Prop on the desk, which is now derived from that same tab — so the
  // two cannot be different projects any more (v11.50). When they could, a
  // picked path was filed against the wrong root and a watcher could never
  // fire (it happened).
  //
  // A tab's project is its NAME — every other site in this file says
  // `t.name`, and `newTab` has never carried a `project` field. So this read
  // `undefined` and the guard NEVER FIRED, from v11.19 until v11.50: the very
  // incident §4.6k records (a path filed against the wrong root, a watcher
  // that could never match) was still reachable the whole time.
  //
  // Kept, though propCurrent() now derives from AT() and this should be
  // unreachable. A guard that cannot fire is what went wrong here; one that
  // stands ready costs nothing and would catch a future re-split.
  if (t && t.name !== b.project) {
    prompitAlert("The open tab is “" + t.name + "” but the Prop on the desk is “" + b.name + "” (" + b.project + "). "
      + "Open that Prop's folder before adding the task.");
    return;
  }
  let r = null;
  const profile = $("when-profile").value || "";
  if (when === "now") {
    r = await post("/api/butler/task", { project: b.project, goal, profile }).catch(() => null);
  } else if (when === "watch") {
    // There is ONE watcher per Prop, so setting it overwrites whatever was
    // there. Silently, that means a task typed with WHEN left on "watch"
    // destroys a rule the operator built earlier, with no undo.
    const prev = b.watch && b.watch.goal ? b.watch.goal : "";
    if (prev && prev !== goal) {
      const ok = await prompitConfirm(
        "Replace the watcher?",
        b.name + " already wakes on a file change and runs:\n\n" + (prev.length > 200 ? prev.slice(0, 200) + "…" : prev)
        + "\n\nThere is one watcher per Prop, so this replaces it. To queue your text as an ordinary task instead, "
        + "set WHEN back to \u201cnow\u201d.",
        "Replace it", true);
      if (!ok) return;
    }
    r = await post("/api/butler/watch", {
      project: b.project, on: true, globs: $("when-globs").value.trim(), goal, profile,
    }).catch(() => null);
  } else {
    r = await post("/api/butler/schedule", {
      project: b.project, goal, kind: when,
      at: $("when-at").value, hours: Number($("when-hours").value), profile,
    }).catch(() => null);
  }
  if (!r || !r.ok) { prompitAlert((r && r.data.error) || "could not add that"); return; }
  box.value = "";
  // The tray goes with it. The chips were the files you MENTIONED, and their
  // paths are already in the goal text that was just queued, so keeping them on
  // screen afterwards would attach them to the NEXT task as well — which is how
  // one accumulated across every task before anything here cleared it.
  if (t) { t.attachments = []; renderTray(); }
  autoGrow();
  // Back to the ordinary case, so the next thing typed is not silently made
  // into a second schedule.
  $("when").value = "now";
  onWhen();
  await refreshProps();
  // A standing trigger is not visible unless its own view is open, and adding
  // one with nothing to show for it reads as nothing having happened. It lives
  // under ACTIVE TASKS, a section of the TASKS view since v12.55.
  if (when !== "now") propView("tasks");
  renderPropSettings();
  renderPropActive();
}
