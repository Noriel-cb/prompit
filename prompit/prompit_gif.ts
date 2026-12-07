// prompit_gif.ts
// A GIF of a page (next version, "Prop: Record a page as a GIF"). A Prop's request may name a page instead of a picture,
// `"gif": "game/index.html"`, and PROMPIT records it: about 6 seconds of the page, left untouched, sent as that reply's
// picture. From the moment it is recorded the request is a request with an image everywhere (the Images switch, the rule
// for pictures, the ticket, view image, the approval's picture); prompit_outbox.ts says where.
//
// What holds:
//   - The model never hands bytes to the courier. It names a page; PROMPIT records it with the render browser, through
//     renderPageAt's walls unchanged (the marker, the read fences, no network, the memory scope), one fresh load per frame
//     at the page times 250 ms to 6,000 ms, in a 480 by 360 window. Those loads get one fixed random sequence
//     (prompit_preview.ts renderSeedShim), so each frame draws the same "random" page; ordinary renders do not.
//   - The frames become a GIF in a child of its own (prompit_gifwriter.ts), started the way the unpacking child is: it may
//     read the frames' folder and write one file, nothing else.
//   - The GIF is kept beside PROMPIT, in the project's loop folder (.prompit_loop/<project>/gif/), never inside the
//     project: the model can neither read nor change it. A recording belongs to ONE request: its file name and the SHA-256
//     of its text. A request written in Pep, moved, copied, rewritten by anything but a step, or whose recording failed has
//     none, and cannot be approved. Recordings go when their request is no longer waiting, and after 7 days at most.
//   - A courier whose code does not know a GIF request would send its words without the picture, so no such request is
//     written into outbox/ while that courier is installed (gifWriteRefusal), and none is approved (the OUTBOX's reader).
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

import { joinPath, sha256HexBytes, lstatSafe, isDir, statSafe } from "./prompit_core.ts";
import { loopDirFor, CONNECTOR_IMAGE_MAX_BYTES } from "./prompit_state.ts";
import { safeTarget, isInsideRoot, OUTBOX_DIR } from "./prompit_paths.ts";
import { SCRIPT_DIR } from "./prompit_config.ts";
import { windowsProgram, redactSecrets } from "./prompit_secrets.ts";
import { sandboxEnv } from "./prompit_sandbox.ts";
import { imageKind, type OutImage } from "./prompit_images.ts";
import { parseOutboxItem, heldItems } from "./prompit_outbox.ts";
import { deployDirs } from "./prompit_deploy.ts";
import { renderPageAt, type RenderResult } from "./prompit_preview.ts";
import { type EnforceRules } from "./prompit_rules.ts";

/** The frames of one recording, the page time between two, and the window (prompit_gifwriter.ts GIF_W, GIF_H and
 *  GIF_MAX_FRAMES; pinned by a test). */
export const GIF_FRAMES = 24;
export const GIF_STEP_MS = 250;
export const GIF_SIZE = { w: 480, h: 360 } as const;
/** Recordings one run may make; past it a request is refused with the reason. One step makes one at most. */
export const GIF_PER_RUN = 6;
/** A recording is kept this long at most, whatever its request does. */
export const GIF_KEEP_MS = 7 * 24 * 60 * 60_000;
/** The folder under the project's loop folder. */
export const GIF_DIR = "gif";
/** The writer's script, beside PROMPIT, and how long it may take. */
export const GIF_WRITER_SCRIPT = "prompit_gifwriter.ts";
export const GIF_WRITER_TIMEOUT_MS = 120_000;
/** A GIF file no recording names, or a frames folder left by a stop, is cleared once it is this old. */
const GIF_STRAY_MS = 60 * 60_000;

export function gifDirFor(project: string): string {
  return joinPath(loopDirFor(project), GIF_DIR);
}

/** The name of one request's recording: its file name and the hash of its text. */
export function gifKey(name: string, raw: string): string {
  return sha256HexBytes(new TextEncoder().encode(`${name}\n${sha256HexBytes(new TextEncoder().encode(raw))}`));
}

/** Why a run may not record a page now, or null: its render's self-test did not pass, the step `step` already recorded one
 *  (one a step), or the run already recorded GIF_PER_RUN. `steps` is the run's set of steps that recorded. */
