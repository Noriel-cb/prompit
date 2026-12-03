// prompit_gguf.ts
// The GGUF header reader: bounded, read-only, cached by file identity.
//
// Moved out of prompit_server.ts byte-for-byte (v11.57). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { statSafe } from "./prompit_core.ts";

/* ------------------------------ GGUF headers ------------------------------
 *
 * Just enough of the GGUF container format to answer one question per model:
 * roughly how big is this thing, in layers and bytes, BEFORE any engine loads
 * it. Read from the file's own header — no dependency, no engine.
 *
 * The parser is deliberately paranoid: these files are large, sometimes
 * downloaded from strangers, and a header is attacker-shaped input. Every
 * count is capped, every read is bounded, and any surprise returns null
 * rather than throwing — "no verdict" is always an acceptable answer.
 */
export interface GgufInfo {
  version: number;
  arch: string | null;
  blockCount: number | null;   // transformer layers
  ctxTrain: number | null;     // context the model was trained with
  /* The four numbers the KV cache is sized from. Every one of them is
     optional: a model that does not declare them gets no fitted context
     rather than a guessed one. */
  headCountKv: number | null;  // KV heads (GQA: fewer than the query heads)
  headCount: number | null;    // query heads, only to derive head_dim
  keyLength: number | null;    // head_dim for K, when stated outright
  valueLength: number | null;  // head_dim for V, when stated outright
  embeddingLength: number | null;
  /* v12.7: what the file IS, and what a vision encoder hands the model. Every
     encoder llama.cpp's converter writes says general.type "mmproj" (and has
     the "clip" architecture), whatever the file is called; its
     clip.vision.projection_dim is the width llama.cpp requires to equal the
     text model's embedding_length ("mismatch between text model (n_embd = …)
     and mmproj (n_embd = …)"). */
  type: string | null;
  projectionDim: number | null;
  /* v12.66: `<arch>.nextn_predict_layers`, the model's own multi-token-prediction (MTP)
     layers, which llama.cpp's `--spec-type draft-mtp` drafts with. A model that carries
     one says 1 (Qwen3.8 27B MTP: 1 of its 65 blocks); an MTP HEAD FILE, a separate
     drafter for another model, is nothing but such layers (Gemma 4's "assistant": 4 of
     4). Null when the header does not say. */
  nextnLayers: number | null;
  /* v12.73: the header names a tokenizer (`tokenizer.ggml.model`). Every model llama.cpp can chat with carries one, as
     do its MTP heads and embedding models; a diffusion model (qwen_image21: three keys) and a vision encoder do not.
     Measured on the operator's ten files, 26 October 2026. */
  tokenizer: boolean;
  /* AUD: what an mmproj says it encodes. llama.cpp's converter writes `clip.has_audio_encoder` and
     `clip.has_vision_encoder` (tools/mtmd/clip-impl.h, KEY_HAS_AUDIO_ENC; read 29 October 2026), and an audio encoder's
     `clip.audio.projection_dim` is the width the text model must take, as the vision one is. Optional, so a header built
     by hand without them reads as before: absent is "the header does not say". */
  audioEncoder?: boolean;
  visionEncoderSaid?: boolean | null;
  audioProjectionDim?: number | null;
  /* AUD families: the audio projector's name (`clip.projector_type`, else `clip.audio.projector_type` for a file with
     more than one: clip.cpp's own order, read 3 November 2026), which tells a speech model's voice-copying encoder
     (qwen3tts_spkenc, pockettts_spkenc) and a live-only one (voxtral_rt) from one that transcribes; and
     `clip.has_gen_audio_encoder`, a file that can make speech, which is what llama-server's `/tts` needs. Optional:
     absent is "the header does not say". */
  audioProjector?: string | null;
  speechOut?: boolean;
  /* v12.76: `<arch>.decision.type`, the head a decision model answers questions with ("lfm3-d1-omni", "kev", "laya", ...),
     which llama.cpp's converter writes for every decision model and llama-server reads to serve /v1/systemone (llama.cpp
     common_get_decision_type, read 29 October 2026). Null when the header does not say: a chat model. */
  decisionType: string | null;
  /* DCN families: how many answer labels `<arch>.decision.labels` holds (an array of strings; h2o-lightning reads one per
     option, so it can answer no more options than it has labels: llama.cpp tools/server/server-decision.cpp, read
     3 November 2026). Optional; null or absent when the header carries none. */
  decisionLabels?: number | null;
  /* DCN families: `<arch>.attention.causal`, false for a model that reads its prompt both ways. llama-server reads such
     a decision in ONE batch (server-context.cpp can_split, read 3 November 2026). Optional; null or absent when the header
     does not say. */
  causalAttn?: boolean | null;
  /* EMB: `<arch>.pooling_type`, which llama.cpp's converter writes for a model that makes embeddings (llama.h:
     0 none, 1 mean, 2 cls, 3 last, 4 rank, a reranker's; gguf-py constants.py, read 29 October 2026). A chat model has
     none. Optional, so a header built by hand without it reads as before: absent is "the header does not say". */
  poolingType?: number | null;
  /* EMB families: `<arch>.embedding_length_out`, the width a model with dense layers after its pooling answers with
     (EmbeddingGemma 2: 512 inside, 768 out; llama.cpp conversion/gemma.py, read 3 November 2026), and the names the
     converter writes (`general.name`, `general.basename`; gguf-py metadata.py), which tell one family on a shared
     architecture from another (bert is BGE, E5 and mxbai alike). A name is one line of at most 128 characters, or null.
     Optional: absent is "the header does not say". */
  embeddingLengthOut?: number | null;
  name?: string | null;
  basename?: string | null;
  /* Step 5: the sampling the model's maker recommends, `general.sampling.*`, which llama.cpp's converter copies from the
     model's generation_config.json (gguf-py metadata.py; llama-server takes them as its own defaults, common.cpp
     common_init_sampler_from_model; both read 1 November 2026). Only the four PROMPIT has dials or a use for, each kept
     only in its sane range. Optional; null or absent when the file carries none. */
  sampling?: ModelSampling | null;
  /* DFlash: `<arch>.target_layers`, the main model's layers a DFlash drafter reads from (NVIDIA-Nemotron-3.5-Bolt-E4B's
     drafter: [6, 12, 18, 24, 36], read off the file on a Steam Deck, 8 November 2026). Kept only as whole
     numbers of at most DFLASH_MAX_TARGET_LAYERS entries; anything else is null, never guessed at. Optional: absent is
     "the header does not say". */
  targetLayers?: number[] | null;
  /* v12.115: `<arch>.expert_count`, how many experts each MoE layer routes among (Gemma 4 26B-A4B: 128; Qwen3.6-35B-A3B:
     256). Absent when the header does not say, as a dense model's does not (Gemma 4 E4B, 12B). Whole and positive only. */
  expertCount?: number;
  /* DFlash review (the operator's card, 8 November 2026): for a `dflash` header only, whether its tensor list holds DSpark's Markov
     head (`markov_w1.weight`), the one thing llama.cpp tells DSpark from DFlash by (common_speculative_types_from_gguf,
     b11945 and b11977). Absent when the list was not read whole: no verdict. */
  markovHead?: boolean;
  /* v12.115: for a header that says it has fewer MTP layers than blocks, whether its tensor list holds ONLY those last
     blocks: an MTP head cut out of a model, its header the whole model's. Measured on a test VM, 16 November
     2026: unsloth's Qwen3.8-Flash-Next-MTP-Q4_K_M.gguf says 49 blocks and 1 MTP layer and holds blk.48 alone (34
     tensors), and Qwen3.8-27B-mtp-Q4_0.gguf says 65 and 1 and holds blk.64 alone (18), while Qwen3.8-27B-UD-Q4_K_M
     says the same 65 and 1 and holds blk.0 to blk.64. True only on evidence: at least one blk.N read and none below the
     MTP layers. Absent when not asked (no MTP key, or every block an MTP layer), or when no block was read (shard 1 of
     a split model holds no tensors) or the list could not be read whole: no verdict, and the header's count stands. */
  nextnOnly?: boolean;
}

