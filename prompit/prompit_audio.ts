// prompit_audio.ts
// Audio (AUD): the audio model's settings and their sanitiser, which files the AUD pickers offer, what an audio file is and how long, one use at a time on a secondary llama-server (prompit_secondary.ts) beside the text engine, kept loaded between uses, STOP ALL, the one function every transcript is made through, and the one a reply is read aloud through.
//
// Written for AUD, not moved. Nothing here may import from prompit_server.ts: the layering only points DOWN, so module
// init can never meet a binding in its temporal dead zone.

/* ---- what this is, and the walls around it ----
 *
 * The audio model (LiquidAI's LFM3-Audio-2B first, any llama.cpp model with an audio encoder) is run by the same
 * llama-server PROMPIT already runs for text, as a second process on its own loopback port (AUDIO_PORT), loaded at its
 * first use and kept for KEEP LOADED minutes after its last, and on the CPU unless the operator says otherwise. Its walls are prompit_secondary.ts's: keyed,
 * its identity checked before the audio is sent, confined, its output capped and redacted.
 *
 * What it is handed is PROMPIT's: two files from the models folder, the operator's instruction, and the audio's bytes,
 * uploaded as the one `file` of llama-server's own /v1/audio/transcriptions (in b11945 and later). That endpoint
 * asks each model family in its own words, from the model's chat template (common_chat_get_asr_prompt: LFM2's and
 * LFM3's "Perform ASR.", every other family "Transcribe audio to text"; read 3 November 2026), so AUD is not tailored
 * to one family. NEVER a URL or a path: llama-server fetches a URL or opens a local path given as `input_audio.url`
 * (tools/server/README.md, read 29 October 2026), so a name from a model would be a read of any file or a fetch of
 * any address. audioTranscriptionForm is the one builder and a test holds it to the bytes.
 *
 * The bytes are judged first: a WAV, FLAC or MP3 by its own first bytes (what llama-server's miniaudio decodes), under
 * AUDIO_MAX_BYTES, and no longer than the setting's minutes by its own header. The transcript is another model's output
 * and untrusted: it is text, set as text by the page, and written only by the sandboxed worker. */

import { joinPath, isFile, isDir, statSafe } from "./prompit_core.ts";
import { SANDBOX_MAX_FILE_BYTES, AUDIO_PORT, AUDIO_FALLBACK_PORT, HOST, SCRIPT_DIR } from "./prompit_config.ts";
import { state, type AudioOpts } from "./prompit_state.ts";
import { redactSecrets } from "./prompit_secrets.ts";
import { isInsideRoot, writeRefusedReason, rulesFileRefusal, safeTarget, pathRefusalReason, sensitiveReadReason } from "./prompit_paths.ts";
import { modelsDir, llamaBinary, llamaSearchNote, llama, probeLlamaFlags } from "./prompit_engine.ts";
import { sandboxWrite, sandboxPlaceMedia } from "./prompit_sandbox.ts";
import { broadcast } from "./prompit_wire.ts";
import { ggufInfoCached, isAudioEncoder, isVoiceEncoder, isVisionEncoder, isMtpHead, isImageModel, isEmbeddingModel, AUDIO_LIVE_ONLY_ENCODERS } from "./prompit_gguf.ts";
import { startSecondaryEngine, secondaryPortRefusal, type Secondary } from "./prompit_secondary.ts";

export type { AudioOpts };

/* ---- the settings ---- */

/** The audio model's own loopback port (prompit_config.ts): on prompit.bat's and prompit.sh's --allow-net list. */
export { AUDIO_PORT };
/** No instruction of the operator's: llama-server asks the model in its own family's words (see the header). */
export const AUDIO_INSTRUCTION_DEFAULT = "";
/** What the default was until 3 November 2026, LFM's own words: kept from before, it is read as the default, since
 *  llama-server says it to LFM anyway and another family is better asked in its own. */
const AUDIO_INSTRUCTION_LFM = "Perform ASR.";
export const AUDIO_INSTRUCTION_MAX = 400;
/** The longest a file to transcribe may be, in minutes (the operator, 29 October 2026: at least 5). */
export const AUDIO_FILE_MINUTES = { min: 1, max: 20, dflt: 5 };
/** The longest one recording from the microphone may be, in minutes. The page stops it there; the server refuses longer. */
export const AUDIO_MIC_MINUTES = 5;
/** An audio file's size at most: a loose cap, the minutes are the real one (5 minutes of 48 kHz stereo WAV is 55 MB). */
export const AUDIO_MAX_BYTES = 100 * 1024 * 1024;
export const AUDIO_CTX = { min: 4096, max: 131072, dflt: 32768 };
export const AUDIO_THREADS = { min: 1, max: 64, dflt: Math.max(1, Math.min(8, Number(globalThis.navigator?.hardwareConcurrency) || 4)) };
/** The extensions an audio file may have: what llama-server's miniaudio reads. */
export const AUDIO_EXTS = ["wav", "mp3", "flac"] as const;
export type AudioFormat = typeof AUDIO_EXTS[number];
/** A transcript's length at most, in characters. */
export const AUDIO_TEXT_MAX = 400_000;
/** What is read of the audio model's answer at most. */
export const AUDIO_REPLY_MAX = 4 * 1024 * 1024;

/** An audio model file's name as stored: one or two plain segments joined by "/", ending .gguf, or "" when it is not
 *  one. A colon, `..`, a leading slash, a control character or a third segment is refused rather than repaired. PURE. */
export function audioModelName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const parts = raw.trim().replace(/\\/g, "/").split("/");
  if (parts.length < 1 || parts.length > 2) return "";
  for (const p of parts) {
    // deno-lint-ignore no-control-regex
    if (!p || p === "." || p === ".." || /[\x00-\x1f:*?"<>|%]/.test(p) || /[. ]$/.test(p) || p.length > 160) return "";
  }
  if (!/\.gguf$/i.test(parts[parts.length - 1])) return "";
  return parts.join("/");
}

const clampNum = (v: unknown, r: { min: number; max: number; dflt: number }, step = 1): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) return r.dflt;
  const k = Math.round(n / step) * step;
  return Math.min(r.max, Math.max(r.min, k));
};

/** The languages LANGUAGE offers, by code: the ones LFM3-Audio was trained on (its model card) and llama.cpp names in
 *  its own ASR prompt (common/chat.cpp, lfm3_asr_system_prompt, b11977, read 29 October 2026). Its speech takes the
 *  same codes (tools/tts/README.md). */
export const AUDIO_LANGUAGES: readonly (readonly [string, string])[] = [
  ["en", "English"], ["ar", "Arabic"], ["zh", "Chinese"], ["da", "Danish"], ["nl", "Dutch"], ["fi", "Finnish"],
  ["fr", "French"], ["de", "German"], ["el", "Greek"], ["he", "Hebrew"], ["it", "Italian"], ["ja", "Japanese"],
  ["ko", "Korean"], ["pl", "Polish"], ["pt", "Portuguese"], ["es", "Spanish"], ["sv", "Swedish"], ["tr", "Turkish"],
];
/** English unless the operator picks another (the operator, 29 October 2026). */
export const AUDIO_LANGUAGE_DEFAULT = "en";

/** The language as kept: "auto" (the model tells), or one of AUDIO_LANGUAGES' codes, given as its code or its English
 *  name in any case. Anything else, an empty one from before the list included, is English. PURE. */
export function audioLanguage(raw: unknown): string {
  if (typeof raw !== "string") return AUDIO_LANGUAGE_DEFAULT;
  const s = raw.trim().toLowerCase();
  if (s === "auto") return "auto";
  for (const [code, name] of AUDIO_LANGUAGES) if (s === code || s === name.toLowerCase()) return code;
  return AUDIO_LANGUAGE_DEFAULT;
}

/** A code's English name, or "" for "auto" and anything not on the list. PURE. */
export function audioLanguageName(code: string): string {
  return AUDIO_LANGUAGES.find(([c]) => c === code)?.[1] ?? "";
}

/** How long the audio model stays loaded after its last use, in minutes; 0 unloads it after each use. */
export const AUDIO_IDLE_MINUTES = { min: 0, max: 60, dflt: 10 };
/** LFM3-Audio's two voices (tools/tts/README.md, b11977). */
export const AUDIO_VOICES = ["female", "male"] as const;

/* ---- the microphone's key combination ---- */

/** The microphone's key combination when none is set: the operator's own suggestion (29 October 2026). */
export const MIC_KEY_DEFAULT = "Alt+S";
const MIC_MODS = ["Ctrl", "Alt", "Shift", "Meta"] as const;

/** A combination in its one spelling ("Ctrl+Alt+Shift+Meta+K", the modifiers in that order), or null when it is not
 *  one: modifiers by any of their usual names, and exactly one key of A-Z, 0-9, Space or F1-F12. PURE. */
export function micKeyName(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 40) return null;
  const parts = raw.split("+").map((p) => p.trim()).filter(Boolean);
  const mods = new Set<string>();
  let key = "";
  for (const p of parts) {
    const l = p.toLowerCase();
    const mod = l === "ctrl" || l === "control" ? "Ctrl" : l === "alt" || l === "option" ? "Alt" : l === "shift" ? "Shift"
      : l === "meta" || l === "cmd" || l === "command" || l === "win" || l === "super" ? "Meta" : "";
    if (mod) { if (mods.has(mod)) return null; mods.add(mod); continue; }
    if (key) return null;
    if (/^[a-z0-9]$/.test(l)) key = l.toUpperCase();
    else if (l === "space") key = "Space";
    else if (/^f([1-9]|1[0-2])$/.test(l)) key = l.toUpperCase();
    else return null;
  }
  if (!key) return null;
  return [...MIC_MODS.filter((m) => mods.has(m)), key].join("+");
}

/** Why a combination cannot start the microphone, or null. It must hold Ctrl, Alt or Meta (a key on its own, or with
 *  Shift, is typing), and must not be one the browser, the text box or the system already answers. PURE. */
