// prompit_gifwriter.ts
// The GIF writer's child (next version, "Prop: Record a page as a GIF"): reads the frames PROMPIT's render took of one page
// (PNG files, frame-00.png to frame-23.png, in one folder beside PROMPIT) and writes ONE GIF file. Nothing else.
//
// It is never imported by the server; prompit_gif.ts starts it as its own process, the way the unpacking child is started
// (prompit_update.ts), with only what one GIF needs:
//
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//            --allow-read=<the frames' folder> --allow-write=<the one GIF file>
//            prompit_gifwriter.ts <the frames' folder> <the GIF file> <the number of frames>
//
// No net, run, env, ffi or sys access, and it imports nothing. A frame is the screenshot of a page a model wrote, so each
// is read as hostile input: a PNG reader for exactly what Chrome writes (8-bit RGB or RGBA, not interlaced, the five
// filters), its size 480 by 360, every chunk's CRC checked, and the unpacked bytes capped at what that size needs. Any
// other PNG is refused. The GIF: one palette of at most 256 colours for the whole of it, no dithering, LZW, 25 centiseconds
// a frame, looping. Pixels that did not change from the frame before are left transparent, and each frame is cropped to
// what changed. Over GIF_MAX_BYTES, every second frame is dropped (50 centiseconds a frame); still over, it refuses.
//
// It says what it did as one JSON line on stdout: {"ok":true,"frames":N,"of":M,"bytes":B,"delay":D,"moved":true|false},
// or {"ok":false,"error":"..."}.

/** The size every frame must be: the recording's window (prompit_gif.ts GIF_SIZE; pinned by a test). */
export const GIF_W = 480;
export const GIF_H = 360;
/** The largest GIF written: what a connector sends as a picture (prompit_state.ts CONNECTOR_IMAGE_MAX_BYTES; pinned). */
export const GIF_MAX_BYTES = 4 * 1024 * 1024;
/** A frame's time in the GIF, in centiseconds: the page times are 250 ms apart. */
export const GIF_DELAY_CS = 25;
/** The most frames one GIF is made from (prompit_gif.ts GIF_FRAMES; pinned). */
export const GIF_MAX_FRAMES = 24;
/** The largest PNG file read for one frame. A 480 by 360 screenshot is far under it. */
export const PNG_MAX_FILE = 4 * 1024 * 1024;

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

let crcTable: Uint32Array | null = null;
function crc32(b: Uint8Array, from: number, to: number): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

/** The packed picture data goes to the inflater this many bytes at a time, each piece only when it asks for the next. */
const INFLATE_SLICE_BYTES = 4096;

/** Inflate a zlib stream (PNG's IDAT) to exactly `want` bytes; null when it is not a zlib stream, or gives more or fewer.
 *  The packed bytes are handed over a slice at a time, pulled as the loop below takes what came out, so data built to
 *  inflate without end is stopped at the first piece past `want`: handed over in one piece, all of it is inflated
 *  before the first count. `fed` counts the packed bytes handed over, so the suite can see that it is stopped early. */
export async function inflateExactly(data: Uint8Array<ArrayBuffer>, want: number, fed?: { bytes: number }): Promise<Uint8Array | null> {
  const out = new Uint8Array(want);
  let at = 0;
  let from = 0;
  const packed = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(c) {
      if (from >= data.length) { c.close(); return; }
      const slice = data.subarray(from, from + INFLATE_SLICE_BYTES);
      from += slice.length;
      if (fed) fed.bytes = from;
      c.enqueue(slice);
    },
  }, { highWaterMark: 0 });
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    reader = packed.pipeThrough(new DecompressionStream("deflate")).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > want) { try { await reader.cancel(); } catch { /* closed */ } return null; }
      out.set(value, at);
      at += value.length;
    }
  } catch { return null; }
  return at === want ? out : null;
}

