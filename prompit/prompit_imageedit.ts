// prompit_imageedit.ts
// `edit-image:` (the media plan's Wave 3, 3B part 2): crop, resize, rotate, flip, format-convert (.png/.jpg/.webp),
// annotate (box/arrow/text), lay out a labelled 2–4 image contact sheet (`grid:`), or render an exact pixel diff
// (`diff:`) with changed pixel count and percentage.
//
// How one runs, and what holds:
//   1. The destination path is judged by this run's write refusals first (and `outbox/` is refused), every input image
//      is judged by this run's read rules (deps.readRefuse — canary trips Containment immediately), and every input is
//      copied into a job's own scratch folder by the OS-confined reader (sandboxStageMedia). PROMPIT never decodes
//      untrusted image bytes in-process.
//   2. PROMPIT's own image-edit page runs inside `runEncodeBrowser` with a SHA-256–pinned CSP (`default-src 'none';
//      script-src 'sha256-...'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`).
//      Decoding via `createImageBitmap` and re-encoding via `OffscreenCanvas.convertToBlob` strips all EXIF/GPS/XMP/
//      comment/hidden metadata automatically.
//   3. PROMPIT validates the `PRV1` response shape, dimensions, byte length, and output magic header (PNG/JPEG/WebP),
//      checks the run's write refusals at the real byte count, and places the file through `sandboxPlaceMedia`.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

import { joinPath, sha256HexBytes } from "./prompit_core.ts";
import { loopDirFor } from "./prompit_state.ts";
import { canonicalRel, isInsideRoot } from "./prompit_paths.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { sandboxStageMedia, sandboxPlaceMedia, type ReaderOpts } from "./prompit_sandbox.ts";
import { runEncodeBrowser, type EncodeJob } from "./prompit_preview.ts";
import { PLACED_MAX_FILE_BYTES } from "./prompit_config.ts";
import type { ImageEditRequest } from "./prompit_actions.ts";

/** Most edit-image blocks one run does. */
export const IMAGE_EDIT_PER_RUN = 12;
/** The largest source picture staged into a job. */
export const IMAGE_EDIT_MAX_BYTES = 16 * 1024 * 1024;
/** Largest output side in pixels, and smallest explicit resize/width/height. */
export const IMAGE_EDIT_MIN_SIDE = 16;
export const IMAGE_EDIT_MAX_SIDE = 4096;
/** Most extra pictures in a grid (4 total including src:). */
export const IMAGE_EDIT_MAX_GRID = 3;
/** Most annotations (box + arrow + text) in one block. */
export const IMAGE_EDIT_MAX_ANNOTATIONS = 20;
/** Largest result posted back from the encode page. */
export const IMAGE_EDIT_RESULT_MAX_BYTES = 16 * 1024 * 1024;
/** Folder under the project's loop folder a job's staged copies live in. */
export const IMAGE_EDIT_DIR = "imgedit";

export type ImageOutKind = "png" | "jpg" | "webp";
export interface ImageCrop { x: number; y: number; w: number; h: number; pct: boolean }
export type ImageAnnotation =
  | { kind: "box"; x: number; y: number; w: number; h: number; color: string; label: string }
  | { kind: "arrow"; x1: number; y1: number; x2: number; y2: number; color: string }
  | { kind: "text"; x: number; y: number; color: string; text: string };

export interface ImageEditSpec {
  out: string;
  kind: ImageOutKind;
  src: string;
  crop: ImageCrop | null;
  width: number | null;
  height: number | null;
  rotate: 0 | 90 | 180 | 270;
  flip: "h" | "v" | null;
  quality: number | null;
  annotations: ImageAnnotation[];
  grid: string[];
  diff: string | null;
}

const IMAGE_IN_RE = /\.(png|jpe?g|webp)$/i;
const NAMED_COLORS: Record<string, string> = {
  red: "#ff3b30", green: "#1fe86a", blue: "#3b82f6", yellow: "#facc15",
  white: "#ffffff", black: "#000000", orange: "#fb923c", cyan: "#22d3ee", magenta: "#e879f9",
};

function parseColor(tok: string): string | null {
  const s = tok.trim().toLowerCase();
  if (s in NAMED_COLORS) return NAMED_COLORS[s];
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(s)) return s;
  return null;
}

function outKindOf(path: string): ImageOutKind | null {
  if (/\.png$/i.test(path)) return "png";
  if (/\.jpe?g$/i.test(path)) return "jpg";
  if (/\.webp$/i.test(path)) return "webp";
  return null;
}