/** DFlash: the most `<arch>.target_layers` entries kept; a longer list is read past and kept as null. */
export const DFLASH_MAX_TARGET_LAYERS = 1024;

/** Step 5: a model file's recommended sampling (GgufInfo.sampling). Every field optional: a file may carry some only. */
export interface ModelSampling { temperature?: number; top_k?: number; top_p?: number; min_p?: number }

/** Step 5: the `general.sampling.*` keys PROMPIT reads, the field each fills, and its sane range. */
const SAMPLING_KEYS: Record<string, [keyof ModelSampling, number, number]> = {
  "general.sampling.temp": ["temperature", 0, 2],
  "general.sampling.top_k": ["top_k", 0, 200],
  "general.sampling.top_p": ["top_p", 0, 1],
  "general.sampling.min_p": ["min_p", 0, 1],
};

/** Is this header an MTP head file (v12.66): a drafter for another model, every block of
 *  it a prediction layer? Read from the header only; a header that does not say how many
 *  blocks it has is neither a head nor a model with a layer of its own. v12.115: or a head
 *  cut out of a model, whose header keeps the model's block count and whose tensor list
 *  holds only the MTP layers (GgufInfo.nextnOnly); the file's name never decides it. */
export function isMtpHead(info: GgufInfo): boolean {
  const n = info.nextnLayers ?? 0;
  return n > 0 && info.blockCount !== null && (n >= info.blockCount || info.nextnOnly === true);
}

/** Does this header carry an MTP layer of its own (v12.66), as a model to load, not a head? */
export function hasOwnMtp(info: GgufInfo): boolean {
  const n = info.nextnLayers ?? 0;
  return n > 0 && info.blockCount !== null && n < info.blockCount && info.nextnOnly !== true;
}

/** v12.115: a header's layers before its MTP layers: its block count, less its MTP layers when it is a head cut out of a
 *  model or a model with its own (Qwen3.8-27B says 65 blocks and 1 MTP layer: 64; Flash-Next's shard 1 says 48 and
 *  none: 48; its head says 49 and 1: 48). Null when the header does not say. PURE. */
function trunkLayers(info: GgufInfo): number | null {
  if (info.blockCount === null) return null;
  const n = info.nextnLayers ?? 0;
  return n > 0 && n < info.blockCount ? info.blockCount - n : info.blockCount;
}

/** v12.115: does this MTP head go with this model? A head cut out of a model (nextnOnly) goes only with a model of its
 *  own architecture with as many layers before its MTP layers (trunkLayers: Flash-Next's head 48, Flash-Next 48), since
 *  it reads that model's last hidden state. A head that is all MTP layers (Gemma 4's assistant) says nothing about its
 *  model's size, so it is passed as before. Null when either header is missing or does not say: no verdict, and the
 *  engine decides in its own words. PURE. */