export function micKeyRefusal(raw: unknown): string | null {
  const name = micKeyName(raw);
  if (!name) return `"${String(raw).slice(0, 40)}" is not a key combination: modifiers (Ctrl, Alt, Shift, Meta) and one key of A-Z, 0-9, Space or F1-F12, as Alt+S`;
  const parts = name.split("+"), key = parts[parts.length - 1];
  const has = (m: string) => parts.includes(m);
  const typed = /^[A-Z0-9]$/.test(key);
  if (!has("Ctrl") && !has("Alt") && !has("Meta")) return `${name} needs Ctrl, Alt or Meta with it, so a key typed on its own never starts the microphone`;
  if (typed && (has("Ctrl") || has("Meta")) && !has("Alt")) return `${name} is the browser's or the text box's own (copy, paste, find, new tab...); use Alt with it`;
  if (typed && has("Ctrl") && has("Alt")) return `${name} is AltGr on many keyboards, which types letters such as € and ł; pick one without Ctrl+Alt`;
  const taken: Record<string, string> = {
    "Alt+D": "the browser's address bar", "Alt+E": "the browser's menu", "Alt+F": "the browser's menu",
    "Alt+Space": "the window's own menu", "Alt+F4": "closing the window", "Ctrl+F4": "closing the tab",
    "Ctrl+F5": "reloading the page", "Ctrl+Space": "switching the input language", "Meta+Space": "the system's search",
  };
  if (taken[name]) return `${name} is ${taken[name]}`;
  if (/^Alt\+[0-9]$/.test(name)) return `${name} switches tabs in some browsers`;
  if (has("Ctrl") && has("Alt") && /^F([1-9]|1[0-2])$/.test(key)) return `${name} switches to a text console on Linux`;
  return null;
}

/** The instruction as kept: one line or more of the operator's words, no control character but a newline or a tab,
 *  at most AUDIO_INSTRUCTION_MAX; empty, LFM's old default or anything else is the default (none). PURE. */
export function audioInstruction(raw: unknown): string {
  const s = typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").trim() : "";
  // deno-lint-ignore no-control-regex
  if (!s || s === AUDIO_INSTRUCTION_LFM || s.length > AUDIO_INSTRUCTION_MAX || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s)) return AUDIO_INSTRUCTION_DEFAULT;
  return s;
}

/** The AUD setup as the engine settings edit it, from untrusted input: every value held to its range, a file not chosen
 *  yet (or not a model file name) "". Never null, so a setup can be filled in one field at a time. PURE. */
export function sanitizeAudioDraft(raw: unknown): AudioOpts {
  const o = (raw && typeof raw === "object") ? raw as Record<string, unknown> : {};
  return {
    model: audioModelName(o.model),
    encoder: audioModelName(o.encoder),
    instruction: audioInstruction(o.instruction),
    language: audioLanguage(o.language),
    cpu: o.cpu === undefined ? true : o.cpu === true,
    ctx: clampNum(o.ctx, AUDIO_CTX, 1024),
    threads: clampNum(o.threads, AUDIO_THREADS),
    fileMinutes: clampNum(o.fileMinutes, AUDIO_FILE_MINUTES),
    idleMinutes: clampNum(o.idleMinutes, AUDIO_IDLE_MINUTES),
    voice: o.voice === "male" ? "male" : "female",
    speakReplies: o.speakReplies === true,
    micKey: micKeyRefusal(o.micKey) ? MIC_KEY_DEFAULT : micKeyName(o.micKey)!,
  };
}

/** The setup as kept now. */
export function audioDraft(): AudioOpts {
  return sanitizeAudioDraft(state().audio_setup);
}

/* ---- the files ---- */

/** Inside a registered project, by its own path or the path it really resolves to: a model can write there. */
function insideAProject(p: string): boolean {
  let real = p;
  try { real = Deno.realPathSync(p); } catch { /* the lexical path is still checked */ }
  return Object.values(state().projects ?? {}).some((root) => isInsideRoot(root, p) || isInsideRoot(root, real));
}

/** Where an audio model file is, or why it cannot be used. */
export function audioModelPath(name: string): { abs: string } | { error: string } {
  const clean = audioModelName(name);
  if (!clean) return { error: `"${String(name).slice(0, 80)}" is not a model file name` };
  const dir = modelsDir();
  const abs = clean.split("/").reduce((a, seg) => joinPath(a, seg), dir);
  if (!isFile(abs)) return { error: `${clean} is not in the models folder (${dir})` };
  if (insideAProject(abs)) return { error: `${clean} is inside a project folder, where a model can write; PROMPIT will not hand it to llama-server` };
  return { abs };
}

/** What one of the two AUD pickers offers, by the file's own header: "encoder" an mmproj that says it has an audio
 *  encoder and is not a speech model's voice-copying one, "model" a model llama.cpp can load (a tokenizer, not an encoder, an MTP head or an image model); null
 *  anything else, and a header that could not be read. */
export type AudioFileKind = "model" | "encoder";
export function audioFileKind(path: string): AudioFileKind | null {
  if (!/\.gguf$/i.test(path)) return null;
  const info = ggufInfoCached(path);
  if (!info) return null;
  if (isAudioEncoder(info)) return isVoiceEncoder(info) ? null : "encoder";
  // EMB: an embedding model has a tokenizer too, and listens to nothing.
  if (info.tokenizer && !isVisionEncoder(info) && !isMtpHead(info) && !isImageModel(info) && !isEmbeddingModel(info)) return "model";
  return null;
}

/** The files the AUD pickers offer: .gguf in the models folder and one folder down, each with its picker, its size and
 *  the width it has (a model's embedding length, an encoder's audio projection), so a pair that cannot load is said. */