/** One frame: Chrome's PNG to RGB bytes (w*h*3), or why it is not a frame this writer takes. */
export async function decodePng(b: Uint8Array, w = GIF_W, h = GIF_H): Promise<Uint8Array | { error: string }> {
  if (b.length < 8 + 25 + 12 || PNG_SIG.some((x, i) => b[i] !== x)) return { error: "not a PNG file" };
  let at = 8;
  let ihdr: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let idatLen = 0;
  let ended = false;
  while (at + 12 <= b.length) {
    const len = u32(b, at);
    if (len > b.length - at - 12) return { error: "a PNG chunk runs past the end of the file" };
    const type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return { error: "a PNG chunk has no proper type" };
    if (crc32(b, at + 4, at + 8 + len) !== u32(b, at + 8 + len)) return { error: `the PNG chunk ${type} fails its CRC` };
    const data = b.subarray(at + 8, at + 8 + len);
    if (!ihdr && type !== "IHDR") return { error: "the PNG does not start with its header" };
    if (type === "IHDR") {
      if (ihdr || len !== 13) return { error: "the PNG header is not one of 13 bytes" };
      ihdr = data;
    } else if (type === "IDAT") {
      idat.push(data);
      idatLen += len;
    } else if (type === "IEND") { ended = true; break; }
    // Any other critical chunk (an uppercase first letter: PLTE among them) is one this writer does not take.
    else if (type.charCodeAt(0) < 0x61) return { error: `the PNG holds a ${type} chunk, which a screenshot does not` };
    at += 12 + len;
  }
  if (!ihdr || !ended || !idatLen) return { error: "the PNG is incomplete" };
  const pw = u32(ihdr, 0), ph = u32(ihdr, 4), depth = ihdr[8], color = ihdr[9];
  if (pw !== w || ph !== h) return { error: `the frame is ${pw} by ${ph}, not ${w} by ${h}` };
  if (depth !== 8 || (color !== 2 && color !== 6)) return { error: "the PNG is not 8-bit RGB or RGBA" };
  if (ihdr[10] !== 0 || ihdr[11] !== 0) return { error: "the PNG uses an unknown compression or filter method" };
  if (ihdr[12] !== 0) return { error: "the PNG is interlaced" };
  const bpp = color === 6 ? 4 : 3;
  const stride = w * bpp;
  const joined = new Uint8Array(idatLen);
  let o = 0;
  for (const d of idat) { joined.set(d, o); o += d.length; }
  const raw = await inflateExactly(joined, h * (stride + 1));
  if (!raw) return { error: "the PNG's image data does not unpack to its size" };
  const rgb = new Uint8Array(w * h * 3);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, up = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += up;
      else if (f === 3) v += (a + up) >> 1;
      else if (f === 4) {
        const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      } else if (f !== 0) return { error: `the PNG uses filter ${f}, which does not exist` };
      cur[x] = v & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const s = x * bpp, d = (y * w + x) * 3;
      rgb[d] = cur[s]; rgb[d + 1] = cur[s + 1]; rgb[d + 2] = cur[s + 2];
    }
    const t = prev; prev = cur; cur = t;
  }
  return rgb;
}

/** The palette for all the frames, and each frame's pixels as indexes into it. `transparent` is the index left free for
 *  "unchanged", or -1 when the frames use all 256 colours (then a changed area is drawn whole). With 255 colours or fewer
 *  the palette is exact; with more, a median cut over the colours at five bits a channel, the same input always giving the
 *  same palette, and each pixel takes its nearest colour (no dithering). */