export function mtpHeadFits(head: GgufInfo | null, main: GgufInfo | null): boolean | null {
  if (!head || !isMtpHead(head)) return false;
  if (head.nextnOnly !== true) return true;
  const h = trunkLayers(head), m = main ? trunkLayers(main) : null;
  if (!main || h === null || m === null || !head.arch || !main.arch) return null;
  return head.arch === main.arch && h === m;
}

/** v12.115: why a head cut out of a model does not go with this one, in words for the log and the page. PURE. */
export function mtpHeadMisfit(file: string, head: GgufInfo, main: GgufInfo): string {
  return `${file} is the MTP head of a '${head.arch}' model of ${trunkLayers(head)} layers, and this model is a '${main.arch}' model of ${trunkLayers(main)} layers`;
}

/** DFlash: is this header a DFlash drafter, by its own `general.architecture` ("dflash"), never by the file's name? It
 *  drafts for one main model through llama.cpp's `--spec-type draft-dflash`; it is neither a model to chat with nor an
 *  MTP head. A header that could not be read is not one. A DSpark drafter has the same architecture plus a Markov head,
 *  and a `dflash` header whose tensor list was not read is not known either way: neither is one, so each is passed as
 *  any draft file always was, and llama.cpp picks its type from the file itself (the operator's card, 8 November 2026). */
export function isDflashDrafter(info: GgufInfo | null): boolean {
  return !!info && info.arch === "dflash" && info.markovHead === false;
}

/** v12.76: is this header a decision model (DCN in the engine settings)? Its own `<arch>.decision.type`, nothing else:
 *  the file's name never decides it. A header that could not be read is not one. */
export function isDecisionModel(info: GgufInfo | null): boolean {
  return !!info && !!info.decisionType;
}

/** Is this header a vision encoder (an mmproj), by what the file says? */
export function isVisionEncoder(info: GgufInfo): boolean {
  return info.type === "mmproj" || info.arch === "clip";
}

/** AUD: is this header an audio encoder, an mmproj that says `clip.has_audio_encoder` (LFM3-Audio's, Qwen2-Audio's,
 *  Voxtral's; an omni encoder says it has vision too)? */
export function isAudioEncoder(info: GgufInfo | null): boolean {
  return !!info && isVisionEncoder(info) && info.audioEncoder === true;
}

/** AUD families: the encoders that say `clip.has_audio_encoder` and do not transcribe: a speech model's voice-copying
 *  encoder, which llama.cpp's converters flag as an audio encoder too (conversion/qwen3tts.py, pockettts.py, read
 *  3 November 2026; zonos3.py, voxcpm.py, drama3.py (Drama-3 and Fish S2), chatterbox.py, read in b12611 29 November
 *  2026). */
export const AUDIO_VOICE_ENCODERS = [
  "qwen3tts_spkenc", "pockettts_spkenc", "zonos3_spkenc", "voxcpm2_spkenc", "fish_s2_spkenc", "chatterbox_spkenc",
] as const;
/** AUD families: encoders llama-server runs only on its live endpoint, /v1/realtime (tools/server/README.md: Voxtral
 *  Realtime has no chat), which AUD does not use. */
export const AUDIO_LIVE_ONLY_ENCODERS = ["voxtral_rt"] as const;

/** AUD families: an audio encoder that copies a voice for a speech model and transcribes nothing. */
export function isVoiceEncoder(info: GgufInfo | null): boolean {
  return isAudioEncoder(info) && (AUDIO_VOICE_ENCODERS as readonly string[]).includes(info!.audioProjector ?? "");
}

/** AUD: an encoder that hears and does not see: it says it has an audio encoder and says it has no vision one (or says
 *  nothing about vision). Not offered to the text model as its vision file, where llama.cpp would load it as one. */
export function isAudioOnlyEncoder(info: GgufInfo | null): boolean {
  return isAudioEncoder(info) && info!.visionEncoderSaid !== true;
}

/** EMB: the pooling values that make one vector of a text (mean, cls, last). 0 (one per token) and 4 (a reranker's score)
 *  are not an embedding model's for search. */
export const EMBED_POOLINGS: Record<number, "mean" | "cls" | "last"> = { 1: "mean", 2: "cls", 3: "last" };

/** EMB: is this header an embedding model's: it says it pools to one vector (EMBED_POOLINGS) and is a model, not an
 *  encoder? Such a model makes no text: llama-server runs it with --embedding only, so the text model's list leaves it
 *  out and the EMB picker offers it. */
export function isEmbeddingModel(info: GgufInfo | null): boolean {
  return !!info && !isVisionEncoder(info) && info.poolingType !== undefined && info.poolingType !== null && info.poolingType in EMBED_POOLINGS;
}

/** v12.73: a header that was read and names neither a tokenizer nor a layer count, and is not a vision encoder: a
 *  diffusion model such as Qwen-Image (three keys), which llama-server cannot load ("unknown model architecture:
 *  'qwen_image21'", the Windows VM, 26 October 2026). Both absent, so a text model missing one of them is never taken
 *  for one. A header that could not be read is NOT this: no verdict keeps the file where it was. */
export function isImageModel(info: GgufInfo | null): boolean {
  return !!info && !info.tokenizer && info.blockCount === null && !isVisionEncoder(info);
}

export const GGUF_MAGIC = 0x46554747;         // "GGUF" little-endian

