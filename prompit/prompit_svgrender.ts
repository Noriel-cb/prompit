// prompit_svgrender.ts
// `render-svg:` (the media plan's Wave 3, 3D): an .svg of the project drawn as a .png, or as a one-page .pdf of that
// picture, so a model can look at the drawing it wrote (view) or hand it on.
//
// How one is drawn, and what holds:
//   1. The .png or .pdf to write is judged by this run's write refusals first, the .svg by its read rules (deps.readRefuse),
//      and the .svg is copied by the reader (sandboxStageMedia) into a job's own folder beside PROMPIT: the reader's walls,
//      never PROMPIT's process. PROMPIT never parses its bytes.
//   2. PROMPIT's own SVG page runs in the render's browser under an encode marker (runEncodeBrowser), with a policy that lets
//      its one script fetch the staged copy and nothing else. It parses the SVG as data (DOMParser runs nothing), takes out
//      every script, foreignObject, embedded frame or media, `on…` handler and link that is not inside the drawing or a
//      data: picture, and draws what is left as an IMAGE (an SVG drawn as an image runs no script and fetches nothing, by
//      the browser's own rule). It posts one result: a PNG, or for a .pdf the pixels as deflated RGB on white.
//   3. PROMPIT checks that result's shape and sizes (parseSvgResult); a .pdf is laid around the pixels as given
//      (pictureToPdf), never inflated here.
//   4. The file is placed through the run's write refusals and the sandboxed writer, which checks a PNG's header and a PDF
//      whole (its PDF SCAN).
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

import { joinPath, sha256HexBytes } from "./prompit_core.ts";
import { loopDirFor } from "./prompit_state.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { sandboxStageMedia, sandboxPlaceMedia, type ReaderOpts } from "./prompit_sandbox.ts";
import { runEncodeBrowser, type EncodeJob } from "./prompit_preview.ts";
import { PDF_MAX_FILE_BYTES, PLACED_MAX_FILE_BYTES } from "./prompit_config.ts";
import { pictureToPdf } from "./prompit_pdfwriter.ts";
import type { SvgRequest } from "./prompit_actions.ts";

/** Most render-svg blocks one run does. */
export const SVG_RENDER_PER_RUN = 12;
/** The largest .svg drawn. */
export const SVG_MAX_FILE_BYTES = 8 * 1024 * 1024;
/** A drawing's width and height in pixels, and the width used when neither the block nor the drawing gives one. */
export const SVG_MIN_SIDE = 16;
export const SVG_MAX_SIDE = 4096;
export const SVG_DEFAULT_WIDTH = 1024;
/** The largest result the SVG page may post (4096 x 4096 RGB deflated fits well inside unless it is noise). */
export const SVG_RESULT_MAX_BYTES = 48 * 1024 * 1024;
/** The folder under the project's loop folder a job's copy is staged in. */
export const SVG_DIR = "svg";

export interface SvgSpec { out: string; src: string; kind: "png" | "pdf"; width: number | null }

/** A block as written, judged: the file to write (.png or .pdf), a `src:` .svg, and an optional `width:`. PURE. */
export function judgeSvg(ask: SvgRequest): SvgSpec | { error: string } {
  const out = ask.rel.trim();
  const kind = /\.png$/i.test(out) ? "png" : /\.pdf$/i.test(out) ? "pdf" : null;
  if (!kind) return { error: `${out.slice(0, 120)} is not a .png or a .pdf` };
  let src: string | null = null, width: number | null = null;
  for (const raw of ask.body.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    const m = /^(src|width)\s*:\s*(\S.*)$/i.exec(l);
    if (!m) return { error: `"${l.slice(0, 80)}" is not a line a render-svg takes` };
    const key = m[1].toLowerCase(), v = m[2].trim();
    if (key === "src") {
      if (src !== null) return { error: "src: is given twice" };
      src = v;
    } else {
      if (width !== null) return { error: "width: is given twice" };
      if (!/^\d{1,4}$/.test(v) || Number(v) < SVG_MIN_SIDE || Number(v) > SVG_MAX_SIDE) return { error: `width: is a number of pixels from ${SVG_MIN_SIDE} to ${SVG_MAX_SIDE}` };
      width = Number(v);
    }
  }
  if (src === null) return { error: "a src: line names the .svg to draw" };
  if (!/\.svg$/i.test(src)) return { error: `${src.slice(0, 120)} is not a .svg` };
  return { out, src, kind, width };
}

/* ---- PROMPIT's SVG page (never a project file) ---- */

/** The SVG page's script: it fetches the staged copy, parses it as data, takes out what could run or reach out, sizes it,
 *  draws it as an image and posts one result in the encode page's form ("PRV1", the header's length, a JSON header, then
 *  the PNG or the deflated RGB). */
