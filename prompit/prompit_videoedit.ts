// prompit_videoedit.ts
// Video inspection (video_info / ```video-info:) and patch-like non-destructive video editing (edit_video / ```edit-video:).
// Zero external dependencies, zero new network ports: demuxes WebM in pure TypeScript (prompit_webm.ts) and runs WebCodecs
// decoding, OffscreenCanvas compositing (trim, cut, patch/replace, concat, crop/fit, speed, styled captions/SRT, PNG
// overlays, audio keep/mix/replace/duck), and VP9/Opus encoding inside PROMPIT's existing sandboxed Chrome encode runner
// (runEncodeBrowser, CSP-pinned by SHA-256, Low-integrity/Job-Object/systemd-scoped, no network, no project paths).
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

import { joinPath, sha256HexBytes } from "./prompit_core.ts";
import { loopDirFor } from "./prompit_state.ts";
import { isInsideRoot, canonicalRel } from "./prompit_paths.ts";
import { VIDEO_MAX_FILE_BYTES } from "./prompit_config.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { sandboxStageMedia, sandboxPlaceMedia, type ReaderOpts } from "./prompit_sandbox.ts";
import { isWebm, imageKind } from "./prompit_images.ts";
import { isMp4, parseMp4, formatMp4Summary, writeMp4 } from "./prompit_mp4.ts";
import { placeAnchor, PLACE_ANCHORS, PICTURE_REF_MAX_BYTES } from "./prompit_imagegen.ts";
import { plainWav, PLAIN_WAV_WORDS } from "./prompit_outfiles.ts";
import { runEncodeBrowser, LOOP_VIEW_MAX_BYTES, type EncodeJob } from "./prompit_preview.ts";
import { writeWebm, parseWebm, formatWebmSummary } from "./prompit_webm.ts";
import { parseEncodeResult, recordBitrate, RECORD_H264, RECORD_RESULT_MAX_BYTES, RECORD_SOUND_MAX_BYTES, type Mp4Caps } from "./prompit_pagevideo.ts";
import { type VideoInfoRequest, type VideoEditRequest } from "./prompit_actions.ts";

/** Limits for video inspection and editing. */
export const VIDEO_EDIT_MAX_SECONDS = 60;
export const VIDEO_EDIT_MIN_SECONDS = 0.2;
export const VIDEO_EDIT_MAX_CLIPS = 6;
export const VIDEO_EDIT_MAX_OVERLAYS = 4;
export const VIDEO_EDIT_MAX_CUES = 120;
export const VIDEO_EDIT_PER_RUN = 12;
export const VIDEO_INFO_PER_RUN = 24;
export const VIDEO_EDIT_FPS = [12, 24, 30] as const;
export const VIDEO_EDIT_SRT_MAX_BYTES = 256 * 1024;
export const VIDEO_EDIT_DIR = "vedit";
export const VIDEO_EDIT_STYLES = ["bottom", "top", "center", "outline", "box"] as const;
export type CaptionStyle = typeof VIDEO_EDIT_STYLES[number];

const say = (s: unknown) => redactSecrets(String(s ?? "")).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 220);

function hexToBase64(hex: string): string {
  let bin = "";
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(bin);
}

/* ---- Pure-TS parsers: time, SRT, crop, overlay, sound ---- */

/** Parse a time string ("1.5s", "00:01:02.500", "2.4", "1:05.2") into seconds >= 0, or null. PURE. */
export function parseTimeSec(raw: string): number | null {
  const s = String(raw ?? "").trim().replace(/s(?:ec(?:s|onds?)?)?$/i, "").trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 && n <= 3600 ? n : null;
  }
  const m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0, min = Number(m[2]), sec = Number(m[3]);
  const ms = m[4] ? Number(m[4].padEnd(3, "0")) : 0;
  if (min >= 60 || sec >= 60) return null;
  return h * 3600 + min * 60 + sec + ms / 1000;
}

/** Parse a time span "start-end" (e.g. "0.5s-3.2s" or "1.0 - 2.5"), returning { start, end } with end > start, or null. PURE. */
export function parseTimeRange(raw: string): { start: number; end: number } | null {
  const m = /^([^\s-]+(?::[^\s-]+)*)\s*[-–to]+\s*([^\s-]+(?::[^\s-]+)*)$/i.exec(String(raw ?? "").trim());
  if (!m) return null;
  const start = parseTimeSec(m[1]), end = parseTimeSec(m[2]);
  if (start === null || end === null || end <= start) return null;
  return { start, end };
}

export interface CaptionCue { start: number; end: number; text: string }

/** Parse an .srt subtitle file into validated CaptionCue[]. PURE, bounded. */
export function parseSrt(text: string): CaptionCue[] {
  const clean = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = clean.split(/\n{2,}/);
  const cues: CaptionCue[] = [];
  for (const blk of blocks) {
    if (cues.length >= VIDEO_EDIT_MAX_CUES) break;
    const lines = blk.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const ti = lines.findIndex((l) => l.includes("-->"));
    if (ti < 0 || ti + 1 >= lines.length) continue;
    const parts = lines[ti].split("-->");
    if (parts.length !== 2) continue;
    const start = parseTimeSec(parts[0].trim().split(/\s+/)[0]);
    const end = parseTimeSec(parts[1].trim().split(/\s+/)[0]);
    if (start === null || end === null || end <= start) continue;
    const body = lines.slice(ti + 1).join("\n").replace(/<[^>]{1,64}>/g, "").trim().slice(0, 240);
    if (body) cues.push({ start, end, text: body });
  }
  return cues.sort((a, b) => a.start - b.start);
}

/* ---- Timeline compilation (PURE) ---- */

export interface TimelineSeg {
  clipIdx: number;
  srcStart: number;
  srcEnd: number;
  outStart: number;
  outEnd: number;
  speed: number;
  xfadeIn: number;
  fadeBlackIn: number;
  fadeBlackOut: number;
}

export interface TimelineInput {
  /** Duration in seconds of each clip in clips[] (clip 0 is src). */
  durations: number[];
  trim: { start: number; end: number } | null;
  cuts: { start: number; end: number }[];
  replaces: { start: number; end: number; clipIdx: number }[];
  concats: number[];
  speed: number;
  transition: { kind: "cut" | "crossfade" | "fade-black"; sec: number };
}

/** Compile trim, cuts, surgical replace patches, concats, speed, and transitions into a validated TimelineSeg list. PURE. */
export function compileTimeline(inp: TimelineInput): { segments: TimelineSeg[]; duration: number } | { error: string } {
  if (!inp.durations.length || !(inp.durations[0] > 0)) return { error: "source clip has no duration" };
  const baseDur = inp.durations[0];
  const tStart = inp.trim ? Math.min(inp.trim.start, baseDur) : 0;
  const tEnd = inp.trim ? Math.min(inp.trim.end, baseDur) : baseDur;
  if (tEnd - tStart < 0.05) return { error: `trim range ${tStart.toFixed(2)}s-${tEnd.toFixed(2)}s leaves less than 0.05 s of the ${baseDur.toFixed(2)} s clip` };

  // Build base clip pieces in source coordinates by applying cuts and replaces on [tStart, tEnd].
  type RawPiece = { clipIdx: number; s: number; e: number };
  type Mod = { start: number; end: number; kind: "cut" } | { start: number; end: number; kind: "replace"; clipIdx: number };
  const mods: Mod[] = [
    ...inp.cuts.map((c): Mod => ({ start: Math.max(tStart, c.start), end: Math.min(tEnd, c.end), kind: "cut" })),
    ...inp.replaces.map((r): Mod => ({ start: Math.max(tStart, r.start), end: Math.min(tEnd, r.end), kind: "replace", clipIdx: r.clipIdx })),
  ].filter((m) => m.end > m.start).sort((a, b) => a.start - b.start);

  for (let i = 1; i < mods.length; i++) {
    if (mods[i].start < mods[i - 1].end - 1e-6) return { error: "cut/replace time ranges overlap; give non-overlapping ranges" };
  }

  const pieces: RawPiece[] = [];
  let cur = tStart;
  for (const m of mods) {
    if (m.start > cur + 0.02) pieces.push({ clipIdx: 0, s: cur, e: m.start });
    if (m.kind === "replace") {
      const rDur = inp.durations[m.clipIdx] ?? 0;
      if (rDur > 0.04) pieces.push({ clipIdx: m.clipIdx, s: 0, e: rDur });
    }
    cur = m.end;
  }
  if (tEnd > cur + 0.02) pieces.push({ clipIdx: 0, s: cur, e: tEnd });
  for (const ci of inp.concats) {
    const d = inp.durations[ci] ?? 0;
    if (d > 0.04) pieces.push({ clipIdx: ci, s: 0, e: d });
  }
  if (!pieces.length) return { error: "timeline is empty after applying trim/cut" };

  const speed = inp.speed;
  const segments: TimelineSeg[] = [];
  let outAt = 0;
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    const outDur = (p.e - p.s) / speed;
    let xfadeIn = 0, fadeBlackIn = 0;
    if (i > 0 && inp.transition.sec > 0) {
      const prev = segments[i - 1];
      const maxTr = Math.min(inp.transition.sec, (prev.outEnd - prev.outStart) * 0.45, outDur * 0.45);
      if (maxTr >= 0.05) {
        if (inp.transition.kind === "crossfade") { xfadeIn = maxTr; outAt -= maxTr; }
        else if (inp.transition.kind === "fade-black") { prev.fadeBlackOut = maxTr / 2; fadeBlackIn = maxTr / 2; }
      }
    }
    segments.push({ clipIdx: p.clipIdx, srcStart: p.s, srcEnd: p.e, outStart: outAt, outEnd: outAt + outDur, speed, xfadeIn, fadeBlackIn, fadeBlackOut: 0 });
    outAt += outDur;
  }
  if (outAt < VIDEO_EDIT_MIN_SECONDS) return { error: `edited video is ${outAt.toFixed(2)} s; minimum is ${VIDEO_EDIT_MIN_SECONDS} s` };
  if (outAt > VIDEO_EDIT_MAX_SECONDS) return { error: `edited video is ${outAt.toFixed(1)} s; maximum is ${VIDEO_EDIT_MAX_SECONDS} s` };
  return { segments, duration: outAt };
}