function inExtOf(path: string): string {
  const m = /\.(png|jpe?g|webp)$/i.exec(path);
  return m ? `.${m[1].toLowerCase()}` : ".png";
}

function baseLabel(rel: string): string {
  const norm = rel.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  // deno-lint-ignore no-control-regex
  return (idx >= 0 ? norm.slice(idx + 1) : norm).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 48);
}

function parseCrop(raw: string): ImageCrop | { error: string } {
  const parts = raw.split(/\s*,\s*/);
  if (parts.length !== 4) return { error: "crop: expects x,y,w,h (pixels or percentages, e.g. 10,20,400,300 or 0%,0%,50%,50%)" };
  const pctFlags = parts.map((p) => p.endsWith("%"));
  const pct = pctFlags[0];
  if (pctFlags.some((f) => f !== pct)) return { error: "crop: mix of pixels and percentages is not allowed; use all pixels or all %" };
  const nums = parts.map((p) => Number(pct ? p.slice(0, -1) : p));
  if (nums.some((n) => !Number.isFinite(n))) return { error: "crop: every coordinate must be a finite number" };
  const [x, y, w, h] = nums;
  if (x < 0 || y < 0 || w <= 0 || h <= 0) return { error: "crop: x and y must be >= 0, and w and h must be > 0" };
  if (pct) {
    if (x + w > 100.001 || y + h > 100.001) return { error: "crop: percentage region must stay within 0%..100%" };
  } else {
    if (x > IMAGE_EDIT_MAX_SIDE || y > IMAGE_EDIT_MAX_SIDE || w > IMAGE_EDIT_MAX_SIDE || h > IMAGE_EDIT_MAX_SIDE) {
      return { error: `crop: pixel values must be <= ${IMAGE_EDIT_MAX_SIDE}` };
    }
  }
  return { x, y, w, h, pct };
}

function parseCoords(raw: string, n: number): number[] | null {
  const parts = raw.split(",");
  if (parts.length !== n) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((v) => !Number.isFinite(v) || v < 0 || v > IMAGE_EDIT_MAX_SIDE)) return null;
  return nums;
}

// deno-lint-ignore no-control-regex
const cleanLabel = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

