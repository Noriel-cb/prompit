// prompit_pagevideo.ts
// A page as a video or a picture (next version, "Pump: Record a page as a video"). A model names a page in the project
// with ```record:<path.webm|path.mp4|path.png>; PROMPIT records it and writes the .webm (VP9, with Opus sound when a .wav
// is given), the .mp4 (the media plan's Wave 1: H.264, with AAC sound) or one .png into the project. Pump and Props both, built in ("Pump: Recording a page is built in"): wherever the
// render's self-test passed and the browser's encoder answered its own self-test (encoderSelfTest).
//
// How a video is made, and what holds:
//   1. Frames. renderPageAt with `frame`, one fresh load per frame at page time n x 1000 / fps (n counted from 1), the
//      seeded random sequence, the asked window: exactly the GIF recorder's loop, with every wall of the render (the
//      marker, the project's read fences, no network, the memory scope). A page that asks for a refused file records
//      nothing. The frames are kept beside PROMPIT (.prompit_loop/<project>/rec/), never in the project, and go when the
//      recording ends.
//   2. Encode. A browser run that loads only PROMPIT's encode page (ENCODE_PAGE, fixed text, its script pinned by its
//      hash in the page's CSP) under a one-time encode marker (prompit_preview.ts encodeMarker). It fetches the frames
//      and the sound by number, never by path, encodes them with the browser's own VideoEncoder and AudioEncoder in real
//      time, and posts the pieces back once. PROMPIT never decodes a piece: parseEncodeResult checks their count, times,
//      order and sizes, and nothing else.
//   3. The container. prompit_webm.ts writes the WebM, prompit_mp4.ts the MP4; isWebm or isMp4 and the size cap judge it
//      before it is placed.
//   4. Placed through the run's write refusals and the sandboxed writer (sandboxPlaceMedia), as a made video is.
// A picture is step 1 with one frame, placed as a .png.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

import { joinPath, lstatSafe, sha256HexBytes, statSafe } from "./prompit_core.ts";
import { loopDirFor } from "./prompit_state.ts";
import { safeTarget, isInsideRoot, sensitiveReadReason, pathRefusalReason } from "./prompit_paths.ts";
import { VIDEO_MAX_FILE_BYTES } from "./prompit_config.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { sandboxPlaceMedia, sandboxStageMedia, type ReaderOpts } from "./prompit_sandbox.ts";
import { isWebm, imageKind } from "./prompit_images.ts";
import { plainWav, PLAIN_WAV_WORDS } from "./prompit_outfiles.ts";
import { renderPageAt, renderBrowserPath, runEncodeBrowser, RENDER_VIRTUAL_TIME_MS, LOOP_VIEW_MAX_BYTES, type RenderResult, type EncodeJob } from "./prompit_preview.ts";
import { type EnforceRules } from "./prompit_rules.ts";
import { writeWebm, type WebmPiece } from "./prompit_webm.ts";
import { writeMp4, isMp4 } from "./prompit_mp4.ts";
import { type RecordRequest } from "./prompit_actions.ts";

/** The sizes a recording is made at, the first the default. Includes LTX-2.x native 1280x736 / 736x1280 so pages match
 *  generated clips without letterboxing, plus 1024x1024 and 1920x1080. */
export const RECORD_SIZES = ["1280x720", "1280x736", "640x360", "720x1280", "736x1280", "360x640", "1024x1024", "1920x1080"] as const;
/** Concurrent headless Chrome frame renders for real video recordings (frame 1 runs alone first as a pre-flight check). */
export const RECORD_PARALLEL = 3;
/** A video's length: whole or tenths of seconds from RECORD_SECONDS_MIN to RECORD_SECONDS_MAX, RECORD_SECONDS_DEFAULT when
 *  left out. */
export const RECORD_SECONDS_MIN = 1, RECORD_SECONDS_MAX = 20, RECORD_SECONDS_DEFAULT = 5;
/** The frames a second a video may ask for, the last the default. */
export const RECORD_FPS = [12, 24] as const;
export const RECORD_FPS_DEFAULT = 24;
/** A picture's page time: 0 to RECORD_AT_MAX_S seconds, the render's own page time when left out. */
export const RECORD_AT_MAX_S = 20;
/** What one run records at most; one step records one. */
export const RECORD_VIDEOS_PER_RUN = 4, RECORD_PICTURES_PER_RUN = 12;
/** The largest .wav a recording takes as its sound. */
export const RECORD_SOUND_MAX_BYTES = 32 * 1024 * 1024;
/** The largest result an encode run may hand back. */
export const RECORD_RESULT_MAX_BYTES = 32 * 1024 * 1024;
/** The largest header of a result (the pieces' list). */
export const RECORD_RESULT_HEAD_MAX = 1024 * 1024;
/** The folder under the project's loop folder. */
export const RECORD_DIR = "rec";

/** What a ```record: block (or the record_page call) asked, as written (prompit_actions.ts): judged by judgeRecordAsk. */
export type RecordAsk = RecordRequest;
/** A judged ask. `kind` "webm" and "mp4" are videos, "png" a picture. */
export interface RecordSpec {
  rel: string; kind: "webm" | "mp4" | "png"; w: number; h: number; page: string;
  seconds: number; fps: number; frames: number; sound: string | null; atMs: number;
}