/* ---- Browser worker scripts (fixed text, CSP-pinned by SHA-256) ---- */

function codecStringFor(webmCodec: string): string {
  const c = webmCodec.toUpperCase();
  if (c === "V_VP8") return "vp8";
  if (c === "V_VP9") return "vp09.00.40.08";
  return "";
}

/** Script for extracting 1 full-res frame or a 2x3 labelled contact-sheet PNG from a demuxed WebM via WebCodecs.
 *  Posts "PRI1" + 4-byte JSON header length + JSON header + raw PNG bytes. */
export const VIDEO_INFO_SCRIPT = `(async function(){
var C=JSON.parse(document.getElementById("cfg").textContent),E=null;
function fail(e){if(!E)E=String(e&&e.message||e).slice(0,200);}
async function send(head,part){
  var h=new TextEncoder().encode(JSON.stringify(head)),b=new Uint8Array(8);
  b.set([80,82,73,49]);new DataView(b.buffer).setUint32(4,h.length);
  await fetch("/_encode/result",{method:"POST",body:new Blob(part?[b,h,part]:[b,h])});
}
try{
  var raw=new Uint8Array(await(await fetch("/_encode/asset/0")).arrayBuffer());
  var frames=C.frames;
  var targets=C.targets;
  var need={};
  for(var ti=0;ti<targets.length;ti++){
    var wantUs=targets[ti].us,best=0;
    for(var i=0;i<frames.length;i++){if(frames[i][0]<=wantUs)best=i;else break;}
    var key=best;while(key>0&&!frames[key][1])key--;
    for(var j=key;j<=best;j++)need[j]=true;
    targets[ti].idx=best;
  }
  var wantIdx={};for(var ti=0;ti<targets.length;ti++)wantIdx[targets[ti].idx]=true;
  var got={},curIdx=[];
  var dec=new VideoDecoder({
    output:function(vf){
      var idx=curIdx.shift();
      if(wantIdx[idx]&&!got[idx]){got[idx]=vf;}else{vf.close();}
    },
    error:fail
  });
  var dc={codec:C.codec,codedWidth:C.w,codedHeight:C.h};
  if(C.desc&&C.desc.length)dc.description=new Uint8Array(C.desc);
  var sup=await VideoDecoder.isConfigSupported(dc);
  if(!sup||!sup.supported)throw new Error("browser cannot decode "+C.codec);
  dec.configure(dc);
  var keys=Object.keys(need).map(Number).sort(function(a,b){return a-b;});
  for(var k=0;k<keys.length;k++){
    var idx=keys[k],f=frames[idx];
    curIdx.push(idx);
    dec.decode(new EncodedVideoChunk({type:f[1]?"key":"delta",timestamp:f[0],data:raw.subarray(f[2],f[2]+f[3])}));
    if(E)throw new Error(E);
  }
  await dec.flush();dec.close();
  if(E)throw new Error(E);
  var outW=C.outW,outH=C.outH,cv=new OffscreenCanvas(outW,outH),g=cv.getContext("2d");
  g.fillStyle="#000";g.fillRect(0,0,outW,outH);
  if(C.grid){
    var cols=C.cols,rows=C.rows,tw=Math.floor(outW/cols),th=Math.floor(outH/rows);
    for(var ti=0;ti<targets.length;ti++){
      var vf=got[targets[ti].idx];
      var col=ti%cols,row=Math.floor(ti/cols),x=col*tw,y=row*th;
      if(vf){
        var sc=Math.min(tw/C.w,th/C.h),dw=Math.round(C.w*sc),dh=Math.round(C.h*sc);
        g.drawImage(vf,x+Math.floor((tw-dw)/2),y+Math.floor((th-dh)/2),dw,dh);
      }
      g.strokeStyle="rgba(255,255,255,0.22)";g.lineWidth=1;g.strokeRect(x+0.5,y+0.5,tw-1,th-1);
      var lbl="t="+targets[ti].sec.toFixed(2)+"s";
      g.font="700 16px system-ui,sans-serif";
      var mw=Math.ceil(g.measureText(lbl).width)+14;
      g.fillStyle="rgba(0,0,0,0.75)";g.fillRect(x+8,y+8,mw,24);
      g.fillStyle="#fff";g.textBaseline="middle";g.fillText(lbl,x+15,y+20);
    }
  }else{
    var vf0=got[targets[0].idx];
    if(!vf0)throw new Error("requested frame could not be decoded");
    g.drawImage(vf0,0,0,outW,outH);
  }
  for(var gk in got){try{got[gk].close();}catch(_){}}
  var blob=await cv.convertToBlob({type:"image/png"});
  var png=new Uint8Array(await blob.arrayBuffer());
  await send({ok:true,w:outW,h:outH,bytes:png.length},png);
}catch(e){fail(e);await send({ok:false,error:E},null);}
})();`;

export const VIDEO_INFO_CSP = `default-src 'none'; script-src 'sha256-${hexToBase64(sha256HexBytes(new TextEncoder().encode(VIDEO_INFO_SCRIPT)))}'; ` +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Script for patch-like video editing inside PROMPIT's sandboxed Chrome runner.
 *  Decodes VP8/VP9 video clips via VideoDecoder, mixes PCM/Opus/WAV audio via OfflineAudioContext,
 *  composites timeline segments, transitions, crop/fit, PNG overlays, and responsive captions onto OffscreenCanvas,
 *  converts to limited-range BT.709 I420 (hardware-decoder safe), encodes VP9 + Opus, and posts "PRV1". */
