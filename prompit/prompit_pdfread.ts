// prompit_pdfread.ts
// The PDF text/metadata reader child: extracts `pdf-info` (pages, sizes, metadata, outline, text density) and
// `pdf-read` (page-by-page layout-ordered text, stripping hidden/invisible prompt-injection runs) from ONE staged
// .pdf using PROMPIT's vendored, signed PDF.js (prompit_pdf.mjs + prompit_pdf_worker.mjs) — with NO headless Chrome.
//
// Never imported by prompit_server.ts. prompit_pdf.ts starts it as its own confined Deno process:
//   deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1
//     --v8-flags=--max-old-space-size=512 --allow-read=<job>,<pdf.mjs>,<pdf_worker.mjs>
//     prompit_pdfread.ts <in.pdf> <ask.json>
// No write, net, run, env, ffi or sys access. Every PDF is treated as hostile input: scripting, eval, XFA,
// auto-fetch, streaming, range requests and system fonts are all off.
//
// Outputs one JSON line on stdout matching prompit_pdf.ts's parsePdfResult header shape:
//   {"ok":true,"pages":N,...} or {"ok":false,"error":"..."}.

/** Caps pinned equal to prompit_config.ts / prompit_pdf.ts (this child imports nothing from the server). */
export const PDF_READ_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const PDF_READ_PAGES_MAX = 20;
export const PDF_READ_MAX_CHARS = 24_000;
export const PDF_PAGE_MAX_CHARS = 8_000;
export const PDF_OUTLINE_MAX = 100;
export const PDF_SIZES_MAX = 50;

interface PdfTextItem {
  str?: string;
  hasEOL?: boolean;
  width?: number;
  transform?: number[];
}
interface PdfOutlineNode {
  title?: string;
  items?: PdfOutlineNode[];
}
interface PdfPageProxy {
  view: number[];
  getViewport(o: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: PdfTextItem[] }>;
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
}
interface PdfDocProxy {
  numPages: number;
  getMetadata(): Promise<{ info?: Record<string, unknown> }>;
  getOutline(): Promise<PdfOutlineNode[] | null>;
  getPage(n: number): Promise<PdfPageProxy>;
  destroy?: () => Promise<void>;
}
interface PdfJsLib {
  GlobalWorkerOptions: { workerSrc: string };
  OPS: { save: number; restore: number; setTextRenderingMode: number; showText: number; showSpacedText: number };
  getDocument(opts: Record<string, unknown>): { promise: Promise<PdfDocProxy> };
}

interface PdfAsk {
  op: "info" | "read";
  pages?: number[];
  max?: number;
  pageMax?: number;
  sizesMax?: number;
  outlineMax?: number;
  densityPages?: number;
}

const clip = (s: unknown, n: number): string => {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n) : t;
};

/** Text drawn in invisible rendering mode (3 = neither fill nor stroke, 7 = clip only), collected per page so
 *  hidden prompt-injection runs are left out and counted. */
async function hiddenRuns(pg: PdfPageProxy, O: PdfJsLib["OPS"]): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const ops = await pg.getOperatorList();
    let mode = 0;
    const stack: number[] = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const f = ops.fnArray[i];
      const a = ops.argsArray[i] as unknown[];
      if (f === O.save) stack.push(mode);
      else if (f === O.restore) mode = stack.length ? stack.pop()! : 0;
      else if (f === O.setTextRenderingMode && Array.isArray(a)) mode = Number(a[0]) || 0;
      else if ((f === O.showText || f === O.showSpacedText) && (mode === 3 || mode === 7) && Array.isArray(a)) {
        let s = "";
        const gl = Array.isArray(a[0]) ? a[0] : [];
        for (let g = 0; g < gl.length; g++) {
          const x = gl[g] as { unicode?: unknown } | null;
          if (x && typeof x === "object" && typeof x.unicode === "string") s += x.unicode;
        }
        s = s.trim();
        if (s) out.add(s);
      }
    }
  } catch {
    // Some malformed pages fail getOperatorList while getTextContent succeeds; off-page and <1pt checks still run.
  }
  return out;
}