export function listAudioFiles(): { name: string; size: number; kind: AudioFileKind; dim: number | null }[] {
  const dir = modelsDir();
  if (!isDir(dir)) return [];
  const out: { name: string; size: number; kind: AudioFileKind; dim: number | null }[] = [];
  const take = (folder: string, prefix: string, depth: number) => {
    let n = 0;
    try {
      for (const e of Deno.readDirSync(folder)) {
        if (++n > 2_000 || out.length >= 400) return;
        const p = joinPath(folder, e.name);
        if (e.isFile && /\.gguf$/i.test(e.name)) {
          // A multi-part model is loaded by its first part, which alone carries the header.
          const part = e.name.toLowerCase().match(/-(\d{5})-of-(\d{5})\.gguf$/);
          if (part && part[1] !== "00001") continue;
          const name = audioModelName(prefix + e.name);
          const kind = name ? audioFileKind(p) : null;
          if (!name || !kind) continue;
          const info = ggufInfoCached(p);
          out.push({ name, size: statSafe(p)?.size ?? 0, kind, dim: (kind === "encoder" ? info?.audioProjectionDim : info?.embeddingLength) ?? null });
        } else if (e.isDirectory && !e.isSymlink && depth === 0 && !e.name.startsWith(".")) take(p, e.name + "/", 1);
      }
    } catch { /* unreadable: nothing here */ }
  };
  take(dir, "", 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Why the AUD setup transcribes nothing now, or null when it does: both files named, found and of their kind, their
 *  widths not known to differ, llama-server found, and the port this process may reach. Said under AUD in the engine
 *  settings, and the reason no run is offered the transcribe tool. */
export function audioSetupProblem(d: AudioOpts = audioDraft()): string | null {
  const missing = [["the audio model", d.model], ["its audio encoder", d.encoder]].filter(([, v]) => !v).map(([w]) => w);
  if (missing.length) return `choose ${missing.join(" and ")}`;
  const m = audioModelPath(d.model), e = audioModelPath(d.encoder);
  if ("error" in m) return m.error;
  if ("error" in e) return e.error;
  if (audioFileKind(e.abs) !== "encoder") return `${d.encoder} is not an audio encoder: its header does not say clip.has_audio_encoder`;
  if (audioFileKind(m.abs) !== "model") return `${d.model} is not a model llama.cpp can load: its header names no tokenizer, or says it is another kind of file`;
  const width = ggufInfoCached(m.abs)?.embeddingLength ?? null, enc = ggufInfoCached(e.abs)?.audioProjectionDim ?? null;
  const proj = ggufInfoCached(e.abs)?.audioProjector ?? "";
  if ((AUDIO_LIVE_ONLY_ENCODERS as readonly string[]).includes(proj)) return `${d.encoder} is a live-only encoder (${proj}): llama-server runs it only on /v1/realtime, which AUD does not use`;
  if (width && enc && width !== enc) return `${d.encoder} hands the model ${enc}-wide input and ${d.model} takes ${width}: they are not a pair (llama.cpp would refuse to load them)`;
  if (!llamaBinary()) return `llama-server was not found. ${llamaSearchNote()}`;
  return secondaryPortRefusal(AUDIO_PORT, "audio model");
}

/** Whether the setup's encoder can make speech, by its own header (`clip.has_gen_audio_encoder`, what llama-server's
 *  /tts needs): false when it cannot or is not chosen, so a reply's read-aloud button is not drawn for nothing. */
export function audioCanSpeak(d: AudioOpts = audioDraft()): boolean {
  const e = d.encoder ? audioModelPath(d.encoder) : null;
  return !!e && !("error" in e) && ggufInfoCached(e.abs)?.speechOut === true;
}

/** Why the setup cannot read replies aloud, in the words speak() refuses with, or null when it can: AUD's status sends
 *  it so the page's greyed VOICE and "Read replies aloud" say the server's own reason. */
export function audioSpeakWhy(d: AudioOpts = audioDraft()): string | null {
  return audioCanSpeak(d) ? null : CANNOT_SPEAK(d);
}

/** The setup Pump and Prop runs are offered the transcribe tool with, or null: the setup is not complete, or the
 *  operator unticked "Pump and Prop may transcribe". Read at each run's start. */
export function audioForModels(): AudioOpts | null {
  if (state().audio_off === true) return null;
  const d = audioDraft();
  return audioSetupProblem(d) ? null : d;
}

/** The setup Pump and Prop runs are offered the make_speech tool with, or null: the setup is not complete, its encoder
 *  cannot speak, or the operator unticked "Pump and Prop may make speech" (opt-out, stored as `speech_off: true`, as
 *  audio_off / images_off / videos_off are). Read at each run's start. */
export function audioSpeechForModels(): AudioOpts | null {
  if (state().speech_off === true) return null;
  const d = audioDraft();
  return audioSetupProblem(d) || !audioCanSpeak(d) ? null : d;
}

/* ---- what an audio file is ---- */

/** The format a name asks for, by its extension, or null. PURE. */
export function audioFormatOfName(rel: string): AudioFormat | null {
  const m = /\.(wav|mp3|flac)$/i.exec(String(rel ?? ""));
  return m ? m[1].toLowerCase() as AudioFormat : null;
}

/** Whether these first bytes (e.g. fileHead's 8 KB slice) are a WAV, FLAC or MP3 audio file, by their magic bytes. PURE. */
export function audioHeadKind(b: Uint8Array | null): AudioFormat | null {
  if (!b || b.length < 4) return null;
  const ascii = (at: number, n: number) => at + n <= b.length ? String.fromCharCode(...b.subarray(at, at + n)) : "";
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return "wav";
  if (b.length >= 8 && ascii(0, 4) === "fLaC" && (b[4] & 0x7f) === 0) return "flac";
  if (b.length >= 10 && ascii(0, 3) === "ID3") return "mp3";
  const limit = Math.min(b.length, 4096);
  for (let at = 0; at < limit; at++) {
    const f = mp3FrameAt(b, at);
    if (!f) continue;
    if (at + f.len + 4 <= b.length && !mp3FrameAt(b, at + f.len)) continue;
    return "mp3";
  }
  return null;
}

/** MPEG audio layer III: bitrates in kbit/s by version, sample rates by version. */
const MP3_BITRATES: Record<"1" | "2", number[]> = {
  "1": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** One MPEG layer III frame header at `at`: its length, sample rate and samples, or null. PURE. */
export function mp3FrameAt(b: Uint8Array, at: number): { len: number; rate: number; samples: number; kbps: number; mono: boolean; v1: boolean } | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[at + 1] >> 3) & 3, layer = (b[at + 1] >> 1) & 3;
  if (ver === 1 || layer !== 1) return null;                 // reserved version; layer III only
  const bi = (b[at + 2] >> 4) & 0xf, si = (b[at + 2] >> 2) & 3, pad = (b[at + 2] >> 1) & 1;
  if (bi === 0 || bi === 15 || si === 3) return null;        // free format, bad bitrate, reserved rate
  const v1 = ver === 3;
  const kbps = MP3_BITRATES[v1 ? "1" : "2"][bi], rate = MP3_RATES[ver][si];
  const samples = v1 ? 1152 : 576;
  const len = Math.floor((samples / 8) * kbps * 1000 / rate) + pad;
  return len >= 4 ? { len, rate, samples, kbps, mono: ((b[at + 3] >> 6) & 3) === 3, v1 } : null;
}

/** The bytes one WAV sample frame takes, by its format tag, channels and bits per sample (never its byte-rate field):
 *  PCM, float, A-law, mu-law and the extensible header take channels × whole bytes per sample; the two 4-bit ADPCMs
 *  take at least half a byte a channel, so a length from it is never under what the file decodes to; 0 for any other
 *  format, or a field out of range, and the length is then not read. PURE. */
export function wavFrameBytes(tag: number, channels: number, bits: number): number {
  if (!(channels >= 1 && channels <= 32)) return 0;
  if (tag === 1 || tag === 3 || tag === 6 || tag === 7 || tag === 0xfffe) return bits >= 8 && bits <= 64 && bits % 8 === 0 ? channels * bits / 8 : 0;
  if (tag === 2 || tag === 0x11) return channels / 2;
  return 0;
}

/** What audio these bytes are, by their own first bytes: a RIFF WAVE, a FLAC stream, or MPEG layer III (after an ID3
 *  tag, or two frames in a row), and how long it is in seconds by its own header; null when it is none of them or its
 *  length cannot be read. Bounded: nothing past the first 64 KiB is searched. PURE. */
export function audioInfo(b: Uint8Array): { format: AudioFormat; seconds: number } | null {
  const ascii = (at: number, n: number) => at + n <= b.length ? String.fromCharCode(...b.subarray(at, at + n)) : "";
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") {
    // The rate is the sample rate times one frame's bytes by the format fields: the byte-rate field is read by nothing
    // that decodes, so a file that misstated it was measured short and passed the minutes cap (review of PR #2).
    let off = 12, perSecond = 0;
    for (let i = 0; i < 64 && off + 8 <= b.length; i++) {
      const id = ascii(off, 4), size = dv.getUint32(off + 4, true);
      const body = off + 8;
      if (id === "fmt " && body + 16 <= b.length) {
        const rate = dv.getUint32(body + 4, true);
        const frame = wavFrameBytes(dv.getUint16(body, true), dv.getUint16(body + 2, true), dv.getUint16(body + 14, true));
        perSecond = rate >= 1 && rate <= 384000 ? rate * frame : 0;
      }
      if (id === "data") {
        if (!perSecond) return null;
        // A size the stream did not know (0xFFFFFFFF, or past the end) is what is there.
        const data = size === 0xffffffff || body + size > b.length ? b.length - body : size;
        return { format: "wav", seconds: data / perSecond };
      }
      off = body + size + (size & 1);
    }
    return null;
  }
  if (ascii(0, 4) === "fLaC") {
    // The first metadata block is STREAMINFO (type 0), 34 bytes.
    if (b.length < 8 + 18 || (b[4] & 0x7f) !== 0) return null;
    const s = 8;
    const rate = (b[s + 10] << 12) | (b[s + 11] << 4) | (b[s + 12] >> 4);
    const total = (b[s + 13] & 0x0f) * 2 ** 32 + b[s + 14] * 2 ** 24 + (b[s + 15] << 16) + (b[s + 16] << 8) + b[s + 17];
    return rate > 0 && total > 0 ? { format: "flac", seconds: total / rate } : null;
  }
  let start = 0;
  if (ascii(0, 3) === "ID3" && b.length >= 10) {
    start = 10 + (((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f)) + ((b[5] & 0x10) ? 10 : 0);
  }
  const limit = Math.min(b.length, start + 64 * 1024);
  for (let at = start; at < limit; at++) {
    const f = mp3FrameAt(b, at);
    if (!f) continue;
    // Not a tag's word: the next frame follows where this one says it ends (unless this one is the whole file).
    if (at + f.len + 4 <= b.length && !mp3FrameAt(b, at + f.len)) continue;
    // A Xing or Info frame counts the frames (VBR); VBRI says the same; otherwise the bitrate is the stream's.
    const side = f.v1 ? (f.mono ? 17 : 32) : (f.mono ? 9 : 17);
    const x = at + 4 + side;
    const tag = ascii(x, 4);
    if ((tag === "Xing" || tag === "Info") && x + 12 <= b.length && (dv.getUint32(x + 4) & 1)) {
      const frames = dv.getUint32(x + 8);
      if (frames > 0) return { format: "mp3", seconds: frames * f.samples / f.rate };
    }
    if (ascii(at + 36, 4) === "VBRI" && at + 36 + 18 <= b.length) {
      const frames = dv.getUint32(at + 36 + 14);
      if (frames > 0) return { format: "mp3", seconds: frames * f.samples / f.rate };
    }
    return { format: "mp3", seconds: (b.length - at) * 8 / (f.kbps * 1000) };
  }
  return null;
}

/** "4:05" for a length in seconds. PURE. */
export function audioClock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Why these bytes cannot be transcribed under a limit of `minutes`, or the format and length they are. PURE. */
export function audioRefusal(b: Uint8Array, minutes: number): { error: string } | { format: AudioFormat; seconds: number } {
  if (!b.length) return { error: "the audio is empty" };
  if (b.length > AUDIO_MAX_BYTES) return { error: `the audio is ${(b.length / 1048576).toFixed(1)} MB; ${AUDIO_MAX_BYTES / 1048576} MB is the most an audio file may be` };
  const info = audioInfo(b);
  if (!info) return { error: "this is not audio PROMPIT can read the length of: a WAV, FLAC or MP3 file is, by its own first bytes" };
  if (!(info.seconds > 0) || !Number.isFinite(info.seconds)) return { error: "the audio's own header says it holds no sound" };
  if (info.seconds > minutes * 60 + 0.5) return { error: `the audio is ${audioClock(info.seconds)} long; ${minutes} minute${minutes === 1 ? "" : "s"} is the most this may be (AUD in the engine settings)` };
  return info;
}

/** Where a file's transcript is written: beside it, its extension replaced, "talks/memo.mp3" -> "talks/memo.transcript.txt".
 *  PURE. */
export function transcriptRel(rel: string): string {
  return String(rel ?? "").replace(/\.(wav|mp3|flac)$/i, "") + ".transcript.txt";
}

/* ---- one request ---- */

/** The one request a transcript is asked with, PURE: the audio uploaded as the form's `file` (never a URL or a path:
 *  see the header), the operator's instruction as `prompt` only when there is one (else llama-server asks in the
 *  model's own words), the language's code unless "auto", temperature 0, and a cap on the answer. No
 *  response_format: llama-server copies every field into its chat request, where "json" is not one. Pinned by a test. */
export function audioTranscriptionForm(o: Pick<AudioOpts, "instruction" | "language" | "ctx">, bytes: Uint8Array<ArrayBuffer>, format: AudioFormat): FormData {
  const f = new FormData();
  f.append("file", new Blob([bytes], { type: format === "mp3" ? "audio/mpeg" : `audio/${format}` }), `audio.${format}`);
  if (o.instruction) f.append("prompt", o.instruction);
  if (audioLanguageName(o.language)) f.append("language", o.language);
  f.append("temperature", "0");
  f.append("max_tokens", String(Math.min(16384, Math.floor(o.ctx / 2))));
  return f;
}

/** Qwen3-ASR's answer starts with the language it heard, "language English<asr_text>" (QwenLM/Qwen3-ASR
 *  inference/utils.py, read 3 November 2026), which llama-server passes on: that tag is not the words. PURE. */
const ASR_LANGUAGE_TAG = /^language [^<\n]{0,40}\s*<asr_text>/i;

/** The words of an answer, cleaned: a string content only, line ends made \n, no control character but \n and \t, at
 *  most AUDIO_TEXT_MAX, trimmed; or null when there are none. PURE. */
export function transcriptOf(reply: unknown): string | null {
  // /v1/audio/transcriptions answers { text }; a chat answer's words are read too.
  const r = reply as { text?: unknown; choices?: { message?: { content?: unknown } }[] };
  const raw = typeof r?.text === "string" ? r.text : r?.choices?.[0]?.message?.content;
  if (typeof raw !== "string") return null;
  const c = raw.trimStart().replace(ASR_LANGUAGE_TAG, "");
  // deno-lint-ignore no-control-regex
  const t = c.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim().slice(0, AUDIO_TEXT_MAX).trim();
  return t || null;
}

/** A response's body as text, at most `max` bytes; past it the read is cancelled and null returned. */
async function readCapped(r: Response, max: number): Promise<string | null> {
  if (!r.body) return "";
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { await reader.cancel().catch(() => {}); return null; }
      parts.push(value);
    }
  } catch {
    return null;
  }
  const all = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { all.set(p, off); off += p.length; }
  return new TextDecoder().decode(all);
}

