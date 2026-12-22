// prompit_profiles.ts
// Engine profiles (v11.62): a named engine, sampling and budget bundle, its sanitisers, the precedence a task resolves one by, and the picker that prefers the engine as it stands.
//
// Moved out of prompit_server.ts byte-for-byte (v11.62). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { type PropTask, type PropState, PROFILE_NAME_RE } from "./prompit_propstate.ts";
import { type EngineProfile, type LlamaProfile, type ImageProfile, type ImageOpts, type VideoProfile, type VideoOpts, roundTo1024, LOOP_HANDOFF_FLOOR, state, type LlamaOpts, kvChoiceOf, strataTuneValue, strataBatchMtpValue } from "./prompit_state.ts";
import { sanitizeImageOpts, sanitizeImageDraft, imageModelPath, sdBinary, sdSearchNote } from "./prompit_imagegen.ts";
import { sanitizeVideoOpts, sanitizeVideoDraft, videoRequired, videoFiles, VIDEO_FAMILIES } from "./prompit_videogen.ts";
import { sanitizeOpts, SAMPLING, SAMPLING_DEFAULTS, llama, loadModeOf, LOAD_MODES, engineKindOf, vllmParsersOf, strataKvOf, strataTuneOfOpts } from "./prompit_engine.ts";
import { ggufTensorTypesCached, ggufMostlyType, GGML_TYPE_Q4_K, ggufInfoCached, safetensorsInfoCached, isVideoVaeHeader, ltxVaeRow } from "./prompit_gguf.ts";
import { sanitizeSampling } from "./prompit_request.ts";
import { LOOP_DEFAULT_BUDGET, LOOP_BUDGET_CAPS, LOOP_HANDOFF_TOKENS } from "./prompit_loop.ts";

/** The profile name a task will actually run under: its own, else its
 *  Prop's default, else none. ONE function owns the rule (Sec4.2 #17). */
export function effectiveProfileName(task: PropTask, st: PropState): string | undefined {
  return task.profile || st.profile || undefined;
}

export const PROFILE_MAX = 12;

/** The loop bar's own clamp rule: a missing or nonsensical value is the
 *  default, anything else is held to [1, cap]. */
export function clampBudget(v: unknown, dflt: number, cap: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(n, cap);
}

/** One profile from untrusted input, or null. Names are a closed alphabet
 *  because they become a CSS-adjacent label, an audit token and a task field.
 *  The model name goes through sanitizeOpts, which strips path separators;
 *  existence in the models folder is checked at SAVE and at USE, not here,
 *  because the loader must not drop a profile whose file is merely absent
 *  right now (a models folder on a drive that is not mounted yet). */
