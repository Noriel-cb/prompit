// prompit_audioedit.ts
// `audio-info:` and `edit-audio:` (the media plan's Wave 3, 3C): inspect audio/video soundtracks (with optional
// waveform PNG for Vision), trim, cut, splice, crossfade, normalize loudness, HPF/EQ, duck/mix, and extract audio from
// `.webm`/`.mp4` into clean 16-bit PCM `.wav` (ready for `prompit_audio.ts` `transcribe:`). Zero third-party deps,
// zero ffmpeg, no MP3 output encoder.
//
// How one runs, and what holds:
//   1. Destination paths refuse `outbox/` and pass `deps.refuse(out, 0)` first. Every input passes `deps.readRefuse`
//      (canary trips Containment immediately) and is copied into per-job scratch by `sandboxStageMedia` (OS-confined
//      reader, never opened directly in `prompit_server.ts`).
//   2. All decoding, DSP (OfflineAudioContext + BiquadFilterNode), waveform drawing (OffscreenCanvas), and WAV encoding
//      run inside `runEncodeBrowser` under a SHA-256–pinned CSP (`default-src 'none'; script-src 'sha256-...';
//      connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`).
//   3. Output bytes are validated (`PRV1`, RIFF WAVE or PNG magic, size cap), checked again by `deps.refuse(out, size)`,
//      and placed via `sandboxPlaceMedia(..., "wav" | "png")`.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

import { joinPath, sha256HexBytes } from "./prompit_core.ts";
import { loopDirFor } from "./prompit_state.ts";
import { canonicalRel, isInsideRoot } from "./prompit_paths.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { sandboxStageMedia, sandboxPlaceMedia, type ReaderOpts } from "./prompit_sandbox.ts";
import { runEncodeBrowser, LOOP_VIEW_MAX_BYTES, type EncodeJob } from "./prompit_preview.ts";
import { VIDEO_MAX_FILE_BYTES } from "./prompit_config.ts";
import { parseTimeSec, parseTimeRange, parseVideoClip } from "./prompit_videoedit.ts";
import type { AudioInfoRequest, AudioEditRequest } from "./prompit_actions.ts";

/** Per-run call caps and resource limits. */
export const AUDIO_INFO_PER_RUN = 24;
export const AUDIO_EDIT_PER_RUN = 12;
export const AUDIO_EDIT_MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const AUDIO_EDIT_MAX_OUT_BYTES = 64 * 1024 * 1024;
export const AUDIO_EDIT_MAX_SECONDS = 600;
export const AUDIO_EDIT_MIN_SECONDS = 0.1;
export const AUDIO_EDIT_MAX_CONCAT = 5;
export const AUDIO_EDIT_MAX_MIX = 2;
export const AUDIO_EDIT_RATES = [16000, 24000, 44100, 48000] as const;
export const AUDIO_EDIT_DIR = "audioedit";

const AUDIO_IN_RE = /\.(wav|flac|mp3|ogg|webm|mp4)$/i;
const VIDEO_EXT_RE = /\.(webm|mp4)$/i;

// deno-lint-ignore no-control-regex
const say = (s: unknown, n = 220) => redactSecrets(String(s ?? "")).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").slice(0, n);
const whole = (x: unknown, lo: number, hi: number): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= lo && x <= hi;

function hexToBase64(hex: string): string {
  let s = "";
  for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(s);
}

function stageExt(path: string): string {
  const m = /\.(wav|flac|mp3|ogg|webm|mp4)$/i.exec(path);
  return m ? `.${m[1].toLowerCase()}` : ".wav";
}

function isOutboxPath(rel: string): boolean {
  const c = canonicalRel(rel).toLowerCase();
  return c === "outbox" || c.startsWith("outbox/");
}

/* ---- Pure validators ---- */

export interface AudioInfoSpec { src: string; waveform: string | null }

/** Validate an `audio-info:` block. PURE. */
export function judgeAudioInfo(ask: AudioInfoRequest): AudioInfoSpec | { error: string } {
  const src = String(ask.rel ?? "").trim();
  if (!src) return { error: "no audio or video path on the fence line" };
  if (!AUDIO_IN_RE.test(src)) return { error: `${src.slice(0, 120)} is not a .wav, .flac, .mp3, .ogg, .webm or .mp4 file` };
  let waveform: string | null = null;
  for (const raw of ask.body.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    const m = /^waveform\s*:\s*(\S.*)$/i.exec(l);
    if (!m) return { error: `"${l.slice(0, 80)}" is not a line audio-info takes (only optional waveform: <out.png>)` };
    if (waveform !== null) return { error: "waveform: is given twice" };
    const out = m[1].trim();
    if (!/\.png$/i.test(out)) return { error: `waveform: ${out.slice(0, 120)} must end in .png` };
    if (isOutboxPath(out)) return { error: "waveform: cannot write directly into outbox/" };
    waveform = out;
  }
  return { src, waveform };
}

export interface AudioMixSpec { path: string; at: number; vol: number; duck: number }
export interface AudioEditSpec {
  out: string;
  src: string;
  trim: { start: number; end: number } | null;
  cuts: { start: number; end: number }[];
  concats: string[];
  crossfade: number;
  normalize: number | null;
  gain: number | null;
  hpf: number | null;
  eq: [number, number, number] | null;
  fade: number;
  mixes: AudioMixSpec[];
  rate: number | null;
  channels: 1 | 2 | null;
}

