/**
 * prompit_ui_check.ts — the frontend's missing compiler.
 *
 *   deno run --allow-read --allow-write --allow-run prompit_ui_check.ts
 *
 * WHY THIS EXISTS
 * ---------------
 * `prompit_server.ts` is 10k lines of TypeScript with `deno check` over it and
 * 309 tests behind it. `index.html` is 6k lines of JavaScript with neither. Two
 * fifths of the code had no compiler at all, and it showed: in one session a
 * deleted element was still referenced four times, a deleted function was still
 * called, and a CSS class collision made a label invisible for several versions.
 *
 * WHAT IT DOES NOT DO
 * -------------------
 * It does not modify index.html, and it does not introduce a build step. §3 of
 * CLAUDE.md says index.html stays a single file with no bundler, and it still
 * does: the script block is extracted to a TEMPORARY file, checked there, and
 * thrown away. Nothing that ships is generated.
 *
 * TWO CHECKS
 * ----------
 * 1. TYPE CHECK. Every name resolves, every call has the right shape.
 *    TS2339 ("property does not exist") is counted but does NOT fail the run:
 *    the renderer deliberately stores state on DOM nodes (`node.__spec`,
 *    `node.__face`), which is a legitimate pattern TypeScript cannot express
 *    without casts at 39 call sites. Enforcing it would mean churning working
 *    code to satisfy a checker. Everything else is an error.
 *
 * 2. DOM REFERENCES. Every `$("x")` must have a matching `id="x"` in the
 *    markup, and every `id="x"` must be used. This is the half a type checker
 *    CANNOT catch — an element id is a string, so deleting the element leaves
 *    the call site looking perfectly valid. That is exactly the bug that got
 *    through twice.
 */

// v12.75 (review): decoded, so a folder whose path has a space (or a %) is the folder itself, not "John%20Smith".
const HERE = decodeURIComponent(new URL("./", import.meta.url).pathname)
  .replace(/^\/([A-Za-z]:)/, "$1")
  .replace(/[\\/]$/, "");
const HTML_PATH = `${HERE}/index.html`;

/** Ids the script builds from a prefix rather than writing out, so neither the
 *  markup nor an `.id =` assignment names them literally. Kept as short as
 *  possible and each entry carries its reason: an unexplained name here is
 *  exactly where a real orphan would hide. */
const DYNAMIC_IDS = new Set([
  // selectPanel does `$("panel-" + which)`, so the literal never appears.
  "panel-chats", "panel-work", "panel-rules", "panel-queue", "panel-set",
]);

function fail(msg: string): never {
  console.error("FAIL  " + msg);
  Deno.exit(1);
}

/* v11.67: the page's one inline script became prompit_ui_*.js files, loaded by <script src> in
 * order. Every check below was written for ONE document, and must go on reading all of it (a
 * colour hardcoded in a .js file is exactly what §4.2 #6 warns about), so the page is put back
 * together here: the run of src tags is replaced by one inline block holding the files in load
 * order, each later file minus the "use strict"; line the split gave it. */
const PAGE_TAG = /^<script src="\/(prompit_ui_[a-z]+\.js)"><\/script>$/;
const rawLines = (await Deno.readTextFile(HTML_PATH)).split("\n");
const pageFiles = rawLines.filter((l) => PAGE_TAG.test(l)).map((l) => PAGE_TAG.exec(l)![1]);
if (!pageFiles.length) fail("index.html loads no prompit_ui_*.js file");
const pageBodies: string[] = [];
for (const [i, f] of pageFiles.entries()) {
  const ls = (await Deno.readTextFile(`${HERE}/${f}`)).replace(/\n$/, "").split("\n");
  pageBodies.push((i === 0 ? ls : ls.slice(1)).join("\n"));
}
const firstTag = rawLines.findIndex((l) => PAGE_TAG.test(l));
const html = [
  ...rawLines.slice(0, firstTag), "<script>", pageBodies.join("\n"), "</script>",
  ...rawLines.slice(firstTag).filter((l) => !PAGE_TAG.test(l)),
].join("\n");

/* --- 1. type check ------------------------------------------------------- */
const block = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/.exec(html);
if (!block) fail("no inline <script> block found in index.html");
// The block must be the WHOLE page (v11.93). The pattern above stops at the
// first </script>, and a page file holding that text inside a string (an FAQ
// answer did) cut every check here short: the files after it went unchecked
// and the gate still said PASS, with 0 notes where there had been 60.
if (block![1] !== "\n" + pageBodies.join("\n") + "\n") {
  fail("the script the checks read is not the whole page: a page file holds the text </script>, which ends it early. Write it as <\\/script> inside a string.");
}

