/* prompit_pagecheck.js — parse gate and load-smoke for model-written pages.
 *
 * Runs as a Deno child under the loop's denial flags with NO filesystem
 * access at all: everything arrives on stdin as JSON and the verdict leaves
 * on stdout as JSON. Two modes:
 *
 *   { mode: "parse", blocks: [{ label, code, module }] }
 *     Parse-checks every block via the Function constructor — V8 parses the
 *     body at construction and executes NOTHING. Module blocks get their
 *     import/export lines neutralised first (an approximation, and reported
 *     as one). Classic blocks are ALSO parsed concatenated in order, because
 *     that is how a browser page scopes them: a top-level const in script 1
 *     collides with the same name in script 2, and concatenation makes V8
 *     say so.
 *
 *   { mode: "smoke", html, blocks: [{ label, code, module }] }
 *     Executes the classic blocks in order against a small permissive DOM
 *     stub, then one requestAnimationFrame tick and one flush of 0-delay
 *     timers. Reports: uncaught exceptions (the "blank canvas" culprit),
 *     counters (elements created, canvas calls, listeners bound), ids the
 *     page's scripts asked for that do not appear in the HTML, and any API
 *     the stub had to fake blindly — so a miss in the stub reads as "maybe
 *     fine in a real browser", never as a phantom bug.
 *
 * The stub is deliberately permissive-with-recording: an unknown property on
 * document, window or an element returns a callable no-op AND is noted in
 * the summary. A strict stub would flood the model with failures a real
 * browser never shows; a silent one would hide real ones. Recording is the
 * middle path.
 */

const decoder = new TextDecoder();

async function readStdin() {
  const chunks = [];
  for await (const c of Deno.stdin.readable) chunks.push(c);
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return decoder.decode(all);
}

/* Turn module syntax into something the Function constructor accepts. Line
 * based and approximate: import lines are blanked, a leading `export ` is
 * stripped, `export default` becomes a throwaway assignment. Good enough to
 * catch duplicate identifiers and brace errors, and always labelled. */
function neutraliseModule(code) {
  // A MULTI-LINE import or export list (v11.39): `import {` on one line and
  // the names on the next ones. Blanking only the first line left `a, b,`
  // and `} from './x.js';` behind, which is a syntax error, so a valid ES
  // module test was reported "does NOT PARSE" on every write (test 1.3 paid
  // a step and a doubt for it each time). The list is blanked through to its
  // closing `}` line.
  let inList = false;
  return code.split("\n").map((ln) => {
    if (inList) { if (/\}/.test(ln)) inList = false; return ""; }
    if (/^\s*import[\s{"'*]/.test(ln)) { if (/\{/.test(ln) && !/\}/.test(ln)) inList = true; return ""; }
    if (/^\s*export\s+default\s+/.test(ln)) return ln.replace(/^\s*export\s+default\s+/, "const __pc_default = ");
    if (/^\s*export\s+\{[^}]*\}\s*;?\s*$/.test(ln)) return "";
    if (/^\s*export\s+\{[^}]*$/.test(ln)) { inList = true; return ""; }
    if (/^\s*export\s+/.test(ln)) return ln.replace(/^(\s*)export\s+/, "$1");
    return ln;
  }).join("\n");
}

function parseOne(code) {
  try { new Function(code); return null; } catch (e) { return String(e && e.message ? e.message : e); }
}

/* WHERE the error is (v11.97). V8 names the problem and not the place: under
 * Deno neither `new Function` nor node:vm's Script puts a line in the error, so
 * the model was told "missing ) after argument list" and rewrote a whole page
 * three times around a one-character typo (test 1.9). The parser is its own
 * oracle: a script cut after its broken line fails with the SAME error as the
 * whole script, while a script cut before it can only fail because it was cut.
 * Each cut is tried twice, as it is and with "//*\/" after it. A real error is
 * unmoved by what follows it, because V8 stops there; an error the CUT made
 * inside a block comment is not. "//*\/" closes a block comment, and in code it
 * is a line comment, so the one token V8 reads ahead meets nothing new (a bare
 * "*\/" did not: its "/" began a regular expression). Bisected, so at most
 * about 2 x log2(lines) parses. A Script is compiled and never run.
 * MEASURED before it was built: 2,738 one-character errors injected into 115
 * real scripts from the operator's tests, with Node's own reported line as the
 * truth: 2,653 exact, 3 one or two lines EARLY (each a dropped ")", named
 * between the real mistake and V8's line), none late. The 82 that end with
 * something still open are said as such, with no line claimed. */
let VmScript = null;
const AT_END = /Unexpected end of input|Unterminated template literal/;

function scriptError(code) {
  try { new VmScript(code, { filename: "page.js" }); return null; } catch (e) { return String(e && e.message ? e.message : e); }
}

/** { line } (1-based, within `code`), { atEnd }, or null when it cannot be told. */
function locate(code) {
  if (!VmScript) return null;
  const full = scriptError(code);
  if (full === null) return null;            // Function refused what Script accepts: no guess
  if (AT_END.test(full)) return { atEnd: full };
  const lines = code.split("\n");
  const same = (k) => {
    const pre = lines.slice(0, k).join("\n");
    return scriptError(pre) === full && scriptError(pre + "\n//*/") === full;
  };
  if (!same(lines.length)) return null;
  let lo = 1, hi = lines.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (same(mid)) hi = mid; else lo = mid + 1; }
  return { line: lo };
}