export const VIDEO_EDIT_SCRIPT = `(async function(){
var C=JSON.parse(document.getElementById("cfg").textContent),V=[],VD=[],A=[],AD=[],E=null,pre=null,vds=null,ads=null;
function fail(e){if(!E)E=String(e&&e.message||e).slice(0,220);}
function wait(ms){return new Promise(function(r){setTimeout(r,ms);});}
function view(x){return ArrayBuffer.isView(x)?new Uint8Array(x.buffer,x.byteOffset,x.byteLength):new Uint8Array(x);}
function b64(u){var s="",i;for(i=0;i<u.length;i++)s+=String.fromCharCode(u[i]);return btoa(s);}
function desc(m){return m&&m.decoderConfig&&m.decoderConfig.description?view(m.decoderConfig.description).slice():null;}
async function send(head,parts){
  var h=new TextEncoder().encode(JSON.stringify(head)),b=new Uint8Array(8);
  b.set([80,82,86,49]);new DataView(b.buffer).setUint32(4,h.length);
  await fetch("/_encode/result",{method:"POST",body:new Blob([b,h].concat(parts))});
}
var CV=new OffscreenCanvas(C.w,C.h),G=CV.getContext("2d",{willReadFrequently:true}),Y=new Uint8Array(C.w*C.h*3/2);
function yuv(i){
  var d=G.getImageData(0,0,C.w,C.h).data,w=C.w,h=C.h,u=w*h,v=u+u/4,k=219/255,m=224/1020,x,y,p,q,r,g,b;
  for(p=0,q=0;p<u;p++,q+=4)Y[p]=(16+(0.2126*d[q]+0.7152*d[q+1]+0.0722*d[q+2])*k+0.5)|0;
  for(y=0;y<h;y+=2)for(x=0;x<w;x+=2){q=(y*w+x)*4;p=(y/2)*(w/2)+x/2;r=d[q]+d[q+4]+d[q+w*4]+d[q+w*4+4];g=d[q+1]+d[q+5]+d[q+w*4+1]+d[q+w*4+5];b=d[q+2]+d[q+6]+d[q+w*4+2]+d[q+w*4+6];
  Y[u+p]=(128+(-0.1146*r-0.3854*g+0.5*b)*m+0.5)|0;Y[v+p]=(128+(0.5*r-0.4542*g-0.0458*b)*m+0.5)|0;}
  return new VideoFrame(Y,{format:"I420",codedWidth:w,codedHeight:h,timestamp:Math.round(i*1e6/C.fps),duration:Math.round(1e6/C.fps),colorSpace:{primaries:"bt709",transfer:"bt709",matrix:"bt709",fullRange:false}});
}
function placeBox(W,H,iw,ih,anchor,width){
  var m=Math.round(Math.min(W,H)*0.04);
  var w=width===null?iw:Math.max(1,Math.round(W*width/100));
  var h=Math.max(1,Math.round(w*ih/iw));
  var fit=Math.min(1,(W-2*m)/w,(H-2*m)/h);
  if(fit<1){w=Math.max(1,Math.floor(w*fit));h=Math.max(1,Math.floor(h*fit));}
  var col=anchor.endsWith("left")?"l":anchor.endsWith("right")?"r":"c";
  var row=anchor.startsWith("top")?"t":anchor.startsWith("bottom")?"b":"c";
  var x=col==="l"?m:col==="r"?W-w-m:Math.round((W-w)/2);
  var y=row==="t"?m:row==="b"?H-h-m:Math.round((H-h)/2);
  return {x:x,y:y,w:w,h:h};
}
function drawClipFrame(bm,sw,sh,alpha){
  if(!bm||alpha<=0)return;
  G.save();G.globalAlpha=Math.max(0,Math.min(1,alpha));
  var sx=0,sy=0,cw=sw,ch=sh;
  if(C.crop){
    sx=Math.round(C.crop[0]*sw);sy=Math.round(C.crop[1]*sh);
    cw=Math.max(2,Math.round(C.crop[2]*sw));ch=Math.max(2,Math.round(C.crop[3]*sh));
  }
  var sc=C.fit==="cover"?Math.max(C.w/cw,C.h/ch):Math.min(C.w/cw,C.h/ch);
  var dw=Math.round(cw*sc),dh=Math.round(ch*sc);
  var dx=Math.round((C.w-dw)/2),dy=Math.round((C.h-dh)/2);
  G.drawImage(bm,sx,sy,cw,ch,dx,dy,dw,dh);
  G.restore();
}
function wrapLines(text,maxW){
  var out=[],paras=String(text).split("\\n");
  for(var p=0;p<paras.length;p++){
    var words=paras[p].split(/\\s+/).filter(Boolean),line="";
    for(var i=0;i<words.length;i++){
      var test=line?line+" "+words[i]:words[i];
      if(line&&G.measureText(test).width>maxW){out.push(line);line=words[i];}else{line=test;}
    }
    if(line)out.push(line);
  }
  return out;
}
function drawCaption(text){
  var fs=Math.max(18,Math.round(C.h*0.044));
  var lh=Math.round(fs*1.28),maxW=Math.round(C.w*0.84);
  G.save();
  G.font="700 "+fs+"px system-ui, -apple-system, Segoe UI, sans-serif";
  G.textAlign="center";G.textBaseline="middle";
  var lines=wrapLines(text,maxW);
  if(!lines.length){G.restore();return;}
  var widest=0;for(var i=0;i<lines.length;i++)widest=Math.max(widest,G.measureText(lines[i]).width);
  var padX=Math.round(fs*0.55),padY=Math.round(fs*0.32);
  var boxW=Math.min(C.w-Math.round(C.w*0.08),Math.ceil(widest)+padX*2);
  var boxH=lines.length*lh+padY*2;
  var bx=Math.round((C.w-boxW)/2);
  var margin=Math.round(C.h*0.065);
  var by=C.capStyle==="top"?margin:C.capStyle==="center"?Math.round((C.h-boxH)/2):C.h-boxH-margin;
  if(C.capStyle!=="outline"){
    G.fillStyle=C.capStyle==="box"?"rgba(0,0,0,0.84)":"rgba(0,0,0,0.66)";
    var rad=Math.round(fs*0.26);
    G.beginPath();G.roundRect(bx,by,boxW,boxH,rad);G.fill();
  }
  for(var i=0;i<lines.length;i++){
    var ly=by+padY+lh*(i+0.5);
    if(C.capStyle==="outline"){
      G.lineJoin="round";G.lineWidth=Math.max(4,Math.round(fs*0.14));G.strokeStyle="rgba(0,0,0,0.92)";
      G.strokeText(lines[i],C.w/2,ly);
    }
    G.fillStyle="#ffffff";G.fillText(lines[i],C.w/2,ly);
  }
  G.restore();
}
function makeReader(clip,raw){
  var frames=clip.frames,dec=null,buf=[],nextFeed=0,lastFed=-1;
  async function init(){
    var dc={codec:clip.codec,codedWidth:clip.w,codedHeight:clip.h};
    if(clip.desc&&clip.desc.length)dc.description=new Uint8Array(clip.desc);
    var sup=await VideoDecoder.isConfigSupported(dc);
    if(!sup||!sup.supported)throw new Error("browser cannot decode "+clip.codec);
    dec=new VideoDecoder({output:function(vf){buf.push(vf);},error:fail});
    dec.configure(dc);
  }
  async function getAt(sec){
    var wantUs=Math.round(sec*1e6),target=0;
    for(var i=0;i<frames.length;i++){if(frames[i][0]<=wantUs)target=i;else break;}
    if(target<lastFed){
      await dec.flush();
      while(buf.length)buf.shift().close();
      nextFeed=target;while(nextFeed>0&&!frames[nextFeed][1])nextFeed--;
      lastFed=-1;
    }else if(nextFeed===0&&lastFed<0){
      nextFeed=target;while(nextFeed>0&&!frames[nextFeed][1])nextFeed--;
    }
    while(nextFeed<=target){
      var f=frames[nextFeed];
      dec.decode(new EncodedVideoChunk({type:f[1]?"key":"delta",timestamp:f[0],data:raw.subarray(f[2],f[2]+f[3])}));
      lastFed=nextFeed;nextFeed++;
      if(E)throw new Error(E);
      while(dec.decodeQueueSize>4&&!E)await wait(1);
    }
    var spun=0;
    while((dec.decodeQueueSize>0||(buf.length===0||buf[buf.length-1].timestamp<frames[target][0]))&&!E&&spun++<200)await wait(2);
    if((buf.length===0||buf[buf.length-1].timestamp<frames[target][0])&&!E){
      await dec.flush();
      lastFed=-1;
    }
    while(buf.length>1&&buf[1].timestamp<=frames[target][0])buf.shift().close();
    return buf.length?buf[0]:null;
  }
  function close(){
    while(buf.length)try{buf.shift().close();}catch(_){}
    if(dec)try{dec.close();}catch(_){}
  }
  return {init:init,getAt:getAt,close:close};
}
async function decodeClipAudio(clip,raw){
  var a=clip.audio;if(!a||!a.packets.length)return null;
  var ch=Math.min(2,Math.max(1,a.ch)),sr=a.rate||48000;
  if(a.codec==="pcm"){
    var totalBytes=0;for(var i=0;i<a.packets.length;i++)totalBytes+=a.packets[i][2];
    var samples=Math.floor(totalBytes/(2*ch));
    if(samples<=0)return null;
    var ab=new AudioBuffer({length:samples,numberOfChannels:ch,sampleRate:sr});
    var chans=[];for(var c=0;c<ch;c++)chans.push(ab.getChannelData(c));
    var sIdx=0;
    for(var i=0;i<a.packets.length;i++){
      var p=a.packets[i],off=p[1];
      var dv=new DataView(raw.buffer,raw.byteOffset+off,p[2]);
      for(var k=0;k+2*ch<=p[2]&&sIdx<samples;k+=2*ch,sIdx++){
        for(var c=0;c<ch;c++)chans[c][sIdx]=dv.getInt16(k+c*2,true)/32768;
      }
    }
    return ab;
  }
  if(a.codec==="opus"||a.codec==="aac"){
    var chunks=[];
    var ad=new AudioDecoder({
      output:function(data){
        var n=data.numberOfFrames,nc=data.numberOfChannels,arr=[];
        for(var c=0;c<nc;c++){var f32=new Float32Array(n);data.copyTo(f32,{planeIndex:c,format:"f32-planar"});arr.push(f32);}
        chunks.push({n:n,arr:arr,sr:data.sampleRate,nc:nc});
        data.close();
      },error:fail
    });
    var cfg={codec:a.codec==="aac"?"mp4a.40.2":"opus",sampleRate:a.codec==="aac"?sr:48000,numberOfChannels:ch};
    if(a.priv&&a.priv.length)cfg.description=new Uint8Array(a.priv);
    ad.configure(cfg);
    for(var i=0;i<a.packets.length;i++){
      var p=a.packets[i];
      ad.decode(new EncodedAudioChunk({type:"key",timestamp:p[0],data:raw.subarray(p[1],p[1]+p[2])}));
      if(E)throw new Error(E);
    }
    await ad.flush();ad.close();
    if(!chunks.length)return null;
    var tot=0;for(var i=0;i<chunks.length;i++)tot+=chunks[i].n;
    var skip=a.codec==="opus"?Math.min(tot,a.preSkip||0):0,outLen=tot-skip;
    if(outLen<=0)return null;
    var outRate=chunks[0].sr||(a.codec==="aac"?sr:48000);
    var ab=new AudioBuffer({length:outLen,numberOfChannels:ch,sampleRate:outRate});
    var chans=[];for(var c=0;c<ch;c++)chans.push(ab.getChannelData(c));
    var pos=0;
    for(var i=0;i<chunks.length;i++){
      var ck=chunks[i];
      for(var s=0;s<ck.n;s++){
        if(pos>=skip&&pos-skip<outLen){for(var c=0;c<ch;c++)chans[c][pos-skip]=ck.arr[Math.min(c,ck.nc-1)][s];}
        pos++;
      }
    }
    return ab;
  }
  return null;
}
try{
  var avc=!!C.mp4;
  var vc=avc?{codec:C.vc||"avc1.640028",width:C.w,height:C.h,bitrate:C.bitrate,framerate:C.fps,avc:{format:"avc"}}:{codec:"vp09.00.40.08",width:C.w,height:C.h,bitrate:C.bitrate,framerate:C.fps,bitrateMode:"variable",latencyMode:"quality"};
  var vs=await VideoEncoder.isConfigSupported(vc);
  if(!vs||!vs.supported)throw new Error("browser cannot encode "+(avc?"H.264":"VP9")+" at "+C.w+"x"+C.h);
  var ac=C.outCh?{codec:avc?"mp4a.40.2":"opus",sampleRate:48000,numberOfChannels:C.outCh,bitrate:C.outCh*(avc?64000:48000)}:null;
  if(ac){var as=await AudioEncoder.isConfigSupported(ac);if(!as||!as.supported)throw new Error("browser cannot encode "+(avc?"AAC":"Opus")+" audio");}
  var rawClips=[],readers=[];
  for(var ci=0;ci<C.clips.length;ci++){
    var raw=new Uint8Array(await(await fetch("/_encode/asset/"+C.clips[ci].asset)).arrayBuffer());
    rawClips.push(raw);
    var rd=makeReader(C.clips[ci],raw);await rd.init();readers.push(rd);
  }
  var ovImgs=[];
  for(var oi=0;oi<C.overlays.length;oi++){
    var r=await fetch("/_encode/asset/"+C.overlays[oi].asset);
    ovImgs.push(await createImageBitmap(await r.blob()));
  }
  var ve=new VideoEncoder({output:function(c,m){var d=new Uint8Array(c.byteLength);c.copyTo(d);V.push([c.timestamp,c.type==="key"?1:0,d.length]);VD.push(d);if(vds===null)vds=desc(m);},error:fail});
  ve.configure(vc);
  for(var i=0;i<C.n;i++){
    var t=i/C.fps;
    G.fillStyle="#000";G.fillRect(0,0,C.w,C.h);
    var active=[];
    for(var si=0;si<C.segs.length;si++){var sg=C.segs[si];if(t>=sg.outStart-1e-6&&t<sg.outEnd+1e-6)active.push(sg);}
    if(!active.length&&C.segs.length)active.push(C.segs[C.segs.length-1]);
    for(var ai=0;ai<active.length;ai++){
      var sg=active[ai],cl=C.clips[sg.clipIdx];
      var srcT=Math.min(sg.srcEnd,Math.max(sg.srcStart,sg.srcStart+(t-sg.outStart)*sg.speed));
      var vf=await readers[sg.clipIdx].getAt(srcT);
      var alpha=1;
      if(sg.xfadeIn>0&&t<sg.outStart+sg.xfadeIn)alpha=Math.min(alpha,(t-sg.outStart)/sg.xfadeIn);
      if(sg.fadeBlackIn>0&&t<sg.outStart+sg.fadeBlackIn)alpha=Math.min(alpha,(t-sg.outStart)/sg.fadeBlackIn);
      if(sg.fadeBlackOut>0&&t>sg.outEnd-sg.fadeBlackOut)alpha=Math.min(alpha,(sg.outEnd-t)/sg.fadeBlackOut);
      if(C.fadeIn>0&&t<C.fadeIn)alpha=Math.min(alpha,t/C.fadeIn);
      if(C.fadeOut>0&&t>C.seconds-C.fadeOut)alpha=Math.min(alpha,(C.seconds-t)/C.fadeOut);
      drawClipFrame(vf,cl.w,cl.h,alpha);
    }
    for(var oi=0;oi<C.overlays.length;oi++){
      var ov=C.overlays[oi];
      if(t>=ov.start&&t<=ov.end){
        var bm=ovImgs[oi],box=placeBox(C.w,C.h,bm.width,bm.height,ov.anchor,ov.width);
        G.drawImage(bm,box.x,box.y,box.w,box.h);
      }
    }
    for(var qi=0;qi<C.cues.length;qi++){
      var q=C.cues[qi];
      if(t>=q.start&&t<q.end){drawCaption(q.text);break;}
    }
    var f=yuv(i);
    ve.encode(f,{keyFrame:i%C.fps===0});f.close();
    while(ve.encodeQueueSize>2&&!E)await wait(2);
    if(E)throw new Error(E);
  }
  await ve.flush();ve.close();
  for(var ci=0;ci<readers.length;ci++)readers[ci].close();
  for(var oi=0;oi<ovImgs.length;oi++)ovImgs[oi].close();
  if(ac){
    var len=Math.max(960,Math.round(C.seconds*48000));
    var oc=new OfflineAudioContext(C.outCh,len,48000);
    var master=oc.createGain();master.connect(oc.destination);
    if(C.fadeIn>0){master.gain.setValueAtTime(0,0);master.gain.linearRampToValueAtTime(1,Math.min(C.fadeIn,C.seconds));}
    if(C.fadeOut>0){var fo=Math.max(0,C.seconds-C.fadeOut);master.gain.setValueAtTime(1,fo);master.gain.linearRampToValueAtTime(0,C.seconds);}
    var baseBus=oc.createGain();baseBus.connect(master);
    if(C.keepAudio){
      var clipBufs=[];
      for(var ci=0;ci<C.clips.length;ci++)clipBufs.push(await decodeClipAudio(C.clips[ci],rawClips[ci]));
      for(var si=0;si<C.segs.length;si++){
        var sg=C.segs[si],ab=clipBufs[sg.clipIdx];if(!ab)continue;
        var src=oc.createBufferSource();src.buffer=ab;src.playbackRate.value=sg.speed;
        var g=oc.createGain();src.connect(g);g.connect(baseBus);
        var sdur=Math.max(0,Math.min(sg.srcEnd,ab.duration)-sg.srcStart);
        if(sdur>0.01)src.start(sg.outStart,sg.srcStart,sdur);
      }
    }
    if(C.sound){
      var sRaw=await(await fetch("/_encode/asset/"+C.sound.asset)).arrayBuffer();
      var sBuf=await new OfflineAudioContext(C.outCh,1,48000).decodeAudioData(sRaw);
      var ss=oc.createBufferSource();ss.buffer=sBuf;
      var sg=oc.createGain();sg.gain.value=C.sound.vol;
      ss.connect(sg);sg.connect(master);
      ss.start(C.sound.at);
      if(C.keepAudio&&C.sound.duck<1){
        var d0=C.sound.at,d1=Math.min(C.seconds,d0+sBuf.duration);
        baseBus.gain.setValueAtTime(1,Math.max(0,d0-0.08));
        baseBus.gain.linearRampToValueAtTime(C.sound.duck,d0);
        baseBus.gain.setValueAtTime(C.sound.duck,d1);
        baseBus.gain.linearRampToValueAtTime(1,Math.min(C.seconds,d1+0.12));
      }
    }
    var out=await oc.startRendering(),pcm=[];
    for(var c=0;c<C.outCh;c++)pcm.push(out.getChannelData(c));
    var ae=new AudioEncoder({output:function(k,m){var d=new Uint8Array(k.byteLength);k.copyTo(d);A.push([k.timestamp,d.length]);AD.push(d);
      var x=desc(m);if(x&&ads===null)ads=x;if(pre===null&&x&&x.length>=12&&String.fromCharCode.apply(null,x.subarray(0,8))==="OpusHead")pre=x[10]|(x[11]<<8);},error:fail});
    ae.configure(ac);
    for(var at=0;at<len;at+=960){
      var n=Math.min(960,len-at),p=new Float32Array(960*C.outCh);
      for(var c=0;c<C.outCh;c++)p.set(pcm[c].subarray(at,at+n),c*960);
      var ad=new AudioData({format:"f32-planar",sampleRate:48000,numberOfFrames:960,numberOfChannels:C.outCh,timestamp:Math.round(at*1e6/48000),data:p});
      ae.encode(ad);ad.close();
      while(ae.encodeQueueSize>8&&!E)await wait(2);
      if(E)throw new Error(E);
    }
    await ae.flush();ae.close();
  }
  if(E)throw new Error(E);
  await send({ok:true,v:V,a:A,ch:C.outCh||0,pre:pre,vd:avc&&vds?b64(vds):null,ad:avc&&ads?b64(ads):null},VD.concat(AD));
}catch(e){fail(e);await send({ok:false,error:E},[]);}
})();`;

