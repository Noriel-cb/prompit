// prompit_videogen.ts
// Videos (v12.85): stable-diffusion.cpp's sd-cli in its video mode (-M vid_gen), run once per video, for the three families it runs: LTX-2.x (sound made with the picture), Wan 2.x (silent) and MiniMax-H3 (stereo sound, or silent without its audio VAE). The VDO setup and its sanitiser, each family's sizes, frame grid and flags, what a prompt may hold, the .webm a name asks for, the build asked whether it can, and the one function every video is made through.
//
// Written for v12.85. Nothing here may import from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

/* ---- what this is, and the walls around it ----
 *
 * The same walls as a picture's (prompit_imagegen.ts), because it is the same program: sd-cli runs OUTSIDE the Deno
 * sandbox with the operator's rights, so everything it is handed is PROMPIT's choice. The model files the VDO setup names
 * (inside the models folder, never inside a project), a prompt file PROMPIT writes, an EMPTY working folder beside the
 * server, and fixed flags from the upstream documentation of each family (docs/ltx2.md, docs/wan.md, docs/minimax_h3.md).
 * A model supplies only the prompt's words, a size from the family's list, a length and the path the video is written to.
 *
 * What a picture's walls already say holds here: a prompt holding `<` or `>` is refused and `--lora-model-dir ""` is
 * passed, so no LoRA tag can make sd-cli open a file; no path may hold a `%`. Video adds flags that READ files from
 * anywhere on disk (a start or end image, a reference video or audio, a control video, an audio to speak to): none is
 * ever passed (videoArgsRefusal) but, since v12.85 (the operator's choice of 31 October 2026), a start and an end
 * frame: and those only as the sandboxed worker's own PNG copies in the job's folder, made from a PNG the model named
 * in its project and read under its read fences (sandboxPrepPictures), and only when the operator has said the video
 * model takes them (the setup's `frames`). sd-cli never opens a project file.
 *
 * One job at a time WITH the pictures: a video takes the card through the image job's own slot (takeCardTurn, holdCard),
 * so the engine's start gate, START's refusal, the Prop desk's wait, the embedding re-index's wait and STOP ALL cover it
 * as they cover a picture. A video model never shares the card with the text model: PROMPIT's engine is stopped for it
 * and given back, or parked, afterwards (giveBackEngine).
 *
 * The video is WRITTEN by the sandboxed worker, which copies sd-cli's .webm in itself (sandboxPlaceMedia): the bytes are
 * checked to be a WebM by their header, on this side and again on the worker's, and held to VIDEO_MAX_FILE_BYTES. */

import { joinPath, isDir, statSafe, IS_WIN } from "./prompit_core.ts";
import { SCRIPT_DIR, VIDEO_MAX_FILE_BYTES } from "./prompit_config.ts";
import { type LlamaOpts, type VideoOpts, type VideoFamily } from "./prompit_state.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { canonicalRel, writeRefusedReason, rulesFileRefusal, safeTarget, pathRefusalReason } from "./prompit_paths.ts";
import { modelsDir, llama, stopLlama, ENGINE_ENV_BLANKS, confineEngine, readMachineRamMib, readMachineCommitMib } from "./prompit_engine.ts";
import { sandboxPlaceMedia, sandboxPrepPictures } from "./prompit_sandbox.ts";
import { isWebm } from "./prompit_images.ts";
import { broadcast } from "./prompit_wire.ts";
import {
  imageModelName, imageModelPath, sdBinary, sdSearchNote, runSd, sdProgressOf, sdOutOfMemory, imageSeed, imageFailureKey,
  takeCardTurn, holdCard, cardChanged, giveBackEngine, letGoOfCard, type ImageJob, isJobPicture, pictureRefsRefusal,
  sdHelpCaps, type SdHelpCaps,
} from "./prompit_imagegen.ts";

export type { VideoOpts, VideoFamily };

/* ---- the families ---- */

/** What sd-cli's video mode needs and allows for each family, from its documentation. `grid`: a length in frames is
 *  `base + step * k` (LTX 8k+1, Wan 4k+1, MiniMax-H3 17k+5), at least `min`. `audio`: LTX-2.x makes sound with every
 *  video and needs its audio VAE; MiniMax-H3 makes stereo sound when its audio VAE is given and none without; Wan makes
 *  none. The sizes are the documented ones and a few more on the same grid.
 *
 *  The frame rate (v12.85, the operator, 31 October 2026: "60 fps is the standard, if possible"), passed to sd-cli for
 *  every family, since its own default is 24 whatever the model was made at (review: left out, a 5 s Wan video played as
 *  3.4 s). `fpsChoices` are the rates each family can really be made at, `fps` the default:
 *    - LTX-2.x takes the rate INTO the model (sd-cli hands it to the transformer as conditioning), so 60 is made, not
 *      stretched: Lightricks' pipelines condition the transformer at 60 for high rates (packages/ltx-pipelines/docs/
 *      pipelines.md). Their own first pass defaults to 24, and their 48/96 come from a temporal upscaler sd-cli has not
 *      implemented, so 24 stays a choice.
 *    - Wan has no such input: each model is made at one rate, 16 (Wan 2.1, Wan 2.2 A14B; wan/configs/shared_config.py)
 *      or 24 (Wan 2.2 TI2V 5B; wan_ti2v_5B.py). Written at another rate, its frames play too fast or too slow.
 *    - MiniMax-H3: 24 only (sd-cli overrides any other).
 *  `maxFrames` is the most frames a video is made with, on the grid, whatever the rate: the length cap is what it comes
 *  to at the rate chosen (videoMaxSeconds), past which the picture falls apart and the memory runs out.
 *
 *  LTX-2.x since the video fix map (the operator, 2 November 2026): 24 fps by default, 60 kept as a choice, and at most
 *  305 frames. Measured with sd-cli e41fbcf on a 20 GB NVIDIA card: 5 s at 60 took 46 minutes and 18.8 to 19.0 GiB of
 *  card, against 13 to 14 minutes at 24. Past about 37,000 latent cells (1280x736 at 313 frames) sd-cli's LTX2
 *  scheduler merges steps in single precision, and at 481 frames only one of 20 steps ran: grey fog (t37). 305, not
 *  297, so that 5 s at 60 (297 frames) stays reachable: videoMaxSeconds rounds down. The longest lengths are then 5 s at
 *  60 (297 frames, measured) and 12 s at 24 (289 frames). */
export const VIDEO_FAMILIES: Record<VideoFamily, {
  label: string; sizes: readonly string[]; size: string; fps: number; fpsChoices: readonly number[];
  grid: { base: number; step: number; min: number }; maxFrames: number; seconds: number; cfg: number;
  audio: "always" | "optional" | "none";
  /** The video fix map (F4): a size sd-cli does not make as asked, and the size it makes. LTX aligns a size up to a
   *  multiple of 32 (log: "align generation request up 1280x720 to 1280x736 (multiple=32)"), so its list names what is
   *  made; a stored or asked 1280x720 maps to 1280x736. Not assumed for Wan or MiniMax-H3. */
  made?: Readonly<Record<string, string>>;
}> = {
  ltx: { label: "LTX-2.x", sizes: ["1280x736", "736x1280", "960x544", "544x960", "768x512", "512x768"], size: "1280x736", made: { "1280x720": "1280x736", "720x1280": "736x1280" }, fps: 24, fpsChoices: [24, 60], grid: { base: 1, step: 8, min: 9 }, maxFrames: 305, seconds: 5, cfg: 3, audio: "always" },
  wan: { label: "Wan 2.x", sizes: ["832x480", "480x832", "1280x720", "720x1280"], size: "832x480", fps: 16, fpsChoices: [16, 24], grid: { base: 1, step: 4, min: 5 }, maxFrames: 161, seconds: 5, cfg: 6, audio: "none" },
  h3: { label: "MiniMax-H3", sizes: ["864x480", "480x864", "1280x704", "704x1280"], size: "864x480", fps: 24, fpsChoices: [24], grid: { base: 5, step: 17, min: 5 }, maxFrames: 362, seconds: 3, cfg: 1, audio: "optional" },
};