export const GGUF_MAX_KV = 2048;              // a real model has dozens

export const GGUF_MAX_STR = 65536;            // keys are short; values can be paths

export const GGUF_MAX_ARRAY = 10_000_000;     // tokenizer vocabularies are ~150k

/** Fixed byte width per GGUF scalar type id; strings/arrays handled apart. */
export const GGUF_TYPE_SIZE: Record<number, number> = {
  0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8,
};

/** v12.75 (review g2 E12): the most of a file the header reader will take, stated (the safetensors reader's cap is the same
 *  16 MiB). A real header is a few MB (a 262k-token vocabulary is about 6); one that runs past this gets no verdict, and
 *  readGgufHeader says that is why. */
export const GGUF_MAX_HEADER = 16 * 1024 * 1024;

/** Optimization wave 1: the header is read through a window of this many bytes over the file's absolute offsets, not
 *  into a GGUF_MAX_HEADER buffer per file. Big enough for the longest string the reader keeps (GGUF_MAX_STR) and its
 *  8-byte length together, so every read the parser makes fits in one window. */
export const GGUF_WINDOW = 128 * 1024;

/** The one decoder for the strings the reader keeps (keys, names, types). A string it skips is never decoded. */
const GGUF_DECODER = new TextDecoder();

/** What reading a header found: the verdict (null = none), and whether none is because the header ran past
 *  GGUF_MAX_HEADER, as opposed to a file that is not a GGUF, is cut short, or cannot be read. The video fix map (F13):
 *  `tensorTypes`, only when asked for, is how many tensors carry each ggml type id (8 Q8_0, 12 Q4_K, 30 BF16; ggml.h),
 *  read from the tensor list after the keys; null when that list could not be read whole inside GGUF_MAX_HEADER. */
export interface GgufRead { info: GgufInfo | null; pastCap: boolean; tensorTypes?: GgufTensors | null }

/** What a tensor list holds (the video fix map, F13 and F6): its count, each ggml type id's count, and how many names
 *  sit under `model.layers.`, a text encoder's layers (measured on both of sd-cli's own Gemma 4 encoders: 664 of 681). */
export interface GgufTensors { tensors: number; byType: Record<number, number>; textLayers: number }

/** The most tensors a tensor list is read for; a real model has a few thousand at most. */
export const GGUF_MAX_TENSORS = 200_000;

export function readGgufInfo(path: string): GgufInfo | null {
  return readGgufHeader(path).info;
}