export const VIDEO_EDIT_CSP = `default-src 'none'; script-src 'sha256-${hexToBase64(sha256HexBytes(new TextEncoder().encode(VIDEO_EDIT_SCRIPT)))}'; ` +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function makePage(cfg: unknown, script: string, title: string): string {
  const settings = JSON.stringify(cfg).replace(/</g, "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><script type="application/json" id="cfg">${settings}</script><script>${script}</script>`;
}

/** Parse "PRI1" PNG extraction result from VIDEO_INFO_SCRIPT. PURE. */
export function parseInfoResult(bytes: Uint8Array): { png: Uint8Array; w: number; h: number } | { error: string } {
  if (bytes.length < 8 || bytes[0] !== 80 || bytes[1] !== 82 || bytes[2] !== 73 || bytes[3] !== 49) return { error: "invalid frame extract result" };
  const hl = new DataView(bytes.buffer, bytes.byteOffset, 8).getUint32(4);
  if (hl < 2 || hl > 65_536 || 8 + hl > bytes.length) return { error: "malformed frame extract header" };
  let head: Record<string, unknown>;
  try { head = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + hl))); } catch { return { error: "frame extract header is not JSON" }; }
  if (head.ok !== true) return { error: `frame extraction failed: ${say(head.error) || "unknown"}` };
  const png = bytes.slice(8 + hl);
  if (imageKind(png) !== "png") return { error: "frame extraction did not return a PNG" };
  return { png, w: Number(head.w) || 0, h: Number(head.h) || 0 };
}