/** How long one transcript may take, by the audio's length: five minutes, and four times the audio on top. */
export function audioListenMs(seconds: number): number {
  return Math.min(90 * 60_000, 5 * 60_000 + Math.ceil(seconds * 4) * 1000);
}

/** The audio model's flags beyond the fixed ones: on the CPU, no device and the encoder kept off the card too. Only the
 *  flags this build lists. PURE but for the build's flag list. */
export function audioExtraArgs(o: Pick<AudioOpts, "cpu">, has: (f: string) => boolean = (f) => llama.flags.has(f)): string[] {
  if (!o.cpu) return [];
  return [...(has("--device") ? ["--device", "none"] : []), ...(has("--no-mmproj-offload") ? ["--no-mmproj-offload"] : [])];
}

/* ---- the audio model, kept loaded ----
 *
 * Loading the model was most of the wait for a short recording (the operator, 29 October 2026: "a bit slow with
 * noticeable delay"), so it stays loaded for AUD's KEEP LOADED minutes after its last use, as the decision and embedding
 * models do, and the next recording or reply starts at once. 0 minutes unloads it after each use, as before. It is
 * started again when the model, the encoder, where it runs, its context, its threads or llama-server changed. STOP ALL,
 * the idle clock and a changed setup unload it; PROMPIT's exit kills it with the other secondaries. Loading, using and
 * unloading all take a turn in the one queue below, so nothing starts on the port while the last one is stopping. */

let engine: Secondary | null = null;
/** What the loaded engine was started with, so a changed setup starts it again. */
let engineKey = "";
let engineModel = "";
/** The engine's own life: aborted (and replaced) when it is unloaded, which ends a load in flight too. A caller's stop
 *  ends a load, never an engine already loaded. */
let engineLife = new AbortController();
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let lastUsed = 0;

/** The model loaded now, by name, or null. */
export function audioLoaded(): string | null { return engine && engine.alive() ? engineModel : null; }

/** Steam Deck part 4: the port the audio model is on now (8084 when it fell back), else its first choice, 8081. */
export function audioPortInUse(): number { return engine && engine.alive() ? engine.port : AUDIO_PORT; }

function engineKeyOf(o: Pick<AudioOpts, "cpu" | "ctx" | "threads">, model: string, encoder: string): string {
  return JSON.stringify([model, encoder, o.cpu, o.ctx, o.threads, llamaBinary()]);
}

function clearIdle(): void {
  if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; }
}

/** The idle unload, `minutes` after the last use. Off at 0. */
function armIdle(minutes: number): void {
  clearIdle();
  if (!engine || minutes <= 0) return;
  const ms = minutes * 60_000;
  const t = setTimeout(() => {
    idleTimer = null;
    unloadInTurn(`unused for ${minutes} minute${minutes === 1 ? "" : "s"}`, () => Date.now() - lastUsed >= ms).catch(() => {});
  }, ms);
  // A timer must not keep PROMPIT alive, or hold a test open.
  try { Deno.unrefTimer(t as unknown as number); } catch { /* not a Deno timer */ }
  idleTimer = t;
}

/** Unload now, inside a turn already held. True when one was loaded. Never rejects. */
async function unloadNow(why: string): Promise<boolean> {
  clearIdle();
  const was = engine;
  engine = null; engineKey = ""; engineModel = "";
  engineLife.abort();
  engineLife = new AbortController();
  if (!was) return false;
  try { await was.stop(); } catch { /* stop never rejects; held anyway */ }
  broadcast({ event: "LLAMA_LOG", src: "audio", severity: "info", is_error: false, payload: `audio: unloaded (${why})` });
  broadcastAudio();
  return true;
}

/** Unload in a turn of its own, once the use ahead of it ends; `still` asked then (the idle clock's: not used since). */
function unloadInTurn(why: string, still: () => boolean = () => true): Promise<boolean> {
  return takeTurn(new AbortController().signal).then(async (release) => {
    try { return release && still() ? await unloadNow(why) : false; } finally { release?.(); }
  });
}

/** STOP ALL's and a changed setup's: unloaded once what is being made now has ended. Never rejects. */
export function stopAudioEngine(why: string): Promise<boolean> {
  clearIdle();
  return unloadInTurn(why).catch(() => false);
}

/** AUD's settings saved: a setup that no longer fits the loaded engine unloads it now (its memory back at once), and
 *  the idle clock takes the new minutes. */
export function audioSetupSaved(o: AudioOpts): void {
  if (!engine) return;
  const m = audioModelPath(o.model), e = audioModelPath(o.encoder);
  const fits = !("error" in m) && !("error" in e) && engineKeyOf(o, m.abs, e.abs) === engineKey;
  if (!fits) { stopAudioEngine("the AUD setup changed").catch(() => {}); return; }
  if (o.idleMinutes <= 0) { stopAudioEngine("KEEP LOADED is 0").catch(() => {}); return; }
  if (!audioJob) armIdle(o.idleMinutes);
}

/** Steam Deck part 4: which fixed port the audio model starts on. 8081 when it is free; 8084 only when another program
 *  holds 8081 and 8084 may be used and is free. Otherwise 8081, so the refusal the start gives for a held port stands.
 *  `fallbackRefusal` is secondaryPortRefusal's for 8084 (not on the launch line, PROMPIT's own port, ENGINE PORT). Pure. */
export function pickAudioPort(mainHeld: boolean, fallbackHeld: boolean, fallbackRefusal: string | null): number {
  return mainHeld && fallbackRefusal === null && !fallbackHeld ? AUDIO_FALLBACK_PORT : AUDIO_PORT;
}

/** Whether another program holds a loopback port now: it cannot be bound. */
function portHeld(port: number): boolean {
  try { Deno.listen({ hostname: HOST, port }).close(); return false; } catch { return true; }
}

/** The engine for this setup: the loaded one when it fits, else started (an old one unloaded first). Inside a turn. */
async function useEngine(o: AudioOpts, model: string, encoder: string, signal: AbortSignal, start?: typeof startSecondaryEngine): Promise<{ ok: true; engine: Secondary } | { ok: false; error: string }> {
  clearIdle();
  const key = engineKeyOf(o, model, encoder);
  if (engine && engine.alive() && engineKey === key) return { ok: true, engine };
  if (engine) await unloadNow(engineKey === key ? "it had stopped" : "the AUD setup changed");
  // The build's flags read before the CPU's are chosen from them: the first use after a start would otherwise be
  // launched without --device none, the probe not having run yet.
  await probeLlamaFlags();
  const life = engineLife;
  // The caller's stop ends the load; once loaded, only the engine's own life does.
  const load = new AbortController();
  const onStop = () => load.abort();
  signal.addEventListener("abort", onStop, { once: true });
  try {
    // Steam Deck part 4: 8084 only when 8081 is held; the fallback is asked only then.
    const mainHeld = portHeld(AUDIO_PORT);
    const port = mainHeld ? pickAudioPort(true, portHeld(AUDIO_FALLBACK_PORT), secondaryPortRefusal(AUDIO_FALLBACK_PORT, "audio model")) : AUDIO_PORT;
    const started = await (start ?? startSecondaryEngine)({
      label: "audio model", port, model, mmproj: encoder,
      ctx: o.ctx, ngl: o.cpu ? 0 : 99, threads: o.threads, extraArgs: audioExtraArgs(o),
      signal: AbortSignal.any([life.signal, load.signal]),
      onLine: (line) => broadcast({ event: "LLAMA_LOG", src: "audio", severity: "info", is_error: false, payload: `audio: ${line}` }),
    });
    if (!started.ok) return started;
    if (signal.aborted || life.signal.aborted) {
      await started.engine.stop();
      return { ok: false, error: "stopped while the audio model was loading" };
    }
    engine = started.engine; engineKey = key; engineModel = o.model;
    return { ok: true, engine: started.engine };
  } finally {
    signal.removeEventListener("abort", onStop);
  }
}

/* ---- the job: one at a time ---- */

export interface AudioJob {
  who: string;
  what: string;
  started: number;
  seconds: number;
  stage: "loading" | "listening" | "speaking";
  controller: AbortController;
  /** A speech file's progress: the piece being spoken now (from 1) and how many there are. Absent for anything else. */
  piece?: number;
  pieces?: number;
}

export let audioJob: AudioJob | null = null;
let audioQueue: Promise<void> = Promise.resolve();

/** What AUD in the engine settings and the status frame show. */
export function audioStatus(): Record<string, unknown> | null {
  const j = audioJob;
  return j ? { who: j.who, what: j.what, started: j.started, seconds: j.seconds, stage: j.stage, ...(j.pieces ? { piece: j.piece ?? 0, pieces: j.pieces } : {}) } : null;
}

function broadcastAudio(): void { broadcast({ event: "AUDIO_STATUS", payload: audioStatus(), loaded: audioLoaded() }); }

/** STOP ALL's: what is being made now is stopped, and the audio model unloaded after it. "use" when something was being
 *  made, "loaded" when the model was only loaded, null when neither. One still waiting its turn is stopped by its own
 *  caller's signal, which STOP ALL reaches as well. */