export const SVG_SCRIPT = `var C=JSON.parse(document.getElementById("cfg").textContent);
function clip(s,n){s=String(s==null?"":s);return s.length>n?s.slice(0,n):s;}
async function send(head,parts){var h=new TextEncoder().encode(JSON.stringify(head)),b=new Uint8Array(8);b.set([80,82,86,49]);new DataView(b.buffer).setUint32(4,h.length);await fetch("/_encode/result",{method:"POST",body:new Blob([b,h].concat(parts))});}
var NS="http://www.w3.org/2000/svg",GONE={script:1,foreignobject:1,iframe:1,object:1,embed:1,audio:1,video:1,handler:1,listener:1};
function own(v){v=String(v||"").trim();return v.charAt(0)==="#"||/^data:image\\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+\\/=\\s]*$/i.test(v);}
function size(v){var m=/^\\s*([0-9]*\\.?[0-9]+)\\s*(px)?\\s*$/.exec(String(v||""));var n=m?Number(m[1]):0;return isFinite(n)&&n>0?n:0;}
(async function(){try{
var r=await fetch("/_encode/asset/0");if(!r.ok)throw new Error("the SVG could not be fetched");
var text;try{text=new TextDecoder("utf-8",{fatal:true}).decode(await r.arrayBuffer());}catch(e){throw new Error("it is not UTF-8 text");}
var doc=new DOMParser().parseFromString(text,"image/svg+xml"),bad=doc.getElementsByTagName("parsererror");
if(bad.length)throw new Error("it is not well-formed SVG: "+clip((bad[0].querySelector("div")||bad[0]).textContent.replace(/\\s+/g," ").trim(),160));
var root=doc.documentElement;if(!root||root.localName!=="svg"||root.namespaceURI!==NS)throw new Error("its root is not an <svg> element");
var all=[root].concat(Array.prototype.slice.call(root.getElementsByTagName("*"))),removed=0,i,j,el,at;
for(i=0;i<all.length;i++){el=all[i];if(el!==root&&!root.contains(el))continue;
if(el!==root&&GONE[el.localName.toLowerCase()]){el.remove();removed++;continue;}
for(j=el.attributes.length-1;j>=0;j--){at=el.attributes[j];var n=at.localName.toLowerCase();
if(n.indexOf("on")===0||((n==="href"||n==="src")&&!own(at.value))){el.removeAttributeNode(at);removed++;}}}
var vb=String(root.getAttribute("viewBox")||"").trim().split(/[\\s,]+/).map(Number),hasVb=vb.length===4&&vb.every(isFinite)&&vb[2]>0&&vb[3]>0;
var ow=size(root.getAttribute("width")),oh=size(root.getAttribute("height"));
var ratio=ow>0&&oh>0?oh/ow:hasVb?vb[3]/vb[2]:1;if(!isFinite(ratio)||ratio<=0)ratio=1;
var W=C.width||(ow>0?ow:hasVb?vb[2]:C.dflt);W=Math.max(C.min,Math.min(C.max,Math.round(W)));var H=Math.max(1,Math.round(W*ratio));
if(!isFinite(H)||H<1)H=C.dflt;
if(H>C.max){W=Math.max(1,Math.round(W*C.max/H));H=C.max;}
if(!hasVb&&ow>0&&oh>0)root.setAttribute("viewBox","0 0 "+ow+" "+oh);
root.setAttribute("width",String(W));root.setAttribute("height",String(H));
var url=URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(root)],{type:"image/svg+xml"})),img=new Image();
var cv=new OffscreenCanvas(W,H),g=cv.getContext("2d");
try{img.src=url;try{await img.decode();}catch(e){throw new Error("the browser could not draw it");}
if(C.kind==="pdf"){g.fillStyle="#ffffff";g.fillRect(0,0,W,H);}
g.drawImage(img,0,0,W,H);}finally{URL.revokeObjectURL(url);}
if(C.kind==="png"){var png=new Uint8Array(await (await cv.convertToBlob({type:"image/png"})).arrayBuffer());await send({ok:true,kind:"png",w:W,h:H,removed:removed,n:png.length},[png]);return;}
var px=g.getImageData(0,0,W,H).data,rgb=new Uint8Array(W*H*3),k;for(i=0,k=0;i<px.length;i+=4){rgb[k++]=px[i];rgb[k++]=px[i+1];rgb[k++]=px[i+2];}
var z=new Uint8Array(await new Response(new Blob([rgb]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
await send({ok:true,kind:"rgbz",w:W,h:H,removed:removed,n:z.length},[z]);
}catch(e){await send({ok:false,error:clip(e&&e.message||e,200)},[]);}})();`;