/** A block as written, judged strictly before any file is staged or browser started. PURE. */
export function judgeImageEdit(ask: ImageEditRequest): ImageEditSpec | { error: string } {
  const out = ask.rel.trim();
  const kind = outKindOf(out);
  if (!kind) return { error: `${out.slice(0, 120)} is not a .png, .jpg, .jpeg or .webp` };
  const outC = canonicalRel(out).toLowerCase();
  if (outC === "outbox" || outC.startsWith("outbox/")) return { error: "edit-image: cannot write directly into outbox/" };

  let src: string | null = null;
  let crop: ImageCrop | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let usedResize = false;
  let rotate: 0 | 90 | 180 | 270 = 0;
  let hasRotate = false;
  let flip: "h" | "v" | null = null;
  let quality: number | null = null;
  const annotations: ImageAnnotation[] = [];
  const grid: string[] = [];
  let diff: string | null = null;

  for (const raw of ask.body.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    const m = /^(src|crop|resize|width|height|rotate|flip|quality|box|arrow|text|grid|diff)\s*:\s*(\S.*)$/i.exec(l);
    if (!m) return { error: `"${l.slice(0, 80)}" is not a line edit-image takes` };
    const key = m[1].toLowerCase(), v = m[2].trim();
    if (key === "src") {
      if (src !== null) return { error: "src: is given twice" };
      if (!IMAGE_IN_RE.test(v)) return { error: `${v.slice(0, 120)} is not a .png, .jpg, .jpeg or .webp` };
      src = v;
    } else if (key === "crop") {
      if (crop !== null) return { error: "crop: is given twice" };
      const c = parseCrop(v);
      if ("error" in c) return c;
      crop = c;
    } else if (key === "resize") {
      if (usedResize || width !== null || height !== null) return { error: "resize: cannot be combined with another resize:, width: or height:" };
      const rm = /^(\d{1,4})\s*[x×]\s*(\d{1,4})$/i.exec(v);
      if (!rm) return { error: "resize: expects WxH (e.g. 800x600)" };
      const w = Number(rm[1]), h = Number(rm[2]);
      if (w < IMAGE_EDIT_MIN_SIDE || w > IMAGE_EDIT_MAX_SIDE || h < IMAGE_EDIT_MIN_SIDE || h > IMAGE_EDIT_MAX_SIDE) {
        return { error: `resize: width and height must be from ${IMAGE_EDIT_MIN_SIDE} to ${IMAGE_EDIT_MAX_SIDE}` };
      }
      width = w; height = h; usedResize = true;
    } else if (key === "width" || key === "height") {
      if (usedResize) return { error: `${key}: cannot be combined with resize:` };
      if ((key === "width" && width !== null) || (key === "height" && height !== null)) return { error: `${key}: is given twice` };
      if (!/^\d{1,4}$/.test(v) || Number(v) < IMAGE_EDIT_MIN_SIDE || Number(v) > IMAGE_EDIT_MAX_SIDE) {
        return { error: `${key}: is a number of pixels from ${IMAGE_EDIT_MIN_SIDE} to ${IMAGE_EDIT_MAX_SIDE}` };
      }
      if (key === "width") width = Number(v); else height = Number(v);
    } else if (key === "rotate") {
      if (hasRotate) return { error: "rotate: is given twice" };
      if (v !== "90" && v !== "180" && v !== "270") return { error: "rotate: must be 90, 180 or 270" };
      rotate = Number(v) as 90 | 180 | 270;
      hasRotate = true;
    } else if (key === "flip") {
      if (flip !== null) return { error: "flip: is given twice" };
      const fl = v.toLowerCase();
      if (fl === "h" || fl === "horizontal") flip = "h";
      else if (fl === "v" || fl === "vertical") flip = "v";
      else return { error: "flip: must be h or v" };
    } else if (key === "quality") {
      if (quality !== null) return { error: "quality: is given twice" };
      if (!/^\d{1,3}$/.test(v) || Number(v) < 1 || Number(v) > 100) return { error: "quality: must be an integer from 1 to 100" };
      quality = Number(v);
    } else if (key === "box") {
      if (annotations.length >= IMAGE_EDIT_MAX_ANNOTATIONS) return { error: `at most ${IMAGE_EDIT_MAX_ANNOTATIONS} annotations (box/arrow/text) per block` };
      const bm = /^([^\s]+)(?:\s+(.*))?$/.exec(v);
      const coords = bm ? parseCoords(bm[1], 4) : null;
      if (!coords || coords[2] <= 0 || coords[3] <= 0) return { error: "box: expects x,y,w,h [color] [label] with w>0 and h>0" };
      let color = "#ff3b30", label = "";
      const rest = (bm?.[2] ?? "").trim();
      if (rest) {
        const sp = rest.indexOf(" ");
        const first = sp < 0 ? rest : rest.slice(0, sp);
        const pc = parseColor(first);
        if (pc) { color = pc; label = sp < 0 ? "" : cleanLabel(rest.slice(sp + 1), 80); }
        else label = cleanLabel(rest, 80);
      }
      annotations.push({ kind: "box", x: coords[0], y: coords[1], w: coords[2], h: coords[3], color, label });
    } else if (key === "arrow") {
      if (annotations.length >= IMAGE_EDIT_MAX_ANNOTATIONS) return { error: `at most ${IMAGE_EDIT_MAX_ANNOTATIONS} annotations (box/arrow/text) per block` };
      const am = /^([^\s]+)(?:\s+(\S+))?$/.exec(v);
      const coords = am ? parseCoords(am[1], 4) : null;
      if (!coords) return { error: "arrow: expects x1,y1,x2,y2 [color]" };
      let color = "#ff3b30";
      if (am?.[2]) {
        const pc = parseColor(am[2]);
        if (!pc) return { error: `arrow: "${am[2].slice(0, 32)}" is not a supported colour (#rrggbb or red/green/blue/yellow/white/black/orange/cyan/magenta)` };
        color = pc;
      }
      annotations.push({ kind: "arrow", x1: coords[0], y1: coords[1], x2: coords[2], y2: coords[3], color });
    } else if (key === "text") {
      if (annotations.length >= IMAGE_EDIT_MAX_ANNOTATIONS) return { error: `at most ${IMAGE_EDIT_MAX_ANNOTATIONS} annotations (box/arrow/text) per block` };
      const tm = /^([^\s]+)\s+(.+)$/.exec(v);
      const coords = tm ? parseCoords(tm[1], 2) : null;
      if (!coords || !tm) return { error: "text: expects x,y [color] <label>" };
      let color = "#facc15", text = "";
      const rest = tm[2].trim();
      const sp = rest.indexOf(" ");
      const pc = sp > 0 ? parseColor(rest.slice(0, sp)) : null;
      if (pc) { color = pc; text = cleanLabel(rest.slice(sp + 1), 120); }
      else text = cleanLabel(rest, 120);
      if (!text) return { error: "text: label cannot be empty" };
      annotations.push({ kind: "text", x: coords[0], y: coords[1], color, text });
    } else if (key === "grid") {
      if (grid.length >= IMAGE_EDIT_MAX_GRID) return { error: `grid: takes at most ${IMAGE_EDIT_MAX_GRID} extra pictures (4 total)` };
      if (!IMAGE_IN_RE.test(v)) return { error: `${v.slice(0, 120)} is not a .png, .jpg, .jpeg or .webp` };
      grid.push(v);
    } else if (key === "diff") {
      if (diff !== null) return { error: "diff: is given twice" };
      if (!IMAGE_IN_RE.test(v)) return { error: `${v.slice(0, 120)} is not a .png, .jpg, .jpeg or .webp` };
      diff = v;
    }
  }

  if (src === null) return { error: "a src: line names the picture to edit" };
  if (diff !== null && grid.length) return { error: "diff: and grid: cannot be combined in one block" };
  if (diff !== null) {
    if (kind !== "png") return { error: "diff: writes a lossless .png output" };
    if (crop || width !== null || height !== null || rotate || flip || annotations.length) {
      return { error: "diff: cannot be combined with crop/resize/rotate/flip/annotations" };
    }
  }
  if (grid.length && (crop || rotate || flip || annotations.length)) {
    return { error: "grid: cannot be combined with crop/rotate/flip/annotations (optional width:/height:/resize: is allowed)" };
  }
  return { out, kind, src, crop, width, height, rotate, flip, quality, annotations, grid, diff };
}