export function sanitizeProfile(raw: unknown): EngineProfile | null {
  const o = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  const name = String(o.name ?? "").trim();
  if (!PROFILE_NAME_RE.test(name)) return null;
  // v12.73: a stored Stable diffusion profile (v12.72's) is no profile any more. The state loader made the first one the
  // IMAGE setup and its name an alias of "Pictures" (migrateImageProfiles); the built-in Pictures is made from the setup
  // at every read (engineProfiles), never stored.
  // v12.85: nor is a stored video profile: the built-in Videos is made from the VDO setup at every read, never stored.
  if (o.kind === "image" || o.kind === "video") return null;
  const rawEngine = (o.engine && typeof o.engine === "object") ? o.engine as Record<string, unknown> : {};
  // The model must be NAMED. sanitizeOpts fills a missing model from the
  // engine the operator last started, which is right for the ENGINE panel
  // and wrong here: a profile that silently inherited the current model
  // would load a different file after the operator changed engines.
  if (typeof rawEngine.model !== "string" || !rawEngine.model.replace(/[\\/]/g, "").trim()) return null;
  // v12.69 (U4): the decoding and its file are the profile's own. sanitizeOpts fills both from the engine last started
  // when they are absent, which is right for the ENGINE panel and wrong here: a profile with no draft file took the
  // loaded engine's on every read (the list is sanitised again at each one). Absent is none: Plain, no file.
  const engine = sanitizeOpts({
    ...rawEngine,
    decoding: ["plain", "ngram", "mtp", "draft"].includes(String(rawEngine.decoding)) ? rawEngine.decoding : "plain",
    draft: typeof rawEngine.draft === "string" ? rawEngine.draft : "",
    // v12.75: the load mode too. Absent, sanitizeOpts took the RUNNING engine's at every read; absent is auto now, and a
    // profile from before v12.16 that has only the old mmap switch reads as loadModeOf reads it.
    load: (LOAD_MODES as readonly string[]).includes(String(rawEngine.load)) ? rawEngine.load : rawEngine.mmap === true ? "mmap" : "auto",
  });
  if (!engine.model) return null;
  // Part D: a Pro-Strata profile's own KV QUANT and Pro-Strata settings, used for its start in place of the ENGINE
  // panel's. Absent, the settings are Auto/off and KV QUANT off: what PROMPIT ships, never the live dials (as sampling, below).
  if (engine.engine === "strata") {
    const set = (rawEngine.strataSet && typeof rawEngine.strataSet === "object") ? rawEngine.strataSet as Record<string, unknown> : {};
    const t = (set.tune && typeof set.tune === "object") ? set.tune as Record<string, unknown> : {};
    engine.strataSet = {
      kv: kvChoiceOf(set.kv),
      tune: {
        skip: strataTuneValue("skip", t.skip),
        bias: strataTuneValue("bias", t.bias),
        reserve: strataTuneValue("reserve", t.reserve),
        ram: strataTuneValue("ram", t.ram),
        batch: strataTuneValue("batch", t.batch),
        batchMtp: strataBatchMtpValue(t.batchMtp),
      },
    };
  }
  // v12.75 (review g2 E4): a sampler field the profile lacks reads what PROMPIT ships (SAMPLING_DEFAULTS), never the
  // operator's LIVE dials. Against SAMPLING a stored profile without a temperature took today's at every read (the list
  // is sanitised again at each one) and the profile SAVE and DROP baked the dials into every other profile when they
  // wrote the list back. Absent is the default now, as absent is auto for the load mode above. (ctx, ngl, threads and
  // flash attention are not treated so: sanitizeOpts fills every one when a profile is SAVED, so a stored profile has them.)
  // Next version: PEP COMPACT AT is Pep's alone, so a profile never carries it.
  const { pep_compact_at: _pepOnly, ...s } = sanitizeSampling(o.sampling, SAMPLING_DEFAULTS);
  const b = (o.budget && typeof o.budget === "object") ? o.budget as Record<string, unknown> : {};
  return {
    name, engine,
    sampling: { ...s, max_tokens: SAMPLING.max_tokens },
    budget: {
      minutes: clampBudget(b.minutes, LOOP_DEFAULT_BUDGET.maxMs / 60000, LOOP_BUDGET_CAPS.maxMs / 60000),
      cycles: clampBudget(b.cycles, LOOP_DEFAULT_BUDGET.maxCycles, LOOP_BUDGET_CAPS.maxCycles),
      tokens: roundTo1024(clampBudget(b.tokens, LOOP_DEFAULT_BUDGET.maxTokens, LOOP_BUDGET_CAPS.maxTokens)),
      handoff: Math.max(clampBudget(b.handoff, LOOP_HANDOFF_TOKENS, 1_048_576), LOOP_HANDOFF_FLOOR),
      auto: b.auto === undefined ? true : !!b.auto,
    },
  };
}

/** The list, from the state file. Duplicate names (case-folded) keep the
 *  first; the cap is enforced here too, so a hand-edited file cannot grow it. */
export function sanitizeProfiles(raw: unknown): LlamaProfile[] {
  const out: LlamaProfile[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(raw) ? raw : []) {
    const p = sanitizeProfile(r);
    if (!p || p.kind === "image" || p.kind === "video" || seen.has(p.name.toLowerCase())) continue;
    seen.add(p.name.toLowerCase());
    out.push(p);
    if (out.length >= PROFILE_MAX) break;
  }
  return out;
}