function runParse(input) {
  const problems = [];
  const classics = [];
  (input.blocks || []).forEach((b, index) => {
    // Neutralising keeps every line where it was (lines are blanked, never
    // removed), so a line found in the body is the same line in the block.
    const body = b.module ? neutraliseModule(b.code) : b.code;
    const err = parseOne(body);
    if (err) problems.push({ label: b.label, error: err, approximate: !!b.module, index, ...(locate(body) || {}) });
    if (!b.module) classics.push({ label: b.label, code: b.code, index });
  });
  // Cross-block collisions, only when each classic block parses on its own —
  // a block that is broken alone would double-report here.
  if (!problems.length && classics.length > 1) {
    const joined = classics.map((c) => c.code).join("\n;\n");
    const err = parseOne(joined);
    if (err) {
      // A line of the joined text is mapped back to the block it sits in: each
      // block is followed by one line holding the ";" that joins it to the next.
      const where = locate(joined);
      let at = {};
      if (where && where.line) {
        let start = 1;
        for (const c of classics) {
          const n = c.code.split("\n").length;
          if (where.line < start + n) { at = { index: c.index, line: where.line - start + 1 }; break; }
          start += n + 1;
        }
      } else if (where && where.atEnd) at = { atEnd: where.atEnd };
      problems.push({ label: "the page's scripts taken together (shared global scope)", error: err, approximate: false, ...at });
    }
  }
  return { ok: problems.length === 0, problems };
}

/* ------------------------------ the DOM stub ------------------------------ */