export function gifRefusal(render: { ok: boolean; brief?: string; error?: string }, steps: ReadonlySet<string>, step?: string): string | null {
  if (!render.ok) return `renders are off for this run (${render.brief ?? render.error ?? "the render's self-test did not pass"}), so no page can be recorded`;
  if (step !== undefined && steps.has(step)) return "this step already recorded a page, and one step records one: write this request again in a later step";
  if (steps.size >= GIF_PER_RUN) return `this run already recorded ${GIF_PER_RUN} GIFs, the most one run records`;
  return null;
}

/** What a recording's record says. The GIF itself is <gif dir>/<gif_sha256>.gif. */
export interface GifRecord { v: 1; name: string; request_sha256: string; page: string; gif_sha256: string; bytes: number; frames: number; moved: boolean; at: string }

/** A recording, as the run hands it on: the GIF's bytes and what they are. `rel` is the page. */
export type GifImage = OutImage & { frames: number; moved: boolean };

/** Whether the courier installed in `courierDir` knows a GIF request: its images.ts names one (namesGif). One installed
 *  before sends a pending request's words by its own rule and never looks for the picture. The file is the courier's CODE,
 *  never its settings or its secrets. */
export function courierKnowsGifs(courierDir: string): boolean {
  try {
    const p = joinPath(courierDir, "images.ts");
    const st = Deno.statSync(p);
    return st.isFile && st.size < 400_000 && Deno.readTextFileSync(p).includes("export function namesGif(");
  } catch { return false; }
}

/** The words for a courier too old to know a GIF request. */
export const GIF_OLD_COURIER = "the courier's code is older than this PROMPIT's and would send this request's words without its GIF: the operator presses update code first (DEPLOY, Courier)";

/** Why the text of a request may not be put into outbox/ now, or null: it names a GIF, and the courier installed knows
 *  nothing of one, so it could send the words alone. With no courier installed nothing is sent, and it may wait. "Names a
 *  GIF" is asked as the courier reads a request (its file decoded, a leading byte-order mark dropped, then JSON.parse) and
 *  as namesGif asks it, whatever PROMPIT's own parse makes of the rest: an old courier sends the words of a request that
 *  parse refuses all the same. */
export function gifWriteRefusal(content: string | undefined, courierDir: string = deployDirs().courier): string | null {
  if (!content) return null;
  let o: unknown;
  try { o = JSON.parse(content.replace(/^\uFEFF/, "")); } catch { return null; }
  if (!o || typeof o !== "object") return null;
  const gif = (o as Record<string, unknown>).gif;
  if (gif === undefined || gif === null || gif === "") return null;
  if (!courierDir || !isDir(courierDir) || courierKnowsGifs(courierDir)) return null;
  return GIF_OLD_COURIER;
}

/** Run the writer child: read the frames in `frames`, write `out`. What it said, or why it did not. */
export async function runGifWriter(frames: string, out: string, count: number, signal?: AbortSignal): Promise<{ ok: true; frames: number; moved: boolean } | { ok: false; error: string }> {
  if (frames.includes(",") || out.includes(",")) return { ok: false, error: "PROMPIT's folder holds a comma, which a permission line cannot carry" };
  const stop = AbortSignal.any([AbortSignal.timeout(GIF_WRITER_TIMEOUT_MS), ...(signal ? [signal] : [])]);
  try {
    const r = await new Deno.Command(windowsProgram(Deno.execPath()), {
      args: [
        "run", "--no-prompt", "--no-config", "--no-npm", "--no-remote", "--allow-import=127.0.0.1:1",
        `--allow-read=${frames}`, `--allow-write=${out}`,
        joinPath(SCRIPT_DIR, GIF_WRITER_SCRIPT), frames, out, String(count),
      ],
      // Its environment is the sandbox's short list (no secrets, nothing it does not need); output capped below.
      cwd: frames, env: sandboxEnv(), clearEnv: true, stdin: "null", stdout: "piped", stderr: "piped", signal: stop,
    }).output();
    const text = new TextDecoder().decode(r.stdout.subarray(0, 65536)).trim().split(/\r?\n/).pop() ?? "";
    let said: Record<string, unknown> = {};
    try { said = JSON.parse(text); } catch { /* not its line */ }
    if (r.code === 0 && said.ok === true && typeof said.frames === "number") return { ok: true, frames: said.frames, moved: said.moved === true };
    const err = typeof said.error === "string" ? said.error : new TextDecoder().decode(r.stderr.subarray(0, 8192)).trim().split(/\r?\n/).pop() || `the writer exited ${r.code}`;
    return { ok: false, error: String(err).slice(0, 300) };
  } catch (e) {
    if (signal?.aborted) return { ok: false, error: "the run was stopped" };
    return { ok: false, error: stop.aborted ? `the GIF writer did not finish in ${GIF_WRITER_TIMEOUT_MS / 1000} s` : `the GIF writer could not start (${(e as Error).name})` };
  }
}