/** Whether `ask` can be recorded as asked, and how; else why not. PURE. */
export function judgeRecordAsk(ask: RecordAsk): RecordSpec | { error: string } {
  const rel = String(ask.rel ?? "").trim();
  if (!rel) return { error: "no path on the fence line" };
  if (ask.stray !== undefined) return { error: `"${String(ask.stray).slice(0, 60)}" is not a line a record block takes (page:, sound:, fps:, at:)` };
  const kind = /\.webm$/i.test(rel) ? "webm" : /\.mp4$/i.test(rel) ? "mp4" : /\.png$/i.test(rel) ? "png" : null;
  if (!kind) return { error: `${rel}: a recording is written as .webm or .mp4 (a video) or .png (a picture)` };
  const size = ask.size === null ? RECORD_SIZES[0] : String(ask.size).trim().toLowerCase().replace(/[×*]/g, "x").replace(/\s+/g, "");
  if (!(RECORD_SIZES as readonly string[]).includes(size)) return { error: `${String(ask.size)} is not a size a recording is made at: ${RECORD_SIZES.join(", ")}` };
  const [w, h] = size.split("x").map(Number);
  const page = ask.page === null ? "" : String(ask.page).trim();
  if (!page) return { error: "no page: line names the page to record" };
  if (!/\.html?$/i.test(page)) return { error: `page: ${page} is not an .html page` };
  if (kind === "png") {
    if (ask.sound !== null) return { error: "sound: is for a video (.webm or .mp4), not a picture" };
    if (ask.fps !== null) return { error: "fps: is for a video (.webm or .mp4), not a picture" };
    let atMs = RENDER_VIRTUAL_TIME_MS;
    if (ask.at !== null) {
      const m = /^(\d{1,2}(?:\.\d{1,3})?)\s*(?:s|sec|secs|seconds?)?$/i.exec(String(ask.at).trim());
      const s = m ? Number(m[1]) : NaN;
      if (!(s >= 0 && s <= RECORD_AT_MAX_S)) return { error: `at: ${String(ask.at)} is not a page time from 0 to ${RECORD_AT_MAX_S} seconds, such as at: 2s` };
      // At least 1 ms: the browser never takes its screenshot under a page clock of 0 (measured, Chrome 158: it hangs until
      // the render's timeout), and 1 ms is the page's first moment all the same.
      atMs = Math.max(1, Math.round(s * 1000));
    }
    return { rel, kind, w, h, page, seconds: 0, fps: 0, frames: 1, sound: null, atMs };
  }
  if (ask.at !== null) return { error: "at: is for a picture (.png); a video records from its start" };
  const seconds = ask.seconds === null ? RECORD_SECONDS_DEFAULT : ask.seconds;
  if (!Number.isFinite(seconds) || seconds < RECORD_SECONDS_MIN || seconds > RECORD_SECONDS_MAX) return { error: `${seconds} s is not a length a recording takes: ${RECORD_SECONDS_MIN} to ${RECORD_SECONDS_MAX} seconds` };
  let fps: number = RECORD_FPS_DEFAULT;
  if (ask.fps !== null) {
    fps = /^\d{1,3}$/.test(String(ask.fps).trim()) ? Number(String(ask.fps).trim()) : NaN;
    if (!(RECORD_FPS as readonly number[]).includes(fps)) return { error: `fps: ${String(ask.fps)} is not a rate a recording takes: ${RECORD_FPS.join(" or ")}` };
  }
  const sound = ask.sound === null ? null : String(ask.sound).trim();
  if (sound !== null && !/\.wav$/i.test(sound)) return { error: `sound: ${sound} is not a .wav` };
  const tenths = Math.round(seconds * 10) / 10;
  return { rel, kind, w, h, page, seconds: tenths, fps, frames: Math.round(tenths * fps), sound, atMs: 0 };
}

/** The page time of frame `n` (counted from 1) at `fps`, in whole milliseconds. */
export function framePageMs(n: number, fps: number): number {
  return Math.round(n * 1000 / fps);
}
/** The time, in microseconds, the encode page gives frame `i` (counted from 0) of the video. */
export function frameVideoUs(i: number, fps: number): number {
  return Math.round(i * 1e6 / fps);
}

/** Why a run may not record now, or null: what one step and one run record. `steps` holds the steps that recorded,
 *  `videos` and `pictures` what this run recorded. PURE. */
export function recordCountRefusal(kind: "webm" | "mp4" | "png", videos: number, pictures: number): string | null {
  if (kind !== "png" && videos >= RECORD_VIDEOS_PER_RUN) return `this run already recorded ${RECORD_VIDEOS_PER_RUN} videos, the most one run records`;
  if (kind === "png" && pictures >= RECORD_PICTURES_PER_RUN) return `this run already recorded ${RECORD_PICTURES_PER_RUN} pictures, the most one run records`;
  return null;
}

/* ---- The encode page (PROMPIT's own, never a project file) ---- */

/** The encode page's script. It reads its settings from the page's JSON block, fetches the frames by number and the
 *  sound, encodes them with the browser's own encoders (VP9, a key frame every second; Opus in 20 ms pieces at 48 kHz;
 *  for an .mp4, H.264 in its avc form and AAC), and posts one result: "PRV1", the length of a JSON header (4 bytes,
 *  big-endian), the header (each video piece's time, key flag and length, each sound piece's time and length, the
 *  channels and Opus's pre-skip; for an .mp4 the H.264 configuration and the AAC one, in base64), then the pieces' bytes,
 *  video then sound. A probe (encoderSelfTest) draws two frames of its own and one silent sound piece, and then asks
 *  whether this browser can make an .mp4 (`x`: two H.264 frames and AAC silence, each with its configuration). */