export function readGgufHeader(path: string, opts: { tensorTypes?: boolean } = {}): GgufRead {
  let f: Deno.FsFile | null = null;
  let pastCap = false;
  const none = (): GgufRead => ({ info: null, pastCap });
  try {
    f = Deno.openSync(path, { read: true });
    // v12.75 (review g2 E12): the header is read as far as the parser needs it, up to GGUF_MAX_HEADER, and a file that
    // arrives in pieces (a share, a pipe) is asked again until it has given what was asked or ends.
    // Optimization wave 1: through a GGUF_WINDOW window at absolute file offsets (`off`), not a 16 MiB buffer per file.
    // A skip moves `off` past bytes it never reads, and still proves they are there: past the end of the file is cut
    // short (no verdict), and past GGUF_MAX_HEADER sets pastCap, exactly as when every byte was read into the buffer.
    const CAP = GGUF_MAX_HEADER;
    const size = f.statSync().size;
    const win = new Uint8Array(GGUF_WINDOW);
    const dv = new DataView(win.buffer);
    let winAt = 0, winLen = 0;              // the window holds the file's bytes [winAt, winAt + winLen)
    let off = 0;
    // Bytes [off, off + n) exist inside the cap: past the cap is not the same as cut short (the header itself asked for
    // more than the cap allows), and both are no verdict.
    const bound = (n: number) => {
      if (off + n > CAP) { pastCap = true; throw new Error("short"); }
      if (off + n > size) throw new Error("short");
    };
    // Bytes [off, off + n) in the window, n <= GGUF_WINDOW; the index of `off` in it is returned.
    const need = (n: number): number => {
      if (off >= winAt && off + n <= winAt + winLen) return off - winAt;
      bound(n);
      f!.seekSync(off, Deno.SeekMode.Start);
      winAt = off; winLen = 0;
      const upTo = Math.min(GGUF_WINDOW, CAP - off);
      while (winLen < upTo) {
        const r = f!.readSync(win.subarray(winLen, upTo));
        if (r === null || r === 0) break;
        winLen += r;
      }
      if (n > winLen) throw new Error("short");    // the file ended before its stated size
      return 0;
    };
    const skip = (n: number) => { bound(n); off += n; };
    const u32 = () => { const i = need(4); const v = dv.getUint32(i, true); off += 4; return v; };
    const u64 = () => { const i = need(8); const v = dv.getBigUint64(i, true); off += 8; return Number(v); };
    const strLen = (cap: number) => {
      const len = u64();
      if (len < 0 || len > cap) throw new Error("string too long");
      return len;
    };
    const str = (cap = GGUF_MAX_STR) => {
      const len = strLen(cap);
      const i = need(len);
      const out = GGUF_DECODER.decode(win.subarray(i, i + len));
      off += len;
      return out;
    };
    // A string read past: its length, capped as str() caps it, and never decoded.
    const skipStr = (cap = GGUF_MAX_STR) => { skip(strLen(cap)); };
    if (u32() !== GGUF_MAGIC) return none();
    const version = u32();
    // v1 used 32-bit counts and is long gone; refusing it beats misparsing it.
    if (version < 2 || version > 3) return none();
    const nTensors = u64();                  // tensor count: read only for tensorTypes
    const nKv = u64();
    if (nKv < 0 || nKv > GGUF_MAX_KV) return none();

    let arch: string | null = null;
    let blockCount: number | null = null;
    let ctxTrain: number | null = null;
    let headCountKv: number | null = null;
    let headCount: number | null = null;
    let keyLength: number | null = null;
    let valueLength: number | null = null;
    let embeddingLength: number | null = null;
    let type: string | null = null;
    let projectionDim: number | null = null;
    let nextnLayers: number | null = null;
    let tokenizer = false;
    let audioEncoder = false;
    let visionEncoderSaid: boolean | null = null;
    let audioProjectionDim: number | null = null;
    let projType: string | null = null, audioProjType: string | null = null;
    let speechOut = false;
    let decisionType: string | null = null;
    let decisionLabels: number | null = null;
    let causalAttn: boolean | null = null;
    let poolingType: number | null = null;
    let embeddingLengthOut: number | null = null;
    let name: string | null = null;
    let basename: string | null = null;
    let targetLayers: number[] | null = null;
    let expertCount: number | null = null;
    // A name as kept: one line, no control character, at most 128 characters; anything else is no name.
    // deno-lint-ignore no-control-regex
    const plainName = (v: string): string | null => { const t = v.trim(); return t && t.length <= 128 && !/[\x00-\x1f\x7f]/.test(t) ? t : null; };
    const sampling: ModelSampling = {};
    /* The architecture's OWN key: `<arch>.<suffix>`, one level down. A model
       that carries its vision tower inside (qwen35moe.vision.block_count = 27,
       qwen35moe.vision.embedding_length = 1152, after the model's 40 and 2048)
       was read as the tower, because a bare suffix match let the last one win
       (v12.7, measured on the operator's qwen3.6-35b-a3b.gguf). general.architecture
       comes first in every file the converter writes; before it is seen, any
       one-level key is taken, as before. */
    const own = (key: string, suffix: string): boolean => {
      const dot = key.indexOf(".");
      return dot > 0 && key.slice(dot + 1) === suffix && (arch === null || key.slice(0, dot) === arch);
    };
    const scalar = (t: number): number | string | boolean => {
      switch (t) {
        case 0: { const i = need(1); off++; return dv.getUint8(i); }
        case 1: { const i = need(1); off++; return dv.getInt8(i); }
        case 2: { const i = need(2); off += 2; return dv.getUint16(i, true); }
        case 3: { const i = need(2); off += 2; return dv.getInt16(i, true); }
        case 4: { const i = need(4); off += 4; return dv.getUint32(i, true); }
        case 5: { const i = need(4); off += 4; return dv.getInt32(i, true); }
        case 6: { const i = need(4); off += 4; return dv.getFloat32(i, true); }
        case 7: { const i = need(1); off++; return dv.getUint8(i) !== 0; }
        case 8: return str();
        case 10: case 11: return u64();
        case 12: { const i = need(8); off += 8; return dv.getFloat64(i, true); }
        default: throw new Error("unknown type " + t);
      }
    };
    const skipValue = (t: number): void => {
      if (t === 8) { skipStr(); return; }
      if (t === 9) {                          // array: elem type + count
        const et = u32();
        const count = u64();
        if (count < 0 || count > GGUF_MAX_ARRAY) throw new Error("array too big");
        if (et === 8) { for (let i = 0; i < count; i++) skipStr(); return; }
        if (et === 9) throw new Error("nested arrays");
        const sz = GGUF_TYPE_SIZE[et];
        if (!sz) throw new Error("unknown array elem " + et);
        skip(sz * count);
        return;
      }
      const sz = GGUF_TYPE_SIZE[t];
      if (!sz) throw new Error("unknown type " + t);
      skip(sz);                               // a scalar, moved past
    };
    for (let i = 0; i < nKv; i++) {
      const key = str(4096);
      const t = u32();
      // The facts the verdicts need, wherever the architecture puts them
      // (llama.block_count, qwen3.block_count, ...). Everything else skipped.
      if (key === "general.architecture" && t === 8) { arch = str(); continue; }
      if (key === "general.type" && t === 8) { type = str(); continue; }
      if (key === "tokenizer.ggml.model") tokenizer = true;
      if (t === 8 && key === "general.name") { name = plainName(str()); continue; }
      if (t === 8 && key === "general.basename") { basename = plainName(str()); continue; }
      // Step 5: a number in its range, or nothing (a string, array or bool, or a value out of range, is skipped, never
      // guessed at). A float32's 0.6 reads back as 0.6000000238...: six significant digits give back the number written.
      const sk = SAMPLING_KEYS[key];
      if (sk && t !== 7 && t !== 8 && t !== 9) {
        const v = Number(scalar(t));
        if (Number.isFinite(v) && v >= sk[1] && v <= sk[2]) sampling[sk[0]] = sk[0] === "top_k" ? Math.round(v) : Number(v.toPrecision(6));
        continue;
      }
      // v12.76: capped like a key, and kept only when it is a plain name.
      if (t === 8 && own(key, "decision.type")) { const v = str(256); decisionType = /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(v) ? v : null; continue; }
      // DCN families: only the count of the labels is kept; every string is still read past, capped as skipValue does.
      if (t === 9 && own(key, "decision.labels")) {
        const et = u32();
        const count = u64();
        if (count < 0 || count > GGUF_MAX_ARRAY) throw new Error("array too big");
        if (et === 8) { for (let j = 0; j < count; j++) skipStr(); decisionLabels = count; continue; }
        // Not strings: not labels llama.cpp reads, so not counted, and skipped exactly as skipValue skips them.
        if (et === 9) throw new Error("nested arrays");
        const sz = GGUF_TYPE_SIZE[et];
        if (!sz) throw new Error("unknown array elem " + et);
        skip(sz * count);
        continue;
      }
      // DFlash: the target layers, an array of integers; any other element type, or too many, is read past and kept as null.
      if (t === 9 && own(key, "target_layers")) {
        const et = u32();
        const count = u64();
        if (count < 0 || count > GGUF_MAX_ARRAY) throw new Error("array too big");
        if (et === 8) { for (let j = 0; j < count; j++) skipStr(); continue; }
        if (et === 9) throw new Error("nested arrays");
        const sz = GGUF_TYPE_SIZE[et];
        if (!sz) throw new Error("unknown array elem " + et);
        const ints = [0, 1, 2, 3, 4, 5, 10, 11].includes(et);
        if (!ints || count > DFLASH_MAX_TARGET_LAYERS) { skip(sz * count); continue; }
        const got: number[] = [];
        for (let j = 0; j < count; j++) got.push(Number(scalar(et)));
        targetLayers = got.every((v) => Number.isSafeInteger(v) && v >= 0) ? got : null;
        continue;
      }
      if (t === 7 && own(key, "attention.causal")) { causalAttn = scalar(t) === true; continue; }
      const num = t !== 8 && t !== 9;
      if (num && key === "clip.vision.projection_dim") { projectionDim = Number(scalar(t)) || null; continue; }
      // AUD: a bool (type 7) as the converter writes them; any other type is skipped, never guessed at.
      if (t === 7 && key === "clip.has_audio_encoder") { audioEncoder = scalar(t) === true; continue; }
      if (t === 7 && key === "clip.has_vision_encoder") { visionEncoderSaid = scalar(t) === true; continue; }
      if (t === 7 && key === "clip.has_gen_audio_encoder") { speechOut = scalar(t) === true; continue; }
      // A projector's name is capped like a key and kept only when it is a plain name.
      if (t === 8 && (key === "clip.projector_type" || key === "clip.audio.projector_type")) {
        const v = str(256), plain = /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(v) ? v.toLowerCase() : null;
        if (key === "clip.projector_type") projType = plain; else audioProjType = plain;
        continue;
      }
      if (num && key === "clip.audio.projection_dim") { audioProjectionDim = Number(scalar(t)) || null; continue; }
      if (num && own(key, "block_count")) { blockCount = Number(scalar(t)) || null; continue; }
      if (num && own(key, "context_length")) { ctxTrain = Number(scalar(t)) || null; continue; }
      if (num && own(key, "attention.head_count_kv")) { headCountKv = Number(scalar(t)) || null; continue; }
      if (num && own(key, "attention.head_count")) { headCount = Number(scalar(t)) || null; continue; }
      if (num && own(key, "attention.key_length")) { keyLength = Number(scalar(t)) || null; continue; }
      if (num && own(key, "attention.value_length")) { valueLength = Number(scalar(t)) || null; continue; }
      if (num && own(key, "embedding_length")) { embeddingLength = Number(scalar(t)) || null; continue; }
      if (num && own(key, "embedding_length_out")) { embeddingLengthOut = Number(scalar(t)) || null; continue; }
      if (num && own(key, "nextn_predict_layers")) { nextnLayers = Number(scalar(t)) || null; continue; }
      if (num && own(key, "expert_count")) { const v = Number(scalar(t)); expertCount = Number.isSafeInteger(v) && v > 0 ? v : null; continue; }
      // EMB: 0 is a value here (none), so it is not read as "absent" the way `|| null` reads the counts above.
      if (num && own(key, "pooling_type")) { const v = Number(scalar(t)); poolingType = Number.isInteger(v) ? v : null; continue; }
      skipValue(t);
    }
    const info: GgufInfo = { version, arch, blockCount, ctxTrain, headCountKv, headCount, keyLength, valueLength, embeddingLength, type, projectionDim, nextnLayers, tokenizer, audioEncoder, visionEncoderSaid, audioProjectionDim, audioProjector: projType ?? audioProjType, speechOut, decisionType, decisionLabels, causalAttn, poolingType, embeddingLengthOut, name, basename, sampling: Object.keys(sampling).length ? sampling : null, ...(targetLayers ? { targetLayers } : {}), ...(expertCount !== null ? { expertCount } : {}) };
    // DFlash review: a `dflash` header's tensor names, read for DSpark's Markov head only, then the reader is put back where
    // it was, so the tensor-type count below reads the same list. A list that cannot be read whole leaves no verdict.
    if (arch === "dflash" && nTensors >= 0 && nTensors <= GGUF_MAX_TENSORS) {
      const at = off;
      try {
        let markov = false;
        for (let i = 0; i < nTensors; i++) {
          if (str(4096) === "markov_w1.weight") { markov = true; break; }
          const dims = u32();
          if (dims < 1 || dims > 8) throw new Error("dims");
          skip(8 * dims);
          u32(); u64();
        }
        info.markovHead = markov;
      } catch { /* not read whole: no verdict */ }
      off = at;
    }
    // v12.115: a header that says it has fewer MTP layers than blocks: does its tensor list hold only those last blocks
    // (an MTP head cut out of its model) or blocks below them too (a model with its own layer)? Read as the DFlash list
    // above is, then put back. The first block below the MTP layers settles it; no block at all is no verdict.
    if (nextnLayers !== null && blockCount !== null && nextnLayers < blockCount && nTensors >= 0 && nTensors <= GGUF_MAX_TENSORS) {
      const at = off, first = blockCount - nextnLayers;
      try {
        let seen = false, below = false;
        for (let i = 0; i < nTensors; i++) {
          const m = /^blk\.(\d{1,9})\./.exec(str(4096));
          if (m) { seen = true; if (Number(m[1]) < first) { below = true; break; } }
          const dims = u32();
          if (dims < 1 || dims > 8) throw new Error("dims");
          skip(8 * dims);
          u32(); u64();
        }
        if (below) info.nextnOnly = false;
        else if (seen) info.nextnOnly = true;
      } catch { /* not read whole: no verdict */ }
      off = at;
    }
    if (!opts.tensorTypes) return { info, pastCap: false };
    // The video fix map (F13): each tensor's name, its dimensions, its type and its offset (docs/gguf.md,
    // gguf_tensor_info_t). Only the type is kept. A list that cannot be read whole is no verdict on the types, and
    // never takes away what the keys said.
    let tensorTypes: GgufRead["tensorTypes"] = null;
    try {
      if (nTensors >= 0 && nTensors <= GGUF_MAX_TENSORS) {
        const byType: Record<number, number> = {};
        let textLayers = 0;
        for (let i = 0; i < nTensors; i++) {
          if (str(4096).startsWith("model.layers.")) textLayers++;
          const dims = u32();
          if (dims < 1 || dims > 8) throw new Error("dims");
          skip(8 * dims);
          const t = u32();
          u64();
          byType[t] = (byType[t] ?? 0) + 1;
        }
        tensorTypes = { tensors: nTensors, byType, textLayers };
      }
    } catch { tensorTypes = null; }
    return { info, pastCap: false, tensorTypes };
  } catch {
    return none();                            // any surprise = no verdict
  } finally {
    try { f?.close(); } catch { /* already closed */ }
  }
}

