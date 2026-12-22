// prompit_imagegen.ts
// Images (v12.72): stable-diffusion.cpp's sd-cli, run once per image (Qwen-Image 2.1 and models like it). An image profile's settings and their sanitiser, the sizes, what a prompt may hold, the format a name asks for, finding sd-cli, its argv, one run (one at a time, an empty folder beside the server, a wall clock, STOP ALL), the card's hold over the chat engine, and the one function every image is made through.
//
// Written for v12.72, not moved. Nothing here may import from prompit_server.ts: the layering only points DOWN, so
// module init can never meet a binding in its temporal dead zone.

/* ---- what this is, and the walls around it ----
 *
 * sd-cli is a native program and runs OUTSIDE the Deno sandbox, with the operator's rights, as llama-server and Chrome
 * do. So everything it is handed is PROMPIT's choice: the three model files the image profile names (inside the models
 * folder, never inside a project), a prompt file PROMPIT writes, an EMPTY working folder beside the server, and fixed
 * flags. A model supplies only the prompt's words, a size from IMAGE_SIZES and the path the image is written to.
 *
 * The one thing in a prompt that makes sd-cli open a file is the LoRA tag, `<lora:NAME:1>`. Measured on the Windows VM
 * (26 October 2026): `..\` in the tag climbed out of the working folder and opened a file there; read in the source, a
 * leading `\` reaches the drive's root and `\\host\share` the network. Two locks: a prompt holding `<` or `>` is refused
 * before anything starts (imagePromptRefusal), and sd-cli is started with `--lora-model-dir ""`, under which its source
 * never parses the tag at all (measured the same day: both planted files left unopened, against both opened without
 * it). No `--embd-dir`, `--rpc-servers` or preview is ever passed, and no path on the line may hold a `%`, which sd-cli
 * reads in `-o` as a pattern.
 *
 * v12.85 (references and placing, the operator's choices of 31 October 2026): a request may name PNG pictures from its
 * project, as references the image model redraws from (`-r`, with the text encoder's vision projector) or as images
 * placed on the picture after it is made, exactly as they are. sd-cli never opens a project file: the sandboxed worker
 * reads each one under the caller's read fences, checks it is a PNG within hard limits, and writes a plain PNG of its own
 * into the job's folder (sandboxPrepPictures); `-r` names only those copies (sdArgsRefusal). The placed copies are laid
 * on sd-cli's picture by the worker too, in the job's folder alone (sandboxCompose), and the result copied in as a video
 * is (sandboxPlaceMedia), as a PNG of at most PLACED_MAX_FILE_BYTES.
 *
 * The image is WRITTEN by the sandboxed worker (sandboxWrite with `b64`), in every mode and from the page, under the
 * caller's refusals first: the bytes PROMPIT read back from sd-cli's folder are what lands, and the worker takes bytes
 * only when they are the image the name says. */

import { IS_WIN, joinPath, isFile, isDir, statSafe } from "./prompit_core.ts";
import { SCRIPT_DIR, SANDBOX_MAX_FILE_BYTES, PLACED_MAX_FILE_BYTES } from "./prompit_config.ts";
import { state, type LlamaOpts, type ImageOpts } from "./prompit_state.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { isInsideRoot, canonicalRel, writeRefusedReason, rulesFileRefusal, safeTarget, pathRefusalReason } from "./prompit_paths.ts";
import { modelsDir, llama, stopLlama, startLlama, ENGINE_ENV_BLANKS, confineEngine, setEngineStartGate, queryFreeVramMib, parkEngine, vramKind, vramSharedPartFreeMib, sharedPartForModels, sharedFreezeRisk, type FreezeRisk } from "./prompit_engine.ts";
import { sandboxWrite, sandboxPrepPictures, sandboxCompose, sandboxPlaceMedia } from "./prompit_sandbox.ts";
import { imageKind } from "./prompit_images.ts";
import { makeRoomForPicture } from "./prompit_decision.ts";
import { broadcast } from "./prompit_wire.ts";
import { ggufInfoCached, isImageModel, isTextEncoderHeader, isVaeHeader, isVisionEncoder, safetensorsInfoCached } from "./prompit_gguf.ts";

/* ---- an image profile's settings ---- */

/** The sizes an image may be, width x height. A fixed list: the model names one, never a number of its own. */
export const IMAGE_SIZES = ["512x512", "768x768", "1024x1024", "1024x768", "768x1024", "1280x720", "720x1280"] as const;
export const IMAGE_SIZE_DEFAULT = "1024x1024";
export const IMAGE_STEPS = { min: 1, max: 60, dflt: 20 };
export const IMAGE_CFG = { min: 1, max: 12, dflt: 6 };
/** sd-cli's --flow-shift, in steps of 0.5; 0 (the default) passes none and leaves the model's own. LongCat Image's
 *  documentation runs it at 3 (docs/longcat_image.md, read 3 November 2026). */
export const IMAGE_FLOW_SHIFT = { min: 0, max: 10, dflt: 0 };
/** Images one task, one run or one Pep reply may make. */
export const IMAGE_PER_TASK = { min: 1, max: 12, dflt: 4 };
/** sd-cli's wall clock per image, in minutes. 1024x1024 at 20 steps took 92 s on a 20 GB NVIDIA card. */
export const IMAGE_MINUTES = { min: 1, max: 60, dflt: 20 };
/** A prompt's length at most. Qwen-Image's own encoder reads far more; this is about what a model can send. */
export const IMAGE_PROMPT_MAX = 2000;

/** The settings themselves are declared beside EngineProfile in prompit_state.ts, which this file imports. */
export type { ImageOpts };

/** An image model's name as stored: one or two plain segments joined by "/", or "" when it is not one. A colon, `..`,
 *  a leading slash, a control character or a third segment is refused rather than repaired. */
export function imageModelName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const parts = raw.trim().replace(/\\/g, "/").split("/");
  if (parts.length < 1 || parts.length > 2) return "";
  for (const p of parts) {
    // deno-lint-ignore no-control-regex
    if (!p || p === "." || p === ".." || /[\x00-\x1f:*?"<>|%]/.test(p) || /[. ]$/.test(p) || p.length > 160) return "";
  }
  // Step 1 of the IMG families plan (3 November 2026): and .sft, the name FLUX's VAE (ae.sft) is published under.
  if (!/\.(gguf|safetensors|sft)$/i.test(parts[parts.length - 1])) return "";
  return parts.join("/");
}

const clampNum = (v: unknown, r: { min: number; max: number; dflt: number }, step = 1): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return r.dflt;
  const k = Math.round(n / step) * step;
  return Math.min(r.max, Math.max(r.min, k));
};

/** An image profile's settings from untrusted input, or null when one of the three files is not named. */
export function sanitizeImageOpts(raw: unknown): ImageOpts | null {
  const d = sanitizeImageDraft(raw);
  return d.gen && d.encoder && d.vae ? d : null;
}

/** v12.73: the IMAGE setup as the engine settings edit it, from untrusted input: every value held to its range as
 *  sanitizeImageOpts holds it, and a file not chosen yet (or not a model file name) is "". Never null, so a setup can
 *  be filled in one field at a time; only sanitizeImageOpts's complete one makes pictures. */
export function sanitizeImageDraft(raw: unknown): ImageOpts {
  const o = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  const gen = imageModelName(o.gen), encoder = imageModelName(o.encoder), vae = imageModelName(o.vae);
  return {
    gen, encoder, vae,
    steps: clampNum(o.steps, IMAGE_STEPS),
    cfg: Math.round(clampNum(o.cfg, IMAGE_CFG, 0.5) * 10) / 10,
    flowShift: Math.round(clampNum(o.flowShift, IMAGE_FLOW_SHIFT, 0.5) * 10) / 10,
    size: (IMAGE_SIZES as readonly string[]).includes(String(o.size)) ? String(o.size) : IMAGE_SIZE_DEFAULT,
    offload: o.offload === undefined ? true : o.offload === true,
    mmap: o.mmap === undefined ? true : o.mmap === true,
    vaeTiling: o.vaeTiling === true,
    keepChat: o.keepChat === true,
    perTask: clampNum(o.perTask, IMAGE_PER_TASK),
    minutes: clampNum(o.minutes, IMAGE_MINUTES),
    // v12.85: optional; set, a request may name reference pictures.
    vision: imageModelName(o.vision),
    // Step 1 of the IMG families plan: -r with no vision projector; a VISION file wins, so the two are never both on.
    visionBuiltIn: o.visionBuiltIn === true && !imageModelName(o.vision),
    ...(o.fast === "off" || o.fast === "fast" ? { fast: o.fast } : {}),
  };
}

/** Optional speed-acceleration capabilities probed from `sd-cli --help`. PURE. */
export interface SdHelpCaps {
  sageAttn: boolean;
  qwenTurboSigmas: boolean;
  qwenPrefixCache: boolean;
  cacheMode: boolean;
  autoFit: boolean;
  vaeTileSize: boolean;
  extraSampleArgs: boolean;
  resMultistep: boolean;
}

/** Parse optional speed-acceleration capabilities from `sd-cli --help` output. PURE. */
export function sdHelpCaps(help: string): SdHelpCaps {
  const known = new Set(help.match(/--[A-Za-z0-9][A-Za-z0-9_-]*/g) ?? []);
  return {
    sageAttn: known.has("--sage-attn"),
    qwenTurboSigmas: known.has("--sigmas") && help.includes("qwen-image-2.1-turbo"),
    qwenPrefixCache: known.has("--model-args") && help.includes("qwen_image_2_1_prefix_cache"),
    cacheMode: known.has("--cache-mode") && known.has("--cache-option"),
    autoFit: known.has("--auto-fit"),
    vaeTileSize: known.has("--vae-tile-size"),
    extraSampleArgs: known.has("--extra-sample-args") && help.includes("guidance_schedule"),
    resMultistep: /\bres_multistep\b/.test(help),
  };
}