export const ENCODE_SCRIPT = `(async function(){
var C=JSON.parse(document.getElementById("cfg").textContent),V=[],VD=[],A=[],AD=[],E=null,pre=null,vds=null,ads=null,X=null;
function fail(e){if(!E)E=String(e&&e.message||e).slice(0,200);}
function wait(ms){return new Promise(function(r){setTimeout(r,ms);});}
function view(x){return ArrayBuffer.isView(x)?new Uint8Array(x.buffer,x.byteOffset,x.byteLength):new Uint8Array(x);}
function b64(u){var s="",i;for(i=0;i<u.length;i++)s+=String.fromCharCode(u[i]);return btoa(s);}
function desc(m){return m&&m.decoderConfig&&m.decoderConfig.description?view(m.decoderConfig.description).slice():null;}
var CV=new OffscreenCanvas(C.w,C.h),G=CV.getContext("2d",{willReadFrequently:true}),Y=new Uint8Array(C.w*C.h*3/2);
function yuv(bm,i){G.drawImage(bm,0,0);var d=G.getImageData(0,0,C.w,C.h).data,w=C.w,h=C.h,u=w*h,v=u+u/4,k=219/255,m=224/1020,x,y,p,q,r,g,b;
for(p=0,q=0;p<u;p++,q+=4)Y[p]=(16+(0.2126*d[q]+0.7152*d[q+1]+0.0722*d[q+2])*k+0.5)|0;
for(y=0;y<h;y+=2)for(x=0;x<w;x+=2){q=(y*w+x)*4;p=(y/2)*(w/2)+x/2;r=d[q]+d[q+4]+d[q+w*4]+d[q+w*4+4];g=d[q+1]+d[q+5]+d[q+w*4+1]+d[q+w*4+5];b=d[q+2]+d[q+6]+d[q+w*4+2]+d[q+w*4+6];
Y[u+p]=(128+(-0.1146*r-0.3854*g+0.5*b)*m+0.5)|0;Y[v+p]=(128+(0.5*r-0.4542*g-0.0458*b)*m+0.5)|0;}
return new VideoFrame(Y,{format:"I420",codedWidth:w,codedHeight:h,timestamp:Math.round(i*1e6/C.fps),duration:Math.round(1e6/C.fps),colorSpace:{primaries:"bt709",transfer:"bt709",matrix:"bt709",fullRange:false}});}
function drawn(i){var cv=new OffscreenCanvas(C.w,C.h),g=cv.getContext("2d");g.fillStyle=i?"#1fe86a":"#000000";g.fillRect(0,0,C.w,C.h);return cv.transferToImageBitmap();}
async function send(head,parts){var h=new TextEncoder().encode(JSON.stringify(head)),b=new Uint8Array(8);b.set([80,82,86,49]);new DataView(b.buffer).setUint32(4,h.length);await fetch("/_encode/result",{method:"POST",body:new Blob([b,h].concat(parts))});}
async function mp4caps(){var h=false,a=false,x,n,e2;
try{var hc={codec:"avc1.640028",width:C.w,height:C.h,bitrate:C.bitrate,framerate:C.fps,avc:{format:"avc"}},s=await VideoEncoder.isConfigSupported(hc);
if(s&&s.supported){x=null;n=0;e2=null;var he=new VideoEncoder({output:function(c,m){n++;if(!x)x=desc(m);},error:function(e){e2=e;}});he.configure(hc);
for(var i=0;i<2;i++){var bm=drawn(i),f=yuv(bm,i);he.encode(f,{keyFrame:i===0});f.close();bm.close();}
await he.flush();he.close();h=!e2&&n===2&&!!x&&x.length>=7&&x[0]===1;}}catch(e){}
try{var acf={codec:"mp4a.40.2",sampleRate:48000,numberOfChannels:2,bitrate:128000},t=await AudioEncoder.isConfigSupported(acf);
if(t&&t.supported){x=null;n=0;e2=null;var ae2=new AudioEncoder({output:function(k,m){n++;if(!x)x=desc(m);},error:function(e){e2=e;}});ae2.configure(acf);
for(var j=0;j<4;j++){var ad2=new AudioData({format:"f32-planar",sampleRate:48000,numberOfFrames:1024,numberOfChannels:2,timestamp:Math.round(j*1024*1e6/48000),data:new Float32Array(2048)});ae2.encode(ad2);ad2.close();}
await ae2.flush();ae2.close();a=!e2&&n>0&&!!x&&x.length>=2;}}catch(e){}
return {h264:h,aac:a};}
try{
var avc=C.vc.indexOf("avc")===0,vn=avc?"H.264":"VP9",aac=C.ac==="mp4a.40.2";
var vc={codec:C.vc,width:C.w,height:C.h,bitrate:C.bitrate,framerate:C.fps};if(avc)vc.avc={format:"avc"};else{vc.bitrateMode="variable";vc.latencyMode="quality";}
var s=await VideoEncoder.isConfigSupported(vc);
if(!s||!s.supported)throw new Error("this browser cannot encode "+vn+" at "+C.w+"x"+C.h);
var ac=C.ch?{codec:C.ac,sampleRate:48000,numberOfChannels:C.ch,bitrate:C.ch*(aac?64000:48000)}:null;
if(ac){var t=await AudioEncoder.isConfigSupported(ac);if(!t||!t.supported)throw new Error("this browser cannot encode "+(aac?"AAC":"Opus")+" sound");}
var ve=new VideoEncoder({output:function(c,m){var d=new Uint8Array(c.byteLength);c.copyTo(d);V.push([c.timestamp,c.type==="key"?1:0,d.length]);VD.push(d);if(vds===null)vds=desc(m);},error:fail});
ve.configure(vc);
for(var i=0;i<C.n;i++){
var bm;
if(C.probe)bm=drawn(i);
else{var r=await fetch("/_encode/frame/"+i);if(!r.ok)throw new Error("frame "+(i+1)+" could not be fetched");bm=await createImageBitmap(await r.blob());}
if(bm.width!==C.w||bm.height!==C.h){var ww=bm.width,hh=bm.height;bm.close();throw new Error("frame "+(i+1)+" is "+ww+"x"+hh+", not "+C.w+"x"+C.h);}
var f=yuv(bm,i);
ve.encode(f,{keyFrame:i%C.fps===0});f.close();bm.close();
while(ve.encodeQueueSize>2&&!E)await wait(2);
if(E)throw new Error(E);
}
await ve.flush();ve.close();
if(ac){
var len=Math.round(C.seconds*48000),pcm=[],c;
if(C.probe){len=960;for(c=0;c<C.ch;c++)pcm.push(new Float32Array(960));}
else{
var raw=await(await fetch("/_encode/sound")).arrayBuffer();
var buf=await new OfflineAudioContext(C.ch,1,48000).decodeAudioData(raw);
len=Math.min(len,Math.ceil(buf.duration*48000));
var oc=new OfflineAudioContext(C.ch,len,48000),src=oc.createBufferSource();src.buffer=buf;src.connect(oc.destination);src.start();
var out=await oc.startRendering();for(c=0;c<C.ch;c++)pcm.push(out.getChannelData(c));
}
var ae=new AudioEncoder({output:function(k,m){var d=new Uint8Array(k.byteLength);k.copyTo(d);A.push([k.timestamp,d.length]);AD.push(d);
var x=desc(m);if(x&&ads===null)ads=x;if(pre===null&&x&&x.length>=12&&String.fromCharCode.apply(null,x.subarray(0,8))==="OpusHead")pre=x[10]|(x[11]<<8);},error:fail});
ae.configure(ac);
for(var at=0;at<len;at+=960){
var n=Math.min(960,len-at),p=new Float32Array(960*C.ch);
for(c=0;c<C.ch;c++)p.set(pcm[c].subarray(at,at+n),c*960);
var ad=new AudioData({format:"f32-planar",sampleRate:48000,numberOfFrames:960,numberOfChannels:C.ch,timestamp:Math.round(at*1e6/48000),data:p});
ae.encode(ad);ad.close();
while(ae.encodeQueueSize>8&&!E)await wait(2);
if(E)throw new Error(E);
}
await ae.flush();ae.close();
}
if(E)throw new Error(E);
if(C.probe)X=await mp4caps();
await send({ok:true,v:V,a:A,ch:C.ch||0,pre:pre,vd:avc&&vds?b64(vds):null,ad:aac&&ads?b64(ads):null,x:X},VD.concat(AD));
}catch(e){fail(e);await send({ok:false,error:E},[]);}
})();`;