/* ---- OS-confined staging + unified WebM/MP4 parser ---- */

const VIDEO_IN_RE = /\.(webm|mp4)$/i;

export interface ParsedClip {
  container: "webm" | "mp4";
  w: number; h: number; fps: number; durationMs: number;
  summary: string;
  video: { codec: string; desc: number[] | null; frames: [number, number, number, number][] };
  audio: { codec: "pcm" | "opus" | "aac"; rate: number; ch: number; preSkip: number; priv: number[] | null; packets: [number, number, number][] } | null;
}

/** Parse a staged WebM or MP4 clip into a unified timeline/WebCodecs descriptor. PURE. */
export function parseVideoClip(bytes: Uint8Array, rel: string): ParsedClip | { error: string } {
  const isMp4Path = /\.mp4$/i.test(rel);
  if (isMp4Path) {
    if (!isMp4(bytes.subarray(0, 4096))) return { error: `${rel} is not an MP4 video` };
    const info = parseMp4(bytes);
    if ("error" in info) return { error: `${rel}: ${info.error}` };
    const v = info.video;
    if (!v || !v.width || !v.height || !v.samples.length) return { error: `${rel} has no readable video track` };
    const fps = v.duration > 0 ? Math.max(1, Math.round((v.samples.length * 1e6) / v.duration)) : 24;
    const a = info.audio;
    const aCodec = a?.codec === "opus" ? "opus" : a?.codec.startsWith("mp4a") ? "aac" : null;
    return {
      container: "mp4", w: v.width, h: v.height, fps, durationMs: Math.round(info.duration / 1000),
      summary: formatMp4Summary(info, bytes.length),
      video: {
        codec: v.codec,
        desc: v.description ? Array.from(v.description) : null,
        frames: v.samples.map((s) => [s.cts, s.key ? 1 : 0, s.offset, s.size]),
      },
      audio: a && aCodec ? {
        codec: aCodec, rate: a.sampleRate || 48000, ch: Math.min(2, Math.max(1, a.channels || 1)),
        preSkip: 0, priv: a.description ? Array.from(a.description) : null,
        packets: a.samples.map((s) => [s.cts, s.offset, s.size]),
      } : null,
    };
  }
  if (!isWebm(bytes)) return { error: `${rel} is not a WebM video` };
  const p = parseWebm(bytes);
  if ("error" in p) return { error: `${rel}: ${p.error}` };
  const aCodec = p.audio?.codec === "A_PCM/INT/LIT" ? "pcm" : p.audio?.codec === "A_OPUS" ? "opus" : null;
  return {
    container: "webm", w: p.w, h: p.h, fps: p.fps, durationMs: p.durationMs,
    summary: formatWebmSummary(p, bytes.length),
    video: {
      codec: codecStringFor(p.video.codec),
      desc: null,
      frames: p.video.frames.map((f) => [f.tUs, f.key ? 1 : 0, f.offset, f.length]),
    },
    audio: p.audio && aCodec ? {
      codec: aCodec, rate: p.audio.sampleRate, ch: Math.min(2, Math.max(1, p.audio.channels)),
      preSkip: p.audio.preSkip, priv: p.audio.codecPrivate ? Array.from(p.audio.codecPrivate) : null,
      packets: p.audio.packets.map((pk) => [pk.tUs, pk.offset, pk.length]),
    } : null,
  };
}

async function stageInput(
  root: string, rel: string, work: string, outName: string, maxBytes: number,
  deps: VideoEditDeps, readerOpts: ReaderOpts,
): Promise<{ path: string; bytes: Uint8Array } | { error: string; boundary?: boolean }> {
  const own = deps.readRefuse(rel);
  if (own) return { error: `${rel}: ${own}` };
  const staged = await (deps.stage ?? sandboxStageMedia)(root, rel, work, outName, maxBytes, readerOpts);
  if (deps.signal?.aborted) return { error: "the run was stopped" };
  if (!staged.ok) return { error: `${rel}: ${say(staged.error)}`, boundary: staged.refused !== undefined };
  try { return { path: staged.path, bytes: Deno.readFileSync(staged.path) }; }
  catch (e) { return { error: `${rel} staged copy could not be read (${(e as Error).name})` }; }
}

/* ---- 1. video_info (inspect metadata + optional frame / contact-sheet extraction) ---- */

export interface VideoEditDeps {
  refuse: (rel: string, bytes: number) => string | null;
  readRefuse: (rel: string) => string | null;
  reader: () => Promise<ReaderOpts>;
  mp4?: Mp4Caps | null;
  signal?: AbortSignal;
  say?: (line: string) => void;
  stage?: typeof sandboxStageMedia;
  encode?: (project: string, job: Pick<EncodeJob, "page" | "csp" | "frames" | "sound" | "cap" | "assets" | "timeoutMs">, signal?: AbortSignal) => Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }>;
  place?: typeof sandboxPlaceMedia;
}

export type VideoInfoResult =
  | { ok: true; rel: string; summary: string; parsed: ParsedClip; bytes: number; outPng?: string; outBytes?: number; ms: number }
  | { ok: false; rel: string; error: string; boundary?: boolean; form?: true };