/* ---- safetensors headers (v12.73) ----
 *
 * A .safetensors file is an 8-byte little-endian length, then that many bytes of JSON naming every tensor, then the
 * data. The length is the FILE's claim, so it is held to SAFETENSORS_MAX_HEADER before anything is read, only what is
 * under it is parsed, and any surprise is null ("no verdict"), never a throw. One question is asked of it: is this a
 * VAE (the IMAGE picker's third file)? Measured on the operator's qwen_image_2.1_vae_bf16.safetensors (26 October 2026):
 * 238 tensors whose first name segments are conv1, conv2, decoder and encoder, and __metadata__.modelspec.architecture
 * "qwen_image_2.1_vae". */
export const SAFETENSORS_MAX_HEADER = 16 * 1024 * 1024;

export interface SafetensorsInfo {
  /** __metadata__["modelspec.architecture"], when it is a string. */
  arch: string | null;
  /** Each tensor name's first segment ("decoder" of "decoder.up.0.weight"), once each. */
  segments: string[];
  tensors: number;
}

export function readSafetensorsInfo(path: string): SafetensorsInfo | null {
  let f: Deno.FsFile | null = null;
  try {
    f = Deno.openSync(path, { read: true });
    const readExactly = (n: number): Uint8Array | null => {
      const buf = new Uint8Array(n);
      let got = 0;
      while (got < n) {
        const r = f!.readSync(buf.subarray(got));
        if (r === null || r === 0) return null;
        got += r;
      }
      return buf;
    };
    const head = readExactly(8);
    if (!head) return null;
    const len = Number(new DataView(head.buffer).getBigUint64(0, true));
    if (!Number.isSafeInteger(len) || len < 2 || len > SAFETENSORS_MAX_HEADER) return null;
    const body = readExactly(len);
    if (!body) return null;
    const j = JSON.parse(new TextDecoder().decode(body)) as unknown;
    if (!j || typeof j !== "object" || Array.isArray(j)) return null;
    const o = j as Record<string, unknown>;
    const meta = o.__metadata__ && typeof o.__metadata__ === "object" ? o.__metadata__ as Record<string, unknown> : {};
    const segs = new Set<string>();
    let tensors = 0;
    for (const k of Object.keys(o)) {
      if (k === "__metadata__") continue;
      tensors++;
      segs.add(k.split(".")[0]);
    }
    const arch = typeof meta["modelspec.architecture"] === "string" ? String(meta["modelspec.architecture"]).slice(0, 200) : null;
    return { arch, segments: [...segs].slice(0, 64), tensors };
  } catch {
    return null;                              // any surprise = no verdict
  } finally {
    try { f?.close(); } catch { /* already closed */ }
  }
}

