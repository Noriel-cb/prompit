// prompit_webm.ts
// The WebM writer of "Pump: Record a page as a video" (next version). PURE: it imports nothing, reads and writes no
// file, and the same input always gives the same bytes (the writer's name is "PROMPIT"; no date, no random ID).
//
// In: the size, the frames a second, the VP9 pieces the browser's own encoder made (each with its time and whether it is
// a key frame), and optionally the Opus pieces of the sound and the Opus facts (channels, pre-skip). Out: one file:
//   EBML header, then a Segment of known size holding SeekHead, Info (millisecond scale, duration), Tracks (V_VP9; A_OPUS
//   with its OpusHead when there is sound), Cues (one per Cluster, so players can seek), then Clusters of SimpleBlocks in
//   time order. A new Cluster starts at each video key frame (the encoder makes one every second), and never later than
//   WEBM_CLUSTER_MAX_MS after the last, so a block's time from its Cluster always fits its 16 bits.
// The pieces are copied as they are: PROMPIT never decodes one. What the browser handed back is judged before it gets
// here (prompit_pagevideo.ts parseEncodeResult); writeWebm judges its own input again and throws on anything it cannot
// write, so a bad input is never a bad file.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.

/** One encoded piece: its time in microseconds, its bytes and, for video, whether it is a key frame. */
export interface WebmPiece { t: number; data: Uint8Array; key?: boolean }
/** What the file is made of. `sound` is absent for a silent video. */
export interface WebmInput {
  w: number; h: number; fps: number;
  video: WebmPiece[];
  sound?: { channels: 1 | 2; preSkip: number; pieces: WebmPiece[] };
}

/** The writer's name in the file (MuxingApp and WritingApp). */
export const WEBM_APP = "PROMPIT";
/** A Cluster is cut at a key frame, and at the latest this long after its first block (a SimpleBlock's time is a signed
 *  16-bit count of milliseconds from its Cluster's). */
export const WEBM_CLUSTER_MAX_MS = 30_000;
/** Opus always plays at 48 kHz, whatever the sound was recorded at; a piece of 20 ms is 960 samples. */
export const OPUS_RATE = 48_000;
/** How far back a player decodes before a seek point to settle Opus (the WebM rule for Opus: 80 ms). */
export const OPUS_SEEK_PRE_ROLL_NS = 80_000_000;
/** The longest piece writeWebm takes (a VP9 key frame of 1280x720 is far below it). */
export const WEBM_PIECE_MAX = 16 * 1024 * 1024;

const ID = {
  EBML: [0x1a, 0x45, 0xdf, 0xa3], EBMLVersion: [0x42, 0x86], EBMLReadVersion: [0x42, 0xf7], EBMLMaxIDLength: [0x42, 0xf2],
  EBMLMaxSizeLength: [0x42, 0xf3], DocType: [0x42, 0x82], DocTypeVersion: [0x42, 0x87], DocTypeReadVersion: [0x42, 0x85],
  Segment: [0x18, 0x53, 0x80, 0x67], SeekHead: [0x11, 0x4d, 0x9b, 0x74], Seek: [0x4d, 0xbb], SeekID: [0x53, 0xab], SeekPosition: [0x53, 0xac],
  Info: [0x15, 0x49, 0xa9, 0x66], TimestampScale: [0x2a, 0xd7, 0xb1], MuxingApp: [0x4d, 0x80], WritingApp: [0x57, 0x41], Duration: [0x44, 0x89],
  Tracks: [0x16, 0x54, 0xae, 0x6b], TrackEntry: [0xae], TrackNumber: [0xd7], TrackUID: [0x73, 0xc5], TrackType: [0x83], FlagLacing: [0x9c],
  CodecID: [0x86], CodecPrivate: [0x63, 0xa2], CodecDelay: [0x56, 0xaa], SeekPreRoll: [0x56, 0xbb], DefaultDuration: [0x23, 0xe3, 0x83],
  Video: [0xe0], PixelWidth: [0xb0], PixelHeight: [0xba], Audio: [0xe1], SamplingFrequency: [0xb5], Channels: [0x9f],
  Cues: [0x1c, 0x53, 0xbb, 0x6b], CuePoint: [0xbb], CueTime: [0xb3], CueTrackPositions: [0xb7], CueTrack: [0xf7], CueClusterPosition: [0xf1],
  Cluster: [0x1f, 0x43, 0xb6, 0x75], Timestamp: [0xe7], SimpleBlock: [0xa3],
} as const;

