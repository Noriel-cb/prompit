// prompit_mp4.ts
// MP4 (ISO BMFF) for PROMPIT: a bounded reader (parseMp4), a magic check (isMp4), a short summary for a model
// (formatMp4Summary) and a fast-start writer (writeMp4). PURE: it imports nothing, reads and writes no file, and the
// same input always gives the same bytes (no date, no random ID, no writer name).
//
// The reader is meant to run where untrusted bytes may be read: a --deny-all child or the browser's encode page, never
// the server itself. It still trusts nothing: every box is walked with its size checked against what holds it, the walk
// stops at MP4_MAX_DEPTH levels and MP4_MAX_BOXES boxes, a table's entry count is checked against the bytes it claims
// before one entry is read, and the samples it lists are capped (MP4_MAX_VIDEO_SAMPLES, MP4_MAX_AUDIO_SAMPLES) and must
// each lie inside the file. A box of size 0 runs to the end of what holds it; a box of size 1 carries a 64-bit size,
// which must still fit. An encrypted track (encv, enca, sinf), a fragmented file (mvex, moof) and a codec WebCodecs is
// not given here are refused with the reason, never half-read.
//
// The writer emits ftyp, moov (mvhd, one trak per track) and mdat: no meta, no udta, no uuid, no edit list, no external
// data reference (the one dref entry is "url " with the self-contained flag). Video is H.264 (avc1 + avcC, as WebCodecs'
// avc format hands it) or VP9 (vp09 + vpcC); sound is AAC-LC (mp4a + esds) or Opus (Opus + dOps). It judges its own
// input (mp4InputRefusal) and throws on anything it cannot write, so a bad input is never a bad file.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

/** Most levels of boxes inside boxes the reader walks. */
export const MP4_MAX_DEPTH = 12;
/** Most boxes the reader walks in one file. */
export const MP4_MAX_BOXES = 16_384;
/** Most video samples (frames) a track may list: ten minutes at 30 frames a second. */
export const MP4_MAX_VIDEO_SAMPLES = 18_000;
/** Most sound samples (AAC or Opus packets) a track may list. */
export const MP4_MAX_AUDIO_SAMPLES = 60_000;
/** Most bytes one sample may be (a 4K key frame is far below it). */
export const MP4_SAMPLE_MAX = 16 * 1024 * 1024;
// >>> MP4 HEAD (shared with prompit_writer.ts; a test holds the two copies byte-identical)
/** Brands a file's ftyp must name (as its major brand or a compatible one) to be taken as an MP4. */
const MP4_HEAD_BRANDS = ["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9", "mp41", "mp42", "avc1", "av01", "M4V "];
/** True when `b` begins like an MP4: an ftyp box first, of a sane size inside the bytes, naming a known brand. */
function mp4Head(b: Uint8Array): boolean {
  if (!(b instanceof Uint8Array) || b.length < 16) return false;
  const cc = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  if (cc(4) !== "ftyp") return false;
  const size = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  if (size < 16 || size > 4096 || size > b.length || (size - 16) % 4 !== 0) return false;
  const brands = [cc(8)];
  for (let at = 16; at + 4 <= size; at += 4) brands.push(cc(at));
  return brands.some((x) => MP4_HEAD_BRANDS.includes(x));
}
// <<< MP4 HEAD
/** The brands isMp4 takes. */
export const MP4_BRANDS: readonly string[] = MP4_HEAD_BRANDS;
/** True when `b` begins like an MP4 (mp4Head). The courier and the sandbox's writer hold their own copies. */
export const isMp4 = mp4Head;
/** How many of a file's first bytes isMp4 needs at most (the largest ftyp it takes). */
export const MP4_HEAD_BYTES = 4096;

const dec = new TextDecoder("latin1");
const fourcc = (b: Uint8Array, at: number) => dec.decode(b.subarray(at, at + 4));

/** One sample: where its bytes are in the file, its decode and show times in microseconds, and whether it is a key frame. */
export interface Mp4Sample { offset: number; size: number; dts: number; cts: number; key: boolean }
export interface Mp4Track {
  id: number;
  kind: "video" | "audio";
  /** The WebCodecs codec string ("avc1.64001f", "vp09.00.10.08", "av01.0.04M.08", "mp4a.40.2", "opus"). */
  codec: string;
  /** The decoder description WebCodecs wants (avcC body, AudioSpecificConfig, OpusHead), or absent. */
  description?: Uint8Array;
  timescale: number;
  /** Microseconds. */
  duration: number;
  width?: number; height?: number;
  sampleRate?: number; channels?: number;
  samples: Mp4Sample[];
}
export interface Mp4Info {
  brands: string[];
  /** Microseconds: the longer of the movie header's and the tracks'. */
  duration: number;
  video?: Mp4Track;
  audio?: Mp4Track;
  /** Tracks the reader leaves alone: a second video or sound track, subtitles, timecode, hint. */
  ignored: number;
}