export function paletteOf(frames: Uint8Array[]): { palette: Uint8Array; transparent: number; idx: Uint8Array[]; exact: boolean } {
  const seen = new Map<number, number>();
  outer: for (const f of frames) {
    for (let i = 0; i < f.length; i += 3) {
      const c = (f[i] << 16) | (f[i + 1] << 8) | f[i + 2];
      if (!seen.has(c)) { seen.set(c, 0); if (seen.size > 256) break outer; }
    }
  }
  if (seen.size <= 256) {
    const colors = [...seen.keys()].sort((a, b) => a - b);
    colors.forEach((c, i) => seen.set(c, i));
    const palette = new Uint8Array(colors.length * 3);
    colors.forEach((c, i) => { palette[i * 3] = c >> 16; palette[i * 3 + 1] = (c >> 8) & 0xff; palette[i * 3 + 2] = c & 0xff; });
    const idx = frames.map((f) => {
      const out = new Uint8Array(f.length / 3);
      for (let i = 0, p = 0; i < f.length; i += 3, p++) out[p] = seen.get((f[i] << 16) | (f[i + 1] << 8) | f[i + 2])!;
      return out;
    });
    return { palette, transparent: colors.length < 256 ? colors.length : -1, idx, exact: true };
  }
  // A histogram at five bits a channel, then a median cut into at most 255 boxes.
  const hist = new Uint32Array(32768);
  const bucket = (f: Uint8Array, i: number) => ((f[i] >> 3) << 10) | ((f[i + 1] >> 3) << 5) | (f[i + 2] >> 3);
  for (const f of frames) for (let i = 0; i < f.length; i += 3) hist[bucket(f, i)]++;
  const used: number[] = [];
  for (let k = 0; k < 32768; k++) if (hist[k]) used.push(k);
  const ch = (k: number, c: number) => c === 0 ? k >> 10 : c === 1 ? (k >> 5) & 31 : k & 31;
  type Box = { keys: number[]; count: number; range: number; axis: number };
  const boxOf = (keys: number[]): Box => {
    let count = 0;
    const lo = [31, 31, 31], hi = [0, 0, 0];
    for (const k of keys) {
      count += hist[k];
      for (let c = 0; c < 3; c++) { const v = ch(k, c); if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; }
    }
    let axis = 0;
    for (let c = 1; c < 3; c++) if (hi[c] - lo[c] > hi[axis] - lo[axis]) axis = c;
    return { keys, count, range: hi[axis] - lo[axis], axis };
  };
  const boxes: Box[] = [boxOf(used)];
  while (boxes.length < 255) {
    // The box to split: the most pixels times its widest side; ties go to the first, so the cut is always the same.
    let pick = -1, best = 0;
    boxes.forEach((b, i) => { const s = b.count * b.range; if (b.keys.length > 1 && s > best) { best = s; pick = i; } });
    if (pick < 0) break;
    const b = boxes[pick];
    const keys = [...b.keys].sort((x, y) => ch(x, b.axis) - ch(y, b.axis) || x - y);
    let acc = 0, cut = 1;
    for (let i = 0; i < keys.length - 1; i++) { acc += hist[keys[i]]; if (acc * 2 >= b.count) { cut = i + 1; break; } cut = i + 1; }
    boxes.splice(pick, 1, boxOf(keys.slice(0, cut)), boxOf(keys.slice(cut)));
  }
  const palette = new Uint8Array(boxes.length * 3);
  boxes.forEach((b, i) => {
    let r = 0, g = 0, bl = 0;
    for (const k of b.keys) { const n = hist[k]; r += n * ((ch(k, 0) << 3) | 4); g += n * ((ch(k, 1) << 3) | 4); bl += n * ((ch(k, 2) << 3) | 4); }
    palette[i * 3] = Math.round(r / b.count); palette[i * 3 + 1] = Math.round(g / b.count); palette[i * 3 + 2] = Math.round(bl / b.count);
  });
  const near = new Int16Array(32768).fill(-1);
  for (const k of used) {
    const r = (ch(k, 0) << 3) | 4, g = (ch(k, 1) << 3) | 4, bl = (ch(k, 2) << 3) | 4;
    let bi = 0, bd = Infinity;
    for (let i = 0; i < boxes.length; i++) {
      const dr = palette[i * 3] - r, dg = palette[i * 3 + 1] - g, db = palette[i * 3 + 2] - bl, d = dr * dr + dg * dg + db * db;
      if (d < bd) { bd = d; bi = i; }
    }
    near[k] = bi;
  }
  const idx = frames.map((f) => {
    const out = new Uint8Array(f.length / 3);
    for (let i = 0, p = 0; i < f.length; i += 3, p++) out[p] = near[bucket(f, i)];
    return out;
  });
  return { palette, transparent: boxes.length, idx, exact: false };
}

const lzwCodes = new Int32Array(4096 * 256);
const lzwGen = new Int32Array(4096 * 256);
let lzwGeneration = 0;