/** The longest a video of this family may be at this rate, in whole seconds (at least 1). PURE. */
export function videoMaxSeconds(family: VideoFamily, fps: number): number {
  return Math.max(1, Math.floor(VIDEO_FAMILIES[family].maxFrames / Math.max(1, fps)));
}
export const VIDEO_FAMILY_NAMES = Object.keys(VIDEO_FAMILIES) as VideoFamily[];
export const VIDEO_STEPS = { min: 1, max: 60, dflt: 20 };
export const VIDEO_CFG = { min: 1, max: 12, dflt: 3 };
/** Videos one run, one task or one /video may make. */
export const VIDEO_PER_TASK = { min: 1, max: 4, dflt: 1 };
/** sd-cli's wall clock per video, in minutes: a video takes many times a picture's. */
export const VIDEO_MINUTES = { min: 1, max: 180, dflt: 60 };
/** A prompt's length at most, as for a picture: about what a model can send. */
export const VIDEO_PROMPT_MAX = 2000;

/** The frames for a length in seconds at a rate, on the family's grid, at least its minimum and at most its most. PURE. */
export function videoFrames(family: VideoFamily, seconds: number, fps: number): number {
  const f = VIDEO_FAMILIES[family];
  const k = Math.max(0, Math.round((seconds * fps - f.grid.base) / f.grid.step));
  return Math.min(f.maxFrames, Math.max(f.grid.min, f.grid.base + f.grid.step * k));
}

const clampNum = (v: unknown, r: { min: number; max: number; dflt: number }, step = 1): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return r.dflt;
  const k = Math.round(n / step) * step;
  return Math.min(r.max, Math.max(r.min, k));
};

/** The VDO setup as the engine settings edit it, from untrusted input: every value held to its range, a file not chosen
 *  yet (or not a model file name) "". Never null, so a setup can be filled in one field at a time; only
 *  sanitizeVideoOpts's complete one makes videos. A size not on the family's list is the family's default; a length is
 *  held to the family's cap. */
export function sanitizeVideoDraft(raw: unknown): VideoOpts {
  const o = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  const family: VideoFamily = (VIDEO_FAMILY_NAMES as string[]).includes(String(o.family)) ? o.family as VideoFamily : "ltx";
  const fam = VIDEO_FAMILIES[family];
  const fps = fam.fpsChoices.includes(Number(o.fps)) ? Number(o.fps) : fam.fps;
  return {
    family,
    gen: imageModelName(o.gen),
    high: family === "wan" ? imageModelName(o.high) : "",
    vae: imageModelName(o.vae),
    audioVae: fam.audio === "none" ? "" : imageModelName(o.audioVae),
    encoder: imageModelName(o.encoder),
    vision: family === "h3" ? imageModelName(o.vision) : "",
    connectors: family === "ltx" ? imageModelName(o.connectors) : "",
    size: fam.sizes.includes(String(o.size)) ? String(o.size) : fam.made?.[String(o.size)] ?? fam.size,
    fps,
    seconds: clampNum(o.seconds, { min: 1, max: videoMaxSeconds(family, fps), dflt: Math.min(fam.seconds, videoMaxSeconds(family, fps)) }),
    steps: clampNum(o.steps, VIDEO_STEPS),
    cfg: Math.round(clampNum(o.cfg, { ...VIDEO_CFG, dflt: fam.cfg }, 0.5) * 10) / 10,
    offload: o.offload === undefined ? true : o.offload === true,
    mmap: o.mmap === undefined ? true : o.mmap === true,
    vaeTiling: o.vaeTiling === undefined ? true : o.vaeTiling === true,
    perTask: clampNum(o.perTask, VIDEO_PER_TASK),
    minutes: clampNum(o.minutes, VIDEO_MINUTES),
    // v12.85: off unless the operator says the model takes a start frame (or a start and an end one).
    frames: o.frames === "start" || o.frames === "both" ? o.frames : "off",
    clipVision: family === "wan" ? imageModelName(o.clipVision) : "",
    ...(o.fast === "off" || o.fast === "fast" ? { fast: o.fast } : {}),
  };
}

/** The files a family cannot make a video without, by the setup's field: the diffusion model, the video VAE and the text
 *  encoder always, and LTX-2.x's audio VAE. PURE. */
export function videoRequired(family: VideoFamily): ("gen" | "vae" | "encoder" | "audioVae")[] {
  return family === "ltx" ? ["gen", "vae", "encoder", "audioVae"] : ["gen", "vae", "encoder"];
}

/** The VDO setup's settings from untrusted input, or null when a file its family needs is not named. */
export function sanitizeVideoOpts(raw: unknown): VideoOpts | null {
  const d = sanitizeVideoDraft(raw);
  return videoRequired(d.family).every((k) => !!d[k]) ? d : null;
}

/** Every file the setup names, by field, for the ones that are named. */
export function videoFiles(o: VideoOpts): Partial<Record<"gen" | "high" | "vae" | "audioVae" | "encoder" | "vision" | "connectors", string>> {
  const out: Partial<Record<"gen" | "high" | "vae" | "audioVae" | "encoder" | "vision" | "connectors", string>> = {};
  for (const k of ["gen", "high", "vae", "audioVae", "encoder", "vision", "connectors"] as const) if (o[k]) out[k] = o[k];
  return out;
}

/** Whether the video this setup makes has sound. PURE. */
export function videoHasAudio(o: VideoOpts): boolean {
  const a = VIDEO_FAMILIES[o.family].audio;
  return a === "always" || (a === "optional" && !!o.audioVae);
}

/** The model files the VDO pickers offer: every .gguf and .safetensors in the models folder and one folder down. Unlike
 *  the IMAGE pickers' none is sorted out by its header: a video family's encoder is a Gemma, a Qwen3-VL or a umT5, its
 *  VAEs, connectors and vision tower are safetensors of their own kinds, and a header PROMPIT cannot read with certainty
 *  must not hide the file the operator downloaded. What each picker takes is said under VDO; sd-cli refuses a wrong one. */
export function listVideoModels(): { name: string; size: number }[] {
  const dir = modelsDir();
  if (!isDir(dir)) return [];
  const out: { name: string; size: number }[] = [];
  const take = (folder: string, prefix: string, depth: number) => {
    let n = 0;
    try {
      for (const e of Deno.readDirSync(folder)) {
        if (++n > 2_000 || out.length >= 400) return;
        const p = joinPath(folder, e.name);
        if (e.isFile && /\.(gguf|safetensors)$/i.test(e.name)) {
          const name = imageModelName(prefix + e.name);
          if (name) out.push({ name, size: statSafe(p)?.size ?? 0 });
        } else if (e.isDirectory && !e.isSymlink && depth === 0 && !e.name.startsWith(".")) take(p, e.name + "/", 1);
      }
    } catch { /* unreadable: nothing here */ }
  };
  take(dir, "", 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/* ---- a request: its prompt, size, length and name ---- */

/** Why a prompt cannot be used, or null: a picture's rules (prompit_imagegen.ts, imagePromptRefusal), in a video's words. */
export function videoPromptRefusal(prompt: string): string | null {
  const p = String(prompt ?? "");
  if (!p.trim()) return "the video has no prompt: describe it in words";
  if (p.length > VIDEO_PROMPT_MAX) return `the prompt is ${p.length} characters; ${VIDEO_PROMPT_MAX} is the most a video prompt may be`;
  if (/[<>]/.test(p)) return "the prompt holds < or >, which PROMPIT refuses in a video prompt (sd-cli reads <lora:...> in one as a file to open); describe the video in words";
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p)) return "the prompt holds a control character";
  return null;
}

/** The size on `list` nearest a width and height that are not on it: the same shape, then the closest proportions, then
 *  the closest area (prompit_imagegen.ts, nearestImageSize, on the family's list). PURE. */
export function nearestVideoSize(list: readonly string[], dflt: string, w: number, h: number): string {
  let best = dflt;
  let score = [Infinity, Infinity];
  for (const s of list) {
    const [sw, sh] = s.split("x").map(Number);
    if (Math.sign(sw - sh) !== Math.sign(w - h)) continue;
    const k = [Math.abs(Math.log((sw / sh) / (w / h))), Math.abs(Math.log((sw * sh) / (w * h)))];
    if (k[0] < score[0] - 1e-9 || (Math.abs(k[0] - score[0]) <= 1e-9 && k[1] < score[1])) { best = s; score = k; }
  }
  return best;
}