interface Box { type: string; start: number; body: number; end: number }

class Mp4Error extends Error {}
const fail = (why: string): never => { throw new Mp4Error(why); };

/** The file's facts, or why it cannot be read. Never throws. */
export function parseMp4(bytes: Uint8Array): Mp4Info | { error: string } {
  try {
    return readMp4(bytes);
  } catch (e) {
    if (e instanceof Mp4Error) return { error: e.message };
    if (e instanceof RangeError) return { error: "a box runs past the end of the file" };
    return { error: "the file could not be read as an MP4" };
  }
}

function readMp4(b: Uint8Array): Mp4Info {
  if (!(b instanceof Uint8Array)) fail("no bytes");
  if (!isMp4(b)) fail("it does not begin like an MP4 (no ftyp box naming an MP4 brand)");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let boxes = 0;
  const u8 = (at: number) => { if (at < 0 || at >= b.length) fail("a box runs past the end of the file"); return b[at]; };
  const u16 = (at: number) => { if (at + 2 > b.length) fail("a box runs past the end of the file"); return dv.getUint16(at); };
  const u32 = (at: number) => { if (at + 4 > b.length) fail("a box runs past the end of the file"); return dv.getUint32(at); };
  const i32 = (at: number) => { if (at + 4 > b.length) fail("a box runs past the end of the file"); return dv.getInt32(at); };
  const u64 = (at: number) => {
    if (at + 8 > b.length) fail("a box runs past the end of the file");
    const hi = dv.getUint32(at), lo = dv.getUint32(at + 4);
    if (hi >= 0x200000) fail("a number in the file is too large");
    return hi * 0x1_0000_0000 + lo;
  };

  /** The boxes directly inside [from, to). */
  function children(from: number, to: number, depth: number): Box[] {
    if (depth > MP4_MAX_DEPTH) fail(`boxes nest deeper than ${MP4_MAX_DEPTH} levels`);
    const out: Box[] = [];
    let at = from;
    while (at < to) {
      if (to - at < 8) fail("a box is cut short");
      if (++boxes > MP4_MAX_BOXES) fail(`the file has more than ${MP4_MAX_BOXES} boxes`);
      let size = u32(at);
      const type = fourcc(b, at + 4);
      let body = at + 8;
      if (size === 1) { size = u64(at + 8); body = at + 16; if (size < 16) fail(`a ${clean(type)} box has a 64-bit size below 16`); }
      else if (size === 0) size = to - at;
      else if (size < 8) fail(`a ${clean(type)} box has a size below 8`);
      if (size > to - at) fail(`a ${clean(type)} box runs past what holds it`);
      out.push({ type, start: at, body, end: at + size });
      at += size;
    }
    return out;
  }
  const find = (list: Box[], type: string) => list.find((x) => x.type === type);
  const need = (list: Box[], type: string, where: string) => find(list, type) ?? fail(`there is no ${type} box in ${where}`);
  const kids = (x: Box, depth: number) => children(x.body, x.end, depth);

  const top = children(0, b.length, 0);
  const ftyp = top[0];
  const brands: string[] = [fourcc(b, ftyp.body)];
  for (let at = ftyp.body + 8; at + 4 <= ftyp.end; at += 4) brands.push(fourcc(b, at));
  if (top.some((x) => x.type === "moof")) fail("it is a fragmented MP4 (moof boxes), which PROMPIT does not read");
  const moovs = top.filter((x) => x.type === "moov");
  if (moovs.length !== 1) fail(moovs.length ? "it has more than one moov box" : "there is no moov box (the file may be cut short)");
  const moov = kids(moovs[0], 1);
  if (find(moov, "mvex")) fail("it is a fragmented MP4 (an mvex box), which PROMPIT does not read");
  const mvhd = need(moov, "mvhd", "moov");
  const mvVer = u8(mvhd.body);
  const mvScale = u32(mvhd.body + (mvVer === 1 ? 20 : 12));
  const mvDur = mvVer === 1 ? u64(mvhd.body + 24) : u32(mvhd.body + 16);
  let duration = mvScale > 0 ? Math.round(mvDur * 1e6 / mvScale) : 0;

  let video: Mp4Track | undefined, audio: Mp4Track | undefined, ignored = 0;
  for (const trak of moov.filter((x) => x.type === "trak")) {
    const t = readTrak(trak);
    if (!t) { ignored++; continue; }
    if (t.kind === "video" && !video) video = t;
    else if (t.kind === "audio" && !audio) audio = t;
    else ignored++;
  }
  if (!video && !audio) fail("it has no video or sound track PROMPIT can read");
  for (const t of [video, audio]) if (t && t.duration > duration) duration = t.duration;
  return { brands, duration, video, audio, ignored };

  /** A video or sound track, or null for a track of another kind. */
  function readTrak(trak: Box): Mp4Track | null {
    const tk = kids(trak, 2);
    const tkhd = need(tk, "tkhd", "a track");
    const id = u32(tkhd.body + (u8(tkhd.body) === 1 ? 20 : 12));
    const mdia = kids(need(tk, "mdia", "a track"), 3);
    const hdlr = need(mdia, "hdlr", "a track's mdia");
    const handler = fourcc(b, hdlr.body + 8);
    if (handler !== "vide" && handler !== "soun") return null;
    const kind = handler === "vide" ? "video" : "audio";
    const mdhd = need(mdia, "mdhd", "a track's mdia");
    const mdVer = u8(mdhd.body);
    const timescale = u32(mdhd.body + (mdVer === 1 ? 20 : 12));
    if (!timescale) fail(`the ${kind} track's time scale is zero`);
    const minf = kids(need(mdia, "minf", "a track's mdia"), 4);
    const stbl = kids(need(minf, "stbl", "a track's minf"), 5);
    const stsd = need(stbl, "stsd", "a track's stbl");
    const entries = u32(stsd.body + 4);
    if (entries !== 1) fail(`the ${kind} track has ${entries} sample descriptions (PROMPIT reads a track with exactly one)`);
    const entry = children(stsd.body + 8, stsd.end, 6)[0] ?? fail(`the ${kind} track's sample description is empty`);
    const codecBox = entry.type;
    if (codecBox === "encv" || codecBox === "enca") fail(`the ${kind} track is encrypted`);
    let t: Mp4Track;
    if (kind === "video") {
      // A visual sample entry: 6 reserved, data ref index, 16 pre-defined/reserved, width, height, 50 more, then boxes.
      const width = u16(entry.body + 24), height = u16(entry.body + 26);
      if (width < 1 || height < 1 || width > 8192 || height > 8192) fail("the video's size is not a video's");
      const inner = children(entry.body + 78, entry.end, 7);
      if (find(inner, "sinf")) fail("the video track is encrypted");
      const v = videoCodec(codecBox, inner);
      t = { id, kind, codec: v.codec, description: v.description, timescale, duration: 0, width, height, samples: [] };
    } else {
      // An audio sample entry (version 0): 6 reserved, data ref index, 8 reserved, channels, sample size, 4, rate 16.16.
      const ver = u16(entry.body + 8);
      if (ver > 1) fail("the sound's sample description is of a version PROMPIT does not read");
      const channels = u16(entry.body + 16);
      const rate = u32(entry.body + 24) >>> 16;
      const inner = children(entry.body + 28 + (ver === 1 ? 16 : 0), entry.end, 7);
      if (find(inner, "sinf")) fail("the sound track is encrypted");
      const a = audioCodec(codecBox, inner, channels, rate);
      t = { id, kind, codec: a.codec, description: a.description, timescale, duration: 0, sampleRate: a.rate, channels: a.channels, samples: [] };
    }
    t.samples = sampleTable(stbl, kind, timescale);
    const last = t.samples[t.samples.length - 1];
    const mdDur = mdVer === 1 ? u64(mdhd.body + 24) : u32(mdhd.body + 16);
    t.duration = Math.max(Math.round(mdDur * 1e6 / timescale), last ? last.dts : 0);
    return t;
  }

  function videoCodec(type: string, inner: Box[]): { codec: string; description?: Uint8Array } {
    if (type === "avc1" || type === "avc3") {
      const c = need(inner, "avcC", `the ${type} entry`);
      if (c.end - c.body < 7 || u8(c.body) !== 1) fail("the H.264 configuration (avcC) is not one PROMPIT reads");
      const hex = (n: number) => n.toString(16).padStart(2, "0");
      return { codec: `${type}.${hex(u8(c.body + 1))}${hex(u8(c.body + 2))}${hex(u8(c.body + 3))}`, description: b.slice(c.body, c.end) };
    }
    if (type === "vp09") {
      const c = need(inner, "vpcC", "the vp09 entry");
      if (c.end - c.body < 12 || u8(c.body) !== 1) fail("the VP9 configuration (vpcC) is not one PROMPIT reads");
      const p = c.body + 4, two = (n: number) => String(n).padStart(2, "0");
      return { codec: `vp09.${two(u8(p))}.${two(u8(p + 1))}.${two(u8(p + 2) >> 4)}` };
    }
    if (type === "av01") {
      const c = need(inner, "av1C", "the av01 entry");
      if (c.end - c.body < 4 || (u8(c.body) & 0x7f) !== 1) fail("the AV1 configuration (av1C) is not one PROMPIT reads");
      const x = u8(c.body + 1), y = u8(c.body + 2);
      const profile = x >> 5, level = x & 0x1f, tier = (y >> 7) ? "H" : "M";
      const depth = (y & 0x40) ? ((y & 0x20) ? 12 : 10) : 8;
      return { codec: `av01.${profile}.${String(level).padStart(2, "0")}${tier}.${String(depth).padStart(2, "0")}`, description: b.slice(c.body, c.end) };
    }
    return fail(`the video is ${clean(type)}, which PROMPIT does not read (it reads H.264, VP9 and AV1)`);
  }

  function audioCodec(type: string, inner: Box[], channels: number, rate: number): { codec: string; description?: Uint8Array; channels: number; rate: number } {
    if (type === "mp4a") {
      const esds = need(inner, "esds", "the mp4a entry");
      const asc = audioSpecificConfig(esds);
      const aot = asc[0] >> 3;
      if (aot !== 2) fail(`the sound is AAC of object type ${aot}, and PROMPIT reads AAC-LC (type 2) only`);
      const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
      const ri = ((asc[0] & 7) << 1) | (asc.length > 1 ? asc[1] >> 7 : 0);
      const ch = asc.length > 1 ? (asc[1] >> 3) & 0x0f : 0;
      const r = RATES[ri] ?? rate;
      const c = ch >= 1 && ch <= 2 ? ch : channels;
      if (c < 1 || c > 8 || r < 8000 || r > 96000) fail("the sound's channels or rate are not a sound's");
      return { codec: "mp4a.40.2", description: asc, channels: c, rate: r };
    }
    if (type === "Opus") {
      const d = need(inner, "dOps", "the Opus entry");
      if (d.end - d.body < 11 || u8(d.body) !== 0) fail("the Opus configuration (dOps) is not one PROMPIT reads");
      const ch = u8(d.body + 1), preSkip = u16(d.body + 2), inRate = u32(d.body + 4), family = u8(d.body + 10);
      if (ch < 1 || ch > 2 || family !== 0) fail("the Opus sound has a channel layout PROMPIT does not read (one or two channels)");
      // The OpusHead WebCodecs takes (RFC 7845); dOps is the same fields big-endian, without the magic.
      const head = new Uint8Array(19);
      head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, ch]);
      const hv = new DataView(head.buffer);
      hv.setUint16(10, preSkip, true); hv.setUint32(12, inRate, true); hv.setInt16(16, dv.getInt16(d.body + 8), true);
      return { codec: "opus", description: head, channels: ch, rate: 48000 };
    }
    return fail(`the sound is ${clean(type)}, which PROMPIT does not read (it reads AAC-LC and Opus)`);
  }

  /** The AudioSpecificConfig inside an esds box (ES_Descriptor 3 > DecoderConfigDescriptor 4 > DecSpecificInfo 5). */
  function audioSpecificConfig(esds: Box): Uint8Array {
    let at = esds.body + 4;
    const end = esds.end;
    const desc = (want: number): number => {
      if (at >= end || u8(at) !== want) fail("the AAC configuration (esds) is not one PROMPIT reads");
      at++;
      let len = 0;
      for (let i = 0; i < 4; i++) { const x = u8(at++); len = (len << 7) | (x & 0x7f); if (!(x & 0x80)) break; }
      if (at + len > end) fail("the AAC configuration (esds) runs past its box");
      return len;
    };
    desc(3);
    const flags = u8(at + 2);
    at += 3;
    if (flags & 0x80) at += 2;
    if (flags & 0x40) at += 1 + u8(at);
    if (flags & 0x20) at += 2;
    desc(4);
    if (u8(at) !== 0x40) fail("the sound in mp4a is not AAC");
    at += 13;
    const len = desc(5);
    if (len < 2 || len > 64) fail("the AAC configuration is not one PROMPIT reads");
    return b.slice(at, at + len);
  }

  function sampleTable(stbl: Box[], kind: "video" | "audio", timescale: number): Mp4Sample[] {
    const cap = kind === "video" ? MP4_MAX_VIDEO_SAMPLES : MP4_MAX_AUDIO_SAMPLES;
    /** A full box's entry count, checked against the bytes the entries need. */
    const table = (x: Box, each: number, skip = 0) => {
      const n = u32(x.body + 4 + skip);
      if (n * each > x.end - (x.body + 8 + skip)) fail(`the ${x.type} table lists more entries than its box holds`);
      return { n, at: x.body + 8 + skip };
    };
    const stsz = find(stbl, "stsz") ?? fail(find(stbl, "stz2") ? "the sample sizes are in a compact table (stz2) PROMPIT does not read" : `the ${kind} track has no sample sizes (stsz)`);
    const fixed = u32(stsz.body + 4);
    const count = u32(stsz.body + 8);
    if (count === 0) fail(`the ${kind} track has no samples (it may be a fragmented file)`);
    if (count > cap) fail(`the ${kind} track has ${count} samples, more than the ${cap} PROMPIT reads`);
    if (!fixed && count * 4 > stsz.end - (stsz.body + 12)) fail("the stsz table lists more entries than its box holds");
    const sizes = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const s = fixed || u32(stsz.body + 12 + i * 4);
      if (s < 1 || s > MP4_SAMPLE_MAX) fail(`a ${kind} sample is ${s ? "too large" : "empty"}`);
      sizes[i] = s;
    }
    // Decode times.
    const stts = table(need(stbl, "stts", `the ${kind} track's stbl`), 8);
    const dts = new Array<number>(count);
    let i = 0, t = 0;
    for (let e = 0; e < stts.n && i < count; e++) {
      const n = u32(stts.at + e * 8), d = u32(stts.at + e * 8 + 4);
      for (let k = 0; k < n && i < count; k++) { dts[i++] = t; t += d; }
    }
    if (i < count) fail("the time table (stts) covers fewer samples than the file lists");
    // Show-time offsets (version 1 offsets are signed).
    const cttsBox = find(stbl, "ctts");
    const ctts = new Array<number>(count).fill(0);
    if (cttsBox) {
      const signed = u8(cttsBox.body) === 1;
      const c = table(cttsBox, 8);
      let j = 0;
      for (let e = 0; e < c.n && j < count; e++) {
        const n = u32(c.at + e * 8), off = signed ? i32(c.at + e * 8 + 4) : u32(c.at + e * 8 + 4);
        for (let k = 0; k < n && j < count; k++) ctts[j++] = off;
      }
    }
    // Chunks: where each starts, and how many samples each holds.
    const stcoBox = find(stbl, "stco"), co64Box = find(stbl, "co64");
    const co = stcoBox ? table(stcoBox, 4) : co64Box ? table(co64Box, 8) : fail(`the ${kind} track has no chunk offsets (stco)`);
    if (co.n > count) fail("the file lists more chunks than samples");
    const chunkAt = (c: number) => stcoBox ? u32(co.at + c * 4) : u64(co.at + c * 8);
    const stsc = table(need(stbl, "stsc", `the ${kind} track's stbl`), 12);
    if (!stsc.n) fail("the sample-to-chunk table (stsc) is empty");
    const keys = new Set<number>();
    const stssBox = find(stbl, "stss");
    if (stssBox) {
      const s = table(stssBox, 4);
      if (s.n > count) fail("the key-frame table (stss) lists more entries than samples");
      for (let e = 0; e < s.n; e++) keys.add(u32(s.at + e * 4) - 1);
    }
    const out: Mp4Sample[] = new Array(count);
    let si = 0;
    for (let e = 0; e < stsc.n && si < count; e++) {
      const first = u32(stsc.at + e * 12) - 1, per = u32(stsc.at + e * 12 + 4);
      const next = e + 1 < stsc.n ? u32(stsc.at + (e + 1) * 12) - 1 : co.n;
      if (first < 0 || next <= first || next > co.n || per < 1 || per > count) fail("the sample-to-chunk table (stsc) is not in order");
      for (let c = first; c < next && si < count; c++) {
        let off = chunkAt(c);
        for (let k = 0; k < per && si < count; k++) {
          const size = sizes[si];
          if (off + size > b.length) fail(`a ${kind} sample lies past the end of the file (it may be cut short)`);
          const us = (x: number) => Math.round(x * 1e6 / timescale);
          out[si] = { offset: off, size, dts: us(dts[si]), cts: us(dts[si] + ctts[si]), key: stssBox ? keys.has(si) : true };
          off += size; si++;
        }
      }
    }
    if (si < count) fail(`the ${kind} track's chunks hold fewer samples than it lists`);
    if (kind === "video" && !out[0].key) fail("the video's first frame is not a key frame");
    return out;
  }
}