function hexToBase64(hex: string): string {
  let bin = "";
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(bin);
}
/** The encode page's policy: its one script by its hash, fetches to its own origin, nothing else. */
export const ENCODE_CSP = `default-src 'none'; script-src 'sha256-${hexToBase64(sha256HexBytes(new TextEncoder().encode(ENCODE_SCRIPT)))}'; ` +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** What one encode run is told. `ch` is the sound's channels (0: silent). `mp4`: H.264 and AAC (the media plan's Wave 1),
 *  else VP9 and Opus. */
export interface EncodeSettings { w: number; h: number; fps: number; n: number; seconds: number; ch: 0 | 1 | 2; probe?: boolean; mp4?: boolean }
/** The H.264 an .mp4 recording is made with: High profile, level 4.0 (every recording size fits it). */
export const RECORD_H264 = "avc1.640028";

/** The bitrate a recording is encoded at: a quarter bit per pixel per frame with a 1.8 Mbps floor so captions and diagrams
 *  stay crisp even at 640x360 / 12 fps. */
export function recordBitrate(w: number, h: number, fps: number): number {
  return Math.max(1_800_000, Math.round(w * h * fps * 0.25));
}

/** PROMPIT's encode page for `cfg`: fixed text; the settings are numbers in a JSON block a script never runs as code. */
export function encodePage(cfg: EncodeSettings): string {
  const settings = JSON.stringify({ w: cfg.w, h: cfg.h, fps: cfg.fps, n: cfg.n, seconds: cfg.seconds, ch: cfg.ch, bitrate: recordBitrate(cfg.w, cfg.h, cfg.fps), probe: cfg.probe === true,
    vc: cfg.mp4 ? RECORD_H264 : "vp09.00.40.08", ac: cfg.mp4 ? "mp4a.40.2" : "opus" })
    .replace(/</g, "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>PROMPIT encode</title><script type="application/json" id="cfg">${settings}</script><script>${ENCODE_SCRIPT}</script>`;
}

/** The pieces a result carries, as parseEncodeResult hands them on. For an .mp4: `avcC`, the H.264 configuration, and the
 *  sound's `asc` (AAC's), where a WebM's sound has Opus's pre-skip. `caps`: a probe's answer, whether this browser can
 *  make an .mp4. */
export interface EncodePieces {
  video: WebmPiece[]; avcC?: Uint8Array;
  sound?: { channels: 1 | 2; preSkip: number; pieces: WebmPiece[]; asc?: Uint8Array };
  caps?: Mp4Caps;
}
/** Whether this machine's browser can make an .mp4: H.264 video, and AAC sound. */
export interface Mp4Caps { h264: boolean; aac: boolean }
/** Base64 in a result's header, as bytes: at most `max` of them, else null. */
function fromB64(x: unknown, max: number): Uint8Array | null {
  if (typeof x !== "string" || !x || x.length > Math.ceil(max / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(x)) return null;
  try { const bin = atob(x); return bin.length <= max ? Uint8Array.from(bin, (c) => c.charCodeAt(0)) : null; } catch { return null; }
}

const say = (s: unknown) => redactSecrets(String(s ?? "")).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);

/** The result an encode run posted, judged: the number of video pieces is the frames asked, their times are the frames'
 *  times in order, the first is a key frame, no piece is empty, the sound pieces are in time order, and the lengths add
 *  up to the bytes sent. Anything else is why there is no recording. PROMPIT never decodes a piece. PURE.
 *  `mp4` (the media plan's Wave 1): H.264 pieces may come in decode order (an encoder that reorders frames hands some
 *  back before an earlier one), so their times need only be the frames' times, each once; the result must carry the
 *  H.264 configuration (an avcC) and, with sound, AAC's (an AudioSpecificConfig) in place of Opus's pre-skip. */
export function parseEncodeResult(bytes: Uint8Array, want: { frames: number; fps: number; sound: 0 | 1 | 2; mp4?: boolean }): EncodePieces | { error: string } {
  const bad = (why: string) => ({ error: `the encode result ${why}` });
  if (bytes.length < 8 || bytes[0] !== 80 || bytes[1] !== 82 || bytes[2] !== 86 || bytes[3] !== 49) return bad("is not one PROMPIT's encode page writes");
  const hl = new DataView(bytes.buffer, bytes.byteOffset, 8).getUint32(4);
  if (hl < 2 || hl > RECORD_RESULT_HEAD_MAX || 8 + hl > bytes.length) return bad("has a header of the wrong length");
  let head: Record<string, unknown>;
  try {
    const o = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + hl)));
    if (!o || typeof o !== "object" || Array.isArray(o)) return bad("has a header that is not an object");
    head = o as Record<string, unknown>;
  } catch { return bad("has a header that is not JSON"); }
  if (head.ok !== true) return { error: `the browser's encoder said: ${say(head.error) || "nothing"}` };
  const v = head.v, a = head.a;
  if (!Array.isArray(v) || !Array.isArray(a)) return bad("lists no pieces");
  if (v.length !== want.frames) return bad(`holds ${v.length} video pieces for ${want.frames} frames`);
  const whole = (x: unknown, max: number) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= max;
  let at = 8 + hl;
  const video: WebmPiece[] = [];
  // An .mp4's pieces in decode order: each frame's time once.
  const times = want.mp4 ? new Set(Array.from({ length: want.frames }, (_, i) => frameVideoUs(i, want.fps))) : null;
  for (const [i, p] of v.entries()) {
    if (!Array.isArray(p) || p.length !== 3 || !whole(p[0], 1e12) || (p[1] !== 0 && p[1] !== 1) || !whole(p[2], RECORD_RESULT_MAX_BYTES)) return bad(`lists video piece ${i + 1} in a form it does not take`);
    if (times) { if (!times.delete(p[0] as number)) return bad(`gives video piece ${i + 1} the time ${p[0]} µs, which is no frame's or is given twice`); }
    else if (p[0] !== frameVideoUs(i, want.fps)) return bad(`gives video piece ${i + 1} the time ${p[0]} µs, not its frame's ${frameVideoUs(i, want.fps)} µs`);
    if (p[2] === 0) return bad(`holds an empty video piece (${i + 1})`);
    if (i === 0 && p[1] !== 1) return bad("does not open on a key frame");
    if (at + (p[2] as number) > bytes.length) return bad("is shorter than its pieces");
    video.push({ t: p[0] as number, key: p[1] === 1, data: bytes.slice(at, at + (p[2] as number)) });
    at += p[2] as number;
  }
  let avcC: Uint8Array | undefined, asc: Uint8Array | undefined;
  if (want.mp4) {
    const c = fromB64(head.vd, 4096);
    if (!c || c.length < 7 || c[0] !== 1) return bad("gives no H.264 configuration");
    avcC = c;
  }
  let sound: EncodePieces["sound"];
  if (want.sound) {
    if (head.ch !== want.sound) return bad(`gives the sound ${String(head.ch)} channel(s), not ${want.sound}`);
    if (want.mp4) {
      const c = fromB64(head.ad, 64);
      if (!c || c.length < 2 || (c[0] >> 3) !== 2) return bad("gives no AAC configuration");
      asc = c;
    } else if (!whole(head.pre, 65535)) return bad("gives no Opus pre-skip");
    if (!a.length) return bad("holds no sound pieces");
    const pieces: WebmPiece[] = [];
    let last = -1;
    for (const [i, p] of a.entries()) {
      if (!Array.isArray(p) || p.length !== 2 || !whole(p[0], 1e12) || !whole(p[1], RECORD_RESULT_MAX_BYTES)) return bad(`lists sound piece ${i + 1} in a form it does not take`);
      if ((p[0] as number) <= last) return bad(`holds sound piece ${i + 1} out of time order`);
      if (p[1] === 0) return bad(`holds an empty sound piece (${i + 1})`);
      if (at + (p[1] as number) > bytes.length) return bad("is shorter than its pieces");
      last = p[0] as number;
      pieces.push({ t: last, data: bytes.slice(at, at + (p[1] as number)) });
      at += p[1] as number;
    }
    sound = { channels: want.sound, preSkip: want.mp4 ? 0 : head.pre as number, pieces, ...(asc ? { asc } : {}) };
  } else if (a.length) return bad("holds sound for a silent video");
  if (at !== bytes.length) return bad("holds more bytes than its pieces");
  // A probe's answer on the .mp4 (absent from a recording's result, and from an older page's).
  const x = head.x as Record<string, unknown> | null | undefined;
  const caps = x && typeof x === "object" && typeof x.h264 === "boolean" && typeof x.aac === "boolean" ? { h264: x.h264, aac: x.aac } : undefined;
  return { video, ...(avcC ? { avcC } : {}), ...(sound ? { sound } : {}), ...(caps ? { caps } : {}) };
}