export function stopAudioJob(): "use" | "loaded" | null {
  const j = audioJob, was = j ? "use" : engine ? "loaded" : null;
  if (j) { try { j.controller.abort(); } catch { /* already gone */ } }
  stopAudioEngine("STOP ALL").catch(() => {});
  return was;
}

/** Wait for the job ahead to let go, or for `signal`: true when it is this one's turn. Never rejects. */
function awaitTurn(prior: Promise<void>, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) { resolve(false); return; }
    const onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    prior.then(() => { signal.removeEventListener("abort", onAbort); resolve(true); });
  });
}

/** A place in the queue: its release once it is this one's turn, or null when `signal` came first (its place then
 *  passes on when the one ahead lets go). Never rejects. */
async function takeTurn(signal: AbortSignal): Promise<(() => void) | null> {
  const prior = audioQueue;
  let release: () => void = () => {};
  audioQueue = new Promise<void>((r) => { release = r; });
  if (await awaitTurn(prior, signal)) return release;
  prior.then(release);
  return null;
}

/** What a caller hands transcribe and speak beside their input. */
export interface AudioDeps {
  signal: AbortSignal;
  /** A line for the run's step log or the Shell pane. */
  say?: (line: string) => void;
  /** The server, started: the tests' stand-in. startSecondaryEngine when absent. */
  start?: typeof startSecondaryEngine;
}

/** One use of the audio model, in its turn: the job shown, the engine loaded or reused, `work` done with it, and the
 *  idle clock started (or the model unloaded, at KEEP LOADED 0). `noun` names what is made, for a stop's words. */
async function inTurn<T>(o: AudioOpts, files: { model: string; encoder: string }, job: Pick<AudioJob, "who" | "what" | "seconds">, noun: string,
  deps: AudioDeps, work: (eng: Secondary, signal: AbortSignal, j: AudioJob) => Promise<T>, failed: (error: string) => T): Promise<T> {
  if (audioJob) deps.say?.(`● waiting for ${audioJob.what}`);
  const release = await takeTurn(deps.signal);
  if (!release) return failed(`stopped before ${noun} was made`);
  const controller = new AbortController();
  const onStop = () => controller.abort();
  deps.signal.addEventListener("abort", onStop, { once: true });
  const j: AudioJob = { ...job, started: Date.now(), stage: engine && engine.alive() ? "listening" : "loading", controller };
  audioJob = j;
  broadcastAudio();
  try {
    const eng = await useEngine(o, files.model, files.encoder, controller.signal, deps.start);
    if (!eng.ok) return failed(eng.error);
    return await work(eng.engine, controller.signal, j);
  } catch (err) {
    return failed(redactSecrets(err instanceof Error ? err.message : String(err)));
  } finally {
    deps.signal.removeEventListener("abort", onStop);
    lastUsed = Date.now();
    if (o.idleMinutes <= 0) await unloadNow("KEEP LOADED is 0");
    else armIdle(o.idleMinutes);
    audioJob = null;
    broadcastAudio();
    release();
  }
}

export type Transcript = { ok: true; text: string; seconds: number; ms: number } | { ok: false; error: string };

/** What a caller hands transcribe beside the bytes. */
export interface TranscribeDeps extends AudioDeps {
  /** The longest the audio may be, in minutes: the setting's for a file, AUDIO_MIC_MINUTES for the microphone. */
  minutes: number;
}

/**
 * Transcribe audio bytes with the AUD setup. Every transcript comes through here: a file from the page, Pump's and
 * Prop's transcribe tool, and the microphone. In order: the setup, the bytes (format, size, length), one at a time, the
 * audio model loaded (or the loaded one used), one request. Nothing is written here.
 */
export async function transcribe(o: AudioOpts, bytes: Uint8Array, what: string, who: string, deps: TranscribeDeps): Promise<Transcript> {
  const fail = (error: string): Transcript => ({ ok: false, error });
  const problem = audioSetupProblem(o);
  if (problem) return fail(`the audio model is not set up: ${problem}`);
  const judged = audioRefusal(bytes, deps.minutes);
  if ("error" in judged) return fail(judged.error);
  const m = audioModelPath(o.model), e = audioModelPath(o.encoder);
  if ("error" in m) return fail(m.error);
  if ("error" in e) return fail(e.error);
  const t0 = Date.now();
  return await inTurn(o, { model: m.abs, encoder: e.abs }, { who, what, seconds: judged.seconds }, "the transcript", deps, async (eng, signal, job) => {
    deps.say?.(`● transcribing ${what} (${audioClock(judged.seconds)}) with ${o.model}${o.cpu ? " on the CPU" : ""}`);
    job.stage = "listening"; broadcastAudio();
    // The form sets its own content-type, with its boundary.
    const body = audioTranscriptionForm(o, new Uint8Array(bytes), judged.format);
    let r: Response;
    try {
      r = await fetch(eng.base + "/v1/audio/transcriptions", {
        method: "POST", body,
        headers: eng.headers(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(audioListenMs(judged.seconds))]),
      });
    } catch (err) {
      if (signal.aborted) return fail("stopped while the audio was being transcribed");
      const tail = eng.tail();
      return fail(`the audio model did not answer: ${redactSecrets(err instanceof Error ? err.message : String(err))}${tail.length ? " (" + tail.slice(-2).join(" | ") + ")" : ""}`);
    }
    const text = await readCapped(r, AUDIO_REPLY_MAX);
    if (text === null) return fail(signal.aborted ? "stopped while the audio was being transcribed" : `the audio model's answer was over ${AUDIO_REPLY_MAX / 1048576} MB, so it was not read`);
    if (!r.ok) {
      let msg = "";
      try { msg = String((JSON.parse(text) as { error?: { message?: unknown } })?.error?.message ?? ""); } catch { msg = text; }
      return fail(`the audio model refused the audio (HTTP ${r.status}): ${redactSecrets(msg).slice(0, 300) || "no reason given"}`);
    }
    let reply: unknown;
    try { reply = JSON.parse(text); } catch { return fail("the audio model's answer was not JSON"); }
    const words = transcriptOf(reply);
    if (!words) return fail("the audio model heard no words (silence, or not speech)");
    return { ok: true, text: words, seconds: judged.seconds, ms: Date.now() - t0 };
  }, fail);
}

/* ---- a reply read aloud ---- */

/** The most one piece of speech may be, in characters: the page sends a reply a sentence or a few at a time. */
export const AUDIO_SPEAK_CHARS = 600;
/** The frames one piece may take at most: LFM3-Audio's are 80 ms each (tools/tts/README.md), so 60 s. */
export const AUDIO_SPEAK_FRAMES = 750;
/** What is read of the spoken audio at most: 60 s of 24 kHz float WAV is 5.8 MB. */
export const AUDIO_SPEAK_MAX_BYTES = 16 * 1024 * 1024;
/** How long one piece may take to make. */
export const AUDIO_SPEAK_MS = 3 * 60_000;

/** The words to speak, cleaned: a string only, every control character and run of space one space, trimmed; null when
 *  empty or over AUDIO_SPEAK_CHARS (refused, not cut: the page sends pieces). PURE. */
export function speakText(raw: unknown): string | null {
  const s = speakClean(raw);
  return s && s.length <= AUDIO_SPEAK_CHARS ? s : null;
}

/** speakText's rules without its length: a string only, every control character and run of space one space, trimmed;
 *  "" for anything else. Speech files clean a whole text file with it before it is split into pieces. PURE. */
export function speakClean(raw: unknown): string {
  if (typeof raw !== "string") return "";
  // deno-lint-ignore no-control-regex
  return raw.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

/** The one request body speech is asked with, PURE: the words, the voice, the language unless "auto" (the model's own
 *  then), a whole WAV (never streamed), and a cap on its length. Pinned by a test. */
export function speakRequestBody(o: Pick<AudioOpts, "voice" | "language">, text: string): Record<string, unknown> {
  return {
    input: text,
    voice: o.voice,
    ...(audioLanguageName(o.language) ? { lang: o.language } : {}),
    response_format: "wav",
    stream: false,
    n_predict: AUDIO_SPEAK_FRAMES,
  };
}

/** Whether these bytes are a RIFF WAVE file, by their own first bytes. PURE. */
export function isWav(b: Uint8Array): boolean {
  return b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WAVE";
}

export type Speech = { ok: true; wav: Uint8Array<ArrayBuffer>; ms: number } | { ok: false; error: string };

/** A response's body as bytes, at most `max`; null past it (the read is cancelled there). */
async function readBytesCapped(r: Response, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!r.body) return new Uint8Array(0);
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { await reader.cancel().catch(() => {}); return null; }
      parts.push(value);
    }
  } catch {
    return null;
  }
  const all = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { all.set(p, off); off += p.length; }
  return all;
}

/**
 * Speak a piece of text with the AUD setup's model, through llama-server's /tts (b11977: LFM3-Audio speaks with the
 * same model and encoder that listen). The words are a reply the operator is reading; they go to this local model only,
 * and nothing is kept: not the words, not the audio. One at a time with transcripts, in the same queue.
 */
/** Why a setup cannot read a reply aloud. */
const CANNOT_SPEAK = (o: Pick<AudioOpts, "model" | "encoder">) => `${o.model} with ${o.encoder} cannot speak: the encoder file holds no speech decoder (its header does not say clip.has_gen_audio_encoder). LFM3-Audio's and LFM3-Omni's encoders converted with their audio tokenizer can (llama.cpp tools/tts/README.md). LiquidAI's LFM3-Audio encoders (LiquidAI/LFM3-Audio-2B-GGUF) can speak.`;