/** Validate an `edit-audio:` block. PURE. */
export function judgeAudioEdit(ask: AudioEditRequest): AudioEditSpec | { error: string } {
  const out = String(ask.rel ?? "").trim();
  if (!out) return { error: "no output .wav path on the fence line" };
  if (!/\.wav$/i.test(out)) return { error: `${out.slice(0, 120)}: edit-audio writes a .wav file` };
  if (isOutboxPath(out)) return { error: "edit-audio: cannot write directly into outbox/" };

  let src: string | null = null;
  let trim: { start: number; end: number } | null = null;
  const cuts: { start: number; end: number }[] = [];
  const concats: string[] = [];
  let crossfade = 0;
  let hasCrossfade = false;
  let normalize: number | null = null;
  let gain: number | null = null;
  let hpf: number | null = null;
  let eq: [number, number, number] | null = null;
  let fade = 0;
  let hasFade = false;
  const mixes: AudioMixSpec[] = [];
  let rate: number | null = null;
  let channels: 1 | 2 | null = null;

  for (const raw of ask.body.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    const m = /^(src|trim|cut|concat|crossfade|normalize|gain|hpf|eq|fade|mix|rate|channels)\s*:\s*(\S.*)$/i.exec(l);
    if (!m) return { error: `"${l.slice(0, 80)}" is not a line edit-audio takes` };
    const key = m[1].toLowerCase(), v = m[2].trim();
    if (key === "src") {
      if (src !== null) return { error: "src: is given twice" };
      if (!AUDIO_IN_RE.test(v)) return { error: `src: ${v.slice(0, 120)} must be .wav, .flac, .mp3, .ogg, .webm or .mp4` };
      src = v;
    } else if (key === "trim") {
      if (trim !== null) return { error: "trim: is given twice" };
      const r = parseTimeRange(v);
      if (!r) return { error: `trim: "${v.slice(0, 60)}" must be a time span such as 1.0s-12.5s` };
      trim = r;
    } else if (key === "cut") {
      if (cuts.length >= 20) return { error: "at most 20 cut: ranges per block" };
      const r = parseTimeRange(v);
      if (!r) return { error: `cut: "${v.slice(0, 60)}" must be a time span such as 2.0s-3.5s` };
      cuts.push(r);
    } else if (key === "concat") {
      if (concats.length >= AUDIO_EDIT_MAX_CONCAT) return { error: `at most ${AUDIO_EDIT_MAX_CONCAT} concat: files per block` };
      if (!AUDIO_IN_RE.test(v)) return { error: `concat: ${v.slice(0, 120)} must be an audio or video file` };
      concats.push(v);
    } else if (key === "crossfade") {
      if (hasCrossfade) return { error: "crossfade: is given twice" };
      const s = parseTimeSec(v);
      if (s === null || s < 0.05 || s > 5) return { error: "crossfade: must be 0.05 to 5.0 seconds" };
      crossfade = s; hasCrossfade = true;
    } else if (key === "normalize") {
      if (normalize !== null) return { error: "normalize: is given twice" };
      const n = Number(v.replace(/\s*(dbfs|db|lufs)$/i, ""));
      if (!Number.isFinite(n) || n < -24 || n > -1) return { error: "normalize: target must be -24 to -1 dBFS (e.g. -16)" };
      normalize = n;
    } else if (key === "gain") {
      if (gain !== null) return { error: "gain: is given twice" };
      const n = Number(v.replace(/\s*db$/i, ""));
      if (!Number.isFinite(n) || n < -30 || n > 24) return { error: "gain: must be -30 to +24 dB" };
      gain = n;
    } else if (key === "hpf") {
      if (hpf !== null) return { error: "hpf: is given twice" };
      const n = Number(v.replace(/\s*hz$/i, ""));
      if (!Number.isFinite(n) || n < 20 || n > 500) return { error: "hpf: high-pass cutoff must be 20 to 500 Hz" };
      hpf = n;
    } else if (key === "eq") {
      if (eq !== null) return { error: "eq: is given twice" };
      const parts = v.split(/\s*,\s*/).map((x) => Number(x.replace(/\s*db$/i, "")));
      if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n < -12 || n > 12)) {
        return { error: "eq: expects low,mid,high dB values from -12 to +12 (e.g. -2,1.5,3)" };
      }
      eq = [parts[0], parts[1], parts[2]];
    } else if (key === "fade") {
      if (hasFade) return { error: "fade: is given twice" };
      const s = parseTimeSec(v);
      if (s === null || s < 0 || s > 10) return { error: "fade: must be 0 to 10 seconds" };
      fade = s; hasFade = true;
    } else if (key === "mix") {
      if (mixes.length >= AUDIO_EDIT_MAX_MIX) return { error: `at most ${AUDIO_EDIT_MAX_MIX} mix: tracks per block` };
      const toks = v.split(/\s+/);
      const path = toks[0] ?? "";
      if (!AUDIO_IN_RE.test(path)) return { error: `mix: ${path.slice(0, 120)} must be an audio or video file` };
      let at = 0, vol = 1, duck = 1;
      for (let i = 1; i < toks.length; i++) {
        const t = toks[i].toLowerCase();
        if (t === "at" && toks[i + 1]) { const s = parseTimeSec(toks[++i]); if (s === null) return { error: `mix: invalid at "${toks[i]}"` }; at = s; }
        else if (t === "vol" && toks[i + 1]) { const n = Number(toks[++i]); if (!Number.isFinite(n) || n < 0.05 || n > 2) return { error: "mix: vol must be 0.05..2" }; vol = n; }
        else if (t === "duck" && toks[i + 1]) { const d = Number(toks[++i]); if (!Number.isFinite(d) || d < 0 || d > 1) return { error: "mix: duck must be 0..1" }; duck = d; }
        else return { error: `mix: unknown option "${toks[i]}" (use at <sec>s, vol <n>, duck <n>)` };
      }
      mixes.push({ path, at, vol, duck });
    } else if (key === "rate") {
      if (rate !== null) return { error: "rate: is given twice" };
      const n = /^\d{5}$/.test(v) ? Number(v) : NaN;
      if (!(AUDIO_EDIT_RATES as readonly number[]).includes(n)) return { error: `rate: must be ${AUDIO_EDIT_RATES.join(", ")}` };
      rate = n;
    } else if (key === "channels") {
      if (channels !== null) return { error: "channels: is given twice" };
      if (v !== "1" && v !== "2") return { error: "channels: must be 1 or 2" };
      channels = Number(v) as 1 | 2;
    }
  }

  if (src === null) return { error: "a src: line names the audio or video file to edit" };
  const sortedCuts = [...cuts].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sortedCuts.length; i++) {
    if (sortedCuts[i].start < sortedCuts[i - 1].end - 1e-6) return { error: "cut: time ranges overlap" };
  }
  return { out, src, trim, cuts: sortedCuts, concats, crossfade, normalize, gain, hpf, eq, fade, mixes, rate, channels };
}