type Render = typeof renderPageAt;
type Writer = typeof runGifWriter;

/** Record `page` of the project: GIF_FRAMES renders through renderPageAt, then the writer. The GIF's bytes, or why not. A
 *  page that asks for a file the project's rules fence stops the recording at that frame (its render has charged it, once),
 *  so one recording is never many reaches. The frames' folder is beside PROMPIT and goes when the recording ends. */
export async function recordPageGif(
  project: string, root: string, enforce: EnforceRules, page: string, signal?: AbortSignal,
  boundary?: (kind: string, what: string, immediate?: boolean) => void,
  render: Render = renderPageAt, writer: Writer = runGifWriter,
): Promise<{ ok: true; img: GifImage; ms: number } | { ok: false; error: string }> {
  const t0 = Date.now();
  const dir = gifDirFor(project);
  if (isInsideRoot(root, dir)) return { ok: false, error: "PROMPIT's loop folder is inside the project, so a recording would be too" };
  const frames = joinPath(dir, `frames-${crypto.randomUUID()}`);
  try { Deno.mkdirSync(frames, { recursive: true }); } catch (e) { return { ok: false, error: `no folder for the frames (${(e as Error).name})` }; }
  try {
    for (let i = 0; i < GIF_FRAMES; i++) {
      if (signal?.aborted) return { ok: false, error: "the run was stopped" };
      const at = GIF_STEP_MS * (i + 1);
      const out = joinPath(frames, `frame-${String(i).padStart(2, "0")}.png`);
      let r: RenderResult;
      try { r = await render(project, root, enforce, page, signal, boundary, { frame: { at, out, ...GIF_SIZE } }); }
      catch (e) { return { ok: false, error: `frame ${i + 1} could not be rendered (${(e as Error).name})` }; }
      const fenced = [...new Set([...(r.canary ?? []), ...(r.refused ?? [])])];
      if (fenced.length) return { ok: false, error: `the page asked for ${fenced.slice(0, 3).join(", ")}, which the project's read rules refuse; nothing was recorded` };
      if (!r.ok) return { ok: false, error: `frame ${i + 1} of ${GIF_FRAMES} (page time ${at} ms): ${r.error ?? "the render failed"}` };
      const st = lstatSafe(out);
      if (!st || !st.isFile) return { ok: false, error: `frame ${i + 1} of ${GIF_FRAMES} (page time ${at} ms): ${r.main?.pngNote ?? "the browser gave no screenshot"}` };
    }
    if (signal?.aborted) return { ok: false, error: "the run was stopped" };
    const out = joinPath(frames, "out.gif");
    const w = await writer(frames, out, GIF_FRAMES, signal);
    if (!w.ok) return { ok: false, error: w.error };
    const st = lstatSafe(out);
    if (!st || !st.isFile || st.isSymlink) return { ok: false, error: "the GIF writer left no file" };
    if (st.size > CONNECTOR_IMAGE_MAX_BYTES) return { ok: false, error: `the GIF is ${(st.size / 1048576).toFixed(1)} MB; a picture may be ${CONNECTOR_IMAGE_MAX_BYTES / 1048576} MB at most` };
    let bytes: Uint8Array;
    try { bytes = Deno.readFileSync(out); } catch (e) { return { ok: false, error: `the GIF could not be read (${(e as Error).name})` }; }
    if (imageKind(bytes) !== "gif" || bytes.length > CONNECTOR_IMAGE_MAX_BYTES) return { ok: false, error: "the writer's file is not a GIF within the picture size" };
    return { ok: true, img: { rel: page, bytes, ext: "gif", sha256: sha256HexBytes(bytes), frames: w.frames, moved: w.moved }, ms: Date.now() - t0 };
  } finally {
    try { Deno.removeSync(frames, { recursive: true }); } catch { /* swept later */ }
  }
}

/** What a run hands recordForRequest: its project, its render's self-test, the steps that recorded this run, its stop, and
 *  where the line the operator sees and the record's lines go. `record` is recordPageGif but for the suite. */