const tmp = await Deno.makeTempDir({ prefix: "prompit_ui_" });
try {
  // The globals that come from the other <script src> files. Declared here
  // rather than in index.html so the shipped page carries nothing for a
  // checker's benefit.
  const preamble = [
    "/** @type {any} */ let highlightCode;   // prompit_highlight.js",
    "/** @type {any} */ let Terminal;        // prompit_xterm.js",
    "/** @type {any} */ let Promport;        // prompit_promport.js, loaded on demand",
    "/** @type {any} */ let FitAddon;        // prompit_xterm_fit.js",
    "",
  ].join("\n");
  await Deno.writeTextFile(`${tmp}/ui.js`, "// @ts-check\n" + preamble + block[1]);
  await Deno.writeTextFile(
    `${tmp}/cfg.json`,
    JSON.stringify({
      compilerOptions: {
        lib: ["dom", "dom.iterable", "esnext"],
        checkJs: true,
        strict: false,
        noImplicitAny: false,
      },
    }),
  );

  const out = await new Deno.Command(Deno.execPath(), {
    args: ["check", "--config", `${tmp}/cfg.json`, `${tmp}/ui.js`],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);

  const codes = [...text.matchAll(/TS(\d+)/g)].map((m) => "TS" + m[1]);
  const expando = codes.filter((c) => c === "TS2339").length;
  const real = codes.filter((c) => c !== "TS2339");
  if (real.length) {
    console.error(text.split("\n").filter((l) => !/TS2339/.test(l)).join("\n"));
    fail(`${real.length} type error(s) in the index.html script block`);
  }
  console.log(`PASS  type check (${expando} DOM-expando notes ignored by design)`);
} finally {
  await Deno.remove(tmp, { recursive: true }).catch(() => {});
}

/* --- 2. DOM references --------------------------------------------------- */
// Declared in the markup, OR created by script with `el.id = "x"`. The second
// form is a real declaration and counting only the first reported two healthy
// call sites as orphans on this checker's very first run — a checker that cries
// wolf is one that gets switched off.
const declared = new Set([
  ...[...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]),
  ...[...html.matchAll(/\.id\s*=\s*"([\w-]+)"/g)].map((m) => m[1]),
]);
const used = new Set<string>();
for (const re of [/\$\("([\w-]+)"\)/g, /getElementById\("([\w-]+)"\)/g]) {
  for (const m of html.matchAll(re)) used.add(m[1]);
}

// Referenced but never declared: the element was deleted and the call site
// stayed. This is the bug a type checker cannot see.
const missing = [...used].filter((id) => !declared.has(id) && !DYNAMIC_IDS.has(id));
// Declared but never referenced: dead markup, or a CSS hook. Reported, not
// fatal — the markup legitimately carries ids for styling and for anchors.
const unused = [...declared].filter((id) => !used.has(id) && !DYNAMIC_IDS.has(id));

if (missing.length) {
  fail(`${missing.length} element id(s) are referenced by script but do not exist in the markup:\n` +
    missing.map((i) => `        $("${i}")`).join("\n"));
}
console.log(`PASS  DOM references (${declared.size} ids declared, ${used.size} used)`);
if (unused.length) {
  console.log(`NOTE  ${unused.length} id(s) declared but never referenced from script ` +
    `(CSS hooks and anchors are expected here):\n      ${unused.join(", ")}`);
}

/* --------------------------------------------------------------------------
 * 3. THE PALETTE (§0.7)
 *
 * The surface and border steps carry a deliberate, UNIFORM cool cast:
 * R = G, and B lifted 20% — b = round(v * 1.2). The TEXT ladder carries the
 * same cast at a flat +8: neutral type on cast surfaces reads TAN.
 *
 * Both halves are checked, because both have failed before. A cast applied to
 * some steps and not others is what the operator rejected; a cast that creeps
 * onto the type is what would fight the accent. And no colour may be written
 * out anywhere but :root — a stray literal cannot follow a token when the
 * token changes, which is exactly how the last thirteen came to drift.
 * ----------------------------------------------------------------------- */
const cssText = await Deno.readTextFile(`${HERE}/prompit.css`);
const rootBlock = /:root\{([\s\S]*?)\n\}/.exec(cssText);
if (!rootBlock) fail("prompit.css has no :root block — the palette cannot be checked");

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const tokenOf = (name: string) => {
  const m = new RegExp("--" + name + ":\\s*(#[0-9a-fA-F]{6})").exec(rootBlock[1]);
  if (!m) fail(`--${name} is not defined in :root`);
  return m[1].toLowerCase();
};