/** A box type safe to print: four letters or digits, else its hex. */
function clean(type: string): string {
  return /^[A-Za-z0-9 ]{4}$/.test(type) ? `'${type}'` : `0x${[...type].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("")}`;
}

/** A few lines a model reads about an MP4 it asked about. */
export function formatMp4Summary(info: Mp4Info, byteLength: number): string {
  const s = (us: number) => (us / 1e6).toFixed(2);
  const lines = [`MP4, ${s(info.duration)} s, ${byteLength} bytes`];
  const v = info.video, a = info.audio;
  if (v) {
    const keys = v.samples.filter((x) => x.key).length;
    const fps = v.duration > 0 ? (v.samples.length * 1e6 / v.duration) : 0;
    lines.push(`video: ${v.codec}, ${v.width}x${v.height}, ${v.samples.length} frames (${keys} key), about ${fps.toFixed(2)} frames a second`);
  } else lines.push("video: none");
  if (a) lines.push(`sound: ${a.codec}, ${a.channels === 1 ? "mono" : a.channels === 2 ? "stereo" : `${a.channels} channels`}, ${a.sampleRate} Hz, ${s(a.duration)} s`);
  else lines.push("sound: none");
  if (info.ignored) lines.push(`${info.ignored} other track${info.ignored === 1 ? "" : "s"} left alone`);
  return lines.join("\n");
}