/** A size as asked, or the setup's; one off the family's list is the nearest on it (`from` says what was asked); only
 *  what is no size at all is refused. PURE. */
export function parseVideoSize(family: VideoFamily, raw: string | null | undefined, dflt: string): { size: string; w: number; h: number; from?: string } | { error: string } {
  const list = VIDEO_FAMILIES[family].sizes;
  const made = VIDEO_FAMILIES[family].made ?? {};
  const s = (raw ?? "").trim().toLowerCase().replace(/[×*]/g, "x").replace(/\s+/g, "");
  const size = s || (made[dflt] ?? dflt);
  if (!list.includes(size)) {
    const m = /^(\d{1,5})x(\d{1,5})$/.exec(size);
    if (!m || !Number(m[1]) || !Number(m[2])) return { error: `${raw} is not a size a video may be; use one of ${list.join(", ")}` };
    // F4: the nearest is judged on the sizes as asked (1280x720), then given as made (1280x736), so the shape a request
    // asks for picks the same size it did before.
    const asked = (z: string) => Object.keys(made).find((k) => made[k] === z) ?? z;
    const pick = nearestVideoSize(list.map(asked), asked(made[dflt] ?? dflt), Number(m[1]), Number(m[2]));
    const near = made[pick] ?? pick;
    const [w, h] = near.split("x").map(Number);
    return { size: near, w, h, from: size };
  }
  const [w, h] = size.split("x").map(Number);
  return { size, w, h };
}

/** A length as asked, in seconds, held to the family's cap at the setup's rate, or the setup's; and the frames it is made
 *  with, at that rate. PURE. */
export function parseVideoSeconds(o: Pick<VideoOpts, "family" | "seconds" | "fps">, raw: number | null | undefined): { seconds: number; frames: number; fps: number; from?: number } {
  const want = raw === null || raw === undefined || !Number.isFinite(raw) || raw <= 0 ? o.seconds : raw;
  const held = Math.min(videoMaxSeconds(o.family, o.fps), Math.max(1, want));
  const frames = videoFrames(o.family, held, o.fps);
  return { seconds: Math.round((frames / o.fps) * 10) / 10, frames, fps: o.fps, ...(held !== want ? { from: want } : {}) };
}

/** The video fix map (F14): an LTX video past VIDEO_MEMORY_PIXELS (width x height x frames) on a machine short of memory
 *  is refused before sd-cli starts. Run by hand on Ubuntu (11.4 GB of RAM, 4 GB of swap), 1280x736 at 297 frames finished
 *  sampling, then ran the whole machine out of memory in the final decode and froze it until it was restarted (u7); a
 *  cgroup limit did not contain it and swap did not help, so Linux counts RAM only. On Windows the same video finished
 *  with 12 GB of RAM and a 20 GB page file (t46), so Windows counts RAM plus page file. 120 million is what fit (u4, u6:
 *  114 to 117 million) and 280 million what froze; nothing between was run, so these are measured ends, not a limit.
 *  32 GiB on Linux is a guess on the safe side (no Linux machine with more RAM was run); 30 GiB is just under the one
 *  Windows machine that finished. */
export const VIDEO_MEMORY_PIXELS = 120_000_000;
export const VIDEO_MEMORY_MIB = { linux: 32 * 1024, windows: 30 * 1024 } as const;

/** PURE. Why this video is refused for memory, or null: LTX only, over VIDEO_MEMORY_PIXELS, and a memory reading for this
 *  OS that is under its line. A reading that failed (null), or another OS, gives no verdict and no refusal. The words say
 *  what would fit: the longest length at 24 fps at this size, or a smaller size. */
export function videoMemoryRefusal(family: VideoFamily, w: number, h: number, frames: number, fps: number, os: string, memMib: number | null): string | null {
  if (family !== "ltx" || w * h * frames <= VIDEO_MEMORY_PIXELS) return null;
  const line = os === "linux" ? VIDEO_MEMORY_MIB.linux : os === "windows" ? VIDEO_MEMORY_MIB.windows : null;
  if (line === null || memMib === null || !Number.isFinite(memMib) || memMib <= 0 || memMib >= line) return null;
  let fits = 0;
  for (let s = 1; s <= videoMaxSeconds(family, 24); s++) if (w * h * videoFrames(family, s, 24) <= VIDEO_MEMORY_PIXELS) fits = s;
  const what = os === "linux" ? "RAM" : "RAM plus page file";
  const gib = (m: number) => Math.round((m / 1024) * 10) / 10;
  const instead = fits ? `${fits} s or less at 24 fps fits at ${w}x${h}` : `a smaller size fits`;
  return `not started: ${w}x${h} at ${frames} frames (${fps} fps) needs more memory than this machine has (${gib(memMib)} GiB of ${what}, under ${gib(line)} GiB). A video this long ran a 12 GB machine out of memory in its final decode and froze it. ${instead}; nothing was made`;
}

/** Why a video may not be written at `rel` whatever the mode's own rules say, or null: a name that is not .webm (what
 *  sd-cli writes and what the worker checks), and outbox/, where a file is a request for the courier. */
export function videoPathRefusal(rel: string): string | null {
  if (!/\.webm$/i.test(String(rel ?? ""))) return `${rel} is not a video name: a video is written as .webm`;
  const c = canonicalRel(rel).toLowerCase();
  if (c === "outbox" || c.startsWith("outbox/")) return "a video is not written into outbox/, where every file is a request for the courier; write it elsewhere and name it in the request";
  return null;
}

/** Whether the first bytes are a WebM (Matroska) file: prompit_images.ts isWebm, the one check the outbox and the courier
 *  make too (review: three copies were one too many; the sandboxed worker keeps its own, held equal by a test, since it
 *  imports nothing). PURE. */
export function isWebmHead(b: Uint8Array | null): boolean {
  return !!b && isWebm(b);
}

/** One video to make, as a model's ```video block or a task gives it. v12.85: `start` and `end`, PNG pictures in the
 *  project the video begins and ends on, when the setup's `frames` takes them. */
export interface VideoAsk {
  rel: string; prompt: string; size: string | null; seconds?: number | null; start?: string | null; end?: string | null;
  /** The video fix map (F8): the whole prompt taken as the video's words (no block or VIDEO line), so its size and
   *  length are the setup's whatever the words say. */
  fromGoal?: true;
}

/** v12.85: why a start or end frame cannot be taken by this setup, or null. PURE. */
export function videoFramesRefusal(o: Pick<VideoOpts, "frames" | "family">, start: string | null, end: string | null): string | null {
  if (!start && !end) return null;
  if (end && !start) return "an end frame needs a start frame too";
  if (o.frames === "off") return `this VDO setup makes a video from words alone: the operator has not said its ${VIDEO_FAMILIES[o.family].label} model takes a start frame (START FRAME under VDO in the engine settings). Describe the opening in words instead`;
  if (end && o.frames !== "both") return "this VDO setup takes a start frame and no end frame; leave the end frame out";
  return null;
}

/* ---- sd-cli's line for a video ---- */

/** Where every video job's folder is made: beside the server, never in a project, apart from the pictures'. */
export const VIDEO_SCRATCH_DIR = joinPath(SCRIPT_DIR, ".prompit_videos");

/** sd-cli's arguments for a video, PURE: the flags each family's documentation gives, every value PROMPIT's (resolved
 *  paths, clamped numbers, the prompt in a file). Pinned by a test. */