/** The ONE reader of the stored list. The state loader keeps the raw array
 *  (it runs before this file's consts exist); every consumer comes through
 *  here and sees only what sanitizeProfiles admits. Twelve items at most,
 *  so re-sanitising per read costs nothing measurable.
 *  v12.73: the STORED profiles only, all llama.cpp ones. Every list written back to the state file, and the twelve
 *  counted, come from here, so the built-in Pictures is never stored. */
export function storedProfiles(): LlamaProfile[] {
  return sanitizeProfiles(state().engine_profiles);
}

/** v12.73: the built-in image profile's name. A Prop, a task or a schedule on it makes pictures with the IMAGE setup. */
export const PICTURES = "Pictures";

/** v12.73: the IMAGE setup as the engine settings show it, every field held to its range, files not chosen yet "". */
export function imageDraft(): ImageOpts {
  return sanitizeImageDraft(state().image_setup);
}

/** v12.73: the built-in "Pictures" profile, made from the IMAGE setup, or null: the setup does not name its three files,
 *  or a stored llama.cpp profile already has the name (which then keeps it: nothing the operator made is shadowed). */
export function picturesProfile(): ImageProfile | null {
  const image = sanitizeImageOpts(state().image_setup);
  if (!image) return null;
  if (storedProfiles().some((p) => p.name.toLowerCase() === PICTURES.toLowerCase())) return null;
  return { kind: "image", name: PICTURES, image };
}

/** v12.85: the built-in video profile's name. A Prop, a task or a schedule on it makes videos with the VDO setup. */
export const VIDEOS = "Videos";

/** v12.85: the VDO setup as the engine settings show it, every field held to its range, files not chosen yet "". */
export function videoDraft(): VideoOpts {
  return sanitizeVideoDraft(state().video_setup);
}

/** v12.85: the built-in "Videos" profile, made from the VDO setup, or null: the setup does not name the files its family
 *  needs, or a stored llama.cpp profile already has the name (which then keeps it), as for Pictures. */
export function videosProfile(): VideoProfile | null {
  const video = sanitizeVideoOpts(state().video_setup);
  if (!video) return null;
  if (storedProfiles().some((p) => p.name.toLowerCase() === VIDEOS.toLowerCase())) return null;
  return { kind: "video", name: VIDEOS, video };
}

/** Every profile a task, a Prop or a schedule may name: the stored ones, then Pictures (v12.73) and Videos (v12.85)
 *  when each is set up. */
export function engineProfiles(): EngineProfile[] {
  const pics = picturesProfile(), vids = videosProfile();
  return [...storedProfiles(), ...(pics ? [pics] : []), ...(vids ? [vids] : [])];
}

export function profileByName(name: string | undefined): EngineProfile | null {
  if (!name) return null;
  const want = name.toLowerCase();
  const stored = storedProfiles().find((p) => p.name.toLowerCase() === want);
  if (stored) return stored;
  // v12.73: Pictures, by its name or by the name a v12.72 image profile had.
  if (want === PICTURES.toLowerCase() || (state().image_aliases ?? []).some((a) => a.toLowerCase() === want)) return picturesProfile();
  if (want === VIDEOS.toLowerCase()) return videosProfile();
  return null;
}

/** v12.73: why the IMAGE setup makes no pictures now, or null when it does: its three files named and found, sd-cli
 *  found. Said under IMAGE in the engine settings, and the reason no run is offered the image tool. */
export function imageSetupProblem(): string | null {
  const d = imageDraft();
  const missing = [["the image model", d.gen], ["the text encoder", d.encoder], ["the VAE", d.vae]].filter(([, v]) => !v).map(([w]) => w);
  if (missing.length) return `choose ${missing.join(", ")}`;
  for (const f of [d.gen, d.encoder, d.vae]) {
    const p = imageModelPath(f);
    if ("error" in p) return p.error;
  }
  if (!sdBinary()) return `sd-cli (stable-diffusion.cpp) was not found. ${sdSearchNote()}`;
  if (storedProfiles().some((p) => p.name.toLowerCase() === PICTURES.toLowerCase())) {
    return `a profile of yours is named ${PICTURES}, which is the name Props and tasks use for the image model: rename that profile`;
  }
  return null;
}