/** GIF's LZW for one image's indexes, packed in sub-blocks of at most 255 bytes, with the minimum code size first. */
export function lzw(px: Uint8Array, minSize: number): Uint8Array {
  const out: number[] = [minSize];
  const block: number[] = [];
  let acc = 0, bits = 0;
  const flushBlock = () => { if (block.length) { out.push(block.length, ...block); block.length = 0; } };
  const emit = (code: number, size: number) => {
    acc |= code << bits; bits += size;
    while (bits >= 8) { block.push(acc & 0xff); acc >>>= 8; bits -= 8; if (block.length === 255) flushBlock(); }
  };
  const clear = 1 << minSize, eoi = clear + 1;
  // The table, cleared by a new generation rather than by refilling a million entries; one for every call.
  const codes = lzwCodes, gen = lzwGen;
  let g = ++lzwGeneration, next = eoi + 1, size = minSize + 1;
  emit(clear, size);
  if (!px.length) { emit(eoi, size); if (bits > 0) block.push(acc & 0xff); flushBlock(); out.push(0); return Uint8Array.from(out); }
  let cur = px[0];
  for (let i = 1; i < px.length; i++) {
    const k = px[i];
    const key = (cur << 8) | k;
    if (gen[key] === g) { cur = codes[key]; continue; }
    emit(cur, size);
    if (next === 4096) { emit(clear, size); g = ++lzwGeneration; next = eoi + 1; size = minSize + 1; }
    else {
      if (next >= 1 << size) size++;
      codes[key] = next++; gen[key] = g;
    }
    cur = k;
  }
  emit(cur, size);
  emit(eoi, size);
  if (bits > 0) block.push(acc & 0xff);
  flushBlock();
  out.push(0);
  return Uint8Array.from(out);
}

/** The GIF of indexed frames. A frame identical to the one before adds its time to that one. `delayCs` is each frame's
 *  time. Returns the bytes and how many frames it holds. */
export function encodeGif(idx: Uint8Array[], palette: Uint8Array, transparent: number, delayCs: number, w = GIF_W, h = GIF_H): { bytes: Uint8Array; frames: number } {
  const colors = palette.length / 3 + (transparent >= 0 ? 1 : 0);
  let tableBits = 1;
  while ((1 << tableBits) < colors) tableBits++;
  const minSize = Math.max(2, tableBits);
  const parts: Uint8Array[] = [];
  const head = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, w & 0xff, w >> 8, h & 0xff, h >> 8, 0x80 | 0x70 | (tableBits - 1), 0, 0];
  const table = new Uint8Array((1 << tableBits) * 3);
  table.set(palette);
  parts.push(Uint8Array.from(head), table);
  // Looping for ever (the NETSCAPE2.0 extension).
  parts.push(Uint8Array.from([0x21, 0xff, 0x0b, ...[..."NETSCAPE2.0"].map((c) => c.charCodeAt(0)), 0x03, 0x01, 0x00, 0x00, 0x00]));
  type Frame = { x: number; y: number; fw: number; fh: number; px: Uint8Array; delay: number; trans: boolean };
  const frames: Frame[] = [];
  for (let n = 0; n < idx.length; n++) {
    const cur = idx[n];
    if (n === 0) { frames.push({ x: 0, y: 0, fw: w, fh: h, px: cur, delay: delayCs, trans: false }); continue; }
    const prev = idx[n - 1];
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        if (cur[row + x] !== prev[row + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
    }
    if (x1 < 0) { frames[frames.length - 1].delay += delayCs; continue; }
    const fw = x1 - x0 + 1, fh = y1 - y0 + 1;
    const px = new Uint8Array(fw * fh);
    for (let y = 0; y < fh; y++) {
      for (let x = 0; x < fw; x++) {
        const p = (y0 + y) * w + x0 + x;
        px[y * fw + x] = transparent >= 0 && cur[p] === prev[p] ? transparent : cur[p];
      }
    }
    frames.push({ x: x0, y: y0, fw, fh, px, delay: delayCs, trans: transparent >= 0 });
  }
  for (const f of frames) {
    // Disposal 1 (leave it in place), so a transparent pixel shows the frame before; the delay; the transparent index.
    const d = Math.min(65535, f.delay);
    parts.push(Uint8Array.from([0x21, 0xf9, 0x04, (1 << 2) | (f.trans ? 1 : 0), d & 0xff, d >> 8, f.trans ? transparent : 0, 0x00]));
    parts.push(Uint8Array.from([0x2c, f.x & 0xff, f.x >> 8, f.y & 0xff, f.y >> 8, f.fw & 0xff, f.fw >> 8, f.fh & 0xff, f.fh >> 8, 0x00]));
    parts.push(lzw(f.px, minSize));
  }
  parts.push(Uint8Array.from([0x3b]));
  let len = 0;
  for (const p of parts) len += p.length;
  const bytes = new Uint8Array(len);
  let at = 0;
  for (const p of parts) { bytes.set(p, at); at += p.length; }
  return { bytes, frames: frames.length };
}