/** Surfaces and borders: cast. Ground included — 0 * 1.2 = 0, so true black
 *  satisfies the rule rather than being exempt from it. */
const CAST = ["bg", "field", "panel", "panel2", "raise", "sunk", "bd", "bd2", "bd3"];
/** Type: the same cast, at a flat +8 rather than the surfaces' +20%. */
const TEXT_CAST = 8;
const NEUTRAL = ["txt", "txt2", "mut", "mut2", "mut3"];

const palErrors: string[] = [];
for (const name of CAST) {
  const hex = tokenOf(name);
  const [r, g, b] = rgb(hex);
  const want = Math.round(r * 1.2);
  if (r !== g) palErrors.push(`--${name} ${hex}: red ${r} and green ${g} must match`);
  if (b !== want) {
    palErrors.push(`--${name} ${hex}: blue is ${b}, the ramp wants ${want} ` +
      `(round(${r} * 1.2)) — the cast has to be the SAME on every step`);
  }
}
for (const name of NEUTRAL) {
  const hex = tokenOf(name);
  const [r, g, b] = rgb(hex);
  if (r !== g) palErrors.push(`--${name} ${hex}: red ${r} and green ${g} must match`);
  if (b !== r + TEXT_CAST) {
    palErrors.push(`--${name} ${hex}: blue is ${b}, the text ladder wants ${r + TEXT_CAST} ` +
      `(r + ${TEXT_CAST}) — neutral type on cast surfaces reads tan`);
  }
}

/* NEUTRAL, the second theme (v12.45, the operator, 7 October 2026: "Use grey 3 but name true black as void and grey as
 * neutral", then "implement"). Void above stays the default and the identity. Neutral is ONE block,
 * :root[data-theme="neutral"]{...}, the only other place a palette value may be written, and it has rules of its own:
 * every surface and type step defined there; the same cool cast as Void, R = G with blue a few points up (3 to 10 on the
 * surfaces, 0 to 8 on the type); REVERSED, not inverted: the ground the lightest surface and the ramp stepping darker
 * (bg >= sunk >= panel >= panel2 >= raise, bd >= bd2 >= bd3, the field the ground), and the type darker than any surface,
 * darkest first. Each rule was seen to fail before it was trusted (register §4.6ej). */