function cat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
/** An element's size in the fewest bytes (a size of all ones is reserved for "unknown", so it is never written). */
export function ebmlSize(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("an element size is a whole number");
  for (let len = 1; len <= 8; len++) {
    if (n < 2 ** (7 * len) - 1) {
      const b = new Uint8Array(len);
      let v = n;
      for (let i = len - 1; i >= 0; i--) { b[i] = v % 256; v = Math.floor(v / 256); }
      b[0] |= 1 << (8 - len);
      return b;
    }
  }
  throw new Error("an element is too large");
}
function el(id: readonly number[], ...body: Uint8Array[]): Uint8Array {
  const d = cat(body);
  return cat([new Uint8Array(id), ebmlSize(d.length), d]);
}
/** An unsigned number in the fewest bytes (at least one). */
function uint(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("an unsigned number is a whole number");
  const b: number[] = [];
  do { b.unshift(n % 256); n = Math.floor(n / 256); } while (n > 0);
  return new Uint8Array(b);
}
/** An unsigned number in exactly 8 bytes, so a position written before the positions are known keeps its size. */
function uint8(n: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n));
  return b;
}
function f64(x: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, x);
  return b;
}
function ascii(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0) & 0x7f);
}

/** The OpusHead a WebM's Opus track carries (RFC 7845, mapping family 0: one or two channels). The input rate is said as
 *  48 kHz, which is what the pieces decode at. */
export function opusHead(channels: 1 | 2, preSkip: number): Uint8Array {
  const b = new Uint8Array(19);
  b.set(ascii("OpusHead"), 0);
  b[8] = 1; b[9] = channels;
  new DataView(b.buffer).setUint16(10, preSkip, true);
  new DataView(b.buffer).setUint32(12, OPUS_RATE, true);
  return b;   // output gain 0, mapping family 0
}

/** Why `o` cannot be written, or null. Every rule writeWebm leans on. */
export function webmInputRefusal(o: WebmInput): string | null {
  if (!o || typeof o !== "object") return "no input";
  if (!Number.isInteger(o.w) || !Number.isInteger(o.h) || o.w < 16 || o.h < 16 || o.w > 4096 || o.h > 4096) return "the size is not a video's";
  if (!Number.isInteger(o.fps) || o.fps < 1 || o.fps > 120) return "the frames a second are not a video's";
  if (!Array.isArray(o.video) || !o.video.length) return "there are no video pieces";
  const pieces = (list: WebmPiece[], what: string): string | null => {
    let last = -1;
    for (const [i, p] of list.entries()) {
      if (!p || !(p.data instanceof Uint8Array) || !p.data.length) return `${what} piece ${i + 1} is empty`;
      if (p.data.length > WEBM_PIECE_MAX) return `${what} piece ${i + 1} is too large`;
      if (!Number.isSafeInteger(p.t) || p.t < 0 || p.t <= last) return `${what} piece ${i + 1} is out of time order`;
      last = p.t;
    }
    return null;
  };
  const v = pieces(o.video, "video");
  if (v) return v;
  if (o.video[0].key !== true) return "the first video piece is not a key frame";
  if (o.sound) {
    if (o.sound.channels !== 1 && o.sound.channels !== 2) return "the sound has neither one channel nor two";
    if (!Number.isInteger(o.sound.preSkip) || o.sound.preSkip < 0 || o.sound.preSkip > 65535) return "the sound's pre-skip is not an Opus one";
    if (!Array.isArray(o.sound.pieces) || !o.sound.pieces.length) return "the sound has no pieces";
    const a = pieces(o.sound.pieces, "sound");
    if (a) return a;
  }
  return null;
}

/** The milliseconds a piece's microseconds are written as. */
const msOf = (us: number) => Math.round(us / 1000);