/* ---- The encoder's self-test ---- */

/** The probe's frames: two of PROMPIT's own, this small. */
const PROBE = { w: 320, h: 180, fps: 24, n: 2 } as const;
/** Whether a VP9 profile 0 key frame says its colour is full range (true), limited (false), or null when `b` is not the
 *  start of one. Hardware VP9 decoders refuse full range (Local, Windows, Chrome and Edge 158 on an NVIDIA GPU through
 *  D3D11: PIPELINE_ERROR_DECODE at the second key frame, 8 December 2026), so the encode page hands the encoder limited-range
 *  I420 frames and the self-test holds the browser to it. PURE. */
export function vp9FullRange(b: Uint8Array): boolean | null {
  if (b.length < 5 || (b[0] & 0xfc) !== 0x80 || b[1] !== 0x49 || b[2] !== 0x83 || b[3] !== 0x42) return null;
  return (b[4] >> 5) === 7 || ((b[4] >> 4) & 1) === 1;
}
type EncodeRun = (project: string, job: Pick<EncodeJob, "page" | "csp" | "frames" | "sound" | "cap">, signal?: AbortSignal) => Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }>;
/** Each browser's answer, once a PROMPIT start: kept for the process, never on disk. */
const selfTests = new Map<string, Promise<{ ok: true; mp4?: Mp4Caps } | { ok: false; error: string }>>();

/** Whether this machine's render browser can encode a recording: asked once a PROMPIT start per browser found, on the
 *  first Pump or Prop run. An encode run in probe mode encodes two frames and one silent sound piece of its own
 *  and posts them by the same route; the answer must pass parseEncodeResult. A probe the run's stop cut short is not
 *  kept, so the next run asks again. */