const neutralBlock = /:root\[data-theme="neutral"\]\{([\s\S]*?)\n\}/.exec(cssText);
const neutralOf = (name: string) => {
  const m = neutralBlock ? new RegExp("--" + name + ":\\s*(#[0-9a-fA-F]{6})").exec(neutralBlock[1]) : null;
  if (!m) { palErrors.push(`--${name} is not defined in the NEUTRAL block`); return null; }
  return m[1].toLowerCase();
};
const lumOf = (hex: string) => {
  const c = rgb(hex).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
if (!neutralBlock) palErrors.push('prompit.css has no :root[data-theme="neutral"] block — the second theme is gone or misspelt');
else {
  const n: Record<string, string | null> = {};
  for (const name of [...CAST, ...NEUTRAL]) n[name] = neutralOf(name);
  for (const name of CAST) {
    const hex = n[name]; if (!hex) continue;
    const [r, g, b] = rgb(hex);
    if (r !== g) palErrors.push(`NEUTRAL --${name} ${hex}: red ${r} and green ${g} must match`);
    if (b - r < 3 || b - r > 10) palErrors.push(`NEUTRAL --${name} ${hex}: blue is ${b - r} over red, the cast wants 3 to 10`);
  }
  for (const name of NEUTRAL) {
    const hex = n[name]; if (!hex) continue;
    const [r, g, b] = rgb(hex);
    if (r !== g) palErrors.push(`NEUTRAL --${name} ${hex}: red ${r} and green ${g} must match`);
    if (b - r < 0 || b - r > 8) palErrors.push(`NEUTRAL --${name} ${hex}: blue is ${b - r} over red, the type's cast wants 0 to 8`);
  }
  const darker = (names: string[], what: string) => {
    for (let i = 1; i < names.length; i++) {
      const a = n[names[i - 1]], b = n[names[i]];
      if (a && b && lumOf(b) > lumOf(a)) palErrors.push(`NEUTRAL --${names[i]} ${b} is lighter than --${names[i - 1]} ${a}: ${what}`);
    }
  };
  darker(["bg", "sunk", "panel", "panel2", "raise"], "the ground is the lightest surface and the ramp steps darker");
  darker(["bd", "bd2", "bd3"], "the borders step darker");
  darker(["txt", "txt2", "mut", "mut2", "mut3"].reverse(), "the type steps from darkest to faintest");
  if (n.field && n.bg && n.field !== n.bg) palErrors.push(`NEUTRAL --field ${n.field} is not the ground ${n.bg}: every field is the ground`);
  if (n.raise && n.mut3 && lumOf(n.mut3) >= lumOf(n.raise)) palErrors.push(`NEUTRAL --mut3 ${n.mut3} is not darker than --raise ${n.raise}: the type is darker than any surface`);
  /* v12.62 (the operator, 19 October 2026: "use better color contrast for the green dots only because they look more
   * like black dots rather than green"): a status dot's own green, --dot-ok. In Void it is the accent. In Neutral it
   * is a GREEN (its green channel leads the other two by more than 48) that still stands out at least 3:1, WCAG's
   * figure for marks, from the ground and the panels; Neutral's accent, made for type at 4.5:1, read as black. */
  const dotVoid = tokenOf("dot-ok"), accVoid = tokenOf("accent");
  if (dotVoid !== accVoid) palErrors.push(`--dot-ok ${dotVoid} is not the accent ${accVoid}: in Void a status dot is the accent`);
  const dot = neutralOf("dot-ok");
  if (dot) {
    const [r, g, b] = rgb(dot);
    if (!(g > r + 48 && g > b + 48)) palErrors.push(`NEUTRAL --dot-ok ${dot}: not a green (its green ${g} must lead red ${r} and blue ${b} by more than 48)`);
    for (const on of ["bg", "panel"]) {
      const s = n[on]; if (!s) continue;
      const ratio = (Math.max(lumOf(dot), lumOf(s)) + 0.05) / (Math.min(lumOf(dot), lumOf(s)) + 0.05);
      if (ratio < 3) palErrors.push(`NEUTRAL --dot-ok ${dot} stands out ${ratio.toFixed(2)}:1 from --${on} ${s}: a mark needs 3:1`);
    }
  }
}

/* v12.69 (C1-C3; the operator's pick, 23 October 2026): CONTRAST, measured (WCAG 2), on EVERY surface of the theme, the
 * lightest panel included: the audit found Void's --mut2 at 3.31:1 on --raise and Neutral's faint steps under 4.5:1 on its
 * panels, while each passed on the ground, which is all anyone had measured. Every text step, the green, its dim and the
 * red and amber read 4.5:1. Void's --mut3 is the one 3:1 step: real text moved off it (C2), and what is left on it is
 * disabled, a placeholder or a mark. Neutral's --mut3 is a text step at 4.5:1, as v12.46 set for every Neutral step. */
{
  const SURFACES = ["bg", "sunk", "panel", "panel2", "raise"];
  const READ = ["txt", "txt2", "mut", "mut2", "accent", "accent-dim", "warn", "danger"];
  const ratioOf = (a: string, b: string) => (Math.max(lumOf(a), lumOf(b)) + 0.05) / (Math.min(lumOf(a), lumOf(b)) + 0.05);
  const need = (theme: string, of: (n: string) => string | null, steps: string[], min: number) => {
    for (const t of steps) {
      const fg = of(t); if (!fg) continue;
      for (const s of SURFACES) {
        const bg = of(s); if (!bg) continue;
        const r = ratioOf(fg, bg);
        if (r < min) palErrors.push(`${theme} --${t} ${fg} reads ${r.toFixed(2)}:1 on --${s} ${bg}: it needs ${min}:1 on every surface`);
      }
    }
  };
  need("VOID", tokenOf, READ, 4.5);
  need("VOID", tokenOf, ["mut3"], 3);
  if (neutralBlock) need("NEUTRAL", (n) => { const m = new RegExp("--" + n + ":\\s*(#[0-9a-fA-F]{6})").exec(neutralBlock[1]); return m ? m[1].toLowerCase() : null; }, [...READ, "mut3"], 4.5);
}

/* Any greyish literal outside :root is drift by definition: it cannot follow
 * the token it was copied from. Accent, danger, warn and the syntax-highlight
 * colours are saturated and are not greys, so they are left alone — the test
 * is whether the three bytes are within 24 of each other. v12.45: the NEUTRAL
 * block is the second palette, checked above, and is not part of this scan. */
const afterRoot = cssText.slice(rootBlock.index + rootBlock[0].length);
const outside = neutralBlock ? afterRoot.replace(neutralBlock[0], "") : afterRoot;
const strays: string[] = [];
for (const m of outside.matchAll(/#[0-9a-fA-F]{6}/g)) {
  const [r, g, b] = rgb(m[0]);
  const spread = Math.max(r, g, b) - Math.min(r, g, b);
  if (spread <= 24) strays.push(m[0]);
}
/* v12.75 (review): the same test for the forms the scan above never saw, a three- or four-digit hex and rgb()/rgba()
 * written in numbers. .jbtn's greys, two white washes and the preview's #fff sat outside :root for years because of it.
 * Only DECLARATIONS are read here, comments dropped, so an id selector such as #add is never taken for a colour. Pure
 * black in rgb()/rgba() is allowed: a shadow or a scrim is the absence of light on any surface, not a step of the ramp. */
const declarations = [...outside.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]).join("\n");
for (const m of declarations.matchAll(/#([0-9a-fA-F]{3,4})(?![0-9a-fA-F])/g)) {
  const [r, g, b] = [...m[1].slice(0, 3)].map((c) => parseInt(c + c, 16));
  if (Math.max(r, g, b) - Math.min(r, g, b) <= 24) strays.push(m[0]);
}
const channel = (v: string) => (v.endsWith("%") ? parseFloat(v) * 2.55 : parseFloat(v));
for (const m of declarations.matchAll(/rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)[^)]*\)/gi)) {
  const [r, g, b] = [m[1], m[2], m[3]].map(channel);
  if (r === 0 && g === 0 && b === 0) continue;
  if (Math.max(r, g, b) - Math.min(r, g, b) <= 24) strays.push(m[0].replace(/\s+/g, ""));
}
if (strays.length) {
  palErrors.push(`${strays.length} grey literal(s) written outside :root — ` +
    `they cannot follow the token: ${[...new Set(strays)].join(", ")}`);
}
/* v12.75 (review N1): and a COLOURED rgb()/rgba() outside the theme blocks. The greys above were drift; a green, red or amber
 * wash written in numbers is the same drift in colour: `.sheet.warn` carried rgba(231,171,61,.4), an amber that was never
 * --warn's, and every red wash repeated --danger's numbers by hand. A wash is color-mix() of the token now, so it follows
 * the token in both themes. Pure black stays allowed (a shadow or a scrim, as above). */