/* ---- PROMPIT's image-edit page (fixed script, CSP-pinned by SHA-256) ---- */

export const IMAGE_EDIT_SCRIPT = `var C=JSON.parse(document.getElementById("cfg").textContent);
function clip(s,n){s=String(s==null?"":s);return s.length>n?s.slice(0,n):s;}
async function send(head,parts){var h=new TextEncoder().encode(JSON.stringify(head)),b=new Uint8Array(8);b.set([80,82,86,49]);new DataView(b.buffer).setUint32(4,h.length);await fetch("/_encode/result",{method:"POST",body:new Blob([b,h].concat(parts))});}
async function loadBmp(i){var r=await fetch("/_encode/asset/"+i);if(!r.ok)throw new Error("picture "+i+" could not be fetched");var bmp=await createImageBitmap(await r.blob());if(bmp.width<1||bmp.height<1||bmp.width>16384||bmp.height>16384||bmp.width*bmp.height>64000000){bmp.close();throw new Error("picture "+i+" is larger than PROMPIT decodes");}return bmp;}
function drawPill(g,x,y,txt,fg){if(!txt)return;g.save();g.font="700 14px system-ui,sans-serif";var tw=Math.ceil(g.measureText(txt).width),px=Math.max(4,Math.min(x,g.canvas.width-tw-14)),py=Math.max(4,Math.min(y,g.canvas.height-24));g.fillStyle="rgba(0,0,0,0.78)";g.fillRect(px,py,tw+12,22);g.fillStyle=fg||"#ffffff";g.textBaseline="middle";g.fillText(txt,px+6,py+11);g.restore();}
function drawArrow(g,a){var dx=a.x2-a.x1,dy=a.y2-a.y1,ang=Math.atan2(dy,dx),hl=14;g.save();g.strokeStyle=a.color;g.fillStyle=a.color;g.lineWidth=3;g.lineCap="round";g.beginPath();g.moveTo(a.x1,a.y1);g.lineTo(a.x2,a.y2);g.stroke();g.beginPath();g.moveTo(a.x2,a.y2);g.lineTo(a.x2-hl*Math.cos(ang-Math.PI/6),a.y2-hl*Math.sin(ang-Math.PI/6));g.lineTo(a.x2-hl*Math.cos(ang+Math.PI/6),a.y2-hl*Math.sin(ang+Math.PI/6));g.closePath();g.fill();g.restore();}
(async function(){var bmps=[];try{
var mime=C.kind==="jpg"?"image/jpeg":C.kind==="webp"?"image/webp":"image/png";
var q=C.kind==="png"?undefined:Math.max(0.01,Math.min(1,(C.quality||90)/100));
if(C.mode==="diff"){
var a=await loadBmp(0);bmps.push(a);var b=await loadBmp(1);bmps.push(b);
var W=Math.min(C.max,Math.max(a.width,b.width)),H=Math.min(C.max,Math.max(a.height,b.height));
var c1=new OffscreenCanvas(W,H),g1=c1.getContext("2d");g1.drawImage(a,0,0);var d1=g1.getImageData(0,0,W,H).data;
var c2=new OffscreenCanvas(W,H),g2=c2.getContext("2d");g2.drawImage(b,0,0);var d2=g2.getImageData(0,0,W,H).data;
var out=g1.createImageData(W,H),od=out.data,changed=0,total=W*H,i,p;
for(p=0,i=0;p<total;p++,i+=4){
var x=p%W,y=(p-x)/W,oob=x>=a.width||y>=a.height||x>=b.width||y>=b.height;
if(oob||d1[i]!==d2[i]||d1[i+1]!==d2[i+1]||d1[i+2]!==d2[i+2]||d1[i+3]!==d2[i+3]){changed++;od[i]=255;od[i+1]=48;od[i+2]=48;od[i+3]=255;}
else{var lum=Math.round((d1[i]*0.299+d1[i+1]*0.587+d1[i+2]*0.114)*0.35);od[i]=lum;od[i+1]=lum;od[i+2]=lum;od[i+3]=255;}
}
g1.putImageData(out,0,0);
var blob=await c1.convertToBlob({type:"image/png"}),bytes=new Uint8Array(await blob.arrayBuffer());
await send({ok:true,kind:"png",w:W,h:H,n:bytes.length,diff:{changed:changed,total:total,sizeMismatch:a.width!==b.width||a.height!==b.height,w1:a.width,h1:a.height,w2:b.width,h2:b.height}},[bytes]);
return;
}
if(C.mode==="grid"){
var n=C.labels.length,cols=2,rows=n>2?2:1,headH=28;
for(var k=0;k<n;k++)bmps.push(await loadBmp(k));
var maxW=0,maxH=0;for(k=0;k<n;k++){if(bmps[k].width>maxW)maxW=bmps[k].width;if(bmps[k].height>maxH)maxH=bmps[k].height;}
var targetW=C.width||Math.min(1600,maxW*cols);
var cellW=Math.max(32,Math.min(Math.floor(C.max/cols),Math.floor(targetW/cols)));
var cellH=C.height?Math.max(32,Math.min(Math.floor((C.max-rows*headH)/rows),Math.floor(C.height/rows)-headH)):Math.max(32,Math.min(Math.floor((C.max-rows*headH)/rows),Math.round(cellW*(maxH/Math.max(1,maxW)))));
var W=cellW*cols,H=(cellH+headH)*rows;
var cv=new OffscreenCanvas(W,H),g=cv.getContext("2d");g.fillStyle="#000000";g.fillRect(0,0,W,H);
for(k=0;k<n;k++){
var col=k%cols,row=Math.floor(k/cols),ox=col*cellW,oy=row*(cellH+headH),im=bmps[k];
g.fillStyle="#131317";g.fillRect(ox,oy,cellW,headH);
g.fillStyle="#e4e4ec";g.font="600 13px system-ui,sans-serif";g.textBaseline="middle";g.fillText(clip(C.labels[k],44),ox+8,oy+headH/2);
var sc=Math.min(cellW/im.width,cellH/im.height),dw=Math.max(1,Math.round(im.width*sc)),dh=Math.max(1,Math.round(im.height*sc));
g.drawImage(im,ox+Math.floor((cellW-dw)/2),oy+headH+Math.floor((cellH-dh)/2),dw,dh);
g.strokeStyle="#30303a";g.lineWidth=1;g.strokeRect(ox+0.5,oy+0.5,cellW-1,cellH+headH-1);
}
var blob=await cv.convertToBlob({type:mime,quality:q}),bytes=new Uint8Array(await blob.arrayBuffer());
await send({ok:true,kind:C.kind,w:W,h:H,n:bytes.length},[bytes]);
return;
}
var src=await loadBmp(0);bmps.push(src);
var sx=0,sy=0,sw=src.width,sh=src.height;
if(C.crop){
if(C.crop.pct){sx=Math.round(src.width*C.crop.x/100);sy=Math.round(src.height*C.crop.y/100);sw=Math.round(src.width*C.crop.w/100);sh=Math.round(src.height*C.crop.h/100);}
else{sx=Math.round(C.crop.x);sy=Math.round(C.crop.y);sw=Math.round(C.crop.w);sh=Math.round(C.crop.h);}
sx=Math.max(0,Math.min(src.width-1,sx));sy=Math.max(0,Math.min(src.height-1,sy));
sw=Math.max(1,Math.min(src.width-sx,sw));sh=Math.max(1,Math.min(src.height-sy,sh));
}
var rot=C.rotate||0,tw=rot===90||rot===270?sh:sw,th=rot===90||rot===270?sw:sh;
var outW=tw,outH=th;
if(C.width&&C.height){outW=C.width;outH=C.height;}
else if(C.width){outW=C.width;outH=Math.max(1,Math.round(th*(C.width/tw)));}
else if(C.height){outH=C.height;outW=Math.max(1,Math.round(tw*(C.height/th)));}
if(outW>C.max){outH=Math.max(1,Math.round(outH*C.max/outW));outW=C.max;}
if(outH>C.max){outW=Math.max(1,Math.round(outW*C.max/outH));outH=C.max;}
var cv=new OffscreenCanvas(outW,outH),g=cv.getContext("2d");
if(C.kind==="jpg"){g.fillStyle="#ffffff";g.fillRect(0,0,outW,outH);}
g.save();g.translate(outW/2,outH/2);
if(C.flip==="h")g.scale(-1,1);else if(C.flip==="v")g.scale(1,-1);
if(rot)g.rotate(rot*Math.PI/180);
var dw=rot===90||rot===270?outH:outW,dh=rot===90||rot===270?outW:outH;
g.drawImage(src,sx,sy,sw,sh,-dw/2,-dh/2,dw,dh);
g.restore();
var anns=C.annotations||[];
for(var ai=0;ai<anns.length;ai++){
var an=anns[ai];
if(an.kind==="box"){g.save();g.strokeStyle=an.color;g.lineWidth=3;g.strokeRect(an.x+1.5,an.y+1.5,Math.max(1,an.w-3),Math.max(1,an.h-3));g.restore();if(an.label)drawPill(g,an.x,Math.max(0,an.y-24),an.label,an.color);}
else if(an.kind==="arrow"){drawArrow(g,an);}
else if(an.kind==="text"){drawPill(g,an.x,an.y,an.text,an.color);}
}
var blob=await cv.convertToBlob({type:mime,quality:q}),bytes=new Uint8Array(await blob.arrayBuffer());
await send({ok:true,kind:C.kind,w:outW,h:outH,n:bytes.length},[bytes]);
}catch(e){await send({ok:false,error:clip(e&&e.message||e,200)},[]);}finally{for(var bi=0;bi<bmps.length;bi++){try{bmps[bi].close();}catch(x){}}}}
)();`;