/** The file's bytes. Throws, with the reason, on an input webmInputRefusal refuses. */
export function writeWebm(o: WebmInput): Uint8Array {
  const why = webmInputRefusal(o);
  if (why) throw new Error(why);
  const head = el(ID.EBML,
    el(ID.EBMLVersion, uint(1)), el(ID.EBMLReadVersion, uint(1)), el(ID.EBMLMaxIDLength, uint(4)), el(ID.EBMLMaxSizeLength, uint(8)),
    el(ID.DocType, ascii("webm")), el(ID.DocTypeVersion, uint(4)), el(ID.DocTypeReadVersion, uint(2)));
  const frameMs = 1000 / o.fps;
  const lastV = o.video[o.video.length - 1];
  const sound = o.sound;
  const lastA = sound ? sound.pieces[sound.pieces.length - 1] : null;
  // The video lasts its frames; the sound was cut to it before it got here, and its last 20 ms piece may run past by less.
  const durMs = lastV.t / 1000 + frameMs;
  const info = el(ID.Info, el(ID.TimestampScale, uint(1_000_000)), el(ID.MuxingApp, ascii(WEBM_APP)), el(ID.WritingApp, ascii(WEBM_APP)), el(ID.Duration, f64(durMs)));
  const tracks = el(ID.Tracks,
    el(ID.TrackEntry, el(ID.TrackNumber, uint(1)), el(ID.TrackUID, uint(1)), el(ID.TrackType, uint(1)), el(ID.FlagLacing, uint(0)),
      el(ID.CodecID, ascii("V_VP9")), el(ID.DefaultDuration, uint(Math.round(1e9 / o.fps))),
      el(ID.Video, el(ID.PixelWidth, uint(o.w)), el(ID.PixelHeight, uint(o.h)))),
    ...(sound ? [el(ID.TrackEntry, el(ID.TrackNumber, uint(2)), el(ID.TrackUID, uint(2)), el(ID.TrackType, uint(2)), el(ID.FlagLacing, uint(0)),
      el(ID.CodecID, ascii("A_OPUS")), el(ID.CodecDelay, uint(Math.round(sound.preSkip * 1e9 / OPUS_RATE))), el(ID.SeekPreRoll, uint(OPUS_SEEK_PRE_ROLL_NS)),
      el(ID.CodecPrivate, opusHead(sound.channels, sound.preSkip)),
      el(ID.Audio, el(ID.SamplingFrequency, f64(OPUS_RATE)), el(ID.Channels, uint(sound.channels))))] : []));
  // Every block in time order; on the same millisecond the video comes first, so a Cluster opened at a key frame holds it.
  type Block = { trk: 1 | 2; ms: number; key: boolean; data: Uint8Array };
  const blocks: Block[] = [
    ...o.video.map((p): Block => ({ trk: 1, ms: msOf(p.t), key: p.key === true, data: p.data })),
    ...(sound ? sound.pieces.map((p): Block => ({ trk: 2, ms: msOf(p.t), key: true, data: p.data })) : []),
  ].sort((x, y) => x.ms - y.ms || x.trk - y.trk);
  const clusters: { ms: number; cue: boolean; parts: Uint8Array[] }[] = [];
  for (const b of blocks) {
    let c = clusters[clusters.length - 1];
    if (!c || (b.trk === 1 && b.key && c.parts.length) || b.ms - c.ms > WEBM_CLUSTER_MAX_MS) {
      c = { ms: b.ms, cue: b.trk === 1 && b.key, parts: [] };
      clusters.push(c);
    }
    const rel = b.ms - c.ms;
    c.parts.push(el(ID.SimpleBlock, new Uint8Array([0x80 | b.trk, (rel >> 8) & 0xff, rel & 0xff, b.key ? 0x80 : 0]), b.data));
  }
  const clusterBytes = clusters.map((c) => el(ID.Cluster, el(ID.Timestamp, uint(c.ms)), ...c.parts));
  const cued = clusters.map((c, i) => ({ c, i })).filter((x) => x.c.cue);
  // Positions are counted from the start of the Segment's body. Every position is written in 8 bytes, so the SeekHead
  // and the Cues have their size before any position is known.
  const seekEntry = (id: readonly number[], pos: number) => el(ID.Seek, el(ID.SeekID, new Uint8Array(id)), el(ID.SeekPosition, uint8(pos)));
  const cuePoint = (ms: number, pos: number) => el(ID.CuePoint, el(ID.CueTime, uint8(ms)), el(ID.CueTrackPositions, el(ID.CueTrack, uint(1)), el(ID.CueClusterPosition, uint8(pos))));
  const seekSize = el(ID.SeekHead, seekEntry(ID.Info, 0), seekEntry(ID.Tracks, 0), seekEntry(ID.Cues, 0)).length;
  const cuesSize = el(ID.Cues, ...cued.map((x) => cuePoint(x.c.ms, 0))).length;
  const infoAt = seekSize, tracksAt = infoAt + info.length, cuesAt = tracksAt + tracks.length;
  const pos: number[] = [];
  let at = cuesAt + cuesSize;
  for (const cb of clusterBytes) { pos.push(at); at += cb.length; }
  const seek = el(ID.SeekHead, seekEntry(ID.Info, infoAt), seekEntry(ID.Tracks, tracksAt), seekEntry(ID.Cues, cuesAt));
  const cues = el(ID.Cues, ...cued.map((x) => cuePoint(x.c.ms, pos[x.i])));
  if (seek.length !== seekSize || cues.length !== cuesSize) throw new Error("the index changed size while it was written");
  return cat([head, el(ID.Segment, seek, info, tracks, cues, ...clusterBytes)]);
}