/** v12.73: the image profile Pump and Prop runs are offered the image tool with, or null: the IMAGE setup is not
 *  complete (imageSetupProblem), or the operator unticked "Pump and Prop may make pictures". Setting the image model up
 *  is the yes (the operator, 26 October 2026). Read at each run's start, so a change applies from the next run. */
export function imageProfileForModels(): ImageProfile | null {
  if (state().images_off === true || imageSetupProblem()) return null;
  return picturesProfile();
}

/** v12.85: why the VDO setup makes no videos now, or null when it does: the files its family needs named and found (and
 *  every optional one it names found), sd-cli found, and the name Videos free. Said under VDO in the engine settings, and
 *  the reason no run is offered the video tool. Whether this sd-cli is new enough is asked when a video is made. */
export function videoSetupProblem(): string | null {
  const d = videoDraft();
  const words: Record<string, string> = { gen: "the video model", vae: "the video VAE", encoder: "the text encoder", audioVae: "the audio VAE" };
  const missing = videoRequired(d.family).filter((k) => !d[k]).map((k) => words[k]);
  if (missing.length) return `choose ${missing.join(", ")} for ${VIDEO_FAMILIES[d.family].label}`;
  for (const f of Object.values(videoFiles(d))) {
    const p = imageModelPath(f!);
    if ("error" in p) return p.error;
  }
  const wrong = videoFileKindProblem(d);
  if (wrong) return wrong;
  if (!sdBinary()) return `sd-cli (stable-diffusion.cpp) was not found. ${sdSearchNote()}`;
  if (storedProfiles().some((p) => p.name.toLowerCase() === VIDEOS.toLowerCase())) {
    return `a profile of yours is named ${VIDEOS}, which is the name Props and tasks use for the video model: rename that profile`;
  }
  return null;
}

/** The video fix map (F6): what a model file is, by its own header, when the header says so plainly, else null (no
 *  verdict, never a refusal). A text encoder: a GGUF that names a tokenizer, or most of whose tensors sit under
 *  `model.layers.` (sd-cli's own conversions carry no keys at all, only that list). A VAE: a safetensors whose header is
 *  one (isVideoVaeHeader). Never told by the file's name; every read is bounded (16 MiB) and cached by file identity. */
export function videoFileKind(abs: string): "encoder" | "vae" | null {
  const info = ggufInfoCached(abs);
  if (info) {
    if (info.tokenizer) return "encoder";
    const t = ggufTensorTypesCached(abs);
    return t && t.tensors && t.textLayers * 2 > t.tensors ? "encoder" : null;
  }
  return isVideoVaeHeader(safetensorsInfoCached(abs)) ? "vae" : null;
}

/** The video fix map (F6): why the files named in this setup are in the wrong rows, or null. The measured failure: every
 *  row set to one file was taken, and sd-cli then crashed seconds in. Refused only on plain evidence: one file in two
 *  rows, a text encoder (by its header) in the model, high-noise or either VAE's row, a VAE (by its header) in the
 *  model, high-noise or encoder's row, or (v12.91) one of LTX-2.5's two VAEs in the other's row. A file whose header says
 *  nothing is never refused here. */