// --------------------------------------------------------------------------------------------------------------------
// The writer.

/** One encoded piece: its show time in microseconds, its bytes and, for video, whether it is a key frame. */
export interface Mp4Piece { t: number; data: Uint8Array; key?: boolean }
export interface Mp4Input {
  w: number; h: number; fps: number;
  /** "avc1" with the avcC body WebCodecs' avc format gives; "vp09" with its codec string ("vp09.00.10.08"). */
  video: { codec: "avc1"; avcC: Uint8Array; pieces: Mp4Piece[] } | { codec: "vp09"; codecString: string; pieces: Mp4Piece[] };
  sound?: { codec: "mp4a"; asc: Uint8Array; rate: number; channels: 1 | 2; pieces: Mp4Piece[] }
    | { codec: "opus"; preSkip: number; channels: 1 | 2; pieces: Mp4Piece[] };
}
/** Most bytes writeMp4 writes (stco offsets are 32-bit; nothing PROMPIT records comes near). */
export const MP4_WRITE_MAX = 1024 * 1024 * 1024;

/** Why `o` cannot be written, or null. Every rule writeMp4 leans on. */
export function mp4InputRefusal(o: Mp4Input): string | null {
  if (!o || typeof o !== "object") return "no input";
  if (!Number.isInteger(o.w) || !Number.isInteger(o.h) || o.w < 16 || o.h < 16 || o.w > 4096 || o.h > 4096) return "the size is not a video's";
  if (!Number.isInteger(o.fps) || o.fps < 1 || o.fps > 120) return "the frames a second are not a video's";
  const v = o.video;
  if (!v || (v.codec !== "avc1" && v.codec !== "vp09")) return "the video codec is neither avc1 nor vp09";
  if (v.codec === "avc1" && (!(v.avcC instanceof Uint8Array) || v.avcC.length < 7 || v.avcC[0] !== 1)) return "the H.264 configuration is not an avcC";
  if (v.codec === "vp09" && !/^vp09\.\d\d\.\d\d\.\d\d$/.test(v.codecString)) return "the VP9 codec string is not vp09.PP.LL.DD";
  // Sound pieces come in time order. Video pieces come in decode order: an encoder that reorders frames hands some back
  // with an earlier show time than the one before, so video times need only be distinct.
  const pieces = (list: Mp4Piece[], what: string, cap: number, ordered: boolean): string | null => {
    if (!Array.isArray(list) || !list.length) return `there are no ${what} pieces`;
    if (list.length > cap) return `there are more than ${cap} ${what} pieces`;
    let last = -1;
    const seen = new Set<number>();
    for (const [i, p] of list.entries()) {
      if (!p || !(p.data instanceof Uint8Array) || !p.data.length) return `${what} piece ${i + 1} is empty`;
      if (p.data.length > MP4_SAMPLE_MAX) return `${what} piece ${i + 1} is too large`;
      if (!Number.isSafeInteger(p.t) || p.t < 0 || (ordered ? p.t <= last : seen.has(p.t))) return `${what} piece ${i + 1} is out of time order`;
      last = p.t; seen.add(p.t);
    }
    return null;
  };
  const vp = pieces(v.pieces, "video", MP4_MAX_VIDEO_SAMPLES, false);
  if (vp) return vp;
  if (v.pieces[0].key !== true) return "the first video piece is not a key frame";
  const s = o.sound;
  if (s) {
    if (s.codec !== "mp4a" && s.codec !== "opus") return "the sound codec is neither mp4a nor opus";
    if (s.channels !== 1 && s.channels !== 2) return "the sound has neither one channel nor two";
    if (s.codec === "mp4a") {
      if (!(s.asc instanceof Uint8Array) || s.asc.length < 2 || s.asc[0] >> 3 !== 2) return "the AAC configuration is not AAC-LC";
      if (!Number.isInteger(s.rate) || s.rate < 8000 || s.rate > 96000) return "the sound's rate is not a sound's";
    } else if (!Number.isInteger(s.preSkip) || s.preSkip < 0 || s.preSkip > 65535) return "the sound's pre-skip is not an Opus one";
    const sp = pieces(s.pieces, "sound", MP4_MAX_AUDIO_SAMPLES, true);
    if (sp) return sp;
  }
  return null;
}