/* ---- Browser worker script (fixed text, SHA-256–pinned CSP) ---- */

export const AUDIO_EDIT_SCRIPT = `var C=JSON.parse(document.getElementById("cfg").textContent),E=null;
function fail(e){if(!E)E=String(e&&e.message||e).slice(0,220);}
function clip(s,n){s=String(s==null?"":s);return s.length>n?s.slice(0,n):s;}
async function send(head,parts){var h=new TextEncoder().encode(JSON.stringify(head)),b=new Uint8Array(8);b.set([80,82,86,49]);new DataView(b.buffer).setUint32(4,h.length);await fetch("/_encode/result",{method:"POST",body:new Blob([b,h].concat(parts))});}
async function decodeVideoAudio(a,raw){
  if(!a||!a.packets||!a.packets.length)throw new Error("video has no readable audio track");
  var ch=Math.min(2,Math.max(1,a.ch||1)),sr=a.rate||48000;
  if(a.codec==="pcm"){
    var tot=0,i,k,c;for(i=0;i<a.packets.length;i++)tot+=a.packets[i][2];
    var samples=Math.floor(tot/(2*ch));if(samples<=0)throw new Error("video audio is empty");
    var ab=new AudioBuffer({length:samples,numberOfChannels:ch,sampleRate:sr}),chans=[];
    for(c=0;c<ch;c++)chans.push(ab.getChannelData(c));
    var idx=0;for(i=0;i<a.packets.length;i++){var p=a.packets[i],dv=new DataView(raw.buffer,raw.byteOffset+p[1],p[2]);
      for(k=0;k+2*ch<=p[2]&&idx<samples;k+=2*ch,idx++){for(c=0;c<ch;c++)chans[c][idx]=dv.getInt16(k+c*2,true)/32768;}}
    return ab;
  }
  var chunks=[];
  var ad=new AudioDecoder({output:function(d){
    var n=d.numberOfFrames,nc=d.numberOfChannels,arr=[],c;
    for(c=0;c<nc;c++){var f=new Float32Array(n);d.copyTo(f,{planeIndex:c,format:"f32-planar"});arr.push(f);}
    chunks.push({n:n,arr:arr,sr:d.sampleRate,nc:nc});d.close();
  },error:fail});
  var cfg={codec:a.codec==="aac"?"mp4a.40.2":"opus",sampleRate:a.codec==="aac"?sr:48000,numberOfChannels:ch};
  if(a.priv&&a.priv.length)cfg.description=new Uint8Array(a.priv);
  ad.configure(cfg);
  for(var i=0;i<a.packets.length;i++){var p=a.packets[i];ad.decode(new EncodedAudioChunk({type:"key",timestamp:p[0],data:raw.subarray(p[1],p[1]+p[2])}));if(E)throw new Error(E);}
  await ad.flush();ad.close();if(E)throw new Error(E);
  if(!chunks.length)throw new Error("video audio decoded zero samples");
  var tot=0;for(var i=0;i<chunks.length;i++)tot+=chunks[i].n;
  var skip=a.codec==="opus"?Math.min(tot,a.preSkip||0):0,outLen=tot-skip;
  if(outLen<=0)throw new Error("video audio is empty after pre-skip");
  var outSr=chunks[0].sr||sr,ab=new AudioBuffer({length:outLen,numberOfChannels:ch,sampleRate:outSr}),chans=[];
  for(var c=0;c<ch;c++)chans.push(ab.getChannelData(c));
  var pos=0;for(var i=0;i<chunks.length;i++){var ck=chunks[i];for(var s=0;s<ck.n;s++){if(pos>=skip&&pos-skip<outLen){for(var c=0;c<ch;c++)chans[c][pos-skip]=ck.arr[Math.min(c,ck.nc-1)][s];}pos++;}}
  return ab;
}
async function loadAudio(inp){
  var r=await fetch("/_encode/asset/"+inp.asset);if(!r.ok)throw new Error("audio asset could not be fetched");
  var abuf=await r.arrayBuffer();
  if(inp.videoAudio)return await decodeVideoAudio(inp.videoAudio,new Uint8Array(abuf));
  return await new OfflineAudioContext(2,1,48000).decodeAudioData(abuf);
}
function stats(buf){
  var ch=buf.numberOfChannels,len=buf.length,pk=0,sq=0,c,i,v;
  for(c=0;c<ch;c++){var d=buf.getChannelData(c);for(i=0;i<len;i++){v=Math.abs(d[i]);if(v>pk)pk=v;sq+=d[i]*d[i];}}
  var rms=len>0?Math.sqrt(sq/(len*ch)):0;
  var toDb=function(x){return x>1e-6?Math.round(20*Math.log10(x)*10)/10:-120;};
  return {duration:Math.round(buf.duration*1000)/1000,sampleRate:buf.sampleRate,channels:ch,peakDb:toDb(pk),rmsDb:toDb(rms)};
}
function encodeWav(buf){
  var ch=buf.numberOfChannels,sr=buf.sampleRate,len=buf.length,dataBytes=len*ch*2;
  var out=new Uint8Array(44+dataBytes),dv=new DataView(out.buffer);
  out.set([82,73,70,70],0);dv.setUint32(4,36+dataBytes,true);out.set([87,65,86,69,102,109,116,32],8);
  dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,ch,true);dv.setUint32(24,sr,true);
  dv.setUint32(28,sr*ch*2,true);dv.setUint16(32,ch*2,true);dv.setUint16(34,16,true);
  out.set([100,97,116,97],36);dv.setUint32(40,dataBytes,true);
  var chans=[],c,i,off=44;for(c=0;c<ch;c++)chans.push(buf.getChannelData(c));
  for(i=0;i<len;i++){for(c=0;c<ch;c++){var s=Math.max(-1,Math.min(1,chans[c][i]));dv.setInt16(off,s<0?Math.round(s*32768):Math.round(s*32767),true);off+=2;}}
  return out;
}
async function drawWave(buf,st,label){
  var W=1200,H=300,padT=34,padB=28,plotH=H-padT-padB,mid=padT+plotH/2;
  var cv=new OffscreenCanvas(W,H),g=cv.getContext("2d");
  g.fillStyle="#000000";g.fillRect(0,0,W,H);
  g.fillStyle="#131317";g.fillRect(0,0,W,padT);
  g.fillStyle="#e4e4ec";g.font="600 13px system-ui,sans-serif";g.textBaseline="middle";
  g.fillText(clip(label,60)+"  |  "+st.duration.toFixed(2)+"s  "+st.sampleRate+"Hz  "+st.channels+"ch  peak "+st.peakDb+" dBFS  RMS "+st.rmsDb+" dBFS",12,padT/2);
  g.strokeStyle="#24242b";g.lineWidth=1;g.beginPath();g.moveTo(0,mid);g.lineTo(W,mid);g.stroke();
  var d0=buf.getChannelData(0),d1=buf.numberOfChannels>1?buf.getChannelData(1):d0,step=Math.max(1,Math.floor(buf.length/W));
  g.fillStyle="#1fe86a";
  for(var x=0;x<W;x++){
    var start=x*step,end=Math.min(buf.length,start+step),mn=0,mx=0;
    for(var i=start;i<end;i++){var v=(d0[i]+d1[i])*0.5;if(v<mn)mn=v;if(v>mx)mx=v;}
    var y1=mid-mx*(plotH*0.46),y2=mid-mn*(plotH*0.46);
    g.fillRect(x,y1,1,Math.max(1,y2-y1));
  }
  g.fillStyle="#9c9ca4";g.font="12px system-ui,sans-serif";g.textBaseline="middle";
  for(var t=0;t<=8;t++){var x=Math.round((W-40)*t/8)+8;g.fillText((st.duration*t/8).toFixed(1)+"s",x,H-padB/2);}
  return new Uint8Array(await(await cv.convertToBlob({type:"image/png"})).arrayBuffer());
}
(async function(){try{
  if(C.mode==="info"){
    var b0=await loadAudio(C.inputs[0]),st=stats(b0);
    if(C.waveform){var png=await drawWave(b0,st,C.label);await send({ok:true,mode:"info",stats:st,n:png.length},[png]);}
    else{await send({ok:true,mode:"info",stats:st,n:0},[]);}
    return;
  }
  var mainBufs=[];for(var i=0;i<C.mainCount;i++)mainBufs.push(await loadAudio(C.inputs[i]));
  var mixBufs=[];for(var i=0;i<C.mixes.length;i++)mixBufs.push(await loadAudio(C.inputs[C.mainCount+i]));
  var baseDur=mainBufs[0].duration;
  var tS=C.trim?Math.min(C.trim.start,baseDur):0,tE=C.trim?Math.min(C.trim.end,baseDur):baseDur;
  if(tE-tS<0.05)throw new Error("trim range leaves less than 0.05 s");
  var pieces=[],cur=tS;
  for(var i=0;i<C.cuts.length;i++){var cs=Math.max(tS,C.cuts[i].start),ce=Math.min(tE,C.cuts[i].end);if(ce<=cs)continue;if(cs>cur+0.01)pieces.push({bi:0,s:cur,e:cs});cur=ce;}
  if(tE>cur+0.01)pieces.push({bi:0,s:cur,e:tE});
  for(var i=1;i<mainBufs.length;i++)if(mainBufs[i].duration>0.02)pieces.push({bi:i,s:0,e:mainBufs[i].duration});
  if(!pieces.length)throw new Error("audio timeline is empty after trim/cut");
  var segs=[],at=0;
  for(var i=0;i<pieces.length;i++){
    var p=pieces[i],dur=p.e-p.s,xf=0;
    if(i>0&&C.crossfade>0){xf=Math.min(C.crossfade,dur*0.45,(segs[i-1].outEnd-segs[i-1].outStart)*0.45);if(xf>=0.02){at-=xf;segs[i-1].xfOut=xf;}else xf=0;}
    segs.push({bi:p.bi,s:p.s,e:p.e,outStart:at,outEnd:at+dur,xfIn:xf,xfOut:0});at+=dur;
  }
  if(at<C.minSec)throw new Error("edited audio is too short");
  if(at>C.maxSec)throw new Error("edited audio exceeds "+C.maxSec+" s limit");
  var outSr=C.rate||mainBufs[0].sampleRate||48000;
  if([16000,24000,44100,48000].indexOf(outSr)<0)outSr=48000;
  var outCh=C.channels||Math.min(2,Math.max(1,mainBufs[0].numberOfChannels));
  var totalSamples=Math.max(1,Math.round(at*outSr));
  if(44+totalSamples*outCh*2>C.maxOutBytes)throw new Error("output WAV would exceed "+Math.round(C.maxOutBytes/1048576)+" MB limit (try rate: 16000 or channels: 1)");
  var oc=new OfflineAudioContext(outCh,totalSamples,outSr);
  var master=oc.createGain();master.connect(oc.destination);
  if(C.fade>0){var f=Math.min(C.fade,at*0.45);master.gain.setValueAtTime(0,0);master.gain.linearRampToValueAtTime(1,f);master.gain.setValueAtTime(1,at-f);master.gain.linearRampToValueAtTime(0,at);}
  var chainTail=master;
  if(C.eq){
    var hi=oc.createBiquadFilter();hi.type="highshelf";hi.frequency.value=4000;hi.gain.value=C.eq[2];hi.connect(chainTail);
    var mid=oc.createBiquadFilter();mid.type="peaking";mid.frequency.value=1000;mid.Q.value=1;mid.gain.value=C.eq[1];mid.connect(hi);
    var lo=oc.createBiquadFilter();lo.type="lowshelf";lo.frequency.value=200;lo.gain.value=C.eq[0];lo.connect(mid);
    chainTail=lo;
  }
  if(C.hpf){var hp=oc.createBiquadFilter();hp.type="highpass";hp.frequency.value=C.hpf;hp.connect(chainTail);chainTail=hp;}
  var mainBus=oc.createGain();mainBus.connect(chainTail);
  for(var i=0;i<segs.length;i++){
    var sg=segs[i],bs=oc.createBufferSource();bs.buffer=mainBufs[sg.bi];
    var g=oc.createGain();bs.connect(g);g.connect(mainBus);
    if(sg.xfIn>0){g.gain.setValueAtTime(0,sg.outStart);g.gain.linearRampToValueAtTime(1,sg.outStart+sg.xfIn);}
    if(sg.xfOut>0){g.gain.setValueAtTime(1,sg.outEnd-sg.xfOut);g.gain.linearRampToValueAtTime(0,sg.outEnd);}
    bs.start(sg.outStart,sg.s,sg.e-sg.s);
  }
  for(var i=0;i<C.mixes.length;i++){
    var mx=C.mixes[i],mb=mixBufs[i],ms=oc.createBufferSource();ms.buffer=mb;
    var mg=oc.createGain();mg.gain.value=mx.vol;ms.connect(mg);mg.connect(master);ms.start(mx.at);
    if(mx.duck<1&&mx.at<at){var d0=mx.at,d1=Math.min(at,d0+mb.duration);mainBus.gain.setValueAtTime(1,Math.max(0,d0-0.08));mainBus.gain.linearRampToValueAtTime(mx.duck,d0);mainBus.gain.setValueAtTime(mx.duck,d1);mainBus.gain.linearRampToValueAtTime(1,Math.min(at,d1+0.12));}
  }
  var rendered=await oc.startRendering();
  var linGain=C.gain?Math.pow(10,C.gain/20):1;
  if(C.normalize!==null){
    var pre=stats(rendered);
    if(pre.rmsDb>-90){
      var want=Math.pow(10,(C.normalize-pre.rmsDb)/20);
      var peakLin=pre.peakDb>-120?Math.pow(10,pre.peakDb/20):0;
      var maxNoClip=peakLin>1e-6?Math.pow(10,-1/20)/peakLin:want;
      linGain*=Math.min(want,maxNoClip);
    }
  }
  if(Math.abs(linGain-1)>1e-4){
    for(var c=0;c<rendered.numberOfChannels;c++){var chd=rendered.getChannelData(c);for(var i=0;i<chd.length;i++)chd[i]=Math.max(-1,Math.min(1,chd[i]*linGain));}
  }
  var wav=encodeWav(rendered),outStats=stats(rendered);
  await send({ok:true,mode:"edit",stats:outStats,n:wav.length},[wav]);
}catch(e){fail(e);await send({ok:false,error:clip(E||e&&e.message||e,220)},[]);}})();`;