export async function inspectVideo(project: string, root: string, ask: VideoInfoRequest, deps: VideoEditDeps): Promise<VideoInfoResult> {
  const t0 = Date.now();
  const rel = String(ask.rel ?? "").trim();
  const fail = (error: string, boundary = false, form = false): VideoInfoResult => ({ ok: false, rel, error, ...(boundary ? { boundary: true } : {}), ...(form ? { form: true } : {}) });
  if (!rel) return fail("no video path on the fence line", false, true);
  if (ask.stray !== undefined) return fail(`"${String(ask.stray).slice(0, 60)}" is not a line video-info takes (frame:, grid:)`, false, true);
  if (!VIDEO_IN_RE.test(rel)) return fail(`${rel} is not a .webm or .mp4 video`);
  const outPng = (ask.frameOut ?? ask.gridOut ?? "").trim();
  if (outPng) {
    if (!/\.png$/i.test(outPng)) return fail(`${outPng} must end in .png`, false, true);
    const outC = canonicalRel(outPng).toLowerCase();
    if (outC === "outbox" || outC.startsWith("outbox/")) return fail("a frame PNG is not written into outbox/, where every file is a request for the courier");
    const early = deps.refuse(outPng, 0);
    if (early) return fail(early);
  }
  const dir = joinPath(loopDirFor(project), VIDEO_EDIT_DIR);
  if (isInsideRoot(root, dir)) return fail("PROMPIT's loop folder is inside the project");
  const work = joinPath(dir, `info-${crypto.randomUUID()}`);
  try { Deno.mkdirSync(work, { recursive: true }); } catch (e) { return fail(`no scratch folder (${(e as Error).name})`); }
  try {
    const ext = /\.mp4$/i.test(rel) ? "mp4" : "webm";
    const got = await stageInput(root, rel, work, `src.${ext}`, VIDEO_MAX_FILE_BYTES, deps, await deps.reader());
    if ("error" in got) return fail(got.error, got.boundary === true);
    const parsed = parseVideoClip(got.bytes, rel);
    if ("error" in parsed) return fail(parsed.error);

    // Metadata only? Return without launching Chrome.
    if (!outPng) return { ok: true, rel, summary: parsed.summary, parsed, bytes: got.bytes.length, ms: Date.now() - t0 };
    if (!parsed.video.codec) return fail(`${rel} uses a video codec browser frame extraction does not support`);

    const durS = parsed.durationMs / 1000;
    const isGrid = !!ask.gridOut;
    let targets: { sec: number; us: number }[];
    let outW = parsed.w, outH = parsed.h, cols = 1, rows = 1;
    if (isGrid) {
      const count = 6; cols = 3; rows = 2;
      targets = Array.from({ length: count }, (_, i) => {
        const sec = durS * (i + 0.5) / count;
        return { sec, us: Math.round(sec * 1e6) };
      });
      outW = 1260; outH = Math.max(360, Math.round(outW / cols * (parsed.h / parsed.w) * rows));
      if (outH > 1200) { outH = 1200; outW = Math.round(outH / rows * (parsed.w / parsed.h) * cols); }
    } else {
      const sec = parseTimeSec(ask.frameAt ?? "0");
      if (sec === null) return fail(`frame time "${String(ask.frameAt)}" is invalid (use e.g. 1.5s)`, false, true);
      const clamped = Math.min(Math.max(0, sec), Math.max(0, durS - 0.01));
      targets = [{ sec: clamped, us: Math.round(clamped * 1e6) }];
    }
    deps.say?.(`● extracting ${isGrid ? "6-frame contact sheet" : `frame at ${targets[0].sec.toFixed(2)}s`} from ${rel} -> ${outPng}`);
    const cfg = {
      w: parsed.w, h: parsed.h, codec: parsed.video.codec, desc: parsed.video.desc,
      grid: isGrid, cols, rows, outW, outH, targets, frames: parsed.video.frames,
    };
    const enc = await (deps.encode ?? runEncodeBrowser)(project, {
      page: makePage(cfg, VIDEO_INFO_SCRIPT, "PROMPIT video inspect"),
      csp: VIDEO_INFO_CSP, frames: [], sound: null,
      assets: [{ path: got.path, type: ext === "mp4" ? "video/mp4" : "video/webm" }],
      cap: LOOP_VIEW_MAX_BYTES + 65_536, timeoutMs: 90_000,
    }, deps.signal);
    if (!enc.ok) return fail(say(enc.error));
    const res = parseInfoResult(enc.bytes);
    if ("error" in res) return fail(res.error);
    if (res.png.length > LOOP_VIEW_MAX_BYTES) return fail(`extracted PNG is ${(res.png.length / 1048576).toFixed(1)} MB, over the ${LOOP_VIEW_MAX_BYTES / 1048576} MB limit`);
    const late = deps.refuse(outPng, res.png.length);
    if (late) return fail(late);
    const pngPath = joinPath(work, "out.png");
    Deno.writeFileSync(pngPath, res.png);
    const placed = await (deps.place ?? sandboxPlaceMedia)(root, outPng, pngPath, LOOP_VIEW_MAX_BYTES, deps.signal, "png");
    if (!placed.ok) return fail(placed.error ?? "PNG could not be written", placed.boundary === true);
    return { ok: true, rel, summary: parsed.summary, parsed, bytes: got.bytes.length, outPng, outBytes: placed.bytes ?? res.png.length, ms: Date.now() - t0 };
  } finally {
    try { Deno.removeSync(work, { recursive: true }); } catch { /* best effort */ }
  }
}

/* ---- 2. edit_video (patch-like non-destructive editor) ---- */

export interface VideoEditSpec {
  rel: string;
  src: string;
  size: { w: number; h: number } | null;
  fps: number | null;
  trim: { start: number; end: number } | null;
  cuts: { start: number; end: number }[];
  replaces: { start: number; end: number; path: string }[];
  concats: string[];
  transition: { kind: "cut" | "crossfade" | "fade-black"; sec: number };
  speed: number;
  fit: "contain" | "cover";
  crop: [number, number, number, number] | null;
  captionsFile: string | null;
  inlineCues: CaptionCue[];
  captionStyle: CaptionStyle;
  overlays: { path: string; anchor: string; width: number | null; start: number; end: number }[];
  keepAudio: boolean;
  sound: { path: string; mode: "replace" | "mix"; at: number; vol: number; duck: number } | null;
  fadeIn: number;
  fadeOut: number;
}

/** Validate and normalize a parsed VideoEditRequest. PURE. */
export function judgeVideoEditAsk(ask: VideoEditRequest): VideoEditSpec | { error: string } {
  const rel = String(ask.rel ?? "").trim();
  if (!rel) return { error: "no output path on the fence line" };
  if (!VIDEO_IN_RE.test(rel)) return { error: `${rel}: an edited video is written as .webm or .mp4` };
  const relC = canonicalRel(rel).toLowerCase();
  if (relC === "outbox" || relC.startsWith("outbox/")) return { error: "a video is not written into outbox/, where every file is a request for the courier; write it elsewhere and name it in the request" };
  if (ask.stray !== undefined) return { error: `"${String(ask.stray).slice(0, 60)}" is not a valid edit-video directive` };
  const src = String(ask.src ?? "").trim();
  if (!src) return { error: "no src: line names the input .webm or .mp4 video" };
  if (!VIDEO_IN_RE.test(src)) return { error: `src: ${src} must be a .webm or .mp4 video` };

  let size: { w: number; h: number } | null = null;
  if (ask.size) {
    const m = /^(\d{3,4})x(\d{3,4})$/i.exec(ask.size.trim().replace(/[×*]/g, "x").replace(/\s+/g, ""));
    if (!m) return { error: `size ${ask.size} is invalid (use WxH, e.g. 1280x720)` };
    const w = Number(m[1]), h = Number(m[2]);
    if (w < 160 || h < 160 || w > 1920 || h > 1920 || w % 2 !== 0 || h % 2 !== 0) return { error: `size ${w}x${h} must be even numbers between 160 and 1920` };
    size = { w, h };
  }

  let fps: number | null = null;
  if (ask.fps !== null) {
    const n = /^\d{1,2}$/.test(ask.fps.trim()) ? Number(ask.fps.trim()) : NaN;
    if (!(VIDEO_EDIT_FPS as readonly number[]).includes(n)) return { error: `fps: ${ask.fps} must be ${VIDEO_EDIT_FPS.join(", ")}` };
    fps = n;
  }

  let trim: { start: number; end: number } | null = null;
  if (ask.trim !== null) {
    trim = parseTimeRange(ask.trim);
    if (!trim) return { error: `trim: "${ask.trim}" must be a time span such as 0.5s-4.5s` };
  }

  const cuts: { start: number; end: number }[] = [];
  for (const c of ask.cuts) {
    const r = parseTimeRange(c);
    if (!r) return { error: `cut: "${c}" must be a time span such as 1.5s-2.2s` };
    cuts.push(r);
  }

  const replaces: { start: number; end: number; path: string }[] = [];
  for (const rp of ask.replaces) {
    const m = /^(\S+)\s+(.+)$/.exec(rp.trim());
    const r = m ? parseTimeRange(m[1]) : null;
    const p = m ? m[2].trim() : "";
    if (!r || !VIDEO_IN_RE.test(p)) return { error: `replace: "${rp}" must be "<start>s-<end>s <patch.webm|mp4>"` };
    replaces.push({ ...r, path: p });
  }

  const concats: string[] = [];
  for (const c of ask.concats) {
    const p = c.trim();
    if (!VIDEO_IN_RE.test(p)) return { error: `concat: ${p} must be a .webm or .mp4 video` };
    concats.push(p);
  }
  if (1 + replaces.length + concats.length > VIDEO_EDIT_MAX_CLIPS) return { error: `at most ${VIDEO_EDIT_MAX_CLIPS} clips in one edit` };

  let transition: VideoEditSpec["transition"] = { kind: "cut", sec: 0 };
  if (ask.transition !== null) {
    const m = /^(cut|crossfade|fade-black)(?:\s+([0-9.]+)\s*s?)?$/i.exec(ask.transition.trim());
    if (!m) return { error: `transition: "${ask.transition}" must be cut, crossfade [0.4s], or fade-black [0.4s]` };
    const kind = m[1].toLowerCase() as "cut" | "crossfade" | "fade-black";
    const sec = kind === "cut" ? 0 : (m[2] ? Number(m[2]) : 0.4);
    if (kind !== "cut" && !(sec >= 0.05 && sec <= 2.0)) return { error: "transition duration must be 0.05 to 2.0 seconds" };
    transition = { kind, sec };
  }

  let speed = 1;
  if (ask.speed !== null) {
    const n = Number(ask.speed.trim().replace(/x$/i, ""));
    if (!Number.isFinite(n) || n < 0.25 || n > 4) return { error: `speed: ${ask.speed} must be between 0.25 and 4` };
    speed = n;
  }

  const fitRaw = (ask.fit ?? "contain").trim().toLowerCase();
  if (fitRaw !== "contain" && fitRaw !== "cover") return { error: `fit: ${ask.fit} must be contain or cover` };
  const fit = fitRaw as "contain" | "cover";

  let crop: [number, number, number, number] | null = null;
  if (ask.crop !== null) {
    const parts = ask.crop.split(/[,\s]+/).filter(Boolean).map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 1) || parts[2] <= 0.05 || parts[3] <= 0.05 || parts[0] + parts[2] > 1.001 || parts[1] + parts[3] > 1.001) {
      return { error: `crop: "${ask.crop}" must be 4 normalized numbers x,y,w,h in 0..1 (e.g. 0.1,0.1,0.8,0.8)` };
    }
    crop = [parts[0], parts[1], Math.min(parts[2], 1 - parts[0]), Math.min(parts[3], 1 - parts[1])];
  }

  const captionsFile = ask.captions ? ask.captions.trim() : null;
  if (captionsFile && !/\.srt$/i.test(captionsFile)) return { error: `captions: ${captionsFile} must be an .srt file` };
  const inlineCues: CaptionCue[] = [];
  for (const line of ask.cues) {
    const bar = line.indexOf("|");
    if (bar < 0) return { error: `caption: "${line.slice(0, 60)}" must be "<start>-<end> | <text>"` };
    const r = parseTimeRange(line.slice(0, bar).trim());
    const text = line.slice(bar + 1).trim().slice(0, 240);
    if (!r || !text) return { error: `caption: "${line.slice(0, 60)}" needs a valid time span and text` };
    inlineCues.push({ start: r.start, end: r.end, text });
  }
  if (inlineCues.length > VIDEO_EDIT_MAX_CUES) return { error: `at most ${VIDEO_EDIT_MAX_CUES} captions` };

  const styleRaw = (ask.captionStyle ?? "bottom").trim().toLowerCase();
  if (!(VIDEO_EDIT_STYLES as readonly string[]).includes(styleRaw)) return { error: `caption-style: ${ask.captionStyle} must be one of ${VIDEO_EDIT_STYLES.join(", ")}` };
  const captionStyle = styleRaw as CaptionStyle;

  const overlays: VideoEditSpec["overlays"] = [];
  if (ask.overlays.length > VIDEO_EDIT_MAX_OVERLAYS) return { error: `at most ${VIDEO_EDIT_MAX_OVERLAYS} PNG overlays` };
  for (const ov of ask.overlays) {
    const toks = ov.trim().split(/\s+/);
    const path = toks[0] ?? "";
    if (!/\.png$/i.test(path)) return { error: `overlay: ${path} must be a .png file` };
    let anchor = "bottom-right", width: number | null = 15, start = 0, end = VIDEO_EDIT_MAX_SECONDS;
    for (const tok of toks.slice(1)) {
      if (/^\d{1,3}%$/.test(tok)) {
        const w = Number(tok.slice(0, -1));
        if (w < 1 || w > 100) return { error: `overlay width ${tok} must be 1%..100%` };
        width = w;
      } else if (tok.includes("-") && parseTimeRange(tok)) {
        const r = parseTimeRange(tok)!; start = r.start; end = r.end;
      } else {
        const a = placeAnchor(tok);
        if (!a) return { error: `overlay token "${tok}" is not an anchor (${PLACE_ANCHORS.join(", ")}), width%, or time span` };
        anchor = a;
      }
    }
    overlays.push({ path, anchor, width, start, end });
  }

  let keepAudio = true;
  if (ask.audio !== null) {
    const a = ask.audio.trim().toLowerCase();
    if (a === "mute" || a === "off" || a === "none") keepAudio = false;
    else if (a !== "keep" && a !== "on") return { error: `audio: ${ask.audio} must be keep or mute` };
  }

  let sound: VideoEditSpec["sound"] = null;
  if (ask.sound !== null) {
    const toks = ask.sound.trim().split(/\s+/);
    const path = toks[0] ?? "";
    if (!/\.wav$/i.test(path)) return { error: `sound: ${path} must be a .wav file` };
    let mode: "replace" | "mix" = "mix", at = 0, vol = 1, duck = 0.35;
    for (let i = 1; i < toks.length; i++) {
      const t = toks[i].toLowerCase();
      if (t === "replace" || t === "mix") mode = t;
      else if (t === "at" && toks[i + 1]) { const s = parseTimeSec(toks[++i]); if (s === null) return { error: `sound at "${toks[i]}" is invalid` }; at = s; }
      else if (t === "vol" && toks[i + 1]) { const v = Number(toks[++i]); if (!(v >= 0.05 && v <= 2)) return { error: "sound vol must be 0.05..2" }; vol = v; }
      else if (t === "duck" && toks[i + 1]) { const d = Number(toks[++i]); if (!(d >= 0 && d <= 1)) return { error: "sound duck must be 0..1" }; duck = d; }
      else return { error: `sound: unknown option "${toks[i]}" (use replace|mix, at <sec>s, vol <n>, duck <n>)` };
    }
    if (mode === "replace") keepAudio = false;
    sound = { path, mode, at, vol, duck };
  }

  let fadeIn = 0, fadeOut = 0;
  if (ask.fade !== null) {
    const f = parseTimeSec(ask.fade);
    if (f === null || f > 5) return { error: `fade: "${ask.fade}" must be 0..5 seconds` };
    fadeIn = f; fadeOut = f;
  }

  return { rel, src, size, fps, trim, cuts, replaces, concats, transition, speed, fit, crop, captionsFile, inlineCues, captionStyle, overlays, keepAudio, sound, fadeIn, fadeOut };
}