export function videoArgs(o: VideoOpts, f: { files: ReturnType<typeof videoFiles>; promptFile: string; out: string; w: number; h: number; frames: number; seed: number; start?: string; end?: string; clipVision?: string; caps?: Partial<SdHelpCaps> }): string[] {
  const p = f.files;
  // v12.85: the start and end frames (the worker's copies in the job's folder) as each family's documentation gives them:
  // --init-img, and --end-img for both; Wan 2.1's image-to-video models take their CLIP vision file with them.
  const frames: string[] = f.start ? [
    "--init-img", f.start,
    ...(f.end ? ["--end-img", f.end] : []),
    ...(o.family === "wan" && f.clipVision ? ["--clip_vision", f.clipVision] : []),
  ] : [];
  const fast = o.fast ?? "balanced";
  const caps = f.caps;
  const opt: string[] = [];
  if (fast !== "off" && caps) {
    if (caps.sageAttn) opt.push("--sage-attn");
    if (o.vaeTiling && caps.vaeTileSize) opt.push("--vae-tile-size", "512x512");
    if (caps.cacheMode) {
      if (fast === "balanced" && o.steps >= 16) opt.push("--cache-mode", "easycache", "--cache-option", "threshold=0.12,start=0.20,end=0.90");
      else if (fast === "fast" && o.steps >= 10) opt.push("--cache-mode", "easycache", "--cache-option", "threshold=0.20,start=0.15,end=0.90");
    }
  }
  const family: string[] =
    o.family === "ltx" ? [
      "--llm", p.encoder!, "--audio-vae", p.audioVae!,
      ...(p.connectors ? ["--embeddings-connectors", p.connectors] : []),
      "--sampling-method", "euler", "--fps", String(o.fps),
      // The video fix map (F1, F2), measured with sd-cli e41fbcf: flash attention in the TEXT ENCODER made every video
      // blank (white frames, the sound pinned at full scale), so it is off there and left on (auto) for the rest;
      // plain `off` doubled the time and needed 3.5 GB more card. Long or large videos were still blank without the
      // flash-attention K/V scale (t25, t20); with it they are real, at no measurable cost (t35, t38).
      "--flash-attn", "auto,te=off", "--attn-scale", "0.0078125",
    ]
    : o.family === "h3" ? [
      "--llm", p.encoder!,
      ...(p.vision ? ["--llm_vision", p.vision] : []),
      ...(p.audioVae ? ["--audio-vae", p.audioVae] : []),
      "--rng", "cpu", "--fps", String(o.fps),
    ]
    : [
      "--t5xxl", p.encoder!,
      ...(p.high ? ["--high-noise-diffusion-model", p.high, "--high-noise-cfg-scale", String(o.cfg), "--high-noise-sampling-method", "euler", "--high-noise-steps", String(o.steps)] : []),
      "--sampling-method", "euler", "--flow-shift", "3.0", "--fps", String(o.fps),
    ];
  return [
    "-M", "vid_gen",
    "--diffusion-model", p.gen!, "--vae", p.vae!,
    ...family,
    ...frames,
    "--prompt-file", f.promptFile,
    "--cfg-scale", String(o.cfg), "--steps", String(o.steps),
    "-W", String(f.w), "-H", String(f.h), "--video-frames", String(f.frames), "--seed", String(f.seed),
    "--disable-image-metadata",
    "--lora-model-dir", "",
    "-o", f.out,
    ...opt,
    ...(o.offload ? ["--offload-to-cpu"] : []),
    ...(o.mmap ? ["--mmap"] : []),
    ...(o.vaeTiling ? ["--vae-tiling"] : []),
  ];
}

/** Flags that make sd-cli read a file the model could name, or open a door a video never needs: never on a video's line.
 *  The picture's list, and video's own inputs (a reference image, video or audio, a control video, an audio to follow,
 *  an audio encoder for those) and the upscaler that reads a folder. v12.85: the start and end frames (--init-img,
 *  --end-img) and Wan 2.1's CLIP vision file left this list for VIDEO_FRAME_FLAGS, which takes them only as PROMPIT's own
 *  files; `-i`, --init-img's short spelling, stays on it. */
export const VIDEO_NEVER_FLAGS = [
  "--embd-dir", "--rpc-servers", "-r", "--ref-image", "--preview", "--preview-path", "--control-net", "--photo-maker", "--upscale-model", "--taesd",
  "-i", "--ref-video", "--ref-audio", "--ref-video-audio", "--control-video", "--audio", "--audio-encoder",
  "--hires", "--hires-upscalers-dir", "--hires-upscaler", "--mask",
] as const;

/** v12.85: the flags a video may carry only with PROMPIT's own values: a start and an end frame, each the worker's copy in
 *  the job's folder (isJobPicture, named start.png and end.png), and Wan 2.1's CLIP vision, a model file (.safetensors or
 *  .gguf) that is not in the job's folder; an end frame only with a start frame. */
export const VIDEO_FRAME_FLAGS = ["--init-img", "--end-img", "--clip_vision"] as const;

/** Why a video's argv cannot be run, or null: a `%` anywhere (sd-cli reads `%d` in `-o` as a pattern), a flag a video
 *  never passes, a mode that is not vid_gen, an output that is not .webm, or a LoRA folder that is not empty. v12.85: and
 *  a frame flag (VIDEO_FRAME_FLAGS) whose value is not PROMPIT's own. PURE. */
export function videoArgsRefusal(args: string[], jobDir?: string | null): string | null {
  if (args.some((a) => a.includes("%"))) return "a path for the video holds %, which sd-cli reads as a pattern; move PROMPIT or the models folder to a path without one";
  for (const bad of VIDEO_NEVER_FLAGS) if (args.includes(bad)) return `${bad} is never passed to sd-cli for a video`;
  for (const flag of VIDEO_FRAME_FLAGS) {
    const at = args.indexOf(flag);
    if (at < 0) continue;
    if (args.indexOf(flag, at + 1) >= 0) return `${flag} is passed once at most`;
    const v = args[at + 1] ?? "";
    const want = flag === "--init-img" ? "start.png" : flag === "--end-img" ? "end.png" : null;
    if (want) {
      if (!isJobPicture(v, jobDir) || !v.endsWith(want)) return `${flag} names only PROMPIT's own copy of the ${flag === "--init-img" ? "start" : "end"} frame, in the video job's folder`;
    } else if (!/\.(safetensors|gguf)$/i.test(v) || (jobDir && isJobPicture(v, jobDir))) {
      return "--clip_vision names only a model file";
    }
  }
  if (args.includes("--end-img") && !args.includes("--init-img")) return "an end frame is passed only with a start frame";
  const m = args.indexOf("-M");
  if (m < 0 || args[m + 1] !== "vid_gen") return "a video is made only in sd-cli's video mode";
  const o = args.indexOf("-o");
  if (o < 0 || !/\.webm$/i.test(args[o + 1] ?? "")) return "a video is written only as .webm";
  const at = args.indexOf("--lora-model-dir");
  if (at < 0 || args[at + 1] !== "") return "--lora-model-dir must be empty, or a prompt could make sd-cli open a file";
  const cm = args.indexOf("--cache-mode");
  if (cm >= 0 && !/^(easycache|ucache|dbcache|taylorseer|cache-dit|spectrum)$/.test(args[cm + 1] ?? "")) return "--cache-mode must be a known cache mode";
  const co = args.indexOf("--cache-option");
  if (co >= 0 && !/^[A-Za-z0-9_.,=+-]+$/.test(args[co + 1] ?? "")) return "--cache-option carries only safe key=value pairs";
  const vt = args.indexOf("--vae-tile-size");
  if (vt >= 0 && !/^\d{2,4}x\d{2,4}$/i.test(args[vt + 1] ?? "")) return "--vae-tile-size must be WxH";
  return null;
}

/* ---- can this sd-cli make it? ---- */

/** The build each family first came in, upstream (stable-diffusion.cpp's README), for the refusal's words. */
const FAMILY_SINCE: Record<string, string> = { ltx23: "17 May 2026", ltx25: "20 August 2026", h3: "4 August 2026", wan: "6 September 2025" };