export interface GifRunContext {
  project: string; root: string; enforce: EnforceRules;
  render: { ok: boolean; brief?: string; error?: string };
  steps: Set<string>;
  signal?: AbortSignal;
  boundary?: (kind: string, what: string, immediate?: boolean) => void;
  emit: (line: string) => void;
  audit: (kind: string, line: string) => void;
  record?: typeof recordPageGif;
}

/** Record the page `page` that the request `rel` (its text `content`), written by the step `step`, names: refused by
 *  gifRefusal, or recorded and kept for exactly that request. The record gets a `gif` line (the page, frames, bytes, the
 *  start of the SHA-256, seconds) or a `gif-refused` line with the reason. Returns the recording, or why there is none. */
export async function recordForRequest(c: GifRunContext, rel: string, content: string, page: string, step?: string): Promise<GifImage | { error: string }> {
  const refusal = gifRefusal(c.render, c.steps, step);
  let got: GifImage | { error: string };
  if (refusal) got = { error: refusal };
  else {
    c.steps.add(step ?? `#${c.steps.size}`);
    c.emit(`● recording ${page} as a GIF for ${rel} (${GIF_FRAMES} frames)`);
    const r = await (c.record ?? recordPageGif)(c.project, c.root, c.enforce, page, c.signal, c.boundary);
    if (r.ok) {
      const kept = keepGifRecording(c.project, rel.split("/").pop() ?? rel, content, r.img);
      got = kept.ok ? r.img : { error: kept.error };
      const sha16 = r.img.sha256.slice(0, 16);
      if (kept.ok) c.audit("gif", `${rel}: ${page}, ${r.img.frames} frame(s)${r.img.moved ? "" : " (nothing moved in 6 seconds)"}, ${r.img.bytes.length} bytes, sha256 ${sha16}, ${(r.ms / 1000).toFixed(1)} s`);
    } else got = { error: r.error };
  }
  if ("error" in got) c.audit("gif-refused", `${rel}: ${page}: ${redactSecrets(got.error).slice(0, 300)}`);
  return got;
}

/** Keep a recording for the request `name` whose text is `raw`: the GIF first (named by its hash), then its record, so a
 *  record never names a GIF that is not there. */