const imgHelpCache = new Map<string, string>();
/** Read `sd-cli --help` once per binary size+mtime for optional capability probing (never fails a run). */
async function probeSdHelpQuiet(bin: string): Promise<string> {
  const st = statSafe(bin);
  const key = `${bin}|${st?.size ?? 0}|${st?.mtime?.getTime() ?? 0}`;
  const kept = imgHelpCache.get(key);
  if (kept !== undefined) return kept;
  let child: Deno.ChildProcess;
  try { child = new Deno.Command(bin, { args: ["--help"], stdin: "null", stdout: "piped", stderr: "piped", env: ENGINE_ENV_BLANKS }).spawn(); }
  catch { return ""; }
  const lease = await confineEngine(child.pid).catch(() => null);
  const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 15_000);
  try {
    const out = await child.output();
    const text = (new TextDecoder().decode(out.stdout) + "\n" + new TextDecoder().decode(out.stderr)).slice(0, 200_000);
    if (text.trim()) { if (imgHelpCache.size > 8) imgHelpCache.clear(); imgHelpCache.set(key, text); }
    return text;
  } catch { return ""; } finally { clearTimeout(timer); try { lease?.release(); } catch { /* done */ } }
}

/** Inside a registered project, by its own path or the path it really resolves to. A model can write there, and what is
 *  there would be read by sd-cli with the operator's rights. */
function insideAProject(p: string): boolean {
  let real = p;
  try { real = Deno.realPathSync(p); } catch { /* the lexical path is still checked */ }
  return Object.values(state().projects ?? {}).some((root) => isInsideRoot(root, p) || isInsideRoot(root, real));
}

/** Where an image model file is, or why it cannot be used. */
export function imageModelPath(name: string): { abs: string } | { error: string } {
  const clean = imageModelName(name);
  if (!clean) return { error: `"${String(name).slice(0, 80)}" is not a model file name` };
  const dir = modelsDir();
  const abs = clean.split("/").reduce((a, seg) => joinPath(a, seg), dir);
  if (!isFile(abs)) return { error: `${clean} is not in the models folder (${dir})` };
  if (insideAProject(abs)) return { error: `${clean} is inside a project folder, where a model can write; PROMPIT will not hand it to sd-cli` };
  return { abs };
}

/** What a file looks like by its own header (v12.73): "gen" an image model (a GGUF with no tokenizer, not a vision
 *  encoder), "encoder" a text encoder Qwen-Image takes, "vae" a safetensors VAE, and (v12.85) "vision" a vision
 *  projector (an mmproj GGUF), which reference pictures need; null anything else (chat models, MTP heads, a header that
 *  could not be read). Step 1 of the IMG families plan (the operator, 3 November 2026): MODEL, TEXT ENCODER and VAE
 *  offer every file and this only puts the likely ones first, since the other families' files (a safetensors model, a
 *  Qwen3, Mistral or Gemma encoder, FLUX's VAE) are not Qwen-Image's; VISION still takes only a vision projector. */
export type ImageFileKind = "gen" | "encoder" | "vae" | "vision";
export function imageFileKind(path: string): ImageFileKind | null {
  if (/\.gguf$/i.test(path)) {
    const info = ggufInfoCached(path);
    return isImageModel(info) ? "gen" : isTextEncoderHeader(info) ? "encoder" : info && isVisionEncoder(info) ? "vision" : null;
  }
  if (/\.(safetensors|sft)$/i.test(path)) return isVaeHeader(safetensorsInfoCached(path)) ? "vae" : null;
  return null;
}

/** The model files the IMAGE editor offers: .gguf, .safetensors and .sft in the models folder and one folder down, each
 *  with what its header looks like (imageFileKind; null when it looks like none of them, and still listed). */
export function listImageModels(): { name: string; size: number; kind: ImageFileKind | null }[] {
  const dir = modelsDir();
  if (!isDir(dir)) return [];
  const out: { name: string; size: number; kind: ImageFileKind | null }[] = [];
  const take = (folder: string, prefix: string, depth: number) => {
    let n = 0;
    try {
      for (const e of Deno.readDirSync(folder)) {
        if (++n > 2_000 || out.length >= 400) return;
        const p = joinPath(folder, e.name);
        if (e.isFile && /\.(gguf|safetensors|sft)$/i.test(e.name)) {
          const name = imageModelName(prefix + e.name);
          if (name) out.push({ name, size: statSafe(p)?.size ?? 0, kind: imageFileKind(p) });
        } else if (e.isDirectory && !e.isSymlink && depth === 0 && !e.name.startsWith(".")) take(p, e.name + "/", 1);
      }
    } catch { /* unreadable: nothing here */ }
  };
  take(dir, "", 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/* ---- a request: its prompt, size and format ---- */

/** Why a prompt cannot be used, or null. `<` and `>` are refused because sd-cli reads `<lora:...>` as a file to open
 *  (the header above); the operator's words to the model say so, so a model can describe its image without them. */
export function imagePromptRefusal(prompt: string): string | null {
  const p = String(prompt ?? "");
  if (!p.trim()) return "the image has no prompt: describe the picture in words";
  if (p.length > IMAGE_PROMPT_MAX) return `the prompt is ${p.length} characters; ${IMAGE_PROMPT_MAX} is the most an image prompt may be`;
  if (/[<>]/.test(p)) return "the prompt holds < or >, which PROMPIT refuses in an image prompt (sd-cli reads <lora:...> in one as a file to open); describe the picture in words";
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p)) return "the prompt holds a control character";
  return null;
}

/** v12.74: the size on the list nearest a width and height that are not on it: the same shape (wider, taller or
 *  square), then the closest proportions, then the closest area. 1920x1080 is 1280x720, 768x512 is 1024x768, 2048x2048
 *  is 1024x1024. Every shape has a size on the list. PURE. */
export function nearestImageSize(w: number, h: number): string {
  let best = IMAGE_SIZE_DEFAULT as string;
  let score = [Infinity, Infinity];
  for (const s of IMAGE_SIZES) {
    const [sw, sh] = s.split("x").map(Number);
    if (Math.sign(sw - sh) !== Math.sign(w - h)) continue;
    const k = [Math.abs(Math.log((sw / sh) / (w / h))), Math.abs(Math.log((sw * sh) / (w * h)))];
    if (k[0] < score[0] - 1e-9 || (Math.abs(k[0] - score[0]) <= 1e-9 && k[1] < score[1])) { best = s; score = k; }
  }
  return best;
}

/** A size as asked ("1024x768", "1024×768"), or the default; or why not. v12.74: a width and height that are not on the
 *  list are the nearest size that is (nearestImageSize), and `from` says what was asked; only what is no size at all is
 *  refused. On the Windows VM (27 October 2026) three asks for 1920x1080 and 768x512 were refused and asked again. */
export function parseImageSize(raw: string | null | undefined, dflt: string): { size: string; w: number; h: number; from?: string } | { error: string } {
  const s = (raw ?? "").trim().toLowerCase().replace(/[×*]/g, "x").replace(/\s+/g, "");
  const size = s || dflt;
  if (!(IMAGE_SIZES as readonly string[]).includes(size)) {
    const m = /^(\d{1,5})x(\d{1,5})$/.exec(size);
    if (!m || !Number(m[1]) || !Number(m[2])) return { error: `${raw} is not a size an image may be; use one of ${IMAGE_SIZES.join(", ")}` };
    const near = nearestImageSize(Number(m[1]), Number(m[2]));
    const [w, h] = near.split("x").map(Number);
    return { size: near, w, h, from: size };
  }
  const [w, h] = size.split("x").map(Number);
  return { size, w, h };
}

/** The format a name asks for, by its extension: what sd-cli writes and what the worker checks the bytes against. */
export function imageFormatOf(rel: string): "png" | "jpg" | "webp" | null {
  const m = /\.(png|jpe?g|webp)$/i.exec(String(rel ?? ""));
  if (!m) return null;
  const e = m[1].toLowerCase();
  return e === "jpeg" ? "jpg" : e as "png" | "jpg" | "webp";
}

/** Why an image may not be written at `rel` whatever the mode's own rules say, or null: a name with no image extension,
 *  and outbox/, where a file is a request for the courier (a request names its image by its path instead). */
export function imagePathRefusal(rel: string): string | null {
  if (!imageFormatOf(rel)) return `${rel} is not an image name: an image is written as .jpg or .png (a big PNG is over the 2 MB a file may be, so use .jpg from 1024 up)`;
  const c = canonicalRel(rel).toLowerCase();
  if (c === "outbox" || c.startsWith("outbox/")) return "an image is not written into outbox/, where every file is a request for the courier; write it elsewhere and name it in the request";
  return null;
}

/** v12.85: a picture placed on the image after it is made: a PNG in the project, where it stands (one of PLACE_ANCHORS)
 *  and its width as a share of the picture's (1 to 100), or null for its own size. */
export interface PlaceAsk { rel: string; at: string; width: number | null }

/** One image to make, as a model's ```image block or the page's form give it. v12.85: `refs`, PNG pictures in the project
 *  the image model redraws from; `places`, PNG pictures laid on the result exactly as they are. */
export interface ImageAsk { rel: string; prompt: string; size: string | null; refs?: string[]; places?: PlaceAsk[] }

/** v12.85 (review): why the setup's VISION cannot be used now, or null (none set, or its file is where sd-cli would be
 *  handed it). References are offered to models only while imageTakesRefs says so, and IMG says so when not. */
export function imageVisionProblem(o: Pick<ImageOpts, "vision">): string | null {
  if (!o.vision) return null;
  const at = imageModelPath(o.vision);
  return "error" in at ? `VISION: ${at.error}` : null;
}

/** Whether a request may name reference pictures: a VISION file that can be used, or (Step 1 of the IMG families plan)
 *  VISION set to "built into the model". PURE but for imageVisionProblem's look at the file. */
export function imageTakesRefs(o: Pick<ImageOpts, "vision" | "visionBuiltIn">): boolean {
  return o.visionBuiltIn === true || (!!o.vision && !imageVisionProblem(o));
}