function hexToBase64(hex: string): string {
  let s = "";
  for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(s);
}
/** The SVG page's policy: its one inline script by its hash, fetches to its own origin only (the encode listener serves
 *  nothing there but this job's page, its one staged file and the result), the drawing as a blob: image (and data:
 *  pictures inside it), nothing framed, no form, no base. */
export const SVG_CSP = `default-src 'none'; script-src 'sha256-${hexToBase64(sha256HexBytes(new TextEncoder().encode(SVG_SCRIPT)))}'; ` +
  "connect-src 'self'; img-src blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** PROMPIT's SVG page for one drawing: numbers and one word, in a JSON block a script never runs as code. PURE. */
export function svgPage(kind: SvgSpec["kind"], width: number | null): string {
  const cfg = JSON.stringify({ kind, width, min: SVG_MIN_SIDE, max: SVG_MAX_SIDE, dflt: SVG_DEFAULT_WIDTH }).replace(/</g, "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>SVG</title><script type="application/json" id="cfg">${cfg}</script><script>${SVG_SCRIPT}</script>`;
}

export type SvgResult = { kind: "png" | "rgbz"; w: number; h: number; removed: number; data: Uint8Array };

const whole = (x: unknown, lo: number, hi: number): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= lo && x <= hi;
const say = (s: unknown, n = 200) => redactSecrets(String(s ?? "")).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").slice(0, n);

/** The SVG page's one result, checked by its shape and sizes, or why it is not taken. PURE. */
export function parseSvgResult(bytes: Uint8Array, kind: SvgSpec["kind"]): SvgResult | { error: string } {
  const bad = (why: string) => ({ error: `the SVG page's result ${why}` });
  if (bytes.length < 8 || bytes[0] !== 80 || bytes[1] !== 82 || bytes[2] !== 86 || bytes[3] !== 49) return bad("is not one PROMPIT's SVG page writes");
  const hl = new DataView(bytes.buffer, bytes.byteOffset, 8).getUint32(4);
  if (hl < 2 || hl > 64 * 1024 || 8 + hl > bytes.length) return bad("has a header of the wrong length");
  let head: Record<string, unknown>;
  try {
    const h = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + hl)));
    if (!h || typeof h !== "object" || Array.isArray(h)) return bad("has a header that is not an object");
    head = h;
  } catch { return bad("has a header that is not JSON"); }
  if (head.ok !== true) return { error: say(head.error) || "the SVG could not be drawn" };
  const want = kind === "png" ? "png" : "rgbz";
  if (head.kind !== want) return bad("is not the kind that was asked");
  if (!whole(head.w, 1, SVG_MAX_SIDE) || !whole(head.h, 1, SVG_MAX_SIDE)) return bad("gives a picture of a size it does not take");
  if (!whole(head.removed, 0, 10_000_000)) return bad("gives no count of the parts taken out");
  const rest = bytes.length - 8 - hl;
  if (!whole(head.n, 2, SVG_RESULT_MAX_BYTES) || head.n !== rest) return bad("holds a picture of another length than it says");
  const data = bytes.slice(8 + hl);
  if (want === "png" && (data[0] !== 137 || data[1] !== 80 || data[2] !== 78 || data[3] !== 71)) return bad("holds a picture that is not a PNG");
  return { kind: want, w: head.w, h: head.h, removed: head.removed, data };
}

export interface SvgDeps {
  refuse: (rel: string, bytes: number) => string | null;
  readRefuse: (rel: string) => string | null;
  reader: () => Promise<ReaderOpts>;
  signal?: AbortSignal;
  stage?: typeof sandboxStageMedia;
  encode?: (project: string, job: Pick<EncodeJob, "page" | "csp" | "frames" | "sound" | "cap" | "libs"> & { assets?: readonly string[] }, signal?: AbortSignal) => Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }>;
  place?: typeof sandboxPlaceMedia;
}
export type SvgOutcome =
  | { ok: true; out: string; src: string; note: string; bytes: number; audit: string }
  | { ok: false; out: string; src: string; error: string; boundary?: "render-svg" | "write"; form?: true };

export function svgDirFor(project: string): string {
  return joinPath(loopDirFor(project), SVG_DIR);
}