export function keepGifRecording(project: string, name: string, raw: string, img: GifImage, now = Date.now()): { ok: true } | { ok: false; error: string } {
  const dir = gifDirFor(project);
  try {
    Deno.mkdirSync(dir, { recursive: true });
    const gif = joinPath(dir, `${img.sha256}.gif`);
    const st = lstatSafe(gif);
    if (!(st && st.isFile && !st.isSymlink && st.size === img.bytes.length)) {
      if (st) Deno.removeSync(gif);
      const tmp = `${gif}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      try { Deno.writeFileSync(tmp, img.bytes); Deno.renameSync(tmp, gif); } catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    }
    const rec: GifRecord = {
      v: 1, name, request_sha256: sha256HexBytes(new TextEncoder().encode(raw)), page: img.rel, gif_sha256: img.sha256,
      bytes: img.bytes.length, frames: img.frames, moved: img.moved, at: new Date(now).toISOString(),
    };
    const dst = joinPath(dir, `${gifKey(name, raw)}.json`);
    const tmp = `${dst}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try { Deno.writeTextFileSync(tmp, JSON.stringify(rec, null, 2) + "\n"); Deno.renameSync(tmp, dst); } catch (e) { try { Deno.removeSync(tmp); } catch { /* not made */ } throw e; }
    return { ok: true };
  } catch (e) { return { ok: false, error: `the recording could not be kept (${(e as Error).name})` }; }
}

/** The words for a request with no recording. */
export const GIF_NONE = "PROMPIT has no recording of it for this request: only a request a step of Pump or a Prop writes is recorded (not one written in Pep, moved or copied, nor one whose recording failed)";

function readRecord(project: string, name: string, raw: string): GifRecord | null {
  const p = joinPath(gifDirFor(project), `${gifKey(name, raw)}.json`);
  const st = lstatSafe(p);
  if (!st || !st.isFile || st.isSymlink || st.size > 4000) return null;
  try {
    const o = JSON.parse(Deno.readTextFileSync(p));
    if (!o || typeof o !== "object" || o.v !== 1 || o.name !== name || o.request_sha256 !== sha256HexBytes(new TextEncoder().encode(raw))) return null;
    if (typeof o.page !== "string" || typeof o.gif_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(o.gif_sha256)) return null;
    return o as GifRecord;
  } catch { return null; }
}

/** The recording of the request `name` whose text is `raw` and whose page is `page`, read again and checked: the record is
 *  this request's and this page's, the GIF is a plain file within the picture size, a GIF by its bytes, and the bytes the
 *  record names. Else why not. */
export function gifRecordingFor(project: string, name: string, raw: string, page: string): GifImage | { error: string } {
  const rec = readRecord(project, name, raw);
  if (!rec || rec.page !== page) return { error: GIF_NONE };
  const p = joinPath(gifDirFor(project), `${rec.gif_sha256}.gif`);
  const st = lstatSafe(p);
  if (!st || !st.isFile || st.isSymlink) return { error: GIF_NONE };
  if (st.size > CONNECTOR_IMAGE_MAX_BYTES) return { error: "its recording is larger than a picture may be" };
  let bytes: Uint8Array;
  try { bytes = Deno.readFileSync(p); } catch { return { error: GIF_NONE }; }
  const sha256 = sha256HexBytes(bytes);
  if (sha256 !== rec.gif_sha256 || imageKind(bytes) !== "gif") return { error: "its recording is not the one PROMPIT made" };
  return { rel: page, bytes, ext: "gif", sha256, frames: Number(rec.frames) || 1, moved: rec.moved === true };
}

/** A held reply was put into outbox/ under `to` (a name already there makes it -2, -3 ...): its recording goes with it. */
export function carryGifRecording(project: string, from: string, to: string, raw: string): void {
  if (from === to) return;
  const parsed = parseOutboxItem(raw);
  if ("error" in parsed || parsed.item.kind === "notify" || parsed.item.kind === "slack" || !parsed.item.gif) return;
  const got = gifRecordingFor(project, from, raw, parsed.item.gif);
  if (!("error" in got)) keepGifRecording(project, to, raw, got);
}

/** Clear the recordings whose request is no longer waiting (decided, sent, rewritten, gone; in outbox/ or held), any older
 *  than GIF_KEEP_MS, the GIFs no record names, and frames left by a stop. Returns how many records went. */
export function sweepGifRecordings(project: string, root: string | null, now = Date.now()): number {
  const dir = gifDirFor(project);
  let entries: Deno.DirEntry[] = [];
  try { entries = [...Deno.readDirSync(dir)]; } catch { return 0; }
  const held = heldItems(project);
  const waiting = (name: string, sha: string): boolean => {
    const texts: string[] = [];
    const src = root ? safeTarget(root, `${OUTBOX_DIR}/${name}`) : null;
    if (src) texts.push(src);
    for (const h of held) if (h.name === name) texts.push(h.abs);
    for (const p of texts) {
      try {
        const st = Deno.lstatSync(p);
        if (st.isFile && !st.isSymlink && st.size <= 200_000 && sha256HexBytes(Deno.readFileSync(p)) === sha) return true;
      } catch { /* not there */ }
    }
    return false;
  };
  let n = 0;
  const named = new Set<string>();
  for (const e of entries) {
    if (!e.isFile || !/^[0-9a-f]{64}\.json$/.test(e.name)) continue;
    const p = joinPath(dir, e.name);
    let keep = false;
    try {
      const st = Deno.statSync(p);
      const o = st.size <= 4000 ? JSON.parse(Deno.readTextFileSync(p)) : null;
      const young = now - (st.mtime?.getTime() ?? now) < GIF_KEEP_MS;
      if (o && typeof o === "object" && typeof o.name === "string" && typeof o.request_sha256 === "string" && young && waiting(o.name, o.request_sha256)) {
        keep = true;
        if (typeof o.gif_sha256 === "string") named.add(o.gif_sha256);
      }
    } catch { /* not a record */ }
    if (!keep) { try { Deno.removeSync(p); n++; } catch { /* next time */ } }
  }
  for (const e of entries) {
    if (/^[0-9a-f]{64}\.json$/.test(e.name)) continue;
    const m = /^([0-9a-f]{64})\.gif$/.exec(e.name);
    if (m && named.has(m[1])) continue;
    const p = joinPath(dir, e.name);
    const age = now - (statSafe(p)?.mtime?.getTime() ?? now);
    if (age < GIF_STRAY_MS) continue;
    try { Deno.removeSync(p, { recursive: true }); } catch { /* next time */ }
  }
  return n;
}