/** Strict CSP for audio-edit browser jobs: inline script SHA-256 pinned, self fetch only. */
export const AUDIO_EDIT_CSP = `default-src 'none'; script-src 'sha256-${hexToBase64(sha256HexBytes(new TextEncoder().encode(AUDIO_EDIT_SCRIPT)))}'; ` +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function makeAudioPage(cfg: unknown): string {
  const s = JSON.stringify(cfg).replace(/</g, "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>PROMPIT audio</title><script type="application/json" id="cfg">${s}</script><script>${AUDIO_EDIT_SCRIPT}</script>`;
}

export interface AudioStats { duration: number; sampleRate: number; channels: number; peakDb: number; rmsDb: number }
export interface AudioWorkerResult { mode: "info" | "edit"; stats: AudioStats; data: Uint8Array }

/** Validate PRV1 binary response from AUDIO_EDIT_SCRIPT. PURE. */
export function parseAudioResult(bytes: Uint8Array, wantMode: "info" | "edit", wantData: "none" | "png" | "wav"): AudioWorkerResult | { error: string } {
  const bad = (why: string) => ({ error: `the audio worker's result ${why}` });
  if (bytes.length < 8 || bytes[0] !== 80 || bytes[1] !== 82 || bytes[2] !== 86 || bytes[3] !== 49) return bad("is not a PRV1 payload");
  const hl = new DataView(bytes.buffer, bytes.byteOffset, 8).getUint32(4);
  if (hl < 2 || hl > 64 * 1024 || 8 + hl > bytes.length) return bad("has an invalid header length");
  let head: Record<string, unknown>;
  try {
    const h = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + hl)));
    if (!h || typeof h !== "object" || Array.isArray(h)) return bad("has a non-object header");
    head = h;
  } catch { return bad("has non-JSON header"); }
  if (head.ok !== true) return { error: say(head.error) || "audio processing failed" };
  if (head.mode !== wantMode) return bad("returned the wrong mode");
  const st = head.stats as Record<string, unknown> | undefined;
  if (!st || typeof st !== "object" || typeof st.duration !== "number" || !Number.isFinite(st.duration) || st.duration < 0 ||
    !whole(st.sampleRate, 8000, 192000) || !whole(st.channels, 1, 8) ||
    typeof st.peakDb !== "number" || !Number.isFinite(st.peakDb) || typeof st.rmsDb !== "number" || !Number.isFinite(st.rmsDb)) {
    return bad("gave invalid audio stats");
  }
  const rest = bytes.length - 8 - hl;
  if (!whole(head.n, 0, AUDIO_EDIT_MAX_OUT_BYTES) || head.n !== rest) return bad("has mismatched payload length");
  const data = bytes.slice(8 + hl);
  if (wantData === "png") {
    if (data.length < 8 || data[0] !== 137 || data[1] !== 80 || data[2] !== 78 || data[3] !== 71) return bad("did not return a valid PNG waveform");
  } else if (wantData === "wav") {
    if (data.length < 44 || String.fromCharCode(...data.subarray(0, 4)) !== "RIFF" || String.fromCharCode(...data.subarray(8, 12)) !== "WAVE") {
      return bad("did not return a valid RIFF WAVE file");
    }
  }
  return { mode: wantMode, stats: { duration: st.duration, sampleRate: st.sampleRate, channels: st.channels, peakDb: st.peakDb, rmsDb: st.rmsDb }, data };
}