function offPage(tr: number[], vb: number[]): boolean {
  const x = tr[4], y = tr[5];
  return x < vb[0] - 1 || y < vb[1] - 1 || x > vb[2] + 1 || y > vb[3] + 1;
}

/** Extract visible text from one page, preserving line breaks and word/column spaces from item coordinates
 *  while stripping hidden runs (invisible render mode, <1pt font, or positioned outside the page box). */
async function pageText(pg: PdfPageProxy, O: PdfJsLib["OPS"], pageMax: number): Promise<{ text: string; hidden: number; cut: boolean }> {
  const tc = await pg.getTextContent();
  const hid = await hiddenRuns(pg, O);
  const vb = pg.view;
  const parts: string[] = [];
  let hidden = 0;
  let prevY: number | null = null;
  let prevEndX: number | null = null;
  let prevTail = "";
  let accLen = 0;
  for (const t of tc.items) {
    if (typeof t.str !== "string") continue;
    const tr = Array.isArray(t.transform) && t.transform.length >= 6 ? t.transform : [1, 0, 0, 1, vb[0], vb[1]];
    const size = Math.hypot(tr[2], tr[3]);
    const trimmed = t.str.trim();
    if (trimmed && (!Number.isFinite(size) || size < 1 || offPage(tr, vb) || hid.has(trimmed))) {
      hidden++;
      continue;
    }
    const x = tr[4], y = tr[5];
    const h = size || 10;
    if (prevY !== null && Math.abs(y - prevY) > h * 0.5) {
      if (prevTail !== "\n") { parts.push("\n"); accLen++; prevTail = "\n"; }
    } else if (
      prevEndX !== null && x - prevEndX > h * 0.25 &&
      prevTail !== "" && !/\s/.test(prevTail) && !/^\s/.test(t.str) && t.str.length > 0
    ) {
      parts.push(" ");
      accLen++;
      prevTail = " ";
    }
    if (t.str.length > 0) {
      parts.push(t.str);
      accLen += t.str.length;
      prevTail = t.str[t.str.length - 1];
    }
    if (t.hasEOL && prevTail !== "\n") {
      parts.push("\n");
      accLen++;
      prevTail = "\n";
    }
    if (accLen > pageMax * 4) break;
    prevY = y;
    prevEndX = x + (typeof t.width === "number" && Number.isFinite(t.width) ? t.width : 0);
  }
  const clean = parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const cut = clean.length > pageMax;
  return { text: cut ? clean.slice(0, pageMax) : clean, hidden, cut };
}