export type VideoEditResult =
  | { ok: true; rel: string; size: string; seconds: number; fps: number; frames: number; audio: boolean; cues: number; overlays: number; bytes: number; ms: number }
  | { ok: false; rel: string; error: string; boundary?: boolean; form?: true };

export async function editVideo(project: string, root: string, spec: VideoEditSpec, deps: VideoEditDeps): Promise<VideoEditResult> {
  const t0 = Date.now();
  const { rel } = spec;
  const outMp4 = /\.mp4$/i.test(rel);
  const fail = (error: string, boundary = false): VideoEditResult => ({ ok: false, rel, error, ...(boundary ? { boundary: true } : {}) });
  if (outMp4 && !deps.mp4?.h264) return fail("this machine's browser cannot encode H.264 MP4 video; write a .webm path instead");
  const early = deps.refuse(rel, 0);
  if (early) return fail(early);

  const dir = joinPath(loopDirFor(project), VIDEO_EDIT_DIR);
  if (isInsideRoot(root, dir)) return fail("PROMPIT's loop folder is inside the project");
  const work = joinPath(dir, `edit-${crypto.randomUUID()}`);
  try { Deno.mkdirSync(work, { recursive: true }); } catch (e) { return fail(`no scratch folder (${(e as Error).name})`); }

  try {
    const readerOpts = await deps.reader();
    const assets: { path: string; type: string }[] = [];
    const clipPaths = [spec.src, ...spec.replaces.map((r) => r.path), ...spec.concats];
    const parsedClips: { parsed: ParsedClip; asset: number }[] = [];

    for (let i = 0; i < clipPaths.length; i++) {
      const p = clipPaths[i];
      const ext = /\.mp4$/i.test(p) ? "mp4" : "webm";
      const got = await stageInput(root, p, work, `clip-${i}.${ext}`, VIDEO_MAX_FILE_BYTES, deps, readerOpts);
      if ("error" in got) return fail(got.error, got.boundary === true);
      const parsed = parseVideoClip(got.bytes, p);
      if ("error" in parsed) return fail(parsed.error);
      if (!parsed.video.codec) return fail(`${p} uses a video codec edit-video does not decode`);
      const asset = assets.length;
      assets.push({ path: got.path, type: ext === "mp4" ? "video/mp4" : "video/webm" });
      parsedClips.push({ parsed, asset });
    }

    const timeline = compileTimeline({
      durations: parsedClips.map((c) => c.parsed.durationMs / 1000),
      trim: spec.trim,
      cuts: spec.cuts,
      replaces: spec.replaces.map((r, i) => ({ start: r.start, end: r.end, clipIdx: 1 + i })),
      concats: spec.concats.map((_, i) => 1 + spec.replaces.length + i),
      speed: spec.speed,
      transition: spec.transition,
    });
    if ("error" in timeline) return fail(timeline.error);

    // Captions: merge .srt file + inline cues.
    const cues: CaptionCue[] = [];
    if (spec.captionsFile) {
      const got = await stageInput(root, spec.captionsFile, work, "captions.srt", VIDEO_EDIT_SRT_MAX_BYTES, deps, readerOpts);
      if ("error" in got) return fail(got.error, got.boundary === true);
      const srtCues = parseSrt(new TextDecoder().decode(got.bytes));
      if (!srtCues.length) return fail(`captions: ${spec.captionsFile} contains no valid SRT cues`);
      cues.push(...srtCues);
    }
    cues.push(...spec.inlineCues);
    cues.sort((a, b) => a.start - b.start);

    // PNG overlays.
    const overlays: { asset: number; anchor: string; width: number | null; start: number; end: number }[] = [];
    for (let i = 0; i < spec.overlays.length; i++) {
      const ov = spec.overlays[i];
      const got = await stageInput(root, ov.path, work, `ov-${i}.png`, PICTURE_REF_MAX_BYTES, deps, readerOpts);
      if ("error" in got) return fail(got.error, got.boundary === true);
      if (imageKind(got.bytes) !== "png") return fail(`overlay: ${ov.path} is not a PNG`);
      overlays.push({ asset: assets.length, anchor: ov.anchor, width: ov.width, start: ov.start, end: ov.end });
      assets.push({ path: got.path, type: "image/png" });
    }

    // Optional WAV sound track.
    let soundCfg: { asset: number; at: number; vol: number; duck: number } | null = null;
    let soundCh: 0 | 1 | 2 = 0;
    if (spec.sound) {
      const got = await stageInput(root, spec.sound.path, work, "sound.wav", RECORD_SOUND_MAX_BYTES, deps, readerOpts);
      if ("error" in got) return fail(got.error, got.boundary === true);
      if (!plainWav(got.bytes.subarray(0, 44), got.bytes.length)) return fail(`sound: ${spec.sound.path}: ${PLAIN_WAV_WORDS}`);
      soundCh = new DataView(got.bytes.buffer, got.bytes.byteOffset, 44).getUint16(22, true) as 1 | 2;
      soundCfg = { asset: assets.length, at: spec.sound.at, vol: spec.sound.vol, duck: spec.sound.duck };
      assets.push({ path: got.path, type: "audio/wav" });
    }

    // Output resolution defaults to source native size (even-aligned, clamped to 1920) — zero forced letterboxing!
    const baseClip = parsedClips[0].parsed;
    const outW = spec.size ? spec.size.w : Math.min(1920, Math.max(160, baseClip.w & ~1));
    const outH = spec.size ? spec.size.h : Math.min(1920, Math.max(160, baseClip.h & ~1));
    const outFps = spec.fps ?? (baseClip.fps <= 15 ? 12 : baseClip.fps >= 28 ? 30 : 24);
    const totalFrames = Math.max(2, Math.round(timeline.duration * outFps));
    const seconds = totalFrames / outFps;

    // Determine output audio channels.
    let clipCh: 0 | 1 | 2 = 0;
    if (spec.keepAudio) {
      for (const c of parsedClips) {
        if (c.parsed.audio) clipCh = Math.max(clipCh, Math.min(2, c.parsed.audio.ch)) as 0 | 1 | 2;
      }
    }
    const outCh = Math.max(clipCh, soundCh) as 0 | 1 | 2;
    if (outMp4 && outCh > 0 && !deps.mp4?.aac) {
      return fail("this machine's browser cannot encode AAC audio for MP4; pass audio: mute (with no sound:) or write a .webm path instead");
    }

    deps.say?.(`● editing video ${rel} (${outW}x${outH}, ${seconds.toFixed(1)}s, ${totalFrames} frames @ ${outFps}fps${cues.length ? `, ${cues.length} caption(s)` : ""}${overlays.length ? `, ${overlays.length} overlay(s)` : ""}, ${outCh ? "with audio" : "silent"})`);

    const cfg = {
      w: outW, h: outH, fps: outFps, n: totalFrames, seconds, mp4: outMp4, vc: RECORD_H264,
      bitrate: recordBitrate(outW, outH, outFps),
      outCh, keepAudio: spec.keepAudio && clipCh > 0,
      fit: spec.fit, crop: spec.crop,
      fadeIn: spec.fadeIn, fadeOut: spec.fadeOut,
      capStyle: spec.captionStyle,
      cues, overlays, sound: soundCfg,
      segs: timeline.segments,
      clips: parsedClips.map((c) => ({
        asset: c.asset, w: c.parsed.w, h: c.parsed.h, codec: c.parsed.video.codec, desc: c.parsed.video.desc,
        frames: c.parsed.video.frames, audio: c.parsed.audio,
      })),
    };

    const enc = await (deps.encode ?? runEncodeBrowser)(project, {
      page: makePage(cfg, VIDEO_EDIT_SCRIPT, "PROMPIT video edit"),
      csp: VIDEO_EDIT_CSP, frames: [], sound: null, assets,
      cap: Math.min(VIDEO_MAX_FILE_BYTES, Math.max(RECORD_RESULT_MAX_BYTES, 64 * 1024 * 1024)),
      timeoutMs: Math.min(300_000, Math.max(120_000, Math.round(seconds * 12_000))),
    }, deps.signal);
    if (deps.signal?.aborted) return fail("the run was stopped");
    if (!enc.ok) return fail(`video edit failed: ${say(enc.error)}`);
    const pieces = parseEncodeResult(enc.bytes, { frames: totalFrames, fps: outFps, sound: outCh, ...(outMp4 ? { mp4: true } : {}) });
    if ("error" in pieces) return fail(pieces.error);

    let file: Uint8Array;
    try {
      file = !outMp4
        ? writeWebm({ w: outW, h: outH, fps: outFps, video: pieces.video, ...(pieces.sound ? { sound: pieces.sound } : {}) })
        : writeMp4({
          w: outW, h: outH, fps: outFps,
          video: { codec: "avc1", avcC: pieces.avcC!, pieces: pieces.video.map((p) => ({ t: p.t, data: p.data, key: p.key === true })) },
          ...(pieces.sound ? { sound: { codec: "mp4a" as const, asc: pieces.sound.asc!, rate: 48000, channels: pieces.sound.channels, pieces: pieces.sound.pieces.map((p) => ({ t: p.t, data: p.data })) } } : {}),
        });
    } catch (e) { return fail(`edited video could not be muxed (${say((e as Error).message)})`); }
    if (!(outMp4 ? isMp4(file.subarray(0, 4096)) : isWebm(file)) || file.length > VIDEO_MAX_FILE_BYTES) return fail("edited video exceeded the size cap");
    const late = deps.refuse(rel, file.length);
    if (late) return fail(late);
    const outPath = joinPath(work, outMp4 ? "out.mp4" : "out.webm");
    Deno.writeFileSync(outPath, file);
    const placed = await (deps.place ?? sandboxPlaceMedia)(root, rel, outPath, VIDEO_MAX_FILE_BYTES, deps.signal, outMp4 ? "mp4" : "webm");
    if (!placed.ok) return fail(placed.error ?? "edited video was not written", placed.boundary === true);
    return {
      ok: true, rel, size: `${outW}x${outH}`, seconds: Math.round(seconds * 100) / 100, fps: outFps, frames: totalFrames,
      audio: outCh > 0, cues: cues.length, overlays: overlays.length, bytes: placed.bytes ?? file.length, ms: Date.now() - t0,
    };
  } finally {
    try { Deno.removeSync(work, { recursive: true }); } catch { /* best effort */ }
  }
}