export function encoderSelfTest(project: string, signal?: AbortSignal, run: EncodeRun = runEncodeBrowser): Promise<{ ok: true; mp4?: Mp4Caps } | { ok: false; error: string }> {
  const browser = renderBrowserPath();
  if (!browser) return Promise.resolve({ ok: false, error: "no Chrome on this machine" });
  const had = selfTests.get(browser);
  if (had) return had;
  const asked = (async (): Promise<{ ok: true; mp4?: Mp4Caps } | { ok: false; error: string }> => {
    const r = await run(project, { page: encodePage({ ...PROBE, seconds: 1, ch: 1, probe: true }), csp: ENCODE_CSP, frames: [], sound: null, cap: RECORD_RESULT_MAX_BYTES }, signal);
    if (!r.ok) return r;
    const got = parseEncodeResult(r.bytes, { frames: PROBE.n, fps: PROBE.fps, sound: 1 });
    if ("error" in got) return { ok: false, error: got.error };
    if (vp9FullRange(got.video[0].data) !== false) return { ok: false, error: "the browser's encoder made full-range video, which hardware video decoders refuse" };
    // The media plan's Wave 1: whether an .mp4 can be made here (no answer from the page: it cannot).
    return { ok: true, mp4: got.caps ?? { h264: false, aac: false } };
  })();
  selfTests.set(browser, asked);
  asked.then(() => { if (signal?.aborted) selfTests.delete(browser); }, () => selfTests.delete(browser));
  return asked;
}
/** For the suite: forget every answer. */
export function forgetEncoderSelfTests(): void { selfTests.clear(); }

/** Whether page recording is offered, one decision for Pump, Prop and Pep ("Pep: Record a page"): asked only where the
 *  render's self-test passed (null otherwise), then the browser's encoder answers (encoderSelfTest, once a PROMPIT start). */
export function pageRecordingOffered(render: { ok: boolean }, project: string, signal?: AbortSignal): Promise<{ ok: true; mp4?: Mp4Caps } | { ok: false; error: string }> | null {
  return render.ok ? encoderSelfTest(project, signal) : null;
}

/** Whether recording might be offered, known at no cost (Planning's R8): false where this machine has no browser (the path
 *  check) or this PROMPIT start already kept a failed encoder answer for it. Starts nothing, keeps nothing: an answer still
 *  being asked, or none yet, is "might". */
export async function recordMayBeOffered(): Promise<boolean> {
  const browser = renderBrowserPath();
  if (!browser) return false;
  const had = selfTests.get(browser);
  if (!had) return true;
  const open = Symbol("open");
  const got = await Promise.race([had, Promise.resolve(open)]).catch(() => open);
  return typeof got === "symbol" || got.ok;
}

/** The line the operator sees where the render's self-test line is shown, and the audit's. */
export function encoderStartLine(r: { ok: true; mp4?: Mp4Caps } | { ok: false; error: string }): string {
  if (!r.ok) return `● recording pages is off for this run: the browser's encoder did not answer (${say(r.error)})`;
  const m = r.mp4;
  return "● recording pages: the browser's encoder answered" + (!m ? "" : m.h264 && m.aac ? "; .mp4 too" : m.h264 ? "; .mp4 without sound (no AAC encoder here)" : "; no .mp4 (no H.264 encoder here)");
}
/** Why `spec` (an .mp4) cannot be made with this browser's encoders, or null: H.264 always, AAC when it has sound. PURE. */
export function mp4RecordRefusal(caps: Mp4Caps | null, sound: boolean): string | null {
  if (!caps?.h264) return "this machine's browser cannot encode H.264, so it makes no .mp4; record a .webm instead";
  if (sound && !caps.aac) return "this machine's browser cannot encode AAC sound, so it makes no .mp4 with sound; record a .webm (VP9 and Opus sound) instead, or leave sound: out";
  return null;
}

/* ---- One recording ---- */

/** What recordPage needs from its run: the write refusals (asked before anything is made, and again with the bytes),
 *  the read refusal for the sound, the place (sandboxPlaceMedia but for the suite), the render and the encode run. */
export interface RecordDeps {
  refuse: (rel: string, bytes: number) => string | null;
  readRefuse: (rel: string) => string | null;
  reader?: () => Promise<ReaderOpts>;
  signal?: AbortSignal;
  boundary?: (kind: string, what: string, immediate?: boolean) => void;
  say?: (line: string) => void;
  render?: typeof renderPageAt;
  encode?: EncodeRun;
  place?: typeof sandboxPlaceMedia;
  /** What this browser can make for an .mp4 (encoderSelfTest's answer, asked once a start; the suite's stand-in). */
  mp4Caps?: () => Promise<Mp4Caps | null>;
}
export type RecordResult =
  | { ok: true; rel: string; kind: "webm" | "mp4" | "png"; page: string; size: string; seconds: number; fps: number; frames: number; atMs: number; sound: boolean; bytes: number; ms: number; layoutNote?: string }
  | { ok: false; rel: string; error: string; boundary?: boolean; form?: true };

export function recordDirFor(project: string): string {
  return joinPath(loopDirFor(project), RECORD_DIR);
}