/* ---- Jobs & run wrappers ---- */

export interface AudioEditDeps {
  refuse: (rel: string, bytes: number) => string | null;
  readRefuse: (rel: string) => string | null;
  reader: () => Promise<ReaderOpts>;
  signal?: AbortSignal;
  stage?: typeof sandboxStageMedia;
  encode?: (project: string, job: Pick<EncodeJob, "page" | "csp" | "frames" | "sound" | "cap" | "assets" | "timeoutMs">, signal?: AbortSignal) => Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }>;
  place?: typeof sandboxPlaceMedia;
}

export type AudioOutcome =
  | { ok: true; rel: string; out: string | null; note: string; bytes: number; audit: string }
  | { ok: false; rel: string; out: string | null; error: string; boundary?: "audio-edit" | "write"; form?: true };

export function audioEditDirFor(project: string): string {
  return joinPath(loopDirFor(project), AUDIO_EDIT_DIR);
}

interface StagedAudioInput { asset: number; videoAudio?: ReturnType<typeof parseVideoClip> extends infer T ? T extends { audio: infer A } ? A : never : never }

async function stageAudioSource(
  root: string, rel: string, work: string, idx: number, deps: AudioEditDeps, readerOpts: ReaderOpts,
  assets: { path: string; type: string }[],
): Promise<{ item: StagedAudioInput; size: number; sha: string } | { error: string; boundary?: "audio-edit" }> {
  const fenced = deps.readRefuse(rel);
  if (fenced) return { error: `${rel}: ${fenced}` };
  const isVid = VIDEO_EXT_RE.test(rel);
  const maxBytes = isVid ? VIDEO_MAX_FILE_BYTES : AUDIO_EDIT_MAX_INPUT_BYTES;
  const staged = await (deps.stage ?? sandboxStageMedia)(root, rel, work, `in-${idx}${stageExt(rel)}`, maxBytes, readerOpts);
  if (deps.signal?.aborted) return { error: "the run was stopped" };
  if (!staged.ok) return { error: `${rel}: ${say(staged.error)}`, ...(staged.refused !== undefined ? { boundary: "audio-edit" as const } : {}) };
  let videoAudio: StagedAudioInput["videoAudio"] = undefined;
  if (isVid) {
    let raw: Uint8Array;
    try { raw = Deno.readFileSync(staged.path); } catch (e) { return { error: `${rel}: staged copy could not be read (${(e as Error).name})` }; }
    const parsed = parseVideoClip(raw, rel);
    if ("error" in parsed) return { error: parsed.error };
    if (!parsed.audio) return { error: `${rel} has no readable audio track` };
    videoAudio = parsed.audio;
  }
  const asset = assets.length;
  assets.push({ path: staged.path, type: "application/octet-stream" });
  return { item: { asset, ...(videoAudio ? { videoAudio } : {}) }, size: staged.size, sha: staged.sha256.slice(0, 12) };
}