export interface VideoEditRunContext {
  project: string; root: string;
  counts: { edits: number; infos: number };
  deps: VideoEditDeps;
}

export async function inspectVideoForRun(c: VideoEditRunContext, ask: VideoInfoRequest): Promise<VideoInfoResult> {
  if (c.counts.infos >= VIDEO_INFO_PER_RUN) return { ok: false, rel: String(ask.rel ?? ""), error: `this run already inspected ${VIDEO_INFO_PER_RUN} videos, the limit per run` };
  c.counts.infos++;
  return await inspectVideo(c.project, c.root, ask, c.deps);
}

export async function editVideoForRun(c: VideoEditRunContext, ask: VideoEditRequest): Promise<VideoEditResult> {
  const spec = judgeVideoEditAsk(ask);
  if ("error" in spec) return { ok: false, rel: String(ask.rel ?? ""), error: spec.error, form: true };
  if (c.counts.edits >= VIDEO_EDIT_PER_RUN) return { ok: false, rel: spec.rel, error: `this run already edited ${VIDEO_EDIT_PER_RUN} videos, the limit per run` };
  c.counts.edits++;
  return await editVideo(c.project, c.root, spec, c.deps);
}

/** Opening prompt note explaining video-info: and edit-video: (concise, shown when the browser encoder is available). */
export function videoEditNote(mp4: Mp4Caps | null = null): string {
  return [
    "Inspect or edit an existing .webm or .mp4 video WITHOUT regenerating it, ONE per step:",
    "- Inspect metadata (and optionally extract a 6-frame contact sheet or a single PNG frame you can view or pass as make_video start/end):",
    "```video-info:clips/raw.webm",
    "grid: clips/sheet.png",
    "```",
    "(or `frame: 2.5s clips/f.png`; omit both for metadata only).",
    `- Edit/patch a video (.webm${mp4?.h264 ? " or .mp4" : ""} output; keeps native size and original audio by default):`,
    "```edit-video:clips/final.webm",
    "src: clips/raw.webm",
    "caption: 0.0-2.0 | Opening caption",
    "```",
    "Optional lines: trim: 0.5s-4.5s, cut: 1.5s-2.0s, replace: 2.0s-3.5s clips/patch.webm, concat: clips/outro.mp4, transition: crossfade 0.4s (or fade-black), speed: 1.25, crop: x,y,w,h (0..1), fit: cover|contain, captions: clips/subs.srt, caption-style: bottom|top|center|outline|box, overlay: logo.png bottom-right 15% 0s-5s, audio: keep|mute, sound: voice.wav mix vol 1 duck 0.35 at 0.2s (or replace), fade: 0.3s, fps: 12|24|30. NEVER wrap a <video> inside HTML for record: — always use edit-video:.",
  ].join("\n");
}