function makeSmokeWorld(html) {
  const S = {
    elementsCreated: 0, canvasCalls: 0, listeners: 0, rafScheduled: 0,
    unknownApis: new Set(), missingIds: new Set(), timers: [], rafs: [],
  };
  const htmlIds = new Set();
  // Quoted or bare: id="x", id='x', id=x are all legal HTML.
  for (const m of html.matchAll(/\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'`=]+))/g)) {
    htmlIds.add(m[1] ?? m[2] ?? m[3]);
  }

  const note = (name) => { if (S.unknownApis.size < 40) S.unknownApis.add(name); };

  function makeCtx() {
    return new Proxy({ canvas: null }, {
      get(t, p) {
        if (p in t) return t[p];
        S.canvasCalls++;
        if (typeof p === "string" && /^(fillStyle|strokeStyle|lineWidth|font|globalAlpha|textAlign|textBaseline|lineCap|lineJoin)$/.test(p)) return "#000";
        return (..._a) => undefined;
      },
      set() { S.canvasCalls++; return true; },
    });
  }

  function makeEl(tag) {
    S.elementsCreated++;
    const base = {
      tagName: String(tag || "div").toUpperCase(),
      children: [], childNodes: [], style: new Proxy({}, { get: () => "", set: () => true }),
      dataset: {}, attributes: {},
      classList: { add() {}, remove() {}, toggle() { return true; }, contains() { return false; } },
      textContent: "", innerHTML: "", innerText: "", value: "", id: "", className: "",
      appendChild(c) { this.children.push(c); return c; },
      append(...cs) { this.children.push(...cs); },
      prepend(...cs) { this.children.unshift(...cs); },
      removeChild(c) { return c; }, remove() {}, cloneNode() { return makeEl(tag); },
      insertBefore(c) { this.children.push(c); return c; },
      setAttribute(k, v) { this.attributes[k] = String(v); if (k === "id") this.id = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      addEventListener() { S.listeners++; }, removeEventListener() {},
      dispatchEvent() { return true; },
      getContext() { S.canvasCalls++; return makeCtx(); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0 }; },
      focus() {}, blur() {}, click() {},
      querySelector() { return makeEl("div"); }, querySelectorAll() { return []; },
      closest() { return null; }, matches() { return false; }, contains() { return false; },
      width: 800, height: 600, offsetWidth: 800, offsetHeight: 600, clientWidth: 800, clientHeight: 600,
      parentElement: null, parentNode: null, nextSibling: null, previousSibling: null, firstChild: null, lastChild: null,
    };
    return new Proxy(base, {
      get(t, p) {
        if (p in t) return t[p];
        if (typeof p === "string") { note("element." + p); return (..._a) => undefined; }
        return undefined;
      },
      set(t, p, v) { t[p] = v; return true; },
    });
  }

  const documentBase = {
    createElement: (tag) => makeEl(tag),
    createTextNode: (s) => ({ textContent: String(s) }),
    createElementNS: (_ns, tag) => makeEl(tag),
    createDocumentFragment: () => makeEl("fragment"),
    getElementById: (id) => { if (htmlIds.has(String(id))) return makeEl("div"); S.missingIds.add(String(id)); return null; },
    querySelector: (sel) => {
      const m = String(sel).match(/^#([\w-]+)$/);
      if (m) { if (htmlIds.has(m[1])) return makeEl("div"); S.missingIds.add(m[1]); return null; }
      return makeEl("div");
    },
    querySelectorAll: () => [],
    addEventListener() { S.listeners++; }, removeEventListener() {},
    body: makeEl("body"), head: makeEl("head"), documentElement: makeEl("html"),
    title: "", readyState: "complete", hidden: false,
    createEvent: () => ({ initEvent() {} }),
  };
  const doc = new Proxy(documentBase, {
    get(t, p) {
      if (p in t) return t[p];
      if (typeof p === "string") { note("document." + p); return (..._a) => undefined; }
      return undefined;
    },
    set(t, p, v) { t[p] = v; return true; },
  });

  const winBase = {
    document: doc,
    innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    addEventListener() { S.listeners++; }, removeEventListener() {},
    requestAnimationFrame(cb) { S.rafScheduled++; S.rafs.push(cb); return S.rafScheduled; },
    cancelAnimationFrame() {},
    setTimeout(cb, ms) { S.timers.push({ cb, ms: ms || 0 }); return S.timers.length; },
    clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
    getComputedStyle: () => new Proxy({}, { get: () => "" }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
    navigator: { userAgent: "prompit-smoke", language: "en" },
    location: { href: "about:smoke", protocol: "http:", search: "", hash: "" },
    performance: { now: () => 0 },
    alert() {}, confirm() { return false; }, prompt() { return null; },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    Audio: function () { return { play() { return { catch() {} }; }, pause() {} }; },
    Image: function () { return makeEl("img"); },
  };
  const win = new Proxy(winBase, {
    get(t, p) {
      if (p in t) return t[p];
      if (typeof p === "string" && p in globalThis) return globalThis[p];
      if (typeof p === "string") { note("window." + p); return (..._a) => undefined; }
      return undefined;
    },
    set(t, p, v) { t[p] = v; return true; },
  });
  winBase.window = win; winBase.self = win; winBase.globalThis = win;
  return { S, win, doc };
}

function runSmoke(input) {
  // Model code runs here. A dangling promise it leaves behind (a fetch the
  // denial flags reject, an await that never lands) must not kill the child
  // AFTER the verdict was formed — it is recorded instead.
  const asyncTrouble = [];
  globalThis.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    if (asyncTrouble.length < 5) asyncTrouble.push(String(e.reason && e.reason.message || e.reason));
  });
  globalThis.addEventListener("error", (e) => {
    e.preventDefault();
    if (asyncTrouble.length < 5) asyncTrouble.push(String(e.message || e.error));
  });
  const { S, win, doc } = makeSmokeWorld(String(input.html || ""));
  const threw = [];
  const globals = {
    window: win, self: win, document: doc,
    navigator: win.navigator, location: win.location,
    localStorage: win.localStorage, sessionStorage: win.sessionStorage,
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame,
    setTimeout: win.setTimeout.bind(win), clearTimeout: win.clearTimeout,
    setInterval: win.setInterval, clearInterval: win.clearInterval,
    getComputedStyle: win.getComputedStyle, matchMedia: win.matchMedia,
    performance: win.performance, alert: win.alert, Audio: win.Audio, Image: win.Image,
    devicePixelRatio: 1, innerWidth: 1280, innerHeight: 800,
  };
  const names = Object.keys(globals);
  const args = names.map((n) => globals[n]);
  const blocks = (input.blocks || []).filter((b) => !b.module);
  for (const b of blocks) {
    try {
      const fn = new Function(...names, b.code);
      fn(...args);
    } catch (e) {
      threw.push({ label: b.label, error: String(e && (e.stack || e.message) || e).split("\n").slice(0, 3).join(" | ") });
    }
  }
  // One frame and one timer flush: enough to catch a render loop that dies on
  // its first tick, cheap enough to always do.
  const rafs = S.rafs.splice(0); const timers = S.timers.splice(0);
  for (const cb of rafs) { try { cb(16); } catch (e) { threw.push({ label: "first animation frame", error: String(e && e.message || e) }); } }
  for (const t of timers) { if (t.ms <= 20) { try { t.cb(); } catch (e) { threw.push({ label: "a queued timeout", error: String(e && e.message || e) }); } } }
  return {
    ok: threw.length === 0,
    threw,
    elementsCreated: S.elementsCreated,
    canvasCalls: S.canvasCalls,
    listeners: S.listeners,
    rafScheduled: S.rafScheduled,
    missingIds: [...S.missingIds].slice(0, 12),
    unknownApis: [...S.unknownApis].slice(0, 12),
    moduleBlocksSkipped: (input.blocks || []).filter((b) => b.module).length,
  };
}

const input = JSON.parse(await readStdin());
// Parse mode only: smoke mode runs the page's code and has no use for it. A
// Script that cannot be had means no line is reported, never a guessed one.
if (input.mode !== "smoke") {
  try { VmScript = (await import("node:vm")).Script; } catch { VmScript = null; }
}
const out = input.mode === "smoke" ? runSmoke(input) : runParse(input);
console.log(JSON.stringify(out));
