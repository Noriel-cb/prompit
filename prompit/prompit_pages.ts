// prompit_pages.ts
// The page checker's server side: script-block extraction, the scoped pagecheck child (parse and smoke), the two observations the loop hands the model, and truncateForContext.
//
// Moved out of prompit_server.ts byte-for-byte (v11.57). Nothing here may import
// from prompit_server.ts: the layering only points DOWN, so module init can
// never meet a binding in its temporal dead zone.

import { joinPath, isFile } from "./prompit_core.ts";
import { SCRIPT_DIR, SANDBOX_MEM_MB, SANDBOX_RUN_OUTPUT_CAP, OBS_TRUNCATE } from "./prompit_config.ts";
import { lowTmpDir, spawnScoped } from "./prompit_sandbox.ts";
import { shelfFile } from "./prompit_shelf.ts";

/* --------------------- page check: parse gate and smoke ---------------------
 *
 * The blind spot these close: in Pump and Prop mode the model's JS and HTML
 * are never executed anywhere — sandbox scripts run under Deno with no DOM —
 * so a load-time SyntaxError or a page that throws before first paint ships
 * silently and presents as "panels render, the canvas is blank".
 *
 * prompit_pagecheck.js runs as a child under the loop's full denial set with
 * NO filesystem access at all: blocks travel in on stdin, the verdict comes
 * back as JSON. Parse mode constructs Functions (V8 parses, executes nothing);
 * smoke mode executes classic blocks against a permissive recording DOM stub.
 * Both REPORT into the observation; neither ever refuses a write — the model
 * stops being allowed to not know, and nothing else changes.
 */
export const PAGECHECK_SCRIPT = joinPath(SCRIPT_DIR, "prompit_pagecheck.js");

export const PAGECHECK_TIMEOUT_MS = 8_000;

export const PAGECHECK_MAX_FILES_PER_STEP = 4;

export const PAGECHECK_DENIALS = [
  // The smoke half EXECUTES the page's scripts, so this child needs the same
  // memory ceiling as the sandbox — it was missed when the gate shipped and a
  // bombed page would have hurt the host exactly like a bombed script.
  `--v8-flags=--max-old-space-size=${SANDBOX_MEM_MB}`,
  "--no-prompt", "--no-config", "--deny-net", "--deny-run", "--deny-env", "--deny-sys", "--deny-ffi",
  "--allow-import=127.0.0.1:1",
  // v12.69 (S13): an npm: import is fetched past every flag above without this (prompit_sandbox.ts, sandboxFlags).
  "--no-npm",
];

/** `line` is where the block's code starts in its own file (v11.97): an inline
 *  script sits partway down its page, and a report must name the page's line. */
export interface ScriptBlock { label: string; code: string; module: boolean; line: number; file?: string }

/** Every <script> in an HTML file, with local src= bodies resolved through the
 *  caller's own (guarded) reader. Remote src is reported, never fetched. */