/** v12.85: references an image may name, and pictures it may have placed on it, at most. */
export const IMAGE_REFS_MAX = 3;
export const IMAGE_PLACES_MAX = 4;
/** The largest reference or placed picture read, as a file: the worker's own limit (PNG_MAX_FILE_BYTES, pinned). */
export const PICTURE_REF_MAX_BYTES = 16 * 1024 * 1024;

/** Where a placed picture may stand: the sandboxed worker's own list (PLACE_ANCHORS in prompit_writer.ts, pinned). */
export const PLACE_ANCHORS = ["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"] as const;

/** An anchor as a model may write it ("bottom right", "Top-Left", "centre", "middle", "top-center"), as PLACE_ANCHORS
 *  spells it, or null. PURE. */
export function placeAnchor(raw: string | null | undefined): string | null {
  const s = String(raw ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/centre|middle/g, "center");
  if (!s) return null;
  const parts = s.split("-").filter((p) => p && p !== "center");
  if (parts.length > 2 || parts.some((p) => !["top", "bottom", "left", "right"].includes(p))) return null;
  const v = parts.filter((p) => p === "top" || p === "bottom"), h = parts.filter((p) => p === "left" || p === "right");
  if (v.length > 1 || h.length > 1) return null;
  const a = v[0] && h[0] ? `${v[0]}-${h[0]}` : v[0] || h[0] || "center";
  return (PLACE_ANCHORS as readonly string[]).includes(a) ? a : null;
}

/** Why `rel` cannot be a reference, a start or end frame, or a picture to place, before anything reads it: a name that is
 *  not .png (PNG only, by the operator's choice: every format taken is one more decoder in reach), or no name. PURE. */
export function pictureRefRefusal(rel: string): string | null {
  const r = String(rel ?? "").trim();
  if (!r) return "no picture was named";
  if (!/\.png$/i.test(r)) return `${r} is not a PNG: a reference or a picture to place is a .png in the project (save it as PNG first)`;
  return null;
}

/** v12.85: every picture a request names from its project, checked BEFORE the card is taken: its name, the caller's read
 *  fences (`readRefuse`, which charges a fence as a read's is charged; absent, nothing is read), that it is a plain file
 *  inside the project, and its size. The first refusal, or null; `boundary` when a path guard refused. */
export function pictureRefsRefusal(root: string, rels: string[], readRefuse: ((rel: string) => string | null) | undefined): { error: string; boundary?: true } | null {
  if (!rels.length) return null;
  if (!readRefuse) return { error: "this caller reads no pictures from the project, so none may be named" };
  for (const rel of rels) {
    const byName = pictureRefRefusal(rel);
    if (byName) return { error: byName };
    const fenced = readRefuse(rel);
    if (fenced) return { error: `${rel}: ${fenced}` };
    const at = safeTarget(root, rel);
    if (!at) return { error: pathRefusalReason(root, rel), boundary: true };
    const st = statSafe(at);
    if (!st || !st.isFile) return { error: `${rel} is not a file in the project` };
    if (st.size > PICTURE_REF_MAX_BYTES) return { error: `${rel} is ${mb(st.size)}; a reference or a picture to place may be ${mb(PICTURE_REF_MAX_BYTES)} at most` };
  }
  return null;
}

/* ---- sd-cli ---- */

export const SD_DEFAULT_DIR = IS_WIN ? "C:\\sd.cpp" : "/usr/local/bin";

function runnable(p: string): boolean {
  const s = statSafe(p);
  return !!s && s.isFile && (IS_WIN || ((s.mode ?? 0) & 0o111) !== 0);
}

/** The folders sd-cli is looked for in when no path is set: its default, beside PROMPIT, and off Windows ~/sd.cpp. */
export function sdHomes(): string[] {
  const homes = [SD_DEFAULT_DIR];
  if (!IS_WIN) {
    let home: string | undefined;
    try { home = Deno.env.get("HOME"); } catch { home = undefined; }
    if (home && home.startsWith("/")) homes.push(joinPath(home, "sd.cpp"));
    homes.push("/opt/sd.cpp");
  }
  homes.push(SCRIPT_DIR);
  return homes;
}

/** sd-cli, or null. A set path wins (`sd_binary`); never one inside a project, where a model can write. */
export function sdBinary(): string | null {
  const exe = IS_WIN ? "sd-cli.exe" : "sd-cli";
  const set = state().sd_binary;
  // A set path is judged again at every use, as when it was set: a hand-edited state file names no other program.
  const candidates: string[] = set && !sdBinaryRefusal(set) ? [set] : [];
  for (const h of sdHomes()) for (const sub of ["", "bin", joinPath("build", "bin")]) candidates.push(sub ? joinPath(joinPath(h, sub), exe) : joinPath(h, exe));
  for (const c of candidates) if (runnable(c) && !insideAProject(c)) return c;
  return null;
}

/** Why `p` cannot be set as sd-cli's path, or null ("" clears it, and is null). A full local path to a program named
 *  sd-cli, there and runnable, never inside a project, where a model can write; no `%`, no network share. */
export function sdBinaryRefusal(p: string): string | null {
  const s = p.trim();
  if (!s) return null;
  // deno-lint-ignore no-control-regex
  if (s.length > 1000 || /[\x00-\x1f%]/.test(s)) return "that is not a path PROMPIT will run";
  if (!(IS_WIN ? /^[A-Za-z]:[\\/]/.test(s) : s.startsWith("/"))) return `give the full path${IS_WIN ? ", starting with the drive letter" : ""}`;
  const base = s.split(/[\\/]/).pop() ?? "";
  const exe = IS_WIN ? "sd-cli.exe" : "sd-cli";
  if (base.toLowerCase() !== exe) return `${base.slice(0, 80)} is not ${exe}, stable-diffusion.cpp's program`;
  if (!runnable(s)) return `${s} is not there, or cannot be run`;
  if (insideAProject(s)) return `${s} is inside a project folder, where a model can write; PROMPIT will not run it`;
  return null;
}

export function sdSearchNote(): string {
  return `Looked in ${sdHomes().join(", ")} (and their bin folders). Set its full path under IMAGE in the engine settings.`;
}

/** Where every image job's folder is made: beside the server, never in a project. Emptied as each job ends. */
export const IMAGE_SCRATCH_DIR = joinPath(SCRIPT_DIR, ".prompit_images");

/** sd-cli's arguments, PURE. Every value is PROMPIT's: the files are resolved paths, the numbers clamped, the prompt in
 *  a file. `--lora-model-dir ""` switches the LoRA tag off (the header above). Pinned by a test. v12.85: with `refs` (the
 *  worker's copies in the job's folder) the vision projector and one `-r` each, in order, as Qwen-Image 2.1's
 *  documentation gives them (docs/qwen_image_2.1.md); without, the line is as it was. Step 1 of the IMG families plan:
 *  with `refs` and no `vision` (VISION "built into the model"), the `-r` lines alone, as FLUX.2's and FLUX.3's
 *  documentation gives them (docs/flux2.md, docs/flux3.md). */
export function sdArgs(o: ImageOpts, f: { gen: string; encoder: string; vae: string; promptFile: string; out: string; w: number; h: number; seed: number; refs?: string[]; vision?: string; caps?: Partial<SdHelpCaps>; skipOffload?: boolean }): string[] {
  const refs = f.refs ?? [];
  const fast = o.fast ?? "balanced";
  const caps = f.caps;
  const opt: string[] = [];
  if (fast !== "off" && caps) {
    if (caps.sageAttn) opt.push("--sage-attn");
    if (caps.qwenTurboSigmas && /qwen[-_]?image[-_]?2\.1[-_]?turbo/i.test(o.gen) && o.steps <= 12) opt.push("--sigmas", "qwen-image-2.1-turbo");
    if (caps.qwenPrefixCache && /qwen[-_]?image[-_]?2\.1/i.test(o.gen)) opt.push("--model-args", "qwen_image_2_1_prefix_cache=true");
    if (fast === "fast" && caps.cacheMode && o.steps >= 6) opt.push("--cache-mode", "easycache", "--cache-option", "threshold=0.15,start=0.25,end=0.85");
  }
  return [
    "--diffusion-model", f.gen, "--vae", f.vae, "--llm", f.encoder,
    ...(refs.length && f.vision ? ["--llm_vision", f.vision] : []),
    ...refs.flatMap((r) => ["-r", r]),
    "--prompt-file", f.promptFile,
    "--cfg-scale", String(o.cfg), "--sampling-method", "euler", "--steps", String(o.steps),
    // Step 1 of the IMG families plan: only when set, so every setup saved before keeps its line.
    ...(o.flowShift > 0 ? ["--flow-shift", String(o.flowShift)] : []),
    "-W", String(f.w), "-H", String(f.h), "--seed", String(f.seed),
    "--disable-image-metadata",
    "--lora-model-dir", "",
    "-o", f.out,
    ...opt,
    ...(o.offload && !f.skipOffload ? ["--offload-to-cpu"] : []),
    ...(o.mmap ? ["--mmap"] : []),
    ...(o.vaeTiling ? ["--vae-tiling"] : []),
  ];
}

/** v12.85: whether `p` is one of the worker's copies in `jobDir` (ref-N, start, end): a picture sd-cli may be handed. PURE. */
export function isJobPicture(p: string, jobDir: string | null | undefined): boolean {
  if (!jobDir) return false;
  const cut = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  if (cut <= 0) return false;
  const norm = (d: string) => d.replace(/\\/g, "/").replace(/\/+$/, "");
  return norm(p.slice(0, cut)) === norm(jobDir) && /^(ref-[0-9]|start|end)\.png$/.test(p.slice(cut + 1));
}

/** Why an argv cannot be run, or null: a `%` anywhere (sd-cli reads `%d` in `-o` as a pattern, and a folder name may
 *  carry one), a flag PROMPIT never passes, or a value on its line that is not one of ours. v12.85: `-r` only when every
 *  one names a worker's copy in `jobDir` (isJobPicture); `--ref-image`, its long spelling, and every flag that would make
 *  a picture read another file, never. Step 1 of the IMG families plan: `-r` no longer needs the vision projector on the
 *  line (FLUX.2 and FLUX.3 take it alone); what sd-cli may open is unchanged, the worker's copies only. */