/** The flags this setup's line needs sd-cli to know, PURE: video mode, and each family's own. */
export function videoFlagsNeeded(o: VideoOpts, use: { start?: boolean; end?: boolean; clip?: boolean } = {}): string[] {
  // v12.85: and the frame flags this video's line carries.
  const base = ["--video-frames", "--diffusion-model", "--vae", "--prompt-file", "--lora-model-dir", "--cfg-scale", "--steps", "--seed",
    ...(use.start ? ["--init-img"] : []), ...(use.end ? ["--end-img"] : []), ...(use.clip ? ["--clip_vision"] : [])];
  if (o.family === "ltx") return [...base, "--llm", "--audio-vae", "--fps", "--flash-attn", "--attn-scale", ...(o.connectors ? ["--embeddings-connectors"] : [])];
  if (o.family === "h3") return [...base, "--llm", "--rng", "--fps", ...(o.vision ? ["--llm_vision"] : []), ...(o.audioVae ? ["--audio-vae"] : [])];
  return [...base, "--t5xxl", "--flow-shift", "--fps", ...(o.high ? ["--high-noise-diffusion-model", "--high-noise-cfg-scale", "--high-noise-sampling-method", "--high-noise-steps"] : [])];
}

/** Why this sd-cli cannot make this setup's video, from its own --help, or null. `help` is what it printed (both streams).
 *  PURE. A build that knows no video mode, or not a flag this family's line needs, is older than the family. */
export function videoCapabilityRefusal(o: VideoOpts, help: string, use: { start?: boolean; end?: boolean; clip?: boolean } = {}): string | null {
  const since = o.family === "ltx" ? (o.connectors ? FAMILY_SINCE.ltx23 : FAMILY_SINCE.ltx25) : FAMILY_SINCE[o.family];
  const fam = VIDEO_FAMILIES[o.family].label;
  if (!help.includes("vid_gen")) return `this sd-cli has no video mode (vid_gen); a build of stable-diffusion.cpp from ${since} or later makes ${fam} videos`;
  const known = new Set(help.match(/--[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? []);
  const missing = videoFlagsNeeded(o, use).filter((f) => !known.has(f));
  if (missing.length) return `this sd-cli does not know ${missing.join(", ")}, which ${fam} needs; a build of stable-diffusion.cpp from ${since} or later does`;
  return null;
}

/** sd-cli's --help, by the binary and its size and time, so a new build is asked again and an unchanged one is not. */
const helpCache = new Map<string, string>();
/** How long sd-cli may take to print its help. */
export const SD_HELP_TIMEOUT_MS = 30_000;
export function forgetVideoHelpForTest(): void { helpCache.clear(); }

/** What sd-cli says to --help (both streams), or why it could not be asked. Run as a video's sd-cli is: stdin null, the
 *  engine's blanked environment, a job of its own on Windows, a wall clock. */
export async function sdHelp(bin: string): Promise<{ text: string } | { error: string }> {
  const st = statSafe(bin);
  const key = `${bin}|${st?.size ?? 0}|${st?.mtime?.getTime() ?? 0}`;
  const kept = helpCache.get(key);
  if (kept !== undefined) return { text: kept };
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(bin, { args: ["--help"], stdin: "null", stdout: "piped", stderr: "piped", env: ENGINE_ENV_BLANKS }).spawn();
  } catch (e) {
    return { error: `sd-cli could not be asked for its --help: ${redactSecrets(String(e))}` };
  }
  const lease = await confineEngine(child.pid).catch(() => null);
  const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, SD_HELP_TIMEOUT_MS);
  try {
    const out = await child.output();
    const text = (new TextDecoder().decode(out.stdout) + "\n" + new TextDecoder().decode(out.stderr)).slice(0, 200_000);
    if (!text.trim()) return { error: "sd-cli printed nothing for --help" };
    if (helpCache.size > 8) helpCache.clear();
    helpCache.set(key, text);
    return { text };
  } catch (e) {
    return { error: `sd-cli's --help could not be read: ${redactSecrets(String(e))}` };
  } finally {
    clearTimeout(timer);
    try { lease?.release(); } catch { /* the handle is all we hold */ }
  }
}

/* ---- the card ---- */

/** What a video job does with the chat engine, PURE. A video model never shares the card with the text model: PROMPIT's
 *  own engine (up, or starting) is stopped for it when no other run is using it; refused when another run is, or when the
 *  engine on the port is one PROMPIT did not start and so cannot stop; nothing to do when nothing is loaded. */
export function videoCardPlan(f: { child: boolean; external: boolean; others: string[] }): { stop: boolean } | { refuse: string } {
  if (!f.child) {
    return f.external
      ? { refuse: "the engine on the port was not started by PROMPIT, so PROMPIT cannot stop it to make room on the card for the video; stop it yourself and ask again" }
      : { stop: false };
  }
  if (f.others.length) return { refuse: `${f.others.join(", ")} ${f.others.length === 1 ? "is" : "are"} using the engine, and a video needs the card to itself; try again when ${f.others.length === 1 ? "that run has" : "those runs have"} finished` };
  return { stop: true };
}

/** What a caller hands makeVideo beside the ask: the picture's (prompit_imagegen.ts, MakeImageDeps), word for word. */
export interface MakeVideoDeps {
  /** The mode's own refusals for writing `rel`, counted the way that mode counts them; `bytes` 0 before the video exists,
   *  its real size after. Null: it may be written. */
  refuse: (rel: string, bytes: number) => string | null;
  /** The other runs using the engine now, by project, without the one asking. */
  others: () => string[];
  /** Whether something that PROMPIT did not start answers on the engine's port. */
  external: () => Promise<boolean>;
  /** Wait for the engine PROMPIT just started to answer: null when it does, else why not. */
  ready: (signal: AbortSignal) => Promise<string | null>;
  /** The run's (or the task's) stop. */
  signal: AbortSignal;
  /** A line for the run's step log. */
  say?: (line: string) => void;
  /** Leave the chat engine this job stopped parked, for the next task that needs text to start: a Prop on Videos, and a
   *  prompt the decision model sent straight to the video model (the operator, 31 October 2026: no reload between them). */
  lazy?: boolean;
  /** v12.85: the caller's read fences for a start or end frame the request names, counted as a read's are: why it may not
   *  be read, or null. Absent: the request may name none. */
  readRefuse?: (rel: string) => string | null;
}

/** `boundary`: the refusal was a path guard's, charged to containment as a write's is. `tried`: the failure came from
 *  making the video (the card on), not from refusing the ask or a stop. `memory`: it ran out of memory. */
export type MadeVideo =
  | { ok: true; rel: string; bytes: number; w: number; h: number; frames: number; seconds: number; fps: number; audio: boolean; seed: number; ms: number; size: string; restart: string | null; asked?: string; askedSeconds?: number; framed?: "start" | "both"; record: string }
  | { ok: false; error: string; rel: string; restart: string | null; boundary?: boolean; tried?: true; memory?: true };

const mb = (n: number) => (n / (1024 * 1024)).toFixed(1) + " MB";

/* ---- what made a video (the video fix map, F7) ---- */

/** Where each project's last video log is kept: beside the server, never in a project, one file per project. */
export const VIDEO_LOG_DIR = joinPath(SCRIPT_DIR, ".prompit_videologs");
/** The most of sd-cli's lines a kept log holds (the last ones), each already cut to 300 characters by runSd. */
export const VIDEO_LOG_LINES = 2000;

/** The build sd-cli names in its --help ("stable-diffusion.cpp version master-123-abc, commit e41fbcf"), or null. PURE. */
export function sdBuildOf(help: string): string | null {
  const m = /stable-diffusion\.cpp version ([^\s,]{1,80}), commit ([0-9A-Za-z]{1,64})/.exec(help);
  return m ? `${m[1]} (commit ${m[2]})` : null;
}

/** What made a video, for its audit line, PURE: the profile, the steps and CFG, the files by their names in the models
 *  folder (never a full path), and the sd-cli build. The prompt is not in it. */
export function videoRecord(profile: string, o: VideoOpts, build: string | null): string {
  const files = Object.entries(videoFiles(o)).map(([k, v]) => `${k} ${v}`).join(", ");
  return `profile ${profile}, ${VIDEO_FAMILIES[o.family].label}, ${o.steps} steps, cfg ${o.cfg}, files: ${files}, sd-cli ${build ?? "build not stated"}`;
}

/** The kept log's file name for a project: its name in letters, digits, - and _ only (at most 40), and a hash of the
 *  whole name, so two projects never share one and no name can leave the folder or be a reserved Windows name. */