export async function extractScriptBlocks(
  html: string,
  readLocal: (rel: string) => Promise<string | null>,
): Promise<{ blocks: ScriptBlock[]; missing: string[] }> {
  const blocks: ScriptBlock[] = [];
  const missing: string[] = [];
  // v12.75 (review V6): one pass, by index. The regex this was (`<script\b([^>]*)>([\s\S]*?)<\/script>`, case-insensitive)
  // tried its lazy body again from every later "<script" once one was never closed: 160 KB took 760 ms and 2 MB about two
  // minutes, measured. And each inline block's line was counted again from the top of the page. The same blocks come out:
  // the first opening tag with no ">" or no closing tag after it ends the scan, since no later one could close either.
  // (Searched by regex, not on a lower-cased copy: lower-casing can change a string's length, "İ" is two characters lower.)
  const openRe = /<script\b/gi, closeRe = /<\/script>/gi;
  let at = 0, i = 0, counted = 0, lineNo = 1;
  for (;;) {
    openRe.lastIndex = at;
    const o = openRe.exec(html);
    if (!o) break;
    const start = o.index;
    const gt = html.indexOf(">", start + 7);
    if (gt < 0) break;
    closeRe.lastIndex = gt + 1;
    const c = closeRe.exec(html);
    if (!c) break;
    const close = c.index;
    at = close + c[0].length;
    for (; counted < gt + 1; counted++) if (html.charCodeAt(counted) === 10) lineNo++;
    const m = { attrs: html.slice(start + 7, gt), code: html.slice(gt + 1, close), line: lineNo };
    i++;
    const attrs = m.attrs;
    const type = (attrs.match(/type\s*=\s*["']?([\w/+-]+)/i) || [])[1] || "";
    if (type && !/javascript|module/i.test(type)) continue;
    const module = /module/i.test(type);
    const src = (attrs.match(/src\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (src) {
      if (/^(https?:)?\/\//i.test(src)) { missing.push(`${src} (a remote script cannot load in an offline app)`); continue; }
      // The library shelf (v11.81): the Preview and the render serve it, so it
      // resolves here through the same sealed, re-hashed lookup, and is parsed
      // and smoke-loaded like any other script.
      const bare = src.replace(/[?#].*$/, "");
      if (bare.startsWith("/_shelf/")) {
        const bytes = shelfFile(bare.slice("/_shelf/".length));
        if (bytes === null) { missing.push(`${src} (not on the shelf, or not sealed)`); continue; }
        blocks.push({ label: `script src="${src}"`, code: new TextDecoder().decode(bytes), module, line: 1, file: bare });
        continue;
      }
      const body = await readLocal(bare);
      if (body === null) { missing.push(src); continue; }
      blocks.push({ label: `script src="${src}"`, code: body, module, line: 1, file: bare });
    } else if (m.code.trim()) {
      // The code starts right after the opening tag's ">", on that tag's line.
      blocks.push({ label: `inline script ${i}`, code: m.code, module, line: m.line });
    }
  }
  return { blocks, missing };
}

export type PagecheckVerdict = Record<string, unknown> & {
  ok?: boolean;
  problems?: { label: string; error: string; approximate?: boolean; index?: number; line?: number; atEnd?: string }[];
  threw?: { label: string; error: string }[];
  failed?: string;
};

export async function runPagecheck(payload: unknown, signal?: AbortSignal): Promise<PagecheckVerdict | null> {
  if (!isFile(PAGECHECK_SCRIPT)) return null;
  // The smoke half EXECUTES model scripts: Low integrity, like the sandbox.
  const lowTmp = lowTmpDir();
  const res = await spawnScoped(
    [...PAGECHECK_DENIALS, PAGECHECK_SCRIPT], SCRIPT_DIR,
    JSON.stringify(payload), PAGECHECK_TIMEOUT_MS, signal, SANDBOX_RUN_OUTPUT_CAP,
    // modelCode (v12.52): off Windows, inside the memory-capped scope a sandbox script gets.
    lowTmp ? { restricted: true, scratch: lowTmp, modelCode: true } : { modelCode: true },
  );
  if (res.spawnError || res.timedOut || res.code !== 0) {
    return { failed: res.spawnError || (res.timedOut ? "timed out" : res.memoryCapped ? "stopped at the memory limit" : (res.stderr || "").slice(0, 300)) };
  }
  try { return JSON.parse((res.stdout.trim().split("\n").pop()) || ""); } catch { return { failed: "unreadable verdict" }; }
}

/** Parse-gate observations for one just-written file; [] when clean, silent
 *  when the gate itself cannot run — a broken checker must not invent bugs. */
export async function pageParseObservations(
  rel: string,
  content: string,
  readLocal: (rel: string) => Promise<string | null>,
  signal?: AbortSignal,
): Promise<string[]> {
  const lower = rel.toLowerCase();
  const out: string[] = [];
  let payload: unknown = null;
  let blocks: ScriptBlock[] = [];
  if (/\.(js|mjs)$/.test(lower)) {
    const module = /^\s*(import|export)\b/m.test(content);
    blocks = [{ label: rel, code: content, module, line: 1 }];
    payload = { mode: "parse", blocks };
  } else if (/\.html?$/.test(lower)) {
    const ex = await extractScriptBlocks(content, readLocal);
    for (const s of ex.missing) out.push(`[${rel}: <script src="${s}"> does not resolve to a file in the project — the page will load without it]`);
    blocks = ex.blocks;
    if (blocks.length) payload = { mode: "parse", blocks };
  }
  if (!payload) return out;
  const v = await runPagecheck(payload, signal);
  if (!v || v.failed) return out;
  for (const p of v.problems || []) out.push(parseProblemText(rel, p, blocks));
  return out;
}

/** Characters quoted from one line of a broken script. */
const PARSE_QUOTE_CHARS = 160;

/** One parse problem as the model reads it (v11.97). When the checker found the
 *  line, the report names it in the file the model wrote (an inline script is
 *  offset by where it starts in its page) and quotes it with one line either
 *  side, because an error is often reported a token late. Without a line the
 *  text is what it always was: nothing is guessed. */
function parseProblemText(
  rel: string,
  p: NonNullable<PagecheckVerdict["problems"]>[number],
  blocks: ScriptBlock[],
): string {
  const approx = p.approximate ? " (module syntax, checked approximately)" : "";
  const tail = "The file was written anyway; in a browser this error kills the whole script at load.";
  const b = typeof p.index === "number" ? blocks[p.index] : undefined;
  if (b && typeof p.line === "number") {
    const src = b.code.split("\n");
    if (p.line >= 1 && p.line <= src.length) {
      const rows: string[] = [];
      for (let k = Math.max(1, p.line - 1); k <= Math.min(src.length, p.line + 1); k++) {
        const raw = src[k - 1].replace(/\r$/, "");     // a CRLF file's line, without its carriage return
        const text = raw.length > PARSE_QUOTE_CHARS ? raw.slice(0, PARSE_QUOTE_CHARS - 1) + "…" : raw;
        rows.push(`${k === p.line ? ">" : " "} ${String(b.line + k - 1).padStart(5)} | ${text}`);
      }
      return `[${rel} does NOT PARSE — ${p.label}: ${p.error}${approx}. It is at line ${b.line + p.line - 1} of ${b.file ?? rel}:\n` +
        `${rows.join("\n")}\n${tail} Fix that line, or the one just before it, with a patch rather than a rewrite.]`;
    }
  }
  if (p.atEnd) {
    return `[${rel} does NOT PARSE — ${p.label}: the script ends while a bracket, brace, parenthesis, quote or backtick is still open (${p.atEnd})${approx}, ` +
      `so there is no single line to point at: find the one that is never closed. ${tail}]`;
  }
  return `[${rel} does NOT PARSE — ${p.label}: ${p.error}${approx}. ${tail} Fix it before relying on it.]`;
}

/** Smoke-load observation for one written HTML file, or null when there is
 *  nothing to execute or the harness cannot run. */
export async function pageSmokeObservation(
  rel: string,
  content: string,
  readLocal: (rel: string) => Promise<string | null>,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!/\.html?$/i.test(rel)) return null;
  const ex = await extractScriptBlocks(content, readLocal);
  // Browsers refuse ES modules on a page opened from disk: file:// is origin
  // "null" and module loads are CORS-checked. Flagged, not failed — the page
  // is fine served (the preview), broken double-clicked, and the model should
  // know which deliverable it is building.
  const usesModules = ex.blocks.some((b) => b.module) || /<script[^>]*\btype\s*=\s*["']?module/i.test(content);
  const fileUrlNote = usesModules
    ? ` NOTE: this page uses ES modules, which browsers refuse on a file:// URL — double-clicked from disk it fails with CORS errors. Served (PROMPIT's preview) it works; for an open-from-disk deliverable use classic <script src> or inline the code.`
    : "";
  if (!ex.blocks.some((b) => !b.module)) {
    return usesModules
      ? `[smoke-load ${rel}: only module scripts, none executed by the smoke.${fileUrlNote}]`
      : null;
  }
  const v = await runPagecheck({ mode: "smoke", html: content, blocks: ex.blocks }, signal);
  if (!v || v.failed) return null;
  if (!v.ok) {
    const what = (v.threw || []).map((t) => `${t.label}: ${t.error}`).join(" · ");
    return `[smoke-load ${rel}: the page THREW while loading — ${what}. In a browser this kills the script: static panels render, the thing the script draws stays blank. Fix and re-check.]`;
  }
  const n = (k: string) => Number(v[k] ?? 0);
  const missingIds = Array.isArray(v.missingIds) ? v.missingIds as string[] : [];
  const unknown = Array.isArray(v.unknownApis) ? v.unknownApis as string[] : [];
  const skipped = n("moduleBlocksSkipped");
  return `[smoke-load ${rel}: loaded without throwing — ${n("elementsCreated")} element(s) created, ${n("canvasCalls")} canvas call(s), ${n("listeners")} listener(s) bound, ${n("rafScheduled")} animation frame(s) requested.`
    + (missingIds.length ? ` It asked for ids that do NOT appear in the HTML: ${missingIds.join(", ")} — those lookups return null in a browser.` : "")
    + (skipped ? ` ${skipped} module block(s) were not executed by the smoke.` : "")
    + (unknown.length ? ` (APIs the stub faked blindly: ${unknown.join(", ")} — likely fine in a real browser.)` : "")
    + fileUrlNote
    + ` This proves loading, not pixels.]`;
}

/** A run's output as the MODEL reads it (v12.26): without the terminal's colour and cursor
 *  codes. Deno colours every uncaught error even into a pipe; measured on 11 failure kinds under
 *  prompit.bat's flags, the codes were 31% of the output (24% of a thrown error, 54% of a refused
 *  write), and 0 of 284 model-written scripts print codes of their own. Formatting only: no word
 *  is removed. Monitoring (SANDBOX_DENIED_RE, sandboxDenials, the containment charges, the
 *  memory-crash check) keeps reading the raw output. The regex is built here, per call, so no
 *  shared `g`-flag pattern exists. */
export function stripTerminalCodes(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
}

export function truncateForContext(s: string, budget = OBS_TRUNCATE): string {
  if (s.length <= budget) return s;
  const head = Math.ceil(budget * 0.6);
  const tail = budget - head;
  return s.slice(0, head) + `\n…[${s.length - budget} chars truncated]…\n` + s.slice(s.length - tail);
}