/** v12.73: the first name segments a VAE's tensors carry: an SD-style VAE's encoder, decoder and the two quant convs,
 *  and Qwen-Image's conv1 and conv2. */
const VAE_SEGMENTS = new Set(["encoder", "decoder", "quant_conv", "post_quant_conv", "conv1", "conv2"]);

/** v12.73: is this safetensors header a VAE? Its metadata says so (an architecture ending in "vae"), or every tensor
 *  sits under a VAE's own segments, encoder and decoder among them. */
export function isVaeHeader(info: SafetensorsInfo | null): boolean {
  if (!info || !info.tensors) return false;
  if (info.arch && /(^|[_.-])vae$/i.test(info.arch)) return true;
  return info.segments.includes("encoder") && info.segments.includes("decoder") && info.segments.every((s) => VAE_SEGMENTS.has(s));
}

/** The first name segments of LTX-2.5's two VAEs, each set whole, read from the real files' headers, which carry no metadata:
 *  the video VAE's and the audio VAE's. A file holding anything more, as a whole checkpoint does, is not one. */
const LTX_VAE_SEGMENTS = [["decoder", "encoder", "per_channel_statistics"], ["audio_vae", "vocoder"]];

/** Which of LTX-2.5's two VAEs this header is, as the VDO row it belongs in, or null (v12.91). The two sets are told apart
 *  by their whole lists, so any other VAE, and a file holding anything more, gets no verdict. */