/** Record `spec` (judged by judgeRecordAsk) of the project and place it. One result, said for the model. */
export async function recordPage(project: string, root: string, enforce: EnforceRules, spec: RecordSpec, deps: RecordDeps): Promise<RecordResult> {
  const t0 = Date.now();
  const { rel } = spec;
  const fail = (error: string, boundary = false): RecordResult => ({ ok: false, rel, error, ...(boundary ? { boundary: true } : {}) });
  const early = deps.refuse(rel, 0);
  if (early) return fail(early);
  // The media plan's Wave 1: an .mp4 only where this browser can encode it, said before a frame is rendered.
  if (spec.kind === "mp4") {
    let caps: Mp4Caps | null;
    try {
      caps = deps.mp4Caps ? await deps.mp4Caps() : await encoderSelfTest(project, deps.signal).then((r) => r.ok ? r.mp4 ?? null : null);
    } catch { caps = null; }
    const why = mp4RecordRefusal(caps, spec.sound !== null);
    if (why) return fail(why);
  }
  const dir = recordDirFor(project);
  if (isInsideRoot(root, dir)) return fail("PROMPIT's loop folder is inside the project, so a recording would be too");
  const work = joinPath(dir, `frames-${crypto.randomUUID()}`);
  try { Deno.mkdirSync(work, { recursive: true }); } catch (e) { return fail(`no folder for the frames (${(e as Error).name})`); }
  try {
    // The sound, read under the run's read rules and the sensitive list, as transcribe reads an audio file, and copied
    // beside the frames: the encode page is given the copy, never a path into the project.
    let sound: string | null = null, channels: 0 | 1 | 2 = 0;
    if (spec.sound) {
      const own = deps.readRefuse(spec.sound);
      if (own) return fail(`sound: ${own}`);
      const why = sensitiveReadReason(spec.sound);
      if (why) return fail(`sound: ${why}`, true);
      const abs = safeTarget(root, spec.sound);
      if (!abs) return fail(`sound: ${pathRefusalReason(root, spec.sound)}`, true);
      sound = joinPath(work, "sound.wav");
      if (deps.reader) {
        const staged = await sandboxStageMedia(root, spec.sound, work, "sound.wav", RECORD_SOUND_MAX_BYTES, await deps.reader());
        if (deps.signal?.aborted) return fail("the run was stopped");
        if (!staged.ok) return fail(`sound: ${spec.sound}: ${staged.error}`, staged.refused !== undefined);
        const head = new Uint8Array(44);
        let f: Deno.FsFile | null = null;
        try {
          f = Deno.openSync(staged.path, { read: true });
          let n = 0;
          while (n < 44) { const got = f.readSync(head.subarray(n)); if (got === null) break; n += got; }
          if (n < 44 || !plainWav(head, staged.size)) return fail(`sound: ${spec.sound}: ${PLAIN_WAV_WORDS}`);
        } catch (e) { return fail(`sound: ${spec.sound} could not be read (${(e as Error).name})`); }
        finally { try { f?.close(); } catch { /* closed */ } }
        channels = new DataView(head.buffer, head.byteOffset, 44).getUint16(22, true) as 1 | 2;
      } else {
        const st = lstatSafe(abs);
        if (!st || !st.isFile || st.isSymlink) return fail(`sound: ${spec.sound} is not a file in the project`);
        if (typeof st.nlink === "number" && st.nlink > 1) return fail(`sound: ${spec.sound} has another name (a hard link), so it is not read`);
        if (st.size > RECORD_SOUND_MAX_BYTES) return fail(`sound: ${spec.sound} is ${(st.size / 1048576).toFixed(1)} MB; ${RECORD_SOUND_MAX_BYTES / 1048576} MB is the most a recording's sound may be`);
        let wav: Uint8Array;
        try { wav = Deno.readFileSync(abs); } catch (e) { return fail(`sound: ${spec.sound} could not be read (${(e as Error).name})`); }
        if (wav.length > RECORD_SOUND_MAX_BYTES || !plainWav(wav.subarray(0, 44), wav.length)) return fail(`sound: ${spec.sound}: ${PLAIN_WAV_WORDS}`);
        channels = new DataView(wav.buffer, wav.byteOffset, 44).getUint16(22, true) as 1 | 2;
        try { Deno.writeFileSync(sound, wav); } catch (e) { return fail(`the sound could not be copied (${(e as Error).name})`); }
      }
    }
    // 1. The frames: render frame 1 first as a pre-flight check (catches fenced reads, <video> traps, and layout overflow
    //    before spending time on frames 2..N), then render the rest with bounded concurrency (RECORD_PARALLEL).
    const render = deps.render ?? renderPageAt;
    const frames: string[] = new Array(spec.frames);
    let layoutNote: string | undefined;
    deps.say?.(spec.kind === "png"
      ? `● recording ${spec.page} as a picture for ${rel} (${spec.w}x${spec.h}, page time ${spec.atMs} ms)`
      : `● recording ${spec.page} as a video for ${rel} (${spec.frames} frames, ${spec.w}x${spec.h}, ${spec.fps} fps)`);
    const renderOne = async (n: number): Promise<string | null> => {
      if (deps.signal?.aborted) return "the run was stopped";
      const at = spec.kind === "png" ? spec.atMs : framePageMs(n, spec.fps);
      const out = joinPath(work, `frame-${String(n).padStart(4, "0")}.png`);
      let r: RenderResult;
      try { r = await render(project, root, enforce, spec.page, deps.signal, deps.boundary, { frame: { at, out, w: spec.w, h: spec.h } }); }
      catch (e) { return `frame ${n} could not be rendered (${(e as Error).name})`; }
      const fenced = [...new Set([...(r.canary ?? []), ...(r.refused ?? [])])];
      if (fenced.length) return `the page asked for ${fenced.slice(0, 3).join(", ")}, which the project's read rules refuse; nothing was recorded`;
      if (!r.ok) return `frame ${n} of ${spec.frames} (page time ${at} ms): ${r.error ?? "the render failed"}`;
      if (n === 1) {
        const rep = r.main?.report;
        if (spec.kind !== "png" && (rep?.videos ?? 0) > 0) {
          return "this page embeds a <video> element, which virtual-time page recording cannot animate smoothly (it freezes and drops audio). Use edit-video: (edit_video) to add captions, overlays, trim, or splice an existing .webm instead";
        }
        const issues: string[] = [];
        if (rep?.overflow?.length) issues.push(`overflows ${spec.w}x${spec.h}: ${rep.overflow.slice(0, 2).join("; ")}`);
        if (rep?.clipped?.length) issues.push(`clipped text: ${rep.clipped.slice(0, 2).join("; ")}`);
        if (issues.length) layoutNote = issues.join(" · ");
      }
      const st = lstatSafe(out);
      if (!st || !st.isFile || st.isSymlink) return `frame ${n} of ${spec.frames} (page time ${at} ms): ${r.main?.pngNote ?? "the browser gave no screenshot"}`;
      frames[n - 1] = out;
      return null;
    };
    const firstErr = await renderOne(1);
    if (firstErr) return fail(firstErr);
    if (spec.frames > 1) {
      const par = deps.render ? 1 : Math.min(RECORD_PARALLEL, spec.frames - 1);
      let next = 2;
      let err: string | null = null;
      await Promise.all(Array.from({ length: par }, async () => {
        while (!err && !deps.signal?.aborted) {
          const n = next++;
          if (n > spec.frames) break;
          const e = await renderOne(n);
          if (e && !err) err = e;
        }
      }));
      if (err) return fail(err);
    }
    if (deps.signal?.aborted) return fail("the run was stopped");
    let made: string, cap: number;
    if (spec.kind === "png") {
      made = frames[0];
      cap = LOOP_VIEW_MAX_BYTES;
      let head: Uint8Array;
      try { head = Deno.readFileSync(made).subarray(0, 16); } catch { return fail("the picture could not be read"); }
      if (imageKind(head) !== "png") return fail("the browser's picture is not a PNG");
    } else {
      // 2. The encode run, in real time, under its own marker.
      const mp4 = spec.kind === "mp4";
      const cfg: EncodeSettings = { w: spec.w, h: spec.h, fps: spec.fps, n: spec.frames, seconds: spec.seconds, ch: channels, ...(mp4 ? { mp4 } : {}) };
      const enc = await (deps.encode ?? runEncodeBrowser)(project, { page: encodePage(cfg), csp: ENCODE_CSP, frames, sound, cap: RECORD_RESULT_MAX_BYTES }, deps.signal);
      if (deps.signal?.aborted) return fail("the run was stopped");
      if (!enc.ok) return fail(`the video could not be encoded: ${say(enc.error)}`);
      const pieces = parseEncodeResult(enc.bytes, { frames: spec.frames, fps: spec.fps, sound: channels, ...(mp4 ? { mp4 } : {}) });
      if ("error" in pieces) return fail(pieces.error);
      // 3. The container.
      let file: Uint8Array;
      try {
        file = !mp4
          ? writeWebm({ w: spec.w, h: spec.h, fps: spec.fps, video: pieces.video, ...(pieces.sound ? { sound: pieces.sound } : {}) })
          : writeMp4({
            w: spec.w, h: spec.h, fps: spec.fps,
            video: { codec: "avc1", avcC: pieces.avcC!, pieces: pieces.video.map((p) => ({ t: p.t, data: p.data, key: p.key === true })) },
            ...(pieces.sound ? { sound: { codec: "mp4a" as const, asc: pieces.sound.asc!, rate: 48000, channels: pieces.sound.channels, pieces: pieces.sound.pieces.map((p) => ({ t: p.t, data: p.data })) } } : {}),
          });
      } catch (e) { return fail(`the video could not be written (${say((e as Error).message)})`); }
      cap = VIDEO_MAX_FILE_BYTES;
      if (!(mp4 ? isMp4(file.subarray(0, 4096)) : isWebm(file)) || file.length > cap) return fail(`the written file is not ${mp4 ? "an MP4" : "a WebM"} within the size a video may be`);
      made = joinPath(work, mp4 ? "out.mp4" : "out.webm");
      try { Deno.writeFileSync(made, file); } catch (e) { return fail(`the video could not be kept (${(e as Error).name})`); }
    }
    // 4. Placed through the run's write refusals, asked again with the size, and the sandboxed writer.
    const size = statSafe(made)?.size ?? 0;
    const late = deps.refuse(rel, size);
    if (late) return fail(late);
    const placed = await (deps.place ?? sandboxPlaceMedia)(root, rel, made, cap, deps.signal, spec.kind);
    if (!placed.ok) return fail(placed.error ?? "the file was not written", placed.boundary === true);
    return {
      ok: true, rel, kind: spec.kind, page: spec.page, size: `${spec.w}x${spec.h}`, seconds: spec.seconds, fps: spec.fps, frames: spec.frames,
      atMs: spec.atMs, sound: !!sound, bytes: placed.bytes ?? size, ms: Date.now() - t0, ...(layoutNote ? { layoutNote } : {}),
    };
  } finally {
    try { Deno.removeSync(work, { recursive: true }); } catch { /* best effort */ }
  }
}