export function videoFileKindProblem(d: VideoOpts): string | null {
  const words: Record<string, string> = { gen: "the video model", high: "the high-noise model", vae: "the video VAE", audioVae: "the audio VAE", encoder: "the text encoder", vision: "the vision tower", connectors: "the connectors" };
  const named = Object.entries(videoFiles(d)) as [string, string][];
  for (let i = 0; i < named.length; i++) {
    for (let j = i + 1; j < named.length; j++) {
      // One name twice; on Windows, where the models folder ignores case, one name in two cases too.
      if (Deno.build.os === "windows" ? named[i][1].toLowerCase() === named[j][1].toLowerCase() : named[i][1] === named[j][1]) return `${named[i][1]} is chosen as both ${words[named[i][0]]} and ${words[named[j][0]]}; each row takes its own file`;
    }
  }
  for (const [k, f] of named) {
    const p = imageModelPath(f);
    if ("error" in p) continue;
    const kind = videoFileKind(p.abs);
    if (kind === "encoder" && ["gen", "high", "vae", "audioVae"].includes(k)) return `${f} is a text encoder, by its own header, but it is chosen as ${words[k]}; choose it under TEXT ENCODER`;
    if (kind === "vae" && ["gen", "high", "encoder"].includes(k)) return `${f} is a VAE, by its own header, but it is chosen as ${words[k]}; choose it under VAE${d.family === "wan" ? "" : " or AUDIO VAE"}`;
    if (kind === "vae" && (k === "vae" || k === "audioVae")) {
      const row = ltxVaeRow(safetensorsInfoCached(p.abs));
      if (row && row !== k) return `${f} is ${row === "vae" ? "a video VAE" : "an audio VAE"}, by its own header, but it is chosen as ${words[k]}; ${row === "vae" ? "choose it under VAE" : d.family === "wan" ? "Wan takes no audio VAE" : "choose it under AUDIO VAE"}`;
    }
  }
  return null;
}

/** The video fix map (F13): a warning for the VDO setup's text encoder, or null. Measured with sd-cli e41fbcf: an LTX-2.5
 *  video made with a Q4_K Gemma 4 encoder ignores the words of its prompt (a cat, a car and a LEGO ship came out as the
 *  same scene), while a Q8_0 made from the same file gives what was asked for. Told by the tensor list only (these files
 *  carry no metadata keys at all), never by the file's name: an encoder most of whose tensors are Q4_K warns. A warning,
 *  not a problem: only Q4_K and Q8_0 were measured, so nothing is refused, and Wan and MiniMax-H3 are not judged. A file
 *  that is not a GGUF, or whose tensor list is not read whole inside the header's bound, gets no verdict. */
export function videoEncoderWarning(): string | null {
  const d = videoDraft();
  if (d.family !== "ltx" || !d.encoder) return null;
  const p = imageModelPath(d.encoder);
  if ("error" in p) return null;
  if (ggufMostlyType(ggufTensorTypesCached(p.abs)) !== GGML_TYPE_Q4_K) return null;
  return `the text encoder ${d.encoder} is mostly Q4_K: its videos are likely to ignore the words of the prompt. Use a Q8_0 text encoder`;
}

/** v12.85: the video profile Pump and Prop runs are offered the video tool with, or null: the VDO setup is not complete
 *  (videoSetupProblem), or the operator unticked "Pump and Prop may make videos". Read at each run's start. */
export function videoProfileForModels(): VideoProfile | null {
  if (state().videos_off === true || videoSetupProblem()) return null;
  return videosProfile();
}

/** Whether the loaded engine already IS this configuration. Compared field
 *  by field on what the launch line is built from; `ts`-style noise is not
 *  in LlamaOpts so a plain JSON comparison of the normalised shape is exact. */