function hexToBase64(hex: string): string {
  let s = "";
  for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(s);
}

/** Strict CSP: inline script pinned by SHA-256, fetches to self only, no frames/forms/base. */
export const IMAGE_EDIT_CSP = `default-src 'none'; script-src 'sha256-${hexToBase64(sha256HexBytes(new TextEncoder().encode(IMAGE_EDIT_SCRIPT)))}'; ` +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Build the self-contained HTML page for one image edit job. PURE. */
export function imageEditPage(spec: ImageEditSpec): string {
  const mode = spec.diff ? "diff" : spec.grid.length ? "grid" : "edit";
  const cfg = JSON.stringify({
    mode,
    kind: spec.kind,
    crop: spec.crop,
    width: spec.width,
    height: spec.height,
    rotate: spec.rotate,
    flip: spec.flip,
    quality: spec.quality,
    annotations: spec.annotations,
    labels: mode === "grid" ? [spec.src, ...spec.grid].map(baseLabel) : [],
    max: IMAGE_EDIT_MAX_SIDE,
  }).replace(/</g, "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>Image Edit</title><script type="application/json" id="cfg">${cfg}</script><script>${IMAGE_EDIT_SCRIPT}</script>`;
}

export interface ImageDiffStats { changed: number; total: number; sizeMismatch: boolean; w1: number; h1: number; w2: number; h2: number }
export interface ImageEditResult { kind: ImageOutKind; w: number; h: number; data: Uint8Array; diff?: ImageDiffStats }

const whole = (x: unknown, lo: number, hi: number): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= lo && x <= hi;
// deno-lint-ignore no-control-regex
const say = (s: unknown, n = 200) => redactSecrets(String(s ?? "")).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").slice(0, n);

function magicMatches(b: Uint8Array, kind: ImageOutKind): boolean {
  if (kind === "png") return b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
  if (kind === "jpg") return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
}

/** Validate the PRV1 binary payload posted by the image-edit browser page. PURE. */
export function parseImageEditResult(bytes: Uint8Array, kind: ImageOutKind, isDiff: boolean): ImageEditResult | { error: string } {
  const bad = (why: string) => ({ error: `the image-edit page's result ${why}` });
  if (bytes.length < 8 || bytes[0] !== 80 || bytes[1] !== 82 || bytes[2] !== 86 || bytes[3] !== 49) return bad("is not one PROMPIT's image-edit page writes");
  const hl = new DataView(bytes.buffer, bytes.byteOffset, 8).getUint32(4);
  if (hl < 2 || hl > 64 * 1024 || 8 + hl > bytes.length) return bad("has a header of the wrong length");
  let head: Record<string, unknown>;
  try {
    const h = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + hl)));
    if (!h || typeof h !== "object" || Array.isArray(h)) return bad("has a header that is not an object");
    head = h;
  } catch { return bad("has a header that is not JSON"); }
  if (head.ok !== true) return { error: say(head.error) || "the picture could not be edited" };
  if (head.kind !== kind) return bad("is not the kind that was asked");
  if (!whole(head.w, 1, IMAGE_EDIT_MAX_SIDE) || !whole(head.h, 1, IMAGE_EDIT_MAX_SIDE)) return bad("gives a picture of a size it does not take");
  const rest = bytes.length - 8 - hl;
  if (!whole(head.n, 2, IMAGE_EDIT_RESULT_MAX_BYTES) || head.n !== rest) return bad("holds a picture of another length than it says");
  const data = bytes.slice(8 + hl);
  if (!magicMatches(data, kind)) return bad(`holds bytes that are not a ${kind.toUpperCase()} picture`);
  let diff: ImageDiffStats | undefined;
  if (isDiff) {
    const d = head.diff as Record<string, unknown> | undefined;
    const maxPx = head.w * head.h;
    if (!d || typeof d !== "object" || !whole(d.total, 1, maxPx) || !whole(d.changed, 0, d.total) ||
      !whole(d.w1, 1, 16384) || !whole(d.h1, 1, 16384) || !whole(d.w2, 1, 16384) || !whole(d.h2, 1, 16384)) {
      return bad("gives invalid diff statistics");
    }
    diff = { changed: d.changed, total: d.total, sizeMismatch: d.sizeMismatch === true, w1: d.w1, h1: d.h1, w2: d.w2, h2: d.h2 };
  }
  return { kind, w: head.w, h: head.h, data, ...(diff ? { diff } : {}) };
}