const tinted: string[] = [];
for (const m of declarations.matchAll(/rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)[^)]*\)/gi)) {
  const [r, g, b] = [m[1], m[2], m[3]].map(channel);
  if (r === 0 && g === 0 && b === 0) continue;
  if (Math.max(r, g, b) - Math.min(r, g, b) > 24) tinted.push(m[0].replace(/\s+/g, ""));
}
if (tinted.length) {
  palErrors.push(`${tinted.length} coloured rgb()/rgba() literal(s) written outside the theme blocks — ` +
    `a wash is color-mix() of its token, so it follows the theme: ${[...new Set(tinted)].join(", ")}`);
}

/* index.html can carry colour too — inline SVG attributes, and libraries that
 * take colours as data. Those are invisible to a stylesheet check, which is
 * how the loop rings kept a green two rewrites old while the gate said PASS.
 * Everything here must come from a token, read with tok() or var(), with ONE
 * documented exception: the VS Code Dark+ syntax hues, which are a separate
 * palette named as such in :root. */
const SYNTAX_HUES = new Set(["#569cd6", "#c586c0", "#4ec9b0", "#ce9178", "#dcdcaa", "#b5cea8", "#6a9955", "#9cdcfe"]);
const ALLOWED_IN_HTML = new Set([...SYNTAX_HUES, "#ffffff"]);
/* Comment-only lines are documentation and may name a colour — this register
 * and the code both explain WHICH value drifted, and that explanation must not
 * itself fail the gate. Only whole comment lines are dropped, never a trailing
 * comment: a declaration and a note about it can share a line, and dropping
 * from "//" onward could hide a real literal to the left of it. */
const notComment = (line: string) => {
  const t = line.trim();
  return !(t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("<!--"));
};
const htmlColours = [...html.split("\n").filter(notComment).join("\n").matchAll(/#[0-9a-fA-F]{6}/g)]
  .map((m) => m[0].toLowerCase())
  .filter((h) => !ALLOWED_IN_HTML.has(h));
if (htmlColours.length) {
  palErrors.push(`${htmlColours.length} colour(s) hardcoded in index.html — read them ` +
    `from a token with tok() or var() instead: ${[...new Set(htmlColours)].join(", ")}`);
}

if (palErrors.length) fail("palette (§0.7):\n        " + palErrors.join("\n        "));
console.log(`PASS  palette (${CAST.length} cast steps at b = round(r * 1.2), ` +
  `${NEUTRAL.length} text steps at b = r + ${TEXT_CAST}, no stray colour; NEUTRAL: ${CAST.length + NEUTRAL.length} steps cast, reversed and in order; a dot's green at 3:1; ` +
  `every text step at 4.5:1 on every surface, Void's --mut3 at 3:1)`);