export function engineMatches(loaded: LlamaOpts | null, want: LlamaOpts): boolean {
  if (!loaded) return false;
  // Next version: a vLLM launch line is built from the model folder, CTX and the two parsers (vllmArgs) only; GPU LAYERS,
  // threads and the GGUF settings are not on it, so a difference there is no reason to restart it.
  // Part D: a Pro-Strata line is built from the model, CTX, threads, the vision file, DECODING (and its file), KV QUANT and
  // the four Pro-Strata settings (strataArgs, strataPlan, strataTuneFor); GPU LAYERS, flash attention and MMAP are not on
  // it. KV QUANT and the four are read as the start reads them: a profile's own, else the ENGINE panel's.
  const strata = (o: LlamaOpts) => {
    const t = strataTuneOfOpts(o);
    const batch = typeof t.batch === "number" && t.batch >= 2 ? t.batch : 0;
    return JSON.stringify({
      engine: "strata", model: o.model, ctx: o.ctx, threads: o.threads, mmproj: o.mmproj ?? null, decoding: o.decoding,
      draft: o.decoding === "draft" || o.decoding === "mtp" ? (o.draft ?? null) : null, kv: strataKvOf(o),
      tune: { skip: t.skip, bias: t.bias, reserve: t.reserve, ram: t.ram, batch, batchMtp: batch >= 2 && t.batchMtp === true },
    });
  };
  const norm = (o: LlamaOpts) => engineKindOf(o) === "strata" ? strata(o) : engineKindOf(o) === "vllm" ? JSON.stringify({ engine: "vllm", model: o.model, ctx: o.ctx, parsers: vllmParsersOf(o.parsers) }) : JSON.stringify({
    // The load mode, not the old mmap boolean (v12.16): it is what the launch line is built from.
    model: o.model, ctx: o.ctx, ngl: o.ngl, threads: o.threads, flashAttn: o.flashAttn, load: loadModeOf(o),
    // v12.69 (U4): the file is on the launch line only for Draft model and MTP; one left picked under Plain or
    // ngram-mod starts the same engine, so it is no reason to restart.
    decoding: o.decoding, mmproj: o.mmproj ?? null, draft: o.decoding === "draft" || o.decoding === "mtp" ? (o.draft ?? null) : null,
    // Next version: the engine kind: a llama.cpp profile is not Pro-Strata's engine of the same file.
    engine: engineKindOf(o),
  });
  return norm(loaded) === norm(want);
}

/** Does running this task mean restarting the engine? A task with no profile
 *  never does. A profile whose engine is what is loaded never does. A profile
 *  on a machine where the engine is NOT PROMPIT's own child cannot switch at
 *  all, which is a refusal at run time rather than a switch here. */
export function taskNeedsSwitch(task: PropTask, st: PropState): boolean {
  const p = profileByName(effectiveProfileName(task, st));
  if (!p) return false;
  // v12.72: an image task changes the engine only when it must stop it for the card: PROMPIT's own engine is up and the
  // profile does not keep it loaded. The picker then holds it, like a switch, while any run uses the engine.
  if (p.kind === "image") return !!llama.child && !p.image.keepChat;
  // v12.85: a video task always stops PROMPIT's own engine for the card when it is up: a video model never shares it.
  if (p.kind === "video") return !!llama.child;
  return !(llama.child && engineMatches(llama.opts, p.engine));
}

/**
 * The picker's rule with profiles, PURE so it can be tested. `cands` is every
 * pickable task in queue order; each says whether it would restart the engine.
 * STICKY: prefer the earliest task that runs on the engine as it stands, and
 * only when none can, take the earliest that needs a switch — one reload
 * serves every task waiting for that model instead of one reload per task.
 * A switch is never picked while ANY run is using the engine (`engineFree`
 * false): the operator's own loop must not lose its engine underneath it.
 */
export function pickWithProfiles<T extends { id: number; needsSwitch: boolean }>(cands: T[], engineFree: boolean): T | null {
  let stay: T | null = null;
  let move: T | null = null;
  for (const c of cands) {
    if (!c.needsSwitch) { if (!stay || c.id < stay.id) stay = c; }
    else if (engineFree) { if (!move || c.id < move.id) move = c; }
  }
  return stay ?? move;
}

/** The loop budget a profiled task runs under. The daily ceiling is the outer
 *  wall: a profile's token budget can only NARROW what is left of the day. */
export function profileRunFields(p: LlamaProfile, remainingToday: number): Record<string, unknown> {
  return {
    loop_minutes: p.budget.minutes,
    loop_cycles: p.budget.cycles,
    loop_tokens: Math.min(p.budget.tokens, remainingToday),
    handoff_tokens: p.budget.handoff,
    handoff_auto: p.budget.auto,
    profile_sampling: p.sampling,
  };
}

export class ProfileRefused extends Error { constructor(msg: string) { super(msg); } }