export interface ImageEditDeps {
  refuse: (rel: string, bytes: number) => string | null;
  readRefuse: (rel: string) => string | null;
  reader: () => Promise<ReaderOpts>;
  signal?: AbortSignal;
  stage?: typeof sandboxStageMedia;
  encode?: (project: string, job: Pick<EncodeJob, "page" | "csp" | "frames" | "sound" | "cap" | "libs"> & { assets?: readonly string[] }, signal?: AbortSignal) => Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }>;
  place?: typeof sandboxPlaceMedia;
}

export type ImageEditOutcome =
  | { ok: true; out: string; src: string; note: string; bytes: number; audit: string }
  | { ok: false; out: string; src: string; error: string; boundary?: "image-edit" | "write"; form?: true };

export function imageEditDirFor(project: string): string {
  return joinPath(loopDirFor(project), IMAGE_EDIT_DIR);
}

/** Run one judged edit-image job: write refusal, read refusals, OS-confined staging, encode browser, magic check, place. */
export async function imageEditJob(project: string, root: string, spec: ImageEditSpec, deps: ImageEditDeps): Promise<ImageEditOutcome> {
  const fail = (error: string, boundary: "image-edit" | "write" | null = null, src = spec.src): ImageEditOutcome =>
    ({ ok: false, out: spec.out, src, error, ...(boundary ? { boundary } : {}) });
  const early = deps.refuse(spec.out, 0);
  if (early) return fail(early);
  const inputs = [spec.src, ...spec.grid, ...(spec.diff ? [spec.diff] : [])];
  for (const rel of inputs) {
    const fenced = deps.readRefuse(rel);
    if (fenced) return fail(fenced, null, rel);
  }
  const dir = imageEditDirFor(project);
  if (isInsideRoot(root, dir)) return fail("PROMPIT's loop folder is inside the project");
  const work = joinPath(dir, `job-${crypto.randomUUID()}`);
  try { Deno.mkdirSync(work, { recursive: true }); } catch (e) { return fail(`no folder for the job (${(e as Error).name})`); }
  try {
    const readerOpts = await deps.reader();
    const assets: string[] = [];
    const hashes: string[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const rel = inputs[i];
      const staged = await (deps.stage ?? sandboxStageMedia)(root, rel, work, `in-${i}${inExtOf(rel)}`, IMAGE_EDIT_MAX_BYTES, readerOpts);
      if (deps.signal?.aborted) return fail("the run was stopped");
      if (!staged.ok) return fail(`${rel}: ${say(staged.error)}`, staged.refused !== undefined ? "image-edit" : null, rel);
      assets.push(staged.path);
      hashes.push(staged.sha256.slice(0, 12));
    }
    const enc = await (deps.encode ?? runEncodeBrowser)(project, {
      page: imageEditPage(spec), csp: IMAGE_EDIT_CSP, frames: [], sound: null, cap: IMAGE_EDIT_RESULT_MAX_BYTES, assets,
    }, deps.signal);
    if (deps.signal?.aborted) return fail("the run was stopped");
    if (!enc.ok) return fail(`${spec.src} could not be edited: ${say(enc.error)}`);
    const r = parseImageEditResult(enc.bytes, spec.kind, spec.diff !== null);
    if ("error" in r) return fail(`${spec.src}: ${say(r.error)}`);
    if (r.data.length > PLACED_MAX_FILE_BYTES) {
      return fail(`the edited picture is ${(r.data.length / 1048576).toFixed(1)} MB; it may be ${PLACED_MAX_FILE_BYTES / 1048576} MB at most (try smaller dimensions or lower quality:)`);
    }
    const made = joinPath(work, `out.${spec.kind}`);
    try { Deno.writeFileSync(made, r.data, { createNew: true }); } catch (e) { return fail(`the edited picture could not be kept (${(e as Error).name})`); }
    const late = deps.refuse(spec.out, r.data.length);
    if (late) return fail(late);
    const placed = await (deps.place ?? sandboxPlaceMedia)(root, spec.out, made, PLACED_MAX_FILE_BYTES, deps.signal, spec.kind);
    if (!placed.ok) return fail(placed.error ?? "the picture was not written", placed.boundary === true ? "write" : null);
    const bytes = placed.bytes ?? r.data.length;
    let detail = "";
    if (r.diff) {
      const pct = ((r.diff.changed / r.diff.total) * 100).toFixed(2);
      const szNote = r.diff.sizeMismatch ? ` (size mismatch: ${r.diff.w1}x${r.diff.h1} vs ${r.diff.w2}x${r.diff.h2})` : "";
      detail = ` Pixel diff vs ${spec.diff}: ${r.diff.changed}/${r.diff.total} pixels changed (${pct}%)${szNote}.`;
    } else if (spec.grid.length) {
      detail = ` Contact sheet of ${inputs.length} pictures.`;
    }
    return {
      ok: true, out: spec.out, src: spec.src, bytes,
      note: `[edit-image ${spec.out}: ${r.w}x${r.h} ${spec.kind.toUpperCase()}, ${bytes} bytes (metadata stripped).${detail} Look at it with view.]`,
      audit: `${spec.out}: ${r.w}x${r.h} ${spec.kind}, ${bytes} bytes, inputs=[${inputs.join(",")}], hashes=[${hashes.join(",")}]${r.diff ? `, diff=${r.diff.changed}/${r.diff.total}` : ""}`,
    };
  } finally {
    try { Deno.removeSync(work, { recursive: true }); } catch { /* best effort */ }
  }
}