/** Run `audio-info:` (metadata + optional waveform PNG). */
export async function audioInfoJob(project: string, root: string, spec: AudioInfoSpec, deps: AudioEditDeps): Promise<AudioOutcome> {
  const fail = (error: string, boundary: "audio-edit" | "write" | null = null): AudioOutcome =>
    ({ ok: false, rel: spec.src, out: spec.waveform, error, ...(boundary ? { boundary } : {}) });
  if (spec.waveform) {
    const early = deps.refuse(spec.waveform, 0);
    if (early) return fail(early);
  }
  const dir = audioEditDirFor(project);
  if (isInsideRoot(root, dir)) return fail("PROMPIT's loop folder is inside the project");
  const work = joinPath(dir, `info-${crypto.randomUUID()}`);
  try { Deno.mkdirSync(work, { recursive: true }); } catch (e) { return fail(`no scratch folder (${(e as Error).name})`); }
  try {
    const assets: { path: string; type: string }[] = [];
    const st = await stageAudioSource(root, spec.src, work, 0, deps, await deps.reader(), assets);
    if ("error" in st) return fail(st.error, st.boundary ?? null);
    const enc = await (deps.encode ?? runEncodeBrowser)(project, {
      page: makeAudioPage({ mode: "info", inputs: [st.item], waveform: !!spec.waveform, label: spec.src }),
      csp: AUDIO_EDIT_CSP, frames: [], sound: null, assets,
      cap: LOOP_VIEW_MAX_BYTES + 65_536, timeoutMs: 90_000,
    }, deps.signal);
    if (deps.signal?.aborted) return fail("the run was stopped");
    if (!enc.ok) return fail(`${spec.src}: ${say(enc.error)}`);
    const res = parseAudioResult(enc.bytes, "info", spec.waveform ? "png" : "none");
    if ("error" in res) return fail(res.error);
    let outBytes = 0;
    if (spec.waveform) {
      if (res.data.length > LOOP_VIEW_MAX_BYTES) return fail("waveform PNG exceeded size cap");
      const late = deps.refuse(spec.waveform, res.data.length);
      if (late) return fail(late);
      const outPath = joinPath(work, "wave.png");
      Deno.writeFileSync(outPath, res.data);
      const placed = await (deps.place ?? sandboxPlaceMedia)(root, spec.waveform, outPath, LOOP_VIEW_MAX_BYTES, deps.signal, "png");
      if (!placed.ok) return fail(placed.error ?? "waveform PNG was not written", placed.boundary === true ? "write" : null);
      outBytes = placed.bytes ?? res.data.length;
    }
    const s = res.stats;
    const summary = `${s.duration.toFixed(2)}s, ${s.sampleRate} Hz, ${s.channels === 1 ? "mono" : `${s.channels}ch`}, peak ${s.peakDb} dBFS, RMS ${s.rmsDb} dBFS`;
    return {
      ok: true, rel: spec.src, out: spec.waveform, bytes: outBytes || st.size,
      note: `[audio-info ${spec.src}: ${summary}.${spec.waveform ? ` Waveform PNG: ${spec.waveform} (${outBytes} bytes; look at it with view).` : ""}]`,
      audit: `${spec.src}: ${summary}, sha=${st.sha}${spec.waveform ? ` -> ${spec.waveform}` : ""}`,
    };
  } finally {
    try { Deno.removeSync(work, { recursive: true }); } catch { /* best effort */ }
  }
}