export function sdArgsRefusal(args: string[], jobDir?: string | null): string | null {
  if (args.some((a) => a.includes("%"))) return "a path for the image holds %, which sd-cli reads as a pattern; move PROMPIT or the models folder to a path without one";
  for (const bad of ["--embd-dir", "--rpc-servers", "--ref-image", "--preview", "--preview-path", "--control-net", "--photo-maker", "--upscale-model", "--taesd", "-i", "--init-img", "--end-img", "--mask", "--control-image"]) {
    if (args.includes(bad)) return `${bad} is never passed to sd-cli`;
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "-r") continue;
    if (!isJobPicture(args[i + 1] ?? "", jobDir)) return "-r names only PROMPIT's own copy of a reference picture, in the image job's folder";
  }
  const at = args.indexOf("--lora-model-dir");
  if (at < 0 || args[at + 1] !== "") return "--lora-model-dir must be empty, or a prompt could make sd-cli open a file";
  const cm = args.indexOf("--cache-mode");
  if (cm >= 0 && !/^(easycache|ucache|dbcache|taylorseer|cache-dit|spectrum)$/.test(args[cm + 1] ?? "")) return "--cache-mode must be a known cache mode";
  const ma = args.indexOf("--model-args");
  if (ma >= 0 && !/^[A-Za-z0-9_]+=[A-Za-z0-9_.,-]+$/.test(args[ma + 1] ?? "")) return "--model-args carries only safe key=value flags";
  return null;
}

/** The step sd-cli is on, from a progress line ("|====>   | 5/20 - 3.10s/it"), or null. v12.75: and its speed, in
 *  seconds a step (sd-cli prints it/s instead when a step takes under a second), or null when it gives none usable. */
export function sdProgressOf(line: string): { step: number; of: number; secs: number | null } | null {
  const m = /(\d+)\/(\d+)\s*-\s*([\d.]+)\s*(s\/it|it\/s)/.exec(line);
  if (!m) return null;
  const step = Number(m[1]), of = Number(m[2]), v = Number(m[3]);
  const secs = Number.isFinite(v) && v > 0 ? (m[4] === "s/it" ? v : 1 / v) : null;
  return of > 0 && step <= of ? { step, of, secs } : null;
}

/* ---- the job: one at a time, and its hold over the card ---- */

export interface ImageJob {
  /** v12.85: what holds the card. A video (prompit_videogen.ts) takes the same one-job slot, so everything that waits for
   *  an image (START, the Prop desk, the embedding re-index, STOP ALL) waits for a video as well. */
  kind: "image" | "video";
  who: string;
  project: string | null;
  rel: string;
  started: number;
  /** The video fix map (F5): "decoding", a video's VAE decode after sampling, a video's only. */
  stage: "waiting" | "engine-stop" | "loading" | "drawing" | "decoding" | "writing" | "engine-start";
  step: number;
  of: number;
  /** v12.75: sd-cli's speed at the last step, in seconds a step; null before the first. */
  secsPerStep: number | null;
  /** PROMPIT stopped its own engine for this job and will start it again. */
  stoppedEngine: boolean;
  /** The profile keeps the chat engine loaded: the operator has said both fit on the card, so this job holds none of it. */
  keepChat: boolean;
  controller: AbortController;
}

export let imageJob: ImageJob | null = null;
let imageQueue: Promise<void> = Promise.resolve();
/** Set only while the job that stopped the engine starts it again: the one start the gate lets through. */
let imageRestarting = false;
let idleHook: () => void = () => {};

/** Called once, by the run core, so the Prop desk wakes when an image job lets go of the card. */
export function setImageIdleHook(fn: () => void): void { idleHook = fn; }

/** Whether an image job holds the card now: the Prop desk starts no task and START refuses while it does. */
export function imageBusy(): boolean { return imageJob !== null; }

/** Whether the image being made stopped PROMPIT's engine and means to start it again. */
export function imageStoppedEngine(): boolean { return imageJob?.stoppedEngine === true; }

/** What the engine settings' IMAGE type and the status frame show. */
export function imageStatus(): Record<string, unknown> | null {
  const j = imageJob;
  return j ? { kind: j.kind, who: j.who, project: j.project, rel: j.rel, started: j.started, stage: j.stage, step: j.step, of: j.of, s_per_step: j.secsPerStep, stopped_engine: j.stoppedEngine, keep_chat: j.keepChat } : null;
}

function broadcastImage(): void { broadcast({ event: "IMAGE_STATUS", payload: imageStatus() }); }

/** Why nothing may start on the chat engine now, or null: an image job holds the card (its profile does not keep the chat
 *  engine loaded). One owner for the engine's start gate and for START_GEN's refusal (prompit_http.ts). */
export function imageCardHeld(): string | null {
  const j = imageJob;
  if (!j || j.keepChat) return null;
  const what = j.kind === "video" ? "video" : "image";
  return j.stoppedEngine
    ? `${what === "video" ? "a video" : "an image"} is being made (${j.rel}) and the chat engine is stopped for it; PROMPIT starts it again when the ${what} is done`
    : `${what === "video" ? "a video" : "an image"} is being made (${j.rel}) and has the card; start the engine when it is done`;
}

// While an image job holds the card, nothing else starts the chat engine: on a card that cannot hold both, a Prop's
// switch or a START pressed mid-image would load a model into memory sd-cli is using. The job's own restart is the one
// start let through.
setEngineStartGate(() => imageRestarting ? null : imageCardHeld());

/** STOP ALL's: the image being made now is stopped (sd-cli killed, its readers cancelled). True when there was one. A job
 *  still waiting its turn is stopped by its own caller's signal, which STOP ALL reaches as well. */
export function stopImageJob(): boolean {
  const j = imageJob;
  if (!j) return false;
  try { j.controller.abort(); } catch { /* already gone */ }
  return true;
}

/** What an image job does with the chat engine, PURE. Keep it loaded when the profile says so or nothing is loaded;
 *  stop PROMPIT's own engine when no other run is using it; refuse when another run is, or when the engine on the port
 *  is one PROMPIT did not start and so cannot stop. */
export function cardPlan(f: { keepChat: boolean; child: boolean; external: boolean; others: string[]; noFit?: boolean }): { stop: boolean } | { refuse: string } {
  if (f.keepChat) return { stop: false };
  if (!f.child) {
    return f.external
      ? { refuse: "the engine on the port was not started by PROMPIT, so PROMPIT cannot stop it to make room on the card; set TEXT MODEL to \"stays loaded\" under IMAGE in the engine settings to make images beside it" }
      : { stop: false };
  }
  // v12.74: TEXT MODEL is "stays loaded" and the picture does not fit beside it: the advice to choose that is no advice.
  if (f.others.length && f.noFit) return { refuse: `${f.others.join(", ")} ${f.others.length === 1 ? "is" : "are"} using the engine, and the picture does not fit on the card beside the chat model, so it needs the engine stopped; try again when ${f.others.length === 1 ? "that run has" : "those runs have"} finished` };
  if (f.others.length) return { refuse: `${f.others.join(", ")} ${f.others.length === 1 ? "is" : "are"} using the engine, and on this card the image needs it stopped; try again when ${f.others.length === 1 ? "that run has" : "those runs have"} finished, or set TEXT MODEL to "stays loaded" under IMAGE in the engine settings` };
  return { stop: true };
}

/* ---- does a picture fit beside the text model (v12.74) ----
 * "Stays loaded" means stays loaded WHEN IT FITS (the operator, 27 October 2026). On the Windows VM the migrated setup
 * kept a 27B text model on the card, and a Telegram Prop's 3 tasks had 24 pictures refused: 15 failed on memory in about
 * 5 s, 5 more ended on ggml's memory assert (sdOutOfMemory), and 4 were asked at a size off the list. */

/** MiB of the card a picture takes, from the three files' sizes and the settings. Calibrated on one machine, the Windows
 *  VM's 20 GB NVIDIA card on 26 October 2026 at 1024x1024: everything on the card measured 16.2 GB (estimate 16.2), OFFLOAD with
 *  MMAP 6.6 GB besides the desktop's 0.4 (estimate 6.7). The VAE's decode took 4.6 GB at 1024x1024 without tiling
 *  (measured) and is taken to grow with the pixels; with VAE TILING it is taken as 0.8 GB, which is NOT measured. An
 *  estimate: a failure on memory is still met by one retry with the text model unloaded (makeImage). PURE. */
export function imageNeedMib(o: Pick<ImageOpts, "offload" | "vaeTiling">, w: number, h: number, bytes: { gen: number; encoder: number; vae: number }): number {
  const GIB = 1024;
  const mib = (b: number) => b / (1024 * 1024);
  const decode = o.vaeTiling ? 0.8 * GIB : 4.6 * GIB * (w * h) / (1024 * 1024);
  const gen = mib(bytes.gen), enc = mib(bytes.encoder), vae = mib(bytes.vae);
  return Math.round((o.offload ? Math.max(gen, enc, vae + decode) : gen + enc + vae + decode) + 1.2 * GIB);
}

/* ---- a picture on shared memory (Steam Deck part 3) ----
 * Measured on ONE 16 GB Steam Deck with ONE model set (Qwen-Image 2.1 UC Q6_K, Qwen3VL-8B Q4_K_M and its VAE; OFFLOAD
 * and MMAP on, 20 steps, run with sd-cli by hand): 512x512 peaked at 5,465 MiB of the shared part and finished;
 * 1024x1024 read 7,733 MiB during its steps, and the Deck restarted itself as the decode began. The card estimate above
 * (imageNeedMib) is set from a discrete card, where OFFLOAD keeps weights in system RAM; on shared memory that RAM is the
 * card. So on shared memory the steps are taken from these two readings, along a line through them by the pixels, and the
 * decode is added on top as imageNeedMib counts it: 4.6 GB at 1024x1024 without tiling, 0.8 GB (not measured) with it.
 * At 512x512 that counts the decode on top of a peak that may already hold it: on the safe side. Other models may need
 * more or less; nothing else was measured.
 * A second 1024x1024 run hung as the decode began, in the kernel's ttm_global_swapout, with GTT at 7,732 MiB of the
 * 8,192 MiB TTM limit and 4.7 GB of RAM free, at about 52°C: not heat, not plain lack of RAM. Both readings are of the
 * shared part (GTT), so a picture is judged against that part alone, capped by the TTM limit (vramSharedPartFreeMib),
 * not against VRAM plus GTT. */