/** What a run hands recordForRun: its project and rules, this run's counts (kept by the run, one object for the whole
 *  run), its stop, the write and read refusals, where the boundary and the operator's line go, and `record`
 *  (recordPage but for the suite). */
export interface RecordRunContext {
  project: string; root: string; enforce: EnforceRules;
  counts: { videos: number; pictures: number };
  deps: RecordDeps;
  record?: typeof recordPage;
}

/** One ```record: block of a step: judged (a refusal shows the form), held to the run's counts (an attempt counts, as a
 *  GIF's does, so a page that fails is not tried without end), then recorded and placed. */
export async function recordForRun(c: RecordRunContext, ask: RecordAsk): Promise<RecordResult> {
  const spec = judgeRecordAsk(ask);
  if ("error" in spec) return { ok: false, rel: String(ask.rel ?? ""), error: spec.error, form: true };
  const count = recordCountRefusal(spec.kind, c.counts.videos, c.counts.pictures);
  if (count) return { ok: false, rel: spec.rel, error: count };
  if (spec.kind !== "png") c.counts.videos++; else c.counts.pictures++;
  return await (c.record ?? recordPage)(c.project, c.root, c.enforce, spec, c.deps);
}

/** The room of the PAGE RECORDINGS note, with every optional sentence on (held by a test; 500 for the note alone). */
export const RECORD_NOTE_ROOM = 840;
/** What the task's opening tells a model about the record verb (prompit_run.ts, directly after VIDEOS), only where it is
 *  offered. One sentence more when the video model (`video`) or the image model (`image`) is offered in the same run, so
 *  a model knows which verb is for what; and one (the media plan's Wave 1) when this browser can make an .mp4 (`mp4`,
 *  encoderSelfTest's answer), saying whether it can with sound. */
export function recordNote(video: boolean, image: boolean, mp4: Mp4Caps | null = null): string {
  return [
    "Record a page as a video or a picture, ONE per step:",
    "```record:clips/chart.webm",
    "page: charts/sales.html",
    "```",
    "(your own path; .webm is a video, .png a picture. A size and a length may follow the path, such as 1280x720 8s: write the ones asked for, or leave them out). PROMPIT plays the page with no network; a video takes minutes. Move things by the clock (performance.now()), never by counting frames. A record: block with no page: line is answered with the full form (sizes, lengths, sound, fps, at).",
    ...(video ? ["Use record: for charts, slides, text, captions and diagrams you can draw in a page; use video: for footage described in words."] : []),
    ...(image ? ["Use record: with a .png for a picture you can draw in a page; use image: for a picture described in words."] : []),
    ...(mp4?.h264 ? [mp4.aac ? "A path ending in .mp4 makes an MP4 video instead, where one is asked for." : "A path ending in .mp4 makes a silent MP4 video instead, where one is asked for (no sound: line)."] : []),
  ].join("\n");
}