export async function speak(o: AudioOpts, raw: unknown, deps: AudioDeps): Promise<Speech> {
  const fail = (error: string): Speech => ({ ok: false, error });
  const text = speakText(raw);
  if (!text) return fail(`nothing to read aloud, or more than ${AUDIO_SPEAK_CHARS} characters at once`);
  const problem = audioSetupProblem(o);
  if (problem) return fail(`the audio model is not set up: ${problem}`);
  // Said before anything loads: the encoder's own header says whether it can make speech.
  if (!audioCanSpeak(o)) return fail(CANNOT_SPEAK(o));
  const m = audioModelPath(o.model), e = audioModelPath(o.encoder);
  if ("error" in m) return fail(m.error);
  if ("error" in e) return fail(e.error);
  const t0 = Date.now();
  return await inTurn(o, { model: m.abs, encoder: e.abs }, { who: "the page", what: "a reply read aloud", seconds: 0 }, "the speech", deps, async (eng, signal, job) => {
    job.stage = "speaking"; broadcastAudio();
    const r = await ttsPiece(eng, o, text, signal, "the reply was being read aloud");
    return r.ok ? { ok: true, wav: r.wav, ms: Date.now() - t0 } : r;
  }, fail);
}

/** One piece of speech from the loaded audio model's /tts: the request speakRequestBody builds, its answer capped at
 *  AUDIO_SPEAK_MAX_BYTES and AUDIO_SPEAK_MS, and a WAV by its own first bytes, or why not. `doing` names what a stop
 *  stopped ("stopped while <doing>"). Read aloud and speech files both ask through here. */