export function ltxVaeRow(info: SafetensorsInfo | null): "vae" | "audioVae" | null {
  if (!info || !info.tensors) return null;
  const at = LTX_VAE_SEGMENTS.findIndex((set) => info.segments.length === set.length && set.every((s) => info.segments.includes(s)));
  return at === 0 ? "vae" : at === 1 ? "audioVae" : null;
}

/** Is this safetensors header a VAE a VIDEO setup takes? isVaeHeader's, or LTX-2.5's. Kept apart from isVaeHeader because that
 *  decides what the IMAGE pickers offer, and Qwen-Image takes neither of these. */
export function isVideoVaeHeader(info: SafetensorsInfo | null): boolean {
  return isVaeHeader(info) || ltxVaeRow(info) !== null;
}

const safetensorsCache = new Map<string, SafetensorsInfo | null>();
export function safetensorsInfoCached(path: string): SafetensorsInfo | null {
  const st = statSafe(path);
  if (!st) return null;
  const key = path + "|" + st.mtime?.getTime() + "|" + st.size;
  if (safetensorsCache.has(key)) return safetensorsCache.get(key) ?? null;
  if (safetensorsCache.size > 200) safetensorsCache.clear();
  const info = readSafetensorsInfo(path);
  safetensorsCache.set(key, info);
  return info;
}

/** v12.73: the text encoders Qwen-Image takes, by the architecture llama.cpp's converter writes (Qwen3-VL for 2.1,
 *  Qwen2.5-VL before it). Read from one converter's files; a file another converter named differently is not offered. */
export const TEXT_ENCODER_ARCHS = new Set(["qwen3vl", "qwen25vl", "qwen2vl"]);

/** v12.73: is this GGUF header a text encoder the IMAGE type can hand sd-cli? */
export function isTextEncoderHeader(info: GgufInfo | null): boolean {
  return !!info && info.tokenizer && !isVisionEncoder(info) && !isMtpHead(info) && info.arch !== null && TEXT_ENCODER_ARCHS.has(info.arch);
}

/** The video fix map (F13): a GGUF's tensor types (GgufRead.tensorTypes), cached by file identity as the header is.
 *  Null when the file is not a GGUF or its list could not be read whole inside GGUF_MAX_HEADER: no verdict. */
const tensorTypesCache = new Map<string, GgufRead["tensorTypes"]>();
export function ggufTensorTypesCached(path: string): GgufTensors | null {
  const st = statSafe(path);
  if (!st) return null;
  const key = path + "|" + st.mtime?.getTime() + "|" + st.size;
  if (tensorTypesCache.has(key)) return tensorTypesCache.get(key) ?? null;
  if (tensorTypesCache.size > 50) tensorTypesCache.clear();
  const read = readGgufHeader(path, { tensorTypes: true });
  const t = read.info ? read.tensorTypes ?? null : null;
  tensorTypesCache.set(key, t);
  return t;
}

/** The ggml type id more than half of these tensors carry, or null when none does. PURE. */
export function ggufMostlyType(t: Pick<GgufTensors, "tensors" | "byType"> | null): number | null {
  if (!t || !t.tensors) return null;
  for (const [k, n] of Object.entries(t.byType)) if (n * 2 > t.tensors) return Number(k);
  return null;
}

/** ggml's type ids for the two encoder types the video fix map measured (ggml.h, read 2 November 2026). */
export const GGML_TYPE_Q8_0 = 8;
export const GGML_TYPE_Q4_K = 12;

/** Header results keyed by path+mtime+size, so the picker does not re-read a
 *  10 GB file's header on every open of the panel. */
export const ggufCache = new Map<string, GgufInfo | null>();

export function ggufInfoCached(path: string): GgufInfo | null {
  const st = statSafe(path);
  if (!st) return null;
  const key = path + "|" + st.mtime?.getTime() + "|" + st.size;
  if (ggufCache.has(key)) return ggufCache.get(key) ?? null;
  if (ggufCache.size > 200) ggufCache.clear();
  const read = readGgufHeader(path);
  // v12.75 (review g2 E12): a header past the cap is no verdict, and it is said, once per file identity (this is the cached door).
  if (read.pastCap) {
    console.error(`[prompit] ${path.replace(/^.*[\\/]/, "")}: its GGUF header is larger than ${GGUF_MAX_HEADER / (1024 * 1024)} MiB, so its layers and context are not read (no verdict, nothing guessed).`);
  }
  ggufCache.set(key, read.info);
  return read.info;
}