export const DECK_IMAGE_STEPS_MIB_512 = 5465;
export const DECK_IMAGE_STEPS_MIB_1024 = 7733;

/** Pure: MiB of shared memory a picture of w x h takes, steps and decode. */
export function sharedImageNeedMib(w: number, h: number, vaeTiling: boolean): number {
  const px = w * h, a = 512 * 512, b = 1024 * 1024;
  const steps = DECK_IMAGE_STEPS_MIB_512 + (DECK_IMAGE_STEPS_MIB_1024 - DECK_IMAGE_STEPS_MIB_512) * (px - a) / (b - a);
  const decode = vaeTiling ? 0.8 * 1024 : 4.6 * 1024 * px / b;
  return Math.round(steps + decode);
}

/** Pure: the words for a picture that comes close to filling shared memory, or null. */
export function sharedImageText(size: string, needMib: number, freeMib: number, risk: FreezeRisk | null): string | null {
  if (!risk) return null;
  const gb = (m: number) => `${(m / 1024).toFixed(2)} GB`;
  return `a picture at ${size} needs about ${gb(needMib)} of the ${gb(freeMib)} free in this machine's shared graphics memory (GTT), which is `
    + (risk === "too_much" ? "too much" : "tight") + ". On a Steam Deck a 1024x1024 picture hung the desktop as it was decoded, once until the machine restarted."
    + " The figure comes from two pictures with one set of models; other models may need more or less";
}

/** The sizes the operator allowed anyway (Steam Deck part 3), by size and VAE TILING, for this process only. A run never
 *  makes a "too much" size until the operator has allowed it under IMAGE in the engine settings; "tight" only warns. */
const sharedImageYes = new Set<string>();
const SHARED_IMAGE_YES_MAX = 32;
export function allowSharedImageSize(size: string, vaeTiling: boolean): void {
  if (sharedImageYes.size >= SHARED_IMAGE_YES_MAX) sharedImageYes.clear();
  sharedImageYes.add(`${size}|${vaeTiling}`);
}
export function sharedImageAllowed(size: string, vaeTiling: boolean): boolean { return sharedImageYes.has(`${size}|${vaeTiling}`); }
export function forgetSharedImageYesForTest(): void { sharedImageYes.clear(); }

/** On shared memory only: the judgement for a picture of this size, against what is free once the text model is out of
 *  the way (`keepChat` false: it is stopped first) or beside it. Null anywhere else, or with no reading. */
export async function sharedImageJudgement(size: { size: string; w: number; h: number }, vaeTiling: boolean, keepChat: boolean):
  Promise<{ needMib: number; freeMib: number; risk: FreezeRisk | null; allowed: boolean; text: string | null } | null> {
  if (Deno.build.os !== "linux") return null;
  const raw = await queryFreeVramMib();
  const part = vramSharedPartFreeMib;
  if (raw === null || vramKind !== "amd-shared" || part === null) return null;
  // The shared part, with what the text engine held of it counted back when it is stopped for the picture: the part as it
  // was just before that engine started (review: its whole footprint counted back included its share of the VRAM).
  const freeMib = keepChat && llama.child ? part : sharedPartForModels(part);
  const needMib = sharedImageNeedMib(size.w, size.h, vaeTiling);
  const risk = sharedFreezeRisk(freeMib, needMib);
  return { needMib, freeMib, risk, allowed: sharedImageAllowed(size.size, vaeTiling), text: sharedImageText(size.size, needMib, freeMib, risk) };
}

/** Room left on the card beyond the estimate before a picture is let stay beside the text model. */
export const IMAGE_FIT_MARGIN_MIB = 512;

/** The three files' sizes in bytes, or null when one is not where sd-cli would be handed it. */
export function imageFileBytes(o: Pick<ImageOpts, "gen" | "encoder" | "vae">): { gen: number; encoder: number; vae: number } | null {
  const out = { gen: 0, encoder: 0, vae: 0 };
  for (const k of ["gen", "encoder", "vae"] as const) {
    const at = imageModelPath(o[k]);
    const st = "error" in at ? null : statSafe(at.abs);
    if (!st) return null;
    out[k] = st.size;
  }
  return out;
}

/** The pictures that did not fit beside a text model, this launch: by the text engine's settings, the image setup and
 *  the pixels. Remembered from a failure on memory beside it, so the next picture unloads the text model first instead
 *  of failing again. Kept for the life of the process, at most NO_FIT_MAX. */
const noFit = new Set<string>();
const NO_FIT_MAX = 50;
export function fitKey(opts: LlamaOpts, o: ImageOpts, w: number, h: number): string {
  return JSON.stringify([opts, o.gen, o.encoder, o.vae, o.offload, o.mmap, o.vaeTiling, w * h]);
}
export function rememberNoFit(key: string): void {
  if (noFit.size >= NO_FIT_MAX) noFit.delete(noFit.values().next().value!);
  noFit.add(key);
}
export function noFitRemembered(key: string): boolean { return noFit.has(key); }
export function forgetNoFitForTest(): void { noFit.clear(); }

/** Why a picture may not stay beside the running text model, or null: it failed on memory beside it this launch, or
 *  the card's free memory now (the text model already loaded) is under the estimate and the margin. Null too when the
 *  free memory cannot be read (no NVIDIA driver, no AMD card under Linux): the setting is trusted, and a failure on memory still gets its retry.
 *  `free` is the caller's reading in MiB (queryFreeVramMib), passed in so this stays PURE. */
export function keepRefusal(f: { remembered: boolean; free: number | null; need: number | null; model: string }): string | null {
  if (f.remembered) return `a picture ran out of memory beside ${f.model} earlier, so the chat engine is unloaded for this one`;
  if (f.free === null || f.need === null) return null;
  if (f.free >= f.need + IMAGE_FIT_MARGIN_MIB) return null;
  return `the picture needs about ${(f.need / 1024).toFixed(1)} GB of the card and ${(f.free / 1024).toFixed(1)} GB is free beside ${f.model}, so the chat engine is unloaded for it`;
}

/** Whether sd-cli failed because memory ran out (the card's or the machine's), from its error, the lines it printed
 *  and its exit code. The Windows VM's words, 27 October 2026: "bad allocation", "failed during weight preparation",
 *  and `GGML_ASSERT(ctx->mem_buffer != NULL) failed`, ggml's assert when its working buffer could not be had (5 of the
 *  24 refusals that day, sd-cli ending 0xC0000409; the exit code alone is any fail-fast, so it is not read).
 *  137 is a process the Linux kernel killed for memory (PROMPIT's own kill is said as a stop or a timeout instead). */
export function sdOutOfMemory(error: string, tail: string[], code: number | null): boolean {
  const OOM = /bad[ _]?alloc|out of memory|cudaMalloc|failed to allocate|ErrorOutOfDeviceMemory|weight preparation|failed to build model runners|mem_buffer != NULL/i;
  return OOM.test(error) || tail.some((l) => OOM.test(l)) || code === 137;
}

/** v12.74: the same picture failure twice in one run closes the image tool for the rest of that run (the operator's
 *  "retry storm": a model asked again and again for pictures that failed the same way). Counted per ask, so the retry
 *  makeImage makes inside one ask is not a second failure; only failures from the card on count (`tried`), never a
 *  refusal of the ask itself or a stop. A failure on memory is one failure whatever its words. */
export function imageFailureKey(r: { error: string; memory?: boolean }): string {
  // The job's own folder has a random name (job-<time>-<8 hex>), and sd-cli's lines can carry it: taken out first, or two
  // of the same failure would never be the same.
  return r.memory ? "memory" : r.error.toLowerCase().replace(/job-[0-9a-f-]+/g, "job-#").replace(/\d+(\.\d+)?/g, "#").replace(/\s+/g, " ").trim().slice(0, 300);
}
export function imageFailureGate(): { closed: () => string | null; note: (r: MadeImage) => string | null } {
  const seen = new Set<string>();
  let closed: string | null = null;
  return {
    closed: () => closed,
    note: (r) => {
      if (r.ok || !r.tried || closed !== null) return null;
      const k = imageFailureKey(r);
      if (!seen.has(k)) { seen.add(k); return null; }
      closed = (r.memory ? "the picture ran out of memory" : r.error).slice(0, 300);
      return closed;
    },
  };
}

/** What a caller hands makeImage beside the ask. */
export interface MakeImageDeps {
  /** The mode's own refusals for writing `rel` (the path from the project root), counted the way that mode counts them;
   *  `bytes` 0 for the check before the image exists, its real size for the one after. Null: it may be written. */
  refuse: (rel: string, bytes: number) => string | null;
  /** The other runs using the engine now, by project, without the one asking. */
  others: () => string[];
  /** Whether something that PROMPIT did not start answers on the engine's port. */
  external: () => Promise<boolean>;
  /** Wait for the engine PROMPIT just started to answer: null when it does, else why not. */
  ready: (signal: AbortSignal) => Promise<string | null>;
  /** The run's (or the page's) stop. */
  signal: AbortSignal;
  /** A line for the run's step log: "● stopping the chat engine for the image", the progress. */
  say?: (line: string) => void;
  /** v12.74: leave the chat engine this job stopped stopped (parked), for the next task that needs text to start: a
   *  Prop on Pictures, whose turn ends with the picture. A run that goes on after its picture (the loop's image verb)
   *  leaves this unset and gets its engine back before makeImage returns. */
  lazy?: boolean;
  /** v12.85: the caller's read fences for a picture the request names (a reference, or one to place), counted as a read's
   *  are: why it may not be read, or null. Absent: the request may name none. */
  readRefuse?: (rel: string) => string | null;
}