async function ttsPiece(eng: Secondary, o: AudioOpts, text: string, signal: AbortSignal, doing: string): Promise<{ ok: true; wav: Uint8Array<ArrayBuffer> } | { ok: false; error: string }> {
  const fail = (error: string) => ({ ok: false as const, error });
  let r: Response;
  try {
    r = await fetch(eng.base + "/tts", {
      method: "POST", body: JSON.stringify(speakRequestBody(o, text)),
      headers: { ...eng.headers(), "content-type": "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(AUDIO_SPEAK_MS)]),
    });
  } catch (err) {
    if (signal.aborted) return fail(`stopped while ${doing}`);
    return fail(`the audio model did not answer: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
  }
  const bytes = await readBytesCapped(r, AUDIO_SPEAK_MAX_BYTES);
  if (bytes === null) return fail(signal.aborted ? `stopped while ${doing}` : `the spoken audio was over ${AUDIO_SPEAK_MAX_BYTES / 1048576} MB, so it was not read`);
  if (!r.ok) {
    const said = new TextDecoder().decode(bytes.subarray(0, 4096));
    let msg = "";
    try { msg = String((JSON.parse(said) as { error?: { message?: unknown } })?.error?.message ?? ""); } catch { msg = said; }
    // llama-server's own words when the encoder file holds no speech decoder (server-context.cpp, b11977).
    if (/does not support audio generation/i.test(msg)) return fail(CANNOT_SPEAK(o));
    if (r.status === 404) return fail("this llama-server has no /tts, so it cannot read aloud; llama.cpp b11945 or newer can");
    return fail(`the audio model refused to speak (HTTP ${r.status}): ${redactSecrets(msg).slice(0, 300) || "no reason given"}`);
  }
  if (!isWav(bytes)) return fail("the audio model's answer was not a WAV file");
  return { ok: true, wav: bytes };
}

/* ---- a file's transcript ---- */

/** What a caller hands transcribeFile. */
export interface TranscribeFileDeps extends Omit<TranscribeDeps, "minutes"> {
  /** The mode's own refusals for writing `rel`, counted the way that mode counts them; `bytes` 0 before the transcript
   *  exists, its size after. Null: it may be written. */
  refuse: (rel: string, bytes: number) => string | null;
  /** The mode's own refusals for reading the audio (a run's fences and canaries), or null. */
  readRefuse?: (rel: string) => string | null;
  /** Write over a transcript already there: the page's ask, never a model's. */
  overwrite?: boolean;
}

/** `boundary` on a failure: a path guard refused it (outside the root, a name no model may write) and the caller
 *  charges it to containment as a write's would be. */
export type FileTranscript =
  | { ok: true; rel: string; out: string; chars: number; seconds: number; ms: number; text: string }
  | { ok: false; rel: string; error: string; boundary?: boolean };

/**
 * Transcribe an audio file in a project and write the transcript beside it ("memo.mp3" -> "memo.transcript.txt").
 * Every file transcript comes through here: the page's TRANSCRIBE and the transcribe tool. The audio is read through
 * safeTarget, under the caller's read refusals and the sensitive-file list; the transcript is written by the sandboxed
 * worker, under the caller's write refusals asked before and after. A transcript already there is not written over
 * unless the page asked.
 */
export async function transcribeFile(root: string, rel: string, o: AudioOpts, who: string, deps: TranscribeFileDeps): Promise<FileTranscript> {
  const name = String(rel ?? "").trim();
  const fail = (error: string, boundary = false): FileTranscript => ({ ok: false, rel: name, error, ...(boundary ? { boundary: true } : {}) });
  if (!audioFormatOfName(name)) return fail(`${name || "(no name)"} is not an audio file name: a .wav, .mp3 or .flac file is transcribed`);
  {
    // The caller's own refusal charges itself (a run's fences count as that run counts them); the sensitive list is a
    // path guard, charged by the caller as `boundary`.
    const own = deps.readRefuse?.(name);
    if (own) return fail(own);
    const why = sensitiveReadReason(name);
    if (why) return fail(why, true);
  }
  const abs = safeTarget(root, name);
  if (!abs) return fail(pathRefusalReason(root, name), true);
  const st = statSafe(abs);
  if (!st || !st.isFile) return fail(`${name} is not in the project`);
  if (st.size > AUDIO_MAX_BYTES) return fail(`${name} is ${(st.size / 1048576).toFixed(1)} MB; ${AUDIO_MAX_BYTES / 1048576} MB is the most an audio file may be`);
  const out = transcriptRel(name);
  {
    const why = writeRefusedReason(out) ?? rulesFileRefusal(out) ?? (safeTarget(root, out) ? null : pathRefusalReason(root, out));
    if (why) return fail(why, true);
  }
  const early = deps.refuse(out, 0);
  if (early) return fail(early);
  const outAbs = safeTarget(root, out)!;
  if (!deps.overwrite && statSafe(outAbs)) return fail(`${out} is already there: read it, or delete it to transcribe ${name} again`);
  let bytes: Uint8Array;
  try { bytes = Deno.readFileSync(abs); } catch (e) { return fail(`${name} could not be read: ${redactSecrets(String(e))}`); }
  const t = await transcribe(o, bytes, name, who, { signal: deps.signal, minutes: o.fileMinutes, say: deps.say, start: deps.start });
  if (!t.ok) return fail(t.error);
  const content = t.text + "\n";
  const size = new TextEncoder().encode(content).length;
  const late = deps.refuse(out, size);
  if (late) return fail(late);
  const written = await sandboxWrite(root, [{ rel: out, content }], SANDBOX_MAX_FILE_BYTES, deps.signal);
  const w = written[0];
  if (!w || !w.ok) return { ok: false, rel: name, error: w?.error ?? "the sandboxed writer did not write the transcript", ...(w?.boundary ? { boundary: true } : {}) };
  return { ok: true, rel: name, out, chars: t.text.length, seconds: t.seconds, ms: t.ms, text: t.text };
}

/* ---- a speech file: a text file spoken into a WAV beside it ----
 * The operator's SPEAK on an open .txt or .md, and Pump's and Prop's make_speech / speak tool (opt-out once a speaking
 * encoder is set up: "Pump and Prop may make speech"). The text is read through safeTarget under the caller's read refusals and the sensitive-file
 * list, cleaned as a reply read aloud is (speakClean), cut into pieces at sentence ends, and each piece spoken by the
 * local audio model's /tts, one at a time in AUD's queue. The pieces must be WAVs of one format; their sound is joined
 * into ONE WAV in a folder of PROMPIT's own outside every project, and the sandboxed worker copies it in beside the text
 * under a name of its own and renames it into place (sandboxPlaceMedia), so a stop or a failure leaves no partial .wav.
 * The words go to the local model only and are never logged. */

/** The longest text a speech file is made from, in characters after cleaning. */
export const AUDIO_SPEECH_CHARS = 12_000;
/** What is read of the text file at most, before cleaning: whitespace and markup aside, far over AUDIO_SPEECH_CHARS. */
export const AUDIO_SPEECH_FILE_BYTES = 256 * 1024;
/** The largest speech file written, joined. Its length is held to AUDIO_FILE_MINUTES.max as well. */
export const AUDIO_SPEECH_MAX_BYTES = 200 * 1024 * 1024;
/** The folder a speech file is joined in before the worker copies it in: beside PROMPIT, never in a project, emptied as
 *  each one ends (covered by .gitignore's .prompit_* rule). */
export const SPEECH_SCRATCH_DIR = joinPath(SCRIPT_DIR, ".prompit_speech");

/** The names a speech file is made from, by their extension. PURE. */
export function speechSourceOfName(rel: string): boolean {
  return /\.(txt|md)$/i.test(String(rel ?? ""));
}

/** Where a text file's speech is written: beside it, its extension replaced, "notes/script.md" -> "notes/script.wav". PURE. */
export function speechRel(rel: string): string {
  return String(rel ?? "").replace(/\.(txt|md)$/i, "") + ".wav";
}

/** Cleaned text (speakClean's) in pieces of at most `max` characters, cut at sentence ends (a mark, then a space): as many
 *  whole sentences in a piece as fit. A sentence over `max` is cut at its last space within it, or at `max` when it has
 *  none (never inside a surrogate pair). Never an empty piece; joined with one space, pieces cut at spaces are the text
 *  again. The page's sayPieces splits the same way. PURE. */
export function speechPieces(text: string, max = AUDIO_SPEAK_CHARS): string[] {
  const out: string[] = [];
  let cur = "";
  const push = () => { if (cur) out.push(cur); cur = ""; };
  const bits = String(text ?? "").split(/([.!?\u2026\u3002\uff01\uff1f])\s+/);
  for (let i = 0; i < bits.length; i += 2) {
    let part = (bits[i] + (bits[i + 1] ?? "")).trim();
    while (part.length > max) {
      let cut = part.lastIndexOf(" ", max);
      let skip = 1;
      if (cut <= 0) {
        cut = max; skip = 0;
        const c = part.charCodeAt(cut - 1);
        if (c >= 0xd800 && c <= 0xdbff) cut--;
      }
      push();
      out.push(part.slice(0, cut));
      part = part.slice(cut + skip).trim();
    }
    if (!part) continue;
    if (cur && cur.length + 1 + part.length > max) push();
    cur = cur ? cur + " " + part : part;
  }
  push();
  return out;
}

/** A WAV's format chunk and sound, by its own chunks: the format's body as written (16 bytes or more), its tag,
 *  channels, rate and bits, the bytes one frame takes (wavFrameBytes), and where the sound is. Null when it is not a WAV
 *  PROMPIT can join: no fmt or data chunk, a frame of no whole number of bytes, a rate out of range. Bounded to 64
 *  chunks. A data size the stream did not know (0, 0xFFFFFFFF, or past the end) is what is there. PURE. */
export function wavParts(b: Uint8Array): { fmt: Uint8Array; tag: number; channels: number; rate: number; bits: number; frame: number; data: Uint8Array } | null {
  if (!isWav(b)) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ascii = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  let off = 12;
  let fmt: Uint8Array | null = null;
  for (let i = 0; i < 64 && off + 8 <= b.length; i++) {
    const id = ascii(off), size = dv.getUint32(off + 4, true), body = off + 8;
    if (id === "fmt ") {
      if (size < 16 || body + size > b.length) return null;
      fmt = b.slice(body, body + size);
    } else if (id === "data") {
      if (!fmt) return null;
      const f = new DataView(fmt.buffer, fmt.byteOffset, fmt.byteLength);
      const tag = f.getUint16(0, true), channels = f.getUint16(2, true), rate = f.getUint32(4, true), bits = f.getUint16(14, true);
      const frame = wavFrameBytes(tag, channels, bits);
      if (!Number.isInteger(frame) || frame < 1 || !(rate >= 1 && rate <= 384000)) return null;
      const len = size === 0 || size === 0xffffffff || body + size > b.length ? b.length - body : size;
      return { fmt, tag, channels, rate, bits, frame, data: b.subarray(body, body + len - (len % frame)) };
    }
    off = body + size + (size & 1);
  }
  return null;
}

/** A standard 16-byte PCM fmt chunk body (format tag 1, 16-bit signed little-endian). PURE. */
export function pcm16Fmt(channels: number, rate: number): Uint8Array<ArrayBuffer> {
  const fmt = new Uint8Array(16);
  const dv = new DataView(fmt.buffer);
  const blockAlign = channels * 2;
  dv.setUint16(0, 1, true);
  dv.setUint16(2, channels, true);
  dv.setUint32(4, rate, true);
  dv.setUint32(8, rate * blockAlign, true);
  dv.setUint16(12, blockAlign, true);
  dv.setUint16(14, 16, true);
  return fmt;
}

/** Convert 32-bit IEEE float PCM bytes (little-endian) to clamped 16-bit signed PCM bytes so saved WAVs play everywhere
 *  (Windows Media Player, video editors, browsers) without needing a fact chunk or float-WAV support. PURE. */
export function float32ToPcm16(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const samples = Math.floor(data.length / 4);
  const out = new Uint8Array(samples * 2);
  const src = new DataView(data.buffer, data.byteOffset, samples * 4);
  const dst = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) {
    const f = src.getFloat32(i * 4, true);
    const clamped = Number.isFinite(f) ? Math.max(-1, Math.min(1, f)) : 0;
    const s = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    dst.setInt16(i * 2, Math.max(-32768, Math.min(32767, s)), true);
  }
  return out;
}

/** wavParts with 32-bit IEEE float normalized to standard 16-bit PCM. PURE. */
export function normalizeWavParts(b: Uint8Array): ReturnType<typeof wavParts> {
  const p = wavParts(b);
  if (!p) return null;
  // Speech-wav-strict (7 December 2026): 16-bit PCM in a longer fmt block (18 bytes, or WAVE_FORMAT_EXTENSIBLE with PCM
  // inside) is the same sound, so its header is written as the plain 16-byte one: every speech file PROMPIT makes from
  // 16-bit PCM is then the plain layout a speech file must have to be sent (prompit_outfiles.ts plainWav).
  const pcmInside = p.tag === 1 || (p.tag === 0xfffe && p.fmt.length >= 26 && p.fmt[24] === 1 && p.fmt[25] === 0);
  if (pcmInside && p.bits === 16 && (p.tag !== 1 || p.fmt.length !== 16)) return { ...p, fmt: pcm16Fmt(p.channels, p.rate), tag: 1, frame: p.channels * 2 };
  if (p.tag === 3 && p.bits === 32) {
    return {
      fmt: pcm16Fmt(p.channels, p.rate),
      tag: 1,
      channels: p.channels,
      rate: p.rate,
      bits: 16,
      frame: p.channels * 2,
      data: float32ToPcm16(p.data),
    };
  }
  return p;
}

/** A WAV header for one fmt chunk (as written) and `dataBytes` of sound: RIFF, WAVE, fmt, data, each size right and an
 *  odd fmt padded. The sound follows it, and a pad byte after an odd length. PURE. */
export function wavHeader(fmt: Uint8Array, dataBytes: number): Uint8Array<ArrayBuffer> {
  const fpad = fmt.length & 1;
  const head = new Uint8Array(12 + 8 + fmt.length + fpad + 8);
  const dv = new DataView(head.buffer);
  const put = (at: number, s: string) => { for (let i = 0; i < 4; i++) head[at + i] = s.charCodeAt(i); };
  put(0, "RIFF");
  dv.setUint32(4, 4 + 8 + fmt.length + fpad + 8 + dataBytes + (dataBytes & 1), true);
  put(8, "WAVE");
  put(12, "fmt ");
  dv.setUint32(16, fmt.length, true);
  head.set(fmt, 20);
  const d = 20 + fmt.length + fpad;
  put(d, "data");
  dv.setUint32(d + 4, dataBytes, true);
  return head;
}

/** Pieces of speech joined into one WAV as they come: each must be a WAV (normalizeWavParts, converting 32-bit float to
 *  16-bit PCM) of the first one's format (tag, channels, rate, bits), and the whole is held to `maxBytes` and `maxSeconds`.
 *  Each piece's sound goes to `sink`; the header for what was added is `header()`. `add` says why a piece is refused, or
 *  null. Speech files and their tests join through this one. */
export class WavJoiner {
  private first: NonNullable<ReturnType<typeof wavParts>> | null = null;
  dataBytes = 0;
  constructor(private sink: (data: Uint8Array) => void, private maxBytes = AUDIO_SPEECH_MAX_BYTES, private maxSeconds = AUDIO_FILE_MINUTES.max * 60) {}
  get seconds(): number { return this.first ? this.dataBytes / (this.first.rate * this.first.frame) : 0; }
  get fmt(): Uint8Array | null { return this.first ? this.first.fmt : null; }
  add(piece: Uint8Array): string | null {
    const p = normalizeWavParts(piece);
    if (!p) return "a piece of the speech was not a WAV PROMPIT can join (no format or sound chunk, or a format of no whole bytes per frame)";
    const f = this.first;
    if (f && (p.tag !== f.tag || p.channels !== f.channels || p.rate !== f.rate || p.bits !== f.bits)) {
      return `a piece of the speech came back in another format (${p.channels} channel(s), ${p.rate} Hz, ${p.bits} bits, format ${p.tag}; the first was ${f.channels}, ${f.rate} Hz, ${f.bits} bits, format ${f.tag}), so they cannot be joined`;
    }
    const first = f ?? p;
    const bytes = this.dataBytes + p.data.length;
    const total = wavHeader(first.fmt, bytes).length + bytes + (bytes & 1);
    if (total > this.maxBytes) return `the speech would be over ${(this.maxBytes / 1048576).toFixed(0)} MB, the most a speech file may be: split the text into parts`;
    if (bytes / (first.rate * first.frame) > this.maxSeconds + 0.5) return `the speech would be over ${Math.round(this.maxSeconds / 60)} minutes, the most a speech file may be: split the text into parts`;
    this.first = first;
    this.dataBytes = bytes;
    this.sink(p.data);
    return null;
  }
  header(): Uint8Array<ArrayBuffer> | null { return this.first ? wavHeader(this.first.fmt, this.dataBytes) : null; }
}

/** WAV pieces joined into one WAV in memory, or why not: WavJoiner's rules. PURE. */
export function joinWavs(pieces: Uint8Array[], maxBytes = AUDIO_SPEECH_MAX_BYTES, maxSeconds = AUDIO_FILE_MINUTES.max * 60): { ok: true; wav: Uint8Array<ArrayBuffer>; seconds: number } | { ok: false; error: string } {
  const parts: Uint8Array[] = [];
  const j = new WavJoiner((d) => parts.push(d), maxBytes, maxSeconds);
  for (const p of pieces) { const why = j.add(p); if (why) return { ok: false, error: why }; }
  const head = j.header();
  if (!head || j.dataBytes === 0) return { ok: false, error: "no speech was made" };
  const wav = new Uint8Array(head.length + j.dataBytes + (j.dataBytes & 1));
  wav.set(head, 0);
  let off = head.length;
  for (const d of parts) { wav.set(d, off); off += d.length; }
  return { ok: true, wav, seconds: j.seconds };
}

/** A request to make one speech .wav file: either direct inline `text`, or a `.txt`/`.md` script in the project (`from`,
 *  or legacy `rel` naming the `.txt`/`.md` file itself), with optional allowlisted `voice` and `language` overrides. */
export interface SpeechAsk {
  rel: string;
  text?: string;
  from?: string | null;
  voice?: string | null;
  language?: string | null;
}

/** Validate an optional per-call voice override ("female" | "male"). PURE. */
export function speechVoiceOverride(raw: string | null | undefined, dflt: AudioOpts["voice"]): AudioOpts["voice"] | { error: string } {
  if (raw === undefined || raw === null || !raw.trim()) return dflt;
  const v = raw.trim().toLowerCase();
  if (v === "female" || v === "male") return v;
  return { error: `voice "${raw.trim().slice(0, 40)}" is not supported: choose female or male` };
}

/** Validate an optional per-call language override ("auto" or an AUDIO_LANGUAGES code/name). PURE. */
export function speechLanguageOverride(raw: string | null | undefined, dflt: string): string | { error: string } {
  if (raw === undefined || raw === null || !raw.trim()) return dflt;
  const s = raw.trim().toLowerCase();
  if (s === "auto") return "auto";
  for (const [code, name] of AUDIO_LANGUAGES) if (s === code || s === name.toLowerCase()) return code;
  return { error: `language "${raw.trim().slice(0, 40)}" is not supported: use auto or one of ${AUDIO_LANGUAGES.map(([c]) => c).join(", ")}` };
}

/** What a caller hands speakFile / makeSpeech. */
export interface SpeakFileDeps extends AudioDeps {
  /** The mode's own refusals for writing `rel`, counted the way that mode counts them; `bytes` 0 before the speech
   *  exists, its size after. Null: it may be written. */
  refuse: (rel: string, bytes: number) => string | null;
  /** The mode's own refusals for reading a source text file (a run's fences and canaries), or null. */
  readRefuse?: (rel: string) => string | null;
  /** Write over a speech file already there: the page's ask, never a model's. */
  overwrite?: boolean;
  /** The folder the speech is joined in: SPEECH_SCRATCH_DIR, or the tests' own. */
  scratch?: string;
}

/** `boundary` on a failure: a path guard refused it, and the caller charges it to containment as a write's would be. */
export type FileSpeech =
  | { ok: true; rel: string; out: string; chars: number; pieces: number; seconds: number; bytes: number; ms: number; voice?: string }
  | { ok: false; rel: string; error: string; boundary?: boolean };

/**
 * Make one speech .wav file in a project, either from direct inline text (like makeImage / makeVideo) or from a .txt/.md
 * script in the project (`from`, or legacy `rel` naming the .txt/.md file). All path guards, read/write fences, caps,
 * 16-bit PCM normalization and the sandboxed writer (sandboxPlaceMedia, kind "wav") are enforced here.
 */
export async function makeSpeech(root: string, ask: SpeechAsk, o: AudioOpts, who: string, deps: SpeakFileDeps): Promise<FileSpeech> {
  const relIn = String(ask.rel ?? "").trim();
  const fromIn = typeof ask.from === "string" ? ask.from.trim() : "";
  const textIn = typeof ask.text === "string" ? ask.text : "";
  const legacyFile = !textIn.trim() && !fromIn && speechSourceOfName(relIn);
  const srcRel = legacyFile ? relIn : fromIn ? fromIn : null;
  const out = legacyFile ? speechRel(relIn) : relIn;
  const label = srcRel ?? out;
  const fail = (error: string, boundary = false): FileSpeech => ({ ok: false, rel: label, error, ...(boundary ? { boundary: true } : {}) });

  if (srcRel && textIn.trim()) return fail("give either text to speak or a from: file, not both");
  if (!legacyFile && !/\.wav$/i.test(out)) return fail(`${out || "(no name)"} must end in .wav`);
  if (srcRel && !speechSourceOfName(srcRel)) return fail(`${srcRel || "(no name)"} is not a text file name: a .txt or .md file is spoken`);

  const voice = speechVoiceOverride(ask.voice, o.voice);
  if (typeof voice === "object") return fail(voice.error);
  const language = speechLanguageOverride(ask.language, o.language);
  if (typeof language === "object") return fail(language.error);
  const effOpts: AudioOpts = { ...o, voice, language };

  let srcAbs: string | null = null;
  if (srcRel) {
    const own = deps.readRefuse?.(srcRel);
    if (own) return fail(own);
    const why = sensitiveReadReason(srcRel);
    if (why) return fail(why, true);
    srcAbs = safeTarget(root, srcRel);
    if (!srcAbs) return fail(pathRefusalReason(root, srcRel), true);
    const st = statSafe(srcAbs);
    if (!st || !st.isFile) return fail(`${srcRel} is not in the project`);
    if (st.size > AUDIO_SPEECH_FILE_BYTES) return fail(`${srcRel} is ${Math.ceil(st.size / 1024)} KB; a speech file is made from at most ${AUDIO_SPEECH_CHARS.toLocaleString("en-US")} characters: split the text into parts`);
  }

  {
    const why = writeRefusedReason(out) ?? rulesFileRefusal(out) ?? (safeTarget(root, out) ? null : pathRefusalReason(root, out));
    if (why) return fail(why, true);
  }
  const early = deps.refuse(out, 0);
  if (early) return fail(early);
  const there = () => !!statSafe(safeTarget(root, out) ?? "");
  if (!deps.overwrite && there()) return fail(`${out} is already there: delete it to make it again`);

  let raw: string;
  if (srcRel && srcAbs) {
    try {
      const bytes = Deno.readFileSync(srcAbs);
      if (bytes.length > AUDIO_SPEECH_FILE_BYTES) return fail(`${srcRel} grew past ${AUDIO_SPEECH_FILE_BYTES / 1024} KB while it was read: split the text into parts`);
      if (bytes.includes(0)) return fail(`${srcRel} is not a text file: it holds a NUL byte`);
      raw = new TextDecoder().decode(bytes);
    } catch (e) { return fail(`${srcRel} could not be read: ${redactSecrets(String(e))}`); }
  } else {
    raw = textIn;
  }

  const text = speakClean(raw);
  if (!text) return fail(srcRel ? `${srcRel} holds no words to speak` : `${out} has no words to speak`);
  if (text.length > AUDIO_SPEECH_CHARS) return fail(`${label} is ${text.length.toLocaleString("en-US")} characters; a speech file is made from at most ${AUDIO_SPEECH_CHARS.toLocaleString("en-US")}: split the text into parts`);

  const problem = audioSetupProblem(effOpts);
  if (problem) return fail(`the audio model is not set up: ${problem}`);
  const cannot = audioSpeakWhy(effOpts);
  if (cannot) return fail(cannot);
  const m = audioModelPath(effOpts.model), e = audioModelPath(effOpts.encoder);
  if ("error" in m) return fail(m.error);
  if ("error" in e) return fail(e.error);

  const pieces = speechPieces(text);
  const scratch = deps.scratch ?? SPEECH_SCRATCH_DIR;
  if (scratch.includes(",")) return fail("PROMPIT's folder has a comma in its path, which cannot be put on the sandbox's list; move PROMPIT to a path without one");
  const t0 = Date.now();
  const dir = joinPath(scratch, `job-${t0}-${crypto.randomUUID().slice(0, 8)}`);
  const wavPath = joinPath(dir, "out.wav");
  let file: Deno.FsFile | null = null;
  try {
    Deno.mkdirSync(dir, { recursive: true });
    file = Deno.openSync(wavPath, { write: true, createNew: true });
    const f = file;
    const joiner = new WavJoiner((d) => { let off = 0; while (off < d.length) off += f.writeSync(d.subarray(off)); });
    const made = await inTurn(effOpts, { model: m.abs, encoder: e.abs }, { who, what: label, seconds: 0 }, "the speech", deps, async (eng, signal, job): Promise<string | null> => {
      deps.say?.(`● speaking ${label} (${text.length} characters, ${pieces.length} piece${pieces.length === 1 ? "" : "s"}, ${effOpts.voice} voice) with ${effOpts.model}${effOpts.cpu ? " on the CPU" : ""}`);
      job.stage = "speaking"; job.pieces = pieces.length;
      for (let i = 0; i < pieces.length; i++) {
        if (signal.aborted) return "stopped while the text was being spoken";
        job.piece = i + 1; broadcastAudio();
        const r = await ttsPiece(eng, effOpts, pieces[i], signal, "the text was being spoken");
        if (!r.ok) return pieces.length > 1 ? `piece ${i + 1} of ${pieces.length}: ${r.error}` : r.error;
        if (i === 0) {
          // The header goes first, at its normalized length (its sizes are set at the end): the format is known only now.
          const p = normalizeWavParts(r.wav);
          if (p) { const h = wavHeader(p.fmt, 0); let off = 0; while (off < h.length) off += f.writeSync(h.subarray(off)); }
        }
        const why = joiner.add(r.wav);
        if (why) return why;
      }
      return null;
    }, (error) => error);
    if (made !== null) return fail(made);
    const head = joiner.header();
    if (!head || joiner.dataBytes === 0) return fail("no speech was made (the audio model returned empty audio)");
    if (joiner.dataBytes & 1) file.writeSync(new Uint8Array(1));
    file.seekSync(0, Deno.SeekMode.Start);
    { let off = 0; while (off < head.length) off += file.writeSync(head.subarray(off)); }
    file.close(); file = null;
    const size = statSafe(wavPath)?.size ?? 0;
    const late = deps.refuse(out, size);
    if (late) return fail(late);
    // A model never writes over: one made meanwhile is refused here too.
    if (!deps.overwrite && there()) return fail(`${out} is already there: delete it to make it again`);
    if (deps.signal.aborted) return fail("stopped before the speech was written");
    const w = await sandboxPlaceMedia(root, out, wavPath, AUDIO_SPEECH_MAX_BYTES, deps.signal, "wav");
    if (!w.ok) return { ok: false, rel: label, error: w.error ?? "the sandboxed writer did not write the speech", ...(w.boundary ? { boundary: true } : {}) };
    return { ok: true, rel: label, out, chars: text.length, pieces: pieces.length, seconds: joiner.seconds, bytes: w.bytes ?? size, ms: Date.now() - t0, voice: effOpts.voice };
  } catch (err) {
    return fail(redactSecrets(err instanceof Error ? err.message : String(err)));
  } finally {
    try { file?.close(); } catch { /* closed */ }
    try { Deno.removeSync(dir, { recursive: true }); } catch { /* never made, or gone */ }
  }
}

/**
 * Speak a text file in a project into a WAV beside it ("script.md" -> "script.wav"). Used by the page's SPEAK button and
 * legacy file-only speak requests; delegates through makeSpeech.
 */
export async function speakFile(root: string, rel: string, o: AudioOpts, who: string, deps: SpeakFileDeps): Promise<FileSpeech> {
  const name = String(rel ?? "").trim();
  if (!speechSourceOfName(name)) return { ok: false, rel: name, error: `${name || "(no name)"} is not a text file name: a .txt or .md file is spoken` };
  return await makeSpeech(root, { rel: name }, o, who, deps);
}