export async function videoLogName(project: string | null): Promise<string> {
  const name = project ?? "";
  const hex = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name)))).slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
  const slug = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "no-project";
  return `${slug}-${hex}.log`;
}

/** Write a project's last video log, redacted again as a whole, through a temp file and a rename. Never throws: a log
 *  that cannot be written is not a failed video. */
async function keepVideoLog(project: string | null, head: string[], lines: string[]): Promise<void> {
  try {
    Deno.mkdirSync(VIDEO_LOG_DIR, { recursive: true });
    const path = joinPath(VIDEO_LOG_DIR, await videoLogName(project));
    const tmp = `${path}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    Deno.writeTextFileSync(tmp, redactSecrets([...head, "---- sd-cli ----", ...lines].join("\n") + "\n"));
    Deno.renameSync(tmp, path);
  } catch { /* best effort */ }
}

/** The same video failure twice in one run or task closes the video tool for the rest of it, as for pictures
 *  (prompit_imagegen.ts, imageFailureGate): counted per ask, only failures from the card on, memory one failure. */
export function videoFailureGate(): { closed: () => string | null; note: (r: MadeVideo) => string | null } {
  const seen = new Set<string>();
  let closed: string | null = null;
  return {
    closed: () => closed,
    note: (r) => {
      if (r.ok || !r.tried || closed !== null) return null;
      const k = imageFailureKey(r);
      if (!seen.has(k)) { seen.add(k); return null; }
      closed = (r.memory ? "the video ran out of memory" : r.error).slice(0, 300);
      return closed;
    },
  };
}

/** The video fix map (F6): a plain sentence for an exit code that means sd-cli crashed, or null. Windows reports a crash as
 *  an NTSTATUS code, which Deno gives as a negative number (0xC0000409 is -1073740791); POSIX as 128 + the signal. The
 *  measured case: a VDO setup with files in the wrong rows crashed 3 to 16 s in with -1073740791. PURE. */
export function sdCrashWords(code: number | null): string | null {
  const what: Record<number, string> = {
    [-1073741819]: "an access violation (0xC0000005)", [-1073740791]: "a fail-fast abort (0xC0000409)",
    [-1073741571]: "a stack overflow (0xC00000FD)", [-1073741795]: "an instruction this processor does not have (0xC000001D)",
    [-1073741515]: "a missing DLL (0xC0000135)", 134: "an abort (SIGABRT)", 139: "a segmentation fault (SIGSEGV)",
  };
  const w = code === null ? undefined : what[code];
  return w ? `sd-cli crashed with ${w}. A file in the wrong VDO row (a VAE as the model, an encoder as a VAE) is one cause; check that each row has the file it asks for` : null;
}

/** The video fix map (F5): sd-cli's lines for one video, read into the job's stage. Every progress bar looks alike, but
 *  only those between `generate_video <W>x<H>x<F>` and `sampling completed` (both printed at the info level, without
 *  -v) are sampling steps: before them a start frame's VAE encode draws one, after them the VAE decode draws its tiles
 *  (1/15 to 15/15 at 768x512). So: "loading" before, the steps between, "decoding" after. Step 1 includes moving the
 *  model to the card (64 s of it, measured), and is said so. sdProgressOf is left as it is: pictures use it too. */
export function videoProgressReader(job: Pick<ImageJob, "stage" | "step" | "of" | "secsPerStep">, rel: string, say: (frame: Record<string, unknown>) => void = broadcast, changed: () => void = cardChanged, project = ""): (line: string) => void {
  let phase: "before" | "sampling" | "after" = "before";
  return (line: string) => {
    if (phase === "before") {
      if (/\bgenerate_video \d+x\d+x\d+/.test(line)) phase = "sampling";
      return;
    }
    if (phase === "sampling" && /\bsampling completed\b/.test(line)) {
      phase = "after";
      job.stage = "decoding"; job.secsPerStep = null; changed();
      say({ event: "LLAMA_LOG", src: "video", severity: "info", is_error: false, payload: `${rel}: sampling done, decoding the frames`, ...(project ? { project } : {}) });
      return;
    }
    if (phase !== "sampling") return;
    const p = sdProgressOf(line);
    if (p && (p.step !== job.step || job.of !== p.of || job.stage !== "drawing")) {
      job.stage = "drawing"; job.step = p.step; job.of = p.of; job.secsPerStep = p.secs; changed();
      say({ event: "LLAMA_LOG", src: "video", severity: "info", is_error: false, payload: `${rel}: step ${p.step}/${p.of}${p.secs ? ` · ${p.secs.toFixed(2)} s/it` : ""}${p.step === 1 ? " (step 1 includes moving the model to the card)" : ""}`, ...(project ? { project } : {}) });
    }
  };
}

/** The first `n` bytes of a file (fewer when it is shorter), read until they are all in or the file ends. */
function readHead(path: string, n: number): Uint8Array | null {
  let f: Deno.FsFile | null = null;
  try {
    f = Deno.openSync(path, { read: true });
    const buf = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const r = f.readSync(buf.subarray(got));
      if (r === null || r === 0) break;
      got += r;
    }
    return buf.subarray(0, got);
  } catch { return null; } finally { try { f?.close(); } catch { /* closed */ } }
}

/* ---- a blank video (the video fix map, F3) ----
 *
 * sd-cli can exit cleanly with a video that is blank: on the measured machine every LTX-2.5 video came out as one white
 * frame repeated, with the sound pinned at full scale, and PROMPIT called it made. Two cheap signals told blank from real
 * on every run measured: the distinct video frames (1 in a blank; every one in a real video, even one held still from a
 * flat start picture: 25 of 25, t17) and the RMS of the 16-bit sound (32754 to 32756 in a blank, 60 to 5688 in a real
 * one). Read from a bounded head of the file only: a quarter of a gigabyte is never pulled into memory. Neither signal
 * catches the grey fog of F2; the frame cap prevents that. */

/** How much of a video's head is read to judge it blank. A blank frame is a few KB, so this holds far more than
 *  VIDEO_BLANK_MIN_FRAMES of them; a real one is 32 to 252 KB a frame, and its first two frames already differ. */
export const VIDEO_BLANK_READ_BYTES = 4 * 1024 * 1024;
/** The fewest video frames read before a video may be judged blank. */
export const VIDEO_BLANK_MIN_FRAMES = 8;
/** Over this RMS (of 32767) the sound is pinned at full scale. */
export const VIDEO_BLANK_RMS = 30000;

/** What a WebM's head shows, PURE: the video frames read and whether every one is byte-identical to the first, and the
 *  RMS of its 16-bit PCM sound (null when it has no such track, or no sample was read). Null when the bytes hold no
 *  video track, so there is no verdict. Any surprise ends the walk with what was read so far; it never throws. */
export function webmHeadLook(b: Uint8Array): { frames: number; same: boolean; rms: number | null } | null {
  // EBML header, Segment, Cluster, BlockGroup, Tracks, TrackEntry and its Audio: walked into. Every other element is
  // stepped over by its size.
  const MASTERS = new Set([0x1a45dfa3, 0x18538067, 0x1f43b675, 0xa0, 0x1654ae6b, 0xae, 0xe1]);
  const tracks: { num: number | null; type: number | null; codec: string | null; depth: number | null }[] = [];
  let frames = 0, same = true, sumSq = 0, samples = 0;
  let first: Uint8Array | null = null;
  const pending: { track: number; data: Uint8Array }[] = [];
  /** A variable-length integer at `at`: its value (the length marker kept for an id, taken off for a size), its length,
   *  and whether a size is "unknown" (every value bit set). */
  const vint = (at: number, keepMarker: boolean): { v: number; len: number; unknown: boolean } | null => {
    if (at >= b.length) return null;
    const lead = b[at];
    let len = 1;
    while (len <= 8 && !(lead & (0x80 >> (len - 1)))) len++;
    if (len > 8 || (keepMarker && len > 4) || at + len > b.length) return null;
    let v = keepMarker ? lead : lead & (0xff >> len);
    let ones = v === (0xff >> len);
    for (let i = 1; i < len; i++) { v = v * 256 + b[at + i]; if (b[at + i] !== 0xff) ones = false; }
    return { v, len, unknown: !keepMarker && ones };
  };
  const uint = (at: number, n: number): number => { let v = 0; for (let i = 0; i < n && i < 8; i++) v = v * 256 + b[at + i]; return v; };
  const block = (at: number, end: number) => {
    const t = vint(at, false);
    if (!t || at + t.len + 3 > end) return;
    if (b[at + t.len + 2] & 0x06) return;            // laced: several frames in one block, not counted
    pending.push({ track: t.v, data: b.subarray(at + t.len + 3, end) });
  };
  let at = 0, guard = 0;
  while (at < b.length && ++guard < 1_000_000) {
    const id = vint(at, true);
    if (!id) break;
    const size = vint(at + id.len, false);
    if (!size) break;
    const body = at + id.len + size.len;
    if (MASTERS.has(id.v)) {
      if (id.v === 0xae) tracks.push({ num: null, type: null, codec: null, depth: null });
      at = body;                                     // walk into it, known size or not
      continue;
    }
    if (size.unknown) break;                         // a leaf of unknown size cannot be stepped over
    const end = body + size.v;
    if (end > b.length) break;                       // cut by the head: what was read so far is the answer
    const tr = tracks[tracks.length - 1];
    if (tr && id.v === 0xd7) tr.num = uint(body, size.v);
    else if (tr && id.v === 0x83) tr.type = uint(body, size.v);
    else if (tr && id.v === 0x86) tr.codec = new TextDecoder().decode(b.subarray(body, Math.min(end, body + 64)));
    else if (tr && id.v === 0x6264) tr.depth = uint(body, size.v);
    else if (id.v === 0xa3 || id.v === 0xa1) block(body, end);
    at = end;
  }
  const video = tracks.find((t) => t.type === 1 && t.num !== null);
  if (!video) return null;
  const pcm = tracks.find((t) => t.type === 2 && t.num !== null && t.codec === "A_PCM/INT/LIT" && t.depth === 16);
  for (const p of pending) {
    if (p.track === video.num) {
      frames++;
      if (!first) first = p.data;
      else if (same && (p.data.length !== first.length || p.data.some((x, i) => x !== first![i]))) same = false;
    } else if (pcm && p.track === pcm.num) {
      for (let i = 0; i + 1 < p.data.length; i += 2) {
        const v = (p.data[i] | (p.data[i + 1] << 8)) << 16 >> 16;
        sumSq += v * v; samples++;
      }
    }
  }
  return { frames, same, rms: samples ? Math.sqrt(sumSq / samples) : null };
}

/** Why this video is blank, or null, PURE: at least VIDEO_BLANK_MIN_FRAMES frames read and every one the same picture,
 *  and, when the setup makes sound, that sound pinned at full scale. A head that shows less is no verdict, never a
 *  refusal. */
export function videoBlankRefusal(look: ReturnType<typeof webmHeadLook>, hasAudio: boolean): string | null {
  if (!look || look.frames < VIDEO_BLANK_MIN_FRAMES || !look.same) return null;
  if (hasAudio && (look.rms === null || look.rms <= VIDEO_BLANK_RMS)) return null;
  return `the video model made a blank video: every one of the ${look.frames} frames read is the same picture${hasAudio ? ", and the sound is pinned at full scale" : ""}. Nothing was saved`;
}

/**
 * Make one video and write it into the project. Every caller comes through here: the loop's `video` verb (Pump and a
 * Prop's task), a Prop on Videos, and a prompt the decision model sent straight to the video model. In order, as a
 * picture's: the request's own refusals (the name, the size, the length, the prompt), the MODE's refusals on the path
 * (deps.refuse), the files and sd-cli, the build asked whether it can, the card (videoCardPlan), sd-cli, the bytes
 * checked, the mode's refusals again with the real size, then the sandboxed worker. Nothing is written by any other
 * path. The chat engine it stopped is given back (or parked) BEFORE it returns or lets go of the card.
 */
export async function makeVideo(project: string | null, root: string, profile: { name: string; video: VideoOpts }, ask: VideoAsk, who: string, deps: MakeVideoDeps): Promise<MadeVideo> {
  const o = profile.video;
  const rel = String(ask.rel ?? "").trim();
  const fail = (error: string): MadeVideo => ({ ok: false, error, rel, restart: null });
  const byName = videoPathRefusal(rel);
  if (byName) return fail(byName);
  const size = parseVideoSize(o.family, ask.size, o.size);
  if ("error" in size) return fail(size.error);
  const len = parseVideoSeconds(o, ask.seconds ?? null);
  const badPrompt = videoPromptRefusal(ask.prompt);
  if (badPrompt) return fail(badPrompt);
  // v12.85: a start and an end frame, judged before anything waits: whether this setup takes them, then each picture's
  // name, the caller's read fences, the path and the size (pictureRefsRefusal). The worker reads them once the card is held.
  const start = ask.start ? String(ask.start).trim() : null, end = ask.end ? String(ask.end).trim() : null;
  {
    const why = videoFramesRefusal(o, start, end);
    if (why) return fail(why);
    const bad = pictureRefsRefusal(root, [start, end].filter((x): x is string => !!x), deps.readRefuse);
    if (bad) return { ok: false, error: bad.error, rel, restart: null, ...(bad.boundary ? { boundary: true } : {}) };
  }
  // BEFORE many minutes are spent, in the write path's order: the mode's own refusals, then the path guards.
  const early = deps.refuse(rel, 0);
  if (early) return fail(early);
  {
    const why = writeRefusedReason(rel) ?? rulesFileRefusal(rel) ?? (safeTarget(root, rel) ? null : pathRefusalReason(root, rel));
    if (why) return { ok: false, error: why, rel, restart: null, boundary: true };
  }
  // F14: before the card is touched. Linux counts RAM, Windows RAM plus page file; a reading that fails refuses nothing.
  {
    const os = IS_WIN ? "windows" : Deno.build.os;
    const mem = os === "windows" ? await readMachineCommitMib().catch(() => null)
      : os === "linux" ? await readMachineRamMib().catch(() => null) : null;
    const why = videoMemoryRefusal(o.family, size.w, size.h, len.frames, len.fps, os, mem);
    if (why) return fail(why);
  }
  const bin = sdBinary();
  if (!bin) return fail(`sd-cli (stable-diffusion.cpp) was not found. ${sdSearchNote()}`);
  // The worker copies the video in from this folder, named on its permission list: a comma there cannot be listed, so it
  // is refused now, before any minute is spent (sandboxPlaceMedia would refuse it at the end).
  if (VIDEO_SCRATCH_DIR.includes(",")) return fail("PROMPIT's folder has a comma in its path, which cannot be put on the sandbox's list; move PROMPIT to a path without one");
  const named = videoFiles(o);
  for (const k of videoRequired(o.family)) if (!named[k]) return fail(`the VDO setup does not name ${k === "audioVae" ? "the audio VAE" : k === "gen" ? "the video model" : k === "vae" ? "the video VAE" : "the text encoder"}, which ${VIDEO_FAMILIES[o.family].label} needs`);
  const files: ReturnType<typeof videoFiles> = {};
  for (const [k, name] of Object.entries(named) as [keyof typeof named, string][]) {
    const at = imageModelPath(name);
    if ("error" in at) return fail(`video profile ${profile.name}: ${at.error}`);
    files[k] = at.abs;
  }
  // v12.85: Wan 2.1's CLIP vision, a file of the models folder as the rest are, only with a start frame.
  let clipAbs = "";
  if (start && o.family === "wan" && o.clipVision) {
    const at = imageModelPath(o.clipVision);
    if ("error" in at) return fail(`video profile ${profile.name}: ${at.error}`);
    clipAbs = at.abs;
  }
  const help = await sdHelp(bin);
  if ("error" in help) return fail(help.error);
  const cannot = videoCapabilityRefusal(o, help.text, { start: !!start, end: !!end, clip: !!clipAbs });
  if (cannot) return fail(cannot);

  // One video (or image) at a time, in the order asked. The wait honours the caller's stop.
  const release = await takeCardTurn(deps.signal, deps.say);
  if (!release) return fail("stopped before the video was made");

  const controller = new AbortController();
  const onStop = () => controller.abort();
  deps.signal.addEventListener("abort", onStop, { once: true });
  const job: ImageJob = { kind: "video", who, project, rel, started: Date.now(), stage: "waiting", step: 0, of: o.steps, secsPerStep: null, stoppedEngine: false, keepChat: false, controller };
  holdCard(job);
  const t0 = Date.now();
  const dir = joinPath(VIDEO_SCRATCH_DIR, `job-${t0}-${crypto.randomUUID().slice(0, 8)}`);
  let restartOpts: LlamaOpts | null = null;
  let result: MadeVideo = fail("the video was not made");
  let tried = false, memory = false;
  // F7: sd-cli's lines (redacted by runSd) and what made the video, kept for the project once sd-cli has run.
  const logLines: string[] = [];
  let ranSd = false;
  const record = videoRecord(profile.name, o, sdBuildOf(help.text));
  try {
    result = await (async (): Promise<MadeVideo> => {
      if (controller.signal.aborted) return fail("stopped before the video was made");
      // An EMPTY folder of this job's own, beside the server; anything an earlier job left is cleared first. v12.85: made
      // before the card is decided, so a start or end frame is read and copied in (by the worker) before the chat engine
      // is stopped for nothing.
      try { Deno.removeSync(VIDEO_SCRATCH_DIR, { recursive: true }); } catch { /* nothing left over */ }
      const work = joinPath(dir, "run");
      Deno.mkdirSync(work, { recursive: true });
      if (start) {
        deps.say?.(`● reading the ${end ? "start and end frames" : "start frame"} for ${rel} from the project`);
        const items = [{ rel: start, out: "start.png" }, ...(end ? [{ rel: end, out: "end.png" }] : [])];
        const got = await sandboxPrepPictures(root, items, dir, controller.signal);
        const bad = got.find((g) => !g.ok);
        if (bad) return { ok: false, error: bad.error ?? `${bad.rel} could not be read`, rel, restart: null, ...(bad.boundary ? { boundary: true } : {}) };
      }
      if (controller.signal.aborted) return fail("stopped before the video was made");
      // The card, decided with the job held, so no other run can take the engine between the look and the stop. An
      // engine that is STARTING is PROMPIT's own and about to take the card: it is stopped, as one that is up.
      const engineUp = !!llama.child || llama.starting;
      const plan = videoCardPlan({ child: engineUp, external: !engineUp && await deps.external(), others: deps.others() });
      if ("refuse" in plan) return fail(plan.refuse);
      tried = true;
      if (plan.stop && llama.opts) {
        restartOpts = { ...llama.opts };
        job.stage = "engine-stop"; job.stoppedEngine = true; cardChanged();
        deps.say?.(`● stopping the chat engine to make room on the card for the video (${llama.opts.model}); ${deps.lazy ? "it starts again when a task needs it" : "it starts again afterwards"}`);
        await stopLlama("restart");
      }
      if (controller.signal.aborted) return fail("stopped before the video was made");

      const promptFile = joinPath(dir, "prompt.txt");
      Deno.writeTextFileSync(promptFile, ask.prompt);
      const out = joinPath(dir, "out.webm");
      const seed = imageSeed();
      const args = videoArgs(o, {
        files, promptFile, out, w: size.w, h: size.h, frames: len.frames, seed,
        ...(start ? { start: joinPath(dir, "start.png") } : {}), ...(end ? { end: joinPath(dir, "end.png") } : {}), ...(clipAbs ? { clipVision: clipAbs } : {}),
        caps: sdHelpCaps(help.text),
      });
      const argsWhy = videoArgsRefusal(args, dir);
      if (argsWhy) return fail(argsWhy);

      job.stage = "loading"; cardChanged();
      const audio = videoHasAudio(o);
      deps.say?.(`● making ${rel} (${size.size}${size.from ? `, the nearest size on the list to the ${size.from} asked` : ""}, ${len.seconds} s${len.from !== undefined ? ` (${len.from} s asked, held to the 1 to ${videoMaxSeconds(o.family, o.fps)} s ${VIDEO_FAMILIES[o.family].label} makes at ${o.fps} fps)` : ""}, ${len.frames} frames at ${len.fps} fps, ${o.steps} steps, ${audio ? "with sound" : "silent"}${start ? (end ? ", from a start and an end frame" : ", from a start frame") : ""}) with ${VIDEO_FAMILIES[o.family].label}`);
      const progress = videoProgressReader(job, rel, broadcast, cardChanged, project ?? "");
      const onLine = (line: string) => { logLines.push(line); if (logLines.length > VIDEO_LOG_LINES) logLines.shift(); progress(line); };
      ranSd = true;
      const ran = await runSd(bin, args, work, o.minutes * 60_000, controller.signal, onLine, "video");
      if (ran.error) {
        memory = !controller.signal.aborted && sdOutOfMemory(ran.error, ran.tail, ran.code ?? null);
        const crash = memory ? null : sdCrashWords(ran.code ?? null);
        return fail(crash ? `${crash}. ${ran.error}` : ran.error);
      }

      // The file, read by its header and its size only: a quarter of a gigabyte is never pulled into memory here.
      const st = statSafe(out);
      if (!st || !st.isFile) return fail(`sd-cli exited without writing the video${ran.tail.length ? ": " + ran.tail.slice(-3).join(" | ") : ""}`);
      if (!isWebmHead(readHead(out, 64))) return fail("sd-cli wrote something that is not a WebM video (was it built with WebM support? It is on by default)");
      if (st.size > VIDEO_MAX_FILE_BYTES) return fail(`the video is ${mb(st.size)}, over the ${mb(VIDEO_MAX_FILE_BYTES)} a video may be; ask for a shorter or smaller one`);
      // The video fix map (F3): a blank is not a video made. Refused through the failure path, so the same blank twice
      // closes the video tool for the run.
      const blank = videoBlankRefusal(webmHeadLook(readHead(out, VIDEO_BLANK_READ_BYTES) ?? new Uint8Array(0)), audio);
      if (blank) return fail(blank);
      // The mode's refusals again, with the size known: a project's max-file-bytes is judged on what will land.
      const late = deps.refuse(rel, st.size);
      if (late) return fail(late);
      job.stage = "writing"; cardChanged();
      const r = await sandboxPlaceMedia(root, rel, out, VIDEO_MAX_FILE_BYTES, controller.signal);
      if (!r.ok) return { ok: false, error: r.error ?? "the sandboxed writer did not write the video", rel, restart: null, ...(r.boundary ? { boundary: true } : {}) };
      return {
        ok: true, rel, bytes: r.bytes ?? st.size, w: size.w, h: size.h, frames: len.frames, seconds: len.seconds, fps: len.fps, audio, seed,
        ms: Date.now() - t0, size: size.size, restart: null, ...(size.from ? { asked: size.from } : {}), ...(len.from !== undefined ? { askedSeconds: len.from } : {}),
        ...(start ? { framed: end ? "both" as const : "start" as const } : {}), record,
      };
    })();
  } catch (e) {
    result = fail(redactSecrets(e instanceof Error ? e.message : String(e)));
  } finally {
    deps.signal.removeEventListener("abort", onStop);
    try { Deno.removeSync(dir, { recursive: true }); } catch { /* already gone */ }
    if (ranSd) {
      await keepVideoLog(project, [
        `PROMPIT video log, ${new Date(t0).toISOString()}: ${rel}`,
        `${size.size}, ${len.frames} frames at ${len.fps} fps; ${record}`,
        `result: ${result.ok ? "made" : "not made: " + result.error}`,
      ], logLines);
    }
    // The engine back as it was (or parked), BEFORE the card is let go.
    const restart = await giveBackEngine(restartOpts, job, deps);
    result = result.ok ? { ...result, restart }
      : { ...result, restart, ...(tried && !controller.signal.aborted ? { tried: true as const } : {}), ...(memory ? { memory: true as const } : {}) };
    letGoOfCard(release);
  }
  return result;
}