/** `boundary` on a failure: the refusal was a path guard's (no model may write there, the rules file, outside the root,
 *  the worker's own) and the caller charges it to containment as a write's would be. deps.refuse charges its own.
 *  v12.74: `tried`, the failure came from making the picture (the card on), not from refusing the ask or a stop;
 *  `memory`, it ran out of memory; `asked`, on success, the size asked for when it was not on the list. */
export type MadeImage =
  | { ok: true; rel: string; bytes: number; w: number; h: number; seed: number; ms: number; size: string; restart: string | null; asked?: string; refs?: number; placed?: number }
  | { ok: false; error: string; rel: string; restart: string | null; boundary?: boolean; tried?: true; memory?: true };

const mb = (n: number) => (n / (1024 * 1024)).toFixed(1) + " MB";

/** A seed sd-cli's --seed takes: random per image, and recorded so an image can be made again. */
export function imageSeed(): number { return crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff; }

/** Wait for the job ahead to let go, or for `signal`: true when it is this one's turn, false when stopped first. Never
 *  rejects (a stop that comes after the turn would otherwise be an unhandled rejection, which ends a Deno process). */
function awaitTurn(prior: Promise<void>, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) { resolve(false); return; }
    const onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    prior.then(() => { signal.removeEventListener("abort", onAbort); resolve(true); });
  });
}

/* ---- the card's one job slot, shared with videos (v12.85) ----
 * A picture and a video never run together: both wait their turn in imageQueue and hold the card through imageJob, so
 * the start gate, START's refusal, the Prop desk's wait and STOP ALL cover both without knowing which it is. These are
 * the steps makeImage always took, named so prompit_videogen.ts takes the same ones. */

/** Wait for the job ahead (a picture or a video) to let go, or for `signal`: the release to call when this job lets go,
 *  or null when it was stopped first (the queue then moves on once the one ahead has). */
export async function takeCardTurn(signal: AbortSignal, say?: (line: string) => void): Promise<(() => void) | null> {
  const prior = imageQueue;
  let release: () => void = () => {};
  imageQueue = new Promise<void>((r) => { release = r; });
  if (imageJob) say?.(`● waiting for the ${imageJob.kind === "video" ? "video" : "image"} being made (${imageJob.rel})`);
  if (!await awaitTurn(prior, signal)) {
    prior.then(release);
    return null;
  }
  return release;
}

/** Take the card for `job`, or say a change of its stage: the status frame the engine settings and the desk read. */
export function holdCard(job: ImageJob): void { imageJob = job; broadcastImage(); }
export function cardChanged(): void { broadcastImage(); }

/** The chat engine back as it was after a job that stopped it (`opts` the engine it stopped, null when it stopped none),
 *  BEFORE the card is let go: a Prop waiting on imageBusy() must find it up. STOP pressed on the engine meanwhile keeps
 *  it stopped; `d.lazy` parks it for the next task that needs text (engineParked); otherwise it is started again, the
 *  one start the gate lets through, and waited for. What happened, in words, or null when nothing was stopped. */
export async function giveBackEngine(opts: LlamaOpts | null, job: ImageJob, d: { lazy?: boolean; ready: (signal: AbortSignal) => Promise<string | null>; say?: (line: string) => void }): Promise<string | null> {
  let restart: string | null = null;
  try {
    if (opts && llama.stoppedByOperator) {
      restart = `the chat engine stays stopped: STOP was pressed on it while the ${job.kind} was made`;
    } else if (opts && d.lazy && !llama.child && !llama.starting) {
      // v12.74: parked, not started: the next task that needs text starts it (engineParked). Nothing has started or
      // stopped it since this job's stop: the start gate held the card until now.
      parkEngine();
      restart = `the chat engine (${opts.model}) stays unloaded until a task needs it`;
      d.say?.(`● ${restart}`);
    } else if (opts) {
      job.stage = "engine-start"; broadcastImage();
      d.say?.(`● starting the chat engine again (${opts.model})`);
      imageRestarting = true;
      const s = await startLlama(opts).catch((e) => ({ ok: false, error: String(e) }));
      imageRestarting = false;
      if (!s.ok) restart = `the chat engine did not start again: ${redactSecrets(String(s.error ?? "unknown"))}`;
      else {
        const why = await d.ready(new AbortController().signal);
        restart = why === null ? `the chat engine is back (${opts.model})` : `the chat engine did not come back: ${why}`;
      }
      d.say?.(`● ${restart}`);
    }
  } catch (e) {
    restart = `the chat engine did not start again: ${redactSecrets(e instanceof Error ? e.message : String(e))}`;
  } finally {
    imageRestarting = false;
  }
  return restart;
}

/** Let go of the card: the slot emptied, the next job's turn, and the Prop desk woken. */
export function letGoOfCard(release: () => void): void {
  imageJob = null;
  broadcastImage();
  release();
  try { idleHook(); } catch { /* the desk wakes on its own tick anyway */ }
}

function runSdOffloadFallback(bin: string, args: string[], cwd: string, timeoutMs: number, signal: AbortSignal, onLine: (line: string) => void) {
  return runSd(bin, args, cwd, timeoutMs, signal, onLine);
}

/**
 * Make one image and write it into the project. Every caller comes through here: the loop's `image` verb (Pump and a
 * Prop's task) and a Prop on Pictures (v12.73: Pep makes none, and the IMAGE window is gone). In order: the request's own refusals (the name, the
 * size, the prompt), the MODE's refusals on the path (deps.refuse), the card (cardPlan), sd-cli, the bytes checked, the
 * mode's refusals again with the real size, then the sandboxed worker. Nothing is written by any other path. When the
 * job stopped PROMPIT's engine it starts it again BEFORE it returns or lets go of the card, unless STOP was pressed on
 * the engine meanwhile; `restart` says which.
 *
 * v12.74: TEXT MODEL "stays loaded" holds only when the picture fits beside it (keepRefusal); a picture kept beside it
 * that fails on memory is remembered and made ONCE more with the engine stopped; a size off the list is the nearest on
 * it; and with deps.lazy (a Prop on Pictures) the engine it stopped is left stopped, parked for the next text task.
 */