/** Run `edit-audio:` (DSP / splice / extract from video → clean `.wav`). */
export async function audioEditJob(project: string, root: string, spec: AudioEditSpec, deps: AudioEditDeps): Promise<AudioOutcome> {
  const fail = (error: string, boundary: "audio-edit" | "write" | null = null, rel = spec.src): AudioOutcome =>
    ({ ok: false, rel, out: spec.out, error, ...(boundary ? { boundary } : {}) });
  const early = deps.refuse(spec.out, 0);
  if (early) return fail(early);
  const dir = audioEditDirFor(project);
  if (isInsideRoot(root, dir)) return fail("PROMPIT's loop folder is inside the project");
  const work = joinPath(dir, `edit-${crypto.randomUUID()}`);
  try { Deno.mkdirSync(work, { recursive: true }); } catch (e) { return fail(`no scratch folder (${(e as Error).name})`); }
  try {
    const readerOpts = await deps.reader();
    const assets: { path: string; type: string }[] = [];
    const mainPaths = [spec.src, ...spec.concats];
    const allPaths = [...mainPaths, ...spec.mixes.map((m) => m.path)];
    const inputs: StagedAudioInput[] = [];
    const hashes: string[] = [];
    for (let i = 0; i < allPaths.length; i++) {
      const st = await stageAudioSource(root, allPaths[i], work, i, deps, readerOpts, assets);
      if ("error" in st) return fail(st.error, st.boundary ?? null, allPaths[i]);
      inputs.push(st.item);
      hashes.push(st.sha);
    }
    const enc = await (deps.encode ?? runEncodeBrowser)(project, {
      page: makeAudioPage({
        mode: "edit", inputs, mainCount: mainPaths.length,
        trim: spec.trim, cuts: spec.cuts, crossfade: spec.crossfade,
        normalize: spec.normalize, gain: spec.gain, hpf: spec.hpf, eq: spec.eq, fade: spec.fade,
        mixes: spec.mixes.map((m) => ({ at: m.at, vol: m.vol, duck: m.duck })),
        rate: spec.rate, channels: spec.channels, minSec: AUDIO_EDIT_MIN_SECONDS, maxSec: AUDIO_EDIT_MAX_SECONDS, maxOutBytes: AUDIO_EDIT_MAX_OUT_BYTES,
      }),
      csp: AUDIO_EDIT_CSP, frames: [], sound: null, assets,
      cap: AUDIO_EDIT_MAX_OUT_BYTES + 65_536, timeoutMs: 120_000,
    }, deps.signal);
    if (deps.signal?.aborted) return fail("the run was stopped");
    if (!enc.ok) return fail(`edit-audio failed: ${say(enc.error)}`);
    const res = parseAudioResult(enc.bytes, "edit", "wav");
    if ("error" in res) return fail(res.error);
    if (res.data.length > AUDIO_EDIT_MAX_OUT_BYTES) {
      return fail(`edited WAV is ${(res.data.length / 1048576).toFixed(1)} MB; limit is ${AUDIO_EDIT_MAX_OUT_BYTES / 1048576} MB (try rate: 16000 or channels: 1)`);
    }
    const late = deps.refuse(spec.out, res.data.length);
    if (late) return fail(late);
    const outPath = joinPath(work, "out.wav");
    Deno.writeFileSync(outPath, res.data);
    const placed = await (deps.place ?? sandboxPlaceMedia)(root, spec.out, outPath, AUDIO_EDIT_MAX_OUT_BYTES, deps.signal, "wav");
    if (!placed.ok) return fail(placed.error ?? "edited WAV was not written", placed.boundary === true ? "write" : null);
    const bytes = placed.bytes ?? res.data.length;
    const s = res.stats;
    return {
      ok: true, rel: spec.src, out: spec.out, bytes,
      note: `[edit-audio ${spec.out}: ${s.duration.toFixed(2)}s, ${s.sampleRate} Hz, ${s.channels === 1 ? "mono" : "stereo"}, peak ${s.peakDb} dBFS, RMS ${s.rmsDb} dBFS, ${bytes} bytes.${VIDEO_EXT_RE.test(spec.src) ? " Audio extracted as .wav (ready for transcribe if AUD is enabled)." : ""}]`,
      audit: `${spec.out}: ${s.duration.toFixed(2)}s ${s.sampleRate}Hz ${s.channels}ch ${bytes}B, inputs=[${allPaths.join(",")}], hashes=[${hashes.join(",")}]`,
    };
  } finally {
    try { Deno.removeSync(work, { recursive: true }); } catch { /* best effort */ }
  }
}