async function run(file: string, askFile: string): Promise<Record<string, unknown>> {
  const st = Deno.lstatSync(file);
  if (st.isSymlink) return { ok: false, error: "the PDF is a symlink" };
  if (!st.isFile || st.size <= 0) return { ok: false, error: "the PDF is empty" };
  if (st.size > PDF_READ_MAX_FILE_BYTES) return { ok: false, error: `the PDF is larger than ${PDF_READ_MAX_FILE_BYTES / 1048576} MB` };
  const rawAsk = JSON.parse(Deno.readTextFileSync(askFile)) as PdfAsk;
  if (!rawAsk || (rawAsk.op !== "info" && rawAsk.op !== "read")) return { ok: false, error: "unknown PDF reader operation" };
  const max = Math.min(PDF_READ_MAX_CHARS, Math.max(1, Number(rawAsk.max) || PDF_READ_MAX_CHARS));
  const pageMax = Math.min(PDF_PAGE_MAX_CHARS, Math.max(1, Number(rawAsk.pageMax) || PDF_PAGE_MAX_CHARS));
  const sizesMax = Math.min(PDF_SIZES_MAX, Math.max(1, Number(rawAsk.sizesMax) || PDF_SIZES_MAX));
  const outlineMax = Math.min(PDF_OUTLINE_MAX, Math.max(1, Number(rawAsk.outlineMax) || PDF_OUTLINE_MAX));
  const densityPages = Math.min(PDF_READ_PAGES_MAX, Math.max(1, Number(rawAsk.densityPages) || PDF_READ_PAGES_MAX));

  const P = await import(new URL("./prompit_pdf.mjs", import.meta.url).href) as PdfJsLib;
  P.GlobalWorkerOptions.workerSrc = new URL("./prompit_pdf_worker.mjs", import.meta.url).href;

  const data = Deno.readFileSync(file);
  let doc: PdfDocProxy;
  try {
    doc = await P.getDocument({
      data,
      isEvalSupported: false,
      enableScripting: false,
      disableAutoFetch: true,
      disableStream: true,
      disableRange: true,
      // Non-fatal font/hint warnings (common in real-world manuals) should not abort valid text extraction;
      // corrupt headers and encrypted PDFs still throw InvalidPDFException / PasswordException here.
      stopAtErrors: false,
      useSystemFonts: false,
      disableFontFace: true,
      enableXfa: false,
      verbosity: 0,
    }).promise;
  } catch (e) {
    const err = e as { name?: string; message?: string };
    return { ok: false, error: err?.name === "PasswordException" ? "the PDF is password-protected" : `PDF.js could not open it: ${clip(err?.message || e, 120)}` };
  }

  try {
    const n = doc.numPages;
    if (rawAsk.op === "info") {
      const metaRaw: Record<string, unknown> = (await doc.getMetadata().catch(() => ({ info: {} as Record<string, unknown> }))).info ?? {};
      const meta: Record<string, string> = {};
      for (const k of ["Title", "Author", "Subject", "Creator", "Producer"]) {
        const v = metaRaw[k];
        if (typeof v === "string" && v.trim()) meta[k] = clip(v, 200);
      }
      const sizes: [number, number][] = [];
      for (let k = 1; k <= Math.min(n, sizesMax); k++) {
        const pg = await doc.getPage(k);
        const vp = pg.getViewport({ scale: 1 });
        sizes.push([Math.round(vp.width), Math.round(vp.height)]);
      }
      const ol = await doc.getOutline().catch(() => null);
      const flat: [number, string][] = [];
      const walk = (items: PdfOutlineNode[] | null | undefined, d: number) => {
        for (let i = 0; items && i < items.length && flat.length < outlineMax; i++) {
          flat.push([d, clip(items[i].title, 200)]);
          if (d < 6) walk(items[i].items, d + 1);
        }
      };
      walk(ol, 0);
      let texted = 0;
      const looked = Math.min(n, densityPages);
      for (let k = 1; k <= looked; k++) {
        const tc = await (await doc.getPage(k)).getTextContent();
        let chars = 0;
        for (const it of tc.items) chars += (it.str ?? "").trim().length;
        if (chars >= 8) texted++;
      }
      return { ok: true, pages: n, meta, encrypted: !!metaRaw.EncryptFilterName, sizes, outline: flat, texted, looked };
    }

    const pages = Array.isArray(rawAsk.pages) ? rawAsk.pages.filter((p) => Number.isSafeInteger(p) && p >= 1).slice(0, PDF_READ_PAGES_MAX) : [1, 2, 3, 4, 5];
    const text: [number, string, number, number][] = [];
    let total = 0;
    for (const p of pages) {
      if (p > n) continue;
      const pt = await pageText(await doc.getPage(p), P.OPS, pageMax);
      let cut = pt.cut;
      let s = pt.text;
      if (total + s.length > max) {
        s = s.slice(0, Math.max(0, max - total));
        cut = true;
      }
      total += s.length;
      text.push([p, s, pt.hidden, cut ? 1 : 0]);
      if (cut && total >= max) break;
    }
    return { ok: true, pages: n, text };
  } finally {
    try { await doc.destroy?.(); } catch { /* ignore */ }
  }
}

if (import.meta.main) {
  const [file, askFile] = Deno.args;
  try {
    if (!file || !askFile) {
      console.log(JSON.stringify({ ok: false, error: "missing file or ask argument" }));
      Deno.exit(1);
    }
    const res = await run(file, askFile);
    console.log(JSON.stringify(res));
    Deno.exit(res.ok === true ? 0 : 1);
  } catch (e) {
    const err = e as { message?: string };
    console.log(JSON.stringify({ ok: false, error: clip(err?.message || e, 200) }));
    Deno.exit(1);
  }
}