export async function makeImage(project: string | null, root: string, profile: { name: string; image: ImageOpts }, ask: ImageAsk, who: string, deps: MakeImageDeps): Promise<MadeImage> {
  const o = profile.image;
  const rel = String(ask.rel ?? "").trim();
  const fail = (error: string): MadeImage => ({ ok: false, error, rel, restart: null });
  const fmt = imageFormatOf(rel);
  const byName = imagePathRefusal(rel);
  if (byName || !fmt) return fail(byName ?? "not an image name");
  const size = parseImageSize(ask.size, o.size);
  if ("error" in size) return fail(size.error);
  const badPrompt = imagePromptRefusal(ask.prompt);
  if (badPrompt) return fail(badPrompt);
  // v12.85: the pictures it names, judged before anything waits: how many, what each is, and (pictureRefsRefusal) the
  // caller's read fences, the path and the size. Nothing is read here; the worker reads them once the card is held.
  const refs = Array.isArray(ask.refs) ? ask.refs.map((r) => String(r).trim()) : [];
  const places = Array.isArray(ask.places) ? ask.places : [];
  if (refs.length > IMAGE_REFS_MAX) return fail(`${refs.length} reference pictures were named; an image may have ${IMAGE_REFS_MAX} at most`);
  if (places.length > IMAGE_PLACES_MAX) return fail(`${places.length} pictures to place were named; an image may have ${IMAGE_PLACES_MAX} placed on it at most`);
  if (refs.length && !o.vision && !o.visionBuiltIn) return fail(`reference pictures need the image model's vision projector, and none is set: the operator sets VISION under IMG in the engine settings (the mmproj file the text encoder came with). Make it without references, or place the pictures instead`);
  if (places.length && fmt !== "png") return fail(`a picture with images placed on it is written as .png (PROMPIT writes no JPEG or WebP of its own); name it ${rel.replace(/\.(jpe?g|webp)$/i, ".png")}`);
  const placed = places.map((p) => ({ rel: String(p?.rel ?? "").trim(), at: placeAnchor(p?.at), width: p?.width === null || p?.width === undefined ? null : Number(p.width) }));
  for (const p of placed) {
    if (!p.at) return fail(`${p.rel}: where it stands is not one of ${PLACE_ANCHORS.join(", ")}`);
    if (p.width !== null && !(Number.isInteger(p.width) && p.width >= 1 && p.width <= 100)) return fail(`${p.rel}: its width is a share of the picture's, 1 to 100 (%), or left out for its own size`);
  }
  {
    const why = pictureRefsRefusal(root, [...refs, ...placed.map((p) => p.rel)], deps.readRefuse);
    if (why) return { ok: false, error: why.error, rel, restart: null, ...(why.boundary ? { boundary: true } : {}) };
  }
  // BEFORE a minute and a half is spent, in the write path's order: the mode's own refusals first (a canary trips at once,
  // a fence counts, the support wall, a Prop's persistence list, the size cap), as writeFiles asks them before the sandbox;
  // then the path guards sandboxWrite asks (it asks them again at the write), charged as its refusals are.
  const early = deps.refuse(rel, 0);
  if (early) return fail(early);
  {
    const why = writeRefusedReason(rel) ?? rulesFileRefusal(rel) ?? (safeTarget(root, rel) ? null : pathRefusalReason(root, rel));
    if (why) return { ok: false, error: why, rel, restart: null, boundary: true };
  }
  const bin = sdBinary();
  if (!bin) return fail(`sd-cli (stable-diffusion.cpp) was not found. ${sdSearchNote()}`);
  const files: Record<"gen" | "encoder" | "vae", string> = { gen: "", encoder: "", vae: "" };
  for (const k of ["gen", "encoder", "vae"] as const) {
    const at = imageModelPath(o[k]);
    if ("error" in at) return fail(`image profile ${profile.name}: ${at.error}`);
    files[k] = at.abs;
  }
  // v12.85: the vision projector, a file of the models folder as the three are, only when references are named (and,
  // since Step 1 of the IMG families plan, VISION is a file rather than "built into the model").
  let visionAbs = "";
  if (refs.length && o.vision) {
    const at = imageModelPath(o.vision);
    if ("error" in at) return fail(`reference pictures need VISION, and its file cannot be used: ${at.error}. Make it without references, or place the pictures instead`);
    visionAbs = at.abs;
  }

  // One image (or video) at a time, in the order asked. The wait honours the caller's stop.
  const release = await takeCardTurn(deps.signal, deps.say);
  // Stopped while waiting: the queue moves on once the one ahead has, and nothing is made.
  if (!release) return fail("stopped before the image was made");

  const controller = new AbortController();
  const onStop = () => controller.abort();
  deps.signal.addEventListener("abort", onStop, { once: true });
  const job: ImageJob = { kind: "image", who, project, rel, started: Date.now(), stage: "waiting", step: 0, of: o.steps, secsPerStep: null, stoppedEngine: false, keepChat: o.keepChat, controller };
  holdCard(job);
  const t0 = Date.now();
  const dir = joinPath(IMAGE_SCRATCH_DIR, `job-${t0}-${crypto.randomUUID().slice(0, 8)}`);
  let restartOpts: LlamaOpts | null = null;
  let result: MadeImage = fail("the image was not made");
  // v12.74: whether the failure came from making the picture (the card on), and whether it was memory running out.
  let tried = false, memory = false;
  try {
    result = await (async (): Promise<MadeImage> => {
      if (controller.signal.aborted) return fail("stopped before the image was made");
      // An EMPTY folder of this job's own, beside the server; anything an earlier job left is cleared first. v12.85: made
      // before the card is decided, so the pictures the request names are read and copied in (by the worker) before the
      // chat engine is stopped for nothing: a picture that is not a PNG fails here, with the engine still loaded.
      try { Deno.removeSync(IMAGE_SCRATCH_DIR, { recursive: true }); } catch { /* nothing left over */ }
      const work = joinPath(dir, "run");
      Deno.mkdirSync(work, { recursive: true });
      const refFiles = refs.map((_, i) => joinPath(dir, `ref-${i + 1}.png`));
      if (refs.length || placed.length) {
        deps.say?.(`● reading ${refs.length + placed.length} picture(s) from the project for ${rel}`);
        const items = [...refs.map((r, i) => ({ rel: r, out: `ref-${i + 1}.png` })), ...placed.map((p, i) => ({ rel: p.rel, out: `place-${i + 1}.png` }))];
        const got = await sandboxPrepPictures(root, items, dir, controller.signal);
        const bad = got.find((g) => !g.ok);
        if (bad) return { ok: false, error: bad.error ?? `${bad.rel} could not be read`, rel, restart: null, ...(bad.boundary ? { boundary: true } : {}) };
      }
      if (controller.signal.aborted) return fail("stopped before the image was made");
      // v12.74: "stays loaded" only when the picture fits beside the text model now (keepRefusal). The job holds
      // keepChat as decided, BEFORE any stop, so the start gate holds the card from the stop on.
      let keep = o.keepChat;
      if (keep && llama.child && llama.opts) {
        const bytes = imageFileBytes(o);
        const why = keepRefusal({
          remembered: noFitRemembered(fitKey(llama.opts, o, size.w, size.h)), free: await queryFreeVramMib(),
          need: bytes ? imageNeedMib(o, size.w, size.h, bytes) : null, model: llama.opts.model,
        });
        if (why) { keep = false; deps.say?.(`● ${why}`); }
      }
      // Steam Deck part 3: on shared memory, a picture that comes close to filling it is judged BEFORE the text model is
      // stopped or sd-cli starts. "too much" is refused until the operator allows the size; "tight" is said.
      // v12.94: an idle decision model goes first, or the task it has just routed here reads its memory as taken.
      if (await makeRoomForPicture().catch(() => false)) deps.say?.("● unloading the decision model to make room for the picture; the next question loads it again");
      {
        const j = await sharedImageJudgement(size, o.vaeTiling === true, keep).catch(() => null);
        if (j?.text && j.risk === "too_much" && !j.allowed) {
          return fail(`${j.text}. Not made: pick a smaller size, or make ${size.size} the default size under IMAGE in the engine settings and allow it there`);
        }
        if (j?.text) deps.say?.(`● ${j.text}`);
      }
      // The card, decided with the job held, so no other run can take the engine between the look and the stop.
      // v12.75 (review g2 E9): an engine that is STARTING (no child yet: it is reading the build's flags, the card, the fit) is
      // PROMPIT's own and about to take the card, not an absent engine and not one PROMPIT did not start. It was both: the
      // plan said "nothing to stop" and the picture ran on the card while the model loaded onto it. It is planned for as an
      // engine that is up, so it is stopped (the start is cancelled) and started again after the picture.
      const engineUp = !!llama.child || llama.starting;
      const plan = cardPlan({ keepChat: keep, child: engineUp, external: !engineUp && await deps.external(), others: deps.others(), noFit: keep !== o.keepChat });
      if ("refuse" in plan) return fail(plan.refuse);
      // v12.75 (review): from here on a failure is the picture's. Set before the card's decision, a refusal of it (an
      // engine PROMPIT did not start, another run on it) counted as one, and the second closed the image tool.
      tried = true;
      const stopEngine = async (line: string) => {
        restartOpts = { ...llama.opts! };
        job.keepChat = false; job.stage = "engine-stop"; job.stoppedEngine = true; broadcastImage();
        deps.say?.(line);
        await stopLlama("restart");
      };
      job.keepChat = keep;
      if (plan.stop && llama.opts) {
        await stopEngine(`● stopping the chat engine to make room on the card for the image (${llama.opts.model}); ${deps.lazy ? "it starts again when a task needs it" : "it starts again afterwards"}`);
      }
      if (controller.signal.aborted) return fail("stopped before the image was made");

      const promptFile = joinPath(dir, "prompt.txt");
      Deno.writeTextFileSync(promptFile, ask.prompt);
      const out = joinPath(dir, `out.${fmt}`);
      const seed = imageSeed();
      const caps = (o.fast ?? "balanced") === "off" ? undefined : sdHelpCaps(await probeSdHelpQuiet(bin));
      // Measured on RTX 3080 20 GB (Qwen-Image 2.1 Turbo, 12.35 GB total): skipping --offload-to-cpu when all models fit
      // with >=3.5 GiB VRAM headroom lets sd-cli's --auto-fit keep weights on GPU and cuts wall time by ~33%.
      let skipOffload = false;
      if ((o.fast ?? "balanced") !== "off" && o.offload && !job.keepChat && caps?.autoFit) {
        const bytes = imageFileBytes(o);
        const free = bytes ? await queryFreeVramMib().catch(() => null) : null;
        if (bytes && free !== null) {
          const totalMib = (bytes.gen + bytes.encoder + bytes.vae) / (1024 * 1024);
          if (free >= totalMib + 3584) {
            skipOffload = true;
            deps.say?.("● image models fit in VRAM: using sd-cli auto-fit instead of CPU offload");
          }
        }
      }
      const args = sdArgs(o, { ...files, promptFile, out, w: size.w, h: size.h, seed, ...(refs.length ? { refs: refFiles, vision: visionAbs } : {}), ...(caps ? { caps } : {}), ...(skipOffload ? { skipOffload: true } : {}) });
      const argsWhy = sdArgsRefusal(args, dir);
      if (argsWhy) return fail(argsWhy);

      job.stage = "loading"; broadcastImage();
      deps.say?.(`● making ${rel} (${size.size}${size.from ? `, the nearest size on the list to the ${size.from} asked` : ""}, ${o.steps} steps${refs.length ? `, from ${refs.length} reference picture(s)` : ""}) with image profile ${profile.name}`);
      const onLine = (line: string) => {
        const p = sdProgressOf(line);
        if (p && (p.step !== job.step || job.stage !== "drawing")) {
          job.stage = "drawing"; job.step = p.step; job.of = p.of; job.secsPerStep = p.secs; broadcastImage();
          // v12.75: one line a step in the Shell pane, as llama.cpp's own lines are (runSd has redacted it already).
          broadcast({ event: "LLAMA_LOG", src: "image", severity: "info", is_error: false, payload: `${rel}: step ${p.step}/${p.of}${p.secs ? ` · ${p.secs.toFixed(2)} s/it` : ""}`, ...(project ? { project } : {}) });
        }
      };
      let ran = await runSd(bin, args, work, o.minutes * 60_000, controller.signal, onLine);
      // If smart auto-fit ran out of memory, cleanly fall back once to explicit --offload-to-cpu.
      if (ran.error && !controller.signal.aborted && skipOffload && sdOutOfMemory(ran.error, ran.tail, ran.code ?? null)) {
        deps.say?.("● auto-fit ran out of VRAM; retrying with CPU offload");
        try { Deno.removeSync(work, { recursive: true }); } catch { /* gone */ }
        try { Deno.removeSync(out); } catch { /* none */ }
        Deno.mkdirSync(work, { recursive: true });
        const fallbackArgs = sdArgs(o, { ...files, promptFile, out, w: size.w, h: size.h, seed, ...(refs.length ? { refs: refFiles, vision: visionAbs } : {}), ...(caps ? { caps } : {}) });
        job.stage = "loading"; job.step = 0; job.secsPerStep = null; broadcastImage();
        ran = await runSdOffloadFallback(bin, fallbackArgs, work, o.minutes * 60_000, controller.signal, onLine);
      }
      // v12.74: kept beside the chat model, and memory ran out. Remembered for this text model and setup (so the next
      // picture unloads it first), and made ONCE more with the engine stopped, unless another run is using it.
      if (ran.error && !controller.signal.aborted && sdOutOfMemory(ran.error, ran.tail, ran.code ?? null) && job.keepChat && llama.child && llama.opts) {
        rememberNoFit(fitKey(llama.opts, o, size.w, size.h));
        const others = deps.others();
        if (others.length) {
          memory = true;
          return fail(`${ran.error}. The picture ran out of memory beside the chat model, and ${others.join(", ")} ${others.length === 1 ? "is" : "are"} using it, so it was not made again with the engine stopped; try again when ${others.length === 1 ? "that run has" : "those runs have"} finished`);
        }
        await stopEngine(`● the picture ran out of memory beside the chat model (${llama.opts.model}); stopping the chat engine and making it once more`);
        if (controller.signal.aborted) return fail("stopped before the image was made");
        try { Deno.removeSync(work, { recursive: true }); } catch { /* already gone */ }
        try { Deno.removeSync(out); } catch { /* none written */ }
        Deno.mkdirSync(work, { recursive: true });
        job.stage = "loading"; job.step = 0; job.secsPerStep = null; broadcastImage();
        ran = await runSd(bin, args, work, o.minutes * 60_000, controller.signal, onLine);
      }
      if (ran.error) {
        memory = !controller.signal.aborted && sdOutOfMemory(ran.error, ran.tail, ran.code ?? null);
        return fail(ran.error);
      }

      let bytes: Uint8Array;
      try { bytes = Deno.readFileSync(out); } catch { return fail(`sd-cli exited without writing the image${ran.tail.length ? ": " + ran.tail.slice(-3).join(" | ") : ""}`); }
      if (imageKind(bytes) !== fmt) return fail(`sd-cli wrote something that is not a ${fmt.toUpperCase()} image`);
      // v12.85: images to place: the worker lays its copies on sd-cli's picture in the job's folder alone, and copies the
      // result in as a video is copied, as a PNG of at most PLACED_MAX_FILE_BYTES. sd-cli's own picture is never written.
      if (placed.length) {
        job.stage = "writing"; broadcastImage();
        deps.say?.(`● placing ${placed.length} picture(s) on ${rel}`);
        const made = await sandboxCompose(dir, `out.png`, "final.png", placed.map((p, i) => ({ file: `place-${i + 1}.png`, anchor: p.at!, width: p.width })), controller.signal);
        if (!made.ok) return fail(made.error);
        const finalPath = joinPath(dir, "final.png");
        const st = statSafe(finalPath);
        if (!st || !st.isFile || st.size !== made.bytes) return fail("the picture with its placed images was not where the worker said it wrote it");
        const late2 = deps.refuse(rel, st.size);
        if (late2) return fail(late2);
        const w2 = await sandboxPlaceMedia(root, rel, finalPath, PLACED_MAX_FILE_BYTES, controller.signal, "png");
        if (!w2.ok) return { ok: false, error: w2.error ?? "the sandboxed writer did not write the picture", rel, restart: null, ...(w2.boundary ? { boundary: true } : {}) };
        return { ok: true, rel, bytes: w2.bytes ?? st.size, w: made.w, h: made.h, seed, ms: Date.now() - t0, size: size.size, restart: null, ...(size.from ? { asked: size.from } : {}), ...(refs.length ? { refs: refs.length } : {}), placed: placed.length };
      }
      if (bytes.length > SANDBOX_MAX_FILE_BYTES) {
        return fail(`the image is ${mb(bytes.length)}, over the ${mb(SANDBOX_MAX_FILE_BYTES)} a file may be; ${fmt === "png" ? "ask for .jpg, or a smaller size" : "ask for a smaller size"}`);
      }
      // The mode's refusals again, with the size known: max-file-bytes is judged on what will land.
      const late = deps.refuse(rel, bytes.length);
      if (late) return fail(late);
      job.stage = "writing"; broadcastImage();
      const written = await sandboxWrite(root, [{ rel, content: "", b64: toB64(bytes) }], SANDBOX_MAX_FILE_BYTES, controller.signal);
      const r = written[0];
      if (!r || !r.ok) return { ok: false, error: r?.error ?? "the sandboxed writer did not write the image", rel, restart: null, ...(r?.boundary ? { boundary: true } : {}) };
      return { ok: true, rel, bytes: bytes.length, w: size.w, h: size.h, seed, ms: Date.now() - t0, size: size.size, restart: null, ...(size.from ? { asked: size.from } : {}), ...(refs.length ? { refs: refs.length } : {}) };
    })();
  } catch (e) {
    result = fail(redactSecrets(e instanceof Error ? e.message : String(e)));
  } finally {
    deps.signal.removeEventListener("abort", onStop);
    try { Deno.removeSync(dir, { recursive: true }); } catch { /* already gone */ }
    // The engine back as it was, BEFORE the card is let go: a Prop waiting on imageBusy() must find it up.
    const restart = await giveBackEngine(restartOpts as LlamaOpts | null, job, deps);
    result = result.ok ? { ...result, restart }
      : { ...result, restart, ...(tried && !controller.signal.aborted ? { tried: true as const } : {}), ...(memory ? { memory: true as const } : {}) };
    letGoOfCard(release);
  }
  return result;
}