/** The GIF of RGB frames, within `cap`: all of them at GIF_DELAY_CS; over the cap, every second one at twice the time;
 *  still over, why not. */
export function gifOf(rgb: Uint8Array[], cap = GIF_MAX_BYTES, w = GIF_W, h = GIF_H): { bytes: Uint8Array; frames: number; delay: number } | { error: string } {
  if (!rgb.length) return { error: "no frames" };
  let size = 0;
  for (const [set, delay] of [[rgb, GIF_DELAY_CS], [rgb.filter((_, i) => i % 2 === 0), GIF_DELAY_CS * 2]] as const) {
    const p = paletteOf(set as Uint8Array[]);
    const g = encodeGif(p.idx, p.palette, p.transparent, delay, w, h);
    if (g.bytes.length <= cap) return { bytes: g.bytes, frames: g.frames, delay };
    size = g.bytes.length;
    if (rgb.length < 2) break;
  }
  return { error: `the GIF is ${(size / 1048576).toFixed(1)} MB even with every second frame dropped; a picture may be ${(cap / 1048576).toFixed(1)} MB at most` };
}

/** The child's work: the frames' folder, the GIF's path, how many frames. Returns what it says on stdout. */
export async function writeGifFrom(dir: string, out: string, count: number): Promise<Record<string, unknown>> {
  if (!Number.isInteger(count) || count < 1 || count > GIF_MAX_FRAMES) return { ok: false, error: "the number of frames is not 1 to " + GIF_MAX_FRAMES };
  const rgb: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const name = `frame-${String(i).padStart(2, "0")}.png`;
    const path = `${dir.replace(/[\\/]+$/, "")}/${name}`;
    let bytes: Uint8Array;
    try {
      const st = Deno.lstatSync(path);
      if (!st.isFile || st.isSymlink) return { ok: false, error: `${name} is not a plain file` };
      if (st.size > PNG_MAX_FILE) return { ok: false, error: `${name} is larger than a frame may be` };
      bytes = Deno.readFileSync(path);
    } catch { return { ok: false, error: `${name} is not there` }; }
    const f = await decodePng(bytes);
    if (!(f instanceof Uint8Array)) return { ok: false, error: `${name}: ${f.error}` };
    rgb.push(f);
  }
  const g = gifOf(rgb);
  if ("error" in g) return { ok: false, error: g.error };
  try { Deno.writeFileSync(out, g.bytes, { createNew: true }); } catch (e) { return { ok: false, error: `the GIF could not be written (${(e as Error).name})` }; }
  return { ok: true, frames: g.frames, of: count, bytes: g.bytes.length, delay: g.delay, moved: g.frames > 1 };
}

if (import.meta.main) {
  const [dir, out, n] = Deno.args;
  let said: Record<string, unknown>;
  try { said = dir && out ? await writeGifFrom(dir, out, Number(n)) : { ok: false, error: "usage: prompit_gifwriter.ts <frames folder> <gif file> <frames>" }; }
  catch (e) { said = { ok: false, error: `the writer failed: ${(e as Error).message}` }; }
  console.log(JSON.stringify(said));
  Deno.exit(said.ok === true ? 0 : 1);
}