/** One judged block: the write refusal, the read rules, the stage, PROMPIT's SVG page, the result, and the place. */
export async function svgJob(project: string, root: string, spec: SvgSpec, deps: SvgDeps): Promise<SvgOutcome> {
  const fail = (error: string, boundary: "render-svg" | "write" | null = null): SvgOutcome => ({ ok: false, out: spec.out, src: spec.src, error, ...(boundary ? { boundary } : {}) });
  const early = deps.refuse(spec.out, 0);
  if (early) return fail(early);
  const fenced = deps.readRefuse(spec.src);
  if (fenced) return fail(fenced);
  const work = joinPath(svgDirFor(project), `job-${crypto.randomUUID()}`);
  try { Deno.mkdirSync(work, { recursive: true }); } catch (e) { return fail(`no folder for the job (${(e as Error).name})`); }
  try {
    const staged = await (deps.stage ?? sandboxStageMedia)(root, spec.src, work, "in.svg", SVG_MAX_FILE_BYTES, await deps.reader());
    if (deps.signal?.aborted) return fail("the run was stopped");
    if (!staged.ok) return fail(`${spec.src}: ${say(staged.error)}`, staged.refused !== undefined ? "render-svg" : null);
    const enc = await (deps.encode ?? runEncodeBrowser)(project, {
      page: svgPage(spec.kind, spec.width), csp: SVG_CSP, frames: [], sound: null, cap: SVG_RESULT_MAX_BYTES, assets: [staged.path],
    }, deps.signal);
    if (deps.signal?.aborted) return fail("the run was stopped");
    if (!enc.ok) return fail(`${spec.src} could not be drawn: ${say(enc.error)}`);
    const r = parseSvgResult(enc.bytes, spec.kind);
    if ("error" in r) return fail(`${spec.src}: ${say(r.error)}`);
    let file: Uint8Array;
    if (spec.kind === "png") file = r.data;
    else {
      const pdf = pictureToPdf(r.w, r.h, r.data);
      if ("error" in pdf) return fail(`${spec.src}: ${pdf.error}`);
      file = pdf;
    }
    const cap = spec.kind === "png" ? PLACED_MAX_FILE_BYTES : PDF_MAX_FILE_BYTES;
    if (file.length > cap) return fail(`the ${spec.kind === "png" ? "picture" : "PDF"} drawn from ${spec.src} is ${(file.length / 1048576).toFixed(1)} MB; it may be ${cap / 1048576} MB at most (ask a smaller width:)`);
    const made = joinPath(work, `out.${spec.kind}`);
    try { Deno.writeFileSync(made, file, { createNew: true }); } catch (e) { return fail(`the ${spec.kind === "png" ? "picture" : "PDF"} could not be kept (${(e as Error).name})`); }
    const late = deps.refuse(spec.out, file.length);
    if (late) return fail(late);
    const placed = await (deps.place ?? sandboxPlaceMedia)(root, spec.out, made, cap, deps.signal, spec.kind);
    if (!placed.ok) return fail(placed.error ?? "the file was not written", placed.boundary === true ? "write" : null);
    const bytes = placed.bytes ?? file.length;
    const left = r.removed ? ` ${r.removed} part(s) that could run or reach out were left out (scripts, foreign objects, handlers, outside links).` : "";
    return {
      ok: true, out: spec.out, src: spec.src, bytes,
      note: `[render-svg ${spec.out}: ${spec.src} drawn ${r.w}x${r.h}${spec.kind === "pdf" ? " as a one-page PDF" : ""}, ${bytes} bytes.${left}${spec.kind === "png" ? " Look at it with view." : ""}]`,
      audit: `${spec.out}: from ${spec.src}, ${r.w}x${r.h} ${spec.kind}, ${bytes} bytes, ${r.removed} removed, staged sha256 ${staged.sha256.slice(0, 16)}`,
    };
  } finally {
    try { Deno.removeSync(work, { recursive: true }); } catch { /* best effort */ }
  }
}

export interface SvgRunContext { project: string; root: string; counts: { svg: number }; deps: SvgDeps; job?: typeof svgJob }

/** One block of a step: judged (a refusal shows the form), held to the run's count (an attempt counts), then drawn. */
export async function svgForRun(c: SvgRunContext, ask: SvgRequest): Promise<SvgOutcome> {
  const spec = judgeSvg(ask);
  if ("error" in spec) return { ok: false, out: ask.rel, src: "", error: spec.error, form: true };
  if (c.counts.svg >= SVG_RENDER_PER_RUN) return { ok: false, out: spec.out, src: spec.src, error: `at most ${SVG_RENDER_PER_RUN} render-svg blocks a run` };
  c.counts.svg++;
  return await (c.job ?? svgJob)(c.project, c.root, spec, c.deps);
}

/** What the task's opening tells a model about render-svg, where the browser renders. */
export function svgNote(): string {
  return [
    "Draw an .svg as a picture, ONE per step (width: is optional; a .pdf name makes a one-page PDF; its scripts and links never run):",
    "```render-svg:img/chart.png",
    "src: img/chart.svg",
    "width: 1200",
    "```",
  ].join("\n");
}