function toB64(bytes: Uint8Array): string {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode(...bytes.subarray(i, i + CH));
  return btoa(s);
}

/** sd-cli's lines kept for a failure's explanation, at most. */
const SD_TAIL_KEEP = 40;

/** v12.75 (review g2 E5): how long runSd waits for sd-cli to exit once it has been killed. */
export const SD_KILL_WAIT_MS = 10_000;

/** Wait for the process's exit; once `killed` settles (the kill was sent), only `ms` longer. Null = it did not exit in
 *  that time. An unkilled process is waited for as long as it takes (runSd's wall clock is the limit there). Its timer is
 *  always cleared. */
export function exitBoundedAfterKill(status: Promise<{ code: number }>, killed: Promise<unknown>, ms: number): Promise<{ code: number } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const gaveUp = killed.then(() => over ? new Promise<null>(() => {}) : new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); }));
  return Promise.race([status, gaveUp]).finally(() => { over = true; clearTimeout(timer); });
}

/**
 * Run sd-cli once: stdin null, an empty working folder, the engine's blanked environment, a job of its own on Windows
 * (its tree dies with the handle), a wall clock, and the caller's stop. Every line is redacted before it is kept. A
 * stop or a timeout kills it AND cancels its readers, or the wait would hang on a grandchild holding the pipes.
 */
export async function runSd(bin: string, args: string[], cwd: string, timeoutMs: number, signal: AbortSignal, onLine: (line: string) => void, what: "image" | "video" = "image"): Promise<{ error: string | null; tail: string[]; code?: number }> {
  const tail: string[] = [];
  const keep = (l: string) => { const t = redactSecrets(l).slice(0, 300); if (!t.trim()) return; tail.push(t); if (tail.length > SD_TAIL_KEEP) tail.shift(); onLine(t); };
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(bin, { args, cwd, stdin: "null", stdout: "piped", stderr: "piped", env: ENGINE_ENV_BLANKS }).spawn();
  } catch (e) {
    return { error: `sd-cli could not be started: ${redactSecrets(String(e))}`, tail };
  }
  const lease = await confineEngine(child.pid).catch(() => null);
  let killed: "stop" | "time" | null = null;
  let markKilled: () => void = () => {};
  const killedP = new Promise<void>((r) => { markKilled = r; });
  const kill = (why: "stop" | "time") => {
    if (killed) return;
    killed = why;
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    markKilled();
  };
  const onStop = () => kill("stop");
  if (signal.aborted) kill("stop"); else signal.addEventListener("abort", onStop, { once: true });
  const timer = setTimeout(() => kill("time"), timeoutMs);
  // The readers are kept: a piped stream is locked to its reader, so only the reader can cancel it.
  const outs = [child.stdout, child.stderr].map((s) => s.pipeThrough(new TextDecoderStream()).getReader());
  const pump = async (reader: ReadableStreamDefaultReader<string>) => {
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        const parts = buf.split(/\r\n|\r|\n/);
        buf = parts.pop() ?? "";
        if (buf.length > 4096) { parts.push(buf); buf = ""; }
        for (const p of parts) keep(p);
      }
      if (buf) keep(buf);
    } catch { /* cancelled */ }
  };
  const readers = outs.map(pump);
  let code = -1;
  let wedged = false;
  try {
    // v12.75 (review g2 E5): once it is killed, only SD_KILL_WAIT_MS more. This waited for the exit for as long as it took,
    // and an sd-cli stuck in the driver (a kill does not end that) held the image job for good: START refused, the Prop's
    // tick returned early, STOP ALL had nothing left to release.
    const st = await exitBoundedAfterKill(child.status, killedP, SD_KILL_WAIT_MS);
    if (st) code = st.code; else wedged = true;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onStop);
    // The readers end with the pipes; a stopped child's grandchild could keep one open, so they are cancelled.
    if (killed) for (const r of outs) r.cancel().catch(() => {});
    await Promise.race([Promise.all(readers), new Promise((r) => setTimeout(r, 2_000))]);
    try { lease?.release(); } catch { /* the handle is all we hold */ }
  }
  // The failure's own words carry it to the operator, as any failed picture's do; the job is let go by the caller as for any failure.
  // v12.85: `what` names a video's job in its own words; a picture's are as they were.
  const wedgedNote = wedged ? `; sd-cli (pid ${child.pid}) did not exit ${SD_KILL_WAIT_MS / 1000} s after it was killed, so PROMPIT has stopped waiting for it and freed the ${what} job. If it is still in the process list, end it yourself` : "";
  if (killed === "stop") return { error: `stopped while the ${what} was being made` + wedgedNote, tail };
  if (killed === "time") return { error: `sd-cli did not finish within ${Math.round(timeoutMs / 60_000)} minute(s) and was stopped (${what === "video" ? "the VDO setup's limit" : "the image profile's limit"})` + wedgedNote, tail };
  // v12.74: the exit code too, so a process the kernel killed for memory (137) can be told from the rest (sdOutOfMemory).
  if (code !== 0) return { error: `sd-cli exited ${code}${tail.length ? ": " + tail.slice(-4).join(" | ") : ""}`, tail, code };
  return { error: null, tail };
}