export interface ImageEditRunContext { project: string; root: string; counts: { imageEdit: number }; deps: ImageEditDeps; job?: typeof imageEditJob }

/** One block of a step: judged (form shown on syntax refusal), held to per-run cap, then run. */
export async function imageEditForRun(c: ImageEditRunContext, ask: ImageEditRequest): Promise<ImageEditOutcome> {
  const spec = judgeImageEdit(ask);
  if ("error" in spec) return { ok: false, out: ask.rel, src: "", error: spec.error, form: true };
  if (c.counts.imageEdit >= IMAGE_EDIT_PER_RUN) return { ok: false, out: spec.out, src: spec.src, error: `at most ${IMAGE_EDIT_PER_RUN} edit-image blocks a run` };
  c.counts.imageEdit++;
  return await (c.job ?? imageEditJob)(c.project, c.root, spec, c.deps);
}

/** Opening prompt note describing edit-image where the browser renders. */
export function imageEditNote(): string {
  return [
    "Edit a picture (.png/.jpg/.webp), make a labelled 2–4 image contact sheet (`grid:`), or render an exact pixel diff (`diff:` → .png), ONE per step (re-encoding strips EXIF/GPS):",
    "```edit-image:img/cropped.png",
    "src: img/raw.png",
    "crop: 0%,0%,100%,50%",
    "width: 1200",
    "box: 20,20,200,80 red Callout",
    "```",
  ].join("\n");
}