function cat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0x7f);
function be(n: number, bytes: 1 | 2 | 4): Uint8Array {
  const b = new Uint8Array(bytes);
  const v = new DataView(b.buffer);
  if (bytes === 1) v.setUint8(0, n); else if (bytes === 2) v.setUint16(0, n); else v.setUint32(0, n >>> 0);
  return b;
}
const u32s = (...ns: number[]) => cat(ns.map((n) => be(n, 4)));
function box(type: string, ...body: Uint8Array[]): Uint8Array {
  const d = cat(body);
  if (d.length + 8 > 0xffff_ffff) throw new Error("a box is too large");
  return cat([be(d.length + 8, 4), ascii(type), d]);
}
const full = (type: string, version: number, flags: number, ...body: Uint8Array[]) => box(type, be(((version & 0xff) << 24) | (flags & 0xffffff), 4), ...body);
/** The unity matrix every header carries. */
const MATRIX = u32s(0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000);
/** An MPEG-4 descriptor with its length in the 4-byte form. */
function descriptor(tag: number, ...body: Uint8Array[]): Uint8Array {
  const d = cat(body);
  const n = d.length;
  return cat([new Uint8Array([tag, 0x80 | ((n >> 21) & 0x7f), 0x80 | ((n >> 14) & 0x7f), 0x80 | ((n >> 7) & 0x7f), n & 0x7f]), d]);
}