export interface AudioRunContext { project: string; root: string; counts: { info: number; edit: number }; deps: AudioEditDeps }

export async function audioInfoForRun(c: AudioRunContext, ask: AudioInfoRequest): Promise<AudioOutcome> {
  const spec = judgeAudioInfo(ask);
  if ("error" in spec) return { ok: false, rel: ask.rel, out: null, error: spec.error, form: true };
  if (c.counts.info >= AUDIO_INFO_PER_RUN) return { ok: false, rel: spec.src, out: spec.waveform, error: `at most ${AUDIO_INFO_PER_RUN} audio-info blocks a run` };
  c.counts.info++;
  return await audioInfoJob(c.project, c.root, spec, c.deps);
}

export async function audioEditForRun(c: AudioRunContext, ask: AudioEditRequest): Promise<AudioOutcome> {
  const spec = judgeAudioEdit(ask);
  if ("error" in spec) return { ok: false, rel: ask.rel, out: ask.rel, error: spec.error, form: true };
  if (c.counts.edit >= AUDIO_EDIT_PER_RUN) return { ok: false, rel: spec.src, out: spec.out, error: `at most ${AUDIO_EDIT_PER_RUN} edit-audio blocks a run` };
  c.counts.edit++;
  return await audioEditJob(c.project, c.root, spec, c.deps);
}

/** Opening prompt note describing audio-info: and edit-audio: where the browser renders. */
export function audioEditNote(): string {
  return [
    "Inspect or edit audio (or extract a .webm/.mp4 video's audio to .wav for transcribe), ONE per step:",
    "- Inspect duration/rate/levels (optional waveform: <out.png> for view):",
    "```audio-info:audio/voice.wav",
    "waveform: audio/wave.png",
    "```",
    "- Edit/normalize/splice/mix audio or extract video audio to .wav:",
    "```edit-audio:audio/clean.wav",
    "src: clips/demo.mp4",
    "hpf: 80",
    "normalize: -16",
    "```",
    "Optional lines: trim: 1s-15s, cut: 4s-5s, concat: audio/part2.wav, crossfade: 0.3s, gain: 3, eq: -2,1,2, fade: 0.5s, mix: audio/bg.wav at 0s vol 0.25 duck 0.35, rate: 16000|24000|44100|48000, channels: 1|2.",
  ].join("\n");
}