/** The file's bytes. Throws, with the reason, on an input mp4InputRefusal refuses. */
export function writeMp4(o: Mp4Input): Uint8Array {
  const why = mp4InputRefusal(o);
  if (why) throw new Error(why);
  const v = o.video, s = o.sound;
  const vScale = o.fps * 1000, frame = 1000;
  // Video samples in the order given (decode order). Decode times step one frame each; the show time is the piece's own,
  // so a frame the encoder reordered gets its offset in ctts (signed, version 1).
  const vCts = v.pieces.map((p) => Math.round(p.t * vScale / 1e6));
  const vOff = vCts.map((c, i) => c - i * frame);
  const needCtts = vOff.some((x) => x !== 0);
  const vDur = Math.max(v.pieces.length * frame, vCts.reduce((m, c) => Math.max(m, c), 0) + frame);
  // Sound: time scale = its rate (48000 for Opus); each sample lasts until the next; the last as long as the one before.
  const sScale = s ? (s.codec === "opus" ? 48000 : s.rate) : 1;
  const sTimes = s ? s.pieces.map((p) => Math.round(p.t * sScale / 1e6)) : [];
  const sDeltas = sTimes.map((t, i) => i + 1 < sTimes.length ? sTimes[i + 1] - t : (i > 0 ? t - sTimes[i - 1] : (s?.codec === "opus" ? 960 : 1024)));
  if (sDeltas.some((d) => d <= 0)) throw new Error("two sound pieces fall on the same time");
  const sDur = sDeltas.reduce((x, y) => x + y, 0) + (sTimes[0] ?? 0);
  const movieMs = Math.max(Math.round(vDur * 1000 / vScale), s ? Math.round(sDur * 1000 / sScale) : 0);

  const runs = (deltas: number[]) => {
    const out: [number, number][] = [];
    for (const d of deltas) { const l = out[out.length - 1]; if (l && l[1] === d) l[0]++; else out.push([1, d]); }
    return out;
  };
  const stts = (deltas: number[]) => { const r = runs(deltas); return full("stts", 0, 0, be(r.length, 4), ...r.map(([n, d]) => u32s(n, d))); };
  const stsz = (pieces: Mp4Piece[]) => full("stsz", 0, 0, u32s(0, pieces.length), ...pieces.map((p) => be(p.data.length, 4)));
  const stsc = (n: number) => full("stsc", 0, 0, u32s(1, 1, n, 1));
  const dref = box("dinf", full("dref", 0, 0, be(1, 4), full("url ", 0, 1)));
  const hdlr = (type: string) => full("hdlr", 0, 0, u32s(0), ascii(type), u32s(0, 0, 0), new Uint8Array([0]));
  const mdhd = (scale: number, dur: number) => full("mdhd", 0, 0, u32s(0, 0, scale, dur), be(0x55c4, 2), be(0, 2));   // language "und"
  const tkhd = (id: number, durMs: number, audio: boolean) => full("tkhd", 0, 3, u32s(0, 0, id, 0, durMs, 0, 0),
    be(0, 2), be(audio ? 1 : 0, 2), be(audio ? 0x0100 : 0, 2), be(0, 2), MATRIX, u32s(audio ? 0 : o.w << 16, audio ? 0 : o.h << 16));

  let sampleEntry: Uint8Array;
  const visual = (type: string, ...inner: Uint8Array[]) => box(type, new Uint8Array(6), be(1, 2), new Uint8Array(16), be(o.w, 2), be(o.h, 2),
    u32s(0x00480000, 0x00480000, 0), be(1, 2), new Uint8Array(32), be(0x0018, 2), be(0xffff, 2), ...inner);
  if (v.codec === "avc1") sampleEntry = visual("avc1", box("avcC", v.avcC));
  else {
    const [, pp, ll, dd] = v.codecString.split(".").map(Number);
    // vpcC version 1: profile, level, bit depth (4) + 4:2:0 chroma (3, value 1) + limited range (1), BT.709 x3, no init data.
    sampleEntry = visual("vp09", full("vpcC", 1, 0, new Uint8Array([pp, ll, ((dd & 0x0f) << 4) | (1 << 1), 1, 1, 1]), be(0, 2)));
  }
  const keys = v.pieces.map((p, i) => p.key ? i + 1 : 0).filter((x) => x);
  const vSizes = v.pieces.reduce((n, p) => n + p.data.length, 0);
  const sSizes = s ? s.pieces.reduce((n, p) => n + p.data.length, 0) : 0;

  // The moov is built twice: once with offsets of 0 to learn its size, then with the real offsets (fixed-size fields).
  const build = (vAt: number, sAt: number) => {
    const vStbl = box("stbl", full("stsd", 0, 0, be(1, 4), sampleEntry), stts(v.pieces.map(() => frame)),
      ...(needCtts ? [(() => { const r = runs(vOff); return full("ctts", 1, 0, be(r.length, 4), ...r.map(([n, d]) => u32s(n, d))); })()] : []),
      full("stss", 0, 0, be(keys.length, 4), ...keys.map((k) => be(k, 4))), stsc(v.pieces.length), stsz(v.pieces), full("stco", 0, 0, u32s(1, vAt)));
    const vTrak = box("trak", tkhd(1, movieMs, false), box("mdia", mdhd(vScale, vDur), hdlr("vide"),
      box("minf", full("vmhd", 0, 1, new Uint8Array(8)), dref, vStbl)));
    let sTrak: Uint8Array = new Uint8Array(0);
    if (s) {
      const entry = s.codec === "mp4a"
        ? box("mp4a", new Uint8Array(6), be(1, 2), new Uint8Array(8), be(s.channels, 2), be(16, 2), be(0, 4), u32s(s.rate << 16),
          full("esds", 0, 0, descriptor(3, be(1, 2), new Uint8Array([0]),
            descriptor(4, new Uint8Array([0x40, 0x15, 0, 0, 0]), u32s(0, 0), descriptor(5, s.asc)), descriptor(6, new Uint8Array([2])))))
        : box("Opus", new Uint8Array(6), be(1, 2), new Uint8Array(8), be(s.channels, 2), be(16, 2), be(0, 4), u32s(48000 << 16),
          box("dOps", new Uint8Array([0, s.channels]), be(s.preSkip, 2), u32s(48000), be(0, 2), new Uint8Array([0])));
      const sStbl = box("stbl", full("stsd", 0, 0, be(1, 4), entry), stts(sDeltas), stsc(s.pieces.length), stsz(s.pieces), full("stco", 0, 0, u32s(1, sAt)));
      sTrak = box("trak", tkhd(2, movieMs, true), box("mdia", mdhd(sScale, sDur), hdlr("soun"),
        box("minf", full("smhd", 0, 0, be(0, 4)), dref, sStbl)));
    }
    const mvhd = full("mvhd", 0, 0, u32s(0, 0, 1000, movieMs, 0x00010000), be(0x0100, 2), new Uint8Array(10), MATRIX, new Uint8Array(24), be(s ? 3 : 2, 4));
    return box("moov", mvhd, vTrak, sTrak);
  };
  const ftyp = box("ftyp", ascii("isom"), be(0x200, 4), ascii("isom"), ascii("iso2"), ascii(v.codec === "avc1" ? "avc1" : "iso6"), ascii("mp41"));
  const moovSize = build(0, 0).length;
  const mdatHead = 8;
  const vAt = ftyp.length + moovSize + mdatHead, sAt = vAt + vSizes;
  const total = sAt + sSizes;
  if (total > MP4_WRITE_MAX) throw new Error("the video would be too large to write");
  const moov = build(vAt, sAt);
  if (moov.length !== moovSize) throw new Error("the index changed size while it was written");
  const out = new Uint8Array(total);
  let at = 0;
  const put = (x: Uint8Array) => { out.set(x, at); at += x.length; };
  put(ftyp); put(moov); put(be(mdatHead + vSizes + sSizes, 4)); put(ascii("mdat"));
  for (const p of v.pieces) put(p.data);
  if (s) for (const p of s.pieces) put(p.data);
  return out;
}
